// Snooze wakeup on a native account: the provider branch must own the move back to
// the original folder, and Gmail must not fall through to the IMAP path (which a
// Gmail API account cannot use and which threw IMAP_ACCOUNT_CHANGED, leaving the
// snooze record in place forever).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  transactionQuery: vi.fn(),
  moveGmailMessageToLabel: vi.fn(),
  gmailMessageMoveState: vi.fn(),
  pushGmailMessageFlag: vi.fn(),
  resumeGmailMessageFlag: vi.fn(),
  recoverGmailMessageFlag: vi.fn(),
  refreshGmailFolderCounts: vi.fn(),
  adjustFolderCounts: vi.fn(),
}));

vi.mock('imapflow', () => ({ ImapFlow: vi.fn() }));
vi.mock('./mailBodyPrefetch.js', () => ({ prefetchVisibleBodies: vi.fn(), readNativePrefetchBody: vi.fn() }));
vi.mock('./db.js', () => {
  const query = mocks.query;
  return {
    query,
    withTransaction: vi.fn(async (callback: (client: { query: typeof mocks.transactionQuery }) => Promise<unknown>) => callback({ query: mocks.transactionQuery })),
  };
});
vi.mock('./mailFlagState.js', () => ({ deferMailFlagReadback: vi.fn(async () => {}), enqueueMailFlagIntent: vi.fn(async () => ({})) }));
vi.mock('./messageParser.js', () => ({ parseMessage: vi.fn(), buildSnippetFromHtml: vi.fn(), snippetFromBody: vi.fn(), decodeMimeWords: vi.fn(), detectBulkFromParsedHeaders: vi.fn(), parseRawHeaders: vi.fn(), enrichParsedMetadata: vi.fn((parsed) => parsed) }));
vi.mock('../routes/oauth.js', () => ({ refreshMicrosoftToken: vi.fn() }));
vi.mock('./emailSanitizer.js', () => ({ sanitizeEmail: vi.fn() }));
vi.mock('./encryption.js', () => ({ decrypt: vi.fn() }));
vi.mock('./aiProvider.js', () => ({ getAiStatus: vi.fn(), completeText: vi.fn() }));
vi.mock('./pushDispatcher.js', () => ({ dispatchMailNotification: vi.fn() }));
vi.mock('../utils/redact.js', () => ({ redactEmail: vi.fn() }));
vi.mock('./providerAuthService.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./providerAuthService.js')>()),
  googleConfigFromEnv: () => ({ clientId: 'google-client', clientSecret: 'google-secret', redirectUri: 'https://example.test/cb' }),
  microsoftConfigFromEnv: () => ({ clientId: 'microsoft-client', clientSecret: 'microsoft-secret', redirectUri: 'https://example.test/cb', tenantId: 'common' }),
}));
vi.mock('./providers/google/gmailMailMove.js', () => ({
  moveGmailMessageToLabel: mocks.moveGmailMessageToLabel,
  gmailMessageMoveState: mocks.gmailMessageMoveState,
}));
vi.mock('./providers/google/gmailMailSync.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./providers/google/gmailMailSync.js')>();
  return { ...actual, refreshGmailFolderCounts: mocks.refreshGmailFolderCounts };
});
vi.mock('./providerMailFlagWrite.js', () => ({
  pushGmailMessageFlag: mocks.pushGmailMessageFlag,
  resumeGmailMessageFlag: mocks.resumeGmailMessageFlag,
  recoverGmailMessageFlag: mocks.recoverGmailMessageFlag,
}));
vi.mock('../utils/mailUtils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/mailUtils.js')>();
  return { ...actual, adjustFolderCounts: mocks.adjustFolderCounts };
});

import { ImapManager } from './imapManager.js';

const ACCOUNT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MESSAGE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SNOOZE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const MOVE_INTENT = `snooze-wakeup:${SNOOZE_ID}`;

const dueRow = {
  snooze_id: SNOOZE_ID,
  user_id: 'user-1',
  account_id: ACCOUNT_ID,
  message_id: MESSAGE_ID,
  provider_message_id: 'gmail-provider-1',
  message_id_header: '<m1@example.test>',
  original_folder: 'INBOX',
  snoozed_folder: 'Snoozed',
  uid: 42,
  is_read: false,
};

const gmailAccount = {
  id: ACCOUNT_ID,
  user_id: 'user-1',
  email_address: 'user@example.test',
  mail_transport: 'gmail_api',
  provider_connection_id: 'connection-1',
  enabled: true,
};

let manager: ImapManager;
let due: typeof dueRow;

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.resumeGmailMessageFlag.mockResolvedValue(null);
  mocks.transactionQuery.mockResolvedValue({ rows: [], rowCount: 1 });
  due = { ...dueRow };
  mocks.query.mockImplementation(async (sql: unknown) => {
    const text = String(sql);
    if (text.includes('FROM snoozed_messages sm') && text.includes('JOIN messages m')) {
      return { rows: [due], rowCount: 1 };
    }
    if (text.includes('SELECT * FROM email_accounts WHERE id = $1')) {
      return { rows: [gmailAccount], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  });
  manager = new ImapManager({ clients: new Set() });
});

afterEach(() => {
  clearInterval(manager._healthCheckTimer);
  clearInterval(manager._snippetSchedulerTimer);
  vi.restoreAllMocks();
});

const snoozeDeleted = () => mocks.transactionQuery.mock.calls.some(
  ([sql, params]) => String(sql).startsWith('DELETE FROM snoozed_messages') && Array.isArray(params) && params[0] === SNOOZE_ID,
);

const snoozeRemarked = () => mocks.query.mock.calls.find(
  ([sql]) => String(sql).startsWith('UPDATE snoozed_messages'),
);

describe('snooze wakeup on a Gmail API account', () => {
  it('moves the message back to its original folder and marks it unread through the flag journal', async () => {
    mocks.moveGmailMessageToLabel.mockResolvedValue({ moved: true, folder: 'INBOX' });
    mocks.pushGmailMessageFlag.mockResolvedValue({ status: 'confirmed' });
    const imapMove = vi.spyOn(manager, 'moveMessageGetNewUid');

    await manager._runSnoozeWakeup();

    expect(mocks.moveGmailMessageToLabel).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'user-1',
      accountId: ACCOUNT_ID,
      connectionId: 'connection-1',
      resourceId: MESSAGE_ID,
      providerMessageId: 'gmail-provider-1',
      destinationPath: 'INBOX',
      sourcePath: 'Snoozed',
      intentAt: MOVE_INTENT,
    }));
    expect(mocks.pushGmailMessageFlag).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'user-1',
      accountId: ACCOUNT_ID,
      messageId: MESSAGE_ID,
      providerMessageId: 'gmail-provider-1',
      flag: '\\Seen',
      value: false,
    }));
    // The IMAP move must never run for a Gmail API account: it is what raised
    // IMAP_ACCOUNT_CHANGED and kept the snooze record alive forever.
    expect(imapMove).not.toHaveBeenCalled();
    expect(snoozeDeleted()).toBe(true);
    // Gmail counts have exactly one mechanism: a row recount on the transaction
    // client, in the same callback as the record DELETE, never incremental deltas.
    expect(mocks.refreshGmailFolderCounts).toHaveBeenCalledTimes(1);
    expect(mocks.refreshGmailFolderCounts).toHaveBeenCalledWith({ query: mocks.transactionQuery }, ACCOUNT_ID);
    expect(mocks.transactionQuery).toHaveBeenCalledWith('DELETE FROM snoozed_messages WHERE id = $1', [SNOOZE_ID]);
    expect(mocks.query).not.toHaveBeenCalledWith('DELETE FROM snoozed_messages WHERE id = $1', [SNOOZE_ID]);
    expect(mocks.adjustFolderCounts).not.toHaveBeenCalled();
  });

  it('keeps the snooze record when Gmail does not confirm the move', async () => {
    mocks.moveGmailMessageToLabel.mockResolvedValue({ moved: false, code: 'PROVIDER_AUTH_REQUIRED' });

    await manager._runSnoozeWakeup();

    expect(mocks.pushGmailMessageFlag).not.toHaveBeenCalled();
    expect(snoozeDeleted()).toBe(false);
    expect(mocks.refreshGmailFolderCounts).not.toHaveBeenCalled();
    expect(mocks.adjustFolderCounts).not.toHaveBeenCalled();
  });

  it('reuses one move identity across wakeup retries', async () => {
    mocks.moveGmailMessageToLabel.mockResolvedValue({ moved: false, code: 'MUTATION_OUTCOME_UNKNOWN' });
    mocks.gmailMessageMoveState.mockResolvedValue(null);

    await manager._runSnoozeWakeup();
    await manager._runSnoozeWakeup();

    const intents = mocks.moveGmailMessageToLabel.mock.calls.map(([input]) => (input as { intentAt?: string }).intentAt);
    expect(intents).toEqual([MOVE_INTENT, MOVE_INTENT]);
  });

  it('completes a parked move after the provider confirms it already applied', async () => {
    mocks.moveGmailMessageToLabel
      .mockResolvedValueOnce({ moved: false, code: 'MUTATION_OUTCOME_UNKNOWN' })
      .mockResolvedValue({ moved: true, folder: 'INBOX' });
    mocks.gmailMessageMoveState.mockResolvedValue({
      inSource: false, inDestination: true, sourceLabelId: 'label-snoozed', destinationLabelId: 'label-inbox',
    });
    mocks.pushGmailMessageFlag.mockResolvedValue({ status: 'confirmed' });

    await manager._runSnoozeWakeup();

    // The retry is informed by the provider read, and its intent is distinct so the
    // parked journal row cannot replay the unknown outcome forever.
    expect(mocks.gmailMessageMoveState).toHaveBeenCalledWith(expect.objectContaining({
      providerMessageId: 'gmail-provider-1', sourcePath: 'Snoozed', destinationPath: 'INBOX',
    }));
    expect(mocks.moveGmailMessageToLabel).toHaveBeenCalledTimes(2);
    expect((mocks.moveGmailMessageToLabel.mock.calls[1][0] as { intentAt?: string }).intentAt).toMatch(new RegExp(`^${MOVE_INTENT}:retry:`));
    expect(snoozeDeleted()).toBe(true);
  });

  it('retries a parked move when the provider still shows the snoozed label', async () => {
    mocks.moveGmailMessageToLabel
      .mockResolvedValueOnce({ moved: false, code: 'MUTATION_OUTCOME_UNKNOWN' })
      .mockResolvedValue({ moved: true, folder: 'INBOX' });
    mocks.gmailMessageMoveState.mockResolvedValue({
      inSource: true, inDestination: false, sourceLabelId: 'label-snoozed', destinationLabelId: 'label-inbox',
    });
    mocks.pushGmailMessageFlag.mockResolvedValue({ status: 'confirmed' });

    await manager._runSnoozeWakeup();

    expect(mocks.moveGmailMessageToLabel).toHaveBeenCalledTimes(2);
    expect(snoozeDeleted()).toBe(true);
  });

  it('does not rewrite labels when a parked message left Snoozed for another folder', async () => {
    mocks.moveGmailMessageToLabel.mockResolvedValue({ moved: false, code: 'MUTATION_OUTCOME_UNKNOWN' });
    mocks.gmailMessageMoveState.mockResolvedValue({
      inSource: false, inDestination: false, sourceLabelId: 'label-snoozed', destinationLabelId: 'label-inbox',
    });

    await manager._runSnoozeWakeup();

    expect(mocks.moveGmailMessageToLabel).toHaveBeenCalledTimes(1);
    expect(mocks.pushGmailMessageFlag).not.toHaveBeenCalled();
    expect(snoozeDeleted()).toBe(false);
  });

  it('writes the snooze marker inside the move projection transaction', async () => {
    mocks.moveGmailMessageToLabel.mockResolvedValue({ moved: true, folder: 'INBOX' });
    mocks.pushGmailMessageFlag.mockResolvedValue({ status: 'confirmed' });

    await manager._runSnoozeWakeup();

    const onProjected = (mocks.moveGmailMessageToLabel.mock.calls[0][0] as {
      onProjected?: (client: { query: ReturnType<typeof vi.fn> }, updated: number) => Promise<void>;
    }).onProjected;
    const client = { query: vi.fn(async () => ({ rows: [], rowCount: 1 })) };
    await onProjected?.(client, 1);
    expect(client.query).toHaveBeenCalledWith(
      'UPDATE snoozed_messages SET snoozed_folder = $1 WHERE id = $2', ['INBOX', SNOOZE_ID],
    );
    // A row that disappeared has nothing to mark.
    client.query.mockClear();
    await onProjected?.(client, 0);
    expect(client.query).not.toHaveBeenCalled();
  });

  it('keeps the restored message retriable when the unread write cannot be journaled', async () => {
    mocks.moveGmailMessageToLabel.mockResolvedValue({ moved: true, folder: 'INBOX' });
    mocks.pushGmailMessageFlag.mockRejectedValue(new Error('journal unavailable'));

    await manager._runSnoozeWakeup();

    // The message was moved, so the record must survive to retry the unread write.
    expect(snoozeDeleted()).toBe(false);
    // The marker is not written by the catch: it committed with the move projection.
    expect(snoozeRemarked()).toBeUndefined();
    // The catch reconciles the folders from the rows instead of guessing deltas.
    expect(mocks.refreshGmailFolderCounts).toHaveBeenCalledTimes(1);
    expect(mocks.adjustFolderCounts).not.toHaveBeenCalled();
  });

  it('recounts the folder on a failed unread write whatever the message read state', async () => {
    due = { ...dueRow, is_read: true };
    mocks.moveGmailMessageToLabel.mockResolvedValue({ moved: true, folder: 'INBOX' });
    mocks.pushGmailMessageFlag.mockRejectedValue(new Error('journal unavailable'));

    await manager._runSnoozeWakeup();

    expect(mocks.refreshGmailFolderCounts).toHaveBeenCalledTimes(1);
    expect(mocks.adjustFolderCounts).not.toHaveBeenCalled();
  });

  it('resumes the existing unread intent instead of enqueueing another one', async () => {
    due = { ...dueRow, snoozed_folder: 'INBOX' };
    mocks.resumeGmailMessageFlag.mockResolvedValue({ status: 'confirmed' });

    await manager._runSnoozeWakeup();

    expect(mocks.moveGmailMessageToLabel).not.toHaveBeenCalled();
    expect(mocks.resumeGmailMessageFlag).toHaveBeenCalledWith(expect.objectContaining({
      messageId: MESSAGE_ID, flag: '\\Seen', value: false,
    }));
    expect(mocks.pushGmailMessageFlag).not.toHaveBeenCalled();
    expect(snoozeDeleted()).toBe(true);
    // The move marker does not prove the count deltas ran, so cleanup recounts
    // instead of adjusting again (publish() already handled the unread).
    expect(mocks.refreshGmailFolderCounts).toHaveBeenCalledWith(expect.anything(), ACCOUNT_ID);
    expect(mocks.adjustFolderCounts).not.toHaveBeenCalled();
  });

  it('retries a missing unread intent even when the message reads as read', async () => {
    due = { ...dueRow, snoozed_folder: 'INBOX', is_read: true };
    // No intent row at all: the earlier enqueue never persisted, so the read
    // state may predate the move. Retry instead of assuming the work completed.
    mocks.resumeGmailMessageFlag.mockResolvedValue(null);
    mocks.recoverGmailMessageFlag.mockResolvedValue({ status: 'pending' });

    await manager._runSnoozeWakeup();

    // The retry must ask for the unread write itself, not for whatever the row
    // currently reads as: a row that says "read" may predate the move.
    expect(mocks.recoverGmailMessageFlag).toHaveBeenCalledWith(expect.objectContaining({
      messageId: MESSAGE_ID, flag: '\\Seen', value: false,
    }));
    expect(mocks.pushGmailMessageFlag).not.toHaveBeenCalled();
    expect(snoozeDeleted()).toBe(true);
    expect(mocks.refreshGmailFolderCounts).toHaveBeenCalled();
  });

  it('enqueues the unread write when the earlier enqueue never persisted', async () => {
    due = { ...dueRow, snoozed_folder: 'INBOX', is_read: false };
    mocks.resumeGmailMessageFlag.mockResolvedValue(null);
    mocks.recoverGmailMessageFlag.mockResolvedValue({ status: 'confirmed' });

    await manager._runSnoozeWakeup();

    expect(mocks.recoverGmailMessageFlag).toHaveBeenCalledWith(expect.objectContaining({
      messageId: MESSAGE_ID, flag: '\\Seen', value: false,
    }));
    // Recovery inserts only when absent; it never reserves a new generation.
    expect(mocks.pushGmailMessageFlag).not.toHaveBeenCalled();
    expect(snoozeDeleted()).toBe(true);
    expect(mocks.refreshGmailFolderCounts).toHaveBeenCalled();
  });

  it('reconciles the folder counts when a completed wakeup could not delete its record', async () => {
    mocks.moveGmailMessageToLabel.mockResolvedValue({ moved: true, folder: 'INBOX' });
    mocks.pushGmailMessageFlag.mockResolvedValue({ status: 'confirmed' });
    mocks.resumeGmailMessageFlag.mockResolvedValue({ status: 'confirmed' });
    mocks.transactionQuery.mockRejectedValueOnce(new Error('delete unavailable'));

    await manager._runSnoozeWakeup();

    // The recount and the delete share one transaction: the failed delete means
    // nothing from that cycle is trusted.
    expect(mocks.adjustFolderCounts).not.toHaveBeenCalled();
    expect(mocks.refreshGmailFolderCounts).toHaveBeenCalledTimes(1);

    // The move marker committed with the move, so the retry reconciles again
    // instead of assuming the previous recount landed.
    due = { ...dueRow, snoozed_folder: 'INBOX' };
    await manager._runSnoozeWakeup();

    expect(mocks.moveGmailMessageToLabel).toHaveBeenCalledTimes(1);
    expect(mocks.refreshGmailFolderCounts).toHaveBeenCalledTimes(2);
    expect(mocks.adjustFolderCounts).not.toHaveBeenCalled();
  });

  it('recounts the folder whatever the flag outcome is', async () => {
    mocks.moveGmailMessageToLabel.mockResolvedValue({ moved: true, folder: 'INBOX' });
    mocks.pushGmailMessageFlag.mockResolvedValue({ status: 'pending' });

    await manager._runSnoozeWakeup();

    expect(snoozeDeleted()).toBe(true);
    // A pending flag write is finished by the worker later; the counts are not
    // inferred from its outcome in either direction.
    expect(mocks.refreshGmailFolderCounts).toHaveBeenCalledTimes(1);
    expect(mocks.adjustFolderCounts).not.toHaveBeenCalled();
  });

  it('keeps the snooze record when Gmail permanently rejects the unread write', async () => {
    mocks.moveGmailMessageToLabel.mockResolvedValue({ moved: true, folder: 'INBOX' });
    mocks.pushGmailMessageFlag.mockResolvedValue({ status: 'permanent', code: 'RESOURCE_NOT_FOUND' });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    await manager._runSnoozeWakeup();

    // The unread write cannot be retried, so the record is the only trace left.
    expect(snoozeDeleted()).toBe(false);
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('keeping the snooze record'));
    // The move already changed the folders; the failure path still reconciles them.
    expect(mocks.refreshGmailFolderCounts).toHaveBeenCalledTimes(1);
  });

  it('keeps the snooze record when a resumed intent settled as failed', async () => {
    due = { ...dueRow, snoozed_folder: 'INBOX' };
    mocks.resumeGmailMessageFlag.mockResolvedValue({ status: 'permanent', code: 'PROVIDER_AUTH_REQUIRED' });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    await manager._runSnoozeWakeup();

    // A terminal row is not mistaken for pending work: no new generation, no delete.
    expect(mocks.pushGmailMessageFlag).not.toHaveBeenCalled();
    expect(snoozeDeleted()).toBe(false);
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('keeping the snooze record'));
    expect(mocks.refreshGmailFolderCounts).toHaveBeenCalledTimes(1);
  });
});
