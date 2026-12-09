import { beforeEach, describe, expect, it, vi } from 'vitest';

const { queryMock, decryptMock } = vi.hoisted(() => ({
  queryMock: vi.fn(),
  decryptMock: vi.fn((value: string) => `plain:${value}`),
}));

vi.mock('./db.js', () => ({
  query: queryMock,
  // The token-acquisition read must not open a transaction; refresh paths still may.
  withTransaction: vi.fn(async (fn: (client: { query: typeof queryMock }) => Promise<unknown>) => fn({ query: queryMock })),
}));
vi.mock('./encryption.js', () => ({
  decrypt: decryptMock,
  encrypt: vi.fn((value: string) => `enc:${value}`),
}));

import { withTransaction } from './db.js';
import { MICROSOFT_GRANT_AUDIENCE } from './providerAuthService.js';
import { getMicrosoftAccessToken, invalidateAccessTokenCache } from './providerTokenService.js';

const NOW = new Date('2026-12-09T12:00:00Z');
const CONFIG = {
  clientId: 'client-1',
  clientSecret: 'secret',
  redirectUri: 'https://x/cb',
  providerRedirectUri: 'https://x/pcb',
  tenantId: 'common',
};

function grantRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'grant-1',
    connection_id: 'connection-1',
    provider: 'microsoft',
    audience: MICROSOFT_GRANT_AUDIENCE,
    access_token_encrypted: 'enc-access-1',
    refresh_token_encrypted: null,
    expires_at: new Date(NOW.getTime() + 3600_000),
    scopes: ['openid'],
    current_scopes: ['https://graph.microsoft.com/Mail.Read'],
    auth_flow: 'browser',
    client_auth_method: 'confidential',
    client_config_id: null,
    client_id_at_issue: null,
    generation: '1',
    status: 'active',
    ...overrides,
  };
}

const read = (overrides: Record<string, unknown> = {}) => getMicrosoftAccessToken({
  userId: 'user-1', connectionId: 'connection-1', config: CONFIG, now: NOW, ...overrides,
});

beforeEach(() => {
  queryMock.mockReset();
  vi.clearAllMocks();
  invalidateAccessTokenCache('connection-1');
});

describe('access-token cache', () => {
  it('reuses a decrypted token while the generation and expiry are unchanged, without a transaction', async () => {
    queryMock.mockResolvedValue({ rows: [grantRow()] });

    await expect(read()).resolves.toMatchObject({ accessToken: 'plain:enc-access-1', refreshed: false });
    await expect(read()).resolves.toMatchObject({ accessToken: 'plain:enc-access-1' });

    // Both calls read the grant row, but only the first decrypted it.
    expect(queryMock).toHaveBeenCalledTimes(2);
    expect(decryptMock).toHaveBeenCalledTimes(1);
    expect(withTransaction).not.toHaveBeenCalled();
  });

  it('re-decrypts after the grant generation changes', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [grantRow()] })
      .mockResolvedValueOnce({ rows: [grantRow({ generation: '2', access_token_encrypted: 'enc-access-2' })] });

    expect((await read()).accessToken).toBe('plain:enc-access-1');
    expect((await read()).accessToken).toBe('plain:enc-access-2');
    expect(decryptMock).toHaveBeenCalledTimes(2);
  });

  it('never serves a cached token inside the expiry skew', async () => {
    const expiresAt = new Date(NOW.getTime() + 3600_000);
    queryMock.mockResolvedValue({ rows: [grantRow({ expires_at: expiresAt })] });

    await expect(read()).resolves.toMatchObject({ accessToken: 'plain:enc-access-1' });
    // 30 s before expiry is inside the 60 s safety skew. With no refresh token the grant must
    // ask for re-authorization rather than return the cached value.
    await expect(read({ now: new Date(expiresAt.getTime() - 30_000) }))
      .rejects.toMatchObject({ code: 'REAUTH_REQUIRED' });
  });

  it('drops the cached token when it is invalidated (a provider 401)', async () => {
    queryMock.mockResolvedValue({ rows: [grantRow()] });

    await read();
    invalidateAccessTokenCache('connection-1');
    await read();

    expect(decryptMock).toHaveBeenCalledTimes(2);
  });

  it('does not hide a failed refresh behind the cache', async () => {
    queryMock.mockResolvedValue({
      rows: [grantRow({ expires_at: new Date(NOW.getTime() - 1000), refresh_token_encrypted: 'enc-refresh' })],
    });
    const fetchImpl = vi.fn().mockRejectedValue(new Error('token endpoint down'));

    await expect(read({ fetchImpl })).rejects.toThrow('token endpoint down');
  });
});
