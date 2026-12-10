import pg from 'pg';
import type { PoolClient, QueryResultRow } from 'pg';
import { encrypt, isEncrypted } from './encryption.js';
import { recordDb, recordPoolWait } from './performanceMetrics.js';
import { toAppError } from '../utils/errors.js';

const { Pool } = pg;

function databasePort(value: string | undefined): number {
  if (typeof value !== 'string') return 5432;
  const port = Number.parseInt(value, 10);
  return port || 5432;
}

/**
 * The longest a single provider round trip may legally take. It is the I/O
 * budget a transaction must never sit idle waiting for (provider work belongs
 * outside transactions), and it bounds the values below: a transaction may be
 * idle between statements for longer than one statement (up to
 * statement_timeout) but a connection left idle in a transaction while a
 * provider call runs is exactly the leak the timeout must eventually reap.
 */
export const MAX_LEGAL_PROVIDER_IO_MS = 90_000;
/** A statement may run for 30 s (statement_timeout); an idle transaction gets 2 minutes. */
export const IDLE_IN_TRANSACTION_TIMEOUT_MS = 120_000;

export const pool = new Pool({
  host: process.env.DB_HOST || 'postgres',
  port: databasePort(process.env.DB_PORT),
  database: process.env.DB_NAME || 'mailflow',
  user: process.env.DB_USER || 'mailflow',
  password: process.env.DB_PASSWORD,
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
  // Apply timeouts via PostgreSQL startup options so they are set during the
  // connection handshake, before any queries can run. The alternative —
  // pool.on('connect') + client.query('SET ...') — is racy: pg does not await
  // the async handler before dispatching the client, so the SET command and the
  // first application query can land on the same client concurrently.
  //
  // idle_in_transaction_session_timeout is deliberately above
  // MAX_LEGAL_PROVIDER_IO_MS and statement_timeout: it must never kill a
  // transaction that is doing legal work, only one abandoned while holding a
  // connection open (for example waiting on an I/O that should not be there).
  options: `-c statement_timeout=30000 -c idle_in_transaction_session_timeout=${IDLE_IN_TRANSACTION_TIMEOUT_MS}`,
});

// pg removes failed idle clients itself, then emits on the pool. Without a
// listener, a database restart throws an uncaught error and kills the API.
pool.on('error', err => {
  console.error('Idle PostgreSQL connection error:', err.message);
});

/**
 * A row from a dynamic SQL query. Columns differ per query and are validated by the
 * SQL string itself, so values stay untyped at this single database boundary; every
 * call site narrows what it reads. Typing this as Record<string, unknown> was measured
 * to cascade into ~220 errors across call sites — a separate, dedicated refactor.
 */
/**
 * A row from a dynamic SQL query.
 *
 * A call site that reads columns declares its own row type through the generic below
 * (`query<AccountRow>(...)`); until then the row stays untyped at this single boundary,
 * which is why the alias itself uses unknown values at this boundary.
 */
export type DbRow = Record<string, unknown>;

/** The slice of a pool/transaction client this codebase uses. */
export interface DbQueryResult<T> {
  rows: T[];
  rowCount?: number;
}

export interface DbClient {
  query<T = DbRow>(text: string, params?: unknown[]): Promise<DbQueryResult<T>>;
}

export async function query<T = DbRow>(text: string, params: unknown[] = []): Promise<DbQueryResult<T>> {
  // Time the query for the performance baseline (behavior-neutral). This is the
  // single top-level DB chokepoint; transaction clients (withTransaction) are not
  // timed here. process.hrtime avoids clock-skew and is ~nanosecond overhead.
  const start = process.hrtime.bigint();
  try {
    const result = await pool.query<T & QueryResultRow>(text, params);
    if (result.rowCount === null) return { rows: result.rows };
    return { rows: result.rows, rowCount: result.rowCount };
  } finally {
    recordDb(Number(process.hrtime.bigint() - start) / 1e6);
  }
}

// Run fn(client) inside a serializable transaction. Commits on success, rolls
// back on throw. The client exposes a .query(text, params) method identical to
// the top-level query() helper.
/**
 * Wrap a checked-out client so every statement the transaction callback runs is
 * timed, exactly like the pool-level `query()` helper. Transaction clients used
 * to be invisible to the performance baseline, which hid most writes and all
 * conversation ingest.
 */
export function timedTransactionClient(client: PoolClient): PoolClient {
  return new Proxy(client, {
    get(target, property, receiver) {
      if (property !== 'query') return Reflect.get(target, property, receiver);
      return async (...args: unknown[]) => {
        const start = process.hrtime.bigint();
        try {
          return await Reflect.apply(target.query as (...queryArgs: unknown[]) => Promise<unknown>, target, args);
        } finally {
          recordDb(Number(process.hrtime.bigint() - start) / 1e6);
        }
      };
    },
  });
}

/** Serialization failure and deadlock: the transaction ran on a stale snapshot or lost a lock cycle. */
const RETRYABLE_TRANSACTION_CODES = new Set(['40001', '40P01']);
/** A lock_timeout cancelled a statement: the transaction did no work that survived, it is safe to rerun. */
const LOCK_NOT_AVAILABLE_CODE = '55P03';

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Exponential backoff with full jitter, capped at 500 ms. Jitter matters when
 * many workers retry the same serialization failure: without it they wake up
 * together and collide again.
 */
function retryBackoffMs(attempt: number): number {
  const cap = Math.min(500, 20 * 2 ** attempt);
  return Math.floor(cap / 2 + Math.random() * (cap / 2));
}

export interface WithTransactionOptions {
  serializable?: boolean;
  retries?: number;
  /** Advisory-lock key shared by transactions that must not overlap (per account, for conversation work). */
  serializeKey?: string | null;
  /**
   * Open the transaction as READ ONLY. PostgreSQL then rejects every write, so
   * simulation code that runs the write path inside SAVEPOINTs can never leave a
   * persistent change behind even if a rollback is forgotten.
   */
  readOnly?: boolean;
  /**
   * How long one transaction attempt may wait for a lock before it is cancelled
   * and retried. Defaults to 5 s when a serializeKey is used (the contended
   * path), and to no lock_timeout otherwise.
   */
  lockTimeoutMs?: number;
  /** Total time a caller may spend waiting for a lock, across attempts. */
  lockWaitMs?: number;
}

export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>,
  { serializable = false, retries = 2, serializeKey = null, readOnly = false, lockTimeoutMs, lockWaitMs = 20000 }: WithTransactionOptions = {},
): Promise<T> {
  const lockDeadline = Date.now() + Math.max(lockWaitMs, 0);
  const effectiveLockTimeoutMs = lockTimeoutMs ?? (serializeKey ? 5000 : null);
  const safeLockTimeoutMs = effectiveLockTimeoutMs === null ? null : Math.max(1, Math.floor(effectiveLockTimeoutMs));
  let serializationRetries = 0;
  let waitAttempt = 0;
  for (;;) {
    const waitStart = process.hrtime.bigint();
    // finally also runs when the pool times out: a rejected acquisition is the
    // most important wait sample to keep, not one to drop.
    const client = await pool.connect().finally(() => {
      recordPoolWait(Number(process.hrtime.bigint() - waitStart) / 1e6);
    });
    let retryKind: 'serialization' | 'lock' | null = null;
    let failure: unknown = null;
    let result: T | undefined;
    let committed = false;
    let discardClient = false;
    try {
      const begin = serializable
        ? `BEGIN ISOLATION LEVEL SERIALIZABLE${readOnly ? ' READ ONLY' : ''}`
        : readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN';
      await client.query(begin);
      if (safeLockTimeoutMs !== null) {
        // A lock wait inside the transaction is bounded: when it fires the
        // transaction is rolled back and retried after the client is released,
        // so a pooled connection is never pinned by an unbounded wait.
        await client.query(`SET LOCAL lock_timeout = ${safeLockTimeoutMs}`);
      }
      if (serializeKey) {
        // The lock is taken inside the transaction and only acquired, never
        // waited for: a contended caller rolls back, releases its pooled client
        // and retries with jitter. Waiting here would pin a pool connection for
        // as long as the transaction ahead of us runs.
        const locked = await client.query<{ locked: boolean }>(
          'SELECT pg_try_advisory_xact_lock(hashtext($1), hashtext($2)) AS locked',
          [serializeKey, serializeKey + ':2'],
        );
        if (!locked.rows[0]?.locked) retryKind = 'lock';
      }
      if (!retryKind) {
        result = await fn(timedTransactionClient(client));
        await client.query('COMMIT');
        committed = true;
      }
    } catch (err) {
      failure = err;
      const txErr = toAppError(err);
      if (safeLockTimeoutMs !== null && txErr.code === LOCK_NOT_AVAILABLE_CODE) {
        // lock_timeout fired on a row/table lock inside the transaction. Nothing
        // committed, so the whole transaction is retried after the client is back
        // in the pool.
        retryKind = 'lock';
      } else if (serializable && txErr.code && RETRYABLE_TRANSACTION_CODES.has(txErr.code) && serializationRetries < retries) {
        serializationRetries++;
        retryKind = 'serialization';
      }
    } finally {
      if (!committed) {
        // P2-02: Don't let a failed ROLLBACK mask the original error. A client
        // whose ROLLBACK failed may still be inside a transaction, so it is
        // destroyed instead of returned to the pool.
        try {
          await client.query('ROLLBACK');
        } catch (caught) {
          discardClient = true;
          console.warn('ROLLBACK failed (original error preserved):', toAppError(caught).message);
        }
      }
      client.release(discardClient);
    }

    if (!retryKind) {
      if (failure) throw failure;
      return result as T;
    }
    if (retryKind === 'lock' && Date.now() >= lockDeadline) {
      const label = serializeKey ? ` on ${serializeKey}` : '';
      throw failure ?? Object.assign(new Error(`Timed out waiting for a transaction lock${label}`), { code: LOCK_NOT_AVAILABLE_CODE });
    }
    // The client is released before this wait: no pool connection is held while
    // a lock is being waited for.
    await sleep(retryBackoffMs(waitAttempt++));
  }
}

/**
 * Run `fn` inside a SAVEPOINT, so a statement that fails can be undone **without** aborting the surrounding
 * transaction.
 *
 * PostgreSQL puts a transaction into the aborted state after any SQL error; every later statement then fails
 * with `25P02` until the transaction is rolled back. Code that catches a `23505` and retries an INSERT on the
 * same client inside the same transaction — the "the name is taken, try the next suffix" loops — therefore did
 * not retry at all: the retry failed with `25P02` and the whole operation was lost (DB-01). Rolling back to a
 * savepoint restores the transaction to a usable state, which is what makes such a retry real.
 */
export async function withSavepoint<T>(client: PoolClient, name: string, fn: () => Promise<T>): Promise<T> {
  // Savepoint names are identifiers; the caller's counter keeps them unique within one transaction.
  const savepoint = `sp_${name.replace(/[^A-Za-z0-9_]/g, '_')}`;
  await client.query(`SAVEPOINT ${savepoint}`);
  try {
    const result = await fn();
    await client.query(`RELEASE SAVEPOINT ${savepoint}`);
    return result;
  } catch (error) {
    // Rolling back to the savepoint discards the failed statement but keeps everything before it. A failure of
    // the rollback itself is not swallowed silently: it is reported alongside the original error.
    try {
      await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
    } catch (rollbackError) {
      console.warn(`ROLLBACK TO SAVEPOINT ${savepoint} failed:`, toAppError(rollbackError).message);
    }
    throw error;
  }
}

// One-time startup migration: encrypt any plaintext credentials still in the DB.
// Safe to run on every startup — already-encrypted values are skipped by isEncrypted().
type EmailCredentialRow = {
  id: string;
  auth_pass: string | null;
  oauth_access_token: string | null;
  oauth_refresh_token: string | null;
};

type OidcProviderCredentialRow = {
  id: string;
  client_secret: string | null;
};

type CalendarImportSourceCredentialRow = {
  id: string;
  url: string | null;
  last_error: string | null;
};

export async function encryptExistingCredentials() {
  if (!process.env.ENCRYPTION_KEY) {
    console.warn('ENCRYPTION_KEY not set — stored credentials are NOT encrypted. Set ENCRYPTION_KEY in .env to enable at-rest encryption.');
    return;
  }

  const result = await pool.query<EmailCredentialRow & QueryResultRow>(`
    SELECT id, auth_pass, oauth_access_token, oauth_refresh_token
    FROM email_accounts
    WHERE (auth_pass IS NOT NULL AND auth_pass NOT LIKE 'enc:v1:%')
       OR (oauth_access_token IS NOT NULL AND oauth_access_token NOT LIKE 'enc:v1:%')
       OR (oauth_refresh_token IS NOT NULL AND oauth_refresh_token NOT LIKE 'enc:v1:%')
  `);

  let count = 0;
  for (const row of result.rows) {
    const updates: Array<{ column: string; value: string }> = [];
    if (row.auth_pass && !isEncrypted(row.auth_pass))
      updates.push({ column: 'auth_pass', value: encrypt(row.auth_pass) });
    if (row.oauth_access_token && !isEncrypted(row.oauth_access_token))
      updates.push({ column: 'oauth_access_token', value: encrypt(row.oauth_access_token) });
    if (row.oauth_refresh_token && !isEncrypted(row.oauth_refresh_token))
      updates.push({ column: 'oauth_refresh_token', value: encrypt(row.oauth_refresh_token) });

    if (updates.length > 0) {
      const sets = updates.map(({ column }, index) => `${column} = $${index + 1}`);
      await pool.query(
        `UPDATE email_accounts SET ${sets.join(', ')} WHERE id = $${updates.length + 1}`,
        [...updates.map(({ value }) => value), row.id]
      );
      count++;
    }
  }
  if (count > 0) console.log(`Encrypted credentials for ${count} account(s)`);

  // Also encrypt OIDC provider client secrets
  const oidcResult = await pool.query<OidcProviderCredentialRow & QueryResultRow>(`
    SELECT id, client_secret FROM oidc_providers
    WHERE client_secret IS NOT NULL AND client_secret NOT LIKE 'enc:v1:%'
  `);

  const oidcIds: string[] = [];
  const oidcSecrets: string[] = [];

  for (const row of oidcResult.rows) {
    if (row.client_secret && !isEncrypted(row.client_secret)) {
      oidcIds.push(row.id);
      oidcSecrets.push(encrypt(row.client_secret));
    }
  }

  if (oidcIds.length > 0) {
    await pool.query(
      `UPDATE oidc_providers
       SET client_secret = unnest.secret
       FROM UNNEST($1::uuid[], $2::text[]) AS unnest(id, secret)
       WHERE oidc_providers.id = unnest.id`,
      [oidcIds, oidcSecrets]
    );
  }
  const oidcCount = oidcIds.length;
  if (oidcCount > 0) console.log(`Encrypted client secrets for ${oidcCount} OIDC provider(s)`);

  // Encrypt legacy calendar URLs after migrations have added their fingerprint.
  // The URL predicate makes this race-safe: a concurrent update is never
  // overwritten by a stale plaintext value read above.
  const sourceResult = await pool.query<CalendarImportSourceCredentialRow & QueryResultRow>(`
    SELECT id, url, last_error FROM calendar_import_sources
    WHERE url IS NOT NULL AND url NOT LIKE 'enc:v1:%'
  `);
  let sourceCount = 0;
  for (const row of sourceResult.rows) {
    if (!row.url || isEncrypted(row.url)) continue;
    const encryptedUrl = encrypt(row.url);
    const safeError = typeof row.last_error === 'string'
      ? row.last_error.replaceAll(row.url, '[redacted]')
      : row.last_error;
    const updated = await pool.query(
      `UPDATE calendar_import_sources SET url = $1, last_error = $2, updated_at = NOW()
       WHERE id = $3 AND url = $4 AND url_fingerprint IS NOT NULL`,
      [encryptedUrl, safeError, row.id, row.url],
    );
    if (updated.rowCount) sourceCount++;
  }
  if (sourceCount > 0) console.log(`Encrypted URLs for ${sourceCount} calendar source(s)`);
}
