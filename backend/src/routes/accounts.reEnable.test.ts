import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { listeningPort } from '../test/net.js';
import type { Server } from 'node:http';

vi.mock('../services/db.js', () => ({ query: vi.fn() }));
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (req: { session?: { userId?: string } }, _res: unknown, next: () => void) => {
    req.session = { userId: 'user-1' };
    next();
  },
}));
vi.mock('../index.js', () => ({
  imapManager: {
    disconnectAccount: vi.fn(async () => {}),
    connectAccount: vi.fn(async () => false),
  },
}));
vi.mock('../services/connectionPolicy.js', () => ({
  getConnectionPolicy: vi.fn().mockResolvedValue({
    allowPrivateHosts: false,
    allowInsecureTls: false,
    allowNonstandardPorts: false,
  }),
}));

import express from 'express';
import accountRoutes from './accounts.js';
import { query as __mock_query } from '../services/db.js';

const query = vi.mocked(__mock_query);

describe('PUT /api/accounts/:id cancellation recovery request', () => {
  let server: Server;
  let base = '';

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/accounts', accountRoutes);
    await new Promise<void>(resolve => {
      server = app.listen(0, () => resolve());
    });
    base = `http://127.0.0.1:${listeningPort(server)}`;
  });

  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  beforeEach(() => {
    query.mockReset();
  });

  it('clears a previous request error when re-enabling cancels removal', async () => {
    const id = '44444444-4444-4444-4444-444444444444';
    query.mockImplementation(async sql => {
      if (sql.startsWith('SELECT id FROM email_accounts')) return { rows: [{ id }] };
      if (sql.startsWith('UPDATE email_accounts')) return { rows: [{ id, enabled: true, protocol: 'imap' }] };
      return { rows: [] };
    });

    const response = await fetch(`${base}/api/accounts/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });

    expect(response.status).toBe(200);
    const update = query.mock.calls.find(([sql]) => String(sql).startsWith('UPDATE email_accounts'));
    expect(update).toBeDefined();
    expect(String(update?.[0])).toContain('reindex_requested_at = CASE WHEN deletion_requested_at IS NOT NULL THEN NOW() ELSE reindex_requested_at END');
    expect(String(update?.[0])).toContain('reindex_error = CASE WHEN deletion_requested_at IS NOT NULL THEN NULL ELSE reindex_error END');
  });
});
