import { isIPv4, isIPv6 } from 'net';
import { promises as dnsPromises } from 'dns';

function ipv4ToLong(ip: string): number {
  const parts = ip.split('.').map(Number);
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function inCidr(ip: string, base: string, bits: number): boolean {
  const mask = bits === 0 ? 0 : ((~0 << (32 - bits)) >>> 0);
  return (ipv4ToLong(ip) & mask) === (ipv4ToLong(base) & mask);
}

function isPrivateIPv4(ip: string): boolean {
  return (
    inCidr(ip, '0.0.0.0', 8)      ||  // 0.x.x.x
    inCidr(ip, '10.0.0.0', 8)     ||  // private
    inCidr(ip, '100.64.0.0', 10)  ||  // CGNAT shared
    inCidr(ip, '127.0.0.0', 8)    ||  // loopback
    inCidr(ip, '169.254.0.0', 16) ||  // link-local (AWS metadata)
    inCidr(ip, '172.16.0.0', 12)  ||  // private
    inCidr(ip, '192.0.0.0', 24)   ||  // IETF protocol assignments
    inCidr(ip, '192.168.0.0', 16) ||  // private
    inCidr(ip, '198.18.0.0', 15)  ||  // benchmarking
    inCidr(ip, '240.0.0.0', 4)    ||  // reserved
    ip === '255.255.255.255'
  );
}

// Parses an IPv6 address into its 128-bit numeric value. Textual prefix matching is
// unsafe because the same address has many equivalent spellings (::1 vs
// 0:0:0:0:0:0:0:1, ::ffff:127.0.0.1 vs ::ffff:7f00:1), so every range check below works
// on the parsed value instead of the string.
function ipv6ToBigInt(ip: string): bigint | null {
  const zoneIndex = ip.indexOf('%');
  const address = zoneIndex === -1 ? ip : ip.slice(0, zoneIndex);
  if (!isIPv6(address)) return null;

  const groupsOf = (part: string): number[] => {
    if (!part) return [];
    return part.split(':').flatMap(group => {
      if (!group.includes('.')) return [parseInt(group, 16)];
      const octets = group.split('.').map(Number);
      return [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]];
    });
  };

  const [headPart, tailPart] = address.split('::');
  const head = groupsOf(headPart);
  const tail = tailPart === undefined ? [] : groupsOf(tailPart);
  const groups = tailPart === undefined
    ? head
    : [...head, ...Array<number>(8 - head.length - tail.length).fill(0), ...tail];
  if (groups.length !== 8) return null;

  return groups.reduce((value, group) => (value << 16n) | BigInt(group), 0n);
}

function inIPv6Cidr(value: bigint, base: string, bits: number): boolean {
  const baseValue = ipv6ToBigInt(base);
  if (baseValue === null) return false;
  const shift = BigInt(128 - bits);
  return (value >> shift) === (baseValue >> shift);
}

function isPrivateIPv6(ip: string): boolean {
  const value = ipv6ToBigInt(ip);
  if (value === null) return false;

  // IPv4-compatible ::/96 (deprecated) covers the unspecified address (::) and
  // loopback (::1), including any expanded spelling of them.
  if (inIPv6Cidr(value, '::', 96)) return true;
  // IPv4-mapped ::ffff:0:0/96 in full: every embedded IPv4 address, whatever its
  // notation, because the mapped form can reach the embedded target on dual-stack hosts.
  if (inIPv6Cidr(value, '::ffff:0:0', 96)) return true;
  // NAT64 well-known prefix 64:ff9b::/96 embeds an arbitrary IPv4 address.
  if (inIPv6Cidr(value, '64:ff9b::', 96)) return true;
  // Discard-only 100::/64.
  if (inIPv6Cidr(value, '100::', 64)) return true;
  // Unique local addresses (fc00::/7).
  if (inIPv6Cidr(value, 'fc00::', 7)) return true;
  // Link-local (fe80::/10) and deprecated site-local (fec0::/10).
  if (inIPv6Cidr(value, 'fe80::', 10) || inIPv6Cidr(value, 'fec0::', 10)) return true;
  // Multicast (ff00::/8).
  if (inIPv6Cidr(value, 'ff00::', 8)) return true;
  // Documentation prefix (2001:db8::/32).
  if (inIPv6Cidr(value, '2001:db8::', 32)) return true;
  // Teredo (2001:0000::/32) — reject the entire prefix; Teredo tunnels UDP through NAT
  // and can reach private ranges via the embedded server/client address fields.
  if (inIPv6Cidr(value, '2001::', 32)) return true;
  // 6to4 (2002::/16) embeds an IPv4 address in bits 16-47, e.g. 2002:7f00:1:: wraps
  // 127.0.0.1; reject when the embedded address is private/reserved.
  if (inIPv6Cidr(value, '2002::', 16)) {
    const embedded = Number((value >> 80n) & 0xffffffffn);
    const ipv4 = `${embedded >>> 24}.${(embedded >>> 16) & 0xff}.${(embedded >>> 8) & 0xff}.${embedded & 0xff}`;
    if (isPrivateIPv4(ipv4)) return true;
  }
  return false;
}

// Synchronous check: literal IPs and reserved hostnames.
export function validateHostLiteral(host: unknown, { allowPrivate = false }: { allowPrivate?: boolean } = {}): string | null {
  if (!host || typeof host !== 'string') return null;
  if (allowPrivate) return null;
  const h = host.trim().toLowerCase();
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.localhost') || h.endsWith('.internal')) {
    return 'Host cannot be a local address';
  }
  const bare = h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h;
  if (isIPv4(bare) && isPrivateIPv4(bare)) return 'Host cannot be a private or reserved IP address';
  if (isIPv6(bare) && isPrivateIPv6(bare)) return 'Host cannot be a private or reserved IP address';
  return null;
}

// Async check: resolve A/AAAA records and reject any that are private/reserved.
// Prevents SSRF via controlled hostnames that resolve to internal addresses.
export async function validateHost(host: string, { allowPrivate = false }: { allowPrivate?: boolean } = {}): Promise<string | null> {
  const literalErr = validateHostLiteral(host, { allowPrivate });
  if (literalErr) return literalErr;

  const h = host.trim().toLowerCase();
  const bare = h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h;

  // Already a literal IP — validated above.
  if (isIPv4(bare) || isIPv6(bare)) return null;

  // Resolve A and AAAA records. Ignore DNS errors — if the host can't be resolved,
  // the IMAP/SMTP connection will fail naturally; the concern is hosts that DO resolve
  // to private ranges.
  const [v4, v6] = await Promise.all([
    dnsPromises.resolve4(bare).catch(() => []),
    dnsPromises.resolve6(bare).catch(() => []),
  ]);

  if (!allowPrivate) {
    for (const addr of [...v4, ...v6]) {
      if (isIPv4(addr) && isPrivateIPv4(addr)) return 'Host resolves to a private or reserved IP address';
      if (isIPv6(addr) && isPrivateIPv6(addr)) return 'Host resolves to a private or reserved IP address';
    }
  }

  return null;
}

interface PinnedLookupOptions {
  family?: number | string;
  all?: boolean;
}

type PinnedLookupCallback = (
  err: NodeJS.ErrnoException | null,
  address?: string | Array<{ address: string; family: number }>,
  family?: number,
) => void;

type PinnedLookup = (
  hostname: string,
  options: PinnedLookupOptions | PinnedLookupCallback,
  callback?: PinnedLookupCallback,
) => void;

export function createPinnedLookup(addresses: string[]): PinnedLookup {
  const candidates = addresses.map(address => ({
    address,
    family: isIPv4(address) ? 4 : 6,
  }));

  return (_hostname: string, options: PinnedLookupOptions | PinnedLookupCallback, callback?: PinnedLookupCallback) => {
    let cb = callback;
    let opts: PinnedLookupOptions = {};
    if (typeof options === 'function') {
      cb = options;
    } else if (options) {
      opts = options;
    }
    const family = Number(opts.family) || 0;
    const eligible = family ? candidates.filter(candidate => candidate.family === family) : candidates;
    if (!eligible.length) {
      const err: NodeJS.ErrnoException = new Error('No validated address matches the requested family');
      err.code = 'ENOTFOUND';
      return cb?.(err);
    }
    if (opts.all) return cb?.(null, eligible.map(candidate => ({ ...candidate })));
    cb?.(null, eligible[0].address, eligible[0].family);
  };
}

// Resolves a hostname to public IPs for use as the only permitted connection targets,
// closing the DNS rebinding TOCTOU window between validation and the real connect.
//
// `host` remains the first IP for callers that cannot use multi-address fallback. `lookup`
// exposes the complete validated set without performing DNS again, while `servername`
// preserves the original hostname for TLS SNI and certificate verification.
//
// Throws if the host is a reserved/private literal or if DNS resolves to a private range.
// Pass { allowPrivate: true } to skip all private/local checks (for self-hosted servers).
export interface ResolvedConnectionInfo {
  host: string;
  servername: string | null;
  addresses?: string[];
  lookup?: PinnedLookup;
}

export async function resolveForConnection(hostname: unknown, { allowPrivate = false }: { allowPrivate?: boolean } = {}): Promise<ResolvedConnectionInfo> {
  const literalErr = validateHostLiteral(hostname, { allowPrivate });
  if (literalErr) throw new Error(literalErr);

  if (typeof hostname !== 'string') throw new TypeError('Host must be a string');

  const h = hostname.trim();
  const bare = h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h.toLowerCase();

  // Already a literal IP — validated above, no DNS resolution needed.
  if (isIPv4(bare) || isIPv6(bare)) return { host: h, servername: null };

  const [v4, v6] = await Promise.all([
    dnsPromises.resolve4(bare).catch(() => []),
    dnsPromises.resolve6(bare).catch(() => []),
  ]);

  if (!allowPrivate) {
    for (const addr of [...v4, ...v6]) {
      if (isIPv4(addr) && isPrivateIPv4(addr)) throw new Error('Host resolves to a private or reserved IP address');
      if (isIPv6(addr) && isPrivateIPv6(addr)) throw new Error('Host resolves to a private or reserved IP address');
    }
  }

  const all = [...new Set([...v4, ...v6])];
  if (!all.length) {
    // Fail closed: returning the hostname without a pinned lookup would hand the
    // connection layer an unvalidated target and reopen the DNS rebinding window.
    // The one exception is an explicit allowPrivate connection (self-hosted server):
    // there the hostname may only be resolvable through the system resolver
    // (/etc/hosts, search domains) and there is no SSRF boundary to protect.
    if (allowPrivate) return { host: h, servername: null };
    throw new Error('Host did not resolve to any address');
  }

  // Expose only prevalidated addresses to the connection layer. No later DNS query can
  // substitute an unvalidated target, and TLS still authenticates the original hostname.
  return {
    host: all[0],
    servername: h,
    addresses: all,
    lookup: createPinnedLookup(all),
  };
}
