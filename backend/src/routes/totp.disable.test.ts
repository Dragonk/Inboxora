import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import { listeningPort } from '../test/net.js';

vi.mock('../services/db.js', () => ({ query: vi.fn() }));
vi.mock('../middleware/auth.js', () => ({
  // Stand-in for requireAuth: the real gate is covered in middleware/auth.test.ts.
  // The test user comes from a header so one app instance can act as several users.
  requireAuth: (
    req: { headers: Record<string, string | string[] | undefined>; session?: { userId?: string } },
    _res: unknown,
    next: () => void,
  ) => {
    const header = req.headers['x-test-user'];
    req.session = { userId: typeof header === 'string' ? header : 'user-1' };
    next();
  },
}));
vi.mock('../services/encryption.js', () => ({ encrypt: (value: unknown) => value }));

import bcrypt from 'bcryptjs';
import express from 'express';
import totpRouter from './totp.js';
import { query as __mock_query } from '../services/db.js';

const query = vi.mocked(__mock_query);

let server: Server;
let base = '';

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/totp', totpRouter);
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()); });
  base = `http://127.0.0.1:${listeningPort(server)}`;
});

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
});

beforeEach(() => {
  query.mockReset().mockResolvedValue({ rows: [] });
});

function disable(userId: string, body: Record<string, unknown>) {
  return fetch(`${base}/api/totp/disable`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-user': userId },
    body: JSON.stringify(body),
  });
}

const updateTotpIsDisallowed = () =>
  expect(query).not.toHaveBeenCalledWith(expect.stringContaining('UPDATE users SET totp_secret'), expect.anything());

describe('POST /api/totp/disable', () => {
  it('requires the account password before touching the database', async () => {
    const response = await disable('user-1', {});

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Password required' });
    expect(query).not.toHaveBeenCalled();
  });

  it('refuses a session whose user no longer exists', async () => {
    query.mockResolvedValueOnce({ rows: [] });

    const response = await disable('user-missing', { password: 'anything' });

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'User not found' });
    expect(query).toHaveBeenCalledTimes(1);
    updateTotpIsDisallowed();
  });

  it('refuses SSO-only accounts and leaves 2FA enabled', async () => {
    query.mockResolvedValueOnce({ rows: [{ password_hash: null }] });

    const response = await disable('user-sso', { password: 'anything' });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'Your account uses SSO login and has no password. Contact an administrator to disable 2FA.',
    });
    expect(query).toHaveBeenCalledTimes(1);
    updateTotpIsDisallowed();
  });

  it('rejects a wrong password without clearing the TOTP secret', async () => {
    query.mockResolvedValueOnce({ rows: [{ password_hash: bcrypt.hashSync('right-password', 4) }] });

    const response = await disable('user-wrong-password', { password: 'wrong-password' });

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Incorrect password' });
    expect(query).toHaveBeenCalledTimes(1);
    updateTotpIsDisallowed();
  });

  it('clears the secret and the enabled flag for the session user on a valid password', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ password_hash: bcrypt.hashSync('right-password', 4) }] })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 });

    const response = await disable('user-success', { password: 'right-password' });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(query).toHaveBeenLastCalledWith(
      'UPDATE users SET totp_secret = NULL, totp_enabled = false WHERE id = $1',
      ['user-success'],
    );
  });

  it('throttles a user after five attempts and does not touch the database again', async () => {
    query.mockResolvedValue({ rows: [{ password_hash: bcrypt.hashSync('right-password', 4) }] });

    for (let attempt = 0; attempt < 5; attempt++) {
      expect((await disable('user-rate-limited', { password: 'wrong-password' })).status).toBe(401);
    }
    query.mockClear();

    const limited = await disable('user-rate-limited', { password: 'wrong-password' });

    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toMatch(/^\d+$/);
    expect(await limited.json()).toEqual({ error: 'Too many attempts. Try again later.' });
    expect(query).not.toHaveBeenCalled();
  });

  it('keeps the throttle scoped to the user it belongs to', async () => {
    query.mockResolvedValue({ rows: [{ password_hash: bcrypt.hashSync('right-password', 4) }] });

    for (let attempt = 0; attempt < 5; attempt++) {
      await disable('user-throttled', { password: 'wrong-password' });
    }

    const otherUser = await disable('user-not-throttled', { password: 'wrong-password' });

    expect(otherUser.status).toBe(401);
    expect(await otherUser.json()).toEqual({ error: 'Incorrect password' });
  });
});
