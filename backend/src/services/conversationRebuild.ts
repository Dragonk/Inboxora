import type { PoolClient } from 'pg';
import { resolveOwnIdentityAddresses } from './conversationIngestEnvelope.js';
import { providerIdentityForCopy } from './conversationProviderEnvelope.js';
import { pool, query } from './db.js';
import { _upsertConversationCopyWithClient, conversationSerializeKey } from './conversationPersistence.js';
import type { ConversationCopyInput } from './conversationPersistence.js';

const ALL_ACCOUNTS_SCOPE = '00000000-0000-0000-0000-000000000000';

function scopeId(accountId: string) {
  return accountId || ALL_ACCOUNTS_SCOPE;
}

/**
 * A messages row selected by the rebuild query. The query joins messages to its
 * owning account, so the message id and the non-null account_id are both present.
 */
type RebuildMessageRow = ConversationCopyInput & { id: string; account_id: string };

/**
 * Cursor state for the next batch: either the public caller-supplied cursor
 * (`date`/`id`/`isNull`) or a conversation_rebuild_checkpoints row (`last_*`
 * columns). Both spellings are read because the two callers pass each form.
 */
type RebuildCheckpoint = {
  id?: string;
  date?: string | null;
  isNull?: boolean;
  last_message_date?: string | null;
  last_message_id?: string | null;
  last_sort_is_null?: boolean | null;
  status?: string;
};

function cursorPredicate(values: string[], checkpoint: RebuildCheckpoint | null) {
  if (!checkpoint?.last_message_id && !checkpoint?.id) return { sql: '', values };
  const lastIsNull = checkpoint.last_sort_is_null ?? checkpoint.isNull ?? false;
  const lastDate = checkpoint.last_message_date ?? checkpoint.date ?? null;
  const lastId = checkpoint.last_message_id ?? checkpoint.id;
  // Cast parameter types explicitly so PostgreSQL can infer them even when
  // the value is NULL (otherwise 'could not determine data type of parameter $N').
  // Add only parameters referenced by the selected SQL branch. PostgreSQL cannot
  // infer the type of an unused placeholder (the old shared array left $3 unused
  // for account-scoped cursors and failed with 42P18).
  if (lastIsNull) {
    const next = [...values, lastId];
    return { sql: `AND (m.date IS NULL AND m.id > $${next.length}::uuid)`, values: next };
  }
  const next = [...values, lastDate, lastId];
  const dateParam = next.length - 1;
  return {
    sql: `AND ((m.date IS NOT NULL AND (m.date > $${dateParam}::timestamptz OR (m.date = $${dateParam}::timestamptz AND m.id > $${next.length}::uuid))) OR m.date IS NULL)`,
    values: next,
  };
}

/**
 * Snapshot the CE-relevant columns of a message row so we can compare the
 * proposed state (after upsertConversationCopy) against the current state.
 * Returns a plain object that JSON-compares deterministically.
 */
const CE_SNAPSHOT_COLS = 'conversation_id, logical_message_id, canonical_message_id, provider_message_id, provider_thread_id, threading_reason, threading_confidence, threading_algorithm_version';

/** The CE-relevant columns snapshotMessage compares; a plain, JSON-comparable row. */
type CeSnapshotRow = {
  conversation_id: string | null;
  logical_message_id: string | null;
  canonical_message_id: string | null;
  provider_message_id: string | null;
  provider_thread_id: string | null;
  threading_reason: string | null;
  threading_confidence: number | null;
  threading_algorithm_version: string | null;
};

async function snapshotMessage(client: PoolClient, messageRow: RebuildMessageRow): Promise<CeSnapshotRow | null> {
  const r = await client.query<CeSnapshotRow>(
    `SELECT ${CE_SNAPSHOT_COLS} FROM messages WHERE id = $1`,
    [messageRow.id],
  );
  return r.rows[0] || null;
}

function ceSnapshotChanged(before: CeSnapshotRow | null, after: CeSnapshotRow | null) {
  if (!before && !after) return false;
  if (!before || !after) return true;
  return JSON.stringify(before) !== JSON.stringify(after);
}

/** True when a thrown value carries PostgreSQL's serialization/deadlock code. */
function isRetryableWriteError(err: unknown): boolean {
  if (err === null || (typeof err !== 'object' && typeof err !== 'function')) return false;
  if (!('code' in err)) return false;
  return err.code === '40001' || err.code === '40P01';
}

/**
 * Faithful dry-run: run the EXACT same decision + persistence path as a write,
 * but inside a transaction that is ALWAYS rolled back. Zero persistent writes,
 * zero side effects, but the wouldChange count reflects real conversation/logical/
 * provider/parent state changes — not just "missing IDs".
 *
 * This fixes P1-01: the old dry-run counted only !conversation_id ||
 * !logical_message_id || threading_algorithm_version !== 'conversation-v2',
 * which gave wouldChange=0 for records that were historically over-merged but
 * still carry complete CE IDs.
 */
async function dryRunBatch(client: PoolClient, rows: RebuildMessageRow[], userId: string) {
  let wouldChange = 0;
  for (const row of rows) {
    const before = await snapshotMessage(client, row);
    // Do not isolate rows with savepoints: later rows must observe the CE state
    // produced by earlier rows exactly as they do in a write rebuild. The enclosing
    // transaction is rolled back by the caller after the complete batch. A failure
    // aborts the batch instead of being misreported as an ordinary would-change.
    await _upsertConversationCopyWithClient(client, row, {
      identities: await resolveOwnIdentityAddresses(client, row.account_id, row),
      provider: providerIdentityForCopy(row, row),
      userId,
      repairExisting: true,
    });
    const after = await snapshotMessage(client, row);
    if (ceSnapshotChanged(before, after)) wouldChange++;
  }
  return wouldChange;
}

export async function rebuildConversationCopies({ userId, accountId = null, limit = 100, dryRun = true, force = false, cursor = null }: { userId?: string; accountId?: string | null; limit?: number; dryRun?: boolean; force?: boolean; cursor?: { date: string; id: string; isNull: boolean } | null } = {}) {
  if (!userId) throw new Error('userId is required');
  // Account is the CE identity boundary. Keep the nullable public API as an
  // orchestration convenience, but never process a user-wide message stream.
  if (!accountId) {
    if (cursor) throw new Error('An all-account rebuild cannot use one shared cursor');
    const accounts = await query<{ id: string }>('SELECT id FROM email_accounts WHERE user_id = $1 ORDER BY id', [userId]);
    const aggregate = { scanned: 0, updated: 0, totalScanned: 0, totalUpdated: 0, wouldChange: 0, changed: 0, complete: true, next: null, dryRun, batches: 0, accounts: accounts.rows.length };
    for (const account of accounts.rows) {
      let accountCursor = null;
      do {
        const result = await rebuildConversationCopies({ userId, accountId: account.id, limit, dryRun, force: force && accountCursor === null, cursor: accountCursor });
        aggregate.scanned += result.scanned || 0;
        aggregate.updated += result.updated || 0;
        aggregate.wouldChange += result.wouldChange || 0;
        aggregate.changed += result.changed || 0;
        aggregate.batches += result.batches || 1;
        accountCursor = result.next;
        if (!result.complete && !accountCursor) throw new Error('Incomplete account rebuild returned no cursor');
      } while (accountCursor);
    }
    aggregate.totalScanned = aggregate.scanned;
    aggregate.totalUpdated = aggregate.updated;
    return aggregate;
  }
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const scope = scopeId(accountId);
  // P2-04: Use two-int32 advisory lock key to avoid int32 hash collision.
  // hashtext returns int32 (collision risk); using (hashtext, hashtextextended)
  // as two separate int32s gives a 64-bit key with negligible collision risk.
  // P1-01: Use a per-user GLOBAL rebuild lock so ALL-user and account-specific
  // rebuilds cannot run in parallel on overlapping data. The lock key is
  // `conversation-rebuild:${userId}` (no scope suffix) — any rebuild for the
  // same user, regardless of scope, serializes on this lock.
  const lockKey = `conversation-rebuild:${userId}`;
  const liveLockKey = conversationSerializeKey(userId, accountId);
  const client = await pool.connect();
  // A client whose ROLLBACK failed is still inside a transaction; it must be
  // destroyed rather than returned to the pool.
  let discardClient = false;
  try {
    await client.query('SELECT pg_advisory_lock(hashtext($1), hashtext($2))', [lockKey, lockKey + ':2']);
    // Share the same per-account lock as live ingest. This is intentionally outside
    // BEGIN so a rebuild that waits does not start SERIALIZABLE with a stale snapshot.
    await client.query('SELECT pg_advisory_lock(hashtext($1), hashtext($2))', [liveLockKey, liveLockKey + ':2']);
    const result = await client.query(`SELECT * FROM conversation_rebuild_checkpoints WHERE user_id = $1 AND scope_account_id = $2`, [userId, scope]);
    const checkpoint = result.rows[0] || null;
    if (!dryRun && checkpoint?.status === 'complete' && !force && !cursor) return { scanned: 0, updated: 0, wouldChange: 0, complete: true, next: null, dryRun: false };
    const effectiveCheckpoint = cursor || (force ? null : checkpoint);
    const baseValues = accountId ? [userId, accountId] : [userId];
    const accountFilter = accountId ? 'AND m.account_id = $2' : '';
    const scoped = cursorPredicate(baseValues, effectiveCheckpoint);
    const limitParam = scoped.values.length + 1;
    const rows = await client.query(`
      SELECT m.*, a.user_id, a.email_address, a.imap_host, a.protocol
        FROM messages m
        JOIN email_accounts a ON a.id = m.account_id AND a.user_id = $1
       WHERE m.is_deleted = false ${accountFilter} ${scoped.sql}
       ORDER BY (m.date IS NULL), m.date ASC, m.id ASC
       LIMIT $${limitParam}
    `, [...scoped.values, safeLimit]);

    let updated = 0;
    let wouldChange = 0;

    if (dryRun) {
      // Faithful dry-run: run upsertConversationCopy in a savepoint that is
      // ALWAYS rolled back. The wouldChange count reflects real CE state
      // changes (conversation_id, logical_message_id, provider IDs,
      // threading_reason, threading_confidence, threading_algorithm_version)
      // computed by the EXACT same decision path as a write.
      // P1-19: Dry-run must ALWAYS roll back, even if upsert throws.
      // Use a wrapper that guarantees ROLLBACK in finally, so the client
      // is never returned to the pool with an open transaction.
      await client.query('BEGIN');
      try {
        wouldChange = await dryRunBatch(client, rows.rows, userId);
      } finally {
        // Always ROLLBACK — swallow any rollback error so it doesn't mask
        // the original exception from dryRunBatch, but discard the client.
        try { await client.query('ROLLBACK'); } catch { discardClient = true; }
      }
    }

    if (!dryRun) {
      // The whole write batch + checkpoint is one serializable transaction. Retry
      // PostgreSQL serialization/deadlock failures because rebuild legitimately
      // races with live ingest and manual actions; never retry a partial batch.
      const maxWriteRetries = 3;
      let attempt = 0;
      while (true) {
        updated = 0;
        await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
        try {
          for (const row of rows.rows) {
            const before = await snapshotMessage(client, row);
            await _upsertConversationCopyWithClient(client, row, {
              identities: await resolveOwnIdentityAddresses(client, row.account_id, row),
              provider: providerIdentityForCopy(row, row),
              userId,
              repairExisting: true,
            });
            const after = await snapshotMessage(client, row);
            if (ceSnapshotChanged(before, after)) updated++;
          }

          const last = rows.rows.at(-1);
          const complete = rows.rows.length < safeLimit;
          await client.query(`
            INSERT INTO conversation_rebuild_checkpoints
              (user_id, scope_account_id, last_sort_is_null, last_message_date, last_message_id, status, dry_run, scanned_count, updated_count, diagnostics)
            VALUES ($1,$2,$3,$4,$5,$6,false,$7,$8,$9::jsonb)
            ON CONFLICT (user_id, scope_account_id) DO UPDATE SET
              last_sort_is_null = EXCLUDED.last_sort_is_null,
              last_message_date = EXCLUDED.last_message_date,
              last_message_id = EXCLUDED.last_message_id,
              status = EXCLUDED.status,
              scanned_count = conversation_rebuild_checkpoints.scanned_count + EXCLUDED.scanned_count,
              updated_count = conversation_rebuild_checkpoints.updated_count + EXCLUDED.updated_count,
              diagnostics = EXCLUDED.diagnostics,
              updated_at = NOW()
          `, [userId, scope, last ? last.date === null : effectiveCheckpoint?.last_sort_is_null ?? null, last?.date || null, last?.id || null, complete ? 'complete' : 'paused', rows.rows.length, updated, JSON.stringify({ limit: safeLimit, complete, force })]);
          await client.query('COMMIT');
          break;
        } catch (err) {
          await client.query('ROLLBACK').catch(() => { discardClient = true; });
          if (isRetryableWriteError(err) && attempt < maxWriteRetries) {
            attempt++;
            await new Promise(resolve => setTimeout(resolve, 25 * 2 ** (attempt - 1)));
            continue;
          }
          throw err;
        }
      }
    } else {
      // dryRun path: no writes, no checkpoint
    }

    const last = rows.rows.at(-1);
    const complete = rows.rows.length < safeLimit;

    return { scanned: rows.rows.length, updated, wouldChange: dryRun ? wouldChange : updated, changed: updated, complete, next: complete ? null : { date: last?.date || null, id: last?.id, isNull: last?.date === null }, dryRun, batches: 1, totalScanned: rows.rows.length, totalUpdated: updated };
  } finally {
    await client.query('SELECT pg_advisory_unlock(hashtext($1), hashtext($2))', [liveLockKey, liveLockKey + ':2']).catch(() => {});
    await client.query('SELECT pg_advisory_unlock(hashtext($1), hashtext($2))', [lockKey, lockKey + ':2']).catch(() => {});
    client.release(discardClient);
  }
}
