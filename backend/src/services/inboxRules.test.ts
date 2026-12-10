import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./db.js', () => ({ query: vi.fn() }));
vi.mock('./providerMailFlagWrite.js', () => ({
  pushProviderMessageFlag: vi.fn(async () => ({ status: 'confirmed' })),
  pushProviderMessageFlags: vi.fn(async (inputs: Array<{ messageId: string }>) => inputs.map(input => ({ id: input.messageId, status: 'confirmed' }))),
}));
import { pushProviderMessageFlag, pushProviderMessageFlags } from './providerMailFlagWrite.js';
vi.mock('../utils/mailUtils.js', () => ({
  resolveArchiveFolder: vi.fn(),
  isAllMailFolder: vi.fn(),
  resolveTrashFolder: vi.fn(),
  resolveAllTrashPaths: vi.fn(),
  getDeleteStrategy: vi.fn(),
  adjustFolderCounts: vi.fn(),
}));
vi.mock('./ruleForwarder.js', () => ({ forwardRuleMessage: vi.fn() }));

const { query } = vi.mocked(await import('./db.js'));
const {
  resolveArchiveFolder,
  isAllMailFolder,
  resolveTrashFolder,
  resolveAllTrashPaths,
  getDeleteStrategy,
  adjustFolderCounts,
} = vi.mocked(await import('../utils/mailUtils.js'));
const { forwardRuleMessage } = vi.mocked(await import('./ruleForwarder.js'));
import { applyInboxRules } from './inboxRules.js';
import { mockImapManager } from '../test/imapClient.js';

const account = { id: 'acc-1', user_id: 'user-1', folder_mappings: {} };

const mkMsg = (overrides = {}) => ({
  id: 'msg-1', uid: 100, folder: 'INBOX', account_id: 'acc-1',
  fromEmail: 'sender@example.com', fromName: 'Sender',
  to: [], subject: 'Test', is_read: false, hasAttachments: false,
  parsedHeaders: {},
  ...overrides,
});

type RuleAction = {
  type?: string;
  value?: string;
  folder?: string;
  [key: string]: unknown;
};

const mkRule = (actions: RuleAction[], overrides = {}) => ({
  id: 'rule-1', user_id: 'user-1', account_id: null, enabled: true,
  stop_processing: false, condition_logic: 'AND',
  conditions: [{ field: 'from', operator: 'contains', value: 'sender@' }],
  actions,
  ...overrides,
});

const mockImap = mockImapManager({
  bulkMoveMessages: vi.fn(),
  setFlag: vi.fn(),
  _guardMoveUid: vi.fn(),
  _unguardMoveUid: vi.fn(),
});

beforeEach(() => {
  vi.clearAllMocks();
  query.mockReset();
  query.mockResolvedValue({ rows: [] });
  vi.mocked(pushProviderMessageFlag).mockResolvedValue({ status: 'confirmed' });
  vi.mocked(pushProviderMessageFlags).mockImplementation(async inputs => inputs.map(input => ({ id: input.messageId, status: 'confirmed' })));
});

describe('applyInboxRules — forwarding', () => {
  it('forwards before moving and still removes the moved source from remaining', async () => {
    const rule = mkRule([
      { type: 'move', value: 'INBOX/Processed' },
      { type: 'forward', value: 'recipient@example.com' },
    ]);
    query
      .mockResolvedValueOnce({ rows: [rule] })
      .mockResolvedValueOnce({ rows: [] });
    forwardRuleMessage.mockResolvedValue('sent');
    mockImap.bulkMoveMessages.mockResolvedValue({
      failed: [],
      uidMap: new Map([[100, 200]]),
    });

    const message = mkMsg();
    const result = await applyInboxRules([message], account, mockImap);

    expect(forwardRuleMessage).toHaveBeenCalledWith({
      ruleId: rule.id,
      message,
      account,
      imapManager: mockImap,
      recipient: 'recipient@example.com',
    });
    expect(forwardRuleMessage.mock.invocationCallOrder[0])
      .toBeLessThan(mockImap.bulkMoveMessages.mock.invocationCallOrder[0]);
    expect(result.remaining).toHaveLength(0);
  });

  it('suppresses destination actions across rules after forwarding fails', async () => {
    const rules = [
      mkRule([
        { type: 'forward', value: 'recipient@example.com' },
        { type: 'delete', value: '' },
      ], { id: 'rule-1' }),
      mkRule([
        { type: 'move', value: 'INBOX/Processed' },
        { type: 'mark_read', value: '' },
      ], { id: 'rule-2' }),
    ];
    query
      .mockResolvedValueOnce({ rows: rules })
      .mockResolvedValueOnce({ rows: [] });
    forwardRuleMessage.mockRejectedValue(
      new Error('SMTP rejected recipient@example.com with original body')
    );
    mockImap.setFlag.mockResolvedValue(undefined);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const result = await applyInboxRules([mkMsg()], account, mockImap);

      expect(mockImap.bulkMoveMessages).not.toHaveBeenCalled();
      expect(result.remaining).toHaveLength(1);
      expect(pushProviderMessageFlag).toHaveBeenCalledWith(expect.objectContaining({ account, uid: 100, folder: 'INBOX', flag: '\\Seen', value: true }));
      expect(consoleError).toHaveBeenCalledWith(
        'inboxRules: forward action failed; destination actions suppressed'
      );
      const consoleOutput = consoleError.mock.calls
        .flat()
        .map(value => String(value))
        .join(' ');
      expect(consoleOutput).not.toContain('recipient@example.com');
      expect(consoleOutput).not.toContain('original body');
      expect(consoleOutput).not.toContain('SMTP rejected');
    } finally {
      consoleError.mockRestore();
    }
  });

  it('preserves the source when another run still owns the pending forward', async () => {
    const rule = mkRule([
      { type: 'move', value: 'INBOX/Processed' },
      { type: 'forward', value: 'recipient@example.com' },
    ]);
    query.mockResolvedValueOnce({ rows: [rule] });
    forwardRuleMessage.mockRejectedValue(new Error('Forward delivery pending'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const result = await applyInboxRules([mkMsg()], account, mockImap);

      expect(forwardRuleMessage).toHaveBeenCalledTimes(1);
      expect(mockImap.bulkMoveMessages).not.toHaveBeenCalled();
      expect(result.remaining).toHaveLength(1);
      expect(consoleError).toHaveBeenCalledWith(
        'inboxRules: forward action failed; destination actions suppressed'
      );
    } finally {
      consoleError.mockRestore();
    }
  });

  it.each([
    ['move', { type: 'move', value: 'INBOX/Processed' }],
    ['archive', { type: 'archive', value: '' }],
    ['delete', { type: 'delete', value: '' }],
  ])(
    'runs a later failing forward before an earlier %s rule',
    async (_destinationType, destinationAction) => {
      const rules = [
        mkRule([destinationAction], { id: 'rule-destination' }),
        mkRule([
          { type: 'forward', value: 'recipient@example.com' },
        ], { id: 'rule-forward' }),
      ];
      query
        .mockResolvedValueOnce({ rows: rules })
        .mockResolvedValue({ rows: [] });
      forwardRuleMessage.mockRejectedValue(new Error('Forward delivery failed'));
      resolveArchiveFolder.mockResolvedValue('Archive');
      isAllMailFolder.mockResolvedValue(false);
      resolveTrashFolder.mockResolvedValue('Trash');
      resolveAllTrashPaths.mockResolvedValue(new Set(['Trash']));
      getDeleteStrategy.mockReturnValue({
        action: 'move',
        destination: 'Trash',
      });
      mockImap.bulkMoveMessages.mockResolvedValue({
        failed: [],
        uidMap: new Map([[100, 200]]),
      });
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

      try {
        const result = await applyInboxRules([mkMsg()], account, mockImap);

        expect(forwardRuleMessage).toHaveBeenCalledTimes(1);
        expect(mockImap.bulkMoveMessages).not.toHaveBeenCalled();
        expect(resolveArchiveFolder).not.toHaveBeenCalled();
        expect(resolveTrashFolder).not.toHaveBeenCalled();
        expect(getDeleteStrategy).not.toHaveBeenCalled();
        expect(result.remaining).toHaveLength(1);
        expect(consoleError).toHaveBeenCalledWith(
          'inboxRules: forward action failed; destination actions suppressed'
        );
      } finally {
        consoleError.mockRestore();
      }
    }
  );

  it('runs a later successful forward before an earlier destination rule', async () => {
    const rules = [
      mkRule([
        { type: 'move', value: 'INBOX/Processed' },
      ], { id: 'rule-destination' }),
      mkRule([
        { type: 'forward', value: 'recipient@example.com' },
      ], { id: 'rule-forward' }),
    ];
    query
      .mockResolvedValueOnce({ rows: rules })
      .mockResolvedValueOnce({ rows: [] });
    forwardRuleMessage.mockResolvedValue('sent');
    mockImap.bulkMoveMessages.mockResolvedValue({
      failed: [],
      uidMap: new Map([[100, 200]]),
    });

    const result = await applyInboxRules([mkMsg()], account, mockImap);

    expect(forwardRuleMessage.mock.invocationCallOrder[0])
      .toBeLessThan(mockImap.bulkMoveMessages.mock.invocationCallOrder[0]);
    expect(result.remaining).toHaveLength(0);
  });

  it('attempts all matching forwards before suppressing destinations', async () => {
    const rules = [
      mkRule([
        { type: 'move', value: 'INBOX/Processed' },
      ], { id: 'rule-destination' }),
      mkRule([
        { type: 'forward', value: 'first@example.com' },
      ], { id: 'rule-forward-1' }),
      mkRule([
        { type: 'forward', value: 'second@example.com' },
      ], { id: 'rule-forward-2' }),
    ];
    query.mockResolvedValueOnce({ rows: rules });
    forwardRuleMessage
      .mockRejectedValueOnce(new Error('Forward delivery failed'))
      .mockResolvedValueOnce('sent');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const result = await applyInboxRules([mkMsg()], account, mockImap);

      expect(forwardRuleMessage).toHaveBeenCalledTimes(2);
      expect(forwardRuleMessage.mock.calls.map(([input]) => input.ruleId))
        .toEqual(['rule-forward-1', 'rule-forward-2']);
      expect(mockImap.bulkMoveMessages).not.toHaveBeenCalled();
      expect(result.remaining).toHaveLength(1);
      expect(consoleError).toHaveBeenCalledTimes(1);
    } finally {
      consoleError.mockRestore();
    }
  });

  it('does not forward an unread rule after an earlier rule marks the message read', async () => {
    const rules = [
      mkRule([
        { type: 'mark_read', value: '' },
      ], { id: 'rule-mark-read' }),
      mkRule([
        { type: 'forward', value: 'recipient@example.com' },
      ], {
        id: 'rule-forward-unread',
        conditions: [{ field: 'read_status', value: 'unread' }],
      }),
    ];
    query
      .mockResolvedValueOnce({ rows: rules })
      .mockResolvedValueOnce({ rows: [] });
    mockImap.setFlag.mockResolvedValue(undefined);

    const result = await applyInboxRules(
      [mkMsg({ is_read: false })],
      account,
      mockImap
    );

    expect(forwardRuleMessage).not.toHaveBeenCalled();
    expect(result.mutedIds.has('msg-1')).toBe(true);
  });

  it('forwards a read rule after an earlier rule marks the message read', async () => {
    const rules = [
      mkRule([
        { type: 'mark_read', value: '' },
      ], { id: 'rule-mark-read' }),
      mkRule([
        { type: 'forward', value: 'recipient@example.com' },
      ], {
        id: 'rule-forward-read',
        conditions: [{ field: 'read_status', value: 'read' }],
      }),
    ];
    query
      .mockResolvedValueOnce({ rows: rules })
      .mockResolvedValueOnce({ rows: [] });
    forwardRuleMessage.mockResolvedValue('sent');
    mockImap.setFlag.mockResolvedValue(undefined);

    const result = await applyInboxRules(
      [mkMsg({ is_read: false })],
      account,
      mockImap
    );

    expect(forwardRuleMessage).toHaveBeenCalledWith(expect.objectContaining({
      ruleId: 'rule-forward-read',
      recipient: 'recipient@example.com',
    }));
    expect(result.mutedIds.has('msg-1')).toBe(true);
  });
});

describe('applyInboxRules — blank condition value never matches', () => {
  it('does not fire a move rule when the condition value is an empty string', async () => {
    const rule = mkRule(
      [{ type: 'move', value: 'INBOX/Work' }],
      { conditions: [{ field: 'from', operator: 'contains', value: '' }] }
    );
    query.mockResolvedValueOnce({ rows: [rule] });

    const result = await applyInboxRules([mkMsg()], account, mockImap);

    expect(result.remaining).toHaveLength(1); // message stays in inbox
    expect(mockImap.bulkMoveMessages).not.toHaveBeenCalled();
  });

  it('does not fire a delete rule when the subject condition value is whitespace', async () => {
    const rule = mkRule(
      [{ type: 'delete', value: '' }],
      { conditions: [{ field: 'subject', operator: 'starts_with', value: '   ' }] }
    );
    query.mockResolvedValueOnce({ rows: [rule] });

    const result = await applyInboxRules([mkMsg()], account, mockImap);

    expect(result.remaining).toHaveLength(1);
    expect(mockImap.bulkMoveMessages).not.toHaveBeenCalled();
  });
});

describe('applyInboxRules — read_status condition', () => {
  it('fires a read-matching rule when the message is read', async () => {
    const rule = mkRule(
      [{ type: 'move', value: 'INBOX/Trash' }],
      { conditions: [{ field: 'read_status', value: 'read' }] }
    );
    query.mockResolvedValueOnce({ rows: [rule] });
    query.mockResolvedValue({ rows: [] });
    mockImap.bulkMoveMessages.mockResolvedValue({ failed: [], uidMap: new Map([[100, 200]]) });

    const result = await applyInboxRules([mkMsg({ is_read: true })], account, mockImap);

    expect(mockImap.bulkMoveMessages).toHaveBeenCalledTimes(1);
    expect(result.remaining).toHaveLength(0);
  });

  it('does not fire a read-matching rule when the message is unread', async () => {
    const rule = mkRule(
      [{ type: 'move', value: 'INBOX/Trash' }],
      { conditions: [{ field: 'read_status', value: 'read' }] }
    );
    query.mockResolvedValueOnce({ rows: [rule] });

    const result = await applyInboxRules([mkMsg({ is_read: false })], account, mockImap);

    expect(mockImap.bulkMoveMessages).not.toHaveBeenCalled();
    expect(result.remaining).toHaveLength(1);
  });

  it('fires an unread-matching rule when the message is unread', async () => {
    const rule = mkRule(
      [{ type: 'move', value: 'INBOX/Trash' }],
      { conditions: [{ field: 'read_status', value: 'unread' }] }
    );
    query.mockResolvedValueOnce({ rows: [rule] });
    query.mockResolvedValue({ rows: [] });
    mockImap.bulkMoveMessages.mockResolvedValue({ failed: [], uidMap: new Map([[100, 200]]) });

    const result = await applyInboxRules([mkMsg({ is_read: false })], account, mockImap);

    expect(mockImap.bulkMoveMessages).toHaveBeenCalledTimes(1);
    expect(result.remaining).toHaveLength(0);
  });
});

describe('applyInboxRules — malformed condition does not abort other rules', () => {
  it('skips the malformed rule and still applies a subsequent valid rule', async () => {
    const badRule = {
      ...mkRule([{ type: 'mark_read', value: '' }], { id: 'rule-bad' }),
      conditions: [null], // null condition would throw in evaluateCondition
    };
    const goodRule = mkRule(
      [{ type: 'move', value: 'INBOX/Work' }],
      { id: 'rule-good', stop_processing: false }
    );
    query
      .mockResolvedValueOnce({ rows: [badRule, goodRule] })  // getRulesForAccount
      .mockResolvedValueOnce({ rows: [] });                    // UPDATE folder (move)
    mockImap.bulkMoveMessages.mockResolvedValue({ failed: [], uidMap: new Map() });

    const result = await applyInboxRules([mkMsg()], account, mockImap);

    // good rule fired, message removed from inbox
    expect(result.remaining).toHaveLength(0);
    expect(mockImap.bulkMoveMessages).toHaveBeenCalledOnce();
  });
});

describe('applyInboxRules — destination action no-ops do not remove message', () => {
  it('leaves message in inbox when move action has a blank destination', async () => {
    const rule = mkRule([{ type: 'move', value: '' }]);
    query.mockResolvedValueOnce({ rows: [rule] });

    const result = await applyInboxRules([mkMsg()], account, mockImap);

    expect(result.remaining).toHaveLength(1);
    expect(mockImap.bulkMoveMessages).not.toHaveBeenCalled();
  });

  it('leaves message in inbox when archive folder is not configured', async () => {
    const rule = mkRule([{ type: 'archive', value: '' }]);
    query.mockResolvedValueOnce({ rows: [rule] });
    resolveArchiveFolder.mockResolvedValue(null);

    const result = await applyInboxRules([mkMsg()], account, mockImap);

    expect(result.remaining).toHaveLength(1);
    expect(mockImap.bulkMoveMessages).not.toHaveBeenCalled();
  });
});

describe('applyInboxRules — archive to Gmail All Mail', () => {
  it('deletes the message row instead of re-homing it into the All Mail folder', async () => {
    const rule = mkRule([{ type: 'archive', value: '' }]);
    query
      .mockResolvedValueOnce({ rows: [rule] })                  // getRulesForAccount
      .mockResolvedValueOnce({ rows: [] });                      // DELETE FROM messages
    resolveArchiveFolder.mockResolvedValue('[Gmail]/All Mail');
    isAllMailFolder.mockResolvedValue(true);
    mockImap.bulkMoveMessages.mockResolvedValue({ failed: [], uidMap: new Map([[100, 200]]) });

    const result = await applyInboxRules([mkMsg({ is_read: false })], account, mockImap);

    expect(result.remaining).toHaveLength(0); // message removed from inbox
    const deleteCall = query.mock.calls[1];
    expect(deleteCall[0]).toMatch(/DELETE FROM messages/);
    expect(deleteCall[1]).toEqual(['msg-1']);
    // Source folder count decrements; All Mail destination count is never touched.
    expect(adjustFolderCounts).toHaveBeenCalledWith('acc-1', 'INBOX', -1, -1);
    expect(adjustFolderCounts).toHaveBeenCalledTimes(1);
  });
});

describe('applyInboxRules — UID update after move', () => {
  it('updates both folder and uid when uidMap contains the new uid', async () => {
    const rule = mkRule([{ type: 'move', value: 'INBOX/Work' }]);
    query
      .mockResolvedValueOnce({ rows: [rule] })  // getRulesForAccount
      .mockResolvedValueOnce({ rows: [] });       // UPDATE folder+uid (move)
    mockImap.bulkMoveMessages.mockResolvedValue({
      failed: [],
      uidMap: new Map([[100, 789]]),
    });

    const result = await applyInboxRules([mkMsg()], account, mockImap);

    expect(result.remaining).toHaveLength(0); // message removed from inbox
    const updateCall = query.mock.calls[1];
    expect(updateCall[0]).toMatch(/uid/i); // SQL includes uid update
    expect(updateCall[1]).toEqual(['INBOX/Work', 789, 'msg-1']);
  });

  it('updates only folder when uidMap is empty (no UIDPLUS)', async () => {
    const rule = mkRule([{ type: 'move', value: 'INBOX/Work' }]);
    query
      .mockResolvedValueOnce({ rows: [rule] })
      .mockResolvedValueOnce({ rows: [] });
    mockImap.bulkMoveMessages.mockResolvedValue({
      failed: [],
      uidMap: new Map(), // empty — non-UIDPLUS server
    });

    const result = await applyInboxRules([mkMsg()], account, mockImap);

    expect(result.remaining).toHaveLength(0);
    const updateCall = query.mock.calls[1];
    expect(updateCall[1]).toEqual(['INBOX/Work', 'msg-1']); // only folder, no uid
  });
});

describe('applyInboxRules — destination action deduplication', () => {
  it('executes only the first destination action when a legacy rule has move + archive', async () => {
    const rule = mkRule([
      { type: 'move', value: 'INBOX/Work' },
      { type: 'archive', value: '' },
    ]);
    query
      .mockResolvedValueOnce({ rows: [rule] })  // getRulesForAccount
      .mockResolvedValueOnce({ rows: [] });       // UPDATE folder (move)
    // resolveArchiveFolder returns a valid path — if archive action ran it would
    // cause a second bulkMoveMessages call, making the assertion below fail
    resolveArchiveFolder.mockResolvedValue('Archive');
    mockImap.bulkMoveMessages.mockResolvedValue({ failed: [] });

    await applyInboxRules([mkMsg()], account, mockImap);

    expect(mockImap.bulkMoveMessages).toHaveBeenCalledOnce();
    expect(mockImap.bulkMoveMessages).toHaveBeenCalledWith(account, [100], 'INBOX', 'INBOX/Work');
  });

  it('executes only the first destination action when a legacy rule has move + delete', async () => {
    const rule = mkRule([
      { type: 'move', value: 'INBOX/Archive' },
      { type: 'delete', value: '' },
    ]);
    query
      .mockResolvedValueOnce({ rows: [rule] })
      .mockResolvedValueOnce({ rows: [] });
    mockImap.bulkMoveMessages.mockResolvedValue({ failed: [] });

    await applyInboxRules([mkMsg()], account, mockImap);

    expect(mockImap.bulkMoveMessages).toHaveBeenCalledOnce();
    expect(mockImap.bulkMoveMessages).toHaveBeenCalledWith(account, [100], 'INBOX', 'INBOX/Archive');
  });

  it('skips subsequent destination actions even when the first one fails', async () => {
    // If move fails due to a bad path, archive must not run as a silent fallback.
    const rule = mkRule([
      { type: 'move', value: 'INBOX/NonExistent' },
      { type: 'archive', value: '' },
    ]);
    query.mockResolvedValueOnce({ rows: [rule] });
    resolveArchiveFolder.mockResolvedValue('Archive');
    mockImap.bulkMoveMessages.mockResolvedValue({ failed: [100] }); // move fails

    await applyInboxRules([mkMsg()], account, mockImap);

    // move was attempted once and failed; archive must not have been attempted
    expect(mockImap.bulkMoveMessages).toHaveBeenCalledOnce();
    expect(resolveArchiveFolder).not.toHaveBeenCalled();
  });

  it('still executes non-destination actions alongside a destination action', async () => {
    const rule = mkRule([
      { type: 'mark_read', value: '' },
      { type: 'move', value: 'INBOX/Work' },
    ]);
    query
      .mockResolvedValueOnce({ rows: [rule] })  // getRulesForAccount
      .mockResolvedValueOnce({ rows: [] })        // UPDATE is_read (mark_read)
      .mockResolvedValueOnce({ rows: [] });        // UPDATE folder (move)
    mockImap.bulkMoveMessages.mockResolvedValue({ failed: [] });
    mockImap.setFlag.mockResolvedValue(undefined);

    await applyInboxRules([mkMsg()], account, mockImap);

    expect(mockImap.bulkMoveMessages).toHaveBeenCalledOnce();
    expect(pushProviderMessageFlag).toHaveBeenCalledWith(expect.objectContaining({ account, uid: 100, folder: 'INBOX', flag: '\\Seen', value: true }));
  });
});

describe('applyInboxRules — already-relocated message skips subsequent rules', () => {
  it('does not apply a second MOVE rule after the first rule moved the message', async () => {
    const rule1 = mkRule(
      [{ type: 'move', value: 'INBOX/Work' }],
      { id: 'rule-1', stop_processing: false }
    );
    const rule2 = mkRule(
      [{ type: 'move', value: 'INBOX/Spam' }],
      { id: 'rule-2', stop_processing: false }
    );
    query
      .mockResolvedValueOnce({ rows: [rule1, rule2] }) // getRulesForAccount
      .mockResolvedValueOnce({ rows: [] });              // UPDATE folder (rule1 move)
    mockImap.bulkMoveMessages.mockResolvedValue({ failed: [], uidMap: new Map([[100, 200]]) });

    const result = await applyInboxRules([mkMsg()], account, mockImap);

    // message removed from remaining; second move never fired
    expect(result.remaining).toHaveLength(0);
    expect(mockImap.bulkMoveMessages).toHaveBeenCalledOnce();
    expect(mockImap.bulkMoveMessages).toHaveBeenCalledWith(account, [100], 'INBOX', 'INBOX/Work');
  });

  it('applies a subsequent mark_read rule even after an earlier rule moved the message', async () => {
    // Real-world scenario: rule 1 moves to a folder, rule 2 marks as read.
    // Both share the same condition. mark_read should still apply because it
    // operates on msg.id (not the stale INBOX uid) and is not a destination action.
    const rule1 = mkRule(
      [{ type: 'move', value: 'INBOX/Work' }],
      { id: 'rule-1', stop_processing: false }
    );
    const rule2 = mkRule(
      [{ type: 'mark_read', value: '' }],
      { id: 'rule-2', stop_processing: false }
    );
    query
      .mockResolvedValueOnce({ rows: [rule1, rule2] }) // getRulesForAccount
      .mockResolvedValueOnce({ rows: [] })               // UPDATE folder+uid (rule1 move)
      .mockResolvedValueOnce({ rows: [] });               // UPDATE is_read (rule2 mark_read)
    mockImap.bulkMoveMessages.mockResolvedValue({ failed: [], uidMap: new Map([[100, 200]]) });
    mockImap.setFlag.mockResolvedValue(undefined);

    const result = await applyInboxRules([mkMsg()], account, mockImap);

    expect(result.remaining).toHaveLength(0); // message still moved
    // Local flag persistence belongs to the durable writer; rules only fetch and move.
    expect(query).toHaveBeenCalledTimes(2);
    expect(pushProviderMessageFlag).toHaveBeenCalledWith(expect.objectContaining({ account, uid: 200, folder: 'INBOX/Work', flag: '\\Seen', value: true }));
  });

  it('does not double-decrement unread count when mark_read fires before move (reversed priority)', async () => {
    // Rule 1 (priority 0): mark_read. Rule 2 (priority 1): move.
    // mark_read must set msg.is_read = true in-memory so the subsequent move's
    // wasUnread check sees the updated state and does not decrement unread again.
    const rule1 = mkRule(
      [{ type: 'mark_read', value: '' }],
      { id: 'rule-1', stop_processing: false }
    );
    const rule2 = mkRule(
      [{ type: 'move', value: 'INBOX/Work' }],
      { id: 'rule-2', stop_processing: false }
    );
    query
      .mockResolvedValueOnce({ rows: [rule1, rule2] }) // getRulesForAccount
      .mockResolvedValueOnce({ rows: [] })               // UPDATE is_read (rule1 mark_read)
      .mockResolvedValueOnce({ rows: [] });               // UPDATE folder+uid (rule2 move)
    mockImap.setFlag.mockResolvedValue(undefined);
    mockImap.bulkMoveMessages.mockResolvedValue({ failed: [], uidMap: new Map([[100, 200]]) });

    await applyInboxRules([mkMsg({ is_read: false })], account, mockImap);

    // The durable writer recounted INBOX; the later move must not decrement unread again.
    expect(adjustFolderCounts).not.toHaveBeenCalledWith('acc-1', 'INBOX', 0, -1);
    expect(adjustFolderCounts).toHaveBeenCalledWith('acc-1', 'INBOX', -1, 0);  // move source (no unread delta)
    expect(adjustFolderCounts).toHaveBeenCalledWith('acc-1', 'INBOX/Work', 1, 0); // move dest (no unread delta)
    expect(adjustFolderCounts).toHaveBeenCalledTimes(2);
  });
});

describe('applyInboxRules — mutedIds for mark_read', () => {
  it('adds message id to mutedIds when mark_read rule applies', async () => {
    const rule = mkRule([{ type: 'mark_read', value: '' }]);
    query
      .mockResolvedValueOnce({ rows: [rule] }) // getRulesForAccount
      .mockResolvedValueOnce({ rows: [] });     // UPDATE is_read
    mockImap.setFlag.mockResolvedValue(undefined);

    const result = await applyInboxRules([mkMsg()], account, mockImap);

    expect(result.remaining).toHaveLength(1); // message stays in inbox
    expect(result.mutedIds.has('msg-1')).toBe(true);
  });

  it('does not add message id to mutedIds when only star rule applies', async () => {
    const rule = mkRule([{ type: 'star', value: '' }]);
    query
      .mockResolvedValueOnce({ rows: [rule] }) // getRulesForAccount
      .mockResolvedValueOnce({ rows: [] });     // UPDATE is_starred
    mockImap.setFlag.mockResolvedValue(undefined);

    const result = await applyInboxRules([mkMsg()], account, mockImap);

    expect(result.remaining).toHaveLength(1);
    expect(result.mutedIds.has('msg-1')).toBe(false);
  });

  it('returns empty mutedIds when no rules match', async () => {
    query.mockResolvedValueOnce({ rows: [] }); // no rules

    const result = await applyInboxRules([mkMsg()], account, mockImap);

    expect(result.remaining).toHaveLength(1);
    expect(result.mutedIds.size).toBe(0);
  });
});

describe('applyInboxRules — adjustFolderCounts on action', () => {
  it('calls adjustFolderCounts for source and destination after a successful move', async () => {
    const rule = mkRule([{ type: 'move', value: 'INBOX/Work' }]);
    query
      .mockResolvedValueOnce({ rows: [rule] })
      .mockResolvedValueOnce({ rows: [] });
    mockImap.bulkMoveMessages.mockResolvedValue({ failed: [], uidMap: new Map([[100, 200]]) });

    await applyInboxRules([mkMsg({ is_read: false })], account, mockImap);

    // unread message moved: source loses 1 total and 1 unread; dest gains 1 of each
    expect(adjustFolderCounts).toHaveBeenCalledWith('acc-1', 'INBOX', -1, -1);
    expect(adjustFolderCounts).toHaveBeenCalledWith('acc-1', 'INBOX/Work', 1, 1);
  });

  it('calls adjustFolderCounts with zero unread delta when message is already read', async () => {
    const rule = mkRule([{ type: 'move', value: 'INBOX/Work' }]);
    query
      .mockResolvedValueOnce({ rows: [rule] })
      .mockResolvedValueOnce({ rows: [] });
    mockImap.bulkMoveMessages.mockResolvedValue({ failed: [], uidMap: new Map([[100, 200]]) });

    await applyInboxRules([mkMsg({ is_read: true })], account, mockImap);

    expect(adjustFolderCounts).toHaveBeenCalledWith('acc-1', 'INBOX', -1, 0);
    expect(adjustFolderCounts).toHaveBeenCalledWith('acc-1', 'INBOX/Work', 1, 0);
  });

  it('leaves read-rule folder recounting to the durable writer', async () => {
    const rule = mkRule([{ type: 'mark_read', value: '' }]);
    query
      .mockResolvedValueOnce({ rows: [rule] })
      .mockResolvedValueOnce({ rows: [] });
    mockImap.setFlag.mockResolvedValue(undefined);

    await applyInboxRules([mkMsg({ is_read: false })], account, mockImap);

    expect(pushProviderMessageFlag).toHaveBeenCalledWith(expect.objectContaining({ flag: '\\Seen', value: true }));
    expect(adjustFolderCounts).not.toHaveBeenCalled();
  });

  it('does not call adjustFolderCounts for mark_read when message is already read', async () => {
    const rule = mkRule([{ type: 'mark_read', value: '' }]);
    query
      .mockResolvedValueOnce({ rows: [rule] })
      .mockResolvedValueOnce({ rows: [] });
    mockImap.setFlag.mockResolvedValue(undefined);

    await applyInboxRules([mkMsg({ is_read: true })], account, mockImap);

    expect(adjustFolderCounts).not.toHaveBeenCalled();
  });
});

describe('applyInboxRules — from not_contains requires both name and email to not match', () => {
  it('does not fire when email contains the value even if name does not', async () => {
    // Buggy OR semantics: name "Alice" doesn't contain "example.com", so the rule
    // would fire even though fromEmail does contain it. Correct AND semantics: neither
    // email NOR name must contain the value.
    const rule = mkRule(
      [{ type: 'move', value: 'INBOX/Filtered' }],
      { conditions: [{ field: 'from', operator: 'not_contains', value: 'example.com' }] }
    );
    query.mockResolvedValueOnce({ rows: [rule] });

    const msg = mkMsg({ fromEmail: 'alice@example.com', fromName: 'Alice' });
    const result = await applyInboxRules([msg], account, mockImap);

    // email contains 'example.com' → condition false → no move
    expect(result.remaining).toHaveLength(1);
    expect(mockImap.bulkMoveMessages).not.toHaveBeenCalled();
  });

  it('fires when neither email nor name contains the value', async () => {
    const rule = mkRule(
      [{ type: 'move', value: 'INBOX/Filtered' }],
      { conditions: [{ field: 'from', operator: 'not_contains', value: 'example.com' }] }
    );
    query
      .mockResolvedValueOnce({ rows: [rule] })
      .mockResolvedValueOnce({ rows: [] });
    mockImap.bulkMoveMessages.mockResolvedValue({ failed: [], uidMap: new Map() });

    const msg = mkMsg({ fromEmail: 'alice@other.net', fromName: 'Alice' });
    const result = await applyInboxRules([msg], account, mockImap);

    // neither field contains 'example.com' → condition true → move fires
    expect(result.remaining).toHaveLength(0);
    expect(mockImap.bulkMoveMessages).toHaveBeenCalledOnce();
  });
});

describe('applyInboxRules — to not_contains requires all recipients to not match', () => {
  it('does not fire when any recipient address contains the value', async () => {
    // Buggy some() semantics: addr B doesn't contain 'filtered', so some() returns true
    // for that element → rule fires even though addr A does contain 'filtered'.
    // Correct every() semantics: ALL recipients must not contain the value.
    const rule = mkRule(
      [{ type: 'move', value: 'INBOX/Filtered' }],
      { conditions: [{ field: 'to', operator: 'not_contains', value: 'filtered' }] }
    );
    query.mockResolvedValueOnce({ rows: [rule] });

    const msg = mkMsg({
      to: [
        { email: 'a@filtered.com', name: 'A' },
        { email: 'b@other.com', name: 'B' },
      ],
    });
    const result = await applyInboxRules([msg], account, mockImap);

    // addr A contains 'filtered' → condition false → no move
    expect(result.remaining).toHaveLength(1);
    expect(mockImap.bulkMoveMessages).not.toHaveBeenCalled();
  });

  it('fires when all recipients and their names do not contain the value', async () => {
    const rule = mkRule(
      [{ type: 'move', value: 'INBOX/Filtered' }],
      { conditions: [{ field: 'to', operator: 'not_contains', value: 'filtered' }] }
    );
    query
      .mockResolvedValueOnce({ rows: [rule] })
      .mockResolvedValueOnce({ rows: [] });
    mockImap.bulkMoveMessages.mockResolvedValue({ failed: [], uidMap: new Map() });

    const msg = mkMsg({
      to: [
        { email: 'a@other.com', name: 'Alice' },
        { email: 'b@other.net', name: 'Bob' },
      ],
    });
    const result = await applyInboxRules([msg], account, mockImap);

    // no recipient contains 'filtered' → condition true → move fires
    expect(result.remaining).toHaveLength(0);
    expect(mockImap.bulkMoveMessages).toHaveBeenCalledOnce();
  });
});


describe('applyInboxRules — unconfirmed durable flag writes', () => {
  it.each(['pending', 'outcome_unknown', 'permanent'] as const)('does not mark or mute a %s read result', async status => {
    query.mockResolvedValue({ rows: [mkRule([{ type: 'mark_read' }])] });
    vi.mocked(pushProviderMessageFlag).mockResolvedValue({ status });
    const message = mkMsg();
    const result = await applyInboxRules([message], account, mockImap);
    expect(message.is_read).toBe(false);
    expect(result.mutedIds.has(message.id)).toBe(false);
    expect(adjustFolderCounts).not.toHaveBeenCalled();
    expect(mockImap.setFlag).not.toHaveBeenCalled();
    expect(query.mock.calls.some(([sql]) => sql.includes('UPDATE messages SET is_read'))).toBe(false);
  });

  it('awaits the durable response before a later rule moves the message', async () => {
    const events: string[] = [];
    query.mockResolvedValue({ rows: [mkRule([{ type: 'mark_read' }, { type: 'move', value: 'Archive' }])] });
    vi.mocked(pushProviderMessageFlag).mockImplementation(async () => { events.push('confirmed'); return { status: 'confirmed' }; });
    mockImap.bulkMoveMessages.mockImplementation(async () => { events.push('move'); return { failed: [], uidMap: new Map([[100, 200]]) }; });
    await applyInboxRules([mkMsg()], account, mockImap);
    expect(events).toEqual(['confirmed', 'move']);
    expect(mockImap.setFlag).not.toHaveBeenCalled();
  });
});

describe('applyInboxRules — page action batching', () => {
  it('moves a whole page with one provider move per destination', async () => {
    const rule = mkRule([{ type: 'move', value: 'INBOX/Processed' }]);
    query
      .mockResolvedValueOnce({ rows: [rule] })
      .mockResolvedValue({ rows: [] });
    mockImap.bulkMoveMessages.mockResolvedValue({
      failed: [],
      uidMap: new Map([[100, 200], [101, 201], [102, 202]]),
    });

    const messages = [
      mkMsg({ id: 'msg-1', uid: 100 }),
      mkMsg({ id: 'msg-2', uid: 101 }),
      mkMsg({ id: 'msg-3', uid: 102 }),
    ];
    const result = await applyInboxRules(messages, account, mockImap);

    expect(mockImap.bulkMoveMessages).toHaveBeenCalledOnce();
    expect(mockImap.bulkMoveMessages).toHaveBeenCalledWith(account, [100, 101, 102], 'INBOX', 'INBOX/Processed');
    expect(result.remaining).toHaveLength(0);
    const folderUpdates = query.mock.calls.filter(([sql]) => String(sql).startsWith('UPDATE messages SET folder = $1, uid = $2'));
    expect(folderUpdates.map(([, params]) => params)).toEqual([
      ['INBOX/Processed', 200, 'msg-1'],
      ['INBOX/Processed', 201, 'msg-2'],
      ['INBOX/Processed', 202, 'msg-3'],
    ]);
  });

  it('keeps a failed uid out of the batch result while its siblings still move', async () => {
    const rule = mkRule([{ type: 'move', value: 'INBOX/Processed' }]);
    query
      .mockResolvedValueOnce({ rows: [rule] })
      .mockResolvedValue({ rows: [] });
    mockImap.bulkMoveMessages.mockResolvedValue({
      failed: [101],
      uidMap: new Map([[100, 200], [102, 202]]),
    });

    const messages = [
      mkMsg({ id: 'msg-1', uid: 100 }),
      mkMsg({ id: 'msg-2', uid: 101 }),
      mkMsg({ id: 'msg-3', uid: 102 }),
    ];
    const result = await applyInboxRules(messages, account, mockImap);

    expect(result.remaining.map(message => message.id)).toEqual(['msg-2']);
    expect(query.mock.calls.some(([sql, params]) =>
      String(sql).startsWith('UPDATE messages SET folder = $1, uid = $2') && (params as unknown[])[2] === 'msg-2')).toBe(false);
  });

  it('dispatches one flag batch for a page of mark_read matches', async () => {
    const rule = mkRule([{ type: 'mark_read' }]);
    query.mockResolvedValue({ rows: [rule] });

    const messages = [
      mkMsg({ id: 'msg-1', uid: 100 }),
      mkMsg({ id: 'msg-2', uid: 101 }),
      mkMsg({ id: 'msg-3', uid: 102 }),
    ];
    const result = await applyInboxRules(messages, account, mockImap);

    expect(pushProviderMessageFlag).not.toHaveBeenCalled();
    expect(pushProviderMessageFlags).toHaveBeenCalledOnce();
    expect(pushProviderMessageFlags).toHaveBeenCalledWith([
      { userId: 'user-1', accountId: 'acc-1', messageId: 'msg-1', flag: '\\Seen', value: true },
      { userId: 'user-1', accountId: 'acc-1', messageId: 'msg-2', flag: '\\Seen', value: true },
      { userId: 'user-1', accountId: 'acc-1', messageId: 'msg-3', flag: '\\Seen', value: true },
    ], expect.anything());
    expect([...result.mutedIds].sort()).toEqual(['msg-1', 'msg-2', 'msg-3']);
  });

  it('hydrates missing IMAP bodies with bounded concurrency', async () => {
    const messages = Array.from({ length: 6 }, (_, index) => mkMsg({ id: `msg-${index + 1}`, uid: 100 + index }));
    const rule = mkRule([{ type: 'mark_read' }], {
      conditions: [{ field: 'body', operator: 'contains', value: 'invoice' }],
    });
    query
      .mockResolvedValueOnce({ rows: [rule] })
      .mockResolvedValueOnce({ rows: messages.map(message => ({ id: message.id, body_text: null })) });
    query.mockImplementation(async (sql, params) => {
      if (String(sql).includes('FROM messages m JOIN email_accounts a')) {
        return { rows: [{
          id: account.id, user_id: account.user_id, uid: params?.[3], folder: params?.[4],
          row_version: 1, body_text: null, body_html: null,
        }] };
      }
      if (String(sql).includes('UPDATE messages m')) return { rows: [{ body_text: 'invoice' }] };
      return { rows: [] };
    });
    let active = 0;
    let peak = 0;
    const port = mockImapManager({
      ...mockImap,
      fetchMessageBody: vi.fn(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise(resolve => setTimeout(resolve, 5));
        active -= 1;
        return { text: 'invoice' };
      }),
    });

    await applyInboxRules(messages, account, port);

    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
  });
});
