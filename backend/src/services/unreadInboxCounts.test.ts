import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./db.js', () => ({ query: vi.fn() }));

const { query } = vi.mocked(await import('./db.js'));
import { readUnreadInboxCounts } from './unreadInboxCounts.js';
import { invalidateMailCounts, resetMailCountCache } from './mailCountCache.js';

const rows = (count: string) => [{ account_id: 'acc-1', include_in_unified_inbox: true, count }];

beforeEach(() => {
  query.mockReset();
  resetMailCountCache();
});

describe('readUnreadInboxCounts cache', () => {
  it('serves a repeated refresh from the cache and recomputes after invalidation', async () => {
    query
      .mockResolvedValueOnce({ rows: rows('2') })
      .mockResolvedValueOnce({ rows: rows('3') });

    expect(await readUnreadInboxCounts('user-1')).toEqual({ total: 2, byAccount: { 'acc-1': 2 } });
    expect(await readUnreadInboxCounts('user-1')).toEqual({ total: 2, byAccount: { 'acc-1': 2 } });
    expect(query).toHaveBeenCalledTimes(1);

    invalidateMailCounts('user-1');
    expect(await readUnreadInboxCounts('user-1')).toEqual({ total: 3, byAccount: { 'acc-1': 3 } });
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('never returns one user\'s counts to another user', async () => {
    query
      .mockResolvedValueOnce({ rows: rows('1') })
      .mockResolvedValueOnce({ rows: [{ account_id: 'acc-2', include_in_unified_inbox: false, count: '4' }] });

    expect((await readUnreadInboxCounts('user-1')).total).toBe(1);
    expect((await readUnreadInboxCounts('user-2')).byAccount).toEqual({ 'acc-2': 4 });
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1][1]).toEqual(['user-2']);
  });

  it('collapses concurrent refreshes into one scan', async () => {
    query.mockResolvedValueOnce({ rows: rows('5') });
    const results = await Promise.all([readUnreadInboxCounts('user-1'), readUnreadInboxCounts('user-1')]);
    expect(results.map(result => result.total)).toEqual([5, 5]);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('does not cache a failed scan', async () => {
    query
      .mockRejectedValueOnce(new Error('database down'))
      .mockResolvedValueOnce({ rows: rows('7') });
    await expect(readUnreadInboxCounts('user-1')).rejects.toThrow('database down');
    expect((await readUnreadInboxCounts('user-1')).total).toBe(7);
    expect(query).toHaveBeenCalledTimes(2);
  });
});
