import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import * as http from 'http';

const httpsRequestMock = vi.hoisted(() => vi.fn());
vi.mock('https', async (importOriginal) => {
  const actual = await importOriginal<typeof import('https')>();
  return { ...actual, request: httpsRequestMock };
});

// oidc.ts imports the application entry point for imapManager. Mock it before
// loading the route so this unit test never boots Redis or other app services.
vi.mock('../index.js', () => ({ imapManager: {} }));

import { makeInsecureFetch, makeVerifiedFetch, canExchangeTokenAt } from './oidc.js';

const CA_PEM = '-----BEGIN CERTIFICATE-----\nMIIBtestCA\n-----END CERTIFICATE-----\n';
const savedEnv = { OIDC_CA_CERT: process.env.OIDC_CA_CERT, NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS };

/** A request object whose error event fires asynchronously, so the fetch rejects. */
function mockHttpsRequest() {
  httpsRequestMock.mockImplementationOnce((_options: unknown, _callback: unknown) => {
    const mockReq = {
      on: (event: string, cb: (error: Error) => void) => {
        if (event === 'error') setTimeout(() => cb(new Error('mock error')), 0);
        return mockReq;
      },
      end: () => {},
      write: () => {},
      destroy: () => {},
    };
    return mockReq;
  });
}

describe('OIDC fetch', () => {
  let server: http.Server;
  let port: number;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      // We will handle routes based on req.url
      if (req.url === '/echo') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
          res.end(JSON.stringify({
            method: req.method,
            headers: req.headers,
            body
          }));
        });
      } else if (req.url === '/delay') {
        setTimeout(() => {
          res.writeHead(200);
          res.end('delayed');
        }, 100);
      } else if (req.url === '/large') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        // Send exactly 1MB + 1 byte
        const chunk = Buffer.alloc(1024 * 1024 + 1, 'a');
        res.end(chunk);
      } else {
        res.writeHead(404);
        res.end('Not Found');
      }
    });

    await new Promise<void>((resolve) => {
      server.listen(0, () => {
        const addr = server.address();
        if (addr && typeof addr !== 'string') {
          port = addr.port;
        }
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    httpsRequestMock.mockReset();
  });

  it('handles basic GET and POST requests for an allowed origin', async () => {
    const fetchFn = makeInsecureFetch([`http://127.0.0.1:${port}`]);

    // Test GET
    const resGet = await fetchFn(`http://127.0.0.1:${port}/echo`, {
      method: 'GET',
      headers: { 'X-Custom-Header': 'test-value' }
    });
    expect(resGet.status).toBe(200);
    const dataGet = await resGet.json() as { method: string; headers: Record<string, string>; body: string };
    expect(dataGet.method).toBe('GET');
    expect(dataGet.headers['x-custom-header']).toBe('test-value');

    // Test POST
    const resPost = await fetchFn(`http://127.0.0.1:${port}/echo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hello: 'world' })
    });
    expect(resPost.status).toBe(200);
    const dataPost = await resPost.json() as { method: string; headers: Record<string, string>; body: string };
    expect(dataPost.method).toBe('POST');
    expect(dataPost.body).toBe('{"hello":"world"}');
  });

  it('refuses an origin it was not created for without opening a connection', async () => {
    const fetchFn = makeInsecureFetch([`http://127.0.0.1:${port}`]);
    // Same server, different origin spelling: the scope is the origin, not the address.
    await expect(fetchFn(`http://localhost:${port}/echo`)).rejects.toThrow(/refused for origin/);
    expect(httpsRequestMock).not.toHaveBeenCalled();
  });

  it('respects AbortSignal to cancel requests', async () => {
    const fetchFn = makeInsecureFetch([`http://127.0.0.1:${port}`]);
    const controller = new AbortController();

    const fetchPromise = fetchFn(`http://127.0.0.1:${port}/delay`, {
      signal: controller.signal
    });

    controller.abort();

    await expect(fetchPromise).rejects.toThrow();
  });

  it('rejects responses that exceed the size limit', async () => {
    const fetchFn = makeInsecureFetch([`http://127.0.0.1:${port}`]);
    await expect(fetchFn(`http://127.0.0.1:${port}/large`)).rejects.toThrow('OIDC response is too large');
  });

  it('uses https.request with rejectUnauthorized: false only for the allowed origin', async () => {
    mockHttpsRequest();

    const fetchFn = makeInsecureFetch(['https://idp.example.com']);
    await expect(fetchFn('https://idp.example.com/test')).rejects.toThrow('mock error');

    expect(httpsRequestMock).toHaveBeenCalledTimes(1);
    const optionsArg = httpsRequestMock.mock.calls[0][0] as import('https').RequestOptions;
    expect(optionsArg.hostname).toBe('idp.example.com');
    expect(optionsArg.rejectUnauthorized).toBe(false);
  });

  it('refuses a foreign origin before any TLS request is made', async () => {
    const fetchFn = makeInsecureFetch(['https://idp.example.com']);
    await expect(fetchFn('https://attacker.example.net/collect')).rejects.toThrow(
      'OIDC fetch refused for origin https://attacker.example.net: not a configured OIDC endpoint'
    );
    expect(httpsRequestMock).not.toHaveBeenCalled();
  });

  it('never disables certificate verification for the token exchange fetch', async () => {
    delete process.env.OIDC_CA_CERT;
    delete process.env.NODE_EXTRA_CA_CERTS;
    mockHttpsRequest();

    await expect(makeVerifiedFetch(['https://idp.example.com'])('https://idp.example.com/token')).rejects.toThrow('mock error');

    const optionsArg = httpsRequestMock.mock.calls[0][0] as import('https').RequestOptions;
    expect(optionsArg.hostname).toBe('idp.example.com');
    expect(optionsArg.rejectUnauthorized).toBe(true);
    expect(optionsArg.ca).toBeUndefined();
  });

  it('trusts OIDC_CA_CERT on the verified fetch but ignores it when verification is skipped', async () => {
    process.env.OIDC_CA_CERT = CA_PEM;

    mockHttpsRequest();
    await expect(makeVerifiedFetch(['https://idp.example.com'])('https://idp.example.com/token')).rejects.toThrow('mock error');
    const verifiedOptions = httpsRequestMock.mock.calls[0][0] as import('https').RequestOptions;
    expect(verifiedOptions.rejectUnauthorized).toBe(true);
    expect(verifiedOptions.ca as string[]).toContain(CA_PEM);

    mockHttpsRequest();
    await expect(makeInsecureFetch(['https://idp.example.com'])('https://idp.example.com/jwks')).rejects.toThrow('mock error');
    const insecureOptions = httpsRequestMock.mock.calls[1][0] as import('https').RequestOptions;
    expect(insecureOptions.rejectUnauthorized).toBe(false);
    expect(insecureOptions.ca).toBeUndefined();
  });
});

describe('canExchangeTokenAt', () => {
  const issuer = 'https://idp.example.com';

  it('allows an HTTPS token endpoint on the issuer origin when discovery was not verified', () => {
    expect(canExchangeTokenAt(`${issuer}/token`, issuer, false)).toBe(true);
  });

  it('refuses a token endpoint on another origin when discovery was not verified', () => {
    expect(canExchangeTokenAt('https://attacker.example.net/token', issuer, false)).toBe(false);
  });

  it('allows another origin only when the discovery document itself was verified', () => {
    expect(canExchangeTokenAt('https://login.example.net/token', issuer, true)).toBe(true);
  });

  it('never allows a cleartext token endpoint, even on the issuer origin', () => {
    expect(canExchangeTokenAt('http://idp.example.com/token', 'http://idp.example.com', false)).toBe(false);
    expect(canExchangeTokenAt('http://idp.example.com/token', 'http://idp.example.com', true)).toBe(false);
  });

  it('refuses malformed URLs', () => {
    expect(canExchangeTokenAt('not-a-url', issuer, true)).toBe(false);
    expect(canExchangeTokenAt(`${issuer}/token`, 'not-a-url', true)).toBe(false);
  });
});
