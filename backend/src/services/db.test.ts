import { afterEach, expect, it, vi } from 'vitest';
import type { PoolClient } from 'pg';

const { PoolMock } = vi.hoisted(() => {
  // A minimal EventEmitter stand-in: the real one cannot be referenced from
  // vi.hoisted because hoisted code runs before the module imports.
  class PoolMock {
    config: Record<string, unknown> = {};
    connect = vi.fn();
    query = vi.fn();
    private listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    constructor(config: Record<string, unknown>) { this.config = config; }
    on(event: string, listener: (...args: unknown[]) => void) {
      const list = this.listeners.get(event) ?? [];
      list.push(listener);
      this.listeners.set(event, list);
      return this;
    }
    emit(event: string, ...args: unknown[]) {
      for (const listener of this.listeners.get(event) ?? []) listener(...args);
      return (this.listeners.get(event)?.length ?? 0) > 0;
    }
  }
  return { PoolMock };
});
vi.mock('pg', () => ({ default: { Pool: PoolMock } }));
vi.mock('./encryption.js', () => ({ encrypt: vi.fn(), isEncrypted: vi.fn() }));
vi.mock('./performanceMetrics.js', () => ({ recordDb: vi.fn(), recordPoolWait: vi.fn() }));
import { MAX_LEGAL_PROVIDER_IO_MS, pool, timedTransactionClient, withTransaction } from './db.js';
import { recordDb } from './performanceMetrics.js';

afterEach(() => {
  vi.useRealTimers();
});

it('handles an idle connection failure instead of crashing the process', () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(() => pool.emit('error', new Error('connection terminated'))).not.toThrow();
    expect(log).toHaveBeenCalledWith('Idle PostgreSQL connection error:', 'connection terminated');
  } finally { log.mockRestore(); }
});

it('sets idle_in_transaction_session_timeout above the maximum legal provider I/O time', () => {
  const options = String((pool as unknown as { config: { options: string } }).config.options);
  expect(options).toContain('statement_timeout=30000');
  const idle = options.match(/idle_in_transaction_session_timeout=(\d+)/);
  expect(idle).not.toBeNull();
  expect(Number(idle?.[1])).toBeGreaterThan(MAX_LEGAL_PROVIDER_IO_MS);
});

it('times statements run through a transaction client', async () => {
  const rows = { rows: [{ n: 1 }] };
  const query = vi.fn(async () => rows);
  const timed = timedTransactionClient({ query } as unknown as Parameters<typeof timedTransactionClient>[0]);
  await expect(timed.query('SELECT 1')).resolves.toBe(rows);
  expect(query).toHaveBeenCalledWith('SELECT 1');
  expect(recordDb).toHaveBeenCalledTimes(1);
  expect(recordDb).toHaveBeenCalledWith(expect.any(Number));
});

it('records the elapsed milliseconds only after the query settles', async () => {
  const record = vi.mocked(recordDb);
  record.mockClear();
  const times = [1_000_000n, 6_000_000n]; // exactly 5 ms apart
  const clock = vi.spyOn(process.hrtime, 'bigint').mockImplementation(() => times.shift() ?? 6_000_000n);
  try {
    let settle: (value: unknown) => void = () => {};
    const query = vi.fn(() => new Promise(resolve => { settle = resolve; }));
    const timed = timedTransactionClient({ query } as unknown as Parameters<typeof timedTransactionClient>[0]);
    const running = timed.query('SELECT 1');
    expect(record).not.toHaveBeenCalled();
    settle({ rows: [] });
    await running;
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(5);
  } finally { clock.mockRestore(); }
});

type ScriptedStep = { sql?: RegExp; rows?: unknown[]; rowCount?: number; error?: unknown };

/** pool.connect is the mocked Pool method; the overloads hide the mock API from TypeScript. */
function connectMock() {
  return pool.connect as unknown as ReturnType<typeof vi.fn>;
}

function scriptedClient(steps: ScriptedStep[], log: string[], name: string) {
  const query = vi.fn(async (sql: string) => {
    log.push(`${name}:${sql}`);
    const step = steps.find(entry => entry.sql?.test(sql));
    if (step?.error) throw step.error;
    return { rows: step?.rows ?? [], rowCount: step?.rowCount };
  });
  const release = vi.fn(() => log.push(`${name}:release`));
  return { query, release } as unknown as PoolClient & { query: typeof query; release: typeof release };
}

it('never holds a pool client while waiting for the serialize advisory lock', async () => {
  vi.useFakeTimers();
  const log: string[] = [];
  const first = scriptedClient([
    { sql: /pg_try_advisory_xact_lock/, rows: [{ locked: false }] },
  ], log, 'first');
  const second = scriptedClient([
    { sql: /pg_try_advisory_xact_lock/, rows: [{ locked: true }] },
  ], log, 'second');
  const connect = connectMock();
  connect.mockResolvedValueOnce(first).mockResolvedValueOnce(second);

  const running = withTransaction(async () => 'done', { serializeKey: 'account-key' });
  await vi.runAllTimersAsync();
  await expect(running).resolves.toBe('done');

  expect(connect).toHaveBeenCalledTimes(2);
  // The first client is released before the second one is checked out.
  expect(log.indexOf('first:release')).toBeLessThan(log.findIndex(entry => entry.startsWith('second:')));
  // No session-level advisory lock is ever taken (it would outlive the transaction).
  expect(log.some(entry => /pg_advisory_lock\(/.test(entry))).toBe(false);
  expect(log.some(entry => /pg_advisory_unlock\(/.test(entry))).toBe(false);
  connect.mockReset();
});

it('retries a serialization failure of the whole transaction after releasing the client', async () => {
  vi.useFakeTimers();
  const log: string[] = [];
  const first = scriptedClient([{ sql: /^BEGIN/, rows: [] }], log, 'first');
  const second = scriptedClient([{ sql: /^BEGIN/, rows: [] }], log, 'second');
  const connect = connectMock();
  connect.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
  const work = vi.fn()
    .mockRejectedValueOnce(Object.assign(new Error('could not serialize access'), { code: '40001' }))
    .mockResolvedValueOnce('committed');

  const running = withTransaction(work, { serializable: true });
  await vi.runAllTimersAsync();
  await expect(running).resolves.toBe('committed');

  expect(work).toHaveBeenCalledTimes(2);
  expect(log.indexOf('first:release')).toBeLessThan(log.findIndex(entry => entry.startsWith('second:')));
  connect.mockReset();
});

it('retries a lock_timeout inside the transaction after releasing the client', async () => {
  vi.useFakeTimers();
  const log: string[] = [];
  const first = scriptedClient([
    { sql: /^BEGIN/, rows: [] },
    { sql: /pg_try_advisory_xact_lock/, rows: [{ locked: true }] },
  ], log, 'first');
  const second = scriptedClient([
    { sql: /^BEGIN/, rows: [] },
    { sql: /pg_try_advisory_xact_lock/, rows: [{ locked: true }] },
  ], log, 'second');
  const connect = connectMock();
  connect.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
  const work = vi.fn()
    .mockRejectedValueOnce(Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' }))
    .mockResolvedValueOnce('committed');

  const running = withTransaction(work, { serializeKey: 'account-key' });
  await vi.runAllTimersAsync();
  await expect(running).resolves.toBe('committed');
  expect(work).toHaveBeenCalledTimes(2);
  connect.mockReset();
});

it('does not retry a non-retryable failure', async () => {
  const log: string[] = [];
  const client = scriptedClient([{ sql: /^BEGIN/, rows: [] }], log, 'only');
  const connect = connectMock();
  connect.mockResolvedValueOnce(client);
  const work = vi.fn().mockRejectedValue(Object.assign(new Error('boom'), { code: '23505' }));
  await expect(withTransaction(work, { serializable: true })).rejects.toMatchObject({ code: '23505' });
  expect(work).toHaveBeenCalledTimes(1);
  connect.mockReset();
});
