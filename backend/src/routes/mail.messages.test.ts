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

// Cast mocked module exports so their vitest mock helpers type-check.
const query = vi.mocked(__mock_query);

function buildApp() {
  const app = express();
  app.use('/api/mail', mailRoutes);
  return app;
}

describe('GET /api/mail/messages pagination metadata', () => {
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
  });

  it('returns the exact total and hasMore on the first page', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'acc-1', include_in_unified_inbox: true }] })
      .mockResolvedValueOnce({ rows: [{ n: 2 }] })
      .mockResolvedValueOnce({ rows: [{ id: 'm-1' }, { id: 'm-2' }] });

    const response = await fetch(`${base}/api/mail/messages?limit=2`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      messages: [{ id: 'm-1' }, { id: 'm-2' }],
      total: 2,
      hasMore: false,
    });
    expect(query).toHaveBeenCalledTimes(3);
  });

  it('omits total and skips the COUNT on later pages while reporting hasMore', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'acc-1', include_in_unified_inbox: true }] })
      .mockResolvedValueOnce({ rows: [{ id: 'm-3' }, { id: 'm-4' }, { id: 'm-5' }] });

    const response = await fetch(`${base}/api/mail/messages?limit=2&offset=2`);
    const body = await response.json() as { messages: unknown[]; hasMore: boolean; total?: number; nextCursor?: string };

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      messages: [{ id: 'm-3' }, { id: 'm-4' }],
      hasMore: true,
    });
    expect(body).not.toHaveProperty('total');
    expect(typeof body.nextCursor).toBe('string');
    expect(query).toHaveBeenCalledTimes(2);
    expect(String(query.mock.calls[1][0])).not.toContain('COUNT(*)');
  });

  it('rejects a cursor of the other list mode instead of reinterpreting it', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: 'acc-1', include_in_unified_inbox: true }] });

    const flatCursor = Buffer.from(JSON.stringify({ v: 1, kind: 'flat', date: null, id: '00000000-0000-4000-8000-000000000001' })).toString('base64url');
    const response = await fetch(`${base}/api/mail/messages?threaded=true&cursor=${flatCursor}`);

    expect(response.status).toBe(400);
    expect(query).not.toHaveBeenCalled();
  });

  it('pages a flat list by keyset without OFFSET when a cursor is supplied', async () => {
    const cursor = Buffer.from(JSON.stringify({
      v: 1, kind: 'flat', date: '2026-09-01T10:00:00.123456Z', id: '00000000-0000-4000-8000-000000000001',
    })).toString('base64url');
    query
      .mockResolvedValueOnce({ rows: [{ id: 'acc-1', include_in_unified_inbox: true }] })
      .mockResolvedValueOnce({ rows: [{ id: 'm-3' }] });

    const response = await fetch(`${base}/api/mail/messages?limit=2&cursor=${cursor}`);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ messages: [{ id: 'm-3' }], hasMore: false });
    expect(query).toHaveBeenCalledTimes(2);
    const pageSql = String(query.mock.calls[1][0]);
    expect(pageSql).toContain('m.date <');
    expect(pageSql).not.toContain('OFFSET');
  });
});
