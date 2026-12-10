import { messageFolderMembershipSetSql } from './messageFolderMembership.js';
import { populatedMessageSql, visiblePhysicalMessageSql } from './messageVisibility.js';
import { query } from './db.js';
import { cachedMailCount } from './mailCountCache.js';

/**
 * Count visible physical unread mail, not verified aliases, events or cached folder totals.
 *
 * The full scan is cached per user for a short TTL (see mailCountCache.ts) because
 * the client refreshes this endpoint on every mail event, focus and 50 s loop.
 * `messages` remains the source of truth: a miss, an invalidation or an expired
 * entry runs the exact query below.
 */
export function readUnreadInboxCounts(userId: string): Promise<{
  total: number; byAccount: Record<string, number>;
}> {
  return cachedMailCount(userId, 'unread-inbox', () => readUnreadInboxCountsUncached(userId));
}

async function readUnreadInboxCountsUncached(userId: string): Promise<{
  total: number; byAccount: Record<string, number>;
}> {
  const result = await query<{ account_id: string; include_in_unified_inbox: boolean | null; count: string }>(`
    SELECT m.account_id, a.include_in_unified_inbox, COUNT(*) AS count
    FROM messages m
    JOIN email_accounts a ON a.id = m.account_id
    WHERE a.user_id = $1 AND a.enabled = true
      AND m.is_read = false AND m.is_deleted = false AND m.is_archived = false
      AND ${visiblePhysicalMessageSql}
      AND ${messageFolderMembershipSetSql({ userIdParam: 1 })}
      AND ${populatedMessageSql}
    GROUP BY m.account_id, a.include_in_unified_inbox
  `, [userId]);
  const byAccount: Record<string, number> = {};
  let total = 0;
  for (const row of result.rows) {
    const count = Number(row.count);
    if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid unread-count result');
    byAccount[row.account_id] = count;
    if (row.include_in_unified_inbox !== false) total += count;
  }
  return { total, byAccount };
}
