import { subscribeMailStateChanges } from '../../mailStateEvents.js';
// Real PostgreSQL tests for the Gmail API label/message vertical (P08). The
// provider is faked at the HTTP boundary; label projection, the collection links,
// the history cursor, the baseline checkpoint, the lease and the message rows are
// real, and the assertions read the persisted projection exactly as the mail list
// would.
//
// Run with:
//   DB_HOST=127.0.0.1 DB_PORT=55432 DB_NAME=inboxora_gmail_gate DB_USER=mailflow_test DB_PASSWORD=mailflow_test \
//     npx vitest run src/services/providers/google/gmailMailSync.integration.test.ts

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'crypto';
import type { PoolClient } from 'pg';
import { pool } from '../../db.js';
import { drainMailFlagReadbacks, enqueueMailFlagIntent } from '../../mailFlagState.js';
import {
  GOOGLE_GRANT_AUDIENCE,
  GOOGLE_ISSUER,
  storeOAuthGrant,
  upsertProviderConnection,
} from '../../providerAuthService.js';
import { acquireSyncLease, ensureSyncState } from '../../syncCoordinator.js';
import { listMessages } from '../../messageService.js';
import { labelMembershipReport } from '../../providerLabelMembership.js';
import {
  applyGmailThread,
  reconcileGmailMailVisibility,
  gmailLabelIdForPath,
  syncGmailMailLabels,
  syncGmailMailLabelsForAccount,
  syncGmailMailMessagesForAccount,
} from './gmailMailSync.js';

/**
 * The provider move the block list performs, mocked at **its own** boundary.
 *
 * `moveGmailMessageToLabel` builds its own Gmail client, so the HTTP fake this suite uses for the synchronisation
 * cannot intercept it. Mocking it here still lets the case prove what matters: the engine ran on a real
 * synchronisation's rows, resolved the right message and asked the provider for the right destination. The mock
 * also **flips the mailbox state** the HTTP fake reports, because a real move changes it — and a fake that keeps
 * listing the message under INBOX would have the synchronisation's own reconcile put it back.
 */
const movedToTrash = vi.hoisted(() => ({ value: false }));
const moveGmailMessageToLabelMock = vi.hoisted(() => vi.fn(async () => {
  movedToTrash.value = true;
  return { moved: true as const, folder: 'Trash' };
}));
vi.mock('./gmailMailMove.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./gmailMailMove.js')>()),
  moveGmailMessageToLabel: moveGmailMessageToLabelMock,
}));

const hasPg = process.env.DB_HOST && process.env.DB_NAME;
const describeOrSkip = hasPg ? describe : describe.skip;

const USER_ID = '00000000-0000-0000-0000-0000000005c1';
const ACCOUNT_ID = '00000000-0000-0000-0000-0000000005c2';
const CONFIG = { clientId: 'client-1', clientSecret: 'secret-1', redirectUri: 'https://inboxora.example/oauth/google/callback' };
const originalKey = process.env.ENCRYPTION_KEY;

function json(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, headers: new Headers(), json: async () => body } as Response;
}

interface Route {
  match: RegExp;
  handle: (url: URL) => Response | Promise<Response>;
}

/**
 * A fake Gmail API routed by path, because one sync run interleaves label, profile,
 * list, thread and history calls and a call-order fake would encode an ordering the
 * adapter is deliberately free to choose.
 */
function fakeGmail(routes: Route[]): { fetchImpl: typeof fetch; urls: string[] } {
  const urls: string[] = [];
  const fetchImpl = async (input: string): Promise<Response> => {
    const raw = String(input);
    urls.push(raw);
    const url = new URL(raw);
    const route = routes.find(candidate => candidate.match.test(url.pathname));
    if (!route) throw new Error(`Unexpected Gmail call: ${raw}`);
    return route.handle(url);
  };
  return { fetchImpl: fetchImpl as unknown as typeof fetch, urls };
}

async function autocommit<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try { return await fn(client); } finally { client.release(); }
}

async function inTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function seedConnection(): Promise<string> {
  return inTransaction(async client => {
    const connectionId = await upsertProviderConnection(client, {
      userId: USER_ID, provider: 'google', issuer: GOOGLE_ISSUER, subject: 'google-sub-mail',
    });
    await storeOAuthGrant(client, {
      connectionId,
      audience: GOOGLE_GRANT_AUDIENCE,
      accessToken: 'google-access-valid',
      refreshToken: 'google-refresh-1',
      expiresAt: new Date(Date.now() + 3600_000),
      scopes: ['https://www.googleapis.com/auth/gmail.modify'],
      clientIdAtIssue: CONFIG.clientId,
    });
    await client.query(
      `INSERT INTO email_accounts (id, user_id, name, email_address, protocol, imap_host, mail_transport, provider_connection_id)
       VALUES ($1, $2, 'Gmail', 'sam@gmail.test', 'imap', 'imap.gmail.com', 'gmail_api', $3)
       ON CONFLICT (id) DO UPDATE SET provider_connection_id = EXCLUDED.provider_connection_id, mail_transport = 'gmail_api'`,
      [ACCOUNT_ID, USER_ID, connectionId],
    );
    return connectionId;
  });
}

interface StoredMessage {
  provider_message_id: string;
  folder: string;
  thread_id: string | null;
  thread_key: string;
  provider_thread_id: string | null;
  provider_labels: string[] | null;
  subject: string | null;
  is_read: boolean;
  is_starred: boolean;
  has_attachments: boolean;
}

async function storedMessages(): Promise<StoredMessage[]> {
  const result = await autocommit(client => client.query<StoredMessage>(
    `SELECT provider_message_id, folder, thread_id, thread_key, provider_thread_id, provider_labels,
            subject, is_read, is_starred, has_attachments
       FROM messages WHERE account_id = $1 ORDER BY provider_message_id`,
    [ACCOUNT_ID],
  ));
  return result.rows;
}

async function storedFolders(): Promise<Array<{ path: string; name: string; special_use: string | null }>> {
  const result = await autocommit(client => client.query<{ path: string; name: string; special_use: string | null }>(
    'SELECT path, name, special_use FROM folders WHERE account_id = $1 ORDER BY path', [ACCOUNT_ID],
  ));
  return result.rows;
}

const LABELS = {
  labels: [
    { id: 'INBOX', name: 'Inbox', type: 'system', messagesTotal: 2, messagesUnread: 1 },
    { id: 'SENT', name: 'Sent', type: 'system', messagesTotal: 0, messagesUnread: 0 },
    { id: 'DRAFT', name: 'Drafts', type: 'system' },
    { id: 'TRASH', name: 'Trash', type: 'system' },
    { id: 'SPAM', name: 'Spam', type: 'system' },
    { id: 'STARRED', name: 'Starred', type: 'system' },
    { id: 'IMPORTANT', name: 'Important', type: 'system' },
    { id: 'UNREAD', name: 'Unread', type: 'system' },
    { id: 'Label_1', name: 'Work', type: 'user', messagesTotal: 0, messagesUnread: 0 },
  ],
};

// The same account after `Work` was deleted and `Private` created: every other label
// is unchanged, so the only reconciliation is the one under test.
const labelless = {
  labels: [
    ...LABELS.labels.filter(label => label.id !== 'Label_1'),
    { id: 'Label_2', name: 'Private', type: 'user', messagesTotal: 0, messagesUnread: 0 },
  ],
};

function message(id: string, threadId: string, labelIds: string[], overrides: Record<string, unknown> = {}) {
  return {
    id,
    threadId,
    labelIds,
    snippet: `snippet ${id}`,
    internalDate: String(Date.UTC(2026, 8, 1, 9, 0)),
    payload: {
      mimeType: 'text/plain',
      headers: [
        { name: 'From', value: `${id}@example.test` },
        { name: 'To', value: 'me@example.test' },
        { name: 'Subject', value: `Subject ${id}` },
        { name: 'Message-ID', value: `<${id}@example.test>` },
      ],
    },
    ...overrides,
  };
}

describeOrSkip('Gmail API label and message ingest (PostgreSQL)', () => {
  beforeAll(async () => {
    process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
    await autocommit(client => client.query(
      `INSERT INTO users (id, username) VALUES ($1, 'gmail-api-user') ON CONFLICT (id) DO NOTHING`,
      [USER_ID],
    ));
  });

  afterAll(async () => {
    await autocommit(client => client.query('DELETE FROM users WHERE id = $1', [USER_ID]));
    if (originalKey === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = originalKey;
  });

  beforeEach(async () => {
    moveGmailMessageToLabelMock.mockClear();
    await autocommit(async client => {
      await client.query('DELETE FROM provider_connections WHERE user_id = $1', [USER_ID]);
      await client.query('DELETE FROM email_accounts WHERE user_id = $1', [USER_ID]);
    });
  });

  it('projects labels into the local model and links each by its immutable id', async () => {
    const connectionId = await seedConnection();
    const provider = fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]);

    const results = await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: provider.fetchImpl });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ accountId: ACCOUNT_ID, labels: 6, created: 6, updated: 0, renamed: 0 });

    // The system mailboxes keep the canonical local paths the rest of the
    // application compares against; STARRED/IMPORTANT/UNREAD are not folders.
    expect(await storedFolders()).toEqual([
      { path: 'Drafts', name: 'Drafts', special_use: '\\Drafts' },
      { path: 'INBOX', name: 'Inbox', special_use: '\\Inbox' },
      { path: 'Sent', name: 'Sent', special_use: '\\Sent' },
      { path: 'Spam', name: 'Spam', special_use: '\\Junk' },
      { path: 'Trash', name: 'Trash', special_use: '\\Trash' },
      { path: 'Work', name: 'Work', special_use: null },
    ]);

    const links = await autocommit(client => client.query<{ remote_id: string; local_folder_id: string | null }>(
      `SELECT remote_id, local_folder_id FROM integration_collections
        WHERE connection_id = $1 AND kind = 'mail_label' ORDER BY remote_id`, [connectionId],
    ));
    expect(links.rows.map(row => row.remote_id)).toEqual(['DRAFT', 'INBOX', 'Label_1', 'SENT', 'SPAM', 'TRASH']);
    for (const row of links.rows) expect(row.local_folder_id).not.toBeNull();

    expect(await gmailLabelIdForPath({ connectionId, accountId: ACCOUNT_ID, path: 'Work' })).toBe('Label_1');
  });

  it('is idempotent and keeps a renamed label on the same local folder', async () => {
    const connectionId = await seedConnection();
    await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl });
    const first = await storedFolders();

    const second = await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl });
    // The listing is identical, so the snapshot is compared and not applied again.
    expect(second[0]).toMatchObject({ created: 0, updated: 0, changed: false });
    expect(await storedFolders()).toEqual(first);

    // A rename is a display-name change on the same immutable id: the folder keeps
    // its identity and its messages, and only the path follows.
    await autocommit(client => client.query(
      `INSERT INTO messages (account_id, uid, folder, subject, provider_message_id, provider_labels)
       VALUES ($1, 42, 'Work', 'Report', 'm9', ARRAY['Label_1'])`, [ACCOUNT_ID],
    ));
    const renamed = { labels: LABELS.labels.map(label => label.id === 'Label_1' ? { ...label, name: 'Business' } : label) };
    const third = await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(renamed) }]).fetchImpl });
    expect(third[0]).toMatchObject({ renamed: 1, relocatedMessages: 1 });
    expect((await storedFolders()).map(row => row.path)).toContain('Business');
    expect((await storedMessages())[0]?.folder).toBe('Business');
  });

  it('re-homes the messages of a deleted label instead of dropping them', async () => {
    const connectionId = await seedConnection();
    await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl });

    // One message still carries another label; one is now archived; one never came
    // from the API and must be left alone.
    await autocommit(async client => {
      await client.query(
        `INSERT INTO messages (account_id, uid, folder, subject, provider_message_id, provider_labels)
         VALUES ($1, 11, 'Work', 'Still labelled', 'm1', ARRAY['Label_1','Label_2'])`, [ACCOUNT_ID]);
      await client.query(
        `INSERT INTO messages (account_id, uid, folder, subject, provider_message_id, provider_labels)
         VALUES ($1, 12, 'Work', 'Archived now', 'm2', ARRAY['STARRED'])`, [ACCOUNT_ID]);
      await client.query(
        `INSERT INTO messages (account_id, uid, folder, subject, provider_message_id)
         VALUES ($1, 13, 'Work', 'No label set', 'm3')`, [ACCOUNT_ID]);
    });

    const result = await syncGmailMailLabels({
      userId: USER_ID, connectionId, config: CONFIG,
      fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(labelless) }]).fetchImpl,
    });
    expect(result[0]).toMatchObject({ deleted: 1, relocatedMessages: 2 });

    const rows = await storedMessages();
    // `Work` is gone, but its mail was not deleted. Keep the labelless copy in
    // the virtual Archive and leave uncertain legacy ownership unchanged.
    expect(rows.map(row => [row.provider_message_id, row.folder])).toEqual([
      ['m1', 'Private'],
      ['m2', 'Work'],
      ['m3', 'Work'],
    ]);
    const archived = await listMessages({ userId: USER_ID, accountId: ACCOUNT_ID, folder: 'Archive' });
    expect(archived.messages.map(row => row.subject)).toContain('Archived now');
    expect((await pool.query("SELECT is_deleted,is_archived,provider_labels FROM messages WHERE account_id=$1 AND provider_message_id='m2'", [ACCOUNT_ID])).rows)
      .toEqual([{ is_deleted: false, is_archived: true, provider_labels: ['STARRED'] }]);
    expect((await storedFolders()).map(row => row.path)).toEqual(['Drafts', 'INBOX', 'Private', 'Sent', 'Spam', 'Trash']);
    const links = await autocommit(client => client.query(
      `SELECT remote_id FROM integration_collections WHERE connection_id = $1 AND kind = 'mail_label'`, [connectionId]));
    expect(links.rows.map(row => row.remote_id).sort()).toEqual(['DRAFT', 'INBOX', 'Label_2', 'SENT', 'SPAM', 'TRASH']);
  });

  it('re-homes a deleted label larger than one batch with set-based statements', async () => {
    const connectionId = await seedConnection();
    await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl });

    // More rows than GMAIL_REHOME_BATCH (500), every one still carrying Private,
    // so the re-home must commit in more than one bounded batch.
    await autocommit(client => client.query(
      `INSERT INTO messages (account_id, uid, folder, subject, provider_message_id, provider_labels)
       SELECT $1, n, 'Work', 'Batch ' || n, 'batch-' || n, ARRAY['Label_1','Label_2']
         FROM generate_series(1, 510) n`, [ACCOUNT_ID]));

    const result = await syncGmailMailLabels({
      userId: USER_ID, connectionId, config: CONFIG,
      fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(labelless) }]).fetchImpl,
    });
    expect(result[0]).toMatchObject({ deleted: 1, relocatedMessages: 510 });
    const moved = await autocommit(client => client.query<{ count: number; moved: number }>(
      `SELECT COUNT(*)::int AS count, COUNT(*) FILTER (WHERE folder = 'Private')::int AS moved
         FROM messages WHERE account_id = $1 AND provider_message_id LIKE 'batch-%'`, [ACCOUNT_ID]));
    expect(moved.rows[0]).toEqual({ count: 510, moved: 510 });
  });

  it('publishes an owner-scoped invalidation after a real Gmail baseline commit', async () => {
    const connectionId = await seedConnection();
    await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG,
      fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl });
    const delivered: string[] = [];
    const stop = subscribeMailStateChanges(USER_ID, event => { delivered.push(event.accountId); });
    const wrongOwner: string[] = [];
    const stopOther = subscribeMailStateChanges('pr14-unrelated-owner', event => { wrongOwner.push(event.accountId); });
    try {
      const inbox = message('pr14-gmail', 'pr14-thread', ['UNREAD', 'INBOX']);
      const provider = fakeGmail([
        { match: /\/profile$/, handle: () => json({ historyId: '1400' }) },
        { match: /\/messages$/, handle: url => json(!url.searchParams.get('labelIds') || url.searchParams.get('labelIds') === 'INBOX'
          ? { messages: [{ id: 'pr14-gmail', threadId: 'pr14-thread' }] } : { messages: [] }) },
        { match: /\/threads\/pr14-thread$/, handle: () => json({ id: 'pr14-thread', historyId: '1400', messages: [inbox] }) },
      ]);
      const result = await syncGmailMailMessagesForAccount({ userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: provider.fetchImpl });
      expect(result.created).toBe(1);
      await new Promise(resolve => setTimeout(resolve, 350));
      expect(delivered.length).toBeGreaterThan(0);
      expect(delivered.every(id => id === ACCOUNT_ID)).toBe(true);
      expect(wrongOwner).toEqual([]);
      expect((await storedMessages()).find(row => row.provider_message_id === 'pr14-gmail')).toMatchObject({ folder: 'INBOX', is_read: false });
    } finally { stop(); stopOther(); }
  });



  it.each([false, true])('persists suppressed Gmail flags across empty history (durable intent=%s)', async durable => {
    const connectionId = await seedConnection();
    await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl });
    const context = { accountId: ACCOUNT_ID, pathByLabelId: new Map([['INBOX', 'INBOX']]) };
    const applied = await inTransaction(client => applyGmailThread(client, context, { id: 't1', messages: [message('m1', 't1', ['UNREAD', 'INBOX'])] }));
    const rowId = applied.rowIds[0];
    if (durable) for (const flag of ['\\Seen', '\\Flagged']) {
      await enqueueMailFlagIntent({ userId: USER_ID, accountId: ACCOUNT_ID, messageId: rowId, flag, value: true });
    }
    await autocommit(client => client.query(
      `UPDATE messages SET is_read=true,is_starred=true,read_changed_at=NOW()-make_interval(secs=>$2),star_changed_at=NOW()-make_interval(secs=>$2) WHERE id=$1`,
      [rowId, durable ? 60 : 0],
    ));
    const syncStateId = await inTransaction(client => ensureSyncState(client, { userId: USER_ID, connectionId, accountId: ACCOUNT_ID, feature: 'mail', coverage: 'history' }));
    await autocommit(client => client.query("UPDATE sync_states SET cursor='1000' WHERE id=$1", [syncStateId]));
    const changed = fakeGmail([
      { match: /\/history$/, handle: () => json({ historyId: '1001', history: [{ id: '1001', labelsAdded: [{ message: { id: 'm1', threadId: 't1' }, labelIds: ['UNREAD'] }] }] }) },
      { match: /\/messages\/m1$/, handle: () => json({ id: 'm1', threadId: 't1', labelIds: ['UNREAD', 'INBOX'] }) },
    ]);
    await syncGmailMailMessagesForAccount({ userId: USER_ID, accountId: ACCOUNT_ID, connectionId, config: CONFIG, fetchImpl: changed.fetchImpl });
    // A flag-only history entry reads the message, never the thread.
    expect(changed.urls.some(raw => new URL(raw).pathname.endsWith('/threads/t1'))).toBe(false);
    expect((await storedMessages())[0]).toMatchObject({ is_read: true, is_starred: true });
    expect((await autocommit(client => client.query('SELECT * FROM mail_flag_readbacks WHERE message_id=$1', [rowId]))).rows).toHaveLength(1);
    if (durable) return; // An active intent must stay protected until its worker settles it.
    await autocommit(client => client.query("UPDATE messages SET read_changed_at=NOW()-interval '1 minute',star_changed_at=NOW()-interval '1 minute' WHERE id=$1", [rowId]));
    await syncGmailMailMessagesForAccount({ userId: USER_ID, accountId: ACCOUNT_ID, connectionId, config: CONFIG,
      fetchImpl: fakeGmail([{ match: /\/history$/, handle: () => json({ historyId: '1002', history: [] }) }]).fetchImpl,
    });
    await autocommit(client => client.query('UPDATE mail_flag_readbacks SET next_attempt_at=NOW() WHERE message_id=$1', [rowId]));
    let reads = 0;
    await drainMailFlagReadbacks({
      manager: { setFlag: async () => {}, _resolveFlagPush() {}, _enqueueFlagPush() {}, readMessageFlags: async () => null },
      read: async () => { reads += 1; return { isRead: false, isStarred: false }; },
    }, 25, ACCOUNT_ID);
    expect(reads).toBe(1);
    expect((await storedMessages())[0]).toMatchObject({ is_read: false, is_starred: false });
    expect((await autocommit(client => client.query('SELECT * FROM mail_flag_readbacks WHERE message_id=$1', [rowId]))).rows).toEqual([]);
  });


  it.each([false, true])('does not let a stale thread resurrect archived Gmail mail (move journal=%s)', async newerMove => {
    const connectionId = await seedConnection();
    await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl });
    const context = { accountId: ACCOUNT_ID, pathByLabelId: new Map([['INBOX', 'INBOX']]) };
    const applied = await inTransaction(client => applyGmailThread(client, context, { id: 't1', messages: [message('m1', 't1', [])] }));
    const rowId = applied.rowIds[0];
    if (newerMove) await autocommit(client => client.query(
      `INSERT INTO provider_operations (user_id,account_id,resource_type,resource_id,operation,status,payload)
       VALUES ($1,$2,'message',$3,'update','committed',$4::jsonb)`,
      [USER_ID, ACCOUNT_ID, rowId, JSON.stringify({ providerMessageId: 'm1', addLabelIds: [], removeLabelIds: ['INBOX'] })],
    ));
    // This thread response began before the archive. Applying it must leave both
    // visibility and label membership alone until an independent current read.
    await inTransaction(client => applyGmailThread(client, context, { id: 't1', messages: [message('m1', 't1', ['INBOX'])] }));
    const stale = await autocommit(client => client.query('SELECT is_archived,provider_labels FROM messages WHERE id=$1', [rowId]));
    expect(stale.rows[0]).toEqual({ is_archived: true, provider_labels: [] });
    const provider = fakeGmail([{ match: /\/messages\/m1$/, handle: () => json(message('m1', 't1', ['INBOX'])) }]);
    expect(await reconcileGmailMailVisibility({ userId: USER_ID, accountId: ACCOUNT_ID, connectionId, config: CONFIG, fetchImpl: provider.fetchImpl })).toBe(newerMove ? 0 : 1);
    const current = await autocommit(client => client.query('SELECT is_archived FROM messages WHERE id=$1', [rowId]));
    expect(current.rows[0]?.is_archived).toBe(newerMove);
    expect(provider.urls).toHaveLength(newerMove ? 0 : 1);
  });

  it('recovers a hidden Gmail row from a current physical read and keeps true archive state', async () => {
    const connectionId = await seedConnection();
    await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl });
    const context = { accountId: ACCOUNT_ID, pathByLabelId: new Map([['INBOX', 'INBOX']]) };
    await inTransaction(client => applyGmailThread(client, context, { id: 't1', messages: [message('m1', 't1', ['INBOX'])] }));
    await autocommit(client => client.query('UPDATE messages SET is_deleted = true WHERE account_id = $1', [ACCOUNT_ID]));
    const provider = fakeGmail([{ match: /\/messages\/m1$/, handle: () => json(message('m1', 't1', ['STARRED'])) }]);
    expect(await reconcileGmailMailVisibility({ userId: USER_ID, accountId: ACCOUNT_ID, connectionId, config: CONFIG, fetchImpl: provider.fetchImpl })).toBe(1);
    const current = await autocommit(client => client.query('SELECT is_deleted, is_archived, is_read, is_starred FROM messages WHERE account_id = $1', [ACCOUNT_ID]));
    expect(current.rows).toEqual([{ is_deleted: false, is_archived: true, is_read: true, is_starred: true }]);
    expect(provider.urls).toHaveLength(1);
  });

  it('recovers a present Gmail message whose empty label set is omitted', async () => {
    const connectionId = await seedConnection();
    const context = { accountId: ACCOUNT_ID, pathByLabelId: new Map([['INBOX', 'INBOX']]) };
    await inTransaction(client => applyGmailThread(client, context, { id: 't1', messages: [message('m1', 't1', ['INBOX'])] }));
    await pool.query('UPDATE messages SET is_deleted=true WHERE account_id=$1', [ACCOUNT_ID]);
    const remote = message('m1', 't1', []);
    const { labelIds: _omitted, ...withoutLabels } = remote;
    expect(_omitted).toEqual([]);
    const provider = fakeGmail([{ match: /\/messages\/m1$/, handle: () => json(withoutLabels) }]);
    expect(await reconcileGmailMailVisibility({ userId: USER_ID, accountId: ACCOUNT_ID, connectionId, config: CONFIG, fetchImpl: provider.fetchImpl })).toBe(1);
    expect((await pool.query('SELECT is_deleted,is_archived,is_read,is_starred FROM messages WHERE account_id=$1', [ACCOUNT_ID])).rows)
      .toEqual([{ is_deleted: false, is_archived: true, is_read: true, is_starred: false }]);
  });

  it('backs off an invalid visibility candidate without starving a later valid message', async () => {
    const connectionId = await seedConnection();
    await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl });
    const context = { accountId: ACCOUNT_ID, pathByLabelId: new Map([['INBOX', 'INBOX']]) };
    await inTransaction(client => applyGmailThread(client, context, { id: 't1', messages: [message('m1', 't1', ['INBOX']), message('m2', 't1', ['INBOX'])] }));
    await pool.query('UPDATE messages SET is_deleted=true WHERE account_id=$1', [ACCOUNT_ID]);
    const provider = fakeGmail([{ match: /\/messages\/m[12]$/, handle: url => url.pathname.endsWith('/m1')
      ? json({ id: 'm1', labelIds: null }) : json(message('m2', 't1', ['INBOX', 'UNREAD'])) }]);
    const input = { userId: USER_ID, accountId: ACCOUNT_ID, connectionId, config: CONFIG, fetchImpl: provider.fetchImpl };
    expect(await reconcileGmailMailVisibility(input)).toBe(1);
    const result = await pool.query('SELECT provider_message_id,is_deleted,provider_visibility_checked_at IS NOT NULL AS checked FROM messages WHERE account_id=$1 ORDER BY provider_message_id', [ACCOUNT_ID]);
    expect(result.rows).toEqual([{ provider_message_id: 'm1', is_deleted: true, checked: true }, { provider_message_id: 'm2', is_deleted: false, checked: true }]);
    expect(provider.urls).toHaveLength(2);
    expect(await reconcileGmailMailVisibility(input)).toBe(0);
    expect(provider.urls).toHaveLength(2);
  });

  it.each(['local-change', 'delete-journal', 'connection-change', 'missing'] as const)('rejects a Gmail visibility read after %s', async kind => {
    const connectionId = await seedConnection();
    await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl });
    await inTransaction(client => applyGmailThread(client, { accountId: ACCOUNT_ID, pathByLabelId: new Map([['INBOX', 'INBOX']]) }, {
      id: 't1', messages: [message('m1', 't1', ['INBOX'])],
    }));
    await autocommit(client => client.query('UPDATE messages SET is_deleted = true WHERE account_id = $1', [ACCOUNT_ID]));
    const provider = fakeGmail([{ match: /\/messages\/m1$/, handle: async () => {
      if (kind === 'local-change') await autocommit(client => client.query("UPDATE messages SET folder = 'Trash' WHERE account_id = $1", [ACCOUNT_ID]));
      if (kind === 'connection-change') await autocommit(client => client.query('UPDATE email_accounts SET provider_connection_id = NULL WHERE id = $1', [ACCOUNT_ID]));
      if (kind === 'delete-journal') await autocommit(client => client.query(
        `INSERT INTO provider_operations (user_id, account_id, resource_type, resource_id, operation, status)
         SELECT $1, account_id, 'message', id, 'delete', 'in_flight' FROM messages WHERE account_id = $2`, [USER_ID, ACCOUNT_ID],
      ));
      return kind === 'missing' ? json({ error: { code: 404, message: 'not found' } }, 404)
        : json(message('m1', 't1', ['INBOX']));
    } }]);
    expect(await reconcileGmailMailVisibility({ userId: USER_ID, accountId: ACCOUNT_ID, connectionId, config: CONFIG, fetchImpl: provider.fetchImpl })).toBe(0);
    const current = await autocommit(client => client.query('SELECT is_deleted, folder FROM messages WHERE account_id = $1', [ACCOUNT_ID]));
    expect(current.rows[0]).toEqual({ is_deleted: true, folder: kind === 'local-change' ? 'Trash' : 'INBOX' });
  });


  it('waits for an uncommitted move journal and preserves hidden Gmail visibility', async () => {
    const connectionId = await seedConnection();
    await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl });
    await inTransaction(client => applyGmailThread(client, { accountId: ACCOUNT_ID, pathByLabelId: new Map([['INBOX', 'INBOX']]) }, {
      id: 't1', messages: [message('m1', 't1', ['INBOX'])],
    }));
    await autocommit(client => client.query('UPDATE messages SET is_deleted=true WHERE account_id=$1', [ACCOUNT_ID]));
    const journal = await pool.connect();
    let releaseStarted = () => {};
    const started = new Promise<void>(resolve => { releaseStarted = resolve; });
    let repair: Promise<number> | undefined;
    try {
      await journal.query('BEGIN');
      const pid = (await journal.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const provider = fakeGmail([{ match: /\/messages\/m1$/, handle: async () => {
        await journal.query(`INSERT INTO provider_operations(user_id,account_id,resource_type,resource_id,operation,status,payload)
          SELECT $1,account_id,'message',id,'update','in_flight',$3::jsonb FROM messages WHERE account_id=$2`,
        [USER_ID, ACCOUNT_ID, JSON.stringify({ addLabelIds: ['TRASH'], removeLabelIds: ['INBOX'] })]);
        releaseStarted();
        return json(message('m1', 't1', ['INBOX']));
      } }]);
      repair = reconcileGmailMailVisibility({ userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: provider.fetchImpl });
      await Promise.race([started, repair.then(() => { throw new Error('Recovery completed before journal insert'); })]);
      await vi.waitFor(async () => {
        const blocked = await pool.query<{ waiting: boolean }>(
          'SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))) AS waiting', [pid],
        );
        expect(blocked.rows[0].waiting).toBe(true);
      }, { timeout: 5000, interval: 20 });
      await journal.query('COMMIT');
      expect(await repair).toBe(0);
      const row = await autocommit(client => client.query('SELECT is_deleted FROM messages WHERE account_id=$1', [ACCOUNT_ID]));
      expect(row.rows[0]?.is_deleted).toBe(true);
    } finally {
      await journal.query('ROLLBACK');
      journal.release();
      if (repair) await repair;
    }
  });

  it('builds a baseline from the message list and stores the mailbox history cursor', async () => {
    const connectionId = await seedConnection();
    await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl });

    const inboxMessage = message('m1', 't1', ['UNREAD', 'INBOX']);
    const workMessage = message('m2', 't2', ['Label_1', 'STARRED'], {
      payload: {
        mimeType: 'multipart/mixed',
        headers: [
          { name: 'From', value: 'Ana <ana@example.test>' },
          { name: 'To', value: 'me@example.test' },
          { name: 'Subject', value: 'Design doc' },
          { name: 'Message-ID', value: '<m2@example.test>' },
        ],
        parts: [{ partId: '1', mimeType: 'application/pdf', filename: 'design.pdf' }],
      },
    });

    const provider = fakeGmail([
      { match: /\/profile$/, handle: () => json({ historyId: '1000' }) },
      { match: /\/messages$/, handle: url => json(url.searchParams.get('labelIds') === 'INBOX'
        ? { messages: [{ id: 'm1', threadId: 't1' }] }
        : url.searchParams.get('labelIds') === 'Label_1'
          ? { messages: [{ id: 'm2', threadId: 't2' }] }
          : { messages: [] }) },
      { match: /\/threads\/t1$/, handle: () => json({ id: 't1', historyId: '1000', messages: [inboxMessage] }) },
      { match: /\/threads\/t2$/, handle: () => json({ id: 't2', historyId: '1000', messages: [workMessage] }) },
    ]);

    const result = await syncGmailMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: provider.fetchImpl,
    });
    expect(result).toMatchObject({ mode: 'baseline', fullSync: true, incomplete: false, created: 2, updated: 0, cursor: '1000' });

    const rows = await storedMessages();
    expect(rows.map(row => [row.provider_message_id, row.folder])).toEqual([['m1', 'INBOX'], ['m2', 'Work']]);
    expect(rows[0]).toMatchObject({
      thread_id: 'gmail:t1',
      thread_key: 'gmail:t1',
      provider_thread_id: 't1',
      provider_labels: ['UNREAD', 'INBOX'],
      subject: 'Subject m1',
      is_read: false,
      is_starred: false,
    });
    expect(rows[1]).toMatchObject({
      thread_key: 'gmail:t2',
      is_read: true,
      is_starred: true,
      has_attachments: true,
    });

    // MAIL-02: the message's label set is recorded as membership rows, one per label, with the local folder each
    // label projects into — the durable form the views need, written with the message. Nothing reads it yet.
    const membership = await autocommit(client => client.query<{ provider_message_id: string; label_id: string; folder_path: string | null }>(
      `SELECT m.provider_message_id, ml.label_id, ml.folder_path
         FROM message_labels ml JOIN messages m ON m.id = ml.message_id
        WHERE ml.account_id = $1 ORDER BY m.provider_message_id, ml.label_id`,
      [ACCOUNT_ID],
    ));
    expect(membership.rows).toEqual([
      // m1 carries UNREAD (no local folder) and INBOX (the inbox path).
      { provider_message_id: 'm1', label_id: 'INBOX', folder_path: 'INBOX' },
      { provider_message_id: 'm1', label_id: 'UNREAD', folder_path: null },
      // m2 carries the user label Work, which is a folder here, and STARRED, which is not.
      { provider_message_id: 'm2', label_id: 'Label_1', folder_path: 'Work' },
      { provider_message_id: 'm2', label_id: 'STARRED', folder_path: null },
    ]);

    const state = await autocommit(client => client.query<{ cursor: string | null; page_checkpoint: string | null; last_error_code: string | null }>(
      `SELECT cursor, page_checkpoint, last_error_code FROM sync_states
        WHERE user_id = $1 AND account_id = $2 AND feature = 'mail' AND coverage = 'history'`,
      [USER_ID, ACCOUNT_ID],
    ));
    expect(state.rows[0]).toMatchObject({ cursor: '1000', page_checkpoint: null, last_error_code: null });
  });

  it('fetches a baseline thread once when two labels and All Mail all list it', async () => {
    // The durable `gmail_baseline_seen` check is what this proves: the same thread is
    // listed under INBOX, Work and All Mail, and only the first listing may cost a GET.
    const connectionId = await seedConnection();
    await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl });

    const shared = message('m1', 't1', ['UNREAD', 'INBOX', 'Label_1']);
    const provider = fakeGmail([
      { match: /\/profile$/, handle: () => json({ historyId: '1000' }) },
      { match: /\/messages$/, handle: url => {
        const label = url.searchParams.get('labelIds');
        // INBOX, the user label Work and the account-wide All Mail pass.
        return json(label === 'INBOX' || label === 'Label_1' || label === null
          ? { messages: [{ id: 'm1', threadId: 't1' }] }
          : { messages: [] });
      } },
      { match: /\/threads\/t1$/, handle: () => json({ id: 't1', historyId: '1000', messages: [shared] }) },
    ]);

    const result = await syncGmailMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: provider.fetchImpl,
    });
    expect(result).toMatchObject({ mode: 'baseline', incomplete: false, created: 1, deleted: 0 });

    const threadGets = provider.urls.filter(raw => new URL(raw).pathname.endsWith('/threads/t1'));
    expect(threadGets).toHaveLength(1);
  });

  it('moves a blocked sender’s freshly stored inbox mail to the trash on Gmail (MAIL-01)', async () => {
    // The block list ran only for IMAP accounts until the engine was given a transport port. This is the
    // end-to-end evidence that a native account now honours it: the message arrives through an ordinary baseline
    // and the block list asks Gmail to move it out of the inbox.
    const connectionId = await seedConnection();
    await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl });
    await autocommit(client => client.query(
      'INSERT INTO block_list (user_id, email_address) VALUES ($1, $2)',
      [USER_ID, 'spammer@example.test'],
    ));

    movedToTrash.value = false;
    const spam = () => message('m9', 't9', movedToTrash.value ? ['UNREAD', 'TRASH'] : ['UNREAD', 'INBOX'], {
      payload: { headers: [
        { name: 'From', value: 'Spammer <spammer@example.test>' },
        { name: 'To', value: 'me@example.test' },
        { name: 'Subject', value: 'Buy something' },
        { name: 'Message-ID', value: '<m9@example.test>' },
      ] },
    });
    const provider = fakeGmail([
      { match: /\/profile$/, handle: () => json({ historyId: '1000' }) },
      // The provider's own view: INBOX before the move, TRASH after it.
      { match: /\/messages$/, handle: url => {
        const label = url.searchParams.get('labelIds');
        if (label === 'INBOX') return json(movedToTrash.value ? { messages: [] } : { messages: [{ id: 'm9', threadId: 't9' }] });
        if (label === 'TRASH') return json(movedToTrash.value ? { messages: [{ id: 'm9', threadId: 't9' }] } : { messages: [] });
        return json({ messages: [] });
      } },
      { match: /\/threads\/t9$/, handle: () => json({ id: 't9', historyId: '1000', messages: [spam()] }) },
    ]);

    const result = await syncGmailMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: provider.fetchImpl,
    });
    expect(result.created).toBe(1);

    // The block list reached the provider, by the id the port resolved from the row, into the account's trash.
    expect(moveGmailMessageToLabelMock, 'the block list did not reach the provider').toHaveBeenCalledWith(expect.objectContaining({
      providerMessageId: 'm9',
      destinationPath: 'Trash',
      sourcePath: 'INBOX',
    }));

    // And the message survives the run, filed in Trash rather than in the inbox and rather than deleted.
    const rows = await storedMessages();
    const stored = rows.find(row => row.provider_message_id === 'm9');
    expect(stored, 'the blocked message was deleted instead of re-filed').toBeDefined();
    expect(stored?.folder).toBe('Trash');
    expect(result.deleted).toBe(0);
  });

  it('reports whether a mailbox’s label membership matches what the provider says (MAIL-02)', async () => {
    // The membership table is written before anything reads it, so this check is what makes that safe: it compares
    // each message's own label set against the rows recorded for it, and an account whose membership was never
    // written (synchronised before migration `0116`) shows up instead of looking empty.
    await seedConnection();

    // A provider message with labels and no membership rows at all — the pre-migration state.
    await autocommit(client => client.query(
      `INSERT INTO messages (account_id, uid, folder, provider_message_id, provider_labels, subject)
       VALUES ($1, 9001, 'INBOX', 'legacy-1', ARRAY['INBOX','UNREAD']::text[], 'Before the migration')`,
      [ACCOUNT_ID],
    ));
    const before = await labelMembershipReport(ACCOUNT_ID);
    expect(before).toMatchObject({ messages: 1, rows: 0, missingRows: 1, unrecorded: 1, extraRows: 0 });

    // Records that carry exactly what the message says: complete.
    const message = await autocommit(client => client.query<{ id: string }>(
      `SELECT id FROM messages WHERE account_id = $1 AND provider_message_id = 'legacy-1'`, [ACCOUNT_ID],
    ));
    await autocommit(client => client.query(
      `INSERT INTO message_labels (message_id, account_id, label_id, folder_path)
       VALUES ($1, $2, 'INBOX', 'INBOX'), ($1, $2, 'UNREAD', NULL)`,
      [message.rows[0]!.id, ACCOUNT_ID],
    ));
    expect(await labelMembershipReport(ACCOUNT_ID)).toMatchObject({ messages: 1, rows: 2, missingRows: 0, extraRows: 0, unrecorded: 0 });

    // A row for a label the message no longer carries is a disagreement in the other direction.
    await autocommit(client => client.query(
      `INSERT INTO message_labels (message_id, account_id, label_id, folder_path) VALUES ($1, $2, 'STARRED', NULL)`,
      [message.rows[0]!.id, ACCOUNT_ID],
    ));
    expect(await labelMembershipReport(ACCOUNT_ID)).toMatchObject({ rows: 3, missingRows: 0, extraRows: 1 });
  });

  it('a deleted Gmail thread cannot block six unread messages or the history checkpoint', async () => {
    const connectionId = await seedConnection();
    await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG,
      fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl });
    await inTransaction(async client => {
      const id = await ensureSyncState(client, { userId: USER_ID, connectionId, accountId: ACCOUNT_ID, feature: 'mail', coverage: 'history' });
      await client.query("UPDATE sync_states SET cursor='1000',last_error_code='RESOURCE_NOT_FOUND' WHERE id=$1", [id]);
      await applyGmailThread(client, { accountId: ACCOUNT_ID, pathByLabelId: new Map([['INBOX','INBOX']]) }, {
        id: 'gone', messages: [message('deleted', 'gone', ['INBOX'])],
      });
      await applyGmailThread(client, { accountId: ACCOUNT_ID, pathByLabelId: new Map([['INBOX','INBOX']]) }, {
        id: 'live', messages: Array.from({ length: 6 }, (_, i) => message(`unread-${i}`, 'live', ['INBOX'])),
      });
    });
    const provider = fakeGmail([
      { match: /\/history$/, handle: () => json({ historyId: '1002', history: [
        { id: '1001', messagesDeleted: [{ message: { id: 'deleted', threadId: 'gone' } }] },
        { id: '1002', messagesAdded: [{ message: { id: 'unread-0', threadId: 'live' } }] },
      ] }) },
      { match: /\/threads\/gone$/, handle: () => json({ error: { code: 404, message: 'Not found' } }, 404) },
      { match: /\/threads\/live$/, handle: () => json({ id: 'live', messages:
        Array.from({ length: 6 }, (_, i) => message(`unread-${i}`, 'live', ['INBOX','UNREAD'])) }) },
    ]);
    const result = await syncGmailMailMessagesForAccount({ userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: provider.fetchImpl });
    expect(result).toMatchObject({ mode: 'incremental', incomplete: false, deleted: 1, cursor: '1002' });
    const list = await listMessages({ userId: USER_ID, accountId: ACCOUNT_ID, unreadOnly: true });
    expect(list.total).toBe(6);
    expect((await pool.query("SELECT total_count,unread_count FROM folders WHERE account_id=$1 AND path='INBOX'", [ACCOUNT_ID])).rows)
      .toEqual([{ total_count: 6, unread_count: 6 }]);
    // Real labels.list omits count fields. Discovery must not reset a healthy badge to zero.
    await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG,
      fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json({ labels: LABELS.labels.map(label => ({ id: label.id, name: label.name, type: label.type })) }) }]).fetchImpl });
    expect((await pool.query("SELECT unread_count FROM folders WHERE account_id=$1 AND path='INBOX'", [ACCOUNT_ID])).rows).toEqual([{ unread_count: 6 }]);
    expect(list.messages.every(row => row.account_id === ACCOUNT_ID && row.is_read === false)).toBe(true);
    expect((await pool.query("SELECT cursor,last_error_code,last_success_at IS NOT NULL AS success FROM sync_states WHERE account_id=$1 AND coverage='history'", [ACCOUNT_ID])).rows)
      .toEqual([{ cursor: '1002', last_error_code: null, success: true }]);
  });

  it('continues a baseline when a listed thread disappears before its GET', async () => {
    const connectionId = await seedConnection();
    await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG,
      fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl });
    const provider = fakeGmail([
      { match: /\/profile$/, handle: () => json({ historyId: '2000' }) },
      { match: /\/messages$/, handle: url => json(url.searchParams.get('labelIds') === 'INBOX'
        ? { messages: [{ id: 'gone', threadId: 'gone' }, { id: 'fresh', threadId: 'live' }] } : { messages: [] }) },
      { match: /\/threads\/gone$/, handle: () => json({ error: { code: 404 } }, 404) },
      { match: /\/threads\/live$/, handle: () => json({ id: 'live', messages: [message('fresh','live',['INBOX','UNREAD'])] }) },
    ]);
    expect(await syncGmailMailMessagesForAccount({ userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: provider.fetchImpl }))
      .toMatchObject({ mode: 'baseline', incomplete: false, cursor: '2000', created: 1 });
    expect((await storedMessages()).map(row => [row.provider_message_id,row.is_read])).toEqual([['fresh',false]]);
  });

  it('an unavailable thread without a history deletion cannot erase its local copy', async () => {
    const connectionId = await seedConnection();
    await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG,
      fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl });
    await inTransaction(async client => {
      const id = await ensureSyncState(client, { userId: USER_ID, connectionId, accountId: ACCOUNT_ID, feature: 'mail', coverage: 'history' });
      await client.query("UPDATE sync_states SET cursor='1000' WHERE id=$1", [id]);
      await applyGmailThread(client, { accountId: ACCOUNT_ID, pathByLabelId: new Map([['INBOX','INBOX']]) }, {
        id: 'unavailable', messages: [message('local-copy', 'unavailable', ['INBOX','UNREAD'])],
      });
    });
    const provider = fakeGmail([
      { match: /\/history$/, handle: () => json({ historyId: '1002', history: [
        { id: '1001', labelsAdded: [{ message: { id: 'local-copy', threadId: 'unavailable' }, labelIds: ['INBOX'] }] },
      ] }) },
      { match: /\/threads\/unavailable$/, handle: () => json({ error: { code: 404 } }, 404) },
    ]);
    expect(await syncGmailMailMessagesForAccount({ userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: provider.fetchImpl }))
      .toMatchObject({ deleted: 0, cursor: '1002' });
    expect((await storedMessages()).map(row => [row.provider_message_id,row.is_read])).toEqual([['local-copy',false]]);
  });

  it('a superseded Gmail history worker cannot apply deletion evidence after its last thread read', async () => {
    const connectionId = await seedConnection();
    await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG,
      fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl });
    const syncStateId = await inTransaction(async client => {
      const id = await ensureSyncState(client, { userId: USER_ID, connectionId, accountId: ACCOUNT_ID, feature: 'mail', coverage: 'history' });
      await client.query("UPDATE sync_states SET cursor='1000' WHERE id=$1", [id]);
      await applyGmailThread(client, { accountId: ACCOUNT_ID, pathByLabelId: new Map([['INBOX','INBOX']]) }, {
        id: 'gone', messages: [message('keep-after-takeover', 'gone', ['INBOX','UNREAD'])],
      });
      return id;
    });
    const provider = fakeGmail([
      { match: /\/history$/, handle: () => json({ historyId: '1002', history: [
        { id: '1001', messagesDeleted: [{ message: { id: 'keep-after-takeover', threadId: 'gone' } }] },
      ] }) },
      { match: /\/threads\/gone$/, handle: async () => {
        await pool.query("UPDATE sync_states SET running_generation=running_generation+1,cursor='3000',last_error_code=NULL WHERE id=$1", [syncStateId]);
        return json({ error: { code: 404 } }, 404);
      } },
    ]);
    await expect(syncGmailMailMessagesForAccount({ userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: provider.fetchImpl }))
      .rejects.toMatchObject({ code: 'SYNC_LEASE_LOST' });
    expect((await storedMessages()).map(row => row.provider_message_id)).toEqual(['keep-after-takeover']);
    expect((await pool.query('SELECT cursor,last_error_code FROM sync_states WHERE id=$1', [syncStateId])).rows)
      .toEqual([{ cursor: '3000', last_error_code: null }]);
  });

  it('Gmail UNREAD import does not inherit a read state from another account with the same RFC ID', async () => {
    const connectionId = await seedConnection();
    await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG,
      fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl });
    const other = crypto.randomUUID();
    await pool.query(`INSERT INTO email_accounts(id,user_id,name,email_address,imap_host)
      VALUES($1,$2,'Other mailbox','other@example.test','imap.example.test')`, [other,USER_ID]);
    await pool.query("INSERT INTO messages(account_id,uid,folder,message_id,subject,is_read) VALUES($1,1,'INBOX','<shared@example.test>','Shared subject',true)", [other]);
    await inTransaction(async client => {
      const id = await ensureSyncState(client, { userId: USER_ID, connectionId, accountId: ACCOUNT_ID, feature: 'mail', coverage: 'history' });
      await client.query("UPDATE sync_states SET cursor='1000' WHERE id=$1", [id]);
    });
    const provider = fakeGmail([
      { match: /\/history$/, handle: () => json({ historyId: '1002', history: [
        { id: '1001', messagesAdded: [{ message: { id: 'shared', threadId: 'new-thread' } }] },
      ] }) },
      { match: /\/threads\/new-thread$/, handle: () => json({ id: 'new-thread', messages: [message('shared','new-thread',['INBOX','UNREAD'])] }) },
    ]);
    await syncGmailMailMessagesForAccount({ userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: provider.fetchImpl });
    const gmail = await listMessages({ userId: USER_ID, accountId: ACCOUNT_ID, unreadOnly: true });
    expect(gmail.messages).toHaveLength(1);
    expect(gmail.messages[0]).toMatchObject({ account_id: ACCOUNT_ID, message_id: '<shared@example.test>', is_read: false });
    const others = await listMessages({ userId: USER_ID, accountId: other });
    expect(others.messages).toHaveLength(1);
    expect(others.messages[0]).toMatchObject({ account_id: other, is_read: true });
    expect((await pool.query('SELECT COUNT(*)::int AS count FROM mail_flag_intents WHERE account_id=$1', [ACCOUNT_ID])).rows).toEqual([{ count: 0 }]);
  });

  it('never substitutes other inboxes when the requested Gmail account is disabled', async () => {
    await seedConnection();
    const other = crypto.randomUUID();
    await pool.query(`INSERT INTO email_accounts(id,user_id,name,email_address,imap_host)
      VALUES($1,$2,'Other mailbox','other@example.test','imap.example.test')`, [other,USER_ID]);
    await pool.query("INSERT INTO messages(account_id,uid,folder,subject,message_id,is_read) VALUES($1,1,'INBOX','Other account reply','<other@example.test>',false)", [other]);
    await pool.query('UPDATE email_accounts SET enabled=false WHERE id=$1', [ACCOUNT_ID]);
    expect(await listMessages({ userId: USER_ID, accountId: ACCOUNT_ID })).toEqual({ messages: [], total: 0, hasMore: false, nextCursor: null });
    expect((await listMessages({ userId: USER_ID })).total).toBe(1);
  });

  it('applies an incremental run from the history cursor: a mailbox move and a deletion', async () => {
    const connectionId = await seedConnection();
    await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl });

    const inboxMessage = message('m1', 't1', ['UNREAD', 'INBOX']);
    const secondMessage = message('m2', 't2', ['INBOX']);
    const provider = fakeGmail([
      { match: /\/profile$/, handle: () => json({ historyId: '1000' }) },
      { match: /\/messages$/, handle: url => json(url.searchParams.get('labelIds') === 'INBOX'
        ? { messages: [{ id: 'm1', threadId: 't1' }, { id: 'm2', threadId: 't2' }] }
        : { messages: [] }) },
      { match: /\/threads\/t1$/, handle: () => json({ id: 't1', messages: [inboxMessage] }) },
      { match: /\/threads\/t2$/, handle: () => json({ id: 't2', messages: [secondMessage] }) },
    ]);
    await syncGmailMailMessagesForAccount({ userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: provider.fetchImpl });
    expect(await storedMessages()).toHaveLength(2);

    // The user archives m1 into the Work label and permanently deletes m2.
    const movedMessage = message('m1', 't1', ['UNREAD', 'Label_1']);
    const incremental = fakeGmail([
      { match: /\/history$/, handle: url => {
        expect(url.searchParams.get('startHistoryId')).toBe('1000');
        return json({
          history: [
            { id: '1001', labelsRemoved: [{ message: { id: 'm1', threadId: 't1' }, labelIds: ['INBOX'] }] },
            { id: '1002', messagesDeleted: [{ message: { id: 'm2', threadId: 't2' } }] },
          ],
          historyId: '1002',
        });
      } },
      { match: /\/threads\/t1$/, handle: () => json({ id: 't1', messages: [movedMessage] }) },
      // A deleted message's thread is re-read too; the message is simply no longer in
      // it, which is why the history's own deletion list is applied separately.
      { match: /\/threads\/t2$/, handle: () => json({ id: 't2', messages: [] }) },
    ]);

    const result = await syncGmailMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: incremental.fetchImpl,
    });
    expect(result).toMatchObject({ mode: 'incremental', fullSync: false, updated: 1, deleted: 1, cursor: '1002' });

    const rows = await storedMessages();
    expect(rows.map(row => [row.provider_message_id, row.folder])).toEqual([['m1', 'Work']]);
    expect(rows[0]?.provider_labels).toEqual(['UNREAD', 'Label_1']);
  });

  it('resumes a two-page history delta from page 2 without re-fetching page 1 or advancing the cursor early', async () => {
    // C4: a feed larger than one run's budget is a normal situation (vacation, outage, bulk
    // import). The page position is checkpointed, the cursor stays at the delta's start until
    // the last page commits, and the next run continues instead of rebuilding the mailbox.
    const connectionId = await seedConnection();
    await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl });
    await syncGmailMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG,
      fetchImpl: fakeGmail([
        { match: /\/profile$/, handle: () => json({ historyId: '1000' }) },
        { match: /\/messages$/, handle: url => json(url.searchParams.get('labelIds') === 'INBOX'
          ? { messages: [{ id: 'm1', threadId: 't1' }] }
          : { messages: [] }) },
        { match: /\/threads\/t1$/, handle: () => json({ id: 't1', messages: [message('m1', 't1', ['INBOX'])] }) },
      ]).fetchImpl,
    });

    // One thread is the run's whole budget, so page 1 settles and the run stops before page 2.
    const first = fakeGmail([
      { match: /\/history$/, handle: url => {
        expect(url.searchParams.get('startHistoryId')).toBe('1000');
        expect(url.searchParams.get('pageToken')).toBeNull();
        return json({
          history: [{ id: '1001', messagesAdded: [{ message: { id: 'm1', threadId: 't1' } }] }],
          historyId: '1001',
          nextPageToken: 'page-2',
        });
      } },
      { match: /\/threads\/t1$/, handle: () => json({ id: 't1', messages: [message('m1', 't1', ['INBOX', 'UNREAD'])] }) },
    ]);
    const paused = await syncGmailMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: first.fetchImpl, maxThreadsPerRun: 1,
    });
    expect(paused).toMatchObject({ mode: 'incremental', incomplete: true, cursor: '1000' });

    const pausedState = await autocommit(client => client.query<{ cursor: string | null; page_checkpoint: string | null; last_error_code: string | null }>(
      `SELECT cursor, page_checkpoint, last_error_code FROM sync_states
        WHERE user_id = $1 AND account_id = $2 AND feature = 'mail' AND coverage = 'history'`,
      [USER_ID, ACCOUNT_ID],
    ));
    expect(pausedState.rows[0]?.cursor).toBe('1000');
    expect(pausedState.rows[0]?.last_error_code).toBeNull();
    expect(JSON.parse(pausedState.rows[0]?.page_checkpoint ?? '{}')).toMatchObject({
      kind: 'history', startHistoryId: '1000', pageToken: 'page-2', appliedThreadIds: [],
    });

    // Page 2 only: an accidental page-1 fetch fails the run through the unmatched route.
    const second = fakeGmail([
      { match: /\/history$/, handle: url => {
        expect(url.searchParams.get('pageToken')).toBe('page-2');
        expect(url.searchParams.get('startHistoryId')).toBe('1000');
        return json({
          history: [{ id: '1002', messagesAdded: [{ message: { id: 'm2', threadId: 't2' } }] }],
          historyId: '1002',
        });
      } },
      { match: /\/threads\/t2$/, handle: () => json({ id: 't2', messages: [message('m2', 't2', ['INBOX'])] }) },
    ]);
    const resumed = await syncGmailMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: second.fetchImpl,
    });
    expect(resumed).toMatchObject({ mode: 'incremental', incomplete: false, cursor: '1002' });
    expect((await storedMessages()).map(row => row.provider_message_id)).toEqual(['m1', 'm2']);
  });

  it('retries a transient Gmail error on one thread and still applies the page', async () => {
    // C5: one 429 used to abort the run and lose every fetched thread of the page.
    const connectionId = await seedConnection();
    await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl });
    await syncGmailMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG,
      fetchImpl: fakeGmail([
        { match: /\/profile$/, handle: () => json({ historyId: '1000' }) },
        { match: /\/messages$/, handle: url => json(url.searchParams.get('labelIds') === 'INBOX'
          ? { messages: [{ id: 'm1', threadId: 't1' }] }
          : { messages: [] }) },
        { match: /\/threads\/t1$/, handle: () => json({ id: 't1', messages: [message('m1', 't1', ['INBOX'])] }) },
      ]).fetchImpl,
    });

    let attempts = 0;
    const provider = fakeGmail([
      { match: /\/history$/, handle: () => json({
        history: [
          { id: '1001', messagesAdded: [{ message: { id: 'm1', threadId: 't1' } }] },
          { id: '1002', messagesAdded: [{ message: { id: 'm2', threadId: 't2' } }] },
        ],
        historyId: '1002',
      }) },
      { match: /\/threads\/t1$/, handle: () => json({ id: 't1', messages: [message('m1', 't1', ['INBOX', 'UNREAD'])] }) },
      { match: /\/threads\/t2$/, handle: () => {
        attempts += 1;
        if (attempts === 1) return json({ error: { code: 429, message: 'Rate limit', status: 'RESOURCE_EXHAUSTED' } }, 429);
        return json({ id: 't2', messages: [message('m2', 't2', ['INBOX'])] });
      } },
    ]);
    const result = await syncGmailMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: provider.fetchImpl,
      retry: { sleep: async () => {}, random: () => 0.5 },
    });

    expect(result).toMatchObject({ mode: 'incremental', incomplete: false, cursor: '1002' });
    expect(attempts).toBe(2);
    expect((await storedMessages()).map(row => row.provider_message_id)).toEqual(['m1', 'm2']);
  });

  it('stops the cursor and records a permanently failing thread instead of skipping it', async () => {
    const connectionId = await seedConnection();
    await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl });
    await syncGmailMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG,
      fetchImpl: fakeGmail([
        { match: /\/profile$/, handle: () => json({ historyId: '1000' }) },
        { match: /\/messages$/, handle: url => json(url.searchParams.get('labelIds') === 'INBOX'
          ? { messages: [{ id: 'm1', threadId: 't1' }] }
          : { messages: [] }) },
        { match: /\/threads\/t1$/, handle: () => json({ id: 't1', messages: [message('m1', 't1', ['INBOX'])] }) },
      ]).fetchImpl,
    });

    const failing = fakeGmail([
      { match: /\/history$/, handle: () => json({
        history: [
          { id: '1001', messagesAdded: [{ message: { id: 'm1', threadId: 't1' } }] },
          { id: '1002', labelsAdded: [{ message: { id: 'm2', threadId: 't2' }, labelIds: ['UNREAD'] }] },
        ],
        historyId: '1002',
      }) },
      { match: /\/threads\/t1$/, handle: () => json({ id: 't1', messages: [message('m1', 't1', ['INBOX', 'UNREAD'])] }) },
      { match: /\/threads\/t2$/, handle: () => json({ error: { code: 400, message: 'Invalid request', status: 'INVALID_ARGUMENT' } }, 400) },
    ]);
    const parked = await syncGmailMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: failing.fetchImpl,
    });
    expect(parked).toMatchObject({ mode: 'incremental', incomplete: true, cursor: '1000' });
    // The page's earlier thread was not discarded by the later failure.
    expect((await storedMessages()).map(row => row.provider_message_id)).toEqual(['m1']);

    const state = await autocommit(client => client.query<{ cursor: string | null; page_checkpoint: string | null; last_error_code: string | null }>(
      `SELECT cursor, page_checkpoint, last_error_code FROM sync_states
        WHERE user_id = $1 AND account_id = $2 AND feature = 'mail' AND coverage = 'history'`,
      [USER_ID, ACCOUNT_ID],
    ));
    expect(state.rows[0]?.cursor).toBe('1000');
    expect(state.rows[0]?.last_error_code).toBe('INTERNAL_ERROR');
    expect(JSON.parse(state.rows[0]?.page_checkpoint ?? '{}')).toMatchObject({
      kind: 'history', pageToken: null, appliedThreadIds: ['t1'], failedThreadId: 't2', forceBaseline: true,
    });

    // The parked delta forces a reconciling baseline on the next run, never a resume past t2.
    const rebuild = fakeGmail([
      { match: /\/profile$/, handle: () => json({ historyId: '2000' }) },
      { match: /\/messages$/, handle: url => json(url.searchParams.get('labelIds') === 'INBOX'
        ? { messages: [{ id: 'm1', threadId: 't1' }] }
        : { messages: [] }) },
      { match: /\/threads\/t1$/, handle: () => json({ id: 't1', messages: [message('m1', 't1', ['INBOX'])] }) },
    ]);
    const rebuilt = await syncGmailMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: rebuild.fetchImpl,
    });
    expect(rebuilt).toMatchObject({ mode: 'baseline', fullSync: true, cursor: '2000' });
    expect(rebuilt.cursor).not.toBe('1002');
  });

  it('applies a page’s deletions only together with its checkpoint', async () => {
    const connectionId = await seedConnection();
    await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl });
    await syncGmailMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG,
      fetchImpl: fakeGmail([
        { match: /\/profile$/, handle: () => json({ historyId: '1000' }) },
        { match: /\/messages$/, handle: url => json(url.searchParams.get('labelIds') === 'INBOX'
          ? { messages: [{ id: 'm1', threadId: 't1' }, { id: 'm2', threadId: 't2' }] }
          : { messages: [] }) },
        { match: /\/threads\/t1$/, handle: () => json({ id: 't1', messages: [message('m1', 't1', ['INBOX'])] }) },
        { match: /\/threads\/t2$/, handle: () => json({ id: 't2', messages: [message('m2', 't2', ['INBOX'])] }) },
      ]).fetchImpl,
    });
    expect(await storedMessages()).toHaveLength(2);

    // The page names two threads and deletes m2. One thread of budget means the page is only
    // half applied, so its deletion must wait for the checkpoint that completes it.
    const first = fakeGmail([
      { match: /\/history$/, handle: () => json({
        history: [
          { id: '1001', messagesAdded: [{ message: { id: 'm1', threadId: 't1' } }] },
          { id: '1002', messagesDeleted: [{ message: { id: 'm2', threadId: 't2' } }] },
        ],
        historyId: '1002',
      }) },
      { match: /\/threads\/t1$/, handle: () => json({ id: 't1', messages: [message('m1', 't1', ['INBOX', 'UNREAD'])] }) },
      { match: /\/threads\/t2$/, handle: () => json({ id: 't2', messages: [message('m2', 't2', ['INBOX'])] }) },
    ]);
    const partial = await syncGmailMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: first.fetchImpl, maxThreadsPerRun: 1,
    });
    expect(partial).toMatchObject({ mode: 'incremental', incomplete: true, cursor: '1000', deleted: 0 });
    expect((await storedMessages()).map(row => row.provider_message_id)).toEqual(['m1', 'm2']);

    // The resume finishes the page: the deletion and the cursor commit with it.
    const second = fakeGmail([
      { match: /\/history$/, handle: () => json({
        history: [
          { id: '1001', messagesAdded: [{ message: { id: 'm1', threadId: 't1' } }] },
          { id: '1002', messagesDeleted: [{ message: { id: 'm2', threadId: 't2' } }] },
        ],
        historyId: '1002',
      }) },
      { match: /\/threads\/t2$/, handle: () => json({ id: 't2', messages: [] }) },
    ]);
    const resumed = await syncGmailMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: second.fetchImpl,
    });
    expect(resumed).toMatchObject({ mode: 'incremental', incomplete: false, cursor: '1002', deleted: 1 });
    expect((await storedMessages()).map(row => row.provider_message_id)).toEqual(['m1']);
  });

  it('rebuilds and reconciles when Gmail no longer holds the stored history id', async () => {
    const connectionId = await seedConnection();
    await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl });

    const provider = fakeGmail([
      { match: /\/profile$/, handle: () => json({ historyId: '1000' }) },
      { match: /\/messages$/, handle: url => json(url.searchParams.get('labelIds') === 'INBOX'
        ? { messages: [{ id: 'm1', threadId: 't1' }] } : { messages: [] }) },
      { match: /\/threads\/t1$/, handle: () => json({ id: 't1', messages: [message('m1', 't1', ['INBOX'])] }) },
    ]);
    await syncGmailMailMessagesForAccount({ userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: provider.fetchImpl });

    // A row the baseline no longer lists: whatever deleted it happened while the
    // cursor was unusable, and a plain re-read would have left it behind.
    await autocommit(client => client.query(
      `INSERT INTO messages (account_id, uid, folder, subject, provider_message_id, provider_labels)
       VALUES ($1, 999, 'INBOX', 'Vanished', 'gone', ARRAY['INBOX'])`, [ACCOUNT_ID],
    ));

    const expired = fakeGmail([
      { match: /\/history$/, handle: () => json({ error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' } }, 404) },
      { match: /\/profile$/, handle: () => json({ historyId: '2000' }) },
      { match: /\/messages$/, handle: url => json(url.searchParams.get('labelIds') === 'INBOX'
        ? { messages: [{ id: 'm1', threadId: 't1' }] } : { messages: [] }) },
      { match: /\/threads\/t1$/, handle: () => json({ id: 't1', messages: [message('m1', 't1', ['INBOX', 'STARRED'])] }) },
    ]);

    const result = await syncGmailMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: expired.fetchImpl,
    });
    expect(result).toMatchObject({ mode: 'baseline', fullSync: true, deleted: 1, cursor: '2000' });
    const rows = await storedMessages();
    expect(rows.map(row => row.provider_message_id)).toEqual(['m1']);
    expect(rows[0]?.is_starred).toBe(true);
  });

  it('refuses a second concurrent run through the sync lease', async () => {
    const connectionId = await seedConnection();
    await inTransaction(async client => {
      const syncStateId = await ensureSyncState(client, {
        userId: USER_ID, connectionId, accountId: ACCOUNT_ID, feature: 'mail', coverage: 'history',
      });
      await acquireSyncLease(client, { syncStateId, owner: 'other-worker', leaseSeconds: 300 });
    });

    await expect(syncGmailMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG,
      fetchImpl: fakeGmail([{ match: /.*/, handle: () => json({}) }]).fetchImpl,
    })).rejects.toMatchObject({ code: 'SYNC_ALREADY_RUNNING' });
  });

  it('pauses a baseline at its budget and re-reads the interrupted page instead of skipping it', async () => {
    const connectionId = await seedConnection();
    await syncGmailMailLabelsForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG,
      fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl,
    });

    // Two threads are the run's whole budget, and the first page names three of them.
    const firstUrls: string[] = [];
    const first = fakeGmail([
      { match: /\/profile$/, handle: () => json({ historyId: '3000' }) },
      { match: /\/messages$/, handle: url => {
        firstUrls.push(url.toString());
        // Only the inbox is non-empty, so the run reaches INBOX after the empty labels
        // and pauses in the middle of its listing.
        return url.searchParams.get('labelIds') === 'INBOX'
          ? json({ messages: [{ id: 'm1', threadId: 't1' }, { id: 'm2', threadId: 't2' }, { id: 'm3', threadId: 't3' }], nextPageToken: 'page-2' })
          : json({ messages: [] });
      } },
      { match: /\/threads\/t1$/, handle: () => json({ id: 't1', messages: [message('m1', 't1', ['INBOX'])] }) },
      { match: /\/threads\/t2$/, handle: () => json({ id: 't2', messages: [message('m2', 't2', ['INBOX'])] }) },
    ]);

    const paused = await syncGmailMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG,
      fetchImpl: first.fetchImpl, maxThreadsPerRun: 2,
    });
    expect(paused).toMatchObject({ mode: 'baseline', incomplete: true, created: 2, cursor: null });
    // The cursor is not advanced on a paused baseline, and the position — including
    // the history id captured before the listing — is stored.
    const pausedState = await autocommit(client => client.query<{ cursor: string | null; page_checkpoint: string | null }>(
      `SELECT cursor, page_checkpoint FROM sync_states
        WHERE user_id = $1 AND account_id = $2 AND feature = 'mail' AND coverage = 'history'`,
      [USER_ID, ACCOUNT_ID],
    ));
    expect(pausedState.rows[0]?.cursor).toBeNull();
    // The checkpoint names the label but no page: `nextPageToken` would point at the *following* page and skip
    // m2 for ever, because Gmail's token only ever moves forward (SYNC-05).
    expect(JSON.parse(pausedState.rows[0]?.page_checkpoint ?? '{}')).toMatchObject({
      targetId: 'label:INBOX', pageToken: null, startHistoryId: '3000', processedThreadIds: ['t1', 't2'],
    });
    expect(JSON.parse(pausedState.rows[0]?.page_checkpoint ?? '{}').baselineRunId).toEqual(expect.any(String));
    expect(await storedMessages()).toHaveLength(2);

    // The resume re-lists INBOX from its first page, skips the durable t1/t2 checkpoint,
    // and consumes t3 with the same budget. The label therefore completes without an
    // ever-growing budget or a reset to its first two threads.
    const resumeUrls: string[] = [];
    const second = fakeGmail([
      { match: /\/messages$/, handle: url => {
        resumeUrls.push(url.toString());
        return url.searchParams.get('labelIds') === 'INBOX'
          ? json({ messages: [{ id: 'm1', threadId: 't1' }, { id: 'm2', threadId: 't2' }, { id: 'm3', threadId: 't3' }] })
          : json({ messages: [] });
      } },
      { match: /\/threads\/t3$/, handle: () => json({ id: 't3', messages: [message('m3', 't3', ['INBOX'])] }) },
    ]);
    const resumed = await syncGmailMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG,
      fetchImpl: second.fetchImpl, maxThreadsPerRun: 2,
    });
    expect(resumed).toMatchObject({ incomplete: false, created: 1, cursor: '3000' });
    // The interrupted page was re-read, never the page after it, and no profile call was needed: the history id
    // was already captured by the paused run.
    expect(resumeUrls[0]).not.toContain('pageToken=');
    expect(resumeUrls.some(url => url.includes('/profile'))).toBe(false);
    expect((await storedMessages()).map(row => row.provider_message_id)).toEqual(['m1', 'm2', 'm3']);
  });

  it('treats a budget that ends exactly on the last thread as a finished label', async () => {
    // The old test was `budget <= 0` after the thread loop, so a run whose budget happened to end on the final
    // thread of the final page looked interrupted: it stored a null page token and restarted the label on every
    // subsequent run, never finishing (SYNC-05).
    const connectionId = await seedConnection();
    await syncGmailMailLabelsForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG,
      fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl,
    });

    const result = await syncGmailMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, maxThreadsPerRun: 1,
      fetchImpl: fakeGmail([
        { match: /\/profile$/, handle: () => json({ historyId: '4000' }) },
        { match: /\/messages$/, handle: url => url.searchParams.get('labelIds') === 'INBOX'
          ? json({ messages: [{ id: 'm1', threadId: 't1' }] })
          : json({ messages: [] }) },
        { match: /\/threads\/t1$/, handle: () => json({ id: 't1', messages: [message('m1', 't1', ['INBOX'])] }) },
      ]).fetchImpl,
    });

    expect(result).toMatchObject({ mode: 'baseline', incomplete: false, cursor: '4000' });
    expect((await storedMessages()).map(row => row.provider_message_id)).toEqual(['m1']);
  });

  it('carries a durable seen generation across resumed label and all-mail scans', async () => {
    const connectionId = await seedConnection();
    await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl });
    // X predates the expired cursor but no longer exists remotely. Its removal must
    // wait for a complete all-mail generation, not the first resumed page.
    await autocommit(client => client.query(
      `INSERT INTO messages (account_id, uid, folder, subject, provider_message_id, provider_labels, synced_at)
       VALUES ($1, 900, 'INBOX', 'Stale', 'gone', ARRAY['INBOX'], NOW() - INTERVAL '1 hour')`, [ACCOUNT_ID],
    ));
    const provider = fakeGmail([
      { match: /\/profile$/, handle: () => json({ historyId: '5000' }) },
      { match: /\/messages$/, handle: url => {
        const label = url.searchParams.get('labelIds');
        if (label === 'INBOX') return json({ messages: [{ id: 'y', threadId: 'ty' }, { id: 'z', threadId: 'tz' }] });
        if (label === null) return json({ messages: [{ id: 'y', threadId: 'ty' }, { id: 'z', threadId: 'tz' }, { id: 'a', threadId: 'ta' }] });
        return json({ messages: [] });
      } },
      { match: /\/threads\/ty$/, handle: () => json({ id: 'ty', messages: [message('y', 'ty', ['INBOX'])] }) },
      { match: /\/threads\/tz$/, handle: () => json({ id: 'tz', messages: [message('z', 'tz', ['INBOX'])] }) },
      // A is first seen through account-wide scan and has no folder-bearing label.
      { match: /\/threads\/ta$/, handle: () => json({ id: 'ta', messages: [message('a', 'ta', ['UNREAD', 'STARRED'])] }) },
    ]);

    let result = await syncGmailMailMessagesForAccount({ userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: provider.fetchImpl, maxThreadsPerRun: 1 });
    expect(result).toMatchObject({ incomplete: true, cursor: null });
    expect((await storedMessages()).map(row => row.provider_message_id)).toContain('gone');
    // Continue the same generation until the account-wide scan has completed.
    for (let attempt = 0; attempt < 8 && result.incomplete; attempt++) {
      result = await syncGmailMailMessagesForAccount({ userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: provider.fetchImpl, maxThreadsPerRun: 1 });
    }
    expect(result).toMatchObject({ incomplete: false, cursor: '5000' });
    const rows = await autocommit(client => client.query<{ provider_message_id: string; is_archived: boolean }>(
      'SELECT provider_message_id, is_archived FROM messages WHERE account_id = $1 ORDER BY provider_message_id', [ACCOUNT_ID],
    ));
    expect(rows.rows).toEqual([
      { provider_message_id: 'a', is_archived: true },
      { provider_message_id: 'y', is_archived: false },
      { provider_message_id: 'z', is_archived: false },
    ]);
    const archive = await listMessages({ userId: USER_ID, accountId: ACCOUNT_ID, folder: 'Archive' });
    const inbox = await listMessages({ userId: USER_ID, accountId: ACCOUNT_ID, folder: 'INBOX' });
    // The public listing deliberately does not expose provider identities; prove the
    // archive/inbox visibility split through stable projected fields instead.
    expect(archive.messages.map(row => row.subject)).toEqual(['Subject a']);
    expect(inbox.messages.map(row => row.subject).sort()).toEqual(['Subject y', 'Subject z']);
  });

  it('records the failure and keeps the error code when Gmail refuses the call', async () => {
    const connectionId = await seedConnection();
    const forbidden = fakeGmail([{ match: /\/labels$/, handle: () => json({ error: { code: 403, message: 'insufficient scope', status: 'PERMISSION_DENIED', errors: [{ reason: 'insufficientPermissions' }] } }, 403) }]);

    await expect(syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: forbidden.fetchImpl }))
      .rejects.toMatchObject({ code: 'INSUFFICIENT_SCOPES' });

    expect(await storedFolders()).toEqual([]);
    const state = await autocommit(client => client.query<{ last_error_code: string | null }>(
      `SELECT last_error_code FROM sync_states WHERE user_id = $1 AND feature = 'mail' AND coverage = 'labels'`, [USER_ID],
    ));
    expect(state.rows[0]?.last_error_code).toBe('INSUFFICIENT_SCOPES');
  });

  it('applies a baseline page with savepoint isolation: one bad thread does not lose the page', async () => {
    const connectionId = await seedConnection();
    await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl });
    // A real database error for one provider id only: the SAVEPOINT around its
    // thread must roll it back while the page's other thread commits.
    await autocommit(async client => {
      await client.query(`CREATE OR REPLACE FUNCTION gmail_test_fail_boom() RETURNS trigger LANGUAGE plpgsql AS $fn$
        BEGIN
          IF NEW.provider_message_id = 'boom-gmail' THEN RAISE EXCEPTION 'boom'; END IF;
          RETURN NEW;
        END $fn$`);
      await client.query('DROP TRIGGER IF EXISTS gmail_test_fail_boom ON messages');
      await client.query('CREATE TRIGGER gmail_test_fail_boom BEFORE INSERT ON messages FOR EACH ROW EXECUTE FUNCTION gmail_test_fail_boom()');
    });
    try {
      const provider = fakeGmail([
        { match: /\/profile$/, handle: () => json({ historyId: '1000' }) },
        { match: /\/messages$/, handle: url => {
          const label = url.searchParams.get('labelIds');
          return json(label === 'INBOX' || label === null
            ? { messages: [{ id: 'ok-1', threadId: 't-ok' }, { id: 'boom-gmail', threadId: 't-boom' }] }
            : { messages: [] });
        } },
        { match: /\/threads\/t-ok$/, handle: () => json({ id: 't-ok', messages: [message('ok-1', 't-ok', ['INBOX'])] }) },
        { match: /\/threads\/t-boom$/, handle: () => json({ id: 't-boom', messages: [message('boom-gmail', 't-boom', ['INBOX'])] }) },
      ]);
      expect(await syncGmailMailMessagesForAccount({
        userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: provider.fetchImpl,
      })).toMatchObject({ mode: 'baseline', incomplete: true, cursor: null });
    } finally {
      await autocommit(client => client.query('DROP TRIGGER IF EXISTS gmail_test_fail_boom ON messages; DROP FUNCTION IF EXISTS gmail_test_fail_boom()'));
    }

    // The good thread of the page committed; the failed one is not marked processed.
    expect((await storedMessages()).map(row => row.provider_message_id)).toEqual(['ok-1']);
    const state = await autocommit(client => client.query<{ cursor: string | null; page_checkpoint: string | null; last_error_code: string | null }>(
      `SELECT cursor, page_checkpoint, last_error_code FROM sync_states
        WHERE user_id = $1 AND account_id = $2 AND feature = 'mail' AND coverage = 'history'`,
      [USER_ID, ACCOUNT_ID],
    ));
    expect(state.rows[0]?.cursor).toBeNull();
    expect(state.rows[0]?.last_error_code).toBe('P0001');
    expect(JSON.parse(state.rows[0]?.page_checkpoint ?? '{}')).toMatchObject({
      targetId: 'label:INBOX', processedThreadIds: ['t-ok'],
    });

    // The resume re-reads the page, skips the committed thread and retries only the bad one.
    const retry = fakeGmail([
      { match: /\/messages$/, handle: url => {
        const label = url.searchParams.get('labelIds');
        return json(label === 'INBOX' || label === null
          ? { messages: [{ id: 'ok-1', threadId: 't-ok' }, { id: 'boom-gmail', threadId: 't-boom' }] }
          : { messages: [] });
      } },
      { match: /\/threads\/t-boom$/, handle: () => json({ id: 't-boom', messages: [message('boom-gmail', 't-boom', ['INBOX'])] }) },
    ]);
    expect(await syncGmailMailMessagesForAccount({ userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: retry.fetchImpl }))
      .toMatchObject({ mode: 'baseline', incomplete: false, cursor: '1000' });
    expect((await storedMessages()).map(row => row.provider_message_id)).toEqual(['boom-gmail', 'ok-1']);
  });

  it('does not rewrite headers or label membership when a thread re-applies unchanged', async () => {
    const connectionId = await seedConnection();
    await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl });
    await autocommit(async client => {
      await client.query(`CREATE TABLE IF NOT EXISTS gmail_test_header_writes (
        id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, message_id UUID NOT NULL)`);
      await client.query(`CREATE OR REPLACE FUNCTION gmail_test_count_header_write() RETURNS trigger LANGUAGE plpgsql AS $fn$
        BEGIN
          IF NEW.account_id = '${ACCOUNT_ID}'::uuid AND NEW.parsed_headers IS DISTINCT FROM OLD.parsed_headers THEN
            INSERT INTO gmail_test_header_writes (message_id) VALUES (NEW.id);
          END IF;
          RETURN NEW;
        END $fn$`);
      await client.query('DROP TRIGGER IF EXISTS gmail_test_count_header_write ON messages');
      await client.query('CREATE TRIGGER gmail_test_count_header_write AFTER UPDATE ON messages FOR EACH ROW EXECUTE FUNCTION gmail_test_count_header_write()');
    });
    try {
      const context = { accountId: ACCOUNT_ID, pathByLabelId: new Map([['INBOX', 'INBOX']]) };
      const changedMessage = (id: string) => message(id, 't1', ['INBOX', 'UNREAD'], {
        payload: { mimeType: 'text/plain', headers: [
          { name: 'From', value: `${id}@example.test` },
          { name: 'To', value: 'me@example.test' },
          { name: 'Subject', value: `Changed ${id}` },
          { name: 'Message-ID', value: `<${id}@example.test>` },
        ] },
      });
      // The first apply inserts; the second carries different headers, which
      // both proves the trigger observes a header rewrite and leaves the row
      // with exactly the header set the third apply repeats.
      const changedThread = { id: 't1', messages: [changedMessage('m1'), changedMessage('m2')] };
      await inTransaction(client => applyGmailThread(client, context, { id: 't1', messages: [message('m1', 't1', ['INBOX', 'UNREAD']), message('m2', 't1', ['INBOX', 'UNREAD'])] }));
      await inTransaction(client => applyGmailThread(client, context, changedThread));
      expect((await pool.query('SELECT COUNT(*)::int AS count FROM gmail_test_header_writes')).rows).toEqual([{ count: 2 }]);

      const labelsBefore = await autocommit(client => client.query(
        'SELECT message_id, label_id, folder_path, xmin::text AS xmin FROM message_labels WHERE account_id = $1 ORDER BY label_id', [ACCOUNT_ID],
      ));
      await pool.query('TRUNCATE gmail_test_header_writes');
      await inTransaction(client => applyGmailThread(client, context, changedThread));

      // No header UPDATE fired, and every membership row kept its row version.
      expect((await pool.query('SELECT COUNT(*)::int AS count FROM gmail_test_header_writes')).rows).toEqual([{ count: 0 }]);
      const labelsAfter = await autocommit(client => client.query(
        'SELECT message_id, label_id, folder_path, xmin::text AS xmin FROM message_labels WHERE account_id = $1 ORDER BY label_id', [ACCOUNT_ID],
      ));
      expect(labelsAfter.rows).toEqual(labelsBefore.rows);
    } finally {
      await autocommit(async client => {
        await client.query('DROP TRIGGER IF EXISTS gmail_test_count_header_write ON messages');
        await client.query('DROP FUNCTION IF EXISTS gmail_test_count_header_write()');
        await client.query('DROP TABLE IF EXISTS gmail_test_header_writes');
      });
    }
  });

  it('projects a whole page into conversations in one transaction', async () => {
    const connectionId = await seedConnection();
    await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl });
    // Record the top-level transaction of every message write: SAVEPOINTs get
    // their own subtransaction ids, so `xmin` cannot prove a shared transaction.
    await autocommit(async client => {
      await client.query(`CREATE TABLE IF NOT EXISTS gmail_test_message_txids (
        id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, message_id UUID NOT NULL, txid BIGINT NOT NULL)`);
      await client.query(`CREATE OR REPLACE FUNCTION gmail_test_record_message_txid() RETURNS trigger LANGUAGE plpgsql AS $fn$
        BEGIN
          IF NEW.account_id = '${ACCOUNT_ID}'::uuid THEN
            INSERT INTO gmail_test_message_txids (message_id, txid) VALUES (NEW.id, txid_current());
          END IF;
          RETURN NEW;
        END $fn$`);
      await client.query('DROP TRIGGER IF EXISTS gmail_test_record_message_txid ON messages');
      await client.query('CREATE TRIGGER gmail_test_record_message_txid AFTER UPDATE ON messages FOR EACH ROW EXECUTE FUNCTION gmail_test_record_message_txid()');
    });
    try {
      const provider = fakeGmail([
        { match: /\/profile$/, handle: () => json({ historyId: '1000' }) },
        { match: /\/messages$/, handle: url => {
          const label = url.searchParams.get('labelIds');
          return json(label === 'INBOX' || label === null
            ? { messages: [{ id: 'm1', threadId: 't1' }, { id: 'm2', threadId: 't1' }, { id: 'm3', threadId: 't2' }] }
            : { messages: [] });
        } },
        { match: /\/threads\/t1$/, handle: () => json({ id: 't1', messages: [message('m1', 't1', ['INBOX']), message('m2', 't1', ['INBOX'])] }) },
        { match: /\/threads\/t2$/, handle: () => json({ id: 't2', messages: [message('m3', 't2', ['INBOX'])] }) },
      ]);
      await syncGmailMailMessagesForAccount({ userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: provider.fetchImpl });

      // The page's rows are all updated by the one conversation projection
      // transaction: a per-message projection would show one txid per message.
      expect((await pool.query('SELECT COUNT(DISTINCT txid)::int AS count FROM gmail_test_message_txids')).rows).toEqual([{ count: 1 }]);
      const perMessage = await pool.query<{ txids: number }>(
        'SELECT COUNT(DISTINCT txid)::int AS txids FROM gmail_test_message_txids GROUP BY message_id',
      );
      expect(perMessage.rows).toHaveLength(3);
      expect(perMessage.rows.every(row => row.txids === 1)).toBe(true);
      expect((await pool.query('SELECT COUNT(*)::int AS count FROM messages WHERE account_id = $1 AND conversation_id IS NOT NULL', [ACCOUNT_ID])).rows)
        .toEqual([{ count: 3 }]);
    } finally {
      await autocommit(async client => {
        await client.query('DROP TRIGGER IF EXISTS gmail_test_record_message_txid ON messages');
        await client.query('DROP FUNCTION IF EXISTS gmail_test_record_message_txid()');
        await client.query('DROP TABLE IF EXISTS gmail_test_message_txids');
      });
    }
  });

  it('does not recount folders on a no-op run, and recounts when the delta changed something', async () => {
    const connectionId = await seedConnection();
    await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl });
    await syncGmailMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG,
      fetchImpl: fakeGmail([
        { match: /\/profile$/, handle: () => json({ historyId: '1000' }) },
        { match: /\/messages$/, handle: url => json(url.searchParams.get('labelIds') === 'INBOX'
          ? { messages: [{ id: 'm1', threadId: 't1' }] }
          : { messages: [] }) },
        { match: /\/threads\/t1$/, handle: () => json({ id: 't1', messages: [message('m1', 't1', ['INBOX', 'UNREAD'])] }) },
      ]).fetchImpl,
    });
    // A sentinel no real aggregate can produce: a no-op run must leave it alone.
    await pool.query("UPDATE folders SET total_count = 999, unread_count = 999 WHERE account_id = $1 AND path = 'INBOX'", [ACCOUNT_ID]);

    const noop = await syncGmailMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, maintenanceIntervalMs: Number.POSITIVE_INFINITY,
      fetchImpl: fakeGmail([{ match: /\/history$/, handle: () => json({ historyId: '1001', history: [] }) }]).fetchImpl,
    });
    expect(noop).toMatchObject({ mode: 'incremental', incomplete: false, created: 0, updated: 0, deleted: 0 });
    expect((await pool.query("SELECT total_count, unread_count FROM folders WHERE account_id = $1 AND path = 'INBOX'", [ACCOUNT_ID])).rows)
      .toEqual([{ total_count: 999, unread_count: 999 }]);

    // A real change bypasses the time gate even with the same interval.
    await syncGmailMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, maintenanceIntervalMs: Number.POSITIVE_INFINITY,
      fetchImpl: fakeGmail([
        { match: /\/history$/, handle: () => json({ historyId: '1002', history: [
          { id: '1002', messagesAdded: [{ message: { id: 'm2', threadId: 't2' } }] },
        ] }) },
        { match: /\/threads\/t2$/, handle: () => json({ id: 't2', messages: [message('m2', 't2', ['INBOX'])] }) },
      ]).fetchImpl,
    });
    expect((await pool.query("SELECT total_count, unread_count FROM folders WHERE account_id = $1 AND path = 'INBOX'", [ACCOUNT_ID])).rows)
      .toEqual([{ total_count: 2, unread_count: 1 }]);
  });

  it('reconciles hidden Gmail rows once, after the history delta', async () => {
    const connectionId = await seedConnection();
    await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl });
    await inTransaction(async client => {
      const syncStateId = await ensureSyncState(client, { userId: USER_ID, connectionId, accountId: ACCOUNT_ID, feature: 'mail', coverage: 'history' });
      await client.query("UPDATE sync_states SET cursor = '1000' WHERE id = $1", [syncStateId]);
      await applyGmailThread(client, { accountId: ACCOUNT_ID, pathByLabelId: new Map([['INBOX', 'INBOX']]) }, {
        id: 't1', messages: [message('hidden-1', 't1', ['INBOX'])],
      });
    });
    await pool.query('UPDATE messages SET is_deleted = true, provider_visibility_checked_at = NULL WHERE account_id = $1', [ACCOUNT_ID]);

    const provider = fakeGmail([
      { match: /\/history$/, handle: () => json({ historyId: '1001', history: [] }) },
      { match: /\/messages\/hidden-1$/, handle: () => json(message('hidden-1', 't1', ['INBOX'])) },
    ]);
    await syncGmailMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: provider.fetchImpl,
      maintenanceIntervalMs: 0,
    });

    const historyIndex = provider.urls.findIndex(raw => new URL(raw).pathname.endsWith('/history'));
    const reads = provider.urls
      .map((raw, index) => ({ path: new URL(raw).pathname, index }))
      .filter(entry => entry.path.endsWith('/messages/hidden-1'));
    // Exactly one provider read, and only after the delta: the former pre-lease
    // reconciliation ran the same candidates a second time before the lease.
    expect(reads).toHaveLength(1);
    expect(reads[0]!.index).toBeGreaterThan(historyIndex);
  });

  it('skips the label snapshot when labels.list is unchanged', async () => {
    const connectionId = await seedConnection();
    await syncGmailMailLabels({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl });
    // If the snapshot were applied again it would overwrite this with the
    // provider's (absent) counters, then the aggregate would recompute them.
    await pool.query("UPDATE folders SET unread_count = 42 WHERE account_id = $1 AND path = 'INBOX'", [ACCOUNT_ID]);

    const again = await syncGmailMailLabelsForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG,
      fetchImpl: fakeGmail([{ match: /\/labels$/, handle: () => json(LABELS) }]).fetchImpl,
    });
    expect(again).toMatchObject({ changed: false, created: 0, updated: 0, renamed: 0, deleted: 0 });
    expect((await pool.query("SELECT unread_count FROM folders WHERE account_id = $1 AND path = 'INBOX'", [ACCOUNT_ID])).rows)
      .toEqual([{ unread_count: 42 }]);
  });
});
