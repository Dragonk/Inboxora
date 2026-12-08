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

import bcrypt from 'bcryptjs';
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
  app.use((req, _res, next) => {
    (req as { session?: unknown }).session = {
      destroy: vi.fn((callback: () => void) => callback()),
      regenerate: vi.fn((callback: (error: Error | null) => void) => callback(null)),
    };
    next();
  });
  app.use('/api/auth', authRoutes);
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()); });
  base = `http://127.0.0.1:${listeningPort(server)}`;
});

afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });

beforeEach(() => {
  query.mockReset().mockResolvedValue({ rows: [] });
  consume.mockReset().mockResolvedValue({ limited: false, resetMs: 0 });
});

const login = (body: Record<string, unknown>) => fetch(`${base}/api/auth/login`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

describe('password login', () => {
  it('requires both fields before touching the database', async () => {
    expect((await login({ username: 'ada' })).status).toBe(400);
    expect(query).not.toHaveBeenCalled();
  });

  it('refuses password login when an admin disabled it', async () => {
    query.mockResolvedValueOnce({ rows: [{ value: 'true' }] });
    const response = await login({ username: 'ada', password: 'secret' });
    expect(response.status).toBe(403);
    expect((await response.json()) as { error: string }).toMatchObject({ error: expect.stringContaining('SSO') });
  });

  it('answers the same generic refusal for an unknown user', async () => {
    query.mockResolvedValue({ rows: [] });
    const response = await login({ username: 'nobody', password: 'secret' });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Invalid credentials' });
  });

  it('names single sign-on for an account without a password', async () => {
    query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ id: 'user-1', username: 'sso', password_hash: null }] });
    const response = await login({ username: 'sso', password: 'secret' });
    expect(response.status).toBe(401);
    expect((await response.json()) as { error: string }).toMatchObject({ error: expect.stringContaining('SSO') });
  });

  it('lets a valid trusted device skip the TOTP challenge', async () => {
    const passwordHash = bcrypt.hashSync('right-password', 4);
    query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: 'user-1', username: 'ada', is_admin: false, password_hash: passwordHash, totp_enabled: true }] })
      .mockResolvedValueOnce({ rows: [{ id: 'device-1' }] })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 });

    const response = await fetch(`${base}/api/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: 'mf_td=raw-device-token' },
      body: JSON.stringify({ username: 'ada', password: 'right-password' }),
    });

    expect(response.status).toBe(200);
    const body = await response.json() as { user: { id: string } };
    expect(body.user.id).toBe('user-1');
    // A full session, not a pending TOTP challenge.
    expect(query).not.toHaveBeenCalledWith(expect.stringContaining('mfa_enforcement'), expect.anything());
  });

  it('refuses a wrong password without starting a session', async () => {
    const passwordHash = bcrypt.hashSync('right-password', 4);
    query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ id: 'user-1', username: 'ada', password_hash: passwordHash }] });
    const response = await login({ username: 'ada', password: 'wrong-password' });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Invalid credentials' });
  });
});
