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
  session = {
    pendingUserId: 'user-1',
    pendingTOTPExpiry: Date.now() + 60_000,
    regenerate: vi.fn((callback: (error: Error | null) => void) => callback(null)),
  };
});

const verify = (body: Record<string, unknown>) => fetch(`${base}/api/auth/2fa/verify-email-otp`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

describe('verifying the 2FA email code', () => {
  it('requires a code and a pending authentication', async () => {
    expect((await verify({})).status).toBe(400);
    session = {};
    expect((await verify({ code: '123456' })).status).toBe(400);
  });

  it('drops an expired pending authentication', async () => {
    session.pendingTOTPExpiry = Date.now() - 1;
    const response = await verify({ code: '123456' });
    expect(response.status).toBe(400);
    expect(session.pendingUserId).toBeUndefined();
  });

  it('refuses once the per-user attempt limit is reached', async () => {
    consume.mockImplementation(async (key: string) => String(key).startsWith('totp:')
      ? { limited: true, resetMs: 30_000 }
      : { limited: false, resetMs: 0 });
    expect((await verify({ code: '123456' })).status).toBe(429);
    expect(query).not.toHaveBeenCalled();
  });

  it('consumes the token, regenerates the session and signs the user in', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'token-1' }] })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: 'user-1', username: 'ada', is_admin: false }] });

    const response = await verify({ code: ' 123456 ' });

    expect(response.status).toBe(200);
    expect(query).toHaveBeenCalledWith('UPDATE email_otp_tokens SET used_at = NOW() WHERE id = $1', ['token-1']);
    expect(session.regenerate).toHaveBeenCalled();
    expect(session.userId).toBe('user-1');
    expect(session.username).toBe('ada');
  });

  it('refuses an unknown or expired code without consuming anything', async () => {
    const response = await verify({ code: '123456' });
    expect(response.status).toBe(401);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('email_otp_tokens'), ['user-1', expect.stringMatching(/^[a-f0-9]{64}$/)]);
    expect(query).not.toHaveBeenCalledWith(expect.stringContaining('SET used_at'), expect.anything());
  });
});
