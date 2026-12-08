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
  session = { userId: 'user-1' };
});

describe('PATCH /auth/profile', () => {
  const patch = (body: unknown) => fetch(`${base}/api/auth/profile`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

  it('requires a session', async () => {
    session = {};
    expect((await patch({ displayName: 'Ada' })).status).toBe(401);
  });

  it('requires something to update', async () => {
    expect((await patch({})).status).toBe(400);
    expect(query).not.toHaveBeenCalled();
  });

  it('trims and caps the display name, storing an empty one as null', async () => {
    expect(await (await patch({ displayName: `  ${'a'.repeat(120)}  ` })).json()).toEqual({ ok: true, displayName: 'a'.repeat(100) });
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining('UPDATE users SET display_name'), ['a'.repeat(100), 'user-1']);

    expect(await (await patch({ displayName: '   ' })).json()).toEqual({ ok: true, displayName: null });
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining('UPDATE users SET display_name'), [null, 'user-1']);
  });
});

describe('POST /auth/avatar', () => {
  const upload = (avatar: unknown) => fetch(`${base}/api/auth/avatar`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ avatar }),
  });
  const valid = `data:image/png;base64,${Buffer.from('png').toString('base64')}`;

  it('accepts only a bounded inline image', async () => {
    expect((await upload('https://example.test/a.png')).status).toBe(400);
    expect((await upload('data:text/html;base64,PHNjcmlwdD4=')).status).toBe(400);
    // The route caps at 512 KiB; the JSON parser may refuse the body first (413).
    expect([400, 413]).toContain((await upload(`data:image/png;base64,${'A'.repeat(512 * 1024)}`)).status);
    expect(query).not.toHaveBeenCalled();

    expect((await upload(valid)).status).toBe(200);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('UPDATE users SET avatar'), [valid, 'user-1']);
  });
});
