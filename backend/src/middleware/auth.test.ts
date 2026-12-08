import { beforeEach, describe, expect, it, vi } from 'vitest';

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('../services/db.js', () => ({ query }));

import { requireAdmin, requireAuth } from './auth.js';
import { setTrustedRequestUser } from '../services/trustedRequestUser.js';

function response() {
  const res = {
    statusCode: 0,
    body: undefined as unknown,
    status(code: number) { this.statusCode = code; return this; },
    json(body: unknown) { this.body = body; return this; },
  };
  return res;
}

const request = (session?: Record<string, unknown>) => ({ session, headers: {} }) as never;

beforeEach(() => query.mockReset());

describe('requireAuth', () => {
  it('refuses without a session user or a server-owned identity, before any query', async () => {
    const res = response();
    const next = vi.fn();
    await requireAuth(request(), res as never, next);
    expect(res.statusCode).toBe(401);
    expect(query).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it('accepts a session user that still exists', async () => {
    query.mockResolvedValue({ rows: [{ id: 'user-1' }] });
    const next = vi.fn();
    await requireAuth(request({ userId: 'user-1' }), response() as never, next);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('FROM users WHERE id = $1'), ['user-1']);
    expect(next).toHaveBeenCalled();
  });

  it('accepts the server-owned request identity without a session', async () => {
    query.mockResolvedValue({ rows: [{ id: 'user-1' }] });
    const req = request();
    setTrustedRequestUser(req as object, 'user-1');
    const next = vi.fn();
    await requireAuth(req, response() as never, next);
    expect(query).toHaveBeenCalledWith(expect.any(String), ['user-1']);
    expect(next).toHaveBeenCalled();
  });

  it('destroys the session of a user that no longer exists', async () => {
    query.mockResolvedValue({ rows: [] });
    const destroy = vi.fn((callback: () => void) => callback());
    const res = response();
    await requireAuth(request({ userId: 'gone', destroy }), res as never, vi.fn());
    expect(destroy).toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
  });

});

describe('requireAdmin', () => {
  it('accepts a current admin', async () => {
    query.mockResolvedValue({ rows: [{ is_admin: true }] });
    const next = vi.fn();
    await requireAdmin(request({ userId: 'user-1' }), response() as never, next);
    expect(next).toHaveBeenCalled();
  });

  it('refuses without a session', async () => {
    const res = response();
    await requireAdmin(request(), res as never, vi.fn());
    expect(res.statusCode).toBe(401);
    expect(query).not.toHaveBeenCalled();
  });

  it('checks the flag in the database rather than trusting the session', async () => {
    query.mockResolvedValue({ rows: [{ is_admin: false }] });
    const res = response();
    await requireAdmin(request({ userId: 'user-1', isAdmin: true }), res as never, vi.fn());
    expect(query).toHaveBeenCalledWith(expect.stringContaining('is_admin'), ['user-1']);
    expect(res.statusCode).toBe(403);
  });

});
