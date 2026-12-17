import type { PoolClient } from 'pg';
import { resolveOwnIdentityAddresses } from './conversationIngestEnvelope.js';
import { providerIdentityForCopy } from './conversationProviderEnvelope.js';
import { query, withTransaction } from './db.js';
import { _upsertConversationCopyWithClient, conversationSerializeKey } from './conversationPersistence.js';
import type { ConversationCopyInput } from './conversationPersistence.js';
import { recordConversationIngestFailure } from './conversationIngestFailures.js';
import { toAppError } from '../utils/errors.js';

const ALL_ACCOUNTS_SCOPE = '00000000-0000-0000-0000-000000000000';

/**
 * Rows per rebuild transaction.
 *
 * A rebuild races with live ingest, so every batch is a SERIALIZABLE
 * transaction that may be retried. Keeping it small bounds both the work a
 * retry repeats and the number of rows a crash can lose; the checkpoint is
 * committed with the batch, so the job resumes from the last committed row.
 */
export const REBUILD_BATCH_MAX = 100;
/** The background job uses even smaller batches so its checkpoint advances more often. */
export const REBUILD_JOB_BATCH = 25;

function scopeId(accountId: string) {
  return accountId || ALL_ACCOUNTS_SCOPE;
}

/**
 * A messages row selected by the rebuild query. The query joins messages to its
 * owning account, so the message id and the non-null account_id are both present.
 */
type RebuildMessageRow = ConversationCopyInput & { id: string; account_id: string };

/** The public resume cursor; `date` is empty when `isNull` orders the NULL-date rows. */
export interface RebuildCursor {
  date: string;
  id: string;
  isNull: boolean;
}

function nextCursor(last: RebuildMessageRow | undefined): RebuildCursor | null {
  if (!last) return null;
  const raw = last.date;
  if (raw === null || raw === undefined) return { date: '', id: last.id, isNull: true };
  return { date: raw instanceof Date ? raw.toISOString() : String(raw), id: last.id, isNull: false };
}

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

/** PostgreSQL's code for a write attempted in a READ ONLY transaction. */
const READ_ONLY_VIOLATION = '25006';

function isReadOnlyViolation(err: unknown): boolean {
  if (err === null || (typeof err !== 'object' && typeof err !== 'function')) return false;
  return 'code' in err && (err as { code?: unknown }).code === READ_ONLY_VIOLATION;
}

const WRITE_STATEMENT = /^\s*(INSERT|UPDATE|DELETE)\b/i;
/** Derived-counter refreshes: they cannot change the compared CE snapshot. */
const AGGREGATE_ONLY_WRITE = [
  /^\s*UPDATE logical_messages SET updated_at/i,
  /^\s*UPDATE conversations c SET first_message_at/i,
];
/** The one statement that attaches the copy to its logical message and conversation. */
const MESSAGE_CE_UPDATE = /^\s*UPDATE messages SET logical_message_id = \$1, conversation_id = \$2/;

function fakeWriteResult(sql: string): { rows: unknown[]; rowCount: number } {
  if (/RETURNING id/i.test(sql)) return { rows: [{ id: 'dry-run' }], rowCount: 1 };
  return { rows: [], rowCount: 0 };
}

/**
 * Faithful dry-run without a write: the EXACT decision + persistence path runs
 * inside a READ ONLY transaction, one SAVEPOINT per row. PostgreSQL makes a
 * persistent write impossible; the proxy below answers the derived-counter
 * writes and the final attachment UPDATE locally (comparing the would-be
 * snapshot), so the row's CE verdict is still exact instead of "any write".
 */
async function dryRunBatch(client: PoolClient, rows: RebuildMessageRow[], userId: string) {
  let wouldChange = 0;
  for (const row of rows) {
    const before = await snapshotMessage(client, row);
    await client.query('SAVEPOINT rebuild_dry_run');
    let decided = false;
    const tracked = new Proxy(client, {
      get(target, property, receiver) {
        if (property !== 'query') return Reflect.get(target, property, receiver);
        return async (...args: unknown[]) => {
          const sql = String(args[0] ?? '');
          const params = (Array.isArray(args[1]) ? args[1] : []) as unknown[];
          if (decided && WRITE_STATEMENT.test(sql)) return fakeWriteResult(sql);
          if (MESSAGE_CE_UPDATE.test(sql)) {
            // Reproduce the snapshot the UPDATE would produce instead of
            // executing it, so the dry-run verdict matches a real rebuild.
            const after: CeSnapshotRow = {
              conversation_id: (params[1] as string | null) ?? null,
              logical_message_id: (params[0] as string | null) ?? null,
              canonical_message_id: (params[3] as string | null) ?? null,
              provider_message_id: (params[4] as string | null) ?? before?.provider_message_id ?? null,
              provider_thread_id: (params[5] as string | null) ?? before?.provider_thread_id ?? null,
              threading_reason: (params[7] as string | null) ?? null,
              threading_confidence: (params[8] as number | null) ?? null,
              threading_algorithm_version: 'conversation-v2',
            };
            if (ceSnapshotChanged(before, after)) wouldChange++;
            decided = true;
            return { rows: [{ id: params[9] }], rowCount: 1 };
          }
          if (AGGREGATE_ONLY_WRITE.some(pattern => pattern.test(sql))) return { rows: [], rowCount: 0 };
          // A READ ONLY transaction rejects locking reads too (SELECT ... FOR
          // UPDATE, SQLSTATE 25006). The dry-run simulation does not need row
          // locks: it never mutates, and the account serialize lock excludes
          // live writers. Strip them so the decision path itself stays exact.
          const forwarded = sql.replace(/\s+FOR\s+UPDATE(\s+OF\s+[A-Za-z_][\w.]*)?/gi, '');
          try {
            return await Reflect.apply(target.query as (...queryArgs: unknown[]) => Promise<unknown>, target, [forwarded, ...args.slice(1)]);
          } catch (err) {
            if (!isReadOnlyViolation(err) || !WRITE_STATEMENT.test(sql)) throw err;
            // A CE-relevant write (new logical message/conversation, move,
            // delete): the snapshot would change and the row cannot continue
            // once the transaction has rejected the statement.
            wouldChange++;
            decided = true;
            throw err;
          }
        };
      },
    });
    try {
      await _upsertConversationCopyWithClient(tracked, row, {
        identities: await resolveOwnIdentityAddresses(client, row.account_id, row),
        provider: providerIdentityForCopy(row, row),
        userId,
        repairExisting: true,
      });
    } catch (err) {
      if (!isReadOnlyViolation(err)) throw err;
    } finally {
      await client.query('ROLLBACK TO SAVEPOINT rebuild_dry_run');
      await client.query('RELEASE SAVEPOINT rebuild_dry_run');
    }
  }
  return wouldChange;
}

/** Take a transaction-scoped advisory lock without waiting; false when another transaction owns it. */
async function tryAdvisoryXactLock(client: PoolClient, key: string): Promise<boolean> {
  const result = await client.query<{ locked: boolean }>(
    'SELECT pg_try_advisory_xact_lock(hashtext($1), hashtext($2)) AS locked',
    [key, key + ':2'],
  );
  return result.rows[0]?.locked === true;
}

/** A busy lock is a retryable condition: withTransaction rolls back, releases the client and retries. */
function lockBusy(key: string) {
  return Object.assign(new Error(`Conversation rebuild lock is held elsewhere: ${key}`), { code: '55P03' });
}

export async function rebuildConversationCopies({ userId, accountId = null, limit = 100, dryRun = true, force = false, cursor = null }: { userId?: string; accountId?: string | null; limit?: number; dryRun?: boolean; force?: boolean; cursor?: RebuildCursor | null } = {}) {
  if (!userId) throw new Error('userId is required');
  // Account is the CE identity boundary. Keep the nullable public API as an
  // orchestration convenience, but never process a user-wide message stream.
  if (!accountId) {
    if (cursor) throw new Error('An all-account rebuild cannot use one shared cursor');
    const accounts = await query<{ id: string }>('SELECT id FROM email_accounts WHERE user_id = $1 ORDER BY id', [userId]);
    const aggregate = { scanned: 0, updated: 0, totalScanned: 0, totalUpdated: 0, wouldChange: 0, changed: 0, failed: 0, complete: true, next: null, dryRun, batches: 0, accounts: accounts.rows.length };
    for (const account of accounts.rows) {
      let accountCursor = null;
      do {
        const result = await rebuildConversationCopies({ userId, accountId: account.id, limit, dryRun, force: force && accountCursor === null, cursor: accountCursor });
        aggregate.scanned += result.scanned || 0;
        aggregate.updated += result.updated || 0;
        aggregate.wouldChange += result.wouldChange || 0;
        aggregate.changed += result.changed || 0;
        aggregate.failed += result.failed || 0;
        aggregate.batches += result.batches || 1;
        accountCursor = result.next;
        if (!result.complete && !accountCursor) throw new Error('Incomplete account rebuild returned no cursor');
      } while (accountCursor);
    }
    aggregate.totalScanned = aggregate.scanned;
    aggregate.totalUpdated = aggregate.updated;
    return aggregate;
  }
  const safeLimit = Math.min(Math.max(Number(limit) || REBUILD_JOB_BATCH, 1), REBUILD_BATCH_MAX);
  const scope = scopeId(accountId);
  // One rebuild lock per user (any scope serializes with every other rebuild of
  // that user) and the same per-account lock live ingest uses. Both are taken
  // *inside* the transaction with pg_try_advisory_xact_lock: a contended caller
  // rolls back, releases its pooled client and retries with jitter instead of
  // holding a connection while it waits.
  const lockKey = `conversation-rebuild:${userId}`;
  const liveLockKey = conversationSerializeKey(userId, accountId);

  const outcome = await withTransaction(async client => {
    if (!(await tryAdvisoryXactLock(client, lockKey))) throw lockBusy(lockKey);
    const result = await client.query(`SELECT * FROM conversation_rebuild_checkpoints WHERE user_id = $1 AND scope_account_id = $2`, [userId, scope]);
    const checkpoint = (result.rows[0] as RebuildCheckpoint | undefined) || null;
    if (!dryRun && checkpoint?.status === 'complete' && !force && !cursor) {
      return { skipped: true as const };
    }
    const effectiveCheckpoint: RebuildCheckpoint | null = cursor || (force ? null : checkpoint);
    const lastSortIsNull = cursor ? cursor.isNull : (force ? null : checkpoint?.last_sort_is_null ?? null);
    const baseValues = [userId, accountId];
    const scoped = cursorPredicate(baseValues, effectiveCheckpoint);
    const limitParam = scoped.values.length + 1;
    const rows = await client.query<RebuildMessageRow>(`
      SELECT m.*, a.user_id, a.email_address, a.imap_host, a.protocol
        FROM messages m
        JOIN email_accounts a ON a.id = m.account_id AND a.user_id = $1
       WHERE m.is_deleted = false AND m.account_id = $2 ${scoped.sql}
       ORDER BY (m.date IS NULL), m.date ASC, m.id ASC
       LIMIT $${limitParam}
    `, [...scoped.values, safeLimit]);

    let updated = 0;
    let wouldChange = 0;
    const failures: Array<{ row: RebuildMessageRow; error: unknown }> = [];
    if (dryRun) {
      // No checkpoint write, no CE write: the transaction is READ ONLY and the
      // simulation is rolled back to a savepoint per row.
      wouldChange = await dryRunBatch(client, rows.rows, userId);
    } else {
      for (const row of rows.rows) {
        const before = await snapshotMessage(client, row);
        // One poisoned row must not abort the whole batch (and with it the
        // rebuild): isolate it in a savepoint, keep the rest, and hand it to the
        // retry worker through conversation_ingest_failures afterwards. A
        // serialization failure or deadlock still poisons the snapshot, so it
        // is rethrown for withTransaction to retry.
        await client.query('SAVEPOINT rebuild_row');
        try {
          await _upsertConversationCopyWithClient(client, row, {
            identities: await resolveOwnIdentityAddresses(client, row.account_id, row),
            provider: providerIdentityForCopy(row, row),
            userId,
            repairExisting: true,
          });
          // A row that failed once and is repaired now must not keep a stale
          // failure: backfill checks unresolved failures before completing.
          await client.query(
            'UPDATE conversation_ingest_failures SET resolved_at = NOW(), updated_at = NOW() WHERE user_id = $1 AND message_row_id = $2 AND resolved_at IS NULL',
            [userId, row.id],
          );
          // Keep the snapshot inside the savepoint: at SERIALIZABLE it can raise
          // 40001, and the catch below must still be able to roll back to a
          // savepoint that exists (otherwise the real error is masked by 3B001
          // and the retry path never sees it).
          const after = await snapshotMessage(client, row);
          await client.query('RELEASE SAVEPOINT rebuild_row');
          if (ceSnapshotChanged(before, after)) updated++;
        } catch (error) {
          await client.query('ROLLBACK TO SAVEPOINT rebuild_row');
          const code = toAppError(error).code;
          if (code === '40001' || code === '40P01') throw error;
          // Record with the checkpoint's own client, before it commits: a
          // checkpoint that skips this row without a retry record would lose it
          // (the retry worker selects only recorded failures). A recording
          // failure aborts the batch, which is retried.
          await recordConversationIngestFailure({
            userId,
            accountId: row.account_id,
            messageRowId: row.id,
            operation: 'conversation-rebuild',
            error,
            client,
          });
          await client.query('RELEASE SAVEPOINT rebuild_row');
          failures.push({ row, error });
        }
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
      `, [userId, scope, last ? last.date === null : lastSortIsNull, last?.date || null, last?.id || null, complete ? 'complete' : 'paused', rows.rows.length, updated, JSON.stringify({ limit: safeLimit, complete, force })]);
    }

    const last = rows.rows.at(-1);
    const complete = rows.rows.length < safeLimit;
    return { skipped: false as const, scanned: rows.rows.length, updated, wouldChange, complete, next: complete ? null : nextCursor(last), failures };
  }, {
    serializable: !dryRun,
    readOnly: dryRun,
    serializeKey: liveLockKey,
    retries: 3,
  });

  if (outcome.skipped) return { scanned: 0, updated: 0, wouldChange: 0, complete: true, next: null, dryRun: false };
  const { scanned, updated, wouldChange, complete, next, failures } = outcome;
  // Each failure was recorded with the checkpoint in its own transaction, so
  // the checkpoint can never pass a row that has no retry record.
  return { scanned, updated, wouldChange: dryRun ? wouldChange : updated, changed: updated, failed: failures.length, complete, next, dryRun, batches: 1, totalScanned: scanned, totalUpdated: updated };
}
