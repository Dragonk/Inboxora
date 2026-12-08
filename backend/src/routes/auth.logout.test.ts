import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/db.js', () => ({ query: vi.fn(), pool: {} }));
vi.mock('../index.js', () => ({
  imapManager: {
    updateSyncIntervalForUser: vi.fn(),
    updateFolderSyncIntervalForUser: vi.fn(),
    connectAllForUser: vi.fn(),
    disconnectUser: vi.fn(),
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
vi.mock('./oidc.js', () => ({ buildEndSessionUrl: vi.fn(async () => null) }));
vi.mock('../services/categorizer.js', () => ({ invalidateGlobalCategorizationCache: vi.fn() }));
vi.mock('../services/redis.js', () => ({ redisClient: {} }));
vi.mock('../services/rateLimiter.js', () => ({ consume: vi.fn(), reset: vi.fn() }));

import { createHash } from 'node:crypto';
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
    userId: 'user-1',
    destroy: vi.fn((callback: (error?: Error | null) => void) => callback(null)),
  };
});

const logout = (cookie?: string) => fetch(`${base}/api/auth/logout`, {
  method: 'POST', headers: cookie ? { cookie } : {},
});

describe('logging out', () => {
  it('destroys the session', async () => {
    const response = await logout();
    expect(response.status).toBe(200);
    expect(session.destroy).toHaveBeenCalled();
  });

  it('deletes only the trusted device this session presented', async () => {
    await logout('mf_td=raw-device-token');
    const expected = createHash('sha256').update('raw-device-token').digest('hex');
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('DELETE FROM trusted_devices'),
      ['user-1', expected],
    );
  });

  it('deletes no device without a session user', async () => {
    session = { destroy: vi.fn((callback: (error?: Error | null) => void) => callback(null)) };
    await logout('mf_td=raw-device-token');
    expect(query).not.toHaveBeenCalledWith(expect.stringContaining('DELETE FROM trusted_devices'), expect.anything());
  });
});
