import { describe, expect, it } from 'vitest';
import {
  allowedCatchAllDomains,
  normalizeCatchAllDomains,
  normalizeCatchAllSenderAddress,
} from './accountCatchAllDomains.js';

describe('catch-all domain normalization', () => {
  it('normalizes, deduplicates and retains order', () => {
    expect(normalizeCatchAllDomains([' Example.COM ', 'sub.example.com', 'example.com']))
      .toEqual(['example.com', 'sub.example.com']);
    expect(normalizeCatchAllDomains([])).toEqual([]);
  });

  it.each([
    null, '', 'example.com', {}, 42, true,
    ['@example.com'], ['*@example.com'], ['*.example.com'], ['https://example.com'],
    ['example.com/path'], ['example'], ['localhost'], ['-example.com'], ['example-.com'],
    ['example..com'], ['example.com.'], ['example.com:25'], ['exa mple.com'],
    ['a'.repeat(64) + '.com'],
    Array(51).fill('example.com'),
    ...['\r', '\n', '\0', '\t', '\x01', '\x1f', '\x7f', '\u2028', '\u200b'].map(c => [`${c}example.com`]),
  ])('rejects invalid domain input %#: %j', value => {
    expect(normalizeCatchAllDomains(value)).toEqual({ error: expect.any(String) });
  });

  it('keeps only defensively valid account domains', () => {
    expect(allowedCatchAllDomains({ catch_all_domains: ['Example.test', 'bad', 'example.test'] }))
      .toEqual(['example.test']);
    expect(allowedCatchAllDomains({})).toEqual([]);
  });
});

describe('catch-all sender address validation', () => {
  it('normalizes a bare address on an allowed exact domain', () => {
    expect(normalizeCatchAllSenderAddress(' Shop-A@Example.COM ', ['example.com'])).toBe('shop-a@example.com');
  });

  it.each(['shop-a@sub.example.com', 'shop-a@other.com', 'shop-a@example.com.evil.test', 'mail@example.com.'])(
    'rejects a domain outside the configured list: %s', address => {
      expect(normalizeCatchAllSenderAddress(address, ['example.com'])).toEqual({ error: expect.any(String) });
    },
  );

  it.each([
    'Name <shop@example.com>', '<shop@example.com>', 'shop@example.com, other@example.com',
    'shop@example.com\r\nBcc: hidden@example.test', 'shop@example.com\n', 'shop@example.com\0',
    '*@example.com', 'shop*@example.com', 'shop?@example.com',
    'a b@example.com', 'a..b@example.com', '@example.com', 'shop@', 'shop@@example.com',
    'a'.repeat(65) + '@example.com', 'shop@' + 'b'.repeat(64) + '.com',
    'a@' + ['b'.repeat(63), 'c'.repeat(63), 'd'.repeat(63), 'e'.repeat(62)].join('.'),
    'a'.repeat(250) + '@example.com',
    '', '   ', 42, null, {},
  ])('rejects malformed or unsafe address %j', address => {
    expect(normalizeCatchAllSenderAddress(address, ['example.com'])).toEqual({ error: expect.any(String) });
  });

  it('fails closed when catch-all is not configured', () => {
    expect(normalizeCatchAllSenderAddress('shop@example.com', [])).toEqual({ error: expect.any(String) });
  });
});
