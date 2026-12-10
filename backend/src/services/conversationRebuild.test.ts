import { describe, expect, it, vi, beforeEach } from 'vitest';

type QueryOutcome = { rows: unknown[]; rowCount?: number };
type QueryHandler = (sql: string, calls: string[]) => QueryOutcome;

type RebuildClient = {
  query: (text: string, params?: unknown[]) => Promise<QueryOutcome>;
  release: () => void;
};

type RebuildMocks = {
  pool: { connect: ReturnType<typeof vi.fn<() => Promise<RebuildClient>>> };
  query: ReturnType<typeof vi.fn<typeof import('./db.js').query>>;
  withTransaction: ReturnType<typeof vi.fn<typeof import('./db.js').withTransaction>>;
  upsertConversationCopy: ReturnType<typeof vi.fn<typeof import('./conversationPersistence.js').upsertConversationCopy>>;
  _upsertConversationCopyWithClient: ReturnType<typeof vi.fn<typeof import('./conversationPersistence.js')._upsertConversationCopyWithClient>>;
  conversationSerializeKey: ReturnType<typeof vi.fn<typeof import('./conversationPersistence.js').conversationSerializeKey>>;
  resolveOwnIdentityAddresses: ReturnType<typeof vi.fn<typeof import('./conversationIngestEnvelope.js').resolveOwnIdentityAddresses>>;
  providerIdentityForCopy: ReturnType<typeof vi.fn<typeof import('./conversationProviderEnvelope.js').providerIdentityForCopy>>;
};

const { pool, query, withTransaction, upsertConversationCopy, _upsertConversationCopyWithClient, conversationSerializeKey, resolveOwnIdentityAddresses, providerIdentityForCopy } = vi.hoisted<RebuildMocks>(() => {
  const pool = { connect: vi.fn<() => Promise<RebuildClient>>() };
  // Test double for db.withTransaction: checks out one client, runs the
  // callback and releases it. Its options are recorded for assertions.
  const withTransaction = vi.fn<typeof import('./db.js').withTransaction>(async fn => {
    const client = await pool.connect();
    try {
      return await fn(client as unknown as Parameters<typeof fn>[0]);
    } finally {
      client.release();
    }
  });
  return {
    pool,
    query: vi.fn<typeof import('./db.js').query>(),
    withTransaction,
    upsertConversationCopy: vi.fn<typeof import('./conversationPersistence.js').upsertConversationCopy>(),
    _upsertConversationCopyWithClient: vi.fn<typeof import('./conversationPersistence.js')._upsertConversationCopyWithClient>(),
    conversationSerializeKey: vi.fn<typeof import('./conversationPersistence.js').conversationSerializeKey>().mockReturnValue('conversation-live-lock'),
    resolveOwnIdentityAddresses: vi.fn<typeof import('./conversationIngestEnvelope.js').resolveOwnIdentityAddresses>(),
    providerIdentityForCopy: vi.fn<typeof import('./conversationProviderEnvelope.js').providerIdentityForCopy>(),
  };
});
vi.mock('./db.js', () => ({ pool, query, withTransaction }));
vi.mock('./conversationPersistence.js', () => ({ upsertConversationCopy, _upsertConversationCopyWithClient, conversationSerializeKey }));
vi.mock('./conversationIngestEnvelope.js', () => ({ resolveOwnIdentityAddresses }));
vi.mock('./conversationProviderEnvelope.js', () => ({ providerIdentityForCopy }));

import { rebuildConversationCopies } from './conversationRebuild.js';

function scriptedClient(handler: QueryHandler): RebuildClient & { calls: string[]; params: unknown[][] } {
  const calls: string[] = [];
  const params: unknown[][] = [];
  return {
    calls,
    params,
    query: async (sql: string, values: unknown[] = []) => {
      calls.push(sql);
      params.push(values);
      return handler(sql, calls);
    },
    release: vi.fn(),
  };
}

function emptyProviderIdentity() {
  return {
    provider: null, providerMessageId: null, providerThreadId: null, namespace: null,
    threadIndex: null, threadTopic: null, references: [] as string[], inReplyTo: null,
    diagnostics: { reconstructed: true as const }, isStrong: false, source: null,
  };
}

const messageRow = {
  id: 'm2', date: '2026-01-02T00:00:00Z', account_id: 'a1',
  conversation_id: 'old-conv', logical_message_id: 'old-lm',
  canonical_message_id: '<m2@x>', threading_algorithm_version: 'conversation-v2',
};

const beforeSnapshot = { conversation_id: 'old-conv', logical_message_id: 'old-lm', canonical_message_id: '<m2@x>', provider_message_id: null, provider_thread_id: null, threading_reason: 'old', threading_confidence: 0.5, threading_algorithm_version: 'conversation-v2' };
const afterSnapshot = { conversation_id: 'new-conv', logical_message_id: 'new-lm', canonical_message_id: '<m2@x>', provider_message_id: null, provider_thread_id: null, threading_reason: 'rfc-in-reply-to', threading_confidence: 0.99, threading_algorithm_version: 'conversation-v2' };

describe('conversation rebuild', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    pool.connect.mockReset();
    resolveOwnIdentityAddresses.mockReset();
    providerIdentityForCopy.mockReset();
  });

  it('uses a supplied cursor for the next dry-run batch and reports wouldChange when upsert changes CE state', async () => {
    resolveOwnIdentityAddresses.mockResolvedValueOnce([]);
    providerIdentityForCopy.mockReturnValueOnce(emptyProviderIdentity());
    const snapshots = [beforeSnapshot, afterSnapshot];
    _upsertConversationCopyWithClient.mockImplementationOnce(async client => {
      // The real upsert ends by attaching the copy; the read-only dry-run
      // intercepts that statement and compares the would-be snapshot.
      await client.query('UPDATE messages SET logical_message_id = $1, conversation_id = $2', ['new-lm', 'new-conv']);
      return { logicalMessageId: 'new-lm', conversationId: 'new-conv', kind: 'reply' };
    });
    const client = scriptedClient(sql => {
      if (/pg_try_advisory_xact_lock/.test(sql)) return { rows: [{ locked: true }] };
      if (/conversation_rebuild_checkpoints WHERE/.test(sql)) return { rows: [] };
      if (/FROM messages m\s+JOIN email_accounts/.test(sql)) return { rows: [messageRow] };
      if (/FROM messages WHERE id = \$1/.test(sql)) return { rows: [snapshots.shift() ?? afterSnapshot] };
      return { rows: [] };
    });
    pool.connect.mockResolvedValueOnce(client);
    const result = await rebuildConversationCopies({
      userId: 'u1', accountId: 'a1', limit: 2, dryRun: true,
      cursor: { date: '2026-01-01T00:00:00Z', id: 'm1', isNull: false },
    });
    expect(result.scanned).toBe(1);
    expect(result.wouldChange).toBe(1);
    expect(result.complete).toBe(true);
    expect(_upsertConversationCopyWithClient).toHaveBeenCalled();
    // Dry-run is a READ ONLY transaction and never writes a checkpoint.
    expect(withTransaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ readOnly: true }));
    expect(client.calls.some(sql => /INSERT INTO conversation_rebuild_checkpoints/.test(sql))).toBe(false);
  });

  it('reports wouldChange=0 when the CE state does not change after upsert', async () => {
    resolveOwnIdentityAddresses.mockResolvedValueOnce([]);
    providerIdentityForCopy.mockReturnValueOnce(emptyProviderIdentity());
    const client = scriptedClient(sql => {
      if (/pg_try_advisory_xact_lock/.test(sql)) return { rows: [{ locked: true }] };
      if (/conversation_rebuild_checkpoints WHERE/.test(sql)) return { rows: [] };
      if (/FROM messages m\s+JOIN email_accounts/.test(sql)) return { rows: [{ ...messageRow, id: 'm3' }] };
      if (/FROM messages WHERE id = \$1/.test(sql)) return { rows: [beforeSnapshot] };
      return { rows: [] };
    });
    pool.connect.mockResolvedValueOnce(client);
    const result = await rebuildConversationCopies({ userId: 'u1', accountId: 'a1', limit: 2, dryRun: true });
    expect(result.wouldChange).toBe(0);
  });

  it('counts a row whose read-only simulation attempts a write, and rolls the savepoint back', async () => {
    resolveOwnIdentityAddresses.mockResolvedValueOnce([]);
    providerIdentityForCopy.mockReturnValueOnce(emptyProviderIdentity());
    _upsertConversationCopyWithClient.mockImplementationOnce(async client => {
      // The faithful dry-run executes the real persistence path; PostgreSQL
      // rejects its write because the transaction is READ ONLY.
      await client.query('UPDATE messages SET logical_message_id = $1 WHERE id = $2', ['new-lm', 'm2']);
      return { logicalMessageId: 'new-lm', conversationId: 'new-conv', kind: 'reply' };
    });
    const client = scriptedClient(sql => {
      if (/pg_try_advisory_xact_lock/.test(sql)) return { rows: [{ locked: true }] };
      if (/conversation_rebuild_checkpoints WHERE/.test(sql)) return { rows: [] };
      if (/FROM messages m\s+JOIN email_accounts/.test(sql)) return { rows: [messageRow] };
      if (/FROM messages WHERE id = \$1/.test(sql)) return { rows: [beforeSnapshot] };
      if (/^UPDATE/.test(sql)) throw Object.assign(new Error('cannot execute UPDATE in a read-only transaction'), { code: '25006' });
      return { rows: [] };
    });
    pool.connect.mockResolvedValueOnce(client);
    const result = await rebuildConversationCopies({ userId: 'u1', accountId: 'a1', limit: 2, dryRun: true });
    expect(result.wouldChange).toBe(1);
    expect(client.calls.some(sql => /ROLLBACK TO SAVEPOINT rebuild_dry_run/.test(sql))).toBe(true);
  });

  it('allows an explicit forced repair after a completed checkpoint', async () => {
    const client = scriptedClient(sql => {
      if (/pg_try_advisory_xact_lock/.test(sql)) return { rows: [{ locked: true }] };
      if (/conversation_rebuild_checkpoints WHERE/.test(sql)) return { rows: [{ status: 'complete' }] };
      return { rows: [] };
    });
    pool.connect.mockResolvedValueOnce(client);
    await expect(rebuildConversationCopies({ userId: 'u1', accountId: 'a1', limit: 1, dryRun: false, force: true })).resolves.toMatchObject({ scanned: 0, updated: 0, complete: true, dryRun: false });
    expect(upsertConversationCopy).not.toHaveBeenCalled();
    expect(_upsertConversationCopyWithClient).not.toHaveBeenCalled();
  });

  it('signals a busy rebuild lock as a retryable lock failure instead of waiting', async () => {
    const client = scriptedClient(sql => {
      if (/pg_try_advisory_xact_lock/.test(sql)) return { rows: [{ locked: false }] };
      return { rows: [] };
    });
    pool.connect.mockResolvedValueOnce(client);
    await expect(rebuildConversationCopies({ userId: 'u1', accountId: 'a1', limit: 1, dryRun: false })).rejects.toMatchObject({ code: '55P03' });
    expect(client.release).toHaveBeenCalled();
  });

  it('caps the batch size so a checkpoint is committed more often', async () => {
    const client = scriptedClient(sql => {
      if (/pg_try_advisory_xact_lock/.test(sql)) return { rows: [{ locked: true }] };
      if (/conversation_rebuild_checkpoints WHERE/.test(sql)) return { rows: [] };
      return { rows: [] };
    });
    pool.connect.mockResolvedValueOnce(client);
    await rebuildConversationCopies({ userId: 'u1', accountId: 'a1', limit: 500, dryRun: false, force: true });
    const selectIndex = client.calls.findIndex(sql => /LIMIT \$\d+/.test(sql));
    expect(selectIndex).toBeGreaterThanOrEqual(0);
    // The SELECT was issued with the capped limit, not the requested 500.
    expect(client.params[selectIndex].at(-1)).toBe(100);
    expect(withTransaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ serializable: true }));
  });
});
