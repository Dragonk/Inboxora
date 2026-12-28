import assert from 'node:assert/strict';
import test from 'node:test';
import {
  catchAllDomainsForSave,
  composeSenderRequest,
  resolveComposeSender,
  resolveComposeSenderValue,
} from '../utils/catchAllSenders.ts';

const accounts = [
  { id: 'enabled', catch_all_domains: ['catch.example.com', 'sub.catch.example.com'] },
  { id: 'disabled', catch_all_domains: [] },
] as const;

test('compose sender resolution submits the normalized custom catch-all address', () => {
  assert.deepEqual(composeSenderRequest('catchall:Shop@Catch.example.com:enabled', accounts), {
    accountId: 'enabled',
    fromAddress: 'shop@catch.example.com',
  });
  assert.deepEqual(resolveComposeSenderValue('catchall:Shop@Catch.example.com:enabled'), {
    accountId: 'enabled', aliasId: null, fromAddress: 'Shop@Catch.example.com',
  });
  assert.equal(resolveComposeSender('catchall:Shop@Catch.example.com:enabled', accounts).fromAddress, 'shop@catch.example.com');
  assert.equal(resolveComposeSender('catchall:Shop@Catch.example.com:enabled', accounts).showCustomInput, true);
});

test('compose validation rejects malformed, disallowed and alias-conflicting selections', () => {
  const invalid = resolveComposeSender('catchall:Shop <shop@catch.example.com>:enabled', accounts);
  assert.equal(invalid.validationError, 'invalid');
  assert.equal(invalid.fromAddress, null);
  assert.deepEqual(composeSenderRequest('catchall:Shop <shop@catch.example.com>:enabled', accounts), { accountId: 'enabled' });

  const disallowed = resolveComposeSender('catchall:shop@other.example:enabled', accounts);
  assert.equal(disallowed.validationError, 'domain');
  assert.equal(disallowed.fromAddress, null);

  const disabledCustom = resolveComposeSender('catchall:shop@catch.example.com:disabled', accounts);
  assert.equal(disabledCustom.validationError, 'domain');
  assert.equal(disabledCustom.showCustomInput, true);

  const alias = resolveComposeSenderValue('alias:alias-id:enabled');
  assert.deepEqual(alias, { accountId: 'enabled', aliasId: 'alias-id', fromAddress: null });
  assert.deepEqual(composeSenderRequest('alias:alias-id:enabled', accounts), { accountId: 'enabled', aliasId: 'alias-id' });
});

test('account settings persist parsed catch-all domains only while enabled', () => {
  assert.deepEqual(catchAllDomainsForSave(true, ' Example.COM, sub.example.com; example.com '), {
    domains: ['example.com', 'sub.example.com'],
  });
  assert.deepEqual(catchAllDomainsForSave(true, 'example.com'), { domains: ['example.com'] });
  assert.deepEqual(catchAllDomainsForSave(true, '*.example.com'), { error: 'invalid' });
  assert.deepEqual(catchAllDomainsForSave(true, '   '), { error: 'invalid' });
  assert.deepEqual(catchAllDomainsForSave(true, Array(51).fill('example.com').join(',')), { error: 'tooMany' });
  assert.deepEqual(catchAllDomainsForSave(false, '*.example.com'), { domains: [] });
});
