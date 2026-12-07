import type { NextFunction, Request, Response } from 'express';

// CSRF defense-in-depth for the cookie-authenticated /api surface. A mutating
// request must carry a custom header that a cross-site <form> cannot set and a
// cross-origin fetch cannot send without a CORS preflight. SameSite=lax cookies
// are the primary defense; this closes same-site/subdomain and legacy-browser
// gaps. The external DAV server (/carddav) and OAuth flows (/oauth) are mounted
// outside /api and use their own auth, so they are intentionally not gated here.
export const CSRF_SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
export const CSRF_EXEMPT_PREFIXES = ['/provider-webhooks/'];

export function csrfGuard(req: Request, res: Response, next: NextFunction) {
  if (CSRF_SAFE_METHODS.has(req.method)) return next();
  // A provider webhook authenticates itself and cannot set a browser header;
  // exempting the prefix is what lets it through without weakening the gate.
  if (CSRF_EXEMPT_PREFIXES.some(prefix => req.path.startsWith(prefix))) return next();
  if (req.get('X-Requested-With')) return next();
  return res.status(403).json({ error: 'Missing required X-Requested-With header' });
}

// Screen-lock enforcement (#235). A locked session may only reach the endpoints
// needed to render the lock screen, unlock, or sign out; everything else returns
// 423 Locked until the PIN is verified (routes/auth.ts sets req.session.locked).
// Matches the full path (minus query) so it cannot fail open on mount-relative paths.
export const LOCK_ALLOWED = new Set(['/api/auth/unlock', '/api/auth/logout', '/api/auth/me', '/api/health', '/api/version']);

export function lockGuard(req: Request, res: Response, next: NextFunction) {
  // A provider webhook has no session to lock, and a locked browser session must
  // never stop synchronisation.
  if (req.path.startsWith('/provider-webhooks/')) return next();
  if (req.session?.locked && !LOCK_ALLOWED.has(req.originalUrl.split('?')[0])) {
    return res.status(423).json({ error: 'Locked', locked: true });
  }
  next();
}
