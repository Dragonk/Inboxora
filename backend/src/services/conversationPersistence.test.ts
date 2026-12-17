import { describe, expect, it, vi } from 'vitest';
import type { PoolClient } from 'pg';
import { conversationSerializeKey, hasNativeProviderIdentity, reassignProviderThreadMappings } from './conversationPersistence.js';

describe('provider message identity is transport-specific', () => {
  it('only treats the native transports as owning a per-mailbox provider identity', () => {
    expect(hasNativeProviderIdentity('gmail_api')).toBe(true);
    expect(hasNativeProviderIdentity('microsoft_graph')).toBe(true);
    // Gmail over IMAP repeats X-GM-MSGID for every folder/label copy, and a
    // plain IMAP mailbox has no provider identity at all.
    expect(hasNativeProviderIdentity('imap_smtp')).toBe(false);
    expect(hasNativeProviderIdentity(null)).toBe(false);
    expect(hasNativeProviderIdentity(undefined)).toBe(false);
  });

  it('normalizes UUID case so deletion and projection take the same advisory lock', () => {
    const userId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    // Both ids carry hex letters, so uppercasing really changes the string.
    const accountId = 'abcdef01-2345-6789-abcd-ef0123456789';
    expect(conversationSerializeKey(userId.toUpperCase(), accountId))
      .toBe(conversationSerializeKey(userId, accountId));
    expect(conversationSerializeKey(userId, accountId.toUpperCase()))
      .toBe(conversationSerializeKey(userId, accountId));
  });
});

describe('provider thread mappings follow an automatic conversation merge', () => {
  it('re-points the mappings of every merged conversation at the survivor', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 2 });
    await reassignProviderThreadMappings({ query } as unknown as PoolClient, {
      userId: 'user-1',
      accountId: 'account-1',
      fromConversationIds: ['conv-1', 'conv-1', null, undefined, 'conv-2'],
      toConversationId: 'conv-survivor',
    });
    expect(query).toHaveBeenCalledTimes(1);
    expect(String(query.mock.calls[0][0])).toContain('UPDATE provider_thread_mappings');
    expect(query.mock.calls[0][1]).toEqual(['conv-survivor', 'user-1', 'account-1', ['conv-1', 'conv-2']]);
  });

  it('drops a stale mapping when no conversation survives', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 1 });
    await reassignProviderThreadMappings({ query } as unknown as PoolClient, {
      userId: 'user-1',
      accountId: 'account-1',
      fromConversationIds: ['conv-1'],
      toConversationId: null,
    });
    expect(String(query.mock.calls[0][0])).toContain('DELETE FROM provider_thread_mappings');
    expect(query.mock.calls[0][1]).toEqual(['user-1', 'account-1', ['conv-1']]);
  });

  it('does nothing when there is no source conversation', async () => {
    const query = vi.fn();
    await reassignProviderThreadMappings({ query } as unknown as PoolClient, {
      userId: 'user-1',
      accountId: 'account-1',
      fromConversationIds: [null, undefined],
      toConversationId: 'conv-survivor',
    });
    expect(query).not.toHaveBeenCalled();
  });
});
