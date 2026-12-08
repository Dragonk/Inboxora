import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import { listeningPort } from '../test/net.js';

const pushState = vi.hoisted(() => ({ configured: true }));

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
vi.mock('../services/pushNotifications.js', () => ({
  get pushConfigured() { return pushState.configured; },
}));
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
import { resolveForConnection as __mock_resolveForConnection } from '../services/hostValidation.js';

const query = vi.mocked(__mock_query);
const resolveForConnection = vi.mocked(__mock_resolveForConnection);

let server: Server;
let base = '';
const previousVapidKey = process.env.VAPID_PUBLIC_KEY;

beforeAll(async () => {
  process.env.VAPID_PUBLIC_KEY = 'test-vapid-public-key';
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    // The real session middleware is not part of this route test; the header lets a
    // single app instance act as an authenticated user or as an anonymous caller.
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
  if (previousVapidKey === undefined) delete process.env.VAPID_PUBLIC_KEY;
  else process.env.VAPID_PUBLIC_KEY = previousVapidKey;
});

beforeEach(() => {
  pushState.configured = true;
  query.mockReset().mockResolvedValue({ rows: [] });
  resolveForConnection.mockReset().mockResolvedValue({ host: '203.0.113.10', servername: 'push.example.com' });
});

const subscription = { endpoint: 'https://push.example.com/subscription/1', keys: { p256dh: 'public-key', auth: 'auth-secret' } };

function subscribe(body: unknown, userId?: string) {
  return fetch(`${base}/api/auth/push/subscribe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(userId ? { 'x-test-user': userId } : {}) },
    body: JSON.stringify(body),
  });
}

function unsubscribe(body: unknown, userId?: string) {
  return fetch(`${base}/api/auth/push/unsubscribe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(userId ? { 'x-test-user': userId } : {}) },
    body: JSON.stringify(body),
  });
}

describe('POST /api/auth/push/subscribe', () => {
  it('requires a session', async () => {
    const response = await subscribe(subscription);

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Not authenticated' });
    expect(query).not.toHaveBeenCalled();
  });

  it('rejects an incomplete subscription before resolving the endpoint host', async () => {
    const response = await subscribe({ endpoint: 'https://push.example.com/1', keys: { p256dh: 'public-key' } }, 'user-1');

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid push subscription object.' });
    expect(resolveForConnection).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it('rejects an endpoint that is not a URL or not HTTPS', async () => {
    const notAUrl = await subscribe({ ...subscription, endpoint: 'not a url' }, 'user-1');
    expect(notAUrl.status).toBe(400);
    expect(await notAUrl.json()).toEqual({ error: 'Push endpoint is not a valid URL.' });

    const insecure = await subscribe({ ...subscription, endpoint: 'http://push.example.com/1' }, 'user-1');
    expect(insecure.status).toBe(400);
    expect(await insecure.json()).toEqual({ error: 'Push endpoint must use HTTPS.' });

    expect(resolveForConnection).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it('refuses a private or unresolvable endpoint host and stores nothing', async () => {
    resolveForConnection.mockRejectedValueOnce(new Error('Host resolves to a private or reserved IP address'));

    const response = await subscribe({ ...subscription, endpoint: 'https://127.0.0.1/subscription/1' }, 'user-1');

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Push endpoint host is not allowed.' });
    expect(resolveForConnection).toHaveBeenCalledWith('127.0.0.1');
    expect(query).not.toHaveBeenCalled();
  });

  it('upserts an allowed subscription for the session user only', async () => {
    const response = await subscribe(subscription, 'user-1');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(resolveForConnection).toHaveBeenCalledWith('push.example.com');
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth)');
    expect(sql).toContain('ON CONFLICT (user_id, endpoint) DO UPDATE');
    expect(params).toEqual(['user-1', subscription.endpoint, 'public-key', 'auth-secret']);
  });

  it('does not leak database errors to the client', async () => {
    query.mockRejectedValueOnce(new Error('duplicate key value violates unique constraint'));

    const response = await subscribe(subscription, 'user-1');

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Failed to save push subscription.' });
  });
});

describe('POST /api/auth/push/unsubscribe', () => {
  it('requires a session and an endpoint', async () => {
    expect((await unsubscribe({ endpoint: subscription.endpoint })).status).toBe(401);
    expect(query).not.toHaveBeenCalled();

    const missing = await unsubscribe({}, 'user-1');
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({ error: 'endpoint required.' });
    expect(query).not.toHaveBeenCalled();
  });

  it('deletes only the subscription owned by the session user', async () => {
    const response = await unsubscribe({ endpoint: subscription.endpoint }, 'user-1');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(query).toHaveBeenCalledWith(
      'DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2',
      ['user-1', subscription.endpoint],
    );
  });

  it('does not leak database errors to the client', async () => {
    query.mockRejectedValueOnce(new Error('connection terminated'));

    const response = await unsubscribe({ endpoint: subscription.endpoint }, 'user-1');

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Failed to remove push subscription.' });
  });
});

describe('GET /api/auth/push/vapid-key', () => {
  it('requires a session', async () => {
    const response = await fetch(`${base}/api/auth/push/vapid-key`);

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Not authenticated' });
  });

  it('reports when push is not configured on this server', async () => {
    pushState.configured = false;

    const response = await fetch(`${base}/api/auth/push/vapid-key`, { headers: { 'x-test-user': 'user-1' } });

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Push notifications are not configured on this server.' });
  });

  it('returns the public key, never a private one', async () => {
    const response = await fetch(`${base}/api/auth/push/vapid-key`, { headers: { 'x-test-user': 'user-1' } });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ publicKey: 'test-vapid-public-key' });
  });
});
