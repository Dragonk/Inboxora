import { beforeEach, describe, expect, it, vi } from 'vitest';
import { authenticator } from 'otplib';

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  encrypt: vi.fn((value: string) => `enc:${value}`),
  consume: vi.fn(),
  // One session shared by every request, as a real cookie session would be.
  session: {} as Record<string, unknown>,
}));
vi.mock('../services/db.js', () => ({ query: mocks.query }));
vi.mock('../services/encryption.js', () => ({ encrypt: mocks.encrypt }));
vi.mock('../services/rateLimiter.js', () => ({ consume: mocks.consume }));
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (req: { session?: Record<string, unknown> }, _res: unknown, next: () => void) => {
    mocks.session.userId = 'user-1';
    req.session = mocks.session;
    next();
  },
}));

import express from 'express';
import type { Server } from 'node:http';
import { listeningPort } from '../test/net.js';
import totpRoutes from './totp.js';

let server: Server;
let base = '';

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.query.mockResolvedValue({ rows: [{ id: 'user-1' }] });
  mocks.consume.mockResolvedValue({ limited: false, resetMs: 0 });
  for (const key of Object.keys(mocks.session)) delete mocks.session[key];
  if (!server) {
    const app = express();
    app.use(express.json());
    app.set('trust proxy', true);
    app.use('/api/totp', totpRoutes);
    await new Promise<void>(resolve => { server = app.listen(0, () => resolve()); });
    base = `http://127.0.0.1:${listeningPort(server)}`;
  }
});

const post = (path: string, body: unknown = {}) => fetch(`${base}/api/totp${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

describe('TOTP enrollment', () => {
  it('requires a code', async () => {
    const response = await post('/enable', {});
    expect(response.status).toBe(400);
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it('enables TOTP only for a valid code against the pending secret', async () => {
    const setup = await fetch(`${base}/api/totp/setup`, { method: 'POST' });
    expect(setup.status).toBe(200);
    // The setup generated its own secret; take it from the response and verify with it.
    const generated = (await setup.json()) as { secret: string };
    expect(generated.secret).toBeTruthy();

    const wrong = await post('/enable', { code: '000000' });
    expect(wrong.status).toBe(400);
    expect(mocks.query).not.toHaveBeenCalledWith(expect.stringContaining('UPDATE users SET totp_secret'), expect.anything());

    mocks.query.mockResolvedValueOnce({ rows: [{ id: 'user-1' }] });
    const code = authenticator.generate(generated.secret);
    const response = await post('/enable', { code });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(mocks.encrypt).toHaveBeenCalledWith(generated.secret);
    expect(mocks.query).toHaveBeenCalledWith(expect.stringContaining('UPDATE users SET totp_secret'), [`enc:${generated.secret}`, 'user-1']);
  });

  it('conflicts when another session enabled it first', async () => {
    await fetch(`${base}/api/totp/setup`, { method: 'POST' });
    const { secret } = await (await fetch(`${base}/api/totp/setup`, { method: 'POST' })).json() as { secret: string };
    mocks.query.mockResolvedValueOnce({ rows: [] });
    const response = await post('/enable', { code: authenticator.generate(secret) });
    expect(response.status).toBe(409);
  });

  it('discards a pending setup on cancel', async () => {
    await fetch(`${base}/api/totp/setup`, { method: 'POST' });
    const response = await post('/cancel');
    expect(await response.json()).toEqual({ ok: true });
    // The pending secret is gone, so enabling now refuses.
    expect((await post('/enable', { code: '123456' })).status).toBe(400);
  });
});
