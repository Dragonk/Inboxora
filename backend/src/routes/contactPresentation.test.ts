import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import { listeningPort } from '../test/net.js';
import { mockSession } from '../test/http.js';

const mocks = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('../services/db.js', () => ({ query: mocks.query }));

import contactPresentationRoutes from './contactPresentation.js';

const USER = 'user-1';
const BOOK_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BOOK_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const AUTH_SQL = 'SELECT id FROM users WHERE id = $1';
const READ_PREFS_SQL = "SELECT preferences->'contactsPresentation' AS presentation FROM users WHERE id = $1";
const OWNED_BOOKS_SQL = 'SELECT id FROM address_books WHERE user_id = $1';

function isAuth(sql: string): boolean {
  return sql === AUTH_SQL;
}

describe('/api/contacts/presentation routes', () => {
  let server: Server;
  let base = '';
  const state: { presentation: Record<string, unknown> | null; books: string[] } = {
    presentation: null,
    books: [BOOK_A],
  };

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const userId = req.header('x-test-session');
      req.session = mockSession({ ...(userId ? { userId } : {}), destroy: vi.fn() });
      next();
    });
    app.use('/api/contacts/presentation', contactPresentationRoutes);
    server = await new Promise<Server>(resolve => {
      const candidate = app.listen(0, '127.0.0.1', () => resolve(candidate));
    });
    base = `http://127.0.0.1:${listeningPort(server)}/api/contacts/presentation`;
  });

  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  beforeEach(() => {
    state.presentation = null;
    state.books = [BOOK_A];
    mocks.query.mockReset();
    mocks.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (isAuth(sql)) return { rows: [{ id: USER }] };
      if (sql === READ_PREFS_SQL) {
        expect(params).toEqual([USER]);
        return { rows: [{ presentation: state.presentation }] };
      }
      if (sql === OWNED_BOOKS_SQL) {
        expect(params).toEqual([USER]);
        return { rows: state.books.map(id => ({ id })) };
      }
      if (sql.includes('AND id = ANY($2::uuid[])')) {
        const ids = (params?.[1] ?? []) as string[];
        return { rows: ids.filter(id => state.books.includes(id)).map(id => ({ id })) };
      }
      if (sql.includes('UPDATE users SET preferences = jsonb_set')) {
        const patch = JSON.parse(String(params?.[1])) as Record<string, unknown>;
        state.presentation = { ...(state.presentation ?? {}), ...patch };
        return { rows: [] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });
  });

  function authed(path = '', init: RequestInit = {}): Promise<Response> {
    const headers = { 'x-test-session': USER, ...(init.headers as Record<string, string> | undefined) };
    return fetch(`${base}${path}`, { ...init, headers });
  }

  function patch(body?: unknown): Promise<Response> {
    if (body === undefined) return authed('', { method: 'PATCH' });
    return authed('', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  }

  describe('GET', () => {
    it('returns legacy defaults when nothing is stored', async () => {
      const response = await authed();

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ selectedIds: null, collapsedSourceIds: [] });
    });

    it("keeps only owned book ids and sanitizes stored presentation keys", async () => {
      state.presentation = {
        selectedIds: [BOOK_A, BOOK_B, BOOK_A, 42],
        collapsedSourceIds: ['source:x', 7, 'a'.repeat(257), 'ok'],
      };

      const response = await authed();

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        selectedIds: [BOOK_A],
        collapsedSourceIds: ['source:x', 'ok'],
      });
    });

    it('treats malformed stored values as unset', async () => {
      state.presentation = { selectedIds: 'all', collapsedSourceIds: { a: 1 } };

      const response = await authed();

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ selectedIds: null, collapsedSourceIds: [] });
    });

    it('maps a read failure to a domain error', async () => {
      mocks.query.mockImplementation(async (sql: string) => {
        if (isAuth(sql)) return { rows: [{ id: USER }] };
        throw new Error('db down');
      });

      const response = await authed();

      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        code: 'PRESENTATION_READ_FAILED',
        error: 'Could not read contact presentation',
      });
    });

    it('requires authentication', async () => {
      const response = await fetch(base);

      expect(response.status).toBe(401);
      expect(mocks.query).not.toHaveBeenCalled();
    });
  });

  describe('PATCH validation', () => {
    it('rejects an empty request body', async () => {
      const response = await patch();

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ code: 'INVALID_PRESENTATION', error: 'Invalid presentation fields' });
    });

    it('rejects an array body', async () => {
      const response = await patch([]);

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ code: 'INVALID_PRESENTATION', error: 'Invalid presentation' });
    });

    it.each([
      ['an empty object', {}],
      ['an unknown field', { selectedIds: null, theme: 'dark' }],
    ])('rejects %s', async (_label, body) => {
      const response = await patch(body);

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ code: 'INVALID_PRESENTATION', error: 'Invalid presentation fields' });
    });

    it.each([
      ['a string', 'all'],
      ['a non-string member', [BOOK_A, 42]],
      ['a malformed id', ['not-a-book-id']],
      ['more than 500 ids', Array.from({ length: 501 }, (_, index) => `${index.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`)],
    ])('rejects selectedIds with %s', async (_label, selectedIds) => {
      const response = await patch({ selectedIds });

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ code: 'INVALID_BOOK_FILTER', error: 'Invalid book selection' });
    });

    it.each([
      ['a string', 'source'],
      ['a non-string member', ['source', 1]],
      ['a key with invalid characters', ['bad key']],
      ['an overlong key', ['a'.repeat(257)]],
      ['more than 500 keys', Array.from({ length: 501 }, (_, index) => `source:${index}`)],
    ])('rejects collapsedSourceIds with %s', async (_label, collapsedSourceIds) => {
      const response = await patch({ collapsedSourceIds });

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ code: 'INVALID_PRESENTATION', error: 'Invalid source preference' });
    });
  });

  describe('PATCH persistence', () => {
    it("refuses to select a book that belongs to another user", async () => {
      const response = await patch({ selectedIds: [BOOK_B] });

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ code: 'BOOK_NOT_AVAILABLE', error: 'A selected book is not available' });
      expect(mocks.query.mock.calls.some(([sql]) => String(sql).includes('UPDATE users'))).toBe(false);
    });

    it('normalizes the selection, merges it atomically and returns the refreshed snapshot', async () => {
      state.presentation = { collapsedSourceIds: ['source:kept'] };

      const response = await patch({ selectedIds: [BOOK_A.toUpperCase(), BOOK_A] });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ selectedIds: [BOOK_A], collapsedSourceIds: ['source:kept'] });
      const update = mocks.query.mock.calls.find(([sql]) => String(sql).includes('UPDATE users SET preferences = jsonb_set'));
      expect(update).toBeDefined();
      const [sql, params] = update as [string, unknown[]];
      // The merge must touch only contactsPresentation and keep the rest of the row.
      expect(sql).toContain('COALESCE(preferences');
      expect(sql).toContain("preferences->'contactsPresentation'");
      expect(sql).toContain('|| $2::jsonb');
      expect(params).toEqual([USER, JSON.stringify({ selectedIds: [BOOK_A] })]);
    });

    it('stores collapsed keys without an ownership lookup and deduplicates them', async () => {
      const response = await patch({ collapsedSourceIds: ['google:account', 'google:account'] });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ selectedIds: null, collapsedSourceIds: ['google:account'] });
      expect(mocks.query.mock.calls.some(([sql]) => String(sql).includes('ANY($2::uuid[])'))).toBe(false);
      const update = mocks.query.mock.calls.find(([sql]) => String(sql).includes('UPDATE users SET preferences = jsonb_set'));
      expect((update as [string, unknown[]])[1]).toEqual([USER, JSON.stringify({ collapsedSourceIds: ['google:account'] })]);
    });

    it('clears the book filter when selectedIds is null', async () => {
      state.presentation = { selectedIds: [BOOK_A] };

      const response = await patch({ selectedIds: null });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ selectedIds: null, collapsedSourceIds: [] });
      expect(mocks.query.mock.calls.some(([sql]) => String(sql).includes('ANY($2::uuid[])'))).toBe(false);
    });

    it('maps a write failure to a domain error', async () => {
      mocks.query.mockImplementation(async (sql: string) => {
        if (isAuth(sql)) return { rows: [{ id: USER }] };
        if (sql.includes('UPDATE users SET preferences = jsonb_set')) throw new Error('write failed');
        return { rows: [] };
      });

      const response = await patch({ collapsedSourceIds: ['source:x'] });

      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        code: 'PRESENTATION_WRITE_FAILED',
        error: 'Could not save contact presentation',
      });
    });
  });
});
