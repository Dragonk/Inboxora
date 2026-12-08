import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type session from 'express-session';

/**
 * Session cookie policy.
 *
 * The cookie name is deliberately left as express-session's default. Renaming it
 * (for example to a `__Host-` prefixed name) would invalidate every cookie already
 * in a browser and sign all users out at once, so that step is left for a release
 * that can coordinate it. This module hardens the attributes, the rolling refresh
 * and the lifetime instead.
 */

/** express-session's default cookie name; kept so existing sessions stay valid. */
export const SESSION_COOKIE_NAME = 'connect.sid';

/** Default inactivity window: a rolling cookie is refreshed while the app is used. */
export const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 24 * 60 * 60 * 1000;

/** Default absolute lifetime: no session outlives this, however active it is. */
export const DEFAULT_SESSION_ABSOLUTE_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000;

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface SessionLifetime {
  idleTimeoutMs: number;
  absoluteTimeoutMs: number;
}

function positiveNumber(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Reads `SESSION_IDLE_TIMEOUT_MINUTES` (default 1440 = 24 h) and
 * `SESSION_ABSOLUTE_TIMEOUT_DAYS` (default 7). Invalid or non-positive values keep
 * the default, and the idle window never exceeds the absolute lifetime.
 */
export function sessionLifetimeFromEnv(env: NodeJS.ProcessEnv = process.env): SessionLifetime {
  const idleTimeoutMs = positiveNumber(env.SESSION_IDLE_TIMEOUT_MINUTES, DEFAULT_SESSION_IDLE_TIMEOUT_MS / MINUTE_MS) * MINUTE_MS;
  const absoluteTimeoutMs = positiveNumber(env.SESSION_ABSOLUTE_TIMEOUT_DAYS, DEFAULT_SESSION_ABSOLUTE_TIMEOUT_MS / DAY_MS) * DAY_MS;
  return { idleTimeoutMs: Math.min(idleTimeoutMs, absoluteTimeoutMs), absoluteTimeoutMs };
}

/**
 * The cookie attribute policy. `secure: 'auto'` keeps cleartext local/homelab
 * deployments usable; the session middleware below upgrades it to `true` for
 * every production request that reaches the app through the trusted HTTPS
 * proxy (`req.secure`), and never downgrades it again.
 */
export function sessionCookieOptions(lifetime: SessionLifetime): session.CookieOptions {
  return {
    secure: 'auto',
    httpOnly: true,
    sameSite: 'lax',
    maxAge: lifetime.idleTimeoutMs,
  };
}

export function createSessionOptions(args: {
  store: session.Store;
  secret: string;
  lifetime: SessionLifetime;
}): session.SessionOptions {
  return {
    store: args.store,
    secret: args.secret,
    resave: false,
    saveUninitialized: false,
    // Re-issue the cookie on every response while the session is in use, so the
    // idle window slides with activity. The absolute deadline is enforced below.
    rolling: true,
    cookie: sessionCookieOptions(args.lifetime),
  };
}

export interface SessionSecurityOptions extends SessionLifetime {
  production: boolean;
  now?: () => number;
}

function hasSessionData(sess: session.SessionData): boolean {
  return Object.keys(sess).some(key => key !== 'cookie');
}

function clearCookieOptions(req: Request) {
  return {
    path: '/',
    httpOnly: true,
    sameSite: 'lax' as const,
    // A Secure cookie is only ever sent over HTTPS, so the clear must match:
    // over cleartext the cookie being cleared is the non-Secure one.
    secure: req.secure,
  };
}

/**
 * Applies the idle window and the absolute lifetime to a loaded session.
 * Must be mounted after the express-session middleware and before the routes.
 *
 * - anonymous requests are left untouched, so `saveUninitialized: false` keeps
 *   its meaning and no cookie is minted just because this middleware ran;
 * - the rolling cookie is capped at the remaining absolute lifetime, so activity
 *   can slide the expiry but never past the hard deadline;
 * - a session past the deadline is destroyed and its cookie cleared.
 */
export function createSessionSecurityMiddleware(options: SessionSecurityOptions): RequestHandler {
  const now = options.now ?? Date.now;
  return function sessionSecurity(req: Request, res: Response, next: NextFunction): void {
    const sess = req.session;
    if (!sess || !hasSessionData(sess)) {
      next();
      return;
    }

    const at = now();
    if (typeof sess.absoluteExpiresAt !== 'number') {
      sess.absoluteExpiresAt = at + options.absoluteTimeoutMs;
    }
    const remainingMs = sess.absoluteExpiresAt - at;
    if (remainingMs <= 0) {
      sess.destroy(err => {
        if (err) {
          next(err);
          return;
        }
        res.clearCookie(SESSION_COOKIE_NAME, clearCookieOptions(req));
        next();
      });
      return;
    }

    // express-session's rolling refresh resets the cookie to `originalMaxAge` at
    // the end of the response; capping it here bounds both the cookie and the
    // Redis TTL (connect-redis derives the TTL from the cookie expiry).
    sess.cookie.originalMaxAge = Math.min(options.idleTimeoutMs, remainingMs);

    // A request that reached us through the trusted HTTPS proxy must never
    // refresh a session cookie without Secure, even if the stored session was
    // created over cleartext. Never downgrade a cookie that is already Secure.
    if (options.production && req.secure) {
      sess.cookie.secure = true;
    }
    next();
  };
}
