import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  claim: vi.fn(),
  complete: vi.fn(),
  fail: vi.fn(),
  runHint: vi.fn(),
}));

vi.mock('./providerSyncHints.js', () => ({
  claimDueSyncHints: mocks.claim,
  completeSyncHint: mocks.complete,
  failSyncHint: mocks.fail,
}));
vi.mock('./providerSyncScheduler.js', () => ({ runProviderSyncForHint: mocks.runHint }));
vi.mock('./providerPushConfig.js', () => ({ providerPushEnabled: () => true, syncHintPollMs: () => 60_000 }));

import { triggerProviderSyncHintDrain, waitForProviderSyncHintDrain } from './providerSyncHintWorker.js';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.claim.mockResolvedValue([]);
});

describe('provider sync hint drain', () => {
  it('runs one drain at a time, however many triggers arrive', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    mocks.claim
      .mockImplementationOnce(async () => { await gate; return []; })
      .mockResolvedValueOnce([]);

    triggerProviderSyncHintDrain();
    triggerProviderSyncHintDrain();
    triggerProviderSyncHintDrain();
    expect(mocks.claim).toHaveBeenCalledTimes(1);

    release();
    await waitForProviderSyncHintDrain();

    // The triggers that arrived during the pass collapsed into one extra pass, not three.
    expect(mocks.claim).toHaveBeenCalledTimes(2);
  });

  it('carries the named collection into the sync', async () => {
    mocks.claim.mockResolvedValueOnce([{
      id: 'hint-1', userId: 'user-1', connectionId: 'connection-1', provider: 'microsoft',
      resourceType: 'mail', collectionId: 'collection-1', claimedAt: 'now', claimOwner: 'owner', attempts: 0,
    }]);
    mocks.runHint.mockResolvedValueOnce({ ran: true });

    triggerProviderSyncHintDrain();
    await waitForProviderSyncHintDrain();

    expect(mocks.runHint).toHaveBeenCalledWith(expect.objectContaining({
      connectionId: 'connection-1', resourceType: 'mail', collectionId: 'collection-1',
    }));
    expect(mocks.complete).toHaveBeenCalledWith({ hintId: 'hint-1', owner: 'owner' });
  });
});
