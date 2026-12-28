import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  allowedCatchAllDomains,
  normalizeCatchAllDomain,
  parseCatchAllDomainsInput,
  validateCatchAllSenderAddress,
} from './catchAllSenders.ts';

describe('catch-all domain settings input', () => {
  it('normalizes, deduplicates and preserves order', () => {
    assert.deepEqual(parseCatchAllDomainsInput(' Example.COM, sub.example.com; example.com\n'), {
      domains: ['example.com', 'sub.example.com'],
    });
    assert.deepEqual(parseCatchAllDomainsInput('   '), { domains: [] });
  });

  it('rejects invalid domain input', () => {
    for (const value of [
      '@example.com', '*@example.com', '*.example.com', 'https://example.com',
      'example.com/path', 'example', 'localhost', '-example.com', 'example-.com',
      'example..com', 'example.com.', 'example.com:25', 'a'.repeat(64) + '.com',
      'example.com\u0000', 'exa\u200bmple.com',
    ]) {
      assert.equal(normalizeCatchAllDomain(value), null, value);
      assert.deepEqual(parseCatchAllDomainsInput(value), { error: 'invalid' }, value);
    }
  });

  it('rejects more than fifty domains and nulls non-array account values', () => {
    assert.deepEqual(parseCatchAllDomainsInput(Array(51).fill('example.com').join(',')), { error: 'tooMany' });
    assert.deepEqual(allowedCatchAllDomains({ catch_all_domains: ['Example.test', 'bad', 'example.test'] }), ['example.test']);
    assert.deepEqual(allowedCatchAllDomains({ catch_all_domains: 'example.test' }), []);
    assert.deepEqual(allowedCatchAllDomains(null), []);
  });
});

describe('catch-all sender address validation', () => {
  it('normalizes a bare address on an allowed exact domain', () => {
    assert.deepEqual(validateCatchAllSenderAddress(' Shop-A@Example.COM ', ['example.com']), { address: 'shop-a@example.com' });
  });

  it('rejects domains outside the configured list or when catch-all is disabled', () => {
    assert.deepEqual(validateCatchAllSenderAddress('shop@sub.example.com', ['example.com']), { error: 'domain' });
    assert.deepEqual(validateCatchAllSenderAddress('shop@example.com.evil.test', ['example.com']), { error: 'domain' });
    assert.deepEqual(validateCatchAllSenderAddress('shop@example.com', []), { error: 'domain' });
  });

  it('rejects malformed or unsafe addresses', () => {
    for (const address of [
      'Name <shop@example.com>', '<shop@example.com>', 'shop@example.com, other@example.com',
      'shop@example.com\r\nBcc: hidden@example.test', 'shop@example.com\n', 'shop@example.com\0',
      '*@example.com', 'shop*@example.com', 'shop?@example.com',
      'a b@example.com', 'a..b@example.com', '@example.com', 'shop@', 'shop@@example.com',
      'a'.repeat(65) + '@example.com', 'shop@' + 'b'.repeat(64) + '.com',
      'a@' + ['b'.repeat(63), 'c'.repeat(63), 'd'.repeat(63), 'e'.repeat(62)].join('.'),
      'a'.repeat(250) + '@example.com', '', '   ', 42, null, {},
    ]) {
      assert.deepEqual(validateCatchAllSenderAddress(address, ['example.com']), { error: 'invalid' }, String(address));
    }
  });
});
