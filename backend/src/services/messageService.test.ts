import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./db.js', () => ({ query: vi.fn() }));

const { query } = vi.mocked(await import('./db.js'));
import { decodeMailListCursor, encodeMailListCursor, listMessages } from './messageService.js';
import { populatedMessageSql } from './messageVisibility.js';

beforeEach(() => {
  query.mockReset();
});

describe('listMessages — draft identity projections', () => {
  it('returns canonical UIDVALIDITY text and private draft BCC in flat and threaded rows', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'acc-1' }] })
      .mockResolvedValueOnce({ rows: [{ n: 1 }] })
      .mockResolvedValueOnce({ rows: [{ id: 'draft-1', draft_uid_validity: '42', draft_bcc_addresses: [{ email: 'hidden@example.test' }] }] });
    const flat = await listMessages({ userId: 'user-1', threaded: false });
    expect(flat.messages[0]).toMatchObject({ draft_uid_validity: '42', draft_bcc_addresses: [{ email: 'hidden@example.test' }] });
    expect(String(query.mock.calls[2][0])).toContain('m.draft_uid_validity::text AS draft_uid_validity');
    expect(String(query.mock.calls[2][0])).toContain('m.draft_bcc_addresses');
    expect(String(query.mock.calls[2][0])).toContain('m.draft_alias_id, m.draft_in_reply_to, m.draft_references, m.draft_composition');

    query.mockReset()
      .mockResolvedValueOnce({ rows: [{ id: 'acc-1' }] })
      .mockResolvedValueOnce({ rows: [{ id: 'draft-1', draft_uid_validity: '42', draft_bcc_addresses: [{ email: 'hidden@example.test' }] }] })
      .mockResolvedValueOnce({ rows: [{ total: 1 }] });
    await listMessages({ userId: 'user-1', threaded: true });
    const threadedSql = String(query.mock.calls[1][0]);
    expect(threadedSql).toContain('m.draft_uid_validity::text AS draft_uid_validity');
    expect(threadedSql).toContain('draft_bcc_addresses, draft_uid_validity, draft_alias_id, draft_in_reply_to');
  });
});

describe('listMessages — account scope', () => {
  it('returns empty result immediately when user has no enabled accounts', async () => {
    query.mockResolvedValueOnce({ rows: [] });

    const result = await listMessages({ userId: 'user-1' });

    expect(result).toEqual({ messages: [], total: 0, hasMore: false, nextCursor: null });
    expect(query).toHaveBeenCalledOnce();
  });

  it('returns no rows rather than another mailbox for an unavailable explicit account', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: 'acc-1' }] });
    const result = await listMessages({ userId: 'user-1', accountId: 'acc-other' });
    expect(result).toEqual({ messages: [], total: 0, hasMore: false, nextCursor: null });
    expect(query).toHaveBeenCalledOnce();
  });

  it('uses only opted-in accounts for the unified inbox', async () => {
    query
      .mockResolvedValueOnce({
        rows: [
          { id: 'acc-included', include_in_unified_inbox: true },
          { id: 'acc-excluded', include_in_unified_inbox: false },
        ],
      })
      .mockResolvedValueOnce({ rows: [{ n: 1 }] })
      .mockResolvedValueOnce({ rows: [] });

    await listMessages({ userId: 'user-1' });

    expect(query.mock.calls[1][1]).toEqual([['acc-included']]);

    const messageQuery = query.mock.calls[2];
    if (!messageQuery) {
      throw new Error('Expected the messages query to be called');
    }

    const messageParameters = messageQuery[1];
    if (!messageParameters) {
      throw new Error('Expected the messages query to receive parameters');
    }

    expect(messageParameters[0]).toEqual(['acc-included']);
  });

  it('keeps an opted-out account available in its direct account view', async () => {
    query
      .mockResolvedValueOnce({
        rows: [{ id: 'acc-excluded', include_in_unified_inbox: false }],
      })
      .mockResolvedValueOnce({ rows: [{ n: 2 }] })
      .mockResolvedValueOnce({ rows: [{ id: 'msg-1' }] });

    const result = await listMessages({
      userId: 'user-1',
      accountId: 'acc-excluded',
    });

    expect(result.resolvedAccountId).toBe('acc-excluded');
    expect(query.mock.calls[1][1]).toEqual(['acc-excluded', 'INBOX']);
  });
});

describe('listMessages — Gmail virtual archive', () => {
  it('excludes archived Gmail rows from INBOX while retaining them for Archive', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'acc-1' }] })
      .mockResolvedValueOnce({ rows: [{ n: 0 }] })
      .mockResolvedValueOnce({ rows: [] });

    await listMessages({ userId: 'user-1', accountId: 'acc-1', folder: 'INBOX' });
    expect(String(query.mock.calls[1]?.[0])).toContain('m.is_archived = false');

    query.mockReset()
      .mockResolvedValueOnce({ rows: [{ id: 'acc-1' }] })
      .mockResolvedValueOnce({ rows: [{ n: 1 }] })
      .mockResolvedValueOnce({ rows: [] });
    await listMessages({ userId: 'user-1', accountId: 'acc-1', folder: 'Archive' });
    const archiveCountSql = String(query.mock.calls[1]?.[0]);
    expect(archiveCountSql).toContain('m.is_archived = true');
    expect(String(query.mock.calls[2]?.[0])).toContain("CASE WHEN m.is_archived THEN 'Archive'");
  });
});

describe('listMessages — total count selection', () => {
  it('sums unread_count across accounts for unified inbox when unreadOnly=true', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'acc-1' }, { id: 'acc-2' }] }) // accounts
      .mockResolvedValueOnce({ rows: [{ n: 7 }] })                          // membership-aware count
      .mockResolvedValueOnce({ rows: [] });                                  // messages

    const result = await listMessages({ userId: 'user-1', unreadOnly: true });

    expect(result.total).toBe(7);

    const countSql = query.mock.calls[1][0];
    expect(countSql).toContain('COUNT(*)');
    expect(countSql).toContain('is_read = false');
  });

  it('sums total_count across accounts for unified inbox when unreadOnly is not set', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'acc-1' }, { id: 'acc-2' }] }) // accounts
      .mockResolvedValueOnce({ rows: [{ n: 42 }] })                         // membership-aware count
      .mockResolvedValueOnce({ rows: [] });                                  // messages

    const result = await listMessages({ userId: 'user-1' });

    expect(result.total).toBe(42);

    const countSql = query.mock.calls[1][0];
    expect(countSql).toContain('COUNT(*)');
    expect(countSql).toContain('message_labels');
  });

  it('reads unread_count from folder row for specific account when unreadOnly=true', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'acc-1' }] })                       // accounts
      .mockResolvedValueOnce({ rows: [{ n: 3 }] })  // folder row
      .mockResolvedValueOnce({ rows: [] });                                        // messages

    const result = await listMessages({ userId: 'user-1', accountId: 'acc-1', unreadOnly: true });

    expect(result.total).toBe(3);
    expect(result.resolvedAccountId).toBe('acc-1');
  });

  it('counts the same membership-aware set for a specific account', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'acc-1' }] })                       // accounts
      .mockResolvedValueOnce({ rows: [{ n: 3 }] })  // folder row
      .mockResolvedValueOnce({ rows: [] });                                        // messages

    const result = await listMessages({ userId: 'user-1', accountId: 'acc-1' });

    expect(result.total).toBe(3);
  });
});

describe('listMessages — page totals and hasMore', () => {
  it.each([
    { label: 'fewer rows than the limit', rowCount: 1, expected: false },
    { label: 'exactly the limit', rowCount: 2, expected: false },
    { label: 'one row beyond the limit', rowCount: 3, expected: true },
  ])('reports hasMore for $label on the first page', async ({ rowCount, expected }) => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'acc-1' }] })
      .mockResolvedValueOnce({ rows: [{ n: 10 }] })
      .mockResolvedValueOnce({ rows: Array.from({ length: rowCount }, (_, index) => ({ id: `m-${index}` })) });

    const result = await listMessages({ userId: 'user-1', accountId: 'acc-1', limit: 2 });

    expect(result.total).toBe(10);
    expect(result.hasMore).toBe(expected);
    expect(result.messages).toHaveLength(Math.min(rowCount, 2));
  });

  it('does not count the mailbox for a later page and derives hasMore from the extra row', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'acc-1' }] })
      .mockResolvedValueOnce({ rows: [{ id: 'm-1' }, { id: 'm-2' }, { id: 'm-3' }] });

    const result = await listMessages({ userId: 'user-1', accountId: 'acc-1', limit: 2, offset: 2 });

    expect(result.total).toBeUndefined();
    expect(result.hasMore).toBe(true);
    expect(result.messages.map(row => row.id)).toEqual(['m-1', 'm-2']);
    expect(query).toHaveBeenCalledTimes(2);
    expect(String(query.mock.calls[1][0])).not.toContain('COUNT(*)');
    expect(query.mock.calls[1]?.[1]?.slice(-2)).toEqual([3, 2]);
  });

  it('reports hasMore false for a later page with exactly the limit rows', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'acc-1' }] })
      .mockResolvedValueOnce({ rows: [{ id: 'm-1' }, { id: 'm-2' }] });

    const result = await listMessages({ userId: 'user-1', accountId: 'acc-1', limit: 2, offset: 2 });

    expect(result.total).toBeUndefined();
    expect(result.hasMore).toBe(false);
    expect(result.messages).toHaveLength(2);
  });
});


// Threaded mode: 2 query calls at offset 0 — accounts, then one page query that
// carries the thread count as a window over the shared membership CTE.
describe('listMessages — threaded mode', () => {
  it('returns thread count as total, ignoring the cached folder count', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'acc-1' }] })                       // accounts
      .mockResolvedValueOnce({ rows: [{ id: 'msg-1', page_rank: 1, total_threads: 5 }] }); // thread page + count

    const result = await listMessages({ userId: 'user-1', accountId: 'acc-1', threaded: true });

    expect(result.total).toBe(5);
    expect(result.threaded).toBe(true);
    expect(result.messages).toHaveLength(1);
    expect(query).toHaveBeenCalledTimes(2);
    const pageSql = String(query.mock.calls[1][0]);
    expect(pageSql).toContain('EXISTS (');
    expect(pageSql).not.toContain('LEFT JOIN contacts');
    expect(pageSql).toContain('COUNT(*) OVER () AS total_threads');
    expect(result.hasMore).toBe(false);
  });

  it('does not run the thread count for a later page and derives hasMore from the extra thread', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'acc-1' }] })
      .mockResolvedValueOnce({ rows: [{ id: 't-1', page_rank: 3 }, { id: 't-2', page_rank: 4 }, { id: 't-3', page_rank: 5 }] });

    const result = await listMessages({ userId: 'user-1', accountId: 'acc-1', threaded: true, limit: 2, offset: 2 });

    expect(result.total).toBeUndefined();
    expect(result.hasMore).toBe(true);
    expect(result.messages.map(row => row.id)).toEqual(['t-1', 't-2']);
    expect(query).toHaveBeenCalledTimes(2);
    expect(String(query.mock.calls[1][0])).not.toContain('COUNT(*) OVER ()');
    expect(query.mock.calls[1]?.[1]?.slice(-2)).toEqual([3, 2]);
  });

  it('trims the extra thread by its paged rank instead of the final row order', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'acc-1' }] })
      .mockResolvedValueOnce({ rows: [
        { id: 't-2', page_rank: 2, total_threads: 5 },
        { id: 't-3', page_rank: 3, total_threads: 5 },
        { id: 't-1', page_rank: 1, total_threads: 5 },
      ] });

    const result = await listMessages({ userId: 'user-1', accountId: 'acc-1', threaded: true, limit: 2 });

    expect(result.total).toBe(5);
    expect(result.hasMore).toBe(true);
    expect(result.messages.map(row => row.id)).toEqual(['t-2', 't-1']);
    expect(result.messages[0]).not.toHaveProperty('page_rank');
  });

  it('reports hasMore false when the thread page is exactly the limit', async () => {    query
      .mockResolvedValueOnce({ rows: [{ id: 'acc-1' }] })
      .mockResolvedValueOnce({ rows: [{ id: 't-1', page_rank: 1, total_threads: 2 }, { id: 't-2', page_rank: 2, total_threads: 2 }] });

    const result = await listMessages({ userId: 'user-1', accountId: 'acc-1', threaded: true, limit: 2 });

    expect(result.total).toBe(2);
    expect(result.hasMore).toBe(false);
    expect(result.messages).toHaveLength(2);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('uses stable message-id tie-breakers for threaded representatives and pages', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'acc-1' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ total: 0 }] });
    await listMessages({ userId: 'user-1', accountId: 'acc-1', threaded: true });
    const cteSql = String(query.mock.calls[1][0]);
    expect(cteSql).toContain('ROW_NUMBER() OVER (PARTITION BY d.thread_id ORDER BY d.date DESC NULLS LAST, d.id DESC)');
    expect(cteSql).toContain('ORDER BY date DESC NULLS LAST, id DESC');
    expect(cteSql).toContain('FIRST_VALUE(d.subject)           OVER (PARTITION BY d.thread_id ORDER BY d.date ASC, d.id ASC)');
  });

  it('counts thread messages across ALL folders when viewing a specific account INBOX (badge === expansion)', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'acc-1' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ total: 0 }] });

    await listMessages({ userId: 'user-1', accountId: 'acc-1', folder: 'INBOX', threaded: true });

    // P1-C: thread_totals must count across ALL folders (Inbox + Sent + Archive) so the
    // badge equals the number of physical children /mail/thread/:threadId expansion renders.
    // Scoping to INBOX produced badge=2 while expansion showed 3 (Inbox+Sent+Inbox).
    const cteSql = query.mock.calls[1][0];
    expect(cteSql).not.toContain('AND folder = $2');
    expect(cteSql).not.toContain("AND folder = 'INBOX'");
  });

  it('counts thread messages across all folders when viewing a non-INBOX folder', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'acc-1' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ total: 0 }] });

    await listMessages({ userId: 'user-1', accountId: 'acc-1', folder: 'Sent', threaded: true });

    // thread_totals must not be scoped to a specific folder so the badge reflects true thread size
    const cteSql = query.mock.calls[1][0];
    expect(cteSql).not.toContain('AND folder = $2');
    expect(cteSql).not.toContain("AND folder = 'INBOX'");
  });

  it('counts thread messages across ALL folders for unified inbox threaded view (badge === expansion)', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'acc-1' }, { id: 'acc-2' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ total: 0 }] });

    await listMessages({ userId: 'user-1', threaded: true });

    // P1-C: unified inbox thread_totals must also count across all folders so the
    // badge matches expansion. The old INBOX-only scope produced badge mismatches.
    const cteSql = query.mock.calls[1][0];
    expect(cteSql).not.toContain("AND folder = 'INBOX'");
  });

  it('keeps physical action counts while exposing a deduplicated display count', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'acc-1' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ total: 1 }] });

    await listMessages({ userId: 'user-1', accountId: 'acc-1', folder: 'INBOX', threaded: true });

    const cteSql = query.mock.calls[1][0];
    expect(cteSql).toContain('COUNT(*)::int AS message_count');
    expect(cteSql).toContain('COUNT(DISTINCT COALESCE(');
    expect(cteSql).toContain('m.logical_message_id::text');
    expect(cteSql).toContain("NULLIF(lower(btrim(m.message_id)), '')");
    expect(cteSql).toContain('AS display_message_count');
    expect(cteSql).not.toContain('DISTINCT ON');
    expect(cteSql).not.toContain('m.message_id IS NOT NULL');
  });

  it('keeps equal legacy thread keys separate per account in unified threaded view', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'acc-1' }, { id: 'acc-2' }] })
      .mockResolvedValueOnce({ rows: [] });

    await listMessages({ userId: 'user-1', threaded: true });

    const cteSql = query.mock.calls[1][0];
    expect(cteSql).toContain("m.account_id::text || ':' || m.thread_key");
    expect(cteSql).toContain('SELECT m.account_id, m.thread_key AS thread_bucket');
    expect(cteSql).toContain('GROUP BY m.account_id, m.thread_key');
    expect(cteSql).toContain('pt.thread_bucket = m.thread_key');
    expect(cteSql).toContain('PARTITION BY d.thread_id');
    expect(cteSql).toContain('COUNT(*) OVER () AS total_threads');
    expect(cteSql).toContain('pt.account_id = m.account_id AND pt.thread_bucket = m.thread_key');
  });
});

describe('listMessages — message shape', () => {
  it('preserves native thread identity in the flat message DTO', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'acc-1' }] })
      .mockResolvedValueOnce({ rows: [{ total_count: 1, unread_count: 0 }] })
      .mockResolvedValueOnce({ rows: [] });

    await listMessages({ userId: 'user-1', accountId: 'acc-1' });

    const sql = query.mock.calls[2][0];
    expect(sql).toContain('m.thread_id, m.thread_key');
    expect(sql).toContain('m.account_id');
  });

  it('selects delivery_addresses in the flat query', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'acc-1' }] })
      .mockResolvedValueOnce({ rows: [{ total_count: 1, unread_count: 0 }] })
      .mockResolvedValueOnce({ rows: [] });

    await listMessages({ userId: 'user-1', accountId: 'acc-1' });

    expect(query.mock.calls[2][0]).toContain('delivery_addresses');
  });

  it('selects delivery_addresses in the threaded query', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'acc-1' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ total: 0 }] });

    await listMessages({ userId: 'user-1', accountId: 'acc-1', threaded: true });

    expect(query.mock.calls[1][0]).toContain('delivery_addresses');
  });

  it('selects spam verdict fields in the flat query so SpamBadge receives data', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'acc-1' }] })
      .mockResolvedValueOnce({ rows: [{ total_count: 1, unread_count: 0 }] })
      .mockResolvedValueOnce({ rows: [] });

    await listMessages({ userId: 'user-1', accountId: 'acc-1' });

    expect(query.mock.calls[2][0]).toContain('m.spam_verdict');
    expect(query.mock.calls[2][0]).toContain('m.spam_score_ml');
  });

  it('selects spam verdict fields in the threaded query too', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'acc-1' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ total: 0 }] });

    await listMessages({ userId: 'user-1', accountId: 'acc-1', threaded: true });

    const threadedSql = String(query.mock.calls[1][0]);
    // The verdict must survive to the FINAL projection from `ranked` — a
    // field present only inside the `physical_messages` CTE never reaches the parent
    // row the reader renders.
    const finalSelect = threadedSql.slice(threadedSql.lastIndexOf('FROM ranked'));
    const projection = threadedSql.slice(threadedSql.indexOf('SELECT id, uid, folder'), threadedSql.indexOf('FROM ranked'));
    expect(projection).toContain('spam_verdict');
    expect(projection).toContain('spam_score_ml');
    expect(finalSelect).toContain('rn = 1');
  });
});

describe('listMessages — ghost row suppression (#407)', () => {
  it('excludes hollow UID-only placeholder rows in the flat query', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'acc-1' }] })
      .mockResolvedValueOnce({ rows: [{ total_count: 1, unread_count: 0 }] })
      .mockResolvedValueOnce({ rows: [] });

    await listMessages({ userId: 'user-1', accountId: 'acc-1' });

    const sql = query.mock.calls[2][0];
    expect(sql).toContain(populatedMessageSql);
    expect(sql).toContain("m.subject = '(no subject)'");
  });

  it('excludes hollow placeholder rows in the threaded query too (consistent pagination)', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'acc-1' }] })
      .mockResolvedValueOnce({ rows: [] });

    await listMessages({ userId: 'user-1', accountId: 'acc-1', threaded: true });

    // The membership CTE and the per-thread totals both exclude ghosts; the
    // thread count now runs in the same statement as the page.
    const threadedSql = String(query.mock.calls[1][0]);
    expect(threadedSql).toContain(populatedMessageSql);
  });
});

describe('mail list cursor codec', () => {
  const flat = { kind: 'flat' as const, date: '2026-09-01T10:00:00.123456Z', id: '00000000-0000-4000-8000-000000000001' };

  it('round-trips a microsecond date and refuses the other list mode', () => {
    const token = encodeMailListCursor(flat);
    expect(decodeMailListCursor(token, 'flat')).toEqual(flat);
    expect(decodeMailListCursor(token, 'thread')).toBeNull();
  });

  it('rejects malformed, truncated and millisecond-only cursors', () => {
    expect(decodeMailListCursor('not-a-cursor', 'flat')).toBeNull();
    const milliseconds = Buffer.from(JSON.stringify({ ...flat, date: '2026-09-01T10:00:00.123Z' })).toString('base64url');
    expect(decodeMailListCursor(milliseconds, 'flat')).toBeNull();
    const badId = Buffer.from(JSON.stringify({ ...flat, id: 'not-a-uuid' })).toString('base64url');
    expect(decodeMailListCursor(badId, 'flat')).toBeNull();
  });
});

describe('listMessages — keyset paging', () => {
  const accountId = '00000000-0000-4000-8000-000000000001';
  const firstId = '00000000-0000-4000-8000-000000000011';
  const secondId = '00000000-0000-4000-8000-000000000012';
  const thirdId = '00000000-0000-4000-8000-000000000013';

  it('pages threads after the full (MAX(date), account, thread) key with a mixed-direction NULLS LAST predicate', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: accountId }] }).mockResolvedValueOnce({ rows: [] });

    await listMessages({
      userId: 'user-1', accountId, threaded: true, limit: 2,
      cursor: { kind: 'thread', date: '2026-09-01T10:00:00.123456Z', accountId, threadKey: 'tk-1' },
    });

    const sql = String(query.mock.calls[1][0]);
    expect(sql).toContain('HAVING');
    expect(sql).toContain('MAX(m.date) <');
    expect(sql).toContain('MAX(m.date) IS NULL');
    expect(sql).toContain('(m.account_id, m.thread_key) >');
    expect(sql).toContain('ORDER BY MAX(m.date) DESC NULLS LAST, m.account_id, thread_bucket');
    expect(sql).not.toContain('OFFSET');
    expect(query.mock.calls[1][1]).toContain('2026-09-01T10:00:00.123456Z');
  });

  it('builds the threaded cursor from the paged thread at the boundary, not the last re-sorted row', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: accountId }] })
      .mockResolvedValueOnce({ rows: [
        { id: 't-2', page_rank: 2, account_id: accountId, thread_key: 'tk-2', thread_max_date_cursor: '2026-09-01T09:00:00.000001Z' },
        { id: 't-1', page_rank: 1, account_id: accountId, thread_key: 'tk-1', thread_max_date_cursor: '2026-09-02T09:00:00.000001Z' },
        { id: 't-3', page_rank: 3, account_id: accountId, thread_key: 'tk-3', thread_max_date_cursor: '2026-09-01T08:00:00.000001Z' },
      ] });

    const result = await listMessages({ userId: 'user-1', accountId, threaded: true, limit: 2 });

    expect(result.hasMore).toBe(true);
    expect(decodeMailListCursor(result.nextCursor, 'thread')).toEqual({
      kind: 'thread', date: '2026-09-01T09:00:00.000001Z', accountId, threadKey: 'tk-2',
    });
  });

  it('pages a flat list after (date, id), keeps microsecond text and drops it from the rows', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: accountId }] })
      .mockResolvedValueOnce({ rows: [{ n: 3 }] })
      .mockResolvedValueOnce({ rows: [
        { id: firstId, sort_date_cursor: '2026-09-01T10:00:00.000003Z' },
        { id: secondId, sort_date_cursor: '2026-09-01T10:00:00.000002Z' },
        { id: thirdId, sort_date_cursor: '2026-09-01T10:00:00.000001Z' },
      ] });

    const result = await listMessages({ userId: 'user-1', accountId, limit: 2 });

    expect(result.hasMore).toBe(true);
    expect(result.messages).toEqual([{ id: firstId }, { id: secondId }]);
    expect(decodeMailListCursor(result.nextCursor, 'flat')).toEqual({
      kind: 'flat', date: '2026-09-01T10:00:00.000002Z', id: secondId,
    });

    query.mockReset()
      .mockResolvedValueOnce({ rows: [{ id: accountId }] })
      .mockResolvedValueOnce({ rows: [] });
    await listMessages({
      userId: 'user-1', accountId, limit: 2,
      cursor: { kind: 'flat', date: '2026-09-01T10:00:00.000002Z', id: secondId },
    });
    const sql = String(query.mock.calls[1][0]);
    expect(sql).toContain('m.date <');
    expect(sql).toContain('m.date IS NULL');
    expect(sql).not.toContain('OFFSET');
  });

  it('keeps a NULL-dated flat page boundary addressable', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: accountId }] })
      .mockResolvedValueOnce({ rows: [{ n: 3 }] })
      .mockResolvedValueOnce({ rows: [
        { id: firstId, sort_date_cursor: null },
        { id: secondId, sort_date_cursor: null },
        { id: thirdId, sort_date_cursor: null },
      ] });

    const result = await listMessages({ userId: 'user-1', accountId, limit: 2 });

    expect(decodeMailListCursor(result.nextCursor, 'flat')).toEqual({ kind: 'flat', date: null, id: secondId });
  });
});
