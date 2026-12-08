import { createServer } from 'node:http';
import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, vi } from 'vitest';

// buildEndSessionUrl is the core of RP-initiated (end-session) logout (#310). It must:
//  - return null unless a provider is on the session AND its rp_initiated_logout toggle is on
//  - return null when discovery advertises no end_session_endpoint
//  - otherwise return the IdP end-session URL carrying id_token_hint, client_id, and
//    post_logout_redirect_uri
//  - never throw (logout must always succeed locally)
// db, discovery (fetch), and the modules oidc.js imports are stubbed to isolate the logic.
vi.mock('../services/db.js', () => ({ query: vi.fn(), pool: {} }));
vi.mock('../services/encryption.js', () => ({ decrypt: (value: string) => value, isEncrypted: () => false }));
vi.mock('../index.js', () => ({ imapManager: {} }));
vi.mock('../middleware/auth.js', () => ({ requireAuth: (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock('../services/authEvents.js', () => ({ logAuthEvent: vi.fn() }));
vi.mock('../services/hostValidation.js', () => ({ validateHost: vi.fn(async () => null) }));

import { query as __mock_query } from '../services/db.js';
import { makeInsecureFetch, buildEndSessionUrl } from './oidc.js';
let fetchMock: ReturnType<typeof vi.fn>;

// Cast mocked module exports so their vitest mock helpers type-check.
const query = vi.mocked(__mock_query);

let discoveryDoc: Record<string, unknown> | null = null;

function discoveryFor(issuer: string, { endSession = true }: { endSession?: boolean } = {}) {
  const doc: { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string; end_session_endpoint?: string } = {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    jwks_uri: `${issuer}/jwks`,
  };
  if (endSession) doc.end_session_endpoint = `${issuer}/end-session`;
  return doc;
}

beforeAll(() => {
  process.env.APP_URL = 'https://mail.example.com';
  fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => discoveryDoc }));
  vi.stubGlobal('fetch', fetchMock);
});

afterAll(() => {
  vi.unstubAllGlobals();
  delete process.env.APP_URL;
});

beforeEach(() => {
  query.mockReset();
  fetchMock.mockClear();
});

afterEach(() => { discoveryDoc = null; });

describe('buildEndSessionUrl', () => {
  it('returns null when no provider id is on the session (e.g. password login)', async () => {
    expect(await buildEndSessionUrl({ providerId: null, idToken: 'x' })).toBeNull();
    expect(query).not.toHaveBeenCalled();
  });

  it('returns null when the provider has rp_initiated_logout disabled', async () => {
    query.mockResolvedValue({ rows: [{ issuer_url: 'https://idp.example.com', client_id: 'cid', allow_insecure: false, rp_initiated_logout: false }] });
    expect(await buildEndSessionUrl({ providerId: 'p1', idToken: 'tok' })).toBeNull();
    expect(global.fetch).not.toHaveBeenCalled(); // never reaches discovery
  });

  it('returns null when the provider no longer exists', async () => {
    query.mockResolvedValue({ rows: [] });
    expect(await buildEndSessionUrl({ providerId: 'gone', idToken: 'tok' })).toBeNull();
  });

  it('returns null when discovery advertises no end_session_endpoint', async () => {
    const issuer = 'https://no-endsession.example.com';
    query.mockResolvedValue({ rows: [{ issuer_url: issuer, client_id: 'cid', allow_insecure: false, rp_initiated_logout: true }] });
    discoveryDoc = discoveryFor(issuer, { endSession: false });
    expect(await buildEndSessionUrl({ providerId: 'p1', idToken: 'tok' })).toBeNull();
  });

  it('builds the end-session URL with id_token_hint, client_id and post_logout_redirect_uri when enabled', async () => {
    const issuer = 'https://authentik.example.com';
    query.mockResolvedValue({ rows: [{ issuer_url: issuer, client_id: 'my-client', allow_insecure: false, rp_initiated_logout: true }] });
    discoveryDoc = discoveryFor(issuer);

    const url = await buildEndSessionUrl({ providerId: 'p1', idToken: 'the-id-token' });
    expect(url).toBeTruthy();
    if (url === null) throw new Error('Expected an end-session URL');
    const parsed = new URL(url);
    expect(`${parsed.origin}${parsed.pathname}`).toBe(`${issuer}/end-session`);
    expect(parsed.searchParams.get('id_token_hint')).toBe('the-id-token');
    expect(parsed.searchParams.get('client_id')).toBe('my-client');
    expect(parsed.searchParams.get('post_logout_redirect_uri')).toBe('https://mail.example.com/login');
  });

  it('omits id_token_hint when no id_token was stored', async () => {
    const issuer = 'https://no-token.example.com';
    query.mockResolvedValue({ rows: [{ issuer_url: issuer, client_id: 'my-client', allow_insecure: false, rp_initiated_logout: true }] });
    discoveryDoc = discoveryFor(issuer);

    const url = await buildEndSessionUrl({ providerId: 'p1' });
    if (url === null) throw new Error('Expected an end-session URL');
    const parsed = new URL(url);
    expect(parsed.searchParams.has('id_token_hint')).toBe(false);
    expect(parsed.searchParams.get('client_id')).toBe('my-client');
  });

  it('never throws — returns null if discovery fails', async () => {
    const issuer = 'https://broken.example.com';
    query.mockResolvedValue({ rows: [{ issuer_url: issuer, client_id: 'cid', allow_insecure: false, rp_initiated_logout: true }] });
    fetchMock.mockImplementationOnce(async () => { throw new Error('network down'); });
    expect(await buildEndSessionUrl({ providerId: 'p1', idToken: 'tok' })).toBeNull();
  });
});

describe('the insecure fetch bounds the provider response', () => {
  const servers: import('node:http').Server[] = [];

  afterAll(async () => {
    await Promise.all(servers.map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  });

  /** A local server answering with a body of the given size. */
  const serve = async (bytes: number): Promise<string> => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ padding: 'x'.repeat(bytes) }));
    });
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    return `http://127.0.0.1:${address.port}/jwks`;
  };

  it('returns a normal discovery document unchanged', async () => {
    const url = await serve(1_000);
    const response = await makeInsecureFetch([new URL(url).origin])(url);
    expect(response.status).toBe(200);
    expect((await response.json() as { padding: string }).padding).toHaveLength(1_000);
  });

  it('refuses a response larger than the cap instead of buffering it', async () => {
    // The cap is what stops a compromised or misconfigured provider from making the process hold an
    // arbitrary reply. Without this case the branch was true only by construction.
    const url = await serve(2_000_000);
    await expect(makeInsecureFetch([new URL(url).origin])(url)).rejects.toThrow(/too large/i);
  });
});
