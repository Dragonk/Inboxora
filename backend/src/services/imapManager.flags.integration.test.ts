import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

vi.mock('../routes/oauth.js', () => ({ refreshMicrosoftToken: vi.fn() }));

import { pool, query } from './db.js';
import { ImapManager, upsertIngestedMessageRow, ingestPreparedMessages, readUidEpochRecheck, requireUidEpochRecheck, requireUidEpochRecheckForAllFolders, clearUidEpochRecheck, uidEpochRecheckKey, backfillCompleteKey, type PreparedIngestMessage } from './imapManager.js';
import { purgeAccountMailRows } from './accountDeletionCleanup.js';
import { drainMailFlagReadbacks } from './mailFlagState.js';
import type { EmailAccountRow } from './imapManager.js';
import { mockImapClient, mockImapManager } from '../test/imapClient.js';

const enabled = Boolean(process.env.DB_HOST && process.env.DB_NAME);
if (enabled && (!['127.0.0.1', 'localhost'].includes(process.env.DB_HOST ?? '') || !process.env.DB_NAME?.endsWith('_test'))) {
  throw new Error('IMAP flag regressions require an explicitly configured localhost test database');
}

const userId = randomUUID();
const accountId = randomUUID();
const messageId = randomUUID();
let account: EmailAccountRow;
const manager = mockImapManager({
  _applyFlagUpdates: ImapManager.prototype._applyFlagUpdates,
  broadcast: vi.fn(),
  pluginFacade: {},
});

async function message() {
  return (await query<{ is_read: boolean; is_starred: boolean }>('SELECT is_read, is_starred FROM messages WHERE id = $1', [messageId])).rows[0];
}

function preparedEntry(uid: number | null, messageId: string, subject: string, flags: string[]): PreparedIngestMessage {
  return {
    msg: {},
    parsed: {
      uid, messageId, subject, fromName: 'Sender', fromEmail: 'sender@example.test',
      to: [], cc: [], replyTo: [], inReplyTo: null, references: null,
      date: new Date('2026-01-01T00:00:00Z'), snippet: '',
      isRead: false, isStarred: false, hasAttachments: false, flags,
      deliveryAddresses: [], senderName: null, senderEmail: null,
    },
    opts: { sanitizeHtml: null, textBody: null, attachments: [] },
    msgId: messageId, inReplyTo: '', references: '', threadId: null, category: null,
  };
}

beforeAll(async () => {
  if (!enabled) return;
  await query('INSERT INTO users(id, username, password_hash) VALUES($1, $2, $3)', [userId, `imap-flags-${userId}`, 'unused']);
  await query(`INSERT INTO email_accounts(id, user_id, name, email_address, protocol, imap_host, mail_transport)
    VALUES($1,$2,'Synthetic flags','flags@example.test','imap','127.0.0.1','imap_smtp')`, [accountId, userId]);
  account = (await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id = $1', [accountId])).rows[0];
  await query(`INSERT INTO folders(account_id,path,name,uid_validity,highest_modseq,total_count,unread_count)
    VALUES($1,'INBOX','Inbox',7,1,6000,0)`, [accountId]);
  await query(`INSERT INTO messages(id,account_id,uid,folder,message_id,subject,is_read,is_starred)
    VALUES($1,$2,1,'INBOX','<old@example.test>','Old message',true,true)`, [messageId, accountId]);
  // UID 1 begins outside the recent-200 sequence window. Later arrivals push it
  // outside the recent-5000 UID window before the persisted readback drains.
  await query(`INSERT INTO messages(account_id,uid,folder,message_id,subject,is_read)
    VALUES($1,300,'INBOX','<latest@example.test>','Latest message',true)`, [accountId]);
});

beforeEach(async () => {
  if (!enabled) return;
  vi.clearAllMocks();
  await query('DELETE FROM mail_flag_readbacks WHERE message_id = $1', [messageId]);
  await query('DELETE FROM mail_flag_intents WHERE message_id = $1', [messageId]);
  await query('UPDATE messages SET is_read = true, is_starred = true, read_changed_at = NOW(), star_changed_at = NOW() WHERE id = $1', [messageId]);
  await query("UPDATE folders SET highest_modseq = 1 WHERE account_id = $1 AND path = 'INBOX'", [accountId]);
  await query("UPDATE messages SET uid = 300 WHERE account_id = $1 AND id <> $2", [accountId, messageId]);
});

afterAll(async () => {
  if (!enabled) return;
  await query('DELETE FROM users WHERE id = $1', [userId]);
  await pool.end();
});

describe.skipIf(!enabled)('IMAP protected flags (synthetic PostgreSQL)', () => {
  it('persists a readback obligation before advancing the CONDSTORE cursor', async () => {
    // The provider re-observed this old UID while it was locally protected. Simulate
    // that precise changedSince response without any external account/network.
    const calls: Array<{ range: string; changedSince?: bigint }> = [];
    const client = mockImapClient({
      mailbox: { path: 'INBOX', exists: 300, uidValidity: 7n, uidNext: 7000, highestModseq: 2n },
      capabilities: new Map([['CONDSTORE', true]]),
      enabled: new Set(['CONDSTORE']),
      getMailboxLock: async () => ({ release() {} }),
      async *fetch(range: string, _fields: unknown, options?: { changedSince?: bigint }) {
        calls.push({ range, changedSince: options?.changedSince });
        if (options?.changedSince !== undefined) yield { uid: 1, flags: new Set<string>(), modseq: 2n };
      },
    });
    await ImapManager.prototype.syncMessages.call(manager, account, client, 'INBOX', 20, false, true);
    expect(await message()).toEqual({ is_read: true, is_starred: true });
    expect((await query('SELECT message_id FROM mail_flag_readbacks WHERE message_id = $1', [messageId])).rows).toHaveLength(1);
    expect(String((await query("SELECT highest_modseq FROM folders WHERE account_id = $1 AND path = 'INBOX'", [accountId])).rows[0].highest_modseq)).toBe('2');
    await query("UPDATE messages SET uid = 6001 WHERE account_id = $1 AND id <> $2", [accountId, messageId]);
    await ImapManager.prototype.syncMessages.call(manager, account, client, 'INBOX', 20, false, true);
    expect(calls.filter(call => call.changedSince !== undefined)).toHaveLength(1);
    // Empty subsequent deltas do not clear the durable obligation.
    expect((await query('SELECT message_id FROM mail_flag_readbacks WHERE message_id = $1', [messageId])).rows).toHaveLength(1);
    await query("UPDATE messages SET read_changed_at = NOW()-interval '1 minute', star_changed_at = NOW()-interval '1 minute' WHERE id = $1", [messageId]);
    await query('UPDATE mail_flag_readbacks SET next_attempt_at = NOW() WHERE message_id = $1', [messageId]);
    const readMessageFlags = vi.fn(async () => ({ isRead: false, isStarred: false }));
    const restarted = mockImapManager({ readMessageFlags, setFlag: vi.fn(), broadcast: vi.fn() });
    await drainMailFlagReadbacks({ manager: restarted }, 25, accountId);
    expect(readMessageFlags).toHaveBeenCalledWith(expect.objectContaining({ id: accountId }), '1', 'INBOX', '7');
    expect(restarted.setFlag).not.toHaveBeenCalled();
    expect(await message()).toEqual({ is_read: false, is_starred: false });
    expect((await query('SELECT message_id FROM mail_flag_readbacks WHERE message_id = $1', [messageId])).rows).toHaveLength(0);
    expect((await query("SELECT unread_count FROM folders WHERE account_id = $1 AND path = 'INBOX'", [accountId])).rows[0].unread_count).toBe(1);
    expect(restarted.broadcast).toHaveBeenCalledWith(expect.objectContaining({ type: 'message_flags', accountId }), userId);
  });

  it('preserves the same durable obligation when a metadata upsert suppresses flags', async () => {
    await upsertIngestedMessageRow(account, 'INBOX', {
      uid: 1, messageId: '<old@example.test>', subject: 'Updated metadata',
      fromName: 'Sender', fromEmail: 'sender@example.test', to: [], cc: [], replyTo: [],
      inReplyTo: null, references: null, date: new Date(), snippet: '',
      isRead: false, isStarred: false, hasAttachments: false, flags: [],
      deliveryAddresses: [], senderName: null, senderEmail: null,
    }, { sanitizeHtml: null, textBody: null, attachments: [] });
    expect(await message()).toEqual({ is_read: true, is_starred: true });
    expect((await query('SELECT message_id FROM mail_flag_readbacks WHERE message_id = $1', [messageId])).rows).toHaveLength(1);
    expect((await query('SELECT subject FROM messages WHERE id = $1', [messageId])).rows[0].subject).toBe('Updated metadata');
  });

  it('applies ordinary unprotected read/star changes and repairs folder counts', async () => {
    await query("UPDATE messages SET read_changed_at = NOW()-interval '1 minute', star_changed_at = NOW()-interval '1 minute' WHERE id = $1", [messageId]);
    expect(await manager._applyFlagUpdates(account, 'INBOX', [{ uid: 1, isRead: false, isStarred: false }])).toBe(1);
    expect(await message()).toEqual({ is_read: false, is_starred: false });
    expect((await query("SELECT unread_count FROM folders WHERE account_id = $1 AND path = 'INBOX'", [accountId])).rows[0].unread_count).toBe(1);
    expect((await query('SELECT message_id FROM mail_flag_readbacks WHERE message_id = $1', [messageId])).rows).toHaveLength(0);
  });

  it('applies each row of a multi-row upsert with its own flags, not the first row\'s', async () => {
    await query(`INSERT INTO messages(account_id,uid,folder,message_id,subject,flags)
      VALUES ($1,400,'INBOX','<bulk400@example.test>','old 400',$2::jsonb),
             ($1,401,'INBOX','<bulk401@example.test>','old 401',$3::jsonb)`,
    [accountId, JSON.stringify(['\\Seen']), JSON.stringify(['\\Flagged'])]);
    try {
      const outcomes = await ingestPreparedMessages(account, 'INBOX', [
        preparedEntry(400, '<bulk400@example.test>', 'new 400', ['\\Flagged']),
        preparedEntry(401, '<bulk401@example.test>', 'new 401', ['\\Seen']),
      ]);
      expect(outcomes.map(outcome => Boolean(outcome.row))).toEqual([true, true]);
      const rows = await query<{ uid: string; subject: string; flags: string[] }>(
        'SELECT uid, subject, flags FROM messages WHERE account_id = $1 AND uid IN (400,401) ORDER BY uid', [accountId]);
      expect(rows.rows.map(row => ({ uid: Number(row.uid), subject: row.subject, flags: row.flags }))).toEqual([
        { uid: 400, subject: 'new 400', flags: ['\\Flagged'] },
        { uid: 401, subject: 'new 401', flags: ['\\Seen'] },
      ]);
    } finally {
      await query('DELETE FROM messages WHERE account_id = $1 AND uid IN (400,401)', [accountId]);
    }
  });

  it('rolls back only the failing row of a page', async () => {
    await query(`INSERT INTO messages(account_id,uid,folder,message_id,subject)
      VALUES ($1,410,'INBOX','<bulk410@example.test>','old 410')`, [accountId]);
    try {
      const outcomes = await ingestPreparedMessages(account, 'INBOX', [
        preparedEntry(410, '<bulk410@example.test>', 'new 410', ['\\Seen']),
        // NULL uid violates messages.uid NOT NULL: a row-level data failure.
        preparedEntry(null, '<bulk411@example.test>', 'bad', []),
        preparedEntry(412, '<bulk412@example.test>', 'new 412', ['\\Seen']),
      ]);
      expect(outcomes.map(outcome => Boolean(outcome.row))).toEqual([true, false, true]);
      expect(outcomes[1].error).toBeTruthy();
      const persisted = await query<{ uid: string }>(
        'SELECT uid FROM messages WHERE account_id = $1 AND uid IN (410,412) ORDER BY uid', [accountId]);
      expect(persisted.rows.map(row => Number(row.uid))).toEqual([410, 412]);
    } finally {
      await query('DELETE FROM messages WHERE account_id = $1 AND uid IN (410,412)', [accountId]);
    }
  });

  it('keeps a pending durable intent protected after the 30-second window', async () => {
    const { enqueueMailFlagIntent } = await import('./mailFlagState.js');
    await enqueueMailFlagIntent({ userId, accountId, messageId, flag: '\\Seen', value: true });
    await query("UPDATE messages SET read_changed_at = NOW()-interval '1 minute', star_changed_at = NOW()-interval '1 minute' WHERE id = $1", [messageId]);
    await manager._applyFlagUpdates(account, 'INBOX', [{ uid: 1, isRead: false, isStarred: false }]);
    expect(await message()).toEqual({ is_read: true, is_starred: false });
    expect((await query('SELECT message_id FROM mail_flag_readbacks WHERE message_id = $1', [messageId])).rows).toHaveLength(1);
  });

  it('replaces the recheck token on every observation and clears only the matching one', async () => {
    await requireUidEpochRecheck(accountId, 'INBOX');
    const first = await readUidEpochRecheck(accountId, 'INBOX');
    // A repeated observation (after an in-flight run's UID search) must not keep
    // the token that run captured.
    await requireUidEpochRecheck(accountId, 'INBOX');
    const second = await readUidEpochRecheck(accountId, 'INBOX');
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);

    await clearUidEpochRecheck(accountId, 'INBOX', first);
    expect(await readUidEpochRecheck(accountId, 'INBOX')).toBe(second);
    await clearUidEpochRecheck(accountId, 'INBOX', second);
    expect(await readUidEpochRecheck(accountId, 'INBOX')).toBeNull();
  });

  it('marks selectable folders for recovery even when they are empty right now', async () => {
    // In-flight work can populate an empty folder after the snapshot; marking
    // every selectable folder is what covers those later rows.
    await query("INSERT INTO folders(account_id,path,name) VALUES($1,'Archive','Archive') ON CONFLICT DO NOTHING", [accountId]);
    await requireUidEpochRecheckForAllFolders(accountId);
    const markers = await query<{ key: string }>(
      "SELECT key FROM account_maintenance_state WHERE account_id = $1 AND key LIKE 'uid_epoch_recheck:%' ORDER BY key",
      [accountId],
    );
    expect(markers.rows.map(row => row.key)).toEqual(expect.arrayContaining([
      uidEpochRecheckKey('Archive'),
      uidEpochRecheckKey('INBOX'),
    ]));
    await query("DELETE FROM account_maintenance_state WHERE account_id = $1 AND key LIKE 'uid_epoch_recheck:%'", [accountId]);
  });

  it('recovers a duplicate view after a cancelled partial purge', async () => {
    const gmailAccountId = randomUUID();
    await query(`INSERT INTO email_accounts(id,user_id,name,email_address,protocol,imap_host,mail_transport)
      VALUES($1,$2,'Gmail recovery','gmail-recovery@example.test','imap','imap.gmail.com','imap_smtp')`, [gmailAccountId, userId]);
    const waitFor = async (predicate: () => Promise<boolean>, label: string) => {
      const deadline = Date.now() + 5000;
      while (!(await predicate())) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    };
    try {
      // All Mail starts empty and an on-demand sync is in flight while removal
      // begins: its rows land during the drain, after the removal fence.
      await query(`INSERT INTO folders(account_id,path,name,uid_validity)
        VALUES($1,'INBOX','Inbox',11),($1,'[Gmail]/All Mail','All Mail',12)`, [gmailAccountId]);
      await query(`INSERT INTO messages(account_id,uid,folder,message_id,subject)
        VALUES($1,1,'INBOX','<recovery-1@example.test>','one')`, [gmailAccountId]);
      const generation = (await query<{ deletion_generation: string }>(
        'UPDATE email_accounts SET deletion_requested_at = NOW(), deletion_generation = gen_random_uuid() WHERE id = $1 RETURNING deletion_generation',
        [gmailAccountId],
      )).rows[0].deletion_generation;
      const removalManager = new ImapManager({ clients: new Set() });
      clearInterval(removalManager._healthCheckTimer);
      clearInterval(removalManager._snippetSchedulerTimer);
      removalManager.onDemandSyncing.add(`${gmailAccountId}:[Gmail]/All Mail`);
      const inFlightSync = (async () => {
        await new Promise(resolve => setTimeout(resolve, 20));
        await query(`INSERT INTO messages(account_id,uid,folder,message_id,subject)
          VALUES($1,2,'[Gmail]/All Mail','<recovery-2@example.test>','two'),
                 ($1,3,'[Gmail]/All Mail','<recovery-3@example.test>','three')`, [gmailAccountId]);
        removalManager.onDemandSyncing.delete(`${gmailAccountId}:[Gmail]/All Mail`);
      })();
      await expect(removalManager.waitForAccountQuiescence(gmailAccountId, 5000)).resolves.toBe(true);
      await inFlightSync;
      // Marking runs after the drain (as the route does), so the rows the
      // in-flight sync wrote are visible and the folder gets its recheck.
      await requireUidEpochRecheckForAllFolders(gmailAccountId);
      expect(await readUidEpochRecheck(gmailAccountId, '[Gmail]/All Mail')).toBeTruthy();

      // Slow each batch so the second session provably cancels mid-purge.
      await query(`CREATE OR REPLACE FUNCTION _flags_purge_delay() RETURNS trigger AS $$
        BEGIN PERFORM pg_sleep(0.3); RETURN OLD; END; $$ LANGUAGE plpgsql;`);
      await query(`CREATE TRIGGER _flags_purge_delay_trigger BEFORE DELETE ON messages
        FOR EACH ROW WHEN (OLD.account_id = '${gmailAccountId}'::uuid) EXECUTE FUNCTION _flags_purge_delay();`);
      const purge = purgeAccountMailRows(userId, gmailAccountId, { batchSize: 1, expectedGeneration: generation });
      await waitFor(async () => (await query(
        "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND state = 'active' AND query LIKE 'DELETE FROM messages%'",
      )).rows.length > 0, 'an active purge batch');
      const canceller = await pool.connect();
      try {
        const cancellerPid = (await canceller.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
        const cancel = canceller.query('UPDATE email_accounts SET deletion_requested_at = NULL, deletion_generation = NULL WHERE id = $1', [gmailAccountId]);
        cancel.catch(() => {});
        await waitFor(async () => (await query(
          "SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'", [cancellerPid],
        )).rows.length > 0, 'the cancellation to wait for the batch lock');
        await expect(purge).resolves.toMatchObject({ cancelled: true });
        await cancel;
      } finally {
        canceller.release();
      }

      // The recovery requirement survived the cancellation...
      expect(await readUidEpochRecheck(gmailAccountId, '[Gmail]/All Mail')).toBeTruthy();
      const accountRow = (await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id = $1', [gmailAccountId])).rows[0];
      // ...and it is the ONLY reason the gate re-enables backfill: INBOX is
      // marked complete and its own recheck is gone.
      await query(
        `INSERT INTO account_maintenance_state(account_id,key,completed_at) VALUES($1,$2,NOW())
         ON CONFLICT (account_id,key) DO UPDATE SET completed_at = NOW()`,
        [gmailAccountId, backfillCompleteKey('INBOX', 11)],
      );
      await query('DELETE FROM account_maintenance_state WHERE account_id = $1 AND key = $2', [gmailAccountId, uidEpochRecheckKey('INBOX')]);
      await expect(ImapManager.prototype._shouldAutoBackfillOnConnect.call({}, accountRow)).resolves.toBe(true);
      // ...and the pass visits the normally skipped duplicate view.
      const recoveryManager = new ImapManager({ clients: new Set() });
      clearInterval(recoveryManager._healthCheckTimer);
      clearInterval(recoveryManager._snippetSchedulerTimer);
      vi.spyOn(recoveryManager, 'backfillMessages').mockResolvedValue('complete');
      vi.spyOn(recoveryManager, 'refreshBulkFlags').mockResolvedValue(undefined);
      vi.spyOn(recoveryManager, 'startSnippetIndexer').mockResolvedValue(undefined);
      await recoveryManager.backfillAllFolders(accountRow);
      expect(recoveryManager.backfillMessages).toHaveBeenCalledWith(accountRow, '[Gmail]/All Mail');
    } finally {
      await query('DROP TRIGGER IF EXISTS _flags_purge_delay_trigger ON messages');
      await query('DROP FUNCTION IF EXISTS _flags_purge_delay()');
      await query('DELETE FROM email_accounts WHERE id = $1', [gmailAccountId]);
    }
  });
});
