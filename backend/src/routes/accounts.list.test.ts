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
vi.mock('../plugins/registry.js', () => ({
  pluginRegistry: { collectHook: vi.fn(), runHook: vi.fn() },
}));

import express from 'express';
import accountRoutes from './accounts.js';
import { query as __mock_query } from '../services/db.js';
import { pluginRegistry as __mock_registry } from '../plugins/registry.js';

// Cast mocked module exports so their vitest mock helpers type-check.
const query = vi.mocked(__mock_query);
const collectHook = vi.mocked(__mock_registry.collectHook);
const ACCOUNT_ID = '11111111-1111-1111-1111-111111111111';

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/accounts', accountRoutes);
  return app;
}

describe('GET /api/accounts', () => {
  let server: Server;
  let base = '';

  beforeAll(async () => {
    await new Promise<void>(resolve => {
      server = buildApp().listen(0, () => resolve());
    });
    base = `http://127.0.0.1:${listeningPort(server)}`;
  });

  afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
  });

  beforeEach(() => {
    query.mockReset();
    collectHook.mockReset();
  });

  it('enriches every account with one batched plugin hook', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'a1', signature: null }, { id: 'a2', signature: '-- sig' }] })
      .mockResolvedValueOnce({ rows: [] });
    collectHook.mockResolvedValueOnce([{ a1: { gtd_enabled: true }, a2: { gtd_enabled: false } }]);

    const response = await fetch(`${base}/api/accounts`);
    const body = await response.json() as Array<{ gtd_enabled?: boolean }>;

    expect(response.status).toBe(200);
    expect(collectHook).toHaveBeenCalledTimes(1);
    expect(collectHook).toHaveBeenCalledWith('enrichAccounts', {
      accounts: [{ id: 'a1', signature: null }, { id: 'a2', signature: '-- sig' }],
    });
    expect(body.map(account => account.gtd_enabled)).toEqual([true, false]);
    // One query for the accounts and one for their aliases: no per-account reads.
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('lists an account\'s folders with one ownership-scoped query', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: 'f1', path: 'INBOX' }, { id: 'f2', path: 'Sent' }] });

    const response = await fetch(`${base}/api/accounts/${ACCOUNT_ID}/folders`);
    const body = await response.json() as Array<{ path?: string }>;

    expect(response.status).toBe(200);
    expect(body.map(folder => folder.path)).toEqual(['INBOX', 'Sent']);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0]).toContain('LEFT JOIN folders');
    expect(query.mock.calls[0][1]).toEqual([ACCOUNT_ID, 'user-1']);
  });

  it('returns 404 when the folder query finds no owned account', async () => {
    query.mockResolvedValueOnce({ rows: [] });

    const response = await fetch(`${base}/api/accounts/22222222-2222-2222-2222-222222222222/folders`);

    expect(response.status).toBe(404);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('returns an empty list for an owned account without folders', async () => {
    // The LEFT JOIN yields one row of NULL folder columns for an owned, empty account.
    query.mockResolvedValueOnce({ rows: [{ id: null, path: null }] });

    const response = await fetch(`${base}/api/accounts/${ACCOUNT_ID}/folders`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([]);
    expect(query).toHaveBeenCalledTimes(1);
  });
});
