import { beforeEach, describe, expect, it, vi } from 'vitest';
import bcrypt from 'bcryptjs';
import { authenticator } from 'otplib';
import { mockRequest, mockResponse } from '../test/http.js';

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  withTransaction: vi.fn(),
  clientQuery: vi.fn(),
  sendMail: vi.fn(),
  redisSet: vi.fn(),
  redisScan: vi.fn(),
  redisGet: vi.fn(),
  redisDel: vi.fn(),
  logAuthEvent: vi.fn(),
}));

vi.mock('../services/db.js', () => ({
  query: mocks.query,
  pool: {},
  withTransaction: mocks.withTransaction,
}));
vi.mock('../index.js', () => ({ imapManager: {} }));
vi.mock('../services/encryption.js', () => ({
  decrypt: (value: unknown) => value,
  encrypt: (value: unknown) => value,
}));
vi.mock('../services/pushNotifications.js', () => ({ pushConfigured: false }));
vi.mock('../services/hostValidation.js', () => ({
  validateHost: vi.fn(),
  resolveForConnection: vi.fn(async () => ({ host: 'smtp.example.com', port: 587 })),
}));
vi.mock('../services/connectionPolicy.js', () => ({
  getConnectionPolicy: vi.fn(async () => ({ allowPrivateHosts: false, allowInsecureTls: false })),
}));
vi.mock('../services/authLimiter.js', () => ({
  authLimiterConfig: { maxRequests: 10, windowMs: 900000 },
}));
vi.mock('../services/authEvents.js', () => ({ logAuthEvent: mocks.logAuthEvent }));
vi.mock('../services/mailer.js', () => ({ sendSystemEmail: vi.fn() }));
vi.mock('../services/smtpTransport.js', () => ({
  createSmtpTransport: vi.fn(() => ({ sendMail: mocks.sendMail })),
}));
vi.mock('./oidc.js', () => ({ buildEndSessionUrl: vi.fn() }));
vi.mock('../services/categorizer.js', () => ({
  invalidateGlobalCategorizationCache: vi.fn(),
}));
vi.mock('../services/redis.js', () => ({
  redisClient: {
    set: mocks.redisSet,
    scan: mocks.redisScan,
    get: mocks.redisGet,
    del: mocks.redisDel,
  },
}));
vi.mock('../services/rateLimiter.js', () => ({
  consume: vi.fn(async () => ({ limited: false, resetMs: 0 })),
  reset: vi.fn(),
}));

import {
  confirmRecoveryEmail,
  resetPassword,
  revokePasswordDerivedCredentials,
  updateRecoveryEmail,
} from './auth.js';

const PASSWORD = 'correct horse battery staple';
let passwordHash = '';

beforeEach(async () => {
  vi.clearAllMocks();
  passwordHash = await bcrypt.hash(PASSWORD, 4);
  mocks.query.mockReset().mockResolvedValue({ rows: [] });
  mocks.clientQuery.mockReset().mockResolvedValue({ rows: [] });
  mocks.withTransaction.mockReset().mockImplementation(
    async (run: (client: unknown) => Promise<unknown>) => run({ query: mocks.clientQuery })
  );
  mocks.sendMail.mockReset().mockResolvedValue(undefined);
  mocks.redisSet.mockReset().mockResolvedValue('OK');
  mocks.redisScan.mockReset().mockResolvedValue({ cursor: 0, keys: [] });
  mocks.redisGet.mockReset().mockResolvedValue(null);
  mocks.redisDel.mockReset().mockResolvedValue(1);
});

function userRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'user-1',
    username: 'user@example.com',
    password_hash: passwordHash,
    totp_enabled: false,
    totp_secret: null,
    recovery_email: null,
    ...overrides,
  };
}

function response() {
  return mockResponse({ status: vi.fn().mockReturnThis(), json: vi.fn(), setHeader: vi.fn(), locals: {} });
}

describe('PATCH /auth/profile/recovery-email', () => {
  it('rejects a session-only change without touching the account', async () => {
    mocks.query.mockResolvedValueOnce({ rows: [userRow()] });
    const res = response();

    await updateRecoveryEmail(mockRequest({ session: { userId: 'user-1' }, body: { email: 'attacker@example.com' } }), res);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(mocks.query).toHaveBeenCalledTimes(1);
    expect(mocks.sendMail).not.toHaveBeenCalled();
  });

  it('rejects an incorrect password without writing the new address', async () => {
    mocks.query.mockResolvedValueOnce({ rows: [userRow()] });
    const res = response();

    await updateRecoveryEmail(mockRequest({ session: { userId: 'user-1' }, body: { email: 'attacker@example.com', password: 'wrong' } }), res);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(mocks.query).toHaveBeenCalledTimes(1);
    expect(mocks.sendMail).not.toHaveBeenCalled();
  });

  it('sends a confirmation link to the new address instead of saving it', async () => {
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes('password_hash, totp_enabled')) return { rows: [userRow()] };
      if (sql.includes("key = 'system_email_config'")) {
        return { rows: [{ value: JSON.stringify({ host: 'smtp.example.com', user: 'mailer', pass: 'secret' }) }] };
      }
      if (sql.startsWith('SELECT id FROM users WHERE recovery_email')) return { rows: [] };
      return { rows: [] };
    });
    const res = response();

    await updateRecoveryEmail(mockRequest({
      session: { userId: 'user-1' },
      body: { email: 'New-Recovery@Example.com', password: PASSWORD },
    }), res);

    expect(mocks.sendMail).toHaveBeenCalledTimes(1);
    const mailed = mocks.sendMail.mock.calls[0][0] as { to: string; text: string };
    expect(mailed.to).toBe('new-recovery@example.com');
    expect(mailed.text).toContain('recovery_email_token=');
    const insert = mocks.query.mock.calls.find(call => String(call[0]).includes('INSERT INTO recovery_email_change_tokens'));
    expect(insert).toBeDefined();
    expect(insert?.[1].slice(0, 2)).toEqual(['user-1', 'new-recovery@example.com']);
    expect(res.json).toHaveBeenCalledWith({
      ok: true,
      pending: true,
      email: null,
      pendingEmail: 'new-recovery@example.com',
    });
  });

  it('accepts a TOTP code as the second factor', async () => {
    const secret = authenticator.generateSecret();
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes('password_hash, totp_enabled')) {
        return { rows: [userRow({ totp_enabled: true, totp_secret: secret })] };
      }
      if (sql.includes("key = 'system_email_config'")) {
        return { rows: [{ value: JSON.stringify({ host: 'smtp.example.com', user: 'mailer', pass: 'secret' }) }] };
      }
      return { rows: [] };
    });
    const res = response();

    await updateRecoveryEmail(mockRequest({
      session: { userId: 'user-1' },
      body: { email: 'new@example.com', totpCode: authenticator.generate(secret) },
    }), res);

    expect(mocks.sendMail).toHaveBeenCalledTimes(1);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ ok: true, pending: true }));
  });

  it('rejects an address already owned by another account', async () => {
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes('password_hash, totp_enabled')) return { rows: [userRow()] };
      if (sql.startsWith('SELECT id FROM users WHERE recovery_email')) return { rows: [{ id: 'other-user' }] };
      return { rows: [] };
    });
    const res = response();

    await updateRecoveryEmail(mockRequest({
      session: { userId: 'user-1' },
      body: { email: 'taken@example.com', password: PASSWORD },
    }), res);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(mocks.sendMail).not.toHaveBeenCalled();
  });

  it('clears the recovery address with re-authentication and no confirmation mail', async () => {
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes('password_hash, totp_enabled')) return { rows: [userRow({ recovery_email: 'old@example.com' })] };
      return { rows: [] };
    });
    const res = response();

    await updateRecoveryEmail(mockRequest({ session: { userId: 'user-1' }, body: { email: null, password: PASSWORD } }), res);

    expect(mocks.query).toHaveBeenCalledWith('UPDATE users SET recovery_email = NULL WHERE id = $1', ['user-1']);
    expect(mocks.sendMail).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({ ok: true, email: null });
  });
});

describe('POST /auth/profile/recovery-email/confirm', () => {
  it('activates the address only for a valid, unexpired token', async () => {
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes('DELETE FROM recovery_email_change_tokens') && sql.includes('RETURNING user_id, new_email')) {
        return { rows: [{ user_id: 'user-1', new_email: 'confirmed@example.com' }] };
      }
      return { rows: [] };
    });
    const res = response();

    await confirmRecoveryEmail(mockRequest({ body: { token: 'raw-token' } }), res);

    const update = mocks.query.mock.calls.find(call => String(call[0]).includes('UPDATE users SET recovery_email'));
    expect(update?.[1]).toEqual(['confirmed@example.com', 'user-1']);
    expect(res.json).toHaveBeenCalledWith({ ok: true });
  });

  it('rejects an unknown or expired token', async () => {
    mocks.query.mockResolvedValueOnce({ rows: [] });
    const res = response();

    await confirmRecoveryEmail(mockRequest({ body: { token: 'expired' } }), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ error: 'Invalid or expired confirmation link' });
  });

  it('reports a race where another account claimed the address', async () => {
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes('RETURNING user_id, new_email')) {
        return { rows: [{ user_id: 'user-1', new_email: 'taken@example.com' }] };
      }
      if (sql.startsWith('UPDATE users SET recovery_email')) {
        throw Object.assign(new Error('duplicate key'), { code: '23505' });
      }
      return { rows: [] };
    });
    const res = response();

    await confirmRecoveryEmail(mockRequest({ body: { token: 'raw-token' } }), res);

    expect(res.status).toHaveBeenCalledWith(409);
  });
});

describe('POST /auth/reset-password credential revocation', () => {
  it('revokes trusted devices, DAV app passwords and MCP grants/tokens with the password', async () => {
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes('DELETE FROM password_reset_tokens') && sql.includes('RETURNING user_id')) {
        return { rows: [{ user_id: 'user-1' }] };
      }
      return { rows: [] };
    });
    const res = response();

    await resetPassword(mockRequest({ body: { token: 'reset-token', password: 'a-new-password' } }), res);

    expect(mocks.withTransaction).toHaveBeenCalledTimes(1);
    const statements = mocks.clientQuery.mock.calls.map(call => String(call[0]));
    expect(statements.some(sql => sql.includes('UPDATE users SET password_hash'))).toBe(true);
    expect(statements.some(sql => sql.includes('DELETE FROM trusted_devices'))).toBe(true);
    expect(statements.some(sql => sql.includes('UPDATE dav_app_passwords SET revoked_at'))).toBe(true);
    expect(statements.some(sql => sql.includes('UPDATE mcp_grants SET revoked_at'))).toBe(true);
    expect(statements.some(sql => sql.includes('UPDATE mcp_tokens SET consumed_at'))).toBe(true);
    // Redis-backed sessions are revoked after the transaction commits.
    expect(mocks.redisScan).toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({ ok: true });
  });

  it('revokes every derived credential for the user', async () => {
    const run = vi.fn().mockResolvedValue({ rows: [] });

    await revokePasswordDerivedCredentials(run, 'user-1');

    expect(run.mock.calls.map(call => String(call[0]))).toEqual([
      expect.stringContaining('UPDATE dav_app_passwords'),
      expect.stringContaining('UPDATE mcp_grants'),
      expect.stringContaining('UPDATE mcp_tokens'),
    ]);
    for (const call of run.mock.calls) expect(call[1]).toEqual(['user-1']);
  });
});
