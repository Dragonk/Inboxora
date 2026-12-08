import express from 'express';
import type { Request } from 'express';
import session from 'express-session';
import inject from 'light-my-request';
import { describe, expect, it, vi } from 'vitest';
import { mockRequest, mockResponse, mockSession } from '../test/http.js';
import {
  createSessionOptions,
  createSessionSecurityMiddleware,
  DEFAULT_SESSION_ABSOLUTE_TIMEOUT_MS,
  DEFAULT_SESSION_IDLE_TIMEOUT_MS,
  SESSION_COOKIE_NAME,
  sessionCookieOptions,
  sessionLifetimeFromEnv,
  type SessionLifetime,
  type SessionSecurityOptions,
} from './sessionSecurity.js';

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = 1_700_000_000_000;

type Session = NonNullable<Request['session']>;

function fakeSession(data: Record<string, unknown> = {}, onDestroy?: () => void) {
  const sess = mockSession({
    cookie: { originalMaxAge: DEFAULT_SESSION_IDLE_TIMEOUT_MS },
    ...data,
  });
  // Methods live on the prototype in express-session; keep this one non-enumerable
  // so it does not look like session data to the middleware.
  Object.defineProperty(sess, 'destroy', {
    configurable: true,
    writable: true,
    value: (callback?: (err?: unknown) => void) => {
      onDestroy?.();
      callback?.(undefined);
      return sess;
    },
  });
  return sess;
}

function runSecurityMiddleware(
  sess: Session | undefined,
  overrides: Partial<SessionSecurityOptions> = {},
  requestParts: Record<string, unknown> = {},
) {
  const clearCookie = vi.fn();
  const next = vi.fn();
  const req = mockRequest({ session: sess, ...requestParts });
  const res = mockResponse({ clearCookie });
  createSessionSecurityMiddleware({
    idleTimeoutMs: 60 * MINUTE_MS,
    absoluteTimeoutMs: 7 * DAY_MS,
    production: false,
    now: () => NOW,
    ...overrides,
  })(req, res, next);
  return { clearCookie, next, req, res };
}

describe('session lifetime configuration', () => {
  it('defaults to a 24 hour idle window inside a 7 day absolute lifetime', () => {
    expect(sessionLifetimeFromEnv({})).toEqual({
      idleTimeoutMs: DEFAULT_SESSION_IDLE_TIMEOUT_MS,
      absoluteTimeoutMs: DEFAULT_SESSION_ABSOLUTE_TIMEOUT_MS,
    });
  });

  it('reads minutes and days from the environment', () => {
    expect(sessionLifetimeFromEnv({ SESSION_IDLE_TIMEOUT_MINUTES: '30', SESSION_ABSOLUTE_TIMEOUT_DAYS: '2' })).toEqual({
      idleTimeoutMs: 30 * MINUTE_MS,
      absoluteTimeoutMs: 2 * DAY_MS,
    });
  });

  it.each(['0', '-5', 'not-a-number', ''])('keeps the defaults for the invalid value %j', value => {
    expect(sessionLifetimeFromEnv({ SESSION_IDLE_TIMEOUT_MINUTES: value, SESSION_ABSOLUTE_TIMEOUT_DAYS: value })).toEqual({
      idleTimeoutMs: DEFAULT_SESSION_IDLE_TIMEOUT_MS,
      absoluteTimeoutMs: DEFAULT_SESSION_ABSOLUTE_TIMEOUT_MS,
    });
  });

  it('never lets the idle window exceed the absolute lifetime', () => {
    expect(sessionLifetimeFromEnv({ SESSION_IDLE_TIMEOUT_MINUTES: '10080', SESSION_ABSOLUTE_TIMEOUT_DAYS: '1' })).toEqual({
      idleTimeoutMs: DAY_MS,
      absoluteTimeoutMs: DAY_MS,
    });
  });
});

describe('session cookie policy', () => {
  const lifetime: SessionLifetime = { idleTimeoutMs: 60 * MINUTE_MS, absoluteTimeoutMs: 7 * DAY_MS };

  it('keeps HttpOnly, SameSite=Lax and the idle maxAge', () => {
    expect(sessionCookieOptions(lifetime)).toMatchObject({
      httpOnly: true,
      sameSite: 'lax',
      maxAge: 60 * MINUTE_MS,
      secure: 'auto',
    });
  });

  it('enables rolling without reviving uninitialized sessions', () => {
    const options = createSessionOptions({
      store: new session.MemoryStore(),
      secret: 'x'.repeat(32),
      lifetime,
    });
    expect(options.rolling).toBe(true);
    expect(options.resave).toBe(false);
    expect(options.saveUninitialized).toBe(false);
  });
});

describe('session security middleware', () => {
  it('does not materialize a session for an anonymous request', () => {
    const sess = fakeSession();
    const { next, req } = runSecurityMiddleware(sess);

    expect(req.session.absoluteExpiresAt).toBeUndefined();
    expect(next).toHaveBeenCalledWith();
  });

  it('starts the absolute clock on first use and applies the idle window', () => {
    const sess = fakeSession({ userId: 'user-1' });
    runSecurityMiddleware(sess);

    expect(sess.absoluteExpiresAt).toBe(NOW + 7 * DAY_MS);
    expect(sess.cookie.originalMaxAge).toBe(60 * MINUTE_MS);
  });

  it('caps the rolling refresh at the remaining absolute lifetime', () => {
    const sess = fakeSession({ userId: 'user-1', absoluteExpiresAt: NOW + 5 * MINUTE_MS });
    runSecurityMiddleware(sess);

    expect(sess.absoluteExpiresAt).toBe(NOW + 5 * MINUTE_MS);
    expect(sess.cookie.originalMaxAge).toBe(5 * MINUTE_MS);
  });

  it('destroys a session past the absolute deadline and clears its cookie', () => {
    const onDestroy = vi.fn();
    const sess = fakeSession({ userId: 'user-1', absoluteExpiresAt: NOW - 1 }, onDestroy);
    const { clearCookie, next } = runSecurityMiddleware(sess);

    expect(onDestroy).toHaveBeenCalledTimes(1);
    expect(clearCookie).toHaveBeenCalledWith(
      SESSION_COOKIE_NAME,
      expect.objectContaining({ path: '/', httpOnly: true, sameSite: 'lax' }),
    );
    expect(next).toHaveBeenCalledWith();
  });

  it('forwards a store failure while destroying an expired session', () => {
    const error = new Error('redis down');
    const sess = fakeSession({ userId: 'user-1', absoluteExpiresAt: NOW - 1 });
    sess.destroy = callback => {
      callback?.(error);
      return sess;
    };
    const { clearCookie, next } = runSecurityMiddleware(sess);

    expect(next).toHaveBeenCalledWith(error);
    expect(clearCookie).not.toHaveBeenCalled();
  });

  it('upgrades a stored cookie to Secure on an HTTPS request in production', () => {
    const sess = fakeSession({ userId: 'user-1' });
    sess.cookie.secure = false;
    runSecurityMiddleware(sess, { production: true }, { secure: true });

    expect(sess.cookie.secure).toBe(true);
  });

  it('never downgrades a Secure cookie and leaves cleartext production alone', () => {
    const secureSession = fakeSession({ userId: 'user-1' });
    secureSession.cookie.secure = true;
    runSecurityMiddleware(secureSession, { production: true }, { secure: false });
    expect(secureSession.cookie.secure).toBe(true);

    const cleartextSession = fakeSession({ userId: 'user-1' });
    cleartextSession.cookie.secure = false;
    runSecurityMiddleware(cleartextSession, { production: true }, { secure: false });
    expect(cleartextSession.cookie.secure).toBe(false);
  });
});

describe('session cookie over HTTP and HTTPS', () => {
  const lifetime: SessionLifetime = { idleTimeoutMs: 60 * MINUTE_MS, absoluteTimeoutMs: 7 * DAY_MS };

  function buildApp(options: { production: boolean; lifetime?: SessionLifetime; now?: () => number }) {
    const configured = options.lifetime ?? lifetime;
    const app = express();
    app.set('trust proxy', 1);
    app.use(session(createSessionOptions({
      store: new session.MemoryStore(),
      secret: 'integration-secret-integration-secret',
      lifetime: configured,
    })));
    app.use(createSessionSecurityMiddleware({
      ...configured,
      production: options.production,
      now: options.now,
    }));
    app.get('/login', (req, res) => {
      req.session.userId = 'user-1';
      res.json({ ok: true });
    });
    app.get('/seed-expired', (req, res) => {
      req.session.userId = 'user-1';
      req.session.absoluteExpiresAt = Date.now() - 1;
      res.json({ ok: true });
    });
    app.get('/me', (req, res) => res.json({ userId: req.session?.userId ?? null }));
    return app;
  }

  async function get(app: express.Express, url: string, headers: Record<string, string> = {}) {
    return inject(app, { method: 'GET', url, headers });
  }

  function cookieFrom(setCookie: string | string[] | undefined): string {
    const header = Array.isArray(setCookie) ? setCookie[0] : setCookie;
    if (!header) throw new Error('expected a Set-Cookie header');
    return header.split(';')[0];
  }

  it('marks the cookie Secure in production when the trusted proxy reports HTTPS', async () => {
    const res = await get(buildApp({ production: true }), '/login', { 'x-forwarded-proto': 'https' });
    expect(String(res.headers['set-cookie'])).toContain(`${SESSION_COOKIE_NAME}=`);
    expect(String(res.headers['set-cookie'])).toMatch(/; Secure/);
  });

  it('keeps cleartext production usable, without a Secure cookie', async () => {
    const res = await get(buildApp({ production: true }), '/login');
    expect(String(res.headers['set-cookie'])).toContain(`${SESSION_COOKIE_NAME}=`);
    expect(String(res.headers['set-cookie'])).not.toMatch(/; Secure/);
  });

  it('keeps plain-HTTP local development working without Secure', async () => {
    const res = await get(buildApp({ production: false }), '/login');
    expect(String(res.headers['set-cookie'])).toContain(`${SESSION_COOKIE_NAME}=`);
    expect(String(res.headers['set-cookie'])).not.toMatch(/; Secure/);
  });

  it('marks the cookie Secure in development when the connection is HTTPS', async () => {
    const res = await get(buildApp({ production: false }), '/login', { 'x-forwarded-proto': 'https' });
    expect(String(res.headers['set-cookie'])).toMatch(/; Secure/);
  });

  it('re-issues the cookie on every authenticated response (rolling)', async () => {
    const app = buildApp({ production: false });
    const login = await get(app, '/login');
    const cookie = cookieFrom(login.headers['set-cookie']);
    const me = await get(app, '/me', { cookie });

    expect(me.statusCode).toBe(200);
    expect(me.headers['set-cookie']).toBeDefined();
    expect(String(me.headers['set-cookie'])).toContain(`${SESSION_COOKIE_NAME}=`);
  });

  it('drops a session past its absolute deadline and asks the browser to clear it', async () => {
    const app = buildApp({ production: false });
    const seeded = await get(app, '/seed-expired');
    const cookie = cookieFrom(seeded.headers['set-cookie']);
    const me = await get(app, '/me', { cookie });

    expect(me.json()).toEqual({ userId: null });
    expect(String(me.headers['set-cookie'])).toMatch(new RegExp(`^${SESSION_COOKIE_NAME}=;`));
  });
});
