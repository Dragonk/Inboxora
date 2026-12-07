import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  enqueueMailFlagIntent: vi.fn(),
  processMailFlagIntent: vi.fn(),
}));

vi.mock('./db.js', () => ({ query: mocks.query }));
vi.mock('./mailFlagState.js', () => ({
  enqueueMailFlagIntent: mocks.enqueueMailFlagIntent,
  enqueueMailFlagIntents: vi.fn(),
  processMailFlagIntent: mocks.processMailFlagIntent,
}));

import { resumeGmailMessageFlag } from './providerMailFlagWrite.js';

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
