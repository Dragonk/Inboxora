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
vi.mock('./gmailLabels.js', () => ({ primaryFolderPathForGmailLabels: vi.fn() }));

import { moveGmailMessageToLabel } from './gmailMailMove.js';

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
});
