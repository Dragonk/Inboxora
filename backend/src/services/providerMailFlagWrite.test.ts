import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  enqueueMailFlagIntent: vi.fn(),
  enqueueMailFlagIntentIfAbsent: vi.fn(),
  enqueueMailFlagIntents: vi.fn(),
  processMailFlagIntent: vi.fn(),
}));

vi.mock('./db.js', () => ({ query: mocks.query }));
vi.mock('./mailFlagState.js', () => ({
  enqueueMailFlagIntent: mocks.enqueueMailFlagIntent,
  enqueueMailFlagIntentIfAbsent: mocks.enqueueMailFlagIntentIfAbsent,
  enqueueMailFlagIntents: mocks.enqueueMailFlagIntents,
  processMailFlagIntent: mocks.processMailFlagIntent,
}));

import { pushProviderMessageFlags, recoverGmailMessageFlag, resumeGmailMessageFlag } from './providerMailFlagWrite.js';

const options = {
  userId: 'user-1',
  account: { id: 'account-1', user_id: 'user-1' } as never,
  accountId: 'account-1',
  messageId: 'message-1',
  providerMessageId: 'provider-1',
  flag: '\\Seen',
  value: false,
};

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
});

describe('resumeGmailMessageFlag', () => {
  it('returns null without dispatching when no intent exists', async () => {
    mocks.query.mockResolvedValue({ rows: [] });

    await expect(resumeGmailMessageFlag(options)).resolves.toBeNull();

    expect(mocks.processMailFlagIntent).not.toHaveBeenCalled();
    expect(mocks.enqueueMailFlagIntent).not.toHaveBeenCalled();
  });

  it('processes the existing intent without reserving a new generation', async () => {
    mocks.query.mockResolvedValue({ rows: [{ status: 'pending', code: null }] });
    mocks.processMailFlagIntent.mockResolvedValue({ status: 'confirmed' });

    await expect(resumeGmailMessageFlag(options)).resolves.toEqual({ status: 'confirmed' });

    expect(mocks.processMailFlagIntent).toHaveBeenCalledWith('message-1', '\\Seen', expect.anything());
    expect(mocks.enqueueMailFlagIntent).not.toHaveBeenCalled();
  });

  it('reports a confirmed intent without dispatching', async () => {
    mocks.query.mockResolvedValue({ rows: [{ status: 'confirmed', code: null }] });

    await expect(resumeGmailMessageFlag(options)).resolves.toEqual({ status: 'confirmed' });

    expect(mocks.processMailFlagIntent).not.toHaveBeenCalled();
  });

  it('reports a failed intent as permanent instead of pending', async () => {
    mocks.query.mockResolvedValue({ rows: [{ status: 'failed', code: 'RESOURCE_NOT_FOUND' }] });

    await expect(resumeGmailMessageFlag(options)).resolves.toEqual({ status: 'permanent', code: 'RESOURCE_NOT_FOUND' });

    expect(mocks.processMailFlagIntent).not.toHaveBeenCalled();
  });

  it('reports a reconciled intent as a settled outcome, not permanent', async () => {
    mocks.query.mockResolvedValue({ rows: [{ status: 'reconciled', code: 'RECONCILED_PROVIDER_STATE' }] });

    await expect(resumeGmailMessageFlag(options)).resolves.toEqual({ status: 'outcome_unknown', code: 'RECONCILED_PROVIDER_STATE' });

    expect(mocks.processMailFlagIntent).not.toHaveBeenCalled();
  });
});

describe('recoverGmailMessageFlag', () => {
  it('processes the intent it inserted when none existed', async () => {
    mocks.enqueueMailFlagIntentIfAbsent.mockResolvedValue({ message_id: 'message-1', flag: '\\Seen', generation: '3' });
    mocks.processMailFlagIntent.mockResolvedValue({ status: 'confirmed' });

    await expect(recoverGmailMessageFlag(options)).resolves.toEqual({ status: 'confirmed' });

    expect(mocks.enqueueMailFlagIntentIfAbsent).toHaveBeenCalledWith(expect.objectContaining({
      messageId: 'message-1', accountId: 'account-1', flag: '\\Seen', value: false,
    }));
    expect(mocks.processMailFlagIntent).toHaveBeenCalledWith('message-1', '\\Seen', expect.anything(), '3');
  });

  it('resumes an existing intent instead of overwriting it', async () => {
    // A user read committed after the caller's lookup: the insert must not
    // replace it, so recovery resumes the row that is already there.
    mocks.enqueueMailFlagIntentIfAbsent.mockResolvedValue(null);
    mocks.query.mockResolvedValue({ rows: [{ status: 'pending', code: null }] });
    mocks.processMailFlagIntent.mockResolvedValue({ status: 'confirmed' });

    await expect(recoverGmailMessageFlag(options)).resolves.toEqual({ status: 'confirmed' });

    expect(mocks.enqueueMailFlagIntent).not.toHaveBeenCalled();
    expect(mocks.processMailFlagIntent).toHaveBeenCalledWith('message-1', '\\Seen', expect.anything());
  });

  it('reports a permanent failure when nothing could be inserted or resumed', async () => {
    mocks.enqueueMailFlagIntentIfAbsent.mockResolvedValue(null);
    mocks.query.mockResolvedValue({ rows: [] });

    await expect(recoverGmailMessageFlag(options)).resolves.toEqual({ status: 'permanent', code: 'RESOURCE_NOT_FOUND' });

    expect(mocks.processMailFlagIntent).not.toHaveBeenCalled();
  });
});

describe('pushProviderMessageFlags', () => {
  const input = { userId: 'user-1', accountId: 'account-1', messageId: 'message-1', flag: '\\Seen', value: true };
  const manager = { setFlag: vi.fn() } as never;

  it('reports a settled outcome for a dispatched job', async () => {
    mocks.enqueueMailFlagIntents.mockResolvedValue([{ message_id: 'message-1', flag: '\\Seen', generation: '1' }]);
    mocks.processMailFlagIntent.mockResolvedValue({ status: 'confirmed' });

    await expect(pushProviderMessageFlags([input], { manager })).resolves.toEqual([{ id: 'message-1', status: 'confirmed' }]);
  });

  it('aborts a started write at the deadline and reports outcome_unknown without a retry', async () => {
    mocks.enqueueMailFlagIntents.mockResolvedValue([{ message_id: 'message-1', flag: '\\Seen', generation: '1' }]);
    let seenSignal: AbortSignal | undefined;
    mocks.processMailFlagIntent.mockImplementation((_id, _flag, ports: { signal?: AbortSignal }) => {
      seenSignal = ports.signal;
      return new Promise(() => {}); // a provider call that never settles on its own
    });

    const outcomes = await pushProviderMessageFlags([input], { manager }, { timeBudgetMs: 10 });

    expect(seenSignal?.aborted).toBe(true);
    expect(outcomes).toEqual([{ id: 'message-1', status: 'outcome_unknown', code: 'MUTATION_OUTCOME_UNKNOWN' }]);
    expect(mocks.processMailFlagIntent).toHaveBeenCalledTimes(1);
  });
});
