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
