import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import { listeningPort } from '../test/net.js';
import { mockSession } from '../test/http.js';

const mocks = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('../services/db.js', () => ({ query: mocks.query }));

import blockListRoutes from './blockList.js';

const USER = 'user-1';
const AUTH_SQL = 'SELECT id FROM users WHERE id = $1';

function isAuth(sql: string): boolean {
  return sql === AUTH_SQL;
}

describe('/api/block-list routes', () => {
  let server: Server;
  let base = '';

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const userId = req.header('x-test-session');
      req.session = mockSession({ ...(userId ? { userId } : {}), destroy: vi.fn() });
      next();
    });
    app.use('/api/block-list', blockListRoutes);
    server = await new Promise<Server>(resolve => {
      const candidate = app.listen(0, '127.0.0.1', () => resolve(candidate));
    });
    base = `http://127.0.0.1:${listeningPort(server)}/api/block-list`;
  });

  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  beforeEach(() => {
    mocks.query.mockReset();
    mocks.query.mockImplementation(async (sql: string) => {
      if (isAuth(sql)) return { rows: [{ id: USER }] };
      throw new Error(`Unexpected SQL: ${sql}`);
    });
  });

  function authed(path = '', init: RequestInit = {}): Promise<Response> {
    const headers = { 'x-test-session': USER, ...(init.headers as Record<string, string> | undefined) };
    return fetch(`${base}${path}`, { ...init, headers });
  }

  function jsonRequest(method: string, body: unknown): RequestInit {
    return { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
  }

  it('rejects an unauthenticated request before touching the database', async () => {
    const response = await fetch(base);

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Not authenticated' });
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it('rejects a revoked session at the real authentication middleware', async () => {
    mocks.query.mockResolvedValue({ rows: [] });

    const response = await fetch(base, { headers: { 'x-test-session': 'revoked-user' } });

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Not authenticated' });
  });

  it('lists only the session owner entries', async () => {
    const rows = [
      { id: 'entry-1', email_address: 'spam@example.com', created_at: '2026-12-01T00:00:00.000Z' },
      { id: 'entry-2', email_address: 'phishing@example.net', created_at: '2026-12-02T00:00:00.000Z' },
    ];
    mocks.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (isAuth(sql)) return { rows: [{ id: USER }] };
      if (sql.includes('FROM block_list WHERE user_id = $1')) {
        expect(params).toEqual([USER]);
        return { rows };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    const response = await authed();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(rows);
  });

  it.each([
    ['missing', {}],
    ['empty', { emailAddress: '' }],
    ['blank', { emailAddress: '   ' }],
    ['not a string', { emailAddress: 42 }],
  ])('rejects a %s email address without inserting', async (_label, body) => {
    const response = await authed('', jsonRequest('POST', body));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'emailAddress is required' });
    expect(mocks.query.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO block_list'))).toBe(false);
  });

  it('trims and lowercases the address before inserting it for the session owner', async () => {
    const created = { id: 'entry-3', email_address: 'bad@example.com' };
    mocks.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (isAuth(sql)) return { rows: [{ id: USER }] };
      if (sql.includes('INSERT INTO block_list')) {
        expect(params).toEqual([USER, 'bad@example.com']);
        return { rows: [created] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    const response = await authed('', jsonRequest('POST', { emailAddress: '  Bad@Example.COM ' }));

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual(created);
  });

  it('returns the existing entry when the address is already blocked', async () => {
    const existing = { id: 'entry-4', email_address: 'dup@example.com' };
    mocks.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (isAuth(sql)) return { rows: [{ id: USER }] };
      if (sql.includes('INSERT INTO block_list')) {
        expect(params).toEqual([USER, 'dup@example.com']);
        return { rows: [] };
      }
      if (sql.includes('SELECT * FROM block_list WHERE user_id = $1 AND email_address = $2')) {
        expect(params).toEqual([USER, 'dup@example.com']);
        return { rows: [existing] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    const response = await authed('', jsonRequest('POST', { emailAddress: 'Dup@Example.com' }));

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual(existing);
  });

  it("reports another user's entry as not found instead of deleting it", async () => {
    mocks.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (isAuth(sql)) return { rows: [{ id: USER }] };
      if (sql.includes('DELETE FROM block_list WHERE id = $1 AND user_id = $2')) {
        expect(params).toEqual(['foreign-entry', USER]);
        return { rows: [] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    const response = await authed('/foreign-entry', { method: 'DELETE' });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Entry not found' });
  });

  it('deletes an owned entry and confirms it', async () => {
    mocks.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (isAuth(sql)) return { rows: [{ id: USER }] };
      if (sql.includes('DELETE FROM block_list WHERE id = $1 AND user_id = $2')) {
        expect(params).toEqual(['entry-5', USER]);
        return { rows: [{ id: 'entry-5' }] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    const response = await authed('/entry-5', { method: 'DELETE' });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it('maps a database failure to a generic 500 without leaking the driver message', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.query.mockImplementation(async (sql: string) => {
      if (isAuth(sql)) return { rows: [{ id: USER }] };
      throw new Error('connection refused');
    });

    const response = await authed();

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Failed to load block list' });
    expect(errorSpy).toHaveBeenCalledWith('GET /block-list error:', 'connection refused');
    errorSpy.mockRestore();
  });
});
