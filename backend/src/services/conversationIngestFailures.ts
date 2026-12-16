import { query, withTransaction } from './db.js';
import { toAppError } from '../utils/errors.js';

/**
 * Whether this account still has unresolved projection failures for a folder.
 *
 * A backfill completion marker claims the folder is durably indexed, but the
 * physical row and its conversation projection are two separate transactions:
 * a row can exist while its projection failed (recorded here). `message_row_id`
 * may be NULL for an account-level failure, which is conservatively treated as
 * relevant to every folder. `folder` NULL checks the whole account.
 */
export async function hasUnresolvedConversationIngestFailures(accountId: string, folder: string | null = null): Promise<boolean> {
  const result = await query(
    `SELECT 1
       FROM conversation_ingest_failures f
       LEFT JOIN messages m ON m.id = f.message_row_id
      WHERE f.account_id = $1 AND f.resolved_at IS NULL
        AND ($2::text IS NULL OR f.message_row_id IS NULL OR m.folder = $2)
      LIMIT 1`,
    [accountId, folder],
  );
  return result.rows.length > 0;
}

export async function recordConversationIngestFailure({ userId, accountId = null, messageRowId = null, operation, error, diagnostics = {}, client = null }: {
  userId: string;
  accountId?: string | null;
  messageRowId?: string | null;
  operation: string;
  error: unknown;
  diagnostics?: Record<string, unknown>;
  /** Run inside the caller's transaction (the rebuild records with its checkpoint). */
  client?: { query: (text: string, params?: unknown[]) => Promise<unknown> } | null;
}) {
  if (!userId || !operation || !error) return;
  const appError = toAppError(error);
  const record = async (db: { query: (text: string, params?: unknown[]) => Promise<unknown> }) => {
    let targetAccountId = accountId;
    if (messageRowId && !targetAccountId) {
      const lookup = await db.query(
        'SELECT account_id FROM messages WHERE id = $1',
        [messageRowId],
      ) as { rows: Array<{ account_id: string }> };
      targetAccountId = lookup.rows[0]?.account_id ?? null;
    }

    if (messageRowId && targetAccountId) {
      await db.query(`
        INSERT INTO conversation_ingest_failures (
          user_id, account_id, message_row_id, operation, error_code, error_message, diagnostics, attempts, next_attempt_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7::jsonb, 1, NOW() + INTERVAL '5 minutes'
        )
        ON CONFLICT (user_id, account_id, message_row_id, operation) WHERE resolved_at IS NULL AND message_row_id IS NOT NULL
        DO UPDATE SET
          attempts = conversation_ingest_failures.attempts + 1,
          error_code = EXCLUDED.error_code,
          error_message = EXCLUDED.error_message,
          diagnostics = EXCLUDED.diagnostics,
          next_attempt_at = NOW() + (LEAST(5 * POWER(2, LEAST(conversation_ingest_failures.attempts, 8)), 1440) || ' minutes')::interval,
          updated_at = NOW()`,
        [userId, targetAccountId, messageRowId, operation, appError.code || null, appError.message, JSON.stringify(diagnostics)],
      );
      return;
    }

    await db.query(`
      INSERT INTO conversation_ingest_failures (user_id, account_id, message_row_id, operation, error_code, error_message, diagnostics)
      VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)`,
      [userId, targetAccountId, messageRowId, operation, appError.code || null, appError.message, JSON.stringify(diagnostics)],
    );
  };
  if (client) return record(client);
  await withTransaction(record);
}

export async function claimConversationIngestFailures({ userId = null, limit = 50 }: { userId?: string | null; limit?: number } = {}) {
  const values: Array<string | number> = [];
  const where = ['resolved_at IS NULL', 'next_attempt_at <= NOW()'];
  if (userId) { values.push(userId); where.push(`user_id = $${values.length}`); }
  values.push(Math.min(Math.max(Number(limit) || 50, 1), 100));
  return withTransaction(async client => {
    const result = await client.query(`
      SELECT * FROM conversation_ingest_failures
       WHERE ${where.join(' AND ')}
       ORDER BY next_attempt_at ASC, created_at ASC
       LIMIT $${values.length}
       FOR UPDATE SKIP LOCKED`, values);
    for (const row of result.rows) {
      const nextAttempts = Number(row.attempts ?? 1) + 1;
      const backoffMinutes = Math.min(5 * Math.pow(2, Math.min(nextAttempts - 1, 8)), 1440);
      await client.query(`UPDATE conversation_ingest_failures SET attempts = attempts + 1, next_attempt_at = NOW() + ($1 || ' minutes')::interval, updated_at = NOW() WHERE id = $2`, [backoffMinutes, row.id]);
    }
    return result.rows;
  });
}

export async function resolveConversationIngestFailure(id: string) {
  return withTransaction(async client => client.query('UPDATE conversation_ingest_failures SET resolved_at = NOW(), updated_at = NOW() WHERE id = $1', [id]));
}

export async function resolveConversationIngestFailuresForMessage(
  clientOrPool: { query: (text: string, params?: unknown[]) => Promise<unknown> },
  { userId = null, messageRowId }: { userId?: string | null; messageRowId: string },
) {
  if (!messageRowId) return;
  if (userId) {
    await clientOrPool.query(
      'UPDATE conversation_ingest_failures SET resolved_at = NOW(), updated_at = NOW() WHERE user_id = $1 AND message_row_id = $2 AND resolved_at IS NULL',
      [userId, messageRowId],
    );
  } else {
    await clientOrPool.query(
      'UPDATE conversation_ingest_failures SET resolved_at = NOW(), updated_at = NOW() WHERE message_row_id = $1 AND resolved_at IS NULL',
      [messageRowId],
    );
  }
}
