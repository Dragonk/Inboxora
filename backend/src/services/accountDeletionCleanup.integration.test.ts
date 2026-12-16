import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { pool, query } from './db.js';
import { accountDeletionPlan, deleteAccountWithProviderArtifacts, purgeAccountMailRows } from './accountDeletionCleanup.js';

const hasPg = process.env.DB_HOST && process.env.DB_NAME;
const describeOrSkip = hasPg ? describe : describe.skip;

const userId = randomUUID();
const accountId = randomUUID();
const connectionId = randomUUID();
const calendarId = randomUUID();
const bookId = randomUUID();
const conversationId = randomUUID();

beforeAll(async () => {
  if (!hasPg) return;
  await query("INSERT INTO users (id, username) VALUES ($1,$2)", [userId, `delete-${userId}`]);
  await query(
    `INSERT INTO provider_connections
       (id,user_id,provider,issuer,subject,provider_user_id,status)
     VALUES ($1,$2,'microsoft','https://login.microsoftonline.com/common/v2.0',
             'delete-subject','deleted@example.test','active')`,
    [connectionId,userId],
  );
  await query(
    `INSERT INTO email_accounts
       (id,user_id,name,email_address,protocol,imap_host,mail_transport,provider_connection_id)
     VALUES ($1,$2,'Microsoft','deleted@example.test','imap','outlook.office365.com',
             'microsoft_graph',$3)`,
    [accountId,userId,connectionId],
  );
  await query(
    `INSERT INTO calendars (id,user_id,owner_user_id,name,source,read_only)
     VALUES ($1,$2,$2,'Remote calendar','microsoft',true)`,
    [calendarId,userId],
  );
  await query(
    `INSERT INTO address_books (id,user_id,name,source,visible)
     VALUES ($1,$2,'Remote contacts','microsoft',true)`,
    [bookId,userId],
  );
  // Deliberately legacy: account_id is NULL, which used to survive account deletion.
  await query(
    `INSERT INTO integration_collections
       (user_id,connection_id,account_id,kind,remote_id,local_calendar_id,
        enabled,source_access,user_access,dav_mode)
     VALUES ($1,$2,NULL,'calendar','cal-1',$3,true,'read_only','source','off')`,
    [userId,connectionId,calendarId],
  );
  await query(
    `INSERT INTO integration_collections
       (user_id,connection_id,account_id,kind,remote_id,local_address_book_id,
        enabled,source_access,user_access,dav_mode)
     VALUES ($1,$2,NULL,'address_book','book-1',$3,true,'read_only','source','off')`,
    [userId,connectionId,bookId],
  );
  // A mailbox with a conversation and a provider mapping: the purge must remove
  // the message rows in batches without touching either, and the final delete
  // must remove the mapping before its conversation.
  await query(
    `INSERT INTO conversations(id,user_id,account_id,kind,canonical_subject)
     VALUES($1,$2,$3,'provider_thread','Delete me')`,
    [conversationId, userId, accountId],
  );
  await query(
    `INSERT INTO provider_thread_mappings(user_id,account_id,provider,provider_thread_id,conversation_id)
     VALUES($1,$2,'graph','thread-delete',$3)`,
    [userId, accountId, conversationId],
  );
  await query(
    `INSERT INTO messages(account_id,uid,folder,message_id,subject)
     VALUES($1,1,'INBOX','<del-1@example.test>','One'),($1,2,'INBOX','<del-2@example.test>','Two')`,
    [accountId],
  );
  await query('UPDATE email_accounts SET deletion_requested_at = NOW(), deletion_generation = gen_random_uuid() WHERE id=$1', [accountId]);
});

afterAll(async () => {
  if (!hasPg) return;
  await query('DELETE FROM users WHERE id = $1', [userId]);
});

describeOrSkip('native account deletion cleanup', () => {
  it('removes exclusive provider connection and legacy calendar/contact projections', async () => {
    const readFence = async () => (await query<{ deletion_requested_at: string; deletion_generation: string }>(
      'SELECT deletion_requested_at::text AS deletion_requested_at, deletion_generation FROM email_accounts WHERE id=$1', [accountId],
    )).rows[0];
    const fence = await readFence();
    // A cleared fence cancels the purge: the account was re-enabled.
    await query('UPDATE email_accounts SET deletion_requested_at = NULL, deletion_generation = NULL WHERE id=$1', [accountId]);
    await expect(purgeAccountMailRows(userId, accountId, { expectedGeneration: fence.deletion_generation })).resolves.toEqual({ deleted: 0, cancelled: true });
    // A replacement request can carry the same timestamp (same millisecond or
    // lost microseconds); the generation, not the timestamp, must decide.
    await query('UPDATE email_accounts SET deletion_requested_at = $2, deletion_generation = gen_random_uuid() WHERE id=$1', [accountId, fence.deletion_requested_at]);
    await expect(purgeAccountMailRows(userId, accountId, { expectedGeneration: fence.deletion_generation })).resolves.toEqual({ deleted: 0, cancelled: true });
    const current = await readFence();
    expect(current.deletion_requested_at).toBe(fence.deletion_requested_at);
    expect(current.deletion_generation).not.toBe(fence.deletion_generation);

    // Message rows go first, in bounded batches, while the account row stays.
    const purged = await purgeAccountMailRows(userId, accountId, { batchSize: 1, expectedGeneration: current.deletion_generation });
    expect(purged).toEqual({ deleted: 2, cancelled: false });
    expect((await query('SELECT id FROM messages WHERE account_id=$1',[accountId])).rows).toHaveLength(0);
    expect((await query('SELECT id FROM email_accounts WHERE id=$1',[accountId])).rows).toHaveLength(1);
    expect((await query('SELECT conversation_id FROM provider_thread_mappings WHERE account_id=$1',[accountId])).rows).toHaveLength(1);

    const plan = await accountDeletionPlan(userId, accountId);
    expect(plan).not.toBeNull();
    expect(plan!.connectionsToDelete).toContain(connectionId);
    const result = await deleteAccountWithProviderArtifacts(userId, accountId, plan!, { expectedGeneration: current.deletion_generation });
    expect(result).toEqual({ calendars: 1, addressBooks: 1 });

    expect((await query('SELECT id FROM email_accounts WHERE id=$1',[accountId])).rows).toHaveLength(0);
    expect((await query('SELECT id FROM provider_connections WHERE id=$1',[connectionId])).rows).toHaveLength(0);
    expect((await query('SELECT id FROM calendars WHERE id=$1',[calendarId])).rows).toHaveLength(0);
    expect((await query('SELECT id FROM address_books WHERE id=$1',[bookId])).rows).toHaveLength(0);
    expect((await query('SELECT 1 FROM provider_thread_mappings WHERE conversation_id=$1',[conversationId])).rows).toHaveLength(0);
  });

  it('stops the purge when the fence is cancelled between batches (two sessions)', async () => {
    const concurrentUser = randomUUID();
    const concurrentAccount = randomUUID();
    await query('INSERT INTO users(id, username, password_hash) VALUES($1,$2,$3)', [concurrentUser, `delete-race-${concurrentUser}`, 'unused']);
    try {
      await query(
        `INSERT INTO email_accounts(id,user_id,name,email_address,protocol,imap_host)
         VALUES($1,$2,'Race','race@example.test','imap','imap.example.test')`,
        [concurrentAccount, concurrentUser],
      );
      const generation = (await query<{ deletion_generation: string }>(
        'UPDATE email_accounts SET deletion_requested_at = NOW(), deletion_generation = gen_random_uuid() WHERE id=$1 RETURNING deletion_generation',
        [concurrentAccount],
      )).rows[0].deletion_generation;
      await query(
        'INSERT INTO messages(account_id, uid, folder) SELECT $1, uid, \'INBOX\' FROM generate_series(1, 50) AS uid',
        [concurrentAccount],
      );

      // Hold each batch's account row lock long enough to observe the second
      // session waiting on it (the trigger only affects this test account).
      await query(`CREATE OR REPLACE FUNCTION _purge_delay() RETURNS trigger AS $$
        BEGIN PERFORM pg_sleep(0.3); RETURN OLD; END; $$ LANGUAGE plpgsql;`);
      await query(`CREATE TRIGGER _purge_delay_trigger BEFORE DELETE ON messages
        FOR EACH ROW WHEN (OLD.account_id = '${concurrentAccount}'::uuid) EXECUTE FUNCTION _purge_delay();`);

      const purge = purgeAccountMailRows(concurrentUser, concurrentAccount, { batchSize: 1, expectedGeneration: generation });
      const waitFor = async (predicate: () => Promise<boolean>, label: string) => {
        const deadline = Date.now() + 5000;
        while (!(await predicate())) {
          if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      };

      const canceller = await pool.connect();
      try {
        // Wait until a purge batch is inside its DELETE, i.e. holding the lock.
        await waitFor(async () => (await query(
          "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND state = 'active' AND query LIKE 'DELETE FROM messages%'",
        )).rows.length > 0, 'an active purge batch');

        // The second session is the PUT that re-enables the account.
        const cancellerPid = (await canceller.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
        const cancel = canceller.query(
          'UPDATE email_accounts SET deletion_requested_at = NULL, deletion_generation = NULL WHERE id = $1',
          [concurrentAccount],
        );
        cancel.catch(() => {});
        // Not just "started": the cancellation must be WAITING on the batch's
        // account row lock, which is the ordering this test is about.
        await waitFor(async () => (await query(
          "SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'",
          [cancellerPid],
        )).rows.length > 0, 'the cancellation to wait for the batch lock');

        const outcome = await purge;
        expect(outcome.cancelled).toBe(true);
        // The committed batch is reported, not discarded.
        expect(outcome.deleted).toBeGreaterThan(0);
        await cancel;
        const left = Number((await query('SELECT COUNT(*)::int AS n FROM messages WHERE account_id=$1', [concurrentAccount])).rows[0].n);
        expect(left).toBeGreaterThan(0);
        // The reported count is exactly what was removed, not an arbitrary number.
        expect(outcome.deleted).toBe(50 - left);
      } finally {
        canceller.release();
      }

      const fence = (await query<{ deletion_requested_at: string | null }>('SELECT deletion_requested_at FROM email_accounts WHERE id=$1', [concurrentAccount])).rows[0];
      expect(fence.deletion_requested_at).toBeNull();
    } finally {
      await query('DROP TRIGGER IF EXISTS _purge_delay_trigger ON messages');
      await query('DROP FUNCTION IF EXISTS _purge_delay()');
      await query('DELETE FROM users WHERE id = $1', [concurrentUser]);
    }
  }, 30000);
});
