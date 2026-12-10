import { query } from './db.js';
import type { DbClient } from './db.js';
import { routeParam } from '../utils/query.js';

// P1-01: Override scoping — CONVERSATION-LEVEL vs MESSAGE-LEVEL.
// Conversation-level overrides: lock-conversation, unlock-conversation, manual-merge.
//   These apply to the whole conversation and are keyed by conversation_id.
// Message-level overrides: force-include, force-exclude, manual-split, manual-move.
//   These apply ONLY to a specific logical_message_id and are keyed by both
//   conversation_id AND logical_message_id.
// The old query `conversation_id = X OR logical_message_id = Y` was wrong because
// a message-level override for L1 could be picked up when querying for L2 in the
// same conversation. Now we query message-level overrides ONLY by their exact
// logical_message_id, and conversation-level overrides ONLY by conversation_id.
export async function effectiveConversationOverride(client: DbClient, { userId, accountId, conversationId, logicalMessageId = null }: { userId?: string | null; accountId?: string | null; conversationId?: string; logicalMessageId?: string | null } = {}) {
  // Conversation-level overrides (lock/unlock/merge) — keyed by conversation_id only.
  const conversationResult = await client.query(`
    SELECT id, override_type, target_id, reason, logical_message_id, created_at
      FROM conversation_overrides
     WHERE user_id = $1 AND account_id = $3
       AND conversation_id = $2
       AND logical_message_id IS NULL
     ORDER BY created_at DESC, id DESC
  `, [userId, conversationId, accountId]);
  const conversationLatest = new Map();
  for (const row of conversationResult.rows) {
    if (!conversationLatest.has(row.override_type)) conversationLatest.set(row.override_type, row);
  }

  // Message-level overrides (force-include/exclude/split/move) — keyed by logical_message_id.
  // Only returned if logicalMessageId is provided.
  let messageLatest = new Map();
  if (logicalMessageId) {
    const messageResult = await client.query(`
      SELECT id, override_type, target_id, reason, logical_message_id, created_at
        FROM conversation_overrides
       WHERE user_id = $1 AND account_id = $3
         AND logical_message_id = $2
         ORDER BY created_at DESC, id DESC
    `, [userId, logicalMessageId, accountId]);
    for (const row of messageResult.rows) {
      if (!messageLatest.has(row.override_type)) messageLatest.set(row.override_type, row);
    }
  }

  // P1-02: Lock/unlock event semantics — the latest event wins.
  // Query the latest lock-conversation OR unlock-conversation event.
  // If the latest event is lock → locked=true.
  // If the latest event is unlock → locked=false.
  // If no lock/unlock event exists → use the conversation's manually_locked column.
  let locked = null;
  const lockEvent = conversationLatest.get('lock-conversation');
  const unlockEvent = conversationLatest.get('unlock-conversation');
  if (lockEvent && !unlockEvent) {
    locked = true;
  } else if (unlockEvent && !lockEvent) {
    locked = false;
  } else if (lockEvent && unlockEvent) {
    // Both exist — compare created_at (the query above already orders by created_at DESC, id DESC).
    // The first one encountered in the ordered result is the latest.
    // Since we iterate in order and set conversationLatest, the last set wins the Map entry,
    // but we need to compare which is newer.
    const allEvents = conversationResult.rows.filter(r => r.override_type === 'lock-conversation' || r.override_type === 'unlock-conversation');
    const latestEvent = allEvents[0]; // first in DESC order
    locked = latestEvent.override_type === 'lock-conversation';
  }

  // A later force-include supersedes an earlier force-exclude (and vice versa).
  // Keep one authoritative manual membership event instead of treating the
  // existence of either historical event as permanent state.
  const membershipEvents = [...messageLatest.values()]
    .filter(row => row.override_type === 'force-include' || row.override_type === 'force-exclude')
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')) || String(b.id || '').localeCompare(String(a.id || '')));
  const latestMembership = membershipEvents[0] || null;

  return {
    locked,
    forceInclude: latestMembership?.override_type === 'force-include' ? latestMembership : null,
    forceExclude: latestMembership?.override_type === 'force-exclude' ? latestMembership : null,
    split: messageLatest.get('manual-split') || null,
    move: messageLatest.get('manual-move') || null,
    merge: conversationLatest.get('manual-merge') || null,
  };
}

/** The alias chain is bounded to the same depth the former per-hop loop allowed. */
export const MAX_CONVERSATION_ALIAS_DEPTH = 20;

/**
 * Follow a conversation alias chain to its canonical conversation.
 *
 * One recursive read resolves the whole chain instead of one round trip per hop
 * (which was up to twenty queries on every reader open). The chain stops at a
 * missing alias, a self-alias, the depth cap or a repeated id; the deepest row
 * carries that state so a cycle is still an error rather than a silent answer.
 */
export async function resolveConversationAlias(client: DbClient, { userId, accountId = null, conversationId }: { userId?: string | null; accountId?: unknown; conversationId: string | string[] }) {
  const start = routeParam(conversationId);
  const result = await client.query<{ id: string; next_id: string | null; depth: number; cycle: boolean }>(
    `WITH RECURSIVE chain AS (
       SELECT $2::uuid AS id, 0 AS depth, ARRAY[$2::uuid]::uuid[] AS visited,
              (SELECT ca.canonical_conversation_id FROM conversation_aliases ca
                WHERE ca.user_id = $1 AND ca.alias_conversation_id = $2::uuid
                  AND ($3::uuid IS NULL OR ca.account_id = $3)
                ORDER BY ca.canonical_conversation_id LIMIT 1) AS next_id
       UNION ALL
       SELECT c.next_id, c.depth + 1, c.visited || c.next_id,
              (SELECT ca.canonical_conversation_id FROM conversation_aliases ca
                WHERE ca.user_id = $1 AND ca.alias_conversation_id = c.next_id
                  AND ($3::uuid IS NULL OR ca.account_id = $3)
                ORDER BY ca.canonical_conversation_id LIMIT 1)
         FROM chain c
        WHERE c.next_id IS NOT NULL AND c.next_id <> c.id AND c.depth < ${MAX_CONVERSATION_ALIAS_DEPTH}
     )
     SELECT id, next_id, depth,
            (next_id IS NOT NULL AND next_id <> id AND next_id = ANY(visited)) AS cycle
       FROM chain ORDER BY depth DESC LIMIT 1`,
    [userId, start, accountId],
  );
  const last = result.rows[0];
  if (!last) return start;
  if (last.cycle) throw new Error('Conversation alias cycle detected');
  // The deepest row still names an unvisited successor: the cap was reached.
  if (last.next_id !== null && last.next_id !== last.id && last.depth >= MAX_CONVERSATION_ALIAS_DEPTH) {
    throw new Error('Conversation alias chain too deep');
  }
  return last.id;
}

export async function assertNoAliasCycle(client: DbClient, { userId, accountId, sourceConversationId, targetConversationId }: { userId?: string | null; accountId?: string | null; sourceConversationId: string; targetConversationId: string }) {
  let current = targetConversationId;
  const seen = new Set<string>();
  for (let i = 0; i < 20; i++) {
    if (current === sourceConversationId) throw new Error('manual-merge would create an alias cycle');
    if (seen.has(current)) throw new Error('Conversation alias cycle detected');
    seen.add(current);
    const result = await client.query<{ canonical_conversation_id: string }>(
      'SELECT canonical_conversation_id FROM conversation_aliases WHERE user_id = $1 AND account_id = $3 AND alias_conversation_id = $2 FOR UPDATE',
      [userId, current, accountId],
    );
    const next = result.rows[0]?.canonical_conversation_id;
    if (!next || next === current) return;
    current = next;
  }
  throw new Error('Conversation alias chain too deep');
}

export async function refreshConversationAggregates(client: DbClient, userId: string, conversationId: string) {
  await client.query(`
    UPDATE conversations c SET
      first_message_at = (SELECT MIN(message_date) FROM logical_messages WHERE conversation_id = c.id),
      last_message_at = (SELECT MAX(message_date) FROM logical_messages WHERE conversation_id = c.id),
      logical_message_count = (SELECT COUNT(*) FROM logical_messages WHERE conversation_id = c.id),
      copy_count = (SELECT COUNT(*) FROM messages WHERE conversation_id = c.id AND is_deleted = false),
      unread_count = (SELECT COUNT(*) FROM logical_messages lm WHERE lm.conversation_id = c.id AND EXISTS (SELECT 1 FROM messages m WHERE m.logical_message_id = lm.id AND m.conversation_id = c.id AND m.is_deleted = false AND m.is_read = false)),
      updated_at = NOW()
    WHERE c.id = $1 AND c.user_id = $2
  `, [conversationId, userId]);
}

// P1-05: Deterministic lock order — sort UUIDs lexicographically to prevent deadlocks.
// P2-04: Use a text-based sort (not int32 hash) to avoid collision risk.
export async function lockConversationsDeterministically(client: DbClient, userId: string, ids: string[]) {
  const ordered = [...new Set(ids.filter(Boolean))].sort(); // lexicographic sort of UUID strings
  if (ordered.length) await client.query('SELECT id FROM conversations WHERE user_id = $1 AND id = ANY($2::uuid[]) ORDER BY id FOR UPDATE', [userId, ordered]);
  return ordered;
}

export async function assertConversationOwner(client: DbClient, userId: string, conversationId: string, accountId: string | null = null) {
  const result = await client.query('SELECT id, user_id, manually_locked FROM conversations WHERE id = $1 AND user_id = $2 AND ($3::uuid IS NULL OR account_id = $3) FOR UPDATE', [conversationId, userId, accountId]);
  if (!result.rows[0]) { const error = new Error('Conversation not found'); error.statusCode = 404; throw error; }
  return result.rows[0];
}

export async function conversationOverrideSummary(userId: string, conversationId: string) {
  const result = await query('SELECT * FROM conversation_overrides WHERE user_id = $1 AND conversation_id = $2 ORDER BY created_at DESC', [userId, conversationId]);
  return result.rows;
}
