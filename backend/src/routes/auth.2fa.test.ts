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
vi.mock('../services/redis.js', () => ({ redisClient: { set: vi.fn() } }));
vi.mock('../services/rateLimiter.js', () => ({ consume: vi.fn(), reset: vi.fn() }));

import { authenticator } from 'otplib';
import express from 'express';
import type { Server } from 'node:http';
import { listeningPort } from '../test/net.js';
import authRoutes from './auth.js';
import { query as __mock_query } from '../services/db.js';
import { consume as __mock_consume, reset as __mock_reset } from '../services/rateLimiter.js';
import { redisClient as __mock_redis } from '../services/redis.js';

const query = vi.mocked(__mock_query);
const consume = vi.mocked(__mock_consume);
const reset = vi.mocked(__mock_reset);
const redis = vi.mocked(__mock_redis);

let server: Server;
let base = '';
let session: Record<string, unknown>;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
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
  vi.mocked(redis.set).mockReset().mockResolvedValue('OK');
  session = {
    pendingUserId: 'user-1',
    pendingTOTPExpiry: Date.now() + 60_000,
    regenerate: vi.fn((callback: (error: Error | null) => void) => callback(null)),
  };
});

const challenge = (body: Record<string, unknown>) => fetch(`${base}/api/auth/2fa/challenge`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

describe('the 2FA challenge', () => {
  it('requires a code and a pending authentication', async () => {
    expect((await challenge({})).status).toBe(400);
    session = {};
    expect((await challenge({ code: '123456' })).status).toBe(400);
  });

  it('drops an expired pending authentication', async () => {
    session.pendingTOTPExpiry = Date.now() - 1;
    const response = await challenge({ code: '123456' });
    expect(response.status).toBe(400);
    expect(session.pendingUserId).toBeUndefined();
    expect(session.pendingTOTPExpiry).toBeUndefined();
  });

  it('refuses a user that rotated past the per-user limit', async () => {
    consume.mockImplementation(async (key: string) => String(key).startsWith('totp:')
      ? { limited: true, resetMs: 30_000 }
      : { limited: false, resetMs: 0 });
    const response = await challenge({ code: '123456' });
    expect(response.status).toBe(429);
    expect(query).not.toHaveBeenCalled();
  });

  it('refuses an account without a TOTP secret and an invalid code', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: 'user-1', username: 'ada', totp_secret: null }] });
    expect((await challenge({ code: '123456' })).status).toBe(401);

    const secret = authenticator.generateSecret();
    query.mockResolvedValueOnce({ rows: [{ id: 'user-1', username: 'ada', totp_secret: secret }] });
    expect((await challenge({ code: '000000' })).status).toBe(401);
  });

  it('regenerates the session and clears the user limiter on a valid code', async () => {
    const secret = authenticator.generateSecret();
    query.mockResolvedValueOnce({ rows: [{ id: 'user-1', username: 'ada', is_admin: false, totp_secret: secret }] });
    const response = await challenge({ code: authenticator.generate(secret) });
    expect(response.status).toBe(200);
    expect(session.regenerate).toHaveBeenCalled();
    expect(session.userId).toBe('user-1');
    expect(reset).toHaveBeenCalledWith('totp:user-1');
  });

  it('refuses a replayed code', async () => {
    const secret = authenticator.generateSecret();
    query.mockResolvedValueOnce({ rows: [{ id: 'user-1', username: 'ada', totp_secret: secret }] });
    vi.mocked(redis.set).mockResolvedValueOnce(null);
    expect((await challenge({ code: authenticator.generate(secret) })).status).toBe(401);
  });
});

describe('forced 2FA enrollment', () => {
  const enable = (body: Record<string, unknown>) => fetch(`${base}/api/auth/2fa/enrollment/enable`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

  beforeEach(() => {
    session.pendingMFAEnrollment = true;
    session.pendingTOTPSecret = 'JBSWY3DPEHPK3PXP';
    session.pendingTOTPSetupExpiry = Date.now() + 60_000;
  });

  it('requires a code and a pending enrollment', async () => {
    expect((await enable({})).status).toBe(400);
    delete session.pendingMFAEnrollment;
    expect((await enable({ code: '123456' })).status).toBe(400);
  });

  it('refuses an expired authentication or setup window', async () => {
    session.pendingTOTPExpiry = Date.now() - 1;
    expect((await enable({ code: '123456' })).status).toBe(400);
    session.pendingTOTPExpiry = Date.now() + 60_000;
    session.pendingTOTPSetupExpiry = Date.now() - 1;
    expect((await enable({ code: '123456' })).status).toBe(400);
  });

  it('refuses an invalid code without writing the secret', async () => {
    expect((await enable({ code: '000000' })).status).toBe(400);
    expect(query).not.toHaveBeenCalledWith(expect.stringContaining('UPDATE users SET totp_secret'), expect.anything());
  });

  it('stores the secret and signs the user in', async () => {
    query
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: 'user-1', username: 'ada', is_admin: false }] });

    const response = await enable({ code: authenticator.generate('JBSWY3DPEHPK3PXP') });

    expect(response.status).toBe(200);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('UPDATE users SET totp_secret'), ['JBSWY3DPEHPK3PXP', 'user-1']);
    expect(session.userId).toBe('user-1');
  });
});
