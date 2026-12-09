/** Minimal query surface shared by a transaction client and the application's pool helper. */
interface QueryExecutor {
  query<T extends Record<string, unknown>>(text: string, values?: readonly unknown[]): Promise<{ rows: T[] }>;
}

/**
 * A legacy IMAP physical row deliberately never receives a Graph provider id.  The
 * separate binding keeps the old local UUID usable without collapsing a second
 * provider copy or claiming that an RFC Message-ID is a Graph identity.
 */
export interface GraphMessageBinding {
  canonicalMessageId: string;
  providerMessageId: string;
}

export type GraphIdentityResolution =
  | { kind: 'resolved'; providerMessageId: string; canonicalMessageId: string }
  | { kind: 'account_connection_missing' }
  | { kind: 'identity_missing' }
  | { kind: 'binding_ambiguous' };

/** Resolve direct native identity or one verified legacy alias for this account+connection. */
export async function resolveGraphMessageIdentity(
  client: QueryExecutor,
  input: { messageId: string; accountId: string; connectionId: string | null | undefined; directProviderMessageId: string | null | undefined },
): Promise<GraphIdentityResolution> {
  if (!input.connectionId) return { kind: 'account_connection_missing' };
  if (input.directProviderMessageId?.trim()) {
    return { kind: 'resolved', providerMessageId: input.directProviderMessageId, canonicalMessageId: input.messageId };
  }
  const binding = await client.query<{ canonical_message_id: string; provider_message_id: string | null; status: 'bound' | 'needs_review' }>(
    `SELECT b.canonical_message_id, canonical.provider_message_id, b.status
       FROM graph_legacy_message_bindings b
       JOIN messages canonical ON canonical.id = b.canonical_message_id
      WHERE b.legacy_message_id = $1 AND b.account_id = $2 AND b.connection_id = $3
        AND b.status IN ('bound', 'needs_review') AND canonical.account_id = $2
        AND (b.evidence->>'kind' = 'confirmed_provider_move'
          OR b.evidence->>'physical_move_confirmed' = 'true'
          OR canonical.folder = (SELECT legacy.folder FROM messages legacy
              WHERE legacy.id = b.legacy_message_id AND legacy.account_id = $2))
      LIMIT 2`,
    [input.messageId, input.accountId, input.connectionId],
  );
  if (binding.rows.length !== 1 || binding.rows[0]!.status !== 'bound' || !binding.rows[0]!.provider_message_id?.trim()) {
    return { kind: binding.rows.length > 0 ? 'binding_ambiguous' : 'identity_missing' };
  }
  const row = binding.rows[0]!;
  const providerMessageId = row.provider_message_id?.trim() ?? '';
  if (!providerMessageId) return { kind: 'binding_ambiguous' };
  return { kind: 'resolved', providerMessageId, canonicalMessageId: row.canonical_message_id };
}

/** Record ambiguity without ever replacing a confirmed binding. */
export async function markGraphBindingNeedsReview(client: QueryExecutor, input: { legacyMessageId: string; canonicalMessageId: string; accountId: string; connectionId: string; reason: string }): Promise<void> {
  await client.query(
    `INSERT INTO graph_legacy_message_bindings
       (legacy_message_id, canonical_message_id, account_id, connection_id, status, evidence)
     VALUES ($1, $2, $3, $4, 'needs_review', jsonb_build_object('kind', $5::text))
     ON CONFLICT (legacy_message_id) DO UPDATE SET evidence = EXCLUDED.evidence, updated_at = NOW()
       WHERE graph_legacy_message_bindings.status = 'needs_review'
         AND graph_legacy_message_bindings.canonical_message_id = EXCLUDED.canonical_message_id
         AND graph_legacy_message_bindings.account_id = EXCLUDED.account_id`,
    [input.legacyMessageId, input.canonicalMessageId, input.accountId, input.connectionId, input.reason],
  );
}

/**
 * Bind only an unambiguous legacy counterpart observed during a native Graph page.
 * An RFC Message-ID alone is intentionally insufficient: sender and timestamp must
 * agree, and multiple physical legacy rows remain a visible review case.
 */
export async function bindVerifiedLegacyGraphMessage(
  client: QueryExecutor,
  input: {
    accountId: string;
    connectionId: string;
    canonicalMessageId: string;
    providerMessageId: string;
    rfcMessageId: string | null;
    fromEmail: string | null;
    date: string | Date | null;
  },
): Promise<'bound' | 'none' | 'ambiguous'> {
  const rfcMessageId = input.rfcMessageId?.trim();
  if (!rfcMessageId) return 'none';
  const candidates = await client.query<{ id: string }>(
    `SELECT m.id
       FROM messages m
      WHERE m.account_id = $1
        AND NULLIF(BTRIM(m.provider_message_id), '') IS NULL
        AND NULLIF(BTRIM(m.message_id), '') = $2
        AND m.from_email IS NOT DISTINCT FROM $3
        AND m.date IS NOT DISTINCT FROM $4::timestamptz
        AND m.id <> $5
        AND m.folder = (SELECT canonical.folder FROM messages canonical
                        WHERE canonical.id=$5 AND canonical.account_id=$1)
      ORDER BY m.id
      LIMIT 2`,
    [input.accountId, rfcMessageId, input.fromEmail, input.date, input.canonicalMessageId],
  );
  if (candidates.rows.length === 0) return 'none';
  if (candidates.rows.length !== 1) {
    await Promise.all(candidates.rows.map(candidate => markGraphBindingNeedsReview(client, {
      legacyMessageId: candidate.id, canonicalMessageId: input.canonicalMessageId,
      accountId: input.accountId, connectionId: input.connectionId, reason: 'multiple_legacy_candidates',
    })));
    return 'ambiguous';
  }
  return recordVerifiedLegacyBinding(client, input, candidates.rows[0]!.id);
}

/** One canonical row a page wants to bind to its legacy IMAP-era counterpart. */
export interface GraphLegacyBindingCandidate {
  canonicalMessageId: string;
  providerMessageId: string;
  rfcMessageId: string | null;
  fromEmail: string | null;
  date: string | Date | null;
}

/**
 * Bind a whole page in one candidate read.
 *
 * Every applied row of a Graph page lives in the same folder (the upsert always
 * writes the delta's folder), so the per-message candidate SELECT can be evaluated
 * once for the page: the arrays are unnested and joined with the exact predicate of
 * `bindVerifiedLegacyGraphMessage`, keeping its per-canonical `ORDER BY id LIMIT 2`.
 * The binding writes then run in page order, so two canonical rows competing for
 * one legacy row resolve exactly as they did one by one.
 */
export async function bindVerifiedLegacyGraphMessages(
  client: QueryExecutor,
  input: {
    accountId: string;
    connectionId: string;
    folderPath: string;
    messages: readonly GraphLegacyBindingCandidate[];
  },
): Promise<void> {
  const eligible = input.messages.filter(message => message.rfcMessageId?.trim());
  if (!eligible.length) return;
  // A page can repeat one physical identity; one candidate read and one binding
  // write per canonical row is enough (the second pass would find the binding).
  const pageEntries = [...new Map(eligible.map(message => [message.canonicalMessageId, message])).values()];
  const candidates = await client.query<{ canonical_message_id: string; legacy_message_id: string }>(
    `SELECT v.canonical_message_id, m.id AS legacy_message_id
       FROM unnest($2::uuid[], $3::text[], $4::text[], $5::timestamptz[])
         AS v(canonical_message_id, rfc_message_id, from_email, message_date)
       JOIN LATERAL (
         SELECT legacy.id
           FROM messages legacy
          WHERE legacy.account_id = $1
            AND NULLIF(BTRIM(legacy.provider_message_id), '') IS NULL
            AND NULLIF(BTRIM(legacy.message_id), '') = v.rfc_message_id
            AND legacy.from_email IS NOT DISTINCT FROM v.from_email
            AND legacy.date IS NOT DISTINCT FROM v.message_date
            AND legacy.id <> v.canonical_message_id
            AND legacy.folder = $6
          ORDER BY legacy.id
          LIMIT 2
       ) m ON TRUE`,
    [
      input.accountId,
      pageEntries.map(message => message.canonicalMessageId),
      pageEntries.map(message => message.rfcMessageId!.trim()),
      pageEntries.map(message => message.fromEmail),
      pageEntries.map(message => message.date),
      input.folderPath,
    ],
  );
  const byCanonical = new Map<string, string[]>();
  for (const row of candidates.rows) {
    const found = byCanonical.get(row.canonical_message_id) ?? [];
    if (!found.includes(row.legacy_message_id)) found.push(row.legacy_message_id);
    byCanonical.set(row.canonical_message_id, found);
  }
  for (const message of pageEntries) {
    const found = byCanonical.get(message.canonicalMessageId) ?? [];
    if (found.length === 0) continue;
    if (found.length !== 1) {
      await Promise.all(found.map(legacyMessageId => markGraphBindingNeedsReview(client, {
        legacyMessageId, canonicalMessageId: message.canonicalMessageId,
        accountId: input.accountId, connectionId: input.connectionId, reason: 'multiple_legacy_candidates',
      })));
      continue;
    }
    await recordVerifiedLegacyBinding(client, {
      accountId: input.accountId, connectionId: input.connectionId, canonicalMessageId: message.canonicalMessageId,
    }, found[0]!);
  }
}

/**
 * Record the binding for one verified candidate, preserving a conflicting binding
 * as a review case instead of overwriting it.
 */
async function recordVerifiedLegacyBinding(
  client: QueryExecutor,
  input: { accountId: string; connectionId: string; canonicalMessageId: string },
  legacyMessageId: string,
): Promise<'bound' | 'ambiguous'> {
  const inserted = await client.query<{ legacy_message_id: string }>(
    `INSERT INTO graph_legacy_message_bindings
       (legacy_message_id, canonical_message_id, account_id, connection_id, status, evidence)
     VALUES ($1, $2, $3, $4, 'bound', jsonb_build_object('kind', 'rfc_message_id_sender_date'))
     ON CONFLICT (legacy_message_id) DO NOTHING
     RETURNING legacy_message_id`,
    [legacyMessageId, input.canonicalMessageId, input.accountId, input.connectionId],
  );
  if (inserted.rows.length === 1) return 'bound';
  const existing = await client.query<{ canonical_message_id: string; status: string }>(
    'SELECT canonical_message_id, status FROM graph_legacy_message_bindings WHERE legacy_message_id = $1 AND account_id = $2',
    [legacyMessageId, input.accountId],
  );
  if (existing.rows[0]?.canonical_message_id === input.canonicalMessageId && existing.rows[0]?.status === 'bound') return 'bound';
  await markGraphBindingNeedsReview(client, { legacyMessageId, canonicalMessageId: input.canonicalMessageId, accountId: input.accountId, connectionId: input.connectionId, reason: 'existing_binding_conflict' });
  return 'ambiguous';
}
