import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./db.js', () => ({
  withTransaction: vi.fn(),
}));
vi.mock('./conversationOverridePolicy.js', () => ({
  resolveConversationAlias: vi.fn(async (_client, { conversationId }) => conversationId),
}));
vi.mock('../utils/mailUtils.js', () => ({
  adjustFolderCounts: vi.fn(),
}));
vi.mock('./conversationPersistence.js', () => ({
  conversationSerializeKey: (userId: string, accountId: string) => `inboxora:conversation:${userId}:${accountId}`,
}));
vi.mock('./providerOperations.js', () => ({
  completeOperation: vi.fn(async (client: { query: (sql: string, params?: unknown[]) => Promise<unknown> }, input: { operationId: string; status: string }) => {
    await client.query('UPDATE provider_operations SET status = $4 WHERE id = $1', [input.operationId, null, null, input.status]);
    return true;
  }),
}));

import { COPY_SCOPES, MAX_BULK_CONVERSATION_ITEMS, applyBulkConversationAction, applyConversationAction } from './conversationActions.js';
import { withTransaction as __mock_withTransaction } from './db.js';
import { mockPoolClient } from '../test/poolClient.js';

const withTransaction = vi.mocked(__mock_withTransaction);

type Call = { sql: string; params: unknown[] };

const copyRow = {
  id: 'copy-1', account_id: 'account-1', logical_message_id: 'logical-1',
  conversation_id: 'conversation-1', folder: 'INBOX', uid: 7, is_read: false,
};

function fakeClient(log: Call[], overrides: { claimInsert?: unknown[]; existingClaim?: unknown[] } = {}) {
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    log.push({ sql, params });
    if (sql.includes('pg_try_advisory_xact_lock')) return { rows: [{ locked: true }] };
    if (sql.includes('INSERT INTO provider_operations')) return { rows: overrides.claimInsert ?? [{ id: 'claim-1', claim_token: 'token-1', generation: '1' }] };
    if (sql.includes('SELECT id, claim_token, generation, status FROM provider_operations')) return { rows: [{ id: 'claim-1', claim_token: 'token-1', generation: '1', status: 'in_flight' }] };
    if (sql.includes("resource_type = 'message' AND resource_id")) return { rows: overrides.existingClaim ?? [] };
    if (sql.includes('SELECT id FROM conversations')) return { rows: [{ id: 'conversation-1' }] };
    if (sql.includes('SELECT id, account_id FROM conversations')) return { rows: [{ id: 'conversation-1', account_id: 'account-1' }] };
    if (sql.includes('SELECT account_id FROM conversations')) return { rows: [{ account_id: 'account-1' }] };
    if (sql.includes('SELECT m.id, m.account_id, m.logical_message_id, m.conversation_id')) return { rows: [copyRow] };
    if (sql.includes('SELECT m.id, m.account_id, m.conversation_id, m.folder')) return { rows: [copyRow] };
    if (sql.includes('SELECT path, special_use FROM folders')) return { rows: [{ path: 'Archive', special_use: '\\Archive' }] };
    if (sql.includes('SELECT * FROM email_accounts')) return { rows: [{ id: 'account-1', user_id: 'user-1' }] };
    if (sql.includes('UPDATE messages AS m SET folder = $1')) return { rows: [{ id: 'copy-1', folder: 'Archive' }], rowCount: 1 };
    if (sql.includes('UPDATE conversations c SET')) return { rows: [], rowCount: 1 };
    if (sql.includes('UPDATE messages SET is_read')) return { rows: [{ id: 'copy-1', is_read: false }], rowCount: 1 };
    if (sql.includes('UPDATE messages SET is_starred')) return { rows: [{ id: 'copy-1', is_starred: true }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  });
  return mockPoolClient({ query, calls: log });
}

function providerManager() {
  return {
    bulkMoveMessages: vi.fn().mockResolvedValue({ succeeded: [7], failed: [], uidMap: new Map([[7, 99]]) }),
    syncFolderOnDemand: vi.fn().mockResolvedValue(undefined),
    broadcast: vi.fn(),
  };
}

describe('conversation copy-aware actions', () => {
  beforeEach(() => withTransaction.mockReset());
  afterEach(() => vi.useRealTimers());


  it('exposes exactly the four explicit copy scopes', () => {
    expect([...COPY_SCOPES]).toEqual([
      'THIS_COPY',
      'ALL_COPIES_OF_LOGICAL_MESSAGE',
      'COPIES_ON_THIS_ACCOUNT',
      'WHOLE_CONVERSATION',
    ]);
  });

  it('passes selected copy and scope through to a transactional read action', async () => {
    const client = fakeClient([]);
    withTransaction.mockImplementationOnce(async fn => fn(client));
    const result = await applyConversationAction({
      userId: 'user-1', conversationId: 'conversation-1', copyId: 'copy-1',
      scope: 'THIS_COPY', action: 'read', isRead: false,
    });
    expect(result).toMatchObject({ ok: true, action: 'read', scope: 'THIS_COPY', affectedCount: 1, selectedCopyId: 'copy-1' });
    expect(client.calls.some(call => call.sql.includes('UPDATE messages SET is_read'))).toBe(true);
  });

  it('broadcasts a physical message flag update after a conversation read action', async () => {
    const client = fakeClient([]);
    const imapManager = { broadcast: vi.fn() };
    withTransaction.mockImplementationOnce(async fn => fn(client));

    await applyConversationAction({
      userId: 'user-1', conversationId: 'conversation-1', copyId: 'copy-1',
      scope: 'THIS_COPY', action: 'read', isRead: false, imapManager,
    });

    expect(imapManager.broadcast).toHaveBeenCalledWith({
      type: 'message_flags',
      accountId: 'account-1',
      changes: [{ id: 'copy-1', is_read: false }],
    }, 'user-1');
  });

  it('requires row selectors for selector-dependent bulk scopes', async () => {
    await expect(applyBulkConversationAction({
      userId: 'user-1', conversationIds: ['conversation-1'], scope: 'COPIES_ON_THIS_ACCOUNT', action: 'delete',
    })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('accepts per-row copy selectors for bulk scopes', async () => {
    const client = fakeClient([]);
    withTransaction.mockImplementationOnce(async fn => fn(client));
    const result = await applyBulkConversationAction({
      userId: 'user-1',
      items: [{ conversationId: 'conversation-1', copyId: 'copy-1', logicalMessageId: 'logical-1' }],
      scope: 'ALL_COPIES_OF_LOGICAL_MESSAGE',
      action: 'read',
      isRead: true,
    });
    expect(result).toMatchObject({ ok: true, scope: 'ALL_COPIES_OF_LOGICAL_MESSAGE', affectedCount: 1 });
  });

  it('caps a bulk request before any transaction work', async () => {
    const items = Array.from({ length: MAX_BULK_CONVERSATION_ITEMS + 1 }, (_, index) => ({ conversationId: `conversation-${index}` }));
    await expect(applyBulkConversationAction({ userId: 'user-1', items, scope: 'WHOLE_CONVERSATION', action: 'delete' }))
      .rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining(String(MAX_BULK_CONVERSATION_ITEMS)) });
    expect(withTransaction).not.toHaveBeenCalled();
  });

  it('does provider I/O between the claim and the final transaction', async () => {
    const log: Call[] = [];
    const claimClient = fakeClient(log);
    const finalClient = fakeClient(log);
    withTransaction
      .mockImplementationOnce(async fn => fn(claimClient))
      .mockImplementationOnce(async fn => fn(finalClient));
    const imapManager = providerManager();
    const result = await applyConversationAction({
      userId: 'user-1', conversationId: 'conversation-1', copyId: 'copy-1',
      scope: 'THIS_COPY', action: 'move', targetFolder: 'Archive', imapManager,
    });
    expect(result).toMatchObject({ ok: true, action: 'move', affectedCount: 1 });
    expect(imapManager.bulkMoveMessages).toHaveBeenCalledWith(expect.objectContaining({ id: 'account-1' }), [7], 'INBOX', 'Archive');
    // The claim committed before the provider call: its INSERT is in the first
    // transaction, and the provider call is not inside either client's SQL log.
    expect(withTransaction).toHaveBeenCalledTimes(2);
    expect(claimClient.calls.some(call => call.sql.includes('INSERT INTO provider_operations'))).toBe(true);
    expect(finalClient.calls.some(call => call.sql.includes('SELECT id, claim_token, generation, status FROM provider_operations'))).toBe(true);
  });

  it('retries only the final transaction on a serialization failure, calling the provider once', async () => {
    const log: Call[] = [];
    const claimClient = fakeClient(log);
    const finalClient = fakeClient(log);
    const failingClient = mockPoolClient({
      query: vi.fn().mockRejectedValue(Object.assign(new Error('could not serialize access'), { code: '40001' })),
    });
    withTransaction
      .mockImplementationOnce(async fn => fn(claimClient))
      .mockImplementationOnce(async fn => {
        // One failed SERIALIZABLE attempt, then the retry succeeds. The
        // provider call happened before this transaction and is not repeated.
        await expect(fn(failingClient)).rejects.toMatchObject({ code: '40001' });
        return fn(finalClient);
      });
    const imapManager = providerManager();
    const result = await applyConversationAction({
      userId: 'user-1', conversationId: 'conversation-1', copyId: 'copy-1',
      scope: 'THIS_COPY', action: 'move', targetFolder: 'Archive', imapManager,
    });
    expect(result).toMatchObject({ ok: true, affectedCount: 1 });
    expect(imapManager.bulkMoveMessages).toHaveBeenCalledTimes(1);
  });

  it('parks an ambiguous provider result as outcome_unknown and never retries it', async () => {
    const log: Call[] = [];
    const claimClient = fakeClient(log);
    const settleClient = fakeClient(log);
    withTransaction
      .mockImplementationOnce(async fn => fn(claimClient))
      .mockImplementationOnce(async fn => fn(settleClient));
    const imapManager = providerManager();
    imapManager.bulkMoveMessages.mockRejectedValueOnce(new Error('connection reset while moving'));
    await expect(applyConversationAction({
      userId: 'user-1', conversationId: 'conversation-1', copyId: 'copy-1',
      scope: 'THIS_COPY', action: 'move', targetFolder: 'Archive', imapManager,
    })).rejects.toThrow('connection reset while moving');
    expect(imapManager.bulkMoveMessages).toHaveBeenCalledTimes(1);
    // The settling statement carries outcome_unknown; nothing retried the move.
    expect(log.some(call => call.params.includes('outcome_unknown'))).toBe(true);
    expect(imapManager.syncFolderOnDemand).toHaveBeenCalled();
  });

  it('serializes two actions on one message: the second waits for the in-flight claim', async () => {
    vi.useFakeTimers();
    const log: Call[] = [];
    const busyClient = fakeClient(log, {
      claimInsert: [],
      existingClaim: [{ id: 'claim-0', status: 'in_flight', generation: '1', lease_expires_at: new Date(Date.now() + 60_000).toISOString() }],
    });
    const claimClient = fakeClient(log);
    const finalClient = fakeClient(log);
    withTransaction
      .mockImplementationOnce(async fn => fn(busyClient))
      .mockImplementationOnce(async fn => fn(claimClient))
      .mockImplementationOnce(async fn => fn(finalClient));
    const imapManager = providerManager();
    const running = applyConversationAction({
      userId: 'user-1', conversationId: 'conversation-1', copyId: 'copy-1',
      scope: 'THIS_COPY', action: 'move', targetFolder: 'Archive', imapManager,
    });
    await vi.runAllTimersAsync();
    await expect(running).resolves.toMatchObject({ ok: true, affectedCount: 1 });
    // The first attempt was refused by the in-flight guard, the retry owned a
    // fresh claim, and only one provider call ran.
    expect(withTransaction).toHaveBeenCalledTimes(3);
    expect(imapManager.bulkMoveMessages).toHaveBeenCalledTimes(1);
  });

  it('runs a bulk provider action per item and keeps the response shape', async () => {
    const log: Call[] = [];
    const claimClient = fakeClient(log);
    const finalClient = fakeClient(log);
    withTransaction
      .mockImplementationOnce(async fn => fn(claimClient))
      .mockImplementationOnce(async fn => fn(finalClient));
    const imapManager = providerManager();
    const result = await applyBulkConversationAction({
      userId: 'user-1',
      items: [{ conversationId: 'conversation-1', copyId: 'copy-1' }],
      scope: 'THIS_COPY', action: 'move', targetFolder: 'Archive', imapManager,
    });
    expect(result).toMatchObject({ ok: true, action: 'move', scope: 'THIS_COPY', conversationIds: ['conversation-1'], affectedCount: 1 });
  });
});
