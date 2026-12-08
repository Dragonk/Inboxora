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
  session = { pendingUserId: 'user-1', pendingTOTPExpiry: Date.now() + 60_000 };
});

const request = () => fetch(`${base}/api/auth/2fa/send-email-otp`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
});

describe('sending the 2FA email code', () => {
  it('requires a pending authentication that is not an enrollment', async () => {
    session = {};
    expect((await request()).status).toBe(400);
    session = { pendingUserId: 'user-1', pendingMFAEnrollment: true, pendingTOTPExpiry: Date.now() + 60_000 };
    expect((await request()).status).toBe(400);
  });

  it('refuses an expired pending authentication', async () => {
    session.pendingTOTPExpiry = Date.now() - 1;
    expect((await request()).status).toBe(400);
  });

  it('bounds how often a code can be requested', async () => {
    consume.mockImplementation(async (key: string) => String(key).startsWith('otp-send:')
      ? { limited: true, resetMs: 60_000 }
      : { limited: false, resetMs: 0 });
    expect((await request()).status).toBe(429);
    expect(query).not.toHaveBeenCalled();
  });

  it('refuses when no recovery address is configured', async () => {
    expect((await request()).status).toBe(400);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('recovery_email'), ['user-1']);
  });
});
