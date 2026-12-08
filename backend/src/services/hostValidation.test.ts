import { describe, it, expect, vi, beforeEach } from 'vitest';
import { connect, createServer } from 'net';
import { createPinnedLookup, validateHostLiteral, validateHost, resolveForConnection } from './hostValidation.js';
import type { Socket } from 'node:net';

// Mock the dns module so tests never make real network calls.
vi.mock('dns', () => ({
  promises: {
    resolve4: vi.fn().mockResolvedValue([]),
    resolve6: vi.fn().mockResolvedValue([]),
  },
}));

// Pull the mocked fns for per-test control.
const { promises: dns } = vi.mocked(await import('dns'));

beforeEach(() => {
  vi.mocked(dns.resolve4).mockClear();
  vi.mocked(dns.resolve6).mockClear();
  vi.mocked(dns.resolve4).mockResolvedValue([]);
  vi.mocked(dns.resolve6).mockResolvedValue([]);
});

// ── validateHostLiteral ────────────────────────────────────────────────────

describe('validateHostLiteral', () => {
  it('passes a valid public hostname', () => {
    expect(validateHostLiteral('imap.gmail.com')).toBeNull();
  });

  it('passes a valid public IPv4', () => {
    expect(validateHostLiteral('8.8.8.8')).toBeNull();
  });

  it('passes a valid public IPv6', () => {
    expect(validateHostLiteral('2606:4700:4700::1111')).toBeNull();
  });

  it('returns null for null/undefined/empty', () => {
    expect(validateHostLiteral(null)).toBeNull();
    expect(validateHostLiteral(undefined)).toBeNull();
    expect(validateHostLiteral('')).toBeNull();
  });

  // Reserved hostnames
  it.each([
    ['localhost'],
    ['mail.local'],
    ['server.internal'],
    ['host.localhost'],
  ])('blocks reserved hostname %s', host => {
    expect(validateHostLiteral(host)).toMatch(/local/i);
  });

  // Private IPv4 ranges
  it.each([
    ['10.0.0.1'],
    ['10.255.255.255'],
    ['172.16.0.1'],
    ['172.31.255.255'],
    ['192.168.0.1'],
    ['192.168.255.255'],
    ['127.0.0.1'],
    ['127.255.255.255'],
    ['169.254.1.1'],      // link-local / AWS metadata range
    ['100.64.0.1'],       // CGNAT shared
    ['0.0.0.1'],          // 0.x.x.x
    ['240.0.0.1'],        // reserved
    ['255.255.255.255'],
  ])('blocks private IPv4 %s', ip => {
    expect(validateHostLiteral(ip)).toMatch(/private|reserved/i);
  });

  // Private IPv6. Equivalent addresses are written in different notations on purpose:
  // prefix checks must be numeric, not textual.
  it.each([
    ['::1'],                    // loopback, compressed
    ['0:0:0:0:0:0:0:1'],         // loopback, fully expanded
    ['::'],                     // unspecified (connects to the loopback on Linux)
    ['0:0:0:0:0:0:0:0'],         // unspecified, fully expanded
    ['fc00::1'],                // ULA
    ['fd12:3456::1'],           // ULA
    ['fe80::1'],                // link-local
    ['fec0::1'],                // deprecated site-local
    ['ff02::1'],                // multicast
    ['100::1'],                 // discard-only
    ['2001:db8::1'],            // documentation
    ['64:ff9b::7f00:1'],         // NAT64 well-known prefix
    ['::ffff:127.0.0.1'],        // IPv4-mapped loopback, dotted
    ['::ffff:7f00:1'],          // IPv4-mapped loopback, hex
    ['0:0:0:0:0:ffff:7f00:1'],   // IPv4-mapped loopback, expanded
    ['::ffff:192.168.1.1'],     // IPv4-mapped private
    ['::ffff:10.0.0.1'],        // IPv4-mapped private
    ['::ffff:a9fe:a9fe'],       // IPv4-mapped 169.254.169.254 (metadata)
    ['::ffff:8.8.8.8'],         // the whole IPv4-mapped range is rejected
    ['2002:7f00:1::'],          // 6to4 wrapping 127.0.0.1
  ])('blocks private IPv6 %s', ip => {
    expect(validateHostLiteral(ip)).toMatch(/private|reserved/i);
  });

  // Bracket-wrapped IPv6
  it('blocks private IPv6 in bracket notation', () => {
    expect(validateHostLiteral('[::1]')).toMatch(/private|reserved/i);
    expect(validateHostLiteral('[::ffff:7f00:1]')).toMatch(/private|reserved/i);
  });

  it('passes public IPv6 in bracket notation', () => {
    expect(validateHostLiteral('[2606:4700:4700::1111]')).toBeNull();
  });

  it('trims whitespace before checking', () => {
    expect(validateHostLiteral('  localhost  ')).not.toBeNull();
    expect(validateHostLiteral('  8.8.8.8  ')).toBeNull();
  });
});

// ── validateHost (async) ───────────────────────────────────────────────────

describe('validateHost', () => {
  it('passes a hostname whose A records are public', async () => {
    vi.mocked(dns.resolve4).mockResolvedValue(['142.250.80.46']);
    expect(await validateHost('imap.gmail.com')).toBeNull();
  });

  it('blocks a hostname whose A record resolves to a private IP', async () => {
    vi.mocked(dns.resolve4).mockResolvedValue(['192.168.1.100']);
    expect(await validateHost('evil.attacker.com')).toMatch(/private|reserved/i);
  });

  it('blocks a hostname whose AAAA record resolves to a private IP', async () => {
    vi.mocked(dns.resolve6).mockResolvedValue(['fd00::1']);
    expect(await validateHost('evil.attacker.com')).toMatch(/private|reserved/i);
  });

  it('blocks AAAA records written in an equivalent hex notation', async () => {
    vi.mocked(dns.resolve6).mockResolvedValue(['::ffff:7f00:1', '0:0:0:0:0:0:0:1', '::']);
    expect(await validateHost('evil.attacker.com')).toMatch(/private|reserved/i);
  });

  it('passes when DNS resolution fails (connection will fail naturally)', async () => {
    vi.mocked(dns.resolve4).mockRejectedValue(new Error('NXDOMAIN'));
    vi.mocked(dns.resolve6).mockRejectedValue(new Error('NXDOMAIN'));
    expect(await validateHost('nonexistent.invalid')).toBeNull();
  });

  it('skips DNS lookup for a literal public IP', async () => {
    expect(await validateHost('8.8.8.8')).toBeNull();
    expect(dns.resolve4).not.toHaveBeenCalled();
  });

  it('short-circuits on literal check before DNS', async () => {
    expect(await validateHost('192.168.1.1')).toMatch(/private|reserved/i);
    expect(dns.resolve4).not.toHaveBeenCalled();
  });

  it('short-circuits on reserved hostname before DNS', async () => {
    expect(await validateHost('localhost')).not.toBeNull();
    expect(dns.resolve4).not.toHaveBeenCalled();
  });
});

// ── resolveForConnection ───────────────────────────────────────────────────

describe('resolveForConnection', () => {
  it('returns the literal IP with no servername for a public IPv4', async () => {
    const result = await resolveForConnection('8.8.8.8');
    expect(result.host).toBe('8.8.8.8');
    expect(result.servername).toBeNull();
    expect(dns.resolve4).not.toHaveBeenCalled();
  });

  it('returns the literal IP with no servername for a public IPv6', async () => {
    const result = await resolveForConnection('2606:4700:4700::1111');
    expect(result.host).toBe('2606:4700:4700::1111');
    expect(result.servername).toBeNull();
  });

  it('pins the resolved IP and sets servername for a public hostname', async () => {
    vi.mocked(dns.resolve4).mockResolvedValue(['142.250.80.46', '142.250.80.47']);
    const result = await resolveForConnection('imap.gmail.com');
    expect(result.host).toBe('142.250.80.46');
    expect(result.servername).toBe('imap.gmail.com');
    expect(result.addresses).toEqual(['142.250.80.46', '142.250.80.47']);
  });

  it('deduplicates resolved addresses before exposing connection candidates', async () => {
    vi.mocked(dns.resolve4).mockResolvedValue(['142.250.80.46', '142.250.80.46']);
    const result = await resolveForConnection('imap.gmail.com');
    expect(result.addresses).toEqual(['142.250.80.46']);
  });

  it('throws for a hostname that resolves to a private IP', async () => {
    vi.mocked(dns.resolve4).mockResolvedValue(['192.168.1.100']);
    await expect(resolveForConnection('evil.attacker.com')).rejects.toThrow(/private|reserved/i);
  });

  it('throws for a hostname that resolves to a private IPv6', async () => {
    vi.mocked(dns.resolve6).mockResolvedValue(['fd00::1']);
    await expect(resolveForConnection('evil.attacker.com')).rejects.toThrow(/private|reserved/i);
  });

  it('throws for a literal private IP', async () => {
    await expect(resolveForConnection('10.0.0.1')).rejects.toThrow(/private|reserved/i);
    expect(dns.resolve4).not.toHaveBeenCalled();
  });

  it('throws for a reserved hostname', async () => {
    await expect(resolveForConnection('localhost')).rejects.toThrow();
    expect(dns.resolve4).not.toHaveBeenCalled();
  });

  it('fails closed when DNS resolution fails (NXDOMAIN)', async () => {
    vi.mocked(dns.resolve4).mockRejectedValue(new Error('NXDOMAIN'));
    vi.mocked(dns.resolve6).mockRejectedValue(new Error('NXDOMAIN'));
    await expect(resolveForConnection('nonexistent.invalid')).rejects.toThrow(/resolve/i);
  });

  it('fails closed when DNS returns no addresses', async () => {
    await expect(resolveForConnection('empty.example.com')).rejects.toThrow(/resolve/i);
  });

  it('trims whitespace from the hostname', async () => {
    vi.mocked(dns.resolve4).mockResolvedValue(['142.250.80.46']);
    const result = await resolveForConnection('  imap.gmail.com  ');
    expect(result.servername).toBe('imap.gmail.com');
  });
});

describe('createPinnedLookup', () => {
  it('returns every prevalidated address when Node requests all candidates', async () => {
    const lookup = createPinnedLookup(['203.0.113.1', '2001:db8::1']);
    const result = await new Promise((resolve, reject) => {
      lookup('mail.example.com', { all: true }, (err, addresses) => err ? reject(err) : resolve(addresses));
    });
    expect(result).toEqual([
      { address: '203.0.113.1', family: 4 },
      { address: '2001:db8::1', family: 6 },
    ]);
  });

  it('never performs another DNS lookup and respects a requested family', async () => {
    const lookup = createPinnedLookup(['203.0.113.1', '2001:db8::1']);
    const result = await new Promise((resolve, reject) => {
      lookup('changed.example.com', { family: 6 }, (err, address, family) => {
        if (err) reject(err); else resolve({ address, family });
      });
    });
    expect(result).toEqual({ address: '2001:db8::1', family: 6 });
  });

  it('lets Node connect to the next same-family candidate', async () => {
    const server = createServer(socket => socket.end());
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        throw new Error('Expected the test server to listen on a TCP port');
      }

      const socket: Socket = await new Promise((resolve, reject) => {
        const options: import('node:net').TcpNetConnectOpts = {
          host: 'mail.example.com',
          port: address.port,
          lookup: (hostname, lookupOptions, callback) => {
            const pinnedLookup = createPinnedLookup(['127.0.0.2', '127.0.0.1']);
            pinnedLookup(hostname, lookupOptions, (error, resolvedAddress, family) => {
              if (resolvedAddress === undefined) {
                throw new Error('Pinned lookup returned no address');
              }
              callback(error, resolvedAddress, family);
            });
          },
          autoSelectFamily: true,
          autoSelectFamilyAttemptTimeout: 10,
        };
        const candidate = connect(options, () => resolve(candidate));
        candidate.setTimeout(2000, () => {
          candidate.destroy();
          reject(new Error('Multi-address connection timed out'));
        });
        candidate.once('error', reject);
      });
      expect(socket.remoteAddress).toBe('127.0.0.1');
      socket.destroy();
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });
});

// ── allowPrivate option ────────────────────────────────────────────────────

describe('allowPrivate option', () => {
  it('validateHostLiteral passes private IPv4 when allowPrivate is true', () => {
    expect(validateHostLiteral('127.0.0.1', { allowPrivate: true })).toBeNull();
    expect(validateHostLiteral('192.168.1.1', { allowPrivate: true })).toBeNull();
    expect(validateHostLiteral('10.0.0.1', { allowPrivate: true })).toBeNull();
  });

  it('validateHostLiteral passes localhost when allowPrivate is true', () => {
    expect(validateHostLiteral('localhost', { allowPrivate: true })).toBeNull();
    expect(validateHostLiteral('mail.local', { allowPrivate: true })).toBeNull();
  });

  it('validateHostLiteral still blocks private hosts when allowPrivate is false (default)', () => {
    expect(validateHostLiteral('127.0.0.1')).not.toBeNull();
    expect(validateHostLiteral('localhost')).not.toBeNull();
  });

  it('validateHost passes private IPv4 when allowPrivate is true', async () => {
    expect(await validateHost('192.168.1.1', { allowPrivate: true })).toBeNull();
  });

  it('validateHost passes a hostname resolving to a private IP when allowPrivate is true', async () => {
    vi.mocked(dns.resolve4).mockResolvedValue(['192.168.1.100']);
    expect(await validateHost('protonmail.local', { allowPrivate: true })).toBeNull();
  });

  it('resolveForConnection does not throw for localhost when allowPrivate is true', async () => {
    await expect(resolveForConnection('localhost', { allowPrivate: true })).resolves.toBeDefined();
  });

  it('resolveForConnection does not throw for a private IPv4 when allowPrivate is true', async () => {
    const result = await resolveForConnection('127.0.0.1', { allowPrivate: true });
    expect(result.host).toBe('127.0.0.1');
    expect(result.servername).toBeNull();
  });

  it('resolveForConnection does not throw for a hostname resolving to private IP when allowPrivate is true', async () => {
    vi.mocked(dns.resolve4).mockResolvedValue(['192.168.1.100']);
    const result = await resolveForConnection('bridge.local', { allowPrivate: true });
    expect(result.host).toBe('192.168.1.100');
  });
});
