// Behavioural proof for CG19/M6: one account sync (many folders) reads the immutable-id
// preference from the connection once and hands the resolved value to every downstream
// pass; a standalone folder pass still resolves it itself.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  withTransaction: vi.fn(),
  withSavepoint: vi.fn(),
  immutableIdsEnabled: vi.fn(),
  ensureSyncState: vi.fn(),
  acquireSyncLease: vi.fn(),
  readSyncState: vi.fn(),
  commitSyncCheckpoint: vi.fn(),
  finishSyncRun: vi.fn(),
  releaseSyncLease: vi.fn(),
  failSyncRun: vi.fn(),
  withFencedSyncLease: vi.fn(),
  fetchMessagesDeltaPage: vi.fn(),
  prepareGraphDeltaPage: vi.fn(),
  lockGraphMailWrites: vi.fn(),
  admitGraphDeltaLocation: vi.fn(),
  applyIngestRulesToRows: vi.fn(),
  processGraphPendingRemovals: vi.fn(),
  runGraphLegacyMessageBindingRepair: vi.fn(),
  publishMailStateChanged: vi.fn(),
  scheduleProviderMailNotifications: vi.fn(),
  persistConversationCopyForRow: vi.fn(),
  enqueueGraphBaselineRemovalCandidates: vi.fn(),
  clearGraphPendingRemoval: vi.fn(),
  enqueueGraphPendingRemoval: vi.fn(),
  bindVerifiedLegacyGraphMessage: vi.fn(),
  deferMailFlagReadback: vi.fn(),
}));

vi.mock('../../db.js', () => ({
  query: mocks.query, withTransaction: mocks.withTransaction, withSavepoint: mocks.withSavepoint,
}));
vi.mock('../../syncCoordinator.js', () => ({
  ensureSyncState: mocks.ensureSyncState,
  acquireSyncLease: mocks.acquireSyncLease,
  readSyncState: mocks.readSyncState,
  commitSyncCheckpoint: mocks.commitSyncCheckpoint,
  finishSyncRun: mocks.finishSyncRun,
  releaseSyncLease: mocks.releaseSyncLease,
  failSyncRun: mocks.failSyncRun,
  withFencedSyncLease: mocks.withFencedSyncLease,
  SyncLeaseLostError: class SyncLeaseLostError extends Error {},
}));
vi.mock('./graphMail.js', () => ({
  GRAPH_MESSAGE_SELECT: '',
  fetchMailFolderDeltaPage: vi.fn(),
  fetchMailFolderSnapshot: vi.fn(),
  fetchWellKnownFolderIds: vi.fn(),
  fetchMessagesDeltaPage: mocks.fetchMessagesDeltaPage,
  graphFolderPathMap: vi.fn(),
  localFolderForGraphFolder: vi.fn(),
  localMessageForGraphMessage: vi.fn(),
  providerUidForGraphMessage: vi.fn(),
}));
vi.mock('./graphMailContinuity.js', () => ({
  lockGraphMailWrites: mocks.lockGraphMailWrites,
  admitGraphDeltaLocation: mocks.admitGraphDeltaLocation,
  prepareGraphDeltaPage: mocks.prepareGraphDeltaPage,
  readGraphLocationSnapshots: vi.fn(async () => new Map()),
}));
vi.mock('./graphMessageIdType.js', () => ({ immutableIdsEnabled: mocks.immutableIdsEnabled }));
vi.mock('./graphPendingMessageRemovals.js', () => ({
  clearGraphPendingRemoval: mocks.clearGraphPendingRemoval,
  enqueueGraphBaselineRemovalCandidates: mocks.enqueueGraphBaselineRemovalCandidates,
  enqueueGraphPendingRemoval: mocks.enqueueGraphPendingRemoval,
  processGraphPendingRemovals: mocks.processGraphPendingRemovals,
}));
vi.mock('./graphLegacyMessageBindingRepair.js', () => ({
  runGraphLegacyMessageBindingRepair: mocks.runGraphLegacyMessageBindingRepair,
}));
vi.mock('./graphLegacyMessageBindings.js', () => ({
  bindVerifiedLegacyGraphMessage: mocks.bindVerifiedLegacyGraphMessage,
  bindVerifiedLegacyGraphMessages: vi.fn(async () => {}),
}));
vi.mock('../../mailFlagState.js', () => ({ deferMailFlagReadback: mocks.deferMailFlagReadback }));
vi.mock('../../mailStateEvents.js', () => ({ publishMailStateChanged: mocks.publishMailStateChanged }));
vi.mock('../../providerIngestRules.js', () => ({ applyIngestRulesToRows: mocks.applyIngestRulesToRows }));
vi.mock('../../providerMailNotifications.js', () => ({ scheduleProviderMailNotifications: mocks.scheduleProviderMailNotifications }));
vi.mock('../../conversationRowIngest.js', () => ({
  persistConversationCopyForRow: mocks.persistConversationCopyForRow,
  persistConversationCopiesForRows: vi.fn(async () => {}),
}));

import { syncGraphMailMessagesForAccount, syncGraphMailMessagesForFolder } from './graphMailSync.js';

const USER_ID = 'user-1';
const ACCOUNT_ID = 'account-1';
const CONNECTION_ID = 'connection-1';
const account = {
  id: ACCOUNT_ID, user_id: USER_ID, imap_host: null, mail_transport: 'microsoft_graph',
  provider_connection_id: CONNECTION_ID, folder_mappings: {},
};
const target = (n: number) => ({ collectionId: `collection-${n}`, remoteId: `remote-${n}`, folderPath: `Folder-${n}` });

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.withTransaction.mockImplementation(async (run: (client: { query: typeof mocks.query }) => Promise<unknown>) => run({ query: mocks.query }));
  mocks.withSavepoint.mockImplementation(async (_name: string, run: (client: { query: typeof mocks.query }) => Promise<unknown>) => run({ query: mocks.query }));
  mocks.query.mockImplementation(async (sql: string) => {
    const text = String(sql);
    if (text.includes('FROM email_accounts WHERE id = $1')) return { rows: [account] };
    if (text.includes('clock_timestamp()')) return { rows: [{ now: new Date('2026-12-09T12:00:00Z') }] };
    if (text.includes('FROM integration_collections ic')) {
      return { rows: [
        { collection_id: 'collection-1', remote_id: 'remote-1', path: 'INBOX' },
        { collection_id: 'collection-2', remote_id: 'remote-2', path: 'Archive' },
      ] };
    }
    return { rows: [] };
  });
  mocks.ensureSyncState.mockResolvedValue('sync-1');
  mocks.acquireSyncLease.mockResolvedValue({ generation: 1, leaseOwner: 'owner' });
  mocks.readSyncState.mockResolvedValue(null);
  mocks.commitSyncCheckpoint.mockResolvedValue(true);
  mocks.finishSyncRun.mockResolvedValue(true);
  mocks.releaseSyncLease.mockResolvedValue(undefined);
  mocks.withFencedSyncLease.mockImplementation(async ({ run }: { run: (client: { query: typeof mocks.query }) => Promise<unknown> }) => run({ query: mocks.query }));
  mocks.fetchMessagesDeltaPage.mockResolvedValue({ messages: [], deltaLink: 'delta-1' });
  mocks.prepareGraphDeltaPage.mockResolvedValue({ messages: [], checks: new Map() });
  mocks.lockGraphMailWrites.mockResolvedValue(undefined);
  mocks.applyIngestRulesToRows.mockResolvedValue(undefined);
  mocks.processGraphPendingRemovals.mockResolvedValue({ claimed: 0, kept: 0, relocated: 0, deleted: 0, deferred: 0 });
  mocks.runGraphLegacyMessageBindingRepair.mockResolvedValue({ bound: 0, needsReview: 0, missingNative: 0, failed: 0, scanned: 0, checkpoint: null });
});

describe('immutable-id preference lookups', () => {
  it('resolves once for a multi-folder account sync and passes the resolved false value down', async () => {
    mocks.immutableIdsEnabled.mockResolvedValue(false);

    const result = await syncGraphMailMessagesForAccount({ userId: USER_ID, connectionId: CONNECTION_ID, accountId: ACCOUNT_ID });

    expect(result.folders).toBe(2);
    expect(mocks.immutableIdsEnabled).toHaveBeenCalledTimes(1);
    expect(mocks.fetchMessagesDeltaPage).toHaveBeenCalledTimes(2);
    for (const [api] of mocks.fetchMessagesDeltaPage.mock.calls) {
      expect(api).toMatchObject({ immutableIds: false });
    }
    expect(mocks.processGraphPendingRemovals).toHaveBeenCalledWith(expect.objectContaining({ immutableIds: false }));
  });

  it('reads the connection once when a folder pass runs on its own', async () => {
    mocks.immutableIdsEnabled.mockResolvedValue(true);

    await syncGraphMailMessagesForFolder({
      userId: USER_ID, connectionId: CONNECTION_ID, accountId: ACCOUNT_ID, account, target: target(1),
    });

    expect(mocks.immutableIdsEnabled).toHaveBeenCalledTimes(1);
    expect(mocks.fetchMessagesDeltaPage.mock.calls[0]?.[0]).toMatchObject({ immutableIds: true });
  });

  it('does not re-read the connection when the caller already resolved the value', async () => {
    await syncGraphMailMessagesForFolder({
      userId: USER_ID, connectionId: CONNECTION_ID, accountId: ACCOUNT_ID, account, target: target(1), immutableIds: false,
    });

    expect(mocks.immutableIdsEnabled).not.toHaveBeenCalled();
    expect(mocks.fetchMessagesDeltaPage.mock.calls[0]?.[0]).toMatchObject({ immutableIds: false });
  });
});
