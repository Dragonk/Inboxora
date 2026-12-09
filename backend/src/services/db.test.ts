import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
vi.mock('pg', () => ({ default: { Pool: class extends EventEmitter {} } }));
vi.mock('./encryption.js', () => ({ encrypt: vi.fn(), isEncrypted: vi.fn() }));
vi.mock('./performanceMetrics.js', () => ({ recordDb: vi.fn(), recordPoolWait: vi.fn() }));
import { pool, timedTransactionClient } from './db.js';
import { recordDb } from './performanceMetrics.js';
it('handles an idle connection failure instead of crashing the process', () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(() => pool.emit('error', new Error('connection terminated'))).not.toThrow();
    expect(log).toHaveBeenCalledWith('Idle PostgreSQL connection error:', 'connection terminated');
  } finally { log.mockRestore(); }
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
