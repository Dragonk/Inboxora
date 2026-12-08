import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import { listeningPort } from '../test/net.js';
import { mockSession } from '../test/http.js';

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  invalidate: vi.fn(),
  backfill: vi.fn(),
  aiClassify: vi.fn(),
  validateHost: vi.fn(),
  safeFetch: vi.fn(),
}));

vi.mock('../services/db.js', () => ({ query: mocks.query }));
vi.mock('../services/categorizer.js', () => ({
  invalidateSocialDomainCache: mocks.invalidate,
  backfillCategories: mocks.backfill,
  aiClassifyMessage: mocks.aiClassify,
  BUILTIN_SETS: { social: ['facebook.com', 'instagram.com'], disposable: ['mailinator.com'] },
}));
vi.mock('../services/hostValidation.js', () => ({ validateHost: mocks.validateHost }));
vi.mock('../services/safeFetch.js', () => ({ safeFetch: mocks.safeFetch }));

import categoriesRoutes from './categories.js';

const USER = 'user-1';
const AUTH_SQL = 'SELECT id FROM users WHERE id = $1';
const MESSAGE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ACCOUNT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function isAuth(sql: string): boolean {
  return sql === AUTH_SQL;
}

type RouteHandler = (params: unknown[]) => { rows: unknown[] };

describe('categories routes', () => {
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
    app.use('/api', categoriesRoutes);
    server = await new Promise<Server>(resolve => {
      const candidate = app.listen(0, '127.0.0.1', () => resolve(candidate));
    });
    base = `http://127.0.0.1:${listeningPort(server)}/api`;
  });

  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  beforeEach(() => {
    mocks.query.mockReset();
    mocks.invalidate.mockReset();
    mocks.backfill.mockReset();
    mocks.aiClassify.mockReset();
    mocks.validateHost.mockReset().mockResolvedValue(null);
    mocks.safeFetch.mockReset().mockRejectedValue(new Error('unexpected outbound fetch'));
    mocks.query.mockImplementation(async (sql: string) => {
      if (isAuth(sql)) return { rows: [{ id: USER }] };
      throw new Error(`Unexpected SQL: ${sql}`);
    });
  });

  function withRoutes(routes: Array<[needle: string, handler: RouteHandler]>): void {
    mocks.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (isAuth(sql)) return { rows: [{ id: USER }] };
      for (const [needle, handler] of routes) {
        if (sql.includes(needle)) return handler(params);
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });
  }

  function authed(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = { 'x-test-session': USER, ...(init.headers as Record<string, string> | undefined) };
    return fetch(`${base}${path}`, { ...init, headers });
  }

  function jsonRequest(method: string, body: unknown): RequestInit {
    return { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
  }

  function calledWith(sqlFragment: string): boolean {
    return mocks.query.mock.calls.some(([sql]) => String(sql).includes(sqlFragment));
  }

  it('rejects an unauthenticated sources request before querying', async () => {
    const response = await fetch(`${base}/categories/sources`);

    expect(response.status).toBe(401);
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it('lists the owner sources together with the available built-in sets', async () => {
    const rows = [{ id: 'source-1', source_type: 'manual', value: 'example.com', enabled: true }];
    withRoutes([['FROM category_list_sources', params => {
      expect(params).toEqual([USER]);
      return { rows };
    }]]);

    const response = await authed('/categories/sources');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ sources: rows, builtinSets: ['social', 'disposable'] });
  });

  it.each([
    ['an unknown source type', { sourceType: 'rss', value: 'example.com' }, 'Invalid sourceType'],
    ['a missing value', { sourceType: 'manual' }, 'value is required'],
    ['a blank value', { sourceType: 'manual', value: '   ' }, 'value is required'],
    ['an invalid manual entry', { sourceType: 'manual', value: 'not a domain' }, 'Invalid domain or email address'],
    ['an unknown built-in set', { sourceType: 'builtin', value: 'nope' }, 'Unknown built-in set: nope'],
  ])('rejects %s without inserting', async (_label, body, error) => {
    const response = await authed('/categories/sources', jsonRequest('POST', body));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error });
    expect(calledWith('INSERT INTO category_list_sources')).toBe(false);
  });

  it('rejects a plain-HTTP subscription URL before resolving its host', async () => {
    const response = await authed('/categories/sources', jsonRequest('POST', { sourceType: 'url', value: 'http://lists.example/domains.txt' }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'URL must use HTTPS' });
    expect(mocks.validateHost).not.toHaveBeenCalled();
  });

  it('rejects a subscription URL whose host is not allowed', async () => {
    mocks.validateHost.mockResolvedValue('private address');

    const response = await authed('/categories/sources', jsonRequest('POST', { sourceType: 'url', value: 'https://internal.example/domains.txt' }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'URL host not allowed' });
    expect(mocks.validateHost).toHaveBeenCalledWith('internal.example');
  });

  it('stores a manual source normalized for the session owner', async () => {
    const source = { id: 'source-1', source_type: 'manual', value: 'example.com', label: 'Junk', enabled: true };
    withRoutes([['INSERT INTO category_list_sources', params => {
      expect(params).toEqual([USER, 'manual', 'example.com', 'Junk']);
      return { rows: [source] };
    }]]);

    const response = await authed('/categories/sources', jsonRequest('POST', { sourceType: 'manual', value: ' Example.COM ', label: ' Junk ' }));

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ source });
    expect(mocks.invalidate).toHaveBeenCalledWith(USER);
  });

  it('accepts a full e-mail address as a manual source', async () => {
    const source = { id: 'source-2', source_type: 'manual', value: 'noreply@example.com', label: null, enabled: true };
    withRoutes([['INSERT INTO category_list_sources', params => {
      expect(params).toEqual([USER, 'manual', 'noreply@example.com', null]);
      return { rows: [source] };
    }]]);

    const response = await authed('/categories/sources', jsonRequest('POST', { sourceType: 'manual', value: 'NoReply@Example.com' }));

    expect(response.status).toBe(201);
  });

  it('maps a unique violation to 409', async () => {
    withRoutes([['INSERT INTO category_list_sources', () => {
      throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
    }]]);

    const response = await authed('/categories/sources', jsonRequest('POST', { sourceType: 'manual', value: 'example.com' }));

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'This entry already exists' });
  });

  it('fetches a new URL subscription in the background and stores the parsed domains', async () => {
    const source = { id: 'source-url', source_type: 'url', value: 'https://lists.example/domains.txt', enabled: true };
    let update: unknown[] | null = null;
    withRoutes([
      ['INSERT INTO category_list_sources', () => ({ rows: [source] })],
      ['SET resolved_domains', params => {
        update = params;
        return { rows: [] };
      }],
    ]);
    mocks.safeFetch.mockResolvedValue(new Response('example.com\n# comment\nnot a domain\nSub.Example.COM\n', { status: 200 }));

    const response = await authed('/categories/sources', jsonRequest('POST', { sourceType: 'url', value: 'https://lists.example/domains.txt' }));

    expect(response.status).toBe(201);
    await vi.waitFor(() => expect(update).not.toBeNull());
    expect(update).toEqual([['example.com', 'sub.example.com'], true, null, 'source-url']);
  });

  it.each([
    ['a non-boolean value', { enabled: 'yes' }],
    ['a missing value', {}],
  ])('rejects enabling with %s', async (_label, body) => {
    const response = await authed('/categories/sources/source-1', jsonRequest('PATCH', body));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'enabled must be boolean' });
    expect(calledWith('SET enabled')).toBe(false);
  });

  it("reports another user's source as not found when toggling", async () => {
    withRoutes([['UPDATE category_list_sources SET enabled', params => {
      expect(params).toEqual([false, 'foreign-source', USER]);
      return { rows: [] };
    }]]);

    const response = await authed('/categories/sources/foreign-source', jsonRequest('PATCH', { enabled: false }));

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Source not found' });
  });

  it('toggles an owned source and invalidates the cache', async () => {
    const source = { id: 'source-1', enabled: false };
    withRoutes([['UPDATE category_list_sources SET enabled', params => {
      expect(params).toEqual([false, 'source-1', USER]);
      return { rows: [source] };
    }]]);

    const response = await authed('/categories/sources/source-1', jsonRequest('PATCH', { enabled: false }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ source });
    expect(mocks.invalidate).toHaveBeenCalledWith(USER);
  });

  it("reports another user's source as not found when deleting", async () => {
    withRoutes([['DELETE FROM category_list_sources', params => {
      expect(params).toEqual(['foreign-source', USER]);
      return { rows: [] };
    }]]);

    const response = await authed('/categories/sources/foreign-source', { method: 'DELETE' });

    expect(response.status).toBe(404);
  });

  it('deletes an owned source', async () => {
    withRoutes([['DELETE FROM category_list_sources', () => ({ rows: [{ id: 'source-1' }] })]]);

    const response = await authed('/categories/sources/source-1', { method: 'DELETE' });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(mocks.invalidate).toHaveBeenCalledWith(USER);
  });

  it('refreshes only an owned URL source', async () => {
    withRoutes([['SELECT id, source_type, value FROM category_list_sources', () => ({ rows: [] })]]);

    const missing = await authed('/categories/sources/source-1/refresh', { method: 'POST' });
    expect(missing.status).toBe(404);

    withRoutes([['SELECT id, source_type, value FROM category_list_sources', () => ({ rows: [{ id: 'source-1', source_type: 'manual', value: 'example.com' }] })]]);
    const manual = await authed('/categories/sources/source-1/refresh', { method: 'POST' });
    expect(manual.status).toBe(400);
    expect(await manual.json()).toEqual({ error: 'Only URL sources can be refreshed' });
  });

  it('refreshes a URL source and reports the parsed domain count', async () => {
    let update: unknown[] | null = null;
    withRoutes([
      ['SELECT id, source_type, value FROM category_list_sources', () => ({ rows: [{ id: 'source-url', source_type: 'url', value: 'https://lists.example/domains.txt' }] })],
      ['SET resolved_domains', params => {
        update = params;
        return { rows: [] };
      }],
    ]);
    mocks.safeFetch.mockResolvedValue(new Response('example.com\n# comment\nbad line\nsub.example.com\n', { status: 200 }));

    const response = await authed('/categories/sources/source-url/refresh', { method: 'POST' });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, domainCount: 2, error: null });
    expect(update).toEqual([['example.com', 'sub.example.com'], true, null, 'source-url']);
  });

  it('records a failed refresh without dropping the source', async () => {
    let update: unknown[] | null = null;
    withRoutes([
      ['SELECT id, source_type, value FROM category_list_sources', () => ({ rows: [{ id: 'source-url', source_type: 'url', value: 'https://lists.example/domains.txt' }] })],
      ['SET resolved_domains', params => {
        update = params;
        return { rows: [] };
      }],
    ]);
    mocks.safeFetch.mockResolvedValue(new Response('unavailable', { status: 503 }));

    const response = await authed('/categories/sources/source-url/refresh', { method: 'POST' });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, domainCount: 0, error: 'HTTP 503' });
    expect(update).toEqual([[], false, 'HTTP 503', 'source-url']);
  });

  it('rejects a malformed message id before querying', async () => {
    const response = await authed('/categories/ai-classify/not-a-uuid', { method: 'POST' });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid message id' });
    expect(calledWith('FROM messages m')).toBe(false);
  });

  it("does not classify another user's message", async () => {
    withRoutes([['FROM messages m', () => ({ rows: [] })]]);

    const response = await authed(`/categories/ai-classify/${MESSAGE_ID}`, { method: 'POST' });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Message not found' });
    expect(mocks.aiClassify).not.toHaveBeenCalled();
  });

  it('reports AI classification as unavailable instead of writing a guess', async () => {
    withRoutes([['FROM messages m', () => ({ rows: [{ subject: 'Hi', from_email: 'a@example.com', snippet: 'hello' }] })]]);
    mocks.aiClassify.mockResolvedValue(null);

    const response = await authed(`/categories/ai-classify/${MESSAGE_ID}`, { method: 'POST' });

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'AI classification unavailable or failed' });
    expect(calledWith('UPDATE messages SET category')).toBe(false);
  });

  it.each([
    ['primary', null],
    ['social', 'social'],
  ])('persists the AI category %s as %s', async (category, stored) => {
    withRoutes([
      ['FROM messages m', () => ({ rows: [{ subject: 'Hi', from_email: 'a@example.com', snippet: 'hello' }] })],
      ['UPDATE messages SET category', params => {
        expect(params).toEqual([stored, MESSAGE_ID, USER]);
        return { rows: [] };
      }],
    ]);
    mocks.aiClassify.mockResolvedValue(category);

    const response = await authed(`/categories/ai-classify/${MESSAGE_ID}`, { method: 'POST' });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, category });
  });

  it('starts a re-categorization only for an owned account with the feature enabled', async () => {
    withRoutes([['FROM email_accounts ea', () => ({ rows: [] })]]);

    const missing = await authed(`/categories/recategorize/${ACCOUNT_ID}`, { method: 'POST' });
    expect(missing.status).toBe(404);
    expect(mocks.backfill).not.toHaveBeenCalled();

    withRoutes([['FROM email_accounts ea', () => ({ rows: [{ id: ACCOUNT_ID }] })]]);
    mocks.backfill.mockResolvedValue(5);

    const accepted = await authed(`/categories/recategorize/${ACCOUNT_ID}`, { method: 'POST' });
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toEqual({ ok: true });
    await vi.waitFor(() => expect(mocks.backfill).toHaveBeenCalledWith(ACCOUNT_ID, USER));
  });
});
