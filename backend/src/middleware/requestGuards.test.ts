import { describe, expect, it, vi } from 'vitest';
import { csrfGuard, lockGuard } from './requestGuards.js';

function call(guard: typeof csrfGuard, req: Record<string, unknown>) {
  const res = {
    statusCode: 0,
    body: undefined as unknown,
    status(code: number) { this.statusCode = code; return this; },
    json(body: unknown) { this.body = body; return this; },
  };
  const next = vi.fn();
  guard(req as never, res as never, next);
  return { res, next };
}

const request = (overrides: Record<string, unknown>) => ({
  method: 'POST',
  path: '/api/mail/messages',
  originalUrl: '/api/mail/messages',
  get: () => undefined,
  session: {},
  ...overrides,
});

describe('csrfGuard', () => {
  it('lets safe methods through', () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      expect(call(csrfGuard, request({ method })).next).toHaveBeenCalled();
    }
  });

  it('refuses a mutation without the custom header', () => {
    const { res, next } = call(csrfGuard, request({}));
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: 'Missing required X-Requested-With header' });
  });

  it('accepts a mutation that carries the header', () => {
    expect(call(csrfGuard, request({ get: () => 'XMLHttpRequest' })).next).toHaveBeenCalled();
  });

  it('exempts the self-authenticating webhook prefix only', () => {
    expect(call(csrfGuard, request({ path: '/provider-webhooks/microsoft' })).next).toHaveBeenCalled();
    expect(call(csrfGuard, request({ path: '/mail/messages' })).next).not.toHaveBeenCalled();
  });
});

describe('lockGuard', () => {
  it('lets an unlocked session through', () => {
    expect(call(lockGuard, request({ session: { locked: false } })).next).toHaveBeenCalled();
  });

  it('allows only the unlock, logout, identity and health endpoints while locked', () => {
    for (const url of ['/api/auth/unlock', '/api/auth/logout', '/api/auth/me', '/api/health', '/api/version', '/api/auth/me?x=1']) {
      expect(call(lockGuard, request({ session: { locked: true }, originalUrl: url })).next).toHaveBeenCalled();
    }
  });

  it('answers 423 for anything else while locked', () => {
    const { res, next } = call(lockGuard, request({ session: { locked: true }, originalUrl: '/api/mail/messages' }));
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(423);
    expect(res.body).toEqual({ error: 'Locked', locked: true });
  });

  it('never blocks provider synchronisation', () => {
    const { next } = call(lockGuard, request({
      session: { locked: true }, path: '/provider-webhooks/gmail', originalUrl: '/api/provider-webhooks/gmail',
    }));
    expect(next).toHaveBeenCalled();
  });
});
