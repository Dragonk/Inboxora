import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/db.js', () => ({ query: vi.fn(), pool: {} }));
vi.mock('../index.js', () => ({
  imapManager: {
    updateSyncIntervalForUser: vi.fn(),
    updateFolderSyncIntervalForUser: vi.fn(),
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
import { consume as __mock_consume, reset as __mock_reset } from '../services/rateLimiter.js';

const query = vi.mocked(__mock_query);
const consume = vi.mocked(__mock_consume);
const reset = vi.mocked(__mock_reset);

let server: Server;
let base = '';
let session: Record<string, unknown>;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  // A minimal cookie session: the mutable object a real session would hand the router.
  app.use((req, _res, next) => { (req as { session?: unknown }).session = session; next(); });
  app.use('/api/auth', authRoutes);
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()); });
  base = `http://127.0.0.1:${listeningPort(server)}`;
});

afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });

beforeEach(() => {
  query.mockReset().mockResolvedValue({ rows: [] });
  consume.mockReset().mockResolvedValue({ limited: false, resetMs: 0 });
  reset.mockReset().mockResolvedValue(undefined);
  session = { userId: 'user-1', locked: false, destroy: vi.fn((callback: () => void) => callback()) };
});

const post = (path: string, body: unknown = {}) => fetch(`${base}/api/auth${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

describe('the session lock', () => {
  it('locks an authenticated session', async () => {
    const response = await post('/lock');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(session.locked).toBe(true);
  });

  it('refuses to lock without a session', async () => {
    session = {};
    expect((await post('/lock')).status).toBe(401);
  });
});

describe('unlocking', () => {
  it('requires a session and a PIN', async () => {
    session = {};
    expect((await post('/unlock', { pin: '1234' })).status).toBe(401);
    session = { userId: 'user-1', locked: true };
    expect((await post('/unlock', {})).status).toBe(400);
  });

  it('refuses an account without a PIN', async () => {
    query.mockResolvedValue({ rows: [{ lock_pin_hash: null }] });
    expect((await post('/unlock', { pin: '1234' })).status).toBe(400);
  });

  it('counts a wrong PIN and leaves the session locked', async () => {
    session.locked = true;
    query.mockResolvedValue({ rows: [{ lock_pin_hash: bcrypt.hashSync('1234', 4) }] });
    const response = await post('/unlock', { pin: '9999' });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Incorrect PIN' });
    expect(consume).toHaveBeenCalledWith('unlock:user-1', 4, expect.any(Number));
    expect(session.locked).toBe(true);
  });

  it('signs out after the last allowed failure', async () => {
    query.mockResolvedValue({ rows: [{ lock_pin_hash: bcrypt.hashSync('1234', 4) }] });
    consume.mockResolvedValue({ limited: true, resetMs: 1000 });
    const response = await post('/unlock', { pin: '9999' });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Too many attempts', signedOut: true });
    expect(session.destroy).toHaveBeenCalled();
    expect(reset).toHaveBeenCalledWith('unlock:user-1');
  });

  it('unlocks with the right PIN and clears the failure counter', async () => {
    query.mockResolvedValue({ rows: [{ lock_pin_hash: bcrypt.hashSync('1234', 4) }] });
    session.locked = true;
    const response = await post('/unlock', { pin: '1234' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(session.locked).toBe(false);
    expect(reset).toHaveBeenCalledWith('unlock:user-1');
  });
});

describe('the lock PIN', () => {
  it('requires a session and a 4 to 6 digit PIN', async () => {
    session = {};
    expect((await post('/lock-pin', { pin: '1234' })).status).toBe(401);
    session = { userId: 'user-1' };
    expect((await post('/lock-pin', { pin: '12' })).status).toBe(400);
    expect((await post('/lock-pin', { pin: '1234567' })).status).toBe(400);
  });

  it('requires the current PIN before replacing one', async () => {
    query.mockResolvedValue({ rows: [{ lock_pin_hash: bcrypt.hashSync('1234', 4) }] });
    expect((await post('/lock-pin', { pin: '5678' })).status).toBe(403);
    expect((await post('/lock-pin', { pin: '5678', currentPin: '0000' })).status).toBe(403);
    expect((await post('/lock-pin', { pin: '5678', currentPin: '1234' })).status).toBe(200);
  });

  it('sets a first PIN without a current one, storing only its hash', async () => {
    query.mockResolvedValue({ rows: [{ lock_pin_hash: null }] });
    expect((await post('/lock-pin', { pin: '1234' })).status).toBe(200);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE users SET lock_pin_hash'),
      [expect.stringMatching(/^\$2[aby]\$/), 'user-1'],
    );
  });
});

describe('removing the lock PIN', () => {
  const remove = (body: Record<string, unknown> = {}) => fetch(`${base}/api/auth/lock-pin`, {
    method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

  it('requires a session', async () => {
    session = {};
    expect((await remove()).status).toBe(401);
  });

  it('is a no-op when no PIN is stored', async () => {
    query.mockResolvedValue({ rows: [{ lock_pin_hash: null }] });
    const response = await remove();
    expect(await response.json()).toEqual({ ok: true });
    expect(query).not.toHaveBeenCalledWith(expect.stringContaining('UPDATE users SET lock_pin_hash = NULL'), expect.anything());
  });

  it('requires the current PIN before clearing one', async () => {
    query.mockResolvedValue({ rows: [{ lock_pin_hash: bcrypt.hashSync('1234', 4) }] });
    expect((await remove()).status).toBe(403);
    expect((await remove({ currentPin: '0000' })).status).toBe(403);
    expect((await remove({ currentPin: '1234' })).status).toBe(200);
    expect(query).toHaveBeenCalledWith('UPDATE users SET lock_pin_hash = NULL WHERE id = $1', ['user-1']);
  });
});

describe('the session identity', () => {
  const me = () => fetch(`${base}/api/auth/me`);

  it('reports capabilities and never the stored hashes', async () => {
    query.mockResolvedValue({ rows: [{
      id: 'user-1', username: 'ada', display_name: 'Ada', avatar: null, is_admin: true, totp_enabled: true,
      password_hash: '$2b$hash', lock_pin_hash: '$2b$pin',
    }] });
    session.locked = true;

    const response = await me();
    const body = await response.json() as { user: Record<string, unknown> };

    expect(response.status).toBe(200);
    expect(body.user).toMatchObject({ id: 'user-1', isAdmin: true, totpEnabled: true, hasPassword: true, hasLockPin: true, locked: true });
    expect(JSON.stringify(body)).not.toContain('$2b$');
    expect(session.isAdmin).toBe(true);
  });

  it('refuses without a session or when the user no longer exists', async () => {
    session = {};
    expect((await me()).status).toBe(401);
    session = { userId: 'gone' };
    query.mockResolvedValue({ rows: [] });
    expect((await me()).status).toBe(401);
  });
});
