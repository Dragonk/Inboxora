import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { listeningPort } from '../test/net.js';
import type { Server } from 'node:http';

vi.mock('../services/db.js', () => ({ query: vi.fn() }));
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (req: { headers: Record<string, string>; session?: { userId?: string } }, _res: unknown, next: () => void) => {
    req.session = { userId: 'user-1' };
    next();
  },
}));
vi.mock('../index.js', () => ({ imapManager: {} }));

import express from 'express';
import mailRoutes from './mail.js';
import { query as __mock_query } from '../services/db.js';
import { resetMailCountCache } from '../services/mailCountCache.js';

// Cast mocked module exports so their vitest mock helpers type-check.
const query = vi.mocked(__mock_query);

function buildApp() {
  const app = express();
  app.use('/api/mail', mailRoutes);
  return app;
}

describe('GET /api/mail/unread-counts unified total', () => {
  let server: Server;
  let base = '';

  beforeAll(async () => {
    await new Promise(resolve => {
      server = buildApp().listen(0, resolve);
    });
    base = `http://127.0.0.1:${listeningPort(server)}`;
  });

  afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
  });

  beforeEach(() => {
    query.mockReset();
    resetMailCountCache();
  });

  it('keeps per-account counts but omits opted-out accounts from the unified total', async () => {
    query.mockResolvedValueOnce({
      rows: [
        { account_id: 'included', count: '2', include_in_unified_inbox: true },
        { account_id: 'excluded', count: '5', include_in_unified_inbox: false },
      ],
    });

    const response = await fetch(`${base}/api/mail/unread-counts`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      total: 2,
      byAccount: { included: 2, excluded: 5 },
    });
  });

  it('uses only opted-in accounts for unified category counts', async () => {
    query
      .mockResolvedValueOnce({
        rows: [
          { id: 'included', include_in_unified_inbox: true },
          { id: 'excluded', include_in_unified_inbox: false },
        ],
      })
      .mockResolvedValueOnce({
        rows: [{ category: 'primary', unread_count: 2 }],
      });

    const response = await fetch(`${base}/api/mail/category-counts`);

    expect(response.status).toBe(200);
    expect(query.mock.calls[1][1]).toEqual([['included']]);
  });

  it('queries the unread categories once per account scope and never across accounts', async () => {
    const accountA = '00000000-0000-4000-8000-00000000000a';
    const accountB = '00000000-0000-4000-8000-00000000000b';
    query
      .mockResolvedValueOnce({ rows: [{ id: accountA, include_in_unified_inbox: true }] })
      .mockResolvedValueOnce({ rows: [{ category: 'primary', unread_count: 2 }] })
      .mockResolvedValueOnce({ rows: [{ id: accountA, include_in_unified_inbox: true }] })
      .mockResolvedValueOnce({ rows: [{ id: accountB, include_in_unified_inbox: true }] })
      .mockResolvedValueOnce({ rows: [{ category: 'newsletter', unread_count: 1 }] });

    const first = await fetch(`${base}/api/mail/category-counts?accountId=${accountA}`);
    const repeat = await fetch(`${base}/api/mail/category-counts?accountId=${accountA}`);
    const other = await fetch(`${base}/api/mail/category-counts?accountId=${accountB}`);

    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ counts: { primary: 2 } });
    expect(await repeat.json()).toEqual({ counts: { primary: 2 } });
    expect(await other.json()).toEqual({ counts: { newsletter: 1 } });
    // accounts(A), aggregate(A), accounts(A) from cache, accounts(B), aggregate(B)
    expect(query).toHaveBeenCalledTimes(5);
    expect(query.mock.calls[1][1]).toEqual([[accountA]]);
    expect(query.mock.calls[4][1]).toEqual([[accountB]]);
    const aggregateSql = String(query.mock.calls[1][0]);
    expect(aggregateSql).toContain('m.is_read = false');
    expect(aggregateSql).toContain('COUNT(*)::int AS unread_count');
    expect(aggregateSql).not.toContain('FILTER (WHERE');
  });

  it('uses only opted-in accounts when expanding a unified thread', async () => {
    query
      .mockResolvedValueOnce({
        rows: [
          { id: 'included', include_in_unified_inbox: true },
          { id: 'excluded', include_in_unified_inbox: false },
        ],
      })
      .mockResolvedValueOnce({ rows: [] });

    const response = await fetch(`${base}/api/mail/thread/thread-1?unified=true`);

    expect(response.status).toBe(200);
    expect(query).toHaveBeenCalledTimes(2);
    const threadQueryCall = query.mock.calls[1];
    if (threadQueryCall === undefined) {
      throw new Error('Expected thread query call');
    }
    const threadQueryParameters = threadQueryCall[1];
    if (threadQueryParameters === undefined) {
      throw new Error('Expected thread query parameters');
    }
    expect(threadQueryParameters[0]).toEqual(['included']);
  });

  it('scopes a non-unified thread expansion to the requested owned account', async () => {
    query
      .mockResolvedValueOnce({
        rows: [
          { id: 'account-a', include_in_unified_inbox: true },
          { id: 'account-b', include_in_unified_inbox: true },
        ],
      })
      .mockResolvedValueOnce({ rows: [] });

    const response = await fetch(`${base}/api/mail/thread/shared-thread?accountId=account-a`);

    expect(response.status).toBe(200);
    expect(query.mock.calls[1][0]).toContain('m.thread_key');
    expect(query.mock.calls[1][1]).toEqual([['account-a'], 'shared-thread']);
  });

  it('rejects thread expansion for an account not owned by the user', async () => {
    query.mockResolvedValueOnce({
      rows: [{ id: 'account-a', include_in_unified_inbox: true }],
    });

    const response = await fetch(`${base}/api/mail/thread/shared-thread?accountId=account-b`);

    expect(response.status).toBe(404);
    expect(query).toHaveBeenCalledTimes(1);
  });
});
