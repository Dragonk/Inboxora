import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { listeningPort } from '../test/net.js';
import type { Server } from 'node:http';

vi.mock('../services/db.js', () => ({ query: vi.fn(), pool: {} }));
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (req: { headers: Record<string, string>; session?: { userId?: string } }, _res: unknown, next: () => void) => {
    req.session = { userId: req.headers['x-test-user'] || 'user-a' };
    next();
  },
}));

import express from 'express';
import conversationsRoutes from './conversations.js';
import { query } from '../services/db.js';

// Expose mocked module exports with their Vitest mock helpers.
const mockQuery = vi.mocked(query);

const ACCOUNT_A = '11111111-1111-4111-8111-111111111119';
const ACCOUNT_B = '22222222-2222-4222-8222-222222222229';
const CONVERSATION_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CONVERSATION_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

interface ConversationRow {
  conversation_id: string;
  account_id: string;
  logical_messages: unknown[];
}

function isConversationRow(value: unknown): value is ConversationRow {
  return typeof value === 'object'
    && value !== null
    && 'conversation_id' in value
    && typeof value.conversation_id === 'string'
    && 'account_id' in value
    && typeof value.account_id === 'string'
    && 'logical_messages' in value
    && Array.isArray(value.logical_messages);
}

function conversationRows(body: unknown): ConversationRow[] {
  if (typeof body !== 'object'
    || body === null
    || !('conversations' in body)
    || !Array.isArray(body.conversations)
    || !body.conversations.every(isConversationRow)) {
    throw new Error('Expected a conversation-list response');
  }
  return body.conversations;
}

function buildApp() {
  const app = express();
  app.use('/api/mail', conversationsRoutes);
  return app;
}

function goldenRow(overrides = {}) {
  return {
    conversation_id: CONVERSATION_A,
    account_id: ACCOUNT_A,
    canonical_subject: 'Golden thread',
    logical_message_count: 5,
    copy_count: 6,
    unread_count: 2,
    visible_copy_count: 6,
    latest_copy_id: '55555555-5555-4555-8555-555555555555',
    sort_date: '2026-08-25T12:00:00.000Z',
    sort_date_cursor: '2026-08-25T12:00:00.000000Z',
    logical_messages: Array.from({ length: 5 }, (_, index) => ({
      id: `logical-${index + 1}`,
      latestCopyId: `copy-${index + 1}`,
    })),
    ...overrides,
  };
}

describe('GET /api/mail/conversations list contract', () => {
  let server: Server;
  let base = '';

  beforeAll(async () => {
    await new Promise(resolve => { server = buildApp().listen(0, resolve); });
    base = `http://127.0.0.1:${listeningPort(server)}`;
  });

  afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
  });

  beforeEach(() => mockQuery.mockReset());

  it('pages first, then aggregates, using INBOX only as an entry condition', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [goldenRow()] });

    const response = await fetch(`${base}/api/mail/conversations?accountId=${ACCOUNT_A}&folder=INBOX`, {
      headers: { 'x-test-user': 'user-a' },
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    // The old COUNT(*) OVER() total is gone; consumers must request a count explicitly.
    expect(body).not.toHaveProperty('total');
    const conversations = conversationRows(body);
    expect(conversations).toHaveLength(1);
    const conversation = conversations[0];
    if (conversation === undefined) {
      throw new Error('Expected one conversation');
    }
    expect(conversation).toMatchObject({
      conversation_id: CONVERSATION_A,
      account_id: ACCOUNT_A,
      logical_message_count: 5,
      copy_count: 6,
    });
    expect(conversation.logical_messages).toHaveLength(5);
    // The cursor-only helper column never leaks into the response.
    expect(conversation).not.toHaveProperty('sort_date_cursor');

    const firstCall = mockQuery.mock.calls[0];
    if (firstCall === undefined) {
      throw new Error('Expected a database query');
    }
    const [sql, params] = firstCall;
    if (params === undefined) {
      throw new Error('Expected query parameters');
    }
    expect(params.slice(0, 3)).toEqual(['user-a', ACCOUNT_A, 'INBOX']);
    expect(sql).toContain('COUNT(DISTINCT m.logical_message_id)::int AS logical_message_count');
    expect(sql).toContain('COUNT(m.id)::int AS copy_count');
    expect(sql).toContain('EXISTS (SELECT 1 FROM messages m_entry');
    expect(sql).toContain('m_entry.folder = $3');
    // A8: the canonical-copy projection is materialized once for the page and
    // every aggregate/lateral reads that CTE instead of repeating the anti-join.
    expect(sql).toContain('visible AS MATERIALIZED');
    expect(sql).toContain('JOIN visible m ON m.conversation_id = c.id AND m.account_id = c.account_id');
    expect(sql.match(/graph_legacy_message_bindings vb/g)).toHaveLength(2);
    expect(sql).toContain('WHERE lm.conversation_id = c.id AND lm.account_id = c.account_id');
    expect(sql).not.toContain('COUNT(DISTINCT m.message_id)');
    // Page isolation: the CTE that touches conversations is limited, and the
    // expensive aggregation runs only over its rows.
    expect(sql).toContain('WITH page AS MATERIALIZED');
    const pageCte = sql.match(/WITH page AS MATERIALIZED \(([\s\S]*?)\n {4}\)\n {4}SELECT/);
    expect(pageCte).not.toBeNull();
    expect(pageCte?.[1]).toContain('LIMIT $4');
    expect(pageCte?.[1]).not.toContain('JOIN messages m ON');
    expect(sql).toContain('FROM page p');
    expect(sql).not.toContain('COUNT(*) OVER()');
  });

  it('keeps the same RFC exchange as two account-local unified rows', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [
      goldenRow(),
      goldenRow({
        conversation_id: CONVERSATION_B,
        account_id: ACCOUNT_B,
        latest_copy_id: '66666666-6666-4666-8666-666666666666',
        logical_messages: [{ id: 'logical-b', latestCopyId: 'copy-b' }],
        logical_message_count: 1,
        copy_count: 1,
      }),
    ] });

    const response = await fetch(`${base}/api/mail/conversations?folder=INBOX&unifiedInbox=1`, {
      headers: { 'x-test-user': 'user-a' },
    });
    expect(response.status).toBe(200);
    const rows = conversationRows(await response.json());
    expect(rows.map(row => [row.conversation_id, row.account_id])).toEqual([
      [CONVERSATION_A, ACCOUNT_A],
      [CONVERSATION_B, ACCOUNT_B],
    ]);
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toContain('m_entry.account_id = c.account_id');
    expect(sql).toContain('include_in_unified_inbox = true');
    expect(sql).toContain('ca.account_id = c.account_id');
    expect(sql).toContain('m_entry.folder = $2');
    expect(params?.slice(0, 2)).toEqual(['user-a', 'INBOX']);
  });

  it('keeps every entry filter when unread, category and search are combined', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const response = await fetch(`${base}/api/mail/conversations?accountId=${ACCOUNT_A}&folder=INBOX&unreadOnly=1&category=primary&search=invoice`, {
      headers: { 'x-test-user': 'user-a' },
    });
    expect(response.status).toBe(200);

    const [sql, params] = mockQuery.mock.calls[0];
    if (params === undefined) {
      throw new Error('Expected query parameters');
    }
    const pageCte = sql?.match(/WITH page AS MATERIALIZED \(([\s\S]*?)\n {4}\)\n {4}SELECT/);
    expect(pageCte).not.toBeNull();
    const entrySql = pageCte?.[1] ?? '';
    expect(entrySql).toContain('m_entry.conversation_id = c.id');
    expect(entrySql).toContain('m_entry.account_id = c.account_id');
    expect(entrySql).toContain('m_entry.is_deleted = false');
    expect(entrySql).toContain('vb.legacy_message_id = m_entry.id');
    expect(entrySql).toContain('m_entry.account_id = $2');
    expect(entrySql).toContain('m_entry.folder = $3');
    expect(entrySql).toContain('m_entry.is_read = false');
    expect(entrySql).toContain("COALESCE(m_entry.category, 'primary') = $4");
    expect(entrySql).toContain('m_entry.subject ILIKE $5');
    expect(entrySql).toContain('NOT EXISTS (SELECT 1 FROM conversation_aliases ca');
    expect(entrySql).not.toContain('include_in_unified_inbox');
    expect(params).toEqual(['user-a', ACCOUNT_A, 'INBOX', 'primary', '%invoice%', 50]);
  });

  it('round-trips an opaque cursor with microseconds and the conversation id', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [goldenRow({
      sort_date: '2026-08-25T12:00:00.123Z',
      sort_date_cursor: '2026-08-25T12:00:00.123456Z',
    })] });

    const first = await fetch(`${base}/api/mail/conversations?limit=1`, { headers: { 'x-test-user': 'user-a' } });
    expect(first.status).toBe(200);
    const firstBody = await first.json() as { nextCursor?: string };
    expect(typeof firstBody.nextCursor).toBe('string');
    const decoded = JSON.parse(Buffer.from(String(firstBody.nextCursor), 'base64url').toString('utf8')) as { date: string; id: string };
    expect(decoded).toEqual({ date: '2026-08-25T12:00:00.123456Z', id: CONVERSATION_A });

    mockQuery.mockResolvedValueOnce({ rows: [] });
    const second = await fetch(`${base}/api/mail/conversations?limit=1&cursor=${encodeURIComponent(String(firstBody.nextCursor))}`, {
      headers: { 'x-test-user': 'user-a' },
    });
    expect(second.status).toBe(200);
    expect((await second.json() as { nextCursor?: string }).nextCursor).toBeNull();

    const [sql, params] = mockQuery.mock.calls[1];
    expect(sql).toContain('AND (COALESCE(c.last_message_at, c.created_at), c.id) < ($2::timestamptz, $3::uuid)');
    expect(params).toEqual(['user-a', '2026-08-25T12:00:00.123456Z', CONVERSATION_A, 1]);
  });

  it('orders and pages a NULL last_message_at conversation by its created_at fallback', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [goldenRow({
      sort_date: '2026-08-20T09:30:00.000Z',
      sort_date_cursor: '2026-08-20T09:30:00.654321Z',
    })] });

    const response = await fetch(`${base}/api/mail/conversations?limit=1`, { headers: { 'x-test-user': 'user-a' } });
    expect(response.status).toBe(200);
    const body = await response.json() as { nextCursor?: string };
    const decoded = JSON.parse(Buffer.from(String(body.nextCursor), 'base64url').toString('utf8')) as { date: string; id: string };
    expect(decoded).toEqual({ date: '2026-08-20T09:30:00.654321Z', id: CONVERSATION_A });

    const [sql] = mockQuery.mock.calls[0];
    // The same COALESCE expression is the ORDER BY key, the cursor predicate and sort_date.
    expect(sql).toContain('ORDER BY COALESCE(c.last_message_at, c.created_at) DESC, c.id DESC');
    expect(sql).toContain('COALESCE(c.last_message_at, c.created_at) AS sort_date');
  });

  it('rejects a malformed cursor instead of silently starting at the first page', async () => {
    const response = await fetch(`${base}/api/mail/conversations?cursor=${encodeURIComponent(Buffer.from('{"date":"2026-08-25T12:00:00Z"}').toString('base64url'))}`, {
      headers: { 'x-test-user': 'user-a' },
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid conversation cursor' });
    expect(mockQuery).not.toHaveBeenCalled();
  });
});
