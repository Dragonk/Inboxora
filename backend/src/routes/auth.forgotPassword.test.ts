import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/db.js', () => ({ query: vi.fn(), pool: {} }));
vi.mock('../index.js', () => ({
  imapManager: {
    updateSyncIntervalForUser: vi.fn(),
    updateFolderSyncIntervalForUser: vi.fn(),
    connectAllForUser: vi.fn(),
  },
}));
vi.mock('../services/encryption.js', () => ({
  decrypt: (value: unknown) => value,
  encrypt: (value: unknown) => value,
}));
vi.mock('../services/pushNotifications.js', () => ({ pushConfigured: false }));
vi.mock('../services/hostValidation.js', () => ({ validateHost: vi.fn(), resolveForConnection: vi.fn() }));
vi.mock('../services/connectionPolicy.js', () => ({ getConnectionPolicy: vi.fn() }));
vi.mock('../services/authLimiter.js', () => ({ authLimiterConfig: { maxRequests: 10, windowMs: 900000 } }));
vi.mock('../services/authEvents.js', () => ({ logAuthEvent: vi.fn() }));
vi.mock('../services/mailer.js', () => ({ sendSystemEmail: vi.fn() }));
vi.mock('./oidc.js', () => ({ buildEndSessionUrl: vi.fn() }));
vi.mock('../services/categorizer.js', () => ({ invalidateGlobalCategorizationCache: vi.fn() }));
vi.mock('../services/redis.js', () => ({ redisClient: {} }));
vi.mock('../services/rateLimiter.js', () => ({ consume: vi.fn(), reset: vi.fn() }));

import express from 'express';
import type { Server } from 'node:http';
import { listeningPort } from '../test/net.js';
import authRoutes from './auth.js';
import { query as __mock_query } from '../services/db.js';
import { consume as __mock_consume } from '../services/rateLimiter.js';
import { sendSystemEmail as __mock_mailer } from '../services/mailer.js';

const query = vi.mocked(__mock_query);
const consume = vi.mocked(__mock_consume);
const mailer = vi.mocked(__mock_mailer);

let server: Server;
let base = '';

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { (req as { session?: unknown }).session = {}; next(); });
  app.use('/api/auth', authRoutes);
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()); });
  base = `http://127.0.0.1:${listeningPort(server)}`;
});

afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });

beforeEach(() => {
  query.mockReset().mockResolvedValue({ rows: [] });
  consume.mockReset().mockResolvedValue({ limited: false, resetMs: 0 });
  mailer.mockReset();
});

const forgot = (body: Record<string, unknown>) => fetch(`${base}/api/auth/forgot-password`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

describe('forgot password', () => {
  it('requires a syntactically valid address', async () => {
    expect((await forgot({})).status).toBe(400);
    expect((await forgot({ email: 'not-an-address' })).status).toBe(400);
  });

  it('answers the same for an unknown address, so it reveals nothing', async () => {
    const unknown = await forgot({ email: 'nobody@example.test' });
    expect(unknown.status).toBe(200);

    // An SSO-only account (no password) is answered identically and mails nothing.
    query.mockImplementation(async (sql: string) => String(sql).includes('FROM users')
      ? { rows: [{ id: 'user-1', password_hash: null }] }
      : { rows: [] });
    const ssoOnly = await forgot({ email: 'sso@example.test' });
    expect(ssoOnly.status).toBe(200);
    expect(await ssoOnly.json()).toEqual(await unknown.json());
    expect(mailer).not.toHaveBeenCalled();
  });
});
