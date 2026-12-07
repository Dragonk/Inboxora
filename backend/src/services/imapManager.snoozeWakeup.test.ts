// Snooze wakeup on a native account: the provider branch must own the move back to
// the original folder, and Gmail must not fall through to the IMAP path (which a
// Gmail API account cannot use and which threw IMAP_ACCOUNT_CHANGED, leaving the
// snooze record in place forever).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  moveGmailMessageToLabel: vi.fn(),
  pushGmailMessageFlag: vi.fn(),
  adjustFolderCounts: vi.fn(),
}));

vi.mock('imapflow', () => ({ ImapFlow: vi.fn() }));
vi.mock('./mailBodyPrefetch.js', () => ({ prefetchVisibleBodies: vi.fn(), readNativePrefetchBody: vi.fn() }));
vi.mock('./db.js', () => {
  const query = mocks.query;
  return { query, withTransaction: vi.fn(async (callback: (client: { query: typeof query }) => Promise<unknown>) => callback({ query })) };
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
vi.mock('./providers/google/gmailMailMove.js', () => ({ moveGmailMessageToLabel: mocks.moveGmailMessageToLabel }));
vi.mock('./providerMailFlagWrite.js', () => ({ pushGmailMessageFlag: mocks.pushGmailMessageFlag }));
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
});

const snoozeDeleted = () => mocks.query.mock.calls.some(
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
    expect(mocks.adjustFolderCounts).toHaveBeenCalledWith(ACCOUNT_ID, 'Snoozed', -1, -1);
    // The confirmed flag write already recounted the destination folder, so the
    // tail must not add its unread a second time.
    expect(mocks.adjustFolderCounts).toHaveBeenCalledWith(ACCOUNT_ID, 'INBOX', 1, 0);
  });

  it('keeps the snooze record when Gmail does not confirm the move', async () => {
    mocks.moveGmailMessageToLabel.mockResolvedValue({ moved: false, code: 'MUTATION_OUTCOME_UNKNOWN' });

    await manager._runSnoozeWakeup();

    expect(mocks.pushGmailMessageFlag).not.toHaveBeenCalled();
    expect(snoozeDeleted()).toBe(false);
  });

  it('reuses one move identity across wakeup retries', async () => {
    mocks.moveGmailMessageToLabel.mockResolvedValue({ moved: false, code: 'MUTATION_OUTCOME_UNKNOWN' });

    await manager._runSnoozeWakeup();
    await manager._runSnoozeWakeup();

    const intents = mocks.moveGmailMessageToLabel.mock.calls.map(([input]) => (input as { intentAt?: string }).intentAt);
    expect(intents).toEqual([MOVE_INTENT, MOVE_INTENT]);
  });

  it('keeps the restored message retriable when the unread write cannot be journaled', async () => {
    mocks.moveGmailMessageToLabel.mockResolvedValue({ moved: true, folder: 'INBOX' });
    mocks.pushGmailMessageFlag.mockRejectedValue(new Error('journal unavailable'));

    await manager._runSnoozeWakeup();

    // The message was moved, so the record must survive to retry the unread write.
    expect(snoozeDeleted()).toBe(false);
    expect(snoozeRemarked()?.[1]).toEqual(['INBOX', SNOOZE_ID]);
    // The move's folder deltas are applied exactly once, here; the unread one is not.
    expect(mocks.adjustFolderCounts).toHaveBeenCalledWith(ACCOUNT_ID, 'Snoozed', -1, -1);
    expect(mocks.adjustFolderCounts).toHaveBeenCalledWith(ACCOUNT_ID, 'INBOX', 1, 0);
  });

  it('retries only the unread write once the move was already kept', async () => {
    due = { ...dueRow, snoozed_folder: 'INBOX' };
    mocks.pushGmailMessageFlag.mockResolvedValue({ status: 'confirmed' });

    await manager._runSnoozeWakeup();

    expect(mocks.moveGmailMessageToLabel).not.toHaveBeenCalled();
    expect(mocks.pushGmailMessageFlag).toHaveBeenCalled();
    expect(snoozeDeleted()).toBe(true);
    // The move's deltas were applied in the failed cycle; publish() recounts the
    // destination on confirmation, so this cycle must not adjust counts again.
    expect(mocks.adjustFolderCounts).not.toHaveBeenCalled();
  });

  it('adds the unread delta when the flag write is only deferred', async () => {
    mocks.moveGmailMessageToLabel.mockResolvedValue({ moved: true, folder: 'INBOX' });
    mocks.pushGmailMessageFlag.mockResolvedValue({ status: 'pending' });

    await manager._runSnoozeWakeup();

    expect(snoozeDeleted()).toBe(true);
    // No publish() recount ran, so the tail still has to count the unread.
    expect(mocks.adjustFolderCounts).toHaveBeenCalledWith(ACCOUNT_ID, 'INBOX', 1, 1);
  });
});
