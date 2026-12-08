import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import { listeningPort } from '../test/net.js';

vi.mock('../services/db.js', () => ({ query: vi.fn(), pool: {} }));
vi.mock('../index.js', () => ({
  imapManager: {
    connectAllForUser: vi.fn(),
    disconnectUser: vi.fn(),
    updateSyncIntervalForUser: vi.fn(),
    updateFolderSyncIntervalForUser: vi.fn(),
  },
}));
vi.mock('../services/encryption.js', () => ({
  decrypt: (value: unknown) => value,
  encrypt: (value: unknown) => value,
}));
vi.mock('../services/pushNotifications.js', () => ({ pushConfigured: false }));
vi.mock('../services/hostValidation.js', () => ({
  validateHost: vi.fn(),
  resolveForConnection: vi.fn(),
}));
vi.mock('../services/connectionPolicy.js', () => ({ getConnectionPolicy: vi.fn() }));
vi.mock('../services/authLimiter.js', () => ({ authLimiterConfig: { maxRequests: 10, windowMs: 900000 } }));
vi.mock('../services/authEvents.js', () => ({ logAuthEvent: vi.fn() }));
vi.mock('../services/mailer.js', () => ({ sendSystemEmail: vi.fn() }));
vi.mock('./oidc.js', () => ({ buildEndSessionUrl: vi.fn() }));
vi.mock('../services/categorizer.js', () => ({ invalidateGlobalCategorizationCache: vi.fn() }));
vi.mock('../services/redis.js', () => ({ redisClient: {} }));
vi.mock('../services/rateLimiter.js', () => ({ consume: vi.fn(), reset: vi.fn() }));

import express from 'express';
import authRoutes from './auth.js';
import { query as __mock_query } from '../services/db.js';
import { shouldBlockRemoteImages } from '../services/emailSanitizer.js';

const query = vi.mocked(__mock_query);

let server: Server;
let base = '';

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const header = req.headers['x-test-user'];
    (req as { session?: unknown }).session = { userId: typeof header === 'string' ? header : undefined };
    next();
  });
  app.use('/api/auth', authRoutes);
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()); });
  base = `http://127.0.0.1:${listeningPort(server)}`;
});

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
});

beforeEach(() => {
  query.mockReset().mockResolvedValue({ rows: [] });
});

function whitelistAdd(body: unknown, userId?: string) {
  return fetch(`${base}/api/auth/preferences/whitelist-add`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(userId ? { 'x-test-user': userId } : {}) },
    body: JSON.stringify(body),
  });
}

describe('POST /api/auth/preferences/whitelist-add', () => {
  it('requires a session', async () => {
    const response = await whitelistAdd({ type: 'domain', value: 'example.com' });

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Not authenticated' });
    expect(query).not.toHaveBeenCalled();
  });

  it('rejects an unknown type and an empty value', async () => {
    const badType = await whitelistAdd({ type: 'ip', value: 'example.com' }, 'user-1');
    expect(badType.status).toBe(400);
    expect(await badType.json()).toEqual({ error: 'type must be "address" or "domain" and value must be a non-empty string' });

    const empty = await whitelistAdd({ type: 'domain', value: '   ' }, 'user-1');
    expect(empty.status).toBe(400);

    expect(query).not.toHaveBeenCalled();
  });

  it('rejects a malformed address or domain instead of persisting it', async () => {
    const badAddress = await whitelistAdd({ type: 'address', value: 'not-an-address' }, 'user-1');
    expect(badAddress.status).toBe(400);
    expect(await badAddress.json()).toEqual({ error: 'Invalid email address format' });

    const badDomain = await whitelistAdd({ type: 'domain', value: 'localhost' }, 'user-1');
    expect(badDomain.status).toBe(400);
    expect(await badDomain.json()).toEqual({ error: 'Invalid domain format' });

    expect(query).not.toHaveBeenCalled();
  });

  it('normalizes a domain and merges it atomically into the session user preferences', async () => {
    const response = await whitelistAdd({ type: 'domain', value: '  Example.COM ' }, 'user-1');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('jsonb_set');
    expect(sql).toContain('WHERE id = $1');
    expect(params).toEqual(['user-1', 'domains', 'example.com']);
  });

  it('stores a leading-dot domain in the same bare form it validated', async () => {
    const response = await whitelistAdd({ type: 'domain', value: '  .Example.COM ' }, 'user-1');

    expect(response.status).toBe(200);
    const [, params] = query.mock.calls[0];
    expect(params).toEqual(['user-1', 'domains', 'example.com']);
  });

  it('matches both stored domain spellings against the sender domain', () => {
    const preferences = (domain: string) => ({ blockRemoteImages: true, imageWhitelist: { domains: [domain] } });

    for (const stored of ['example.com', '.example.com']) {
      expect(shouldBlockRemoteImages(preferences(stored), { from_email: 'newsletter@mail.example.com' })).toBe(false);
      expect(shouldBlockRemoteImages(preferences(stored), { from_email: 'newsletter@notexample.com' })).toBe(true);
    }
  });

  it('normalizes an address into the addresses list', async () => {
    const response = await whitelistAdd({ type: 'address', value: ' User@Example.COM ' }, 'user-1');

    expect(response.status).toBe(200);
    const [, params] = query.mock.calls[0];
    expect(params).toEqual(['user-1', 'addresses', 'user@example.com']);
  });
});
