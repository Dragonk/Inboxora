import { afterAll, beforeAll, beforeEach, describe, it, expect, vi } from 'vitest';

vi.mock('../services/db.js', () => ({ query: vi.fn() }));
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (req: { session?: { userId?: string } }, _res: unknown, next: () => void) => { req.session = { userId: 'user-1' }; next(); },
}));
vi.mock('../services/inboxRules.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/inboxRules.js')>()),
  applyInboxRules: vi.fn(),
}));

import express from 'express';
import rulesRoutes, {
  normalizeActions,
  validateActions,
  validateConditions,
} from './rules.js';
import { query as __mock_query } from '../services/db.js';
import { applyInboxRules as __mock_applyInboxRules } from '../services/inboxRules.js';
import type { Server } from 'node:http';
import { listeningPort } from '../test/net.js';

const query = vi.mocked(__mock_query);
const applyInboxRules = vi.mocked(__mock_applyInboxRules);

describe('validateConditions', () => {
  it('returns null for a well-formed condition', () => {
    expect(validateConditions([{ field: 'subject', operator: 'contains', value: 'invoice' }])).toBeNull();
  });

  it('returns null for has_attachment which has no value', () => {
    expect(validateConditions([{ field: 'has_attachment', operator: 'equals', value: '' }])).toBeNull();
  });

  it('returns an error when a string-match condition has a blank value', () => {
    expect(validateConditions([{ field: 'from', operator: 'contains', value: '' }])).toBeTruthy();
    expect(validateConditions([{ field: 'subject', operator: 'contains', value: '   ' }])).toBeTruthy();
    expect(validateConditions([{ field: 'body', operator: 'contains', value: '' }])).toBeTruthy();
  });

  it('returns an error for a null condition entry', () => {
    expect(validateConditions([null])).toBeTruthy();
  });

  it('returns an error when field is not a string', () => {
    expect(validateConditions([{ field: 42, operator: 'contains', value: 'x' }])).toBeTruthy();
  });

  it('returns null for an empty conditions array', () => {
    expect(validateConditions([])).toBeNull();
  });

  it('returns null for a read_status condition with value "read"', () => {
    expect(validateConditions([{ field: 'read_status', value: 'read' }])).toBeNull();
  });

  it('returns null for a read_status condition with value "unread"', () => {
    expect(validateConditions([{ field: 'read_status', value: 'unread' }])).toBeNull();
  });

  it('returns an error for a read_status condition with a missing or invalid value', () => {
    expect(validateConditions([{ field: 'read_status' }])).toBeTruthy();
    expect(validateConditions([{ field: 'read_status', value: '' }])).toBeTruthy();
    expect(validateConditions([{ field: 'read_status', value: 'maybe' }])).toBeTruthy();
  });
});

describe('normalizeActions', () => {
  it('returns actions unchanged when there are no destination actions', () => {
    const actions = [{ type: 'mark_read', value: '' }, { type: 'star', value: '' }];
    expect(normalizeActions(actions)).toEqual(actions);
  });

  it('returns actions unchanged when there is exactly one destination action', () => {
    const actions = [{ type: 'mark_read', value: '' }, { type: 'move', value: 'INBOX/Work' }];
    expect(normalizeActions(actions)).toEqual(actions);
  });

  it('keeps only the first destination action when move and archive are both present', () => {
    const actions = [{ type: 'move', value: 'INBOX/Work' }, { type: 'archive', value: '' }];
    expect(normalizeActions(actions)).toEqual([{ type: 'move', value: 'INBOX/Work' }]);
  });

  it('keeps only the first destination action when archive and delete are both present', () => {
    const actions = [{ type: 'archive', value: '' }, { type: 'delete', value: '' }];
    expect(normalizeActions(actions)).toEqual([{ type: 'archive', value: '' }]);
  });

  it('keeps only the first destination action when all three are present', () => {
    const actions = [
      { type: 'move', value: 'INBOX/Work' },
      { type: 'archive', value: '' },
      { type: 'delete', value: '' },
    ];
    expect(normalizeActions(actions)).toEqual([{ type: 'move', value: 'INBOX/Work' }]);
  });

  it('preserves non-destination actions that appear after the first destination action', () => {
    const actions = [
      { type: 'mark_read', value: '' },
      { type: 'move', value: 'INBOX/Work' },
      { type: 'star', value: '' },
      { type: 'archive', value: '' },
    ];
    expect(normalizeActions(actions)).toEqual([
      { type: 'mark_read', value: '' },
      { type: 'move', value: 'INBOX/Work' },
      { type: 'star', value: '' },
    ]);
  });

  it('returns an empty array for an empty input', () => {
    expect(normalizeActions([])).toEqual([]);
  });

  it('trims whitespace from move destination values', () => {
    const actions = [{ type: 'move', value: '  INBOX/Work  ' }];
    expect(normalizeActions(actions)).toEqual([{ type: 'move', value: 'INBOX/Work' }]);
  });

  it('does not modify non-move action values', () => {
    const actions = [{ type: 'mark_read', value: '  ' }, { type: 'star', value: '' }];
    expect(normalizeActions(actions)).toEqual(actions);
  });

  it('drops null entries without throwing', () => {
    const actions = [null, { type: 'move', value: 'INBOX/Work' }];
    expect(normalizeActions(actions)).toEqual([{ type: 'move', value: 'INBOX/Work' }]);
  });

  it('drops entries with a non-string type without throwing', () => {
    const actions = [{ type: 42 }, { type: 'move', value: 'INBOX/Work' }];
    expect(normalizeActions(actions)).toEqual([{ type: 'move', value: 'INBOX/Work' }]);
  });

  it('handles a non-string move value without throwing', () => {
    const actions = [{ type: 'move', value: 123 }];
    expect(normalizeActions(actions)).toEqual([{ type: 'move', value: 123 }]);
  });
});

describe('forward actions', () => {
  it('trims one valid forwarding recipient', () => {
    expect(normalizeActions([
      { type: 'forward', value: '  recipient@example.com  ' },
    ])).toEqual([
      { type: 'forward', value: 'recipient@example.com' },
    ]);
    expect(validateActions(normalizeActions([
      { type: 'forward', value: 'recipient@example.com' },
    ]))).toBeNull();
  });

  it.each([
    '',
    'not-an-address',
    'first@example.com,second@example.com',
    'recipient@example.com\r\nBcc: hidden@example.com',
  ])('rejects invalid forward recipient %j', value => {
    expect(validateActions([{ type: 'forward', value }]))
      .toBe('Forward action requires one valid email address');
  });

  it('keeps only the first forward action from a direct API payload', () => {
    expect(normalizeActions([
      { type: 'forward', value: 'first@example.com' },
      { type: 'forward', value: 'second@example.com' },
    ])).toEqual([
      { type: 'forward', value: 'first@example.com' },
    ]);
  });
});

describe('POST /rules/run', () => {
  const ACCOUNT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const broadcast = vi.fn();
  let server: Server;
  let base = '';

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.set('imapManager', { broadcast });
    app.use('/api/rules', rulesRoutes);
    await new Promise<void>(resolve => { server = app.listen(0, () => resolve()); });
    base = `http://127.0.0.1:${listeningPort(server)}`;
  });
  afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });
  beforeEach(() => {
    query.mockReset();
    broadcast.mockReset();
    applyInboxRules.mockReset();
  });

  it('answers 202 with a job id and reports progress over the socket', async () => {
    let sentPage = false;
    query.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT id FROM email_accounts WHERE id = $1 AND user_id = $2')) return { rows: [{ id: ACCOUNT_ID }] };
      if (sql.includes('SELECT COUNT(*) AS cnt FROM inbox_rules')) return { rows: [{ cnt: '1' }] };
      if (sql.includes('SELECT * FROM email_accounts WHERE id = $1')) return { rows: [{ id: ACCOUNT_ID, user_id: 'user-1' }] };
      if (sql.includes('FROM messages')) {
        if (sentPage) return { rows: [] };
        sentPage = true;
        return { rows: [{ id: '11111111-1111-4111-8111-111111111111', uid: 1, folder: 'INBOX', from_email: 'a@example.com', from_name: 'A', to_addresses: [], subject: 's', has_attachments: false, is_read: false }] };
      }
      return { rows: [] };
    });
    applyInboxRules.mockResolvedValue({ remaining: [], mutedIds: new Set() });

    const response = await fetch(`${base}/api/rules/run`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ accountId: ACCOUNT_ID }),
    });

    expect(response.status).toBe(202);
    const body = await response.json() as { jobId: string; accepted: boolean };
    expect(body.accepted).toBe(true);
    expect(body.jobId).toBeTruthy();
    await vi.waitFor(() => {
      expect(broadcast).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'rules_run_progress', jobId: body.jobId, processed: 1, matched: 1, state: 'completed' }),
        'user-1',
      );
    });
  });
});
