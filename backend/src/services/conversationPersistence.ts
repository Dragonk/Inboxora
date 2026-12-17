import { createHash } from 'crypto';
import type { PoolClient } from 'pg';
import { withTransaction } from './db.js';
import { effectiveConversationOverride, resolveConversationAlias, refreshConversationAggregates } from './conversationOverridePolicy.js';
import { normalizeMessageIdList } from './threading/normalizeMessageId.js';
import { canonicalConversationSubject, classifyDirection, logicalMessageIdentity, threadingDecision } from './conversationEngine.js';
import type { ConversationMessageInput } from './conversationEngine.js';
import { strictSeriesDecision, smartSeriesDecision } from './automatedSeries.js';
import { referencesAnchor } from './automatedSeriesAnchor.js';

/** The outcome of persisting one physical copy into its logical message. */
export interface ConversationUpsertResult {
  logicalMessageId: string;
  conversationId: string | null;
  kind: string;
  canonicalSubject?: string | null;
  [key: string]: unknown;
}

/** The provider-thread reference the ingest paths pass alongside a copy. */
export interface ConversationProviderRef {
  provider?: string | null;
  isStrong?: boolean;
  source?: string | null;
  providerThreadId?: string | null;
  providerMessageId?: string | null;
  namespace?: string | null;
  [key: string]: unknown;
}

/** A physical message copy as the ingest paths hand it in (a DB row or a payload). */
export type ConversationCopyInput = ConversationMessageInput & {
  id?: string;
  account_id?: string;
  user_id?: string;
  userId?: string;
  body_text?: string | null;
  conversation_raw_headers?: string | null;
  raw_headers?: string | null;
  thread_references?: unknown;
  in_reply_to?: string | null;
};

/** The identity/threading view hydrateLogicalMessage derives from a copy. */
export interface HydratedLogicalMessage {
  userId?: string | null;
  accountId?: string;
  rawHeaders?: string | null;
  rawInReplyTo?: string | null;
  rawReferences?: unknown;
  rawMessageId?: string | null;
  canonicalMessageId?: string | null;
  canonicalSubject?: string | null;
  collisionKey?: string | null;
  direction?: string | null;
  messageDate?: unknown;
  bodyFingerprint?: string | null;
  headerFingerprint?: string | null;
  [key: string]: unknown;
}

/** The hydrated view produced by the persistence path, where the owning user is required. */
type HydratedPersistedMessage = HydratedLogicalMessage & { userId: string };

function fingerprintCopy(copy: ConversationCopyInput): string {
  return createHash('sha256').update(JSON.stringify([copy.body_text || '', copy.subject || '', copy.from_email || '', copy.date || '', copy.in_reply_to || '', copy.thread_references || ''])).digest('hex');
}

export async function hydrateLogicalMessage(copy: ConversationCopyInput, options: { identities?: unknown[]; userId: string }): Promise<HydratedPersistedMessage>;
export async function hydrateLogicalMessage(copy: ConversationCopyInput, options?: { identities?: unknown[]; userId?: string | null }): Promise<HydratedLogicalMessage>;
export async function hydrateLogicalMessage(copy: ConversationCopyInput, { identities = [], userId = null }: { identities?: unknown[]; userId?: string | null } = {}): Promise<HydratedLogicalMessage> {
  const owner = userId || copy.user_id || copy.userId;
  const identity = logicalMessageIdentity(copy, { userId: owner, accountId: copy.account_id });
  return { ...identity, userId: owner, accountId: copy.account_id, rawHeaders: copy.conversation_raw_headers || copy.raw_headers || null, rawInReplyTo: copy.in_reply_to || null, rawReferences: copy.thread_references || null, canonicalSubject: canonicalConversationSubject(copy.subject), direction: classifyDirection(copy, identities), messageDate: copy.date || null, bodyFingerprint: copy.body_text != null ? createHash('sha256').update(String(copy.body_text)).digest('hex') : null, headerFingerprint: createHash('sha256').update(JSON.stringify([copy.message_id, copy.in_reply_to, copy.thread_references, copy.conversation_raw_headers])).digest('hex'), copyFingerprint: fingerprintCopy(copy) };
}

async function matchingLegacyLogicalRows(client: PoolClient, hydrated: HydratedLogicalMessage) {
  if (!hydrated.canonicalMessageId) return [];
  const result = await client.query(`
    SELECT lm.id, lm.conversation_id, lm.message_id_collision_key, lm.created_at,
           sample.message_id, sample.date, sample.subject, sample.from_email,
           lm.parent_logical_message_id, sample.in_reply_to, sample.thread_references
      FROM logical_messages lm
      LEFT JOIN LATERAL (
        SELECT m.message_id, m.date, m.subject, m.from_email, m.in_reply_to, m.thread_references
          FROM messages m
         WHERE m.logical_message_id = lm.id AND m.is_deleted = false
         ORDER BY m.date ASC NULLS LAST, m.id
         LIMIT 1
      ) sample ON TRUE
     WHERE lm.user_id = $1 AND lm.account_id = $3 AND lm.canonical_message_id = $2
     ORDER BY lm.created_at ASC, lm.id
     FOR UPDATE OF lm
  `, [hydrated.userId, hydrated.canonicalMessageId, hydrated.accountId]);
  return result.rows.filter(row => row.message_id && logicalMessageIdentity(row, { userId: hydrated.userId, accountId: hydrated.accountId }).collisionKey === hydrated.collisionKey);
}

interface LogicalMessageRow {
  id: string;
  conversation_id: string | null;
  parent_logical_message_id?: string | null;
}

async function consolidateLegacyLogicalRows(client: PoolClient, hydrated: HydratedPersistedMessage, rows: LogicalMessageRow[], preferredId: string | null = null) {
  const uniqueRows = [...new Map(rows.map(row => [row.id, row])).values()];
  if (!uniqueRows.length) return null;
  const ids = uniqueRows.map(row => row.id);
  const conversationIds = [...new Set(uniqueRows.map(row => row.conversation_id).filter((id): id is string => Boolean(id)))];
  const preferred = uniqueRows.find(row => row.id === preferredId) || uniqueRows[0];
  // Never erase explicit user intent while repairing generated legacy state.
  const protectedState = await client.query(`
    SELECT (
      EXISTS (
        SELECT 1 FROM conversation_overrides
         WHERE user_id = $1 AND account_id = $4
           AND (logical_message_id = ANY($2::uuid[]) OR conversation_id = ANY($3::uuid[]))
      ) OR EXISTS (
        SELECT 1 FROM conversations
         WHERE user_id = $1 AND account_id = $4 AND id = ANY($3::uuid[]) AND manually_locked = true
      )
    ) AS protected
  `, [hydrated.userId, ids, conversationIds, hydrated.accountId]);
  if (protectedState.rows[0]?.protected) return preferred;

  const winner = preferred;
  const losers = uniqueRows.filter(row => row.id !== winner.id);
  const loserIds = losers.map(row => row.id);
  if (loserIds.length) {
    // Repair graph references before deleting duplicate identities. Child reference
    // rows are copied with conflict handling because two legacy duplicates can carry
    // the same unresolved RFC edge.
    await client.query(`
      INSERT INTO unresolved_message_references
        (user_id, account_id, child_logical_message_id, referenced_message_id, relation_type,
         reference_position, resolved_logical_message_id, resolved_at, created_at)
      SELECT user_id, account_id, $1, referenced_message_id, relation_type, reference_position,
             CASE WHEN resolved_logical_message_id = ANY($2::uuid[]) THEN $1 ELSE resolved_logical_message_id END,
             resolved_at, created_at
        FROM unresolved_message_references
       WHERE user_id = $3 AND account_id = $4 AND child_logical_message_id = ANY($2::uuid[])
      ON CONFLICT DO NOTHING
    `, [winner.id, loserIds, hydrated.userId, hydrated.accountId]);
    await client.query('DELETE FROM unresolved_message_references WHERE user_id = $1 AND account_id = $3 AND child_logical_message_id = ANY($2::uuid[])', [hydrated.userId, loserIds, hydrated.accountId]);
    await client.query('UPDATE unresolved_message_references SET resolved_logical_message_id = $1 WHERE user_id = $2 AND account_id = $4 AND resolved_logical_message_id = ANY($3::uuid[])', [winner.id, hydrated.userId, loserIds, hydrated.accountId]);

    await client.query(`
      INSERT INTO conversation_evidence
        (user_id, account_id, conversation_id, logical_message_id, evidence_type,
         evidence_value_hash, weight, algorithm_version, details, created_at)
      SELECT user_id, account_id, COALESCE($1, conversation_id), $2, evidence_type,
             evidence_value_hash, weight, algorithm_version, details, created_at
        FROM conversation_evidence
       WHERE user_id = $3 AND account_id = $5 AND logical_message_id = ANY($4::uuid[])
      ON CONFLICT DO NOTHING
    `, [winner.conversation_id, winner.id, hydrated.userId, loserIds, hydrated.accountId]);
    await client.query('DELETE FROM conversation_evidence WHERE user_id = $1 AND account_id = $3 AND logical_message_id = ANY($2::uuid[])', [hydrated.userId, loserIds, hydrated.accountId]);

    await client.query(`
      UPDATE logical_messages
         SET parent_logical_message_id = $1, updated_at = NOW()
       WHERE user_id = $2 AND account_id = $4 AND parent_logical_message_id = ANY($3::uuid[]) AND id <> $1
    `, [winner.id, hydrated.userId, loserIds, hydrated.accountId]);
    if (loserIds.some(id => id === winner.parent_logical_message_id)) {
      await client.query('UPDATE logical_messages SET parent_logical_message_id = NULL, updated_at = NOW() WHERE id = $1 AND user_id = $2 AND account_id = $3', [winner.id, hydrated.userId, hydrated.accountId]);
    }
    await client.query(`
      UPDATE messages m
         SET logical_message_id = $1, conversation_id = $2, conversation_user_id = $3
       WHERE m.logical_message_id = ANY($4::uuid[])
         AND m.account_id = $5 AND EXISTS (SELECT 1 FROM email_accounts a WHERE a.id = m.account_id AND a.user_id = $3)
    `, [winner.id, winner.conversation_id, hydrated.userId, loserIds, hydrated.accountId]);
    await client.query('DELETE FROM logical_messages WHERE id = ANY($1::uuid[]) AND user_id = $2 AND account_id = $3', [loserIds, hydrated.userId, hydrated.accountId]);
  }
  await client.query('UPDATE logical_messages SET message_id_collision_key = $1, updated_at = NOW() WHERE id = $2 AND user_id = $3 AND account_id = $4', [hydrated.collisionKey, winner.id, hydrated.userId, hydrated.accountId]);
  for (const conversationId of conversationIds) await refreshConversationAggregates(client, hydrated.userId, conversationId);
  if (conversationIds.length) {
    const mappedAccountId = hydrated.accountId;
    if (!mappedAccountId) throw new Error('account_id is required to retire provider thread mappings');
    await retireEmptyConversations(client, {
      userId: hydrated.userId,
      accountId: mappedAccountId,
      conversationIds,
      reassignTo: winner.conversation_id ?? null,
    });
  }
  return { ...winner, message_id_collision_key: hydrated.collisionKey };
}

async function findExistingLogical(client: PoolClient, hydrated: HydratedPersistedMessage, { repairExisting = false, sourceLogicalId = null }: { repairExisting?: boolean; sourceLogicalId?: string | null } = {}) {
  if (hydrated.canonicalMessageId) {
    // P1-07: query directly by (user_id, canonical_message_id, collision_key)
    // instead of LIMIT 2 + JS filtering. This handles >=3 collision variants
    // correctly and allows a unique constraint/index to prevent race duplicates.
    const result = await client.query(
      `SELECT id, conversation_id, parent_logical_message_id, message_id_collision_key
         FROM logical_messages
        WHERE user_id = $1 AND account_id = $4 AND canonical_message_id = $2 AND message_id_collision_key = $3
        ORDER BY created_at ASC
        LIMIT 1
        FOR UPDATE`,
      [hydrated.userId, hydrated.canonicalMessageId, hydrated.collisionKey, hydrated.accountId],
    );
    if (result.rows.length > 0) {
      if (!repairExisting) return { logical: result.rows[0], collision: false };
      const legacyMatches = await matchingLegacyLogicalRows(client, hydrated);
      const matching = [result.rows[0], ...legacyMatches.filter(row => row.id !== result.rows[0].id)];
      return { logical: await consolidateLegacyLogicalRows(client, hydrated, matching, result.rows[0].id), collision: false };
    }
    // Identity-v1 rows used body-dependent keys. Recompute candidate identities
    // from their physical envelope and reuse/consolidate true matches before
    // treating another key as a genuine Message-ID collision.
    const legacyMatches = repairExisting ? await matchingLegacyLogicalRows(client, hydrated) : [];
    if (legacyMatches.length) return { logical: await consolidateLegacyLogicalRows(client, hydrated, legacyMatches), collision: false };
    // No exact collision-key match. Check if the canonical Message-ID exists
    // with a DIFFERENT collision key — that is collision evidence (a new
    // logical message should be created, not a duplicate).
    const existing = await client.query(
      `SELECT 1 FROM logical_messages
        WHERE user_id = $1 AND account_id = $3 AND canonical_message_id = $2
        LIMIT 1`,
      [hydrated.userId, hydrated.canonicalMessageId, hydrated.accountId],
    );
    return { logical: null, collision: existing.rows.length > 0 };
  }
  // A physical copy without an RFC Message-ID already has a durable, tenant-
  // checked attachment. Repairing its byte-expanded headers (or hydrating its
  // body cache) must not create another logical message just because the cache
  // fingerprint changed. Only the verified DB row supplies sourceLogicalId.
  if (sourceLogicalId) {
    const linked = await client.query(`
      SELECT id, conversation_id, parent_logical_message_id, message_id_collision_key FROM logical_messages
       WHERE id = $1 AND user_id = $2 AND account_id = $3
         AND canonical_message_id IS NULL
       FOR UPDATE`, [sourceLogicalId, hydrated.userId, hydrated.accountId]);
    if (linked.rows.length) return { logical: linked.rows[0], collision: false };
  }
  const result = await client.query(`SELECT id, conversation_id, parent_logical_message_id, message_id_collision_key FROM logical_messages WHERE user_id = $1 AND account_id = $4 AND canonical_message_id IS NULL AND body_fingerprint = $2 AND header_fingerprint = $3 ORDER BY created_at ASC LIMIT 1 FOR UPDATE`, [hydrated.userId, hydrated.bodyFingerprint, hydrated.headerFingerprint, hydrated.accountId]);
  return { logical: result.rows[0] || null, collision: false };
}

async function findParentLogical(client: PoolClient, hydrated: HydratedLogicalMessage) {
  const replyId = normalizeMessageIdList(hydrated.rawInReplyTo).at(-1);
  if (replyId) {
    const direct = await client.query(`SELECT id, conversation_id, canonical_message_id, subject FROM logical_messages WHERE user_id = $1 AND account_id = $3 AND canonical_message_id = $2 ORDER BY created_at ASC FOR UPDATE`, [hydrated.userId, replyId, hydrated.accountId]);
    if (direct.rows.length === 1) return { ...direct.rows[0], relationType: 'in-reply-to' };
    if (direct.rows.length > 1) return { ambiguous: true, relationType: 'ambiguous-in-reply-to', canonical_message_id: replyId };
  }
  // P1-07: Batch References lookup — one query for all referenced IDs
  // instead of N sequential queries. Preserve EXACT semantics:
  //   iterate refs newest→oldest (reverse of References header order)
  //   for each ID: 0 → continue, 1 → parent, >1 → ambiguous for THIS ID
  // Direct In-Reply-To (checked above) still has higher priority.
  const refs = normalizeMessageIdList(hydrated.rawReferences);
  if (refs.length > 0) {
    const reversed = [...refs].reverse(); // newest→oldest
    const batch = await client.query(
      `SELECT id, conversation_id, canonical_message_id, subject FROM logical_messages
        WHERE user_id = $1 AND account_id = $3 AND canonical_message_id = ANY($2::text[])
        ORDER BY created_at ASC FOR UPDATE`,
      [hydrated.userId, reversed, hydrated.accountId],
    );
    // Build a Map<canonical_message_id, candidate[]>
    const byId = new Map();
    for (const row of batch.rows) {
      if (!byId.has(row.canonical_message_id)) byId.set(row.canonical_message_id, []);
      byId.get(row.canonical_message_id).push(row);
    }
    // Iterate newest→oldest, preserving exact semantics
    for (const referencedId of reversed) {
      const candidates = byId.get(referencedId);
      if (!candidates || candidates.length === 0) continue; // 0 → continue
      if (candidates.length === 1) return { ...candidates[0], relationType: 'references' };
      return { ambiguous: true, relationType: 'ambiguous-references', canonical_message_id: referencedId };
    }
  }
  return null;
}

async function findPreviousSeriesMessage(client: PoolClient, hydrated: HydratedLogicalMessage) {
  // P1-08: Bounded candidate search — fetch the last N (10) potential candidates
  // with the same canonical subject in the time window, then let the series
  // decision function evaluate them sequentially (newest→oldest) and pick the
  // first VALID one. This prevents a single invalid latest candidate from
  // blocking an older valid candidate.
  const result = await client.query(`
    SELECT lm.*, c.logical_message_count, m.from_email, m.to_addresses, m.body_text, m.date, m.conversation_raw_headers
      FROM logical_messages lm
      JOIN conversations c ON c.id = lm.conversation_id AND c.user_id = lm.user_id AND c.account_id = lm.account_id
      JOIN messages m ON m.logical_message_id = lm.id AND m.account_id = lm.account_id
     WHERE lm.user_id = $1 AND lm.account_id = $3 AND lm.canonical_subject = $2
       AND lm.message_date > NOW() - INTERVAL '7 days'
       AND m.is_deleted = false
     ORDER BY lm.message_date DESC NULLS LAST LIMIT 10
  `, [hydrated.userId, hydrated.canonicalSubject, hydrated.accountId]);
  return result.rows.length ? result.rows : null;
}

async function findProviderConversation(client: PoolClient, hydrated: HydratedLogicalMessage, provider: ConversationProviderRef | null | undefined) {
  // Only provider identities explicitly classified as strong (or the stable
  // Outlook Thread-Index root) may select a conversation. Generic IMAP
  // THREADID/OBJECTID values are provider metadata, not portable threading
  // evidence; treating them as mappings can merge unrelated messages.
  const usable = provider?.isStrong || provider?.source === 'outlook-conversation-index-root';
  if (!usable || !provider?.providerThreadId || !hydrated.accountId) return null;
  const result = await client.query(`SELECT conversation_id FROM provider_thread_mappings WHERE user_id = $1 AND account_id = $2 AND provider = $3 AND provider_thread_id = $4 FOR UPDATE`, [hydrated.userId, hydrated.accountId, provider.provider, provider.providerThreadId]);
  return result.rows[0]?.conversation_id || null;
}

export function conversationSerializeKey(userId: string, accountId: string): string {
  // UUIDs are case-insensitive in PostgreSQL but a JS string hash is not: the
  // request may spell an account id in uppercase while the projection hashes
  // the lowercase id it read from the database. Normalise so both sides take
  // the same advisory lock (lowercase input is unchanged).
  return `inboxora:conversation:${String(userId).toLowerCase()}:${String(accountId).toLowerCase()}`;
}

/**
 * Keep `provider_thread_mappings` consistent when an automatic merge or
 * duplicate consolidation removes a conversation.
 *
 * The mapping rows carry `fk_provider_mapping_conversation_account` with no
 * ON DELETE action, so deleting a mapped conversation aborts the whole ingest
 * transaction with a 23503 ("update or delete on table conversations violates
 * foreign key constraint ... on table provider_thread_mappings"). A mapping is
 * only useful while its conversation exists: follow the surviving conversation
 * when there is one, otherwise drop the stale mapping. Manual merges already do
 * the same in conversationOverrides.
 */
export async function reassignProviderThreadMappings(
  client: PoolClient,
  { userId, accountId, fromConversationIds, toConversationId }: {
    userId: string;
    accountId: string;
    fromConversationIds: Array<string | null | undefined>;
    toConversationId: string | null;
  },
): Promise<void> {
  const ids = [...new Set(fromConversationIds.filter((id): id is string => typeof id === 'string' && id.length > 0))];
  if (!ids.length) return;
  if (toConversationId) {
    await client.query(
      `UPDATE provider_thread_mappings
          SET conversation_id = $1, last_seen_at = NOW()
        WHERE user_id = $2 AND account_id = $3 AND conversation_id = ANY($4::uuid[])`,
      [toConversationId, userId, accountId, ids],
    );
  } else {
    await client.query(
      'DELETE FROM provider_thread_mappings WHERE user_id = $1 AND account_id = $2 AND conversation_id = ANY($3::uuid[])',
      [userId, accountId, ids],
    );
  }
}

/**
 * Move the provider-thread mappings that belonged exclusively to a moved
 * subtree.
 *
 * When a subtree moves from conversation A to B but A survives (it still owns
 * other messages), reassigning all of A's mappings would misroute the threads
 * that stayed. But leaving all of them also misroutes: a key carried only by
 * the moved messages now points at A, so a later parentless message with that
 * key would select the wrong conversation. A key is transferred only when no
 * message left in A still carries it.
 */
async function transferExclusiveProviderMappings(
  client: PoolClient,
  { userId, accountId, movedLogicalIds, fromConversationIds, toConversationId }: {
    userId: string;
    accountId: string;
    movedLogicalIds: Array<string | null | undefined>;
    fromConversationIds: Array<string | null | undefined>;
    toConversationId: string | null;
  },
): Promise<void> {
  const moved = [...new Set(movedLogicalIds.filter((id): id is string => typeof id === 'string' && id.length > 0))];
  const from = [...new Set(fromConversationIds.filter((id): id is string => typeof id === 'string' && id.length > 0))];
  if (!moved.length || !from.length || !toConversationId) return;
  await client.query(`
    WITH moved_keys AS (
      SELECT DISTINCT split_part(m.provider_namespace, ':', 1) AS provider, m.provider_thread_id
        FROM messages m
       WHERE m.account_id = $2
         AND m.logical_message_id = ANY($1::uuid[])
         AND m.provider_namespace IS NOT NULL
         AND m.provider_thread_id IS NOT NULL
    ), retained_keys AS (
      SELECT DISTINCT split_part(m.provider_namespace, ':', 1) AS provider, m.provider_thread_id
        FROM messages m
       WHERE m.account_id = $2
         AND m.conversation_id = ANY($3::uuid[])
         AND m.provider_namespace IS NOT NULL
         AND m.provider_thread_id IS NOT NULL
    )
    UPDATE provider_thread_mappings mapping
       SET conversation_id = $4, last_seen_at = NOW()
      FROM moved_keys moved
     WHERE mapping.user_id = $5
       AND mapping.account_id = $2
       AND mapping.provider = moved.provider
       AND mapping.provider_thread_id = moved.provider_thread_id
       -- Only a mapping that still points at one of the source conversations
       -- describes this move; one owned by another conversation is untouched.
       AND mapping.conversation_id = ANY($3::uuid[])
       AND NOT EXISTS (
         SELECT 1 FROM retained_keys retained
          WHERE retained.provider = moved.provider
            AND retained.provider_thread_id = moved.provider_thread_id
       )`,
  [moved, accountId, from, toConversationId, userId]);
}

/**
 * Retire only the conversations that are genuinely empty, moving their provider
 * thread mappings to the surviving conversation first.
 *
 * A merge can move one subtree out of a conversation that still owns other
 * messages. Transferring every mapping of such a conversation would misroute
 * all future mail of those provider threads, so the emptiness decision and the
 * mapping transfer happen together under row locks: the mappings of a
 * conversation that survives stay exactly where they are.
 */
async function retireEmptyConversations(
  client: PoolClient,
  { userId, accountId, conversationIds, reassignTo }: {
    userId: string;
    accountId: string;
    conversationIds: Array<string | null | undefined>;
    reassignTo: string | null;
  },
): Promise<string[]> {
  const requested = [...new Set(conversationIds.filter((id): id is string => typeof id === 'string' && id.length > 0))];
  if (!requested.length) return [];
  const deletable = await client.query<{ id: string }>(`
    SELECT c.id FROM conversations c
     WHERE c.user_id = $1 AND c.id = ANY($2::uuid[])
       AND NOT EXISTS (SELECT 1 FROM logical_messages lm WHERE lm.conversation_id = c.id)
       AND NOT EXISTS (SELECT 1 FROM conversation_aliases ca WHERE ca.alias_conversation_id = c.id OR ca.canonical_conversation_id = c.id)
       AND NOT EXISTS (SELECT 1 FROM conversation_overrides co WHERE co.conversation_id = c.id)
     FOR UPDATE`, [userId, requested]);
  const retired = deletable.rows.map(row => row.id);
  if (!retired.length) return [];
  await reassignProviderThreadMappings(client, { userId, accountId, fromConversationIds: retired, toConversationId: reassignTo });
  await client.query('DELETE FROM conversations WHERE user_id = $1 AND id = ANY($2::uuid[])', [userId, retired]);
  return retired;
}

export async function upsertConversationCopy(copy: ConversationCopyInput, { identities = [], provider = null, userId = null }: { identities?: unknown[]; provider?: ConversationProviderRef | null; userId?: string | null } = {}): Promise<ConversationUpsertResult> {
  // P0-02: userId MUST be passed explicitly by the caller (from session context).
  // Do NOT trust copy.user_id — it is caller-controlled and could be spoofed.
  // Tenant ownership must come from the authenticated/session context. A copy row
  // is caller-controlled input at this boundary, so never fall back to user_id
  // carried by the payload (that would permit cross-tenant attachment).
  const effectiveUserId = userId;
  if (!effectiveUserId) throw new Error('userId is required for conversation persistence');
  const accountId = typeof copy.account_id === 'string' ? copy.account_id : '';
  if (!accountId) throw new Error('account_id is required for conversation persistence');
  return withTransaction(async client => {
    return _upsertConversationCopyWithClient(client, copy, { identities, provider, userId: effectiveUserId });
  }, { serializable: true, serializeKey: conversationSerializeKey(effectiveUserId, accountId) });
}

/**
 * Whether a transport has a provider-native, per-mailbox message identity.
 *
 * Only the native adapters do: Microsoft Graph stores Graph's immutable message
 * id and Gmail API stores Gmail's message id (labels are membership, one row per
 * message). Every IMAP account, including Gmail over IMAP, identifies a message
 * by its physical (account_id, uid, folder) triple, and the same provider
 * message id legitimately repeats across folder/label copies.
 */
export function hasNativeProviderIdentity(mailTransport: string | null | undefined): boolean {
  return mailTransport === 'gmail_api' || mailTransport === 'microsoft_graph';
}

export async function _upsertConversationCopyWithClient(
  client: PoolClient,
  copy: ConversationCopyInput,
  { identities = [], provider = null, userId = null, repairExisting = false }: { identities?: unknown[]; provider?: ConversationProviderRef | null; userId?: string | null; repairExisting?: boolean } = {},
): Promise<ConversationUpsertResult> {
      // P0-02: Verify ownership using userId from the calling context (session),
      // NOT from copy.user_id which is caller-controlled. The query enforces
      // a.user_id = $2 where $2 is the context userId — a tenant isolation gate.
      // This internal helper is also used by retry/rebuild paths; require their
      // transaction/session context explicitly rather than trusting copy.user_id.
      const effectiveUserId = userId;
      if (!effectiveUserId) throw new Error('userId is required for conversation persistence');
      // `mail_transport` arrives in migration 0101, but this persistence path is
      // also replayed by the 4.x upgrade gate against the 0062 schema. Read it
      // through the row's jsonb form so the statement parses on every schema
      // version (a missing key is simply NULL, i.e. the legacy IMAP transport).
      const verified = await client.query(`SELECT m.*, a.user_id, to_jsonb(a)->>'mail_transport' AS mail_transport, a.automated_series_mode FROM messages m JOIN email_accounts a ON a.id = m.account_id WHERE m.id = $1 AND a.user_id = $2 FOR UPDATE OF m`, [copy.id, effectiveUserId]);
    if (verified.rows.length !== 1) throw new Error('Conversation copy not found or owner mismatch');
    const source = { ...verified.rows[0], user_id: verified.rows[0].user_id };
    const persistedAccountId = String(verified.rows[0].account_id);
    // `messages.provider_message_id` is a per-mailbox provider identity with a
    // UNIQUE (account_id, provider_message_id) index. That is only true for the
    // native transports, whose adapter stores the provider's own per-message id:
    // Microsoft Graph (immutable id) and Gmail API (one row per message, labels
    // are membership). On IMAP the same message legitimately exists once per
    // folder/label copy — Gmail's X-GM-MSGID is mailbox-wide, not copy-wide — so
    // writing it here makes the second copy of a self-sent or labelled message
    // fail the whole projection transaction with 23505. IMAP identity is the
    // physical (account_id, uid, folder) triple; X-GM-THRID already reaches
    // threading through provider_thread_id, and the RFC Message-ID carries the
    // logical identity. Migration 0193 clears values written before this gate.
    const nativeProviderIdentity = hasNativeProviderIdentity(source.mail_transport);
    const hydrated = await hydrateLogicalMessage(source, { identities, userId: effectiveUserId });
    let requestedConversationId = null;
    const parent = await findParentLogical(client, hydrated);
    const decision = threadingDecision({ message: source, parent: parent?.ambiguous ? null : parent, provider, identities });
    const seriesMode = source.automated_series_mode || 'off';
    // P1-08: findPreviousSeriesMessage now returns an array of bounded candidates.
    // Iterate newest→oldest and pick the first VALID one for the series decision.
    const previousSeriesCandidates = seriesMode === 'off' ? null : await findPreviousSeriesMessage(client, hydrated);
    let series = null;
    let matchedPrevious = null;
    if (previousSeriesCandidates) {
      for (const candidate of previousSeriesCandidates) {
        const candidateDecision = seriesMode === 'strict'
          ? strictSeriesDecision({ message: { ...source, canonical_subject: hydrated.canonicalSubject, referencesAnchor: referencesAnchor(source), from_email: source.from_email }, previous: { ...candidate, canonical_subject: candidate.canonical_subject || hydrated.canonicalSubject, referencesAnchor: referencesAnchor(candidate), logical_message_count: candidate.logical_message_count }, mode: 'strict' })
          : seriesMode === 'smart'
            ? smartSeriesDecision({ message: { ...source, canonical_subject: hydrated.canonicalSubject, from_email: source.from_email, body_text: source.body_text }, previous: { ...candidate, canonical_subject: candidate.canonical_subject || hydrated.canonicalSubject, body_text: candidate.body_text }, enabled: true })
            : null;
        if (candidateDecision) {
          series = candidateDecision;
          matchedPrevious = candidate;
          break;
        }
      }
    }
    if (series && !parent?.ambiguous) { decision.kind = series.kind || decision.kind; decision.reason = series.kind || decision.reason; decision.confidence = series.confidence || decision.confidence; }
    if (parent?.ambiguous) decision.reason = parent.relationType;
    const existing = await findExistingLogical(client, hydrated, { repairExisting, sourceLogicalId: typeof source.logical_message_id === 'string' ? source.logical_message_id : null });
    let logical = existing.logical;
    const collision = existing.collision;
    if (!logical) {
      const insert = await client.query(`INSERT INTO logical_messages (user_id, account_id, canonical_message_id, raw_message_id, message_id_collision_key, raw_in_reply_to, raw_references, parsed_in_reply_to, parsed_references, subject, canonical_subject, direction, message_date, body_fingerprint, header_fingerprint, threading_reason, threading_confidence) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) ON CONFLICT DO NOTHING RETURNING id, conversation_id`, [hydrated.userId, hydrated.accountId, hydrated.canonicalMessageId, hydrated.rawMessageId, hydrated.collisionKey, hydrated.rawInReplyTo, hydrated.rawReferences, JSON.stringify(normalizeMessageIdList(hydrated.rawInReplyTo)), JSON.stringify(normalizeMessageIdList(hydrated.rawReferences)), source.subject || null, hydrated.canonicalSubject, hydrated.direction, hydrated.messageDate, hydrated.bodyFingerprint, hydrated.headerFingerprint, decision.reason, decision.confidence]);
      logical = insert.rows[0] || null;
      if (!logical) {
        const winner = hydrated.canonicalMessageId
          ? await client.query(`SELECT id, conversation_id, parent_logical_message_id FROM logical_messages WHERE user_id = $1 AND account_id = $4 AND canonical_message_id = $2 AND message_id_collision_key = $3 FOR UPDATE`, [hydrated.userId, hydrated.canonicalMessageId, hydrated.collisionKey, hydrated.accountId])
          : await client.query(`SELECT id, conversation_id, parent_logical_message_id FROM logical_messages WHERE user_id = $1 AND account_id = $4 AND canonical_message_id IS NULL AND body_fingerprint = $2 AND header_fingerprint = $3 ORDER BY created_at ASC LIMIT 1 FOR UPDATE`, [hydrated.userId, hydrated.bodyFingerprint, hydrated.headerFingerprint, hydrated.accountId]);
        logical = winner.rows[0] || null;
      }
      if (!logical) throw new Error('Logical message insert raced without a recoverable winner');
    }
    else await client.query('UPDATE logical_messages SET updated_at = NOW(), threading_reason = $2, threading_confidence = $3 WHERE id = $1 AND account_id = $4', [logical.id, decision.reason, decision.confidence, hydrated.accountId]);
    const providerConversationId = await findProviderConversation(client, hydrated, provider);
    // Strong evidence discovered during replay/rebuild must be able to repair a
    // provisional legacy assignment. An unambiguous RFC parent is authoritative;
    // provider identity is next, and the existing logical assignment is only the
    // fallback. Manual overrides/locks are applied immediately below and can still
    // preserve or redirect explicit user intent.
    let conversationId = repairExisting
      ? parent?.conversation_id || providerConversationId || logical.conversation_id
      : logical.conversation_id || providerConversationId || parent?.conversation_id;
    if (series?.kind === 'automated_reference_series' || series?.kind === 'automated_smart_series') conversationId = matchedPrevious?.conversation_id || conversationId;
    // During repair, evaluate conversation-level intent against the message's current
    // placement before RFC/provider evidence proposes a different destination. Otherwise
    // a lock on the existing conversation would be invisible after conversationId was
    // tentatively replaced with the parent conversation.
    const overrideConversationId = repairExisting && logical.conversation_id
      ? logical.conversation_id
      : conversationId;
    const override = await effectiveConversationOverride(client, { userId: hydrated.userId, accountId: hydrated.accountId, conversationId: overrideConversationId, logicalMessageId: logical.id });
    if (override.merge?.target_id) requestedConversationId = await resolveConversationAlias(client, { userId: hydrated.userId, accountId: hydrated.accountId, conversationId: override.merge.target_id });
    // manual-split records the deliberate destination as its current conversation;
    // older rows do not necessarily carry target_id. Preserve that placement on replay.
    if (override.split) requestedConversationId = override.split.target_id
      ? await resolveConversationAlias(client, { userId: hydrated.userId, accountId: hydrated.accountId, conversationId: override.split.target_id })
      : logical.conversation_id;
    // A locked conversation preserves its existing placement even when replay
    // discovers a different RFC parent. Message-level split/move/include overrides
    // remain authoritative through requestedConversationId below.
    if (override.locked && logical.conversation_id) conversationId = logical.conversation_id;
    if (override.move?.target_id) requestedConversationId = await resolveConversationAlias(client, { userId: hydrated.userId, accountId: hydrated.accountId, conversationId: override.move.target_id });
    const previousConversationId = logical.conversation_id;
    if (override.forceExclude) conversationId = null;
    if (override.forceExclude) {
      // P0-08: Force-exclude detaches the LogicalMessage from its Conversation
      // but PRESERVES the LogicalMessage identity (logical_message_id stays
      // set on messages) and the owner marker (conversation_user_id stays).
      // This satisfies chk_message_conversation_owner_present (conversation_id
      // IS NULL → constraint passes regardless of conversation_user_id) and
      // fk_message_account_conversation_owner (account_id + conversation_user_id
      // still references email_accounts).
      // Setting conversation_id = NULL on messages with conversation_user_id still
      // set is safe because fk_message_conversation_owner is DEFERRABLE and
      // NULL conversation_id makes the composite FK NULL (not violated).
      await client.query('UPDATE messages SET conversation_id = NULL, threading_reason = $1, threading_confidence = 0 WHERE logical_message_id = $2 AND conversation_user_id = $3 AND account_id = $4', ['manual-force-exclude', logical.id, hydrated.userId, hydrated.accountId]);
      await client.query('UPDATE logical_messages SET conversation_id = NULL, parent_logical_message_id = NULL, updated_at = NOW() WHERE id = $1 AND user_id = $2 AND account_id = $3', [logical.id, hydrated.userId, hydrated.accountId]);
      if (previousConversationId) await client.query('DELETE FROM conversation_evidence WHERE logical_message_id = $1 AND conversation_id = $2 AND user_id = $3 AND account_id = $4', [logical.id, previousConversationId, hydrated.userId, hydrated.accountId]);
      await client.query('UPDATE unresolved_message_references SET resolved_logical_message_id = NULL, resolved_at = NULL WHERE resolved_logical_message_id = $1 AND user_id = $2 AND account_id = $3', [logical.id, hydrated.userId, hydrated.accountId]);
      if (previousConversationId) await refreshConversationAggregates(client, hydrated.userId, previousConversationId);
      // Return the logical message ID so the caller knows identity is preserved.
      return { logicalMessageId: logical.id, conversationId: null, kind: 'excluded', canonicalSubject: hydrated.canonicalSubject };
    }
    if (override.forceInclude?.target_id) requestedConversationId = await resolveConversationAlias(client, { userId: hydrated.userId, accountId: hydrated.accountId, conversationId: override.forceInclude.target_id });
    if (override.locked && conversationId) requestedConversationId = await resolveConversationAlias(client, { userId: hydrated.userId, accountId: hydrated.accountId, conversationId });
    if (requestedConversationId) conversationId = requestedConversationId;
    if (!conversationId) conversationId = (await client.query(`INSERT INTO conversations (user_id, account_id, kind, subject_snapshot, canonical_subject, first_message_at, last_message_at, logical_message_count, copy_count, unread_count, threading_confidence) VALUES ($1,$2,$3,$4,$5,$6,$6,0,0,0,$7) RETURNING id`, [hydrated.userId, hydrated.accountId, decision.kind, source.subject || null, hydrated.canonicalSubject, hydrated.messageDate, decision.confidence])).rows[0].id;
    const conversationChanged = previousConversationId !== conversationId;
    // A parent edge is only valid inside one conversation (the CE invariant is
    // asserted by the delayed reconcile and the rebuild dry-run). Linking a
    // message to an RFC parent that already lives in another conversation used
    // to write a cross-conversation edge, which then made every later delayed
    // reconcile of that account throw and lose its ingest transaction. Keep a
    // still-valid existing edge, clear one that now crosses, and only store the
    // discovered parent when it belongs to the final conversation.
    let parentToStore: string | null = logical.parent_logical_message_id ?? null;
    if (parentToStore) {
      const existingParent = await client.query<{ conversation_id: string | null }>(
        'SELECT conversation_id FROM logical_messages WHERE id = $1 AND user_id = $2 AND account_id = $3',
        [parentToStore, hydrated.userId, hydrated.accountId],
      );
      const existingConversation = existingParent.rows[0]?.conversation_id ?? null;
      if (!existingParent.rows.length || (existingConversation !== null && existingConversation !== conversationId)) parentToStore = null;
    }
    if (!parentToStore && parent && !parent.ambiguous && (parent.conversation_id == null || parent.conversation_id === conversationId)) {
      parentToStore = parent.id;
    }
    await client.query(`UPDATE logical_messages SET conversation_id = $1, parent_logical_message_id = $2, updated_at = NOW() WHERE id = $3 AND account_id = $4`, [conversationId, parentToStore, logical.id, hydrated.accountId]);
    const attached = await client.query(`UPDATE messages SET logical_message_id = $1, conversation_id = $2, conversation_user_id = $3, canonical_message_id = $4, provider_message_id = CASE WHEN $11::boolean THEN COALESCE($5, provider_message_id) ELSE NULL END, provider_thread_id = COALESCE($6, provider_thread_id), provider_namespace = COALESCE($7, provider_namespace), thread_id = CASE WHEN $7 LIKE 'gmail:%' AND $6 IS NOT NULL THEN 'gmail:' || $6 ELSE thread_id END, threading_reason = $8, threading_confidence = $9, threading_algorithm_version = 'conversation-v2', row_version = row_version + 1 WHERE id = $10 RETURNING id`, [logical.id, conversationId, hydrated.userId, hydrated.canonicalMessageId, provider?.providerMessageId || null, provider?.providerThreadId || null, provider?.namespace || provider?.provider || null, decision.reason, decision.confidence, source.id, nativeProviderIdentity]);
    if (attached.rowCount !== 1) throw new Error('Conversation copy attachment failed');
    if (conversationChanged) {
      // A LogicalMessage represents all physical copies of one RFC message. When
      // replay repairs its conversation, move every copy atomically rather than
      // leaving sibling account/folder copies attached to the stale container.
      await client.query('UPDATE messages SET conversation_id = $1, conversation_user_id = $2 WHERE logical_message_id = $3 AND conversation_user_id = $2 AND account_id = $4', [conversationId, hydrated.userId, logical.id, hydrated.accountId]);
      if (previousConversationId) await transferExclusiveProviderMappings(client, {
        userId: hydrated.userId,
        accountId: persistedAccountId,
        movedLogicalIds: [logical.id],
        fromConversationIds: [previousConversationId],
        toConversationId: conversationId,
      });
      if (previousConversationId) await refreshConversationAggregates(client, hydrated.userId, previousConversationId);
      if (previousConversationId) {
        await retireEmptyConversations(client, {
          userId: hydrated.userId,
          accountId: persistedAccountId,
          conversationIds: [previousConversationId],
          reassignTo: conversationId,
        });
      }
    }
    if ((provider?.isStrong || provider?.source === 'outlook-conversation-index-root') && provider?.providerThreadId) await client.query(`INSERT INTO provider_thread_mappings (user_id, account_id, provider, provider_thread_id, conversation_id, last_seen_at, diagnostics) VALUES ($1,$2,$3,$4,$5,NOW(),$6::jsonb) ON CONFLICT (user_id, account_id, provider, provider_thread_id) DO UPDATE SET conversation_id = EXCLUDED.conversation_id, last_seen_at = NOW(), diagnostics = EXCLUDED.diagnostics`, [hydrated.userId, hydrated.accountId, provider.provider, provider.providerThreadId, conversationId, JSON.stringify(provider.diagnostics || {})]);
    const unresolved = [...new Set([...normalizeMessageIdList(hydrated.rawInReplyTo), ...normalizeMessageIdList(hydrated.rawReferences)])].filter(id => id !== hydrated.canonicalMessageId);
    if (unresolved.length) {
      const known = await client.query(`SELECT id, canonical_message_id FROM logical_messages WHERE user_id = $1 AND account_id = $3 AND canonical_message_id = ANY($2::text[])`, [hydrated.userId, unresolved, hydrated.accountId]);
      const knownIds = new Set(known.rows.map(row => row.canonical_message_id));
      const inReplyToId = normalizeMessageIdList(hydrated.rawInReplyTo).at(-1);

      const missingReferences = [];
      for (const [position, referenced] of unresolved.entries()) {
        if (!knownIds.has(referenced)) {
          const relationType = referenced === inReplyToId ? 'in-reply-to' : 'references';
          missingReferences.push({ referenced, relationType, position });
        }
      }

      if (missingReferences.length > 0) {
        const values = [];
        const queryParams: unknown[] = [hydrated.userId, hydrated.accountId, logical.id];
        let offset = 4;

        for (const ref of missingReferences) {
          values.push(`($1, $2, $3, $${offset++}, $${offset++}, $${offset++})`);
          queryParams.push(ref.referenced, ref.relationType, ref.position);
        }

        await client.query(`INSERT INTO unresolved_message_references (user_id, account_id, child_logical_message_id, referenced_message_id, relation_type, reference_position) VALUES ${values.join(', ')} ON CONFLICT DO NOTHING`, queryParams);
      }
    }
    const waiting = await client.query(`UPDATE unresolved_message_references SET resolved_logical_message_id = $1, resolved_at = NOW() WHERE user_id = $2 AND account_id = $4 AND referenced_message_id = $3 AND resolved_at IS NULL RETURNING id, child_logical_message_id`, [logical.id, hydrated.userId, hydrated.canonicalMessageId, hydrated.accountId]);
    if (waiting.rows.length > 0) {
      const childIds = waiting.rows.map(r => r.child_logical_message_id);

      const component = await client.query(`WITH RECURSIVE component(root_id, id, path) AS (
        SELECT id as root_id, id, ARRAY[id] FROM logical_messages WHERE id = ANY($1::uuid[]) AND user_id = $2 AND account_id = $3
        UNION ALL
        SELECT component.root_id, lm.id, component.path || lm.id FROM logical_messages lm JOIN component ON lm.parent_logical_message_id = component.id
         WHERE lm.user_id = $2 AND lm.account_id = $3 AND NOT lm.id = ANY(component.path)
      ) SELECT component.root_id, lm.id, lm.conversation_id, c.manually_locked FROM logical_messages lm JOIN component ON component.id = lm.id LEFT JOIN conversations c ON c.id = lm.conversation_id`, [childIds, hydrated.userId, hydrated.accountId]);

      const allOldConversationIds = new Set<string>();
      for (const node of component.rows) {
        if (node.conversation_id) allOldConversationIds.add(node.conversation_id);
      }

      const convIds = [...allOldConversationIds];
      const logicalIds = component.rows.map(n => n.id);
      const convOverrides = convIds.length
        ? (await client.query(`SELECT override_type, target_id, reason, logical_message_id, conversation_id FROM conversation_overrides WHERE user_id = $1 AND account_id = $3 AND conversation_id = ANY($2::uuid[]) AND logical_message_id IS NULL ORDER BY created_at DESC, id DESC`, [hydrated.userId, convIds, hydrated.accountId])).rows
        : [];
      const msgOverrides = logicalIds.length
        ? (await client.query(`SELECT override_type, target_id, reason, logical_message_id FROM conversation_overrides WHERE user_id = $1 AND account_id = $3 AND logical_message_id = ANY($2::uuid[]) ORDER BY created_at DESC, id DESC`, [hydrated.userId, logicalIds, hydrated.accountId])).rows
        : [];

      // Build per-node override maps
      const convLatestByConv = new Map();
      for (const row of convOverrides) {
        if (!convLatestByConv.has(row.conversation_id)) convLatestByConv.set(row.conversation_id, new Map());
        const m = convLatestByConv.get(row.conversation_id);
        if (!m.has(row.override_type)) m.set(row.override_type, row);
      }
      const msgLatestByLogical = new Map();
      for (const row of msgOverrides) {
        if (!msgLatestByLogical.has(row.logical_message_id)) msgLatestByLogical.set(row.logical_message_id, new Map());
        const m = msgLatestByLogical.get(row.logical_message_id);
        if (!m.has(row.override_type)) m.set(row.override_type, row);
      }

      const nodesByRoot = new Map<string, any[]>();
      for (const row of component.rows) {
        if (!nodesByRoot.has(row.root_id)) nodesByRoot.set(row.root_id, []);
        nodesByRoot.get(row.root_id)!.push(row);
      }

      const validRootsToMove = [];
      const nodesToMove = [];
      const validOldConvIds = new Set<string>();

      for (const rootId of childIds) {
        const nodes = nodesByRoot.get(rootId) || [];
        let blockedMove = false;
        const oldConversationIdsForRoot = new Set<string>();

        for (const node of nodes) {
          if (node.conversation_id) oldConversationIdsForRoot.add(node.conversation_id);
          const convMap = convLatestByConv.get(node.conversation_id) || new Map();
          const msgMap = msgLatestByLogical.get(node.id) || new Map();
          const hasForceExclude = convMap.has('force-exclude') || msgMap.has('force-exclude');
          const hasForceInclude = convMap.has('force-include') || msgMap.has('force-include');
          const hasSplit = convMap.has('manual-split') || msgMap.has('manual-split');
          const hasLock = convMap.has('lock-conversation') || msgMap.has('lock-conversation');
          if (node.manually_locked || hasForceExclude || hasForceInclude || hasSplit || hasLock) blockedMove = true;
        }

        if (!blockedMove && nodes.length && [...oldConversationIdsForRoot].some(id => id !== conversationId)) {
          validRootsToMove.push(rootId);
          for (const node of nodes) nodesToMove.push(node.id);
          for (const cId of oldConversationIdsForRoot) validOldConvIds.add(cId);
        }
      }

      if (validRootsToMove.length > 0) {
        await client.query(`UPDATE logical_messages SET conversation_id = $1, parent_logical_message_id = CASE WHEN id = ANY($2::uuid[]) THEN $3::uuid ELSE parent_logical_message_id END, updated_at = NOW() WHERE id = ANY($4::uuid[]) AND user_id = $5 AND account_id = $6`, [conversationId, validRootsToMove, logical.id, nodesToMove, hydrated.userId, hydrated.accountId]);
        await client.query('UPDATE messages SET conversation_id = $1, conversation_user_id = $2 WHERE logical_message_id = ANY($3::uuid[]) AND conversation_user_id = $2 AND account_id = $4', [conversationId, hydrated.userId, nodesToMove, hydrated.accountId]);

        // A key that moved with the subtree but is no longer represented in its
        // old conversation follows it; keys still present there stay.
        const oldConvsArr = [...validOldConvIds];
        await transferExclusiveProviderMappings(client, {
          userId: hydrated.userId,
          accountId: persistedAccountId,
          movedLogicalIds: nodesToMove,
          fromConversationIds: oldConvsArr,
          toConversationId: conversationId,
        });

        const touched = new Set([...validOldConvIds, conversationId]);
        for (const touchedId of touched) await refreshConversationAggregates(client, hydrated.userId, touchedId);

        if (oldConvsArr.length > 0) {
          await retireEmptyConversations(client, {
            userId: hydrated.userId,
            accountId: persistedAccountId,
            conversationIds: oldConvsArr,
            reassignTo: conversationId,
          });
        }

        // Moving a subtree can expose an edge that already crossed conversations
        // before this reconcile (written by an older build): the child is moved
        // but its parent stays behind, or the reverse. That is invalid CE state,
        // not a reason to discard the ingest transaction (which used to make the
        // whole account un-ingestable once one edge existed). Repair the edge by
        // detaching the child; the rebuild re-derives threading from headers.
        const crossEdges = await client.query<{ id: string }>(`SELECT child.id
            FROM logical_messages child
            JOIN logical_messages parent ON parent.id = child.parent_logical_message_id
           WHERE child.user_id = $1 AND child.account_id = $2
             AND (child.id = ANY($3::uuid[]) OR parent.id = ANY($3::uuid[]))
             AND child.conversation_id IS DISTINCT FROM parent.conversation_id`, [hydrated.userId, hydrated.accountId, nodesToMove]);
        if (crossEdges.rows.length) {
          await client.query(
            'UPDATE logical_messages SET parent_logical_message_id = NULL, updated_at = NOW() WHERE id = ANY($1::uuid[])',
            [crossEdges.rows.map(row => row.id)],
          );
          console.warn(`Conversation reconcile detached ${crossEdges.rows.length} cross-conversation parent edge(s) for account ${hydrated.accountId}`);
        }
      }
    }
    if (parent?.ambiguous) await client.query(`INSERT INTO conversation_evidence (user_id, account_id, conversation_id, logical_message_id, evidence_type, evidence_value_hash, weight, details) VALUES ($1,$2,$3,$4,'ambiguous-parent',$5,0,$6::jsonb) ON CONFLICT DO NOTHING`, [hydrated.userId, hydrated.accountId, conversationId, logical.id, createHash('sha256').update(String(parent.canonical_message_id)).digest('hex'), JSON.stringify({ canonical_message_id: parent.canonical_message_id, relation_type: parent.relationType })]);
    const evidence: [string | null | undefined, number | undefined, Record<string, unknown>][] = [[decision.reason, decision.confidence, { relationType: parent?.relationType || null, provider: provider?.provider || null }]];
    if (series) evidence.push([series.kind, series.confidence, { mode: seriesMode, previousLogicalMessageId: matchedPrevious?.id || null }]);
    if (parent) evidence.push(['rfc-parent', 0.99, { parentLogicalMessageId: parent.id }]);
    if ((provider?.isStrong || provider?.source === 'outlook-conversation-index-root') && provider?.providerThreadId) evidence.push(['provider-thread-id', 1, { provider: provider.provider }]);
    if (collision) evidence.push(['message-id-collision', 0, { canonicalMessageId: hydrated.canonicalMessageId, collisionKey: hydrated.collisionKey }]);
    if (evidence.length > 0) {
      const types = evidence.map(e => e[0]);
      const weights = evidence.map(e => e[1]);
      const details = evidence.map(e => JSON.stringify(e[2]));
      const hashes = details.map(d => createHash('sha256').update(d).digest('hex'));
      await client.query(`INSERT INTO conversation_evidence (user_id, account_id, conversation_id, logical_message_id, evidence_type, evidence_value_hash, weight, details)
        SELECT $1, $2, $3, $4, u.type, u.hash, u.weight, u.details::jsonb
        FROM unnest($5::text[], $6::text[], $7::float8[], $8::jsonb[]) AS u(type, hash, weight, details)
        ON CONFLICT DO NOTHING`, [hydrated.userId, hydrated.accountId, conversationId, logical.id, types, hashes, weights, details]);
    }
    await client.query(`UPDATE conversations c SET first_message_at = (SELECT MIN(message_date) FROM logical_messages WHERE conversation_id = c.id), last_message_at = (SELECT MAX(message_date) FROM logical_messages WHERE conversation_id = c.id), subject_snapshot = COALESCE((SELECT subject FROM logical_messages WHERE conversation_id = c.id ORDER BY message_date ASC NULLS LAST, id LIMIT 1), c.subject_snapshot), canonical_subject = COALESCE((SELECT canonical_subject FROM logical_messages WHERE conversation_id = c.id ORDER BY message_date ASC NULLS LAST, id LIMIT 1), c.canonical_subject), logical_message_count = (SELECT COUNT(*) FROM logical_messages WHERE conversation_id = c.id), copy_count = (SELECT COUNT(*) FROM messages WHERE conversation_id = c.id AND is_deleted = false), unread_count = (SELECT COUNT(*) FROM logical_messages lm WHERE lm.conversation_id = c.id AND EXISTS (SELECT 1 FROM messages m WHERE m.logical_message_id = lm.id AND m.conversation_id = c.id AND m.is_deleted = false AND m.is_read = false)), updated_at = NOW() WHERE c.id = $1`, [conversationId]);
    return { logicalMessageId: logical.id, conversationId, kind: decision.kind, canonicalSubject: hydrated.canonicalSubject };
}
