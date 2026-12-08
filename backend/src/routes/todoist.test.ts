import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import { listeningPort } from '../test/net.js';
import { mockSession } from '../test/http.js';

const mocks = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('../services/db.js', () => ({ query: mocks.query }));
vi.mock('../services/encryption.js', () => ({
  encrypt: (value: string) => `encrypted:${value}`,
  decrypt: (value: unknown) => typeof value === 'string' && value !== 'undecryptable'
    ? value.replace(/^encrypted:/, '')
    : null,
}));

import todoistRoutes from './todoist.js';

const USER = 'user-1';
const AUTH_SQL = 'SELECT id FROM users WHERE id = $1';
const TODOIST_ORIGIN = 'https://api.todoist.com/';
const CONNECTED = { config: { token: 'encrypted:todo-token' } };

type RouteHandler = (params: unknown[]) => { rows: unknown[] };
type TodoistCall = { url: string; init?: RequestInit };

function isAuth(sql: string): boolean {
  return sql === AUTH_SQL;
}

describe('/api/todoist routes', () => {
  const realFetch = globalThis.fetch;
  let server: Server;
  let base = '';
  let todoistCalls: TodoistCall[] = [];
  let todoistHandler: (call: TodoistCall) => Promise<Response> = async () => {
    throw new Error('unexpected Todoist call');
  };

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const userId = req.header('x-test-session');
      req.session = mockSession({ ...(userId ? { userId } : {}), destroy: vi.fn() });
      next();
    });
    app.use('/api/todoist', todoistRoutes);
    server = await new Promise<Server>(resolve => {
      const candidate = app.listen(0, '127.0.0.1', () => resolve(candidate));
    });
    base = `http://127.0.0.1:${listeningPort(server)}/api/todoist`;
  });

  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  beforeEach(() => {
    todoistCalls = [];
    todoistHandler = async () => {
      throw new Error('unexpected Todoist call');
    };
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      // Only the provider is faked; the test's own requests still reach the local server.
      if (!url.startsWith(TODOIST_ORIGIN)) return realFetch(input, init);
      const call = { url, init };
      todoistCalls.push(call);
      return todoistHandler(call);
    }));
    mocks.query.mockReset();
    mocks.query.mockImplementation(async (sql: string) => {
      if (isAuth(sql)) return { rows: [{ id: USER }] };
      throw new Error(`Unexpected SQL: ${sql}`);
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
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

  function integrationRoute(row: unknown = CONNECTED): [string, RouteHandler] {
    return ['SELECT config FROM user_integrations', () => ({ rows: row ? [row] : [] })];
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

  function authorizationHeader(call: TodoistCall): string | undefined {
    return (call.init?.headers as Record<string, string> | undefined)?.Authorization;
  }

  it('rejects an unauthenticated status request before querying', async () => {
    const response = await fetch(`${base}/status`);

    expect(response.status).toBe(401);
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it('reports the integration as disconnected for the session owner', async () => {
    withRoutes([['SELECT id FROM user_integrations', params => {
      expect(params).toEqual([USER]);
      return { rows: [] };
    }]]);

    const response = await authed('/status');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ connected: false });
  });

  it('reports the integration as connected', async () => {
    withRoutes([['SELECT id FROM user_integrations', () => ({ rows: [{ id: 'integration-1' }] })]]);

    const response = await authed('/status');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ connected: true });
  });

  it('rejects a missing API token without calling Todoist', async () => {
    const response = await authed('/connect', jsonRequest('POST', {}));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'API token is required' });
    expect(todoistCalls).toHaveLength(0);
  });

  it('rejects a token Todoist refuses and stores nothing', async () => {
    todoistHandler = async () => new Response('{}', { status: 401 });

    const response = await authed('/connect', jsonRequest('POST', { token: 'bad-token' }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid Todoist API token' });
    expect(todoistCalls[0]?.url).toBe(`${TODOIST_ORIGIN}api/v1/projects`);
    expect(authorizationHeader(todoistCalls[0])).toBe('Bearer bad-token');
    expect(calledWith('INSERT INTO user_integrations')).toBe(false);
  });

  it('validates, encrypts and upserts a working token', async () => {
    todoistHandler = async () => new Response('{}', { status: 200 });
    withRoutes([['INSERT INTO user_integrations', params => {
      expect(params).toEqual([USER, { token: 'encrypted:good-token' }]);
      return { rows: [] };
    }]]);

    const response = await authed('/connect', jsonRequest('POST', { token: ' good-token ' }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(authorizationHeader(todoistCalls[0])).toBe('Bearer good-token');
  });

  it('refuses provider calls when Todoist is not connected', async () => {
    withRoutes([integrationRoute(null)]);

    const response = await authed('/projects');

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'Todoist not connected' });
    expect(todoistCalls).toHaveLength(0);
  });

  it('refuses provider calls when the stored credential cannot be decrypted', async () => {
    withRoutes([integrationRoute({ config: { token: 'undecryptable' } })]);

    const response = await authed('/projects');

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'Todoist credential could not be decrypted' });
    expect(todoistCalls).toHaveLength(0);
  });

  it('unwraps the provider results list', async () => {
    withRoutes([integrationRoute()]);
    todoistHandler = async () => new Response(JSON.stringify({ results: [{ id: 'p1', name: 'Inbox' }] }), { status: 200 });

    const response = await authed('/projects');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([{ id: 'p1', name: 'Inbox' }]);
    expect(todoistCalls[0]?.url).toBe(`${TODOIST_ORIGIN}api/v1/projects`);
    expect(authorizationHeader(todoistCalls[0])).toBe('Bearer todo-token');
  });

  it('forwards the provider error status and message', async () => {
    withRoutes([integrationRoute()]);
    todoistHandler = async () => new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });

    const response = await authed('/projects');

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
  });

  it('falls back to a generic provider error when the body is not JSON', async () => {
    withRoutes([integrationRoute()]);
    todoistHandler = async () => new Response('gateway error', { status: 502 });

    const response = await authed('/projects');

    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: 'Todoist API error 502' });
  });

  it('rejects a blank task title without calling Todoist', async () => {
    withRoutes([integrationRoute()]);

    const response = await authed('/tasks', jsonRequest('POST', { content: '   ' }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Task title is required' });
    expect(todoistCalls).toHaveLength(0);
  });

  it('sends only the provided task fields and returns the app URL', async () => {
    withRoutes([integrationRoute()]);
    todoistHandler = async () => new Response(JSON.stringify({ id: 't1', content: 'Buy milk' }), { status: 200 });

    const response = await authed('/tasks', jsonRequest('POST', {
      content: ' Buy milk ',
      description: '2%',
      project_id: 'p1',
      labels: ['shopping'],
      priority: 3,
      due_string: 'tomorrow',
      due_date: '2026-12-09',
    }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: 't1', content: 'Buy milk', url: 'https://app.todoist.com/app/task/t1' });
    const sent = JSON.parse(String(todoistCalls[0]?.init?.body)) as Record<string, unknown>;
    expect(sent).toEqual({
      content: 'Buy milk',
      description: '2%',
      project_id: 'p1',
      labels: ['shopping'],
      priority: 3,
      due_string: 'tomorrow',
      due_date: '2026-12-09',
    });
  });

  it('omits default priority, empty labels and empty optional strings', async () => {
    withRoutes([integrationRoute()]);
    todoistHandler = async () => new Response(JSON.stringify({ id: 't2' }), { status: 200 });

    const response = await authed('/tasks', jsonRequest('POST', {
      content: 'Call back',
      description: '',
      labels: [],
      priority: 1,
      due_string: '',
    }));

    expect(response.status).toBe(200);
    const sent = JSON.parse(String(todoistCalls[0]?.init?.body)) as Record<string, unknown>;
    expect(sent).toEqual({ content: 'Call back' });
  });

  it('maps a rejected task creation to the provider status', async () => {
    withRoutes([integrationRoute()]);
    todoistHandler = async () => new Response(JSON.stringify({ error: 'Bad request' }), { status: 400 });

    const response = await authed('/tasks', jsonRequest('POST', { content: 'x' }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Bad request' });
  });

  it('disconnects only the session owner integration', async () => {
    withRoutes([['DELETE FROM user_integrations', params => {
      expect(params).toEqual([USER]);
      return { rows: [] };
    }]]);

    const response = await authed('/disconnect', { method: 'DELETE' });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });
});
