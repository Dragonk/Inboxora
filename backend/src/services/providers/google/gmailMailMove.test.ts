// The Gmail move projection must keep message_labels in step with the label
// change: folder counts and mailbox reads join that table, so a stale source
// membership would keep counting the message in the folder it just left.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  transactionQuery: vi.fn(),
  runProviderMutation: vi.fn(),
  gmailLabelIdForPath: vi.fn(),
  gmailFolderPathByLabelId: vi.fn(),
  primaryFolderPathForGmailLabels: vi.fn(),
}));

vi.mock('../../db.js', () => ({
  query: mocks.query,
  withTransaction: vi.fn(async (callback: (client: { query: typeof mocks.transactionQuery }) => Promise<unknown>) => callback({ query: mocks.transactionQuery })),
}));
vi.mock('./gmailMailSync.js', () => ({
  gmailFolderPathByLabelId: mocks.gmailFolderPathByLabelId,
  gmailLabelIdForPath: mocks.gmailLabelIdForPath,
}));
vi.mock('./gmailMailMutations.js', () => ({
  gmailMoveIntent: () => ({ idempotencyKey: 'move-key', payloadHash: 'move-hash' }),
  gmailMoveMutationAdapter: () => ({ resourceType: 'message', idempotent: true, perform: vi.fn() }),
}));
vi.mock('../../providerMutationService.js', () => ({ runProviderMutation: mocks.runProviderMutation }));
vi.mock('./googleApiClient.js', () => ({ googleApiFetch: vi.fn() }));
vi.mock('./gmailLabels.js', () => ({ primaryFolderPathForGmailLabels: mocks.primaryFolderPathForGmailLabels }));

import { archiveGmailMessage, moveGmailMessageToLabel } from './gmailMailMove.js';

const LABEL_IDS: Record<string, string> = { Snoozed: 'Label_snoozed', INBOX: 'Label_inbox' };

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.gmailLabelIdForPath.mockImplementation(async ({ path }: { path: string }) => LABEL_IDS[path] ?? null);
  mocks.runProviderMutation.mockResolvedValue({ status: 'confirmed' });
  mocks.transactionQuery.mockResolvedValue({ rows: [], rowCount: 1 });
});

const move = (sourcePath?: string) => moveGmailMessageToLabel({
  userId: 'user-1',
  accountId: 'account-1',
  connectionId: 'connection-1',
  config: {} as never,
  resourceId: 'message-1',
  providerMessageId: 'provider-1',
  destinationPath: 'INBOX',
  ...(sourcePath ? { sourcePath } : {}),
});

describe('moveGmailMessageToLabel', () => {
  it('moves the source label membership to the destination in the projection transaction', async () => {
    await move('Snoozed');

    const membershipWrites = mocks.transactionQuery.mock.calls
      .filter(([sql]) => /(?:DELETE FROM|INSERT INTO) message_labels/.test(String(sql)));
    expect(membershipWrites).toEqual([
      [
        'DELETE FROM message_labels WHERE message_id = $1 AND account_id = $2 AND folder_path = $3',
        ['message-1', 'account-1', 'Snoozed'],
      ],
      [
        expect.stringContaining('INSERT INTO message_labels'),
        ['message-1', 'account-1', 'Label_inbox', 'INBOX'],
      ],
    ]);
  });

  it('does not delete a source membership when the move names no source folder', async () => {
    await move();

    expect(mocks.transactionQuery.mock.calls.some(([sql]) => String(sql).startsWith('DELETE FROM message_labels'))).toBe(false);
    expect(mocks.transactionQuery.mock.calls.some(([sql]) => String(sql).startsWith('INSERT INTO message_labels'))).toBe(true);
  });

  it('uses a label map resolved once by a batch caller instead of per-path lookups', async () => {
    const labelIdsByPath = new Map([['Snoozed', 'Label_snoozed'], ['INBOX', 'Label_inbox']]);
    await moveGmailMessageToLabel({
      userId: 'user-1',
      accountId: 'account-1',
      connectionId: 'connection-1',
      config: {} as never,
      resourceId: 'message-1',
      providerMessageId: 'provider-1',
      destinationPath: 'INBOX',
      sourcePath: 'Snoozed',
      labelIdsByPath,
    });

    expect(mocks.gmailLabelIdForPath).not.toHaveBeenCalled();
    // The projection is the same as when each path is resolved individually.
    expect(mocks.transactionQuery.mock.calls.filter(([sql]) => /(?:DELETE FROM|INSERT INTO) message_labels/.test(String(sql)))).toEqual([
      ['DELETE FROM message_labels WHERE message_id = $1 AND account_id = $2 AND folder_path = $3', ['message-1', 'account-1', 'Snoozed']],
      [expect.stringContaining('INSERT INTO message_labels'), ['message-1', 'account-1', 'Label_inbox', 'INBOX']],
    ]);
  });

  it('projects an archive through a label catalog resolved once by a batch caller', async () => {
    const pathByLabelId = new Map([['Label_archive', 'Archive']]);
    mocks.query.mockResolvedValue({ rows: [{ provider_labels: ['INBOX', 'Label_archive'] }], rowCount: 1 });
    mocks.primaryFolderPathForGmailLabels.mockReturnValue('Archive');

    await expect(archiveGmailMessage({
      userId: 'user-1',
      accountId: 'account-1',
      connectionId: 'connection-1',
      config: {} as never,
      resourceId: 'message-1',
      providerMessageId: 'provider-1',
      pathByLabelId,
    })).resolves.toEqual({ archived: true, folder: 'Archive' });

    expect(mocks.gmailFolderPathByLabelId).not.toHaveBeenCalled();
    expect(mocks.primaryFolderPathForGmailLabels).toHaveBeenCalledWith(['Label_archive'], pathByLabelId);
    expect(mocks.transactionQuery).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE messages'),
      ['message-1', 'account-1', 'Archive', [], ['INBOX']],
    );
  });

  it('projects a concurrent batch exactly as the sequential loop did', async () => {
    const labelIdsByPath = new Map([['Snoozed', 'Label_snoozed'], ['INBOX', 'Label_inbox']]);
    const run = (resourceId: string) => moveGmailMessageToLabel({
      userId: 'user-1',
      accountId: 'account-1',
      connectionId: 'connection-1',
      config: {} as never,
      resourceId,
      providerMessageId: `provider-${resourceId}`,
      destinationPath: 'INBOX',
      sourcePath: 'Snoozed',
      labelIdsByPath,
    });

    await run('message-1');
    const sequential = [...mocks.transactionQuery.mock.calls];
    mocks.transactionQuery.mockClear();

    await Promise.all([run('message-1'), run('message-2')]);
    const concurrent = mocks.transactionQuery.mock.calls;
    const writesFor = (id: string) => concurrent.filter(([, params]) => (params as unknown[])[0] === id);
    expect(writesFor('message-1')).toEqual(sequential);
    expect(writesFor('message-2')).toHaveLength(sequential.length);
  });
});
