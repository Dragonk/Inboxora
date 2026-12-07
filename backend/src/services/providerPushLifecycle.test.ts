import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  stopGoogle: vi.fn(),
  stopGraph: vi.fn(),
  markRemoved: vi.fn(),
  clearHints: vi.fn(),
}));
vi.mock('./db.js', () => ({ query: mocks.query }));
vi.mock('./providerPushGoogle.js', () => ({ stopGoogleSubscriptionsForConnection: mocks.stopGoogle }));
vi.mock('./providerPushMicrosoft.js', () => ({ stopGraphSubscriptionsForConnection: mocks.stopGraph }));
vi.mock('./providerPushSubscriptions.js', () => ({ markSubscriptionsRemoved: mocks.markRemoved }));
vi.mock('./providerSyncHints.js', () => ({ clearSyncHintsForConnection: mocks.clearHints }));

import { disableProviderPushForConnection, releaseProviderPushForConnection } from './providerPushLifecycle.js';

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.query.mockResolvedValue({ rows: [{ provider: 'google' }] });
  mocks.stopGoogle.mockResolvedValue({ attempted: 2, failed: 1 });
  mocks.stopGraph.mockResolvedValue({ attempted: 1, failed: 0 });
  mocks.markRemoved.mockResolvedValue(3);
  mocks.clearHints.mockResolvedValue(1);
});

describe('releaseProviderPushForConnection', () => {
  it('stops the provider of the connection and reports its counts', async () => {
    await expect(releaseProviderPushForConnection({ userId: 'user-1', connectionId: 'connection-1' }))
      .resolves.toEqual({ provider: 'google', attempted: 2, failed: 1 });
    expect(mocks.stopGoogle).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user-1', connectionId: 'connection-1' }));
    expect(mocks.stopGraph).not.toHaveBeenCalled();
  });

  it('tombstones the subscriptions and drops hints even when the provider call fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      mocks.stopGoogle.mockRejectedValue(new Error('provider unavailable'));
      await expect(releaseProviderPushForConnection({ userId: 'user-1', connectionId: 'connection-1' }))
        .resolves.toEqual({ provider: 'google', attempted: 0, failed: 0 });
      expect(mocks.markRemoved).toHaveBeenCalledWith({ connectionId: 'connection-1' });
      expect(mocks.clearHints).toHaveBeenCalledWith('connection-1');
    } finally {
      warn.mockRestore();
    }
  });

  it('does no provider work for an unknown connection but still cleans the local rows', async () => {
    mocks.query.mockResolvedValue({ rows: [] });
    await expect(releaseProviderPushForConnection({ userId: 'user-1', connectionId: 'unknown' }))
      .resolves.toEqual({ provider: null, attempted: 0, failed: 0 });
    expect(mocks.stopGoogle).not.toHaveBeenCalled();
    expect(mocks.stopGraph).not.toHaveBeenCalled();
    expect(mocks.markRemoved).toHaveBeenCalledWith({ connectionId: 'unknown' });
    expect(mocks.clearHints).toHaveBeenCalledWith('unknown');
  });
});

describe('disableProviderPushForConnection', () => {
  it('marks the subscriptions disabled without contacting the provider', async () => {
    await expect(disableProviderPushForConnection('connection-1')).resolves.toBe(3);
    expect(mocks.markRemoved).toHaveBeenCalledWith({ connectionId: 'connection-1', status: 'disabled' });
    expect(mocks.stopGoogle).not.toHaveBeenCalled();
    expect(mocks.stopGraph).not.toHaveBeenCalled();
  });
});
