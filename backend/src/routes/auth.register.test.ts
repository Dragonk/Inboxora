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

const query = vi.mocked(__mock_query);
const consume = vi.mocked(__mock_consume);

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
});

const register = (body: Record<string, unknown>) => fetch(`${base}/api/auth/register`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

describe('registration validation', () => {
  it('requires both fields before touching the database', async () => {
    expect((await register({ username: 'ada' })).status).toBe(400);
    expect(query).not.toHaveBeenCalled();
  });

  it('bounds the username and refuses control characters', async () => {
    expect((await register({ username: 'a'.repeat(121), password: 'secret' })).status).toBe(400);
    expect((await register({ username: 'ada\u0000', password: 'secret' })).status).toBe(400);
    expect(query).not.toHaveBeenCalled();
  });
});
