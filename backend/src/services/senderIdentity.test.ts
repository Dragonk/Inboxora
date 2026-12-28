import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./db.js', () => ({ query: vi.fn() }));
const { query } = vi.mocked(await import('./db.js'));
import { resolveSenderIdentity } from './senderIdentity.js';
import type { EmailAccountRow } from './imapManager.js';

const account = { id: 'account-a', name: 'Main', sender_name: 'Main Sender', email_address: 'main@example.test', signature: '<p>main</p>' } as EmailAccountRow;

beforeEach(() => query.mockReset());

describe('resolveSenderIdentity', () => {
  it('uses the account identity when no alias was selected', async () => {
    await expect(resolveSenderIdentity(account)).resolves.toMatchObject({ aliasId: null, fromEmail: 'main@example.test', fromSignature: '<p>main</p>' });
    expect(query).not.toHaveBeenCalled();
  });

  it('uses a scoped alias and inherits only its null signature', async () => {
    query.mockResolvedValueOnce({ rows: [{ name: 'Alias', email: 'alias@example.test', reply_to: 'reply@example.test', signature: null }] });
    await expect(resolveSenderIdentity(account, 'alias-a')).resolves.toMatchObject({ aliasId: 'alias-a', fromEmail: 'alias@example.test', fromReplyTo: 'reply@example.test', fromSignature: '<p>main</p>' });
    expect(query).toHaveBeenCalledWith(expect.stringContaining('account_id = $2'), ['alias-a', 'account-a']);
  });

  it('rejects a missing or foreign alias instead of falling back', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    await expect(resolveSenderIdentity(account, 'alias-other')).rejects.toMatchObject({ status: 409 });
  });

  it('uses a normalized ad-hoc address only when its domain is enabled', async () => {
    const catchAll = { ...account, catch_all_domains: ['example.com'] } as EmailAccountRow;
    await expect(resolveSenderIdentity(catchAll, null, ' Shop-A@Example.COM ')).resolves.toMatchObject({
      aliasId: null, fromAddress: 'shop-a@example.com', fromEmail: 'shop-a@example.com',
      fromName: 'Main Sender', fromSignature: '<p>main</p>', fromReplyTo: null,
    });
    expect(query).not.toHaveBeenCalled();
  });

  it('rejects catch-all addresses when the account is disabled, outside its domains or malformed', async () => {
    await expect(resolveSenderIdentity(account, null, 'shop@example.test')).rejects.toMatchObject({ status: 400 });
    const catchAll = { ...account, catch_all_domains: ['example.com'] } as EmailAccountRow;
    await expect(resolveSenderIdentity(catchAll, null, 'shop@other.test')).rejects.toMatchObject({ status: 400, code: 'CATCH_ALL_SENDER_NOT_ALLOWED' });
    await expect(resolveSenderIdentity(catchAll, null, 'Shop <shop@example.com>')).rejects.toMatchObject({ status: 400 });
    await expect(resolveSenderIdentity(catchAll, null, 'shop@example.com\r\nBcc: x@y.test')).rejects.toMatchObject({ status: 400 });
    await expect(resolveSenderIdentity(catchAll, null, 42 as unknown as string)).rejects.toMatchObject({ status: 400 });
  });

  it('rejects an ambiguous alias plus custom address selection', async () => {
    const catchAll = { ...account, catch_all_domains: ['example.com'] } as EmailAccountRow;
    await expect(resolveSenderIdentity(catchAll, 'alias-a', 'shop@example.com')).rejects.toMatchObject({ status: 400, code: 'SENDER_IDENTITY_CONFLICT' });
    expect(query).not.toHaveBeenCalled();
  });

  it('keeps configured alias resolution ahead of catch-all configuration when an alias is selected', async () => {
    const catchAll = { ...account, catch_all_domains: ['example.com'] } as EmailAccountRow;
    query.mockResolvedValueOnce({ rows: [{ name: 'Alias', email: 'alias@example.com', reply_to: null, signature: null }] });
    await expect(resolveSenderIdentity(catchAll, 'alias-a')).resolves.toMatchObject({
      aliasId: 'alias-a', fromAddress: null, fromEmail: 'alias@example.com',
    });
  });
});
