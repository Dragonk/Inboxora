-- no-transaction
--
-- Conversation Engine supporting indexes from the 2026-12 performance audit (I11).
--
-- Every index below serves one exact query in conversationPersistence.ts; the
-- migration-integrity suite pins both the statement and the query predicate it
-- matches, so a future query change must revisit the index.
--
-- Additive only: no row is rewritten and no existing index is dropped. Built
-- CONCURRENTLY so live mail traffic keeps flowing. Ordering: after 0188 and
-- before the application build that relies on them (PostgreSQL still answers
-- the queries correctly without them, just slower). An interrupted CONCURRENTLY
-- build can leave an INVALID index that IF NOT EXISTS keeps; repair it with a
-- forward migration that drops and rebuilds it (the 0175 precedent).

-- findPreviousSeriesMessage() (conversationPersistence.ts, the series lookup):
--   WHERE lm.user_id = $1 AND lm.account_id = $3 AND lm.canonical_subject = $2
--     AND lm.message_date > NOW() - INTERVAL '7 days'
--   ORDER BY lm.message_date DESC NULLS LAST LIMIT 10
-- The equality columns come first, so the trailing message_date is a bounded
-- range instead of a sort over the account's whole logical-message history.
CREATE INDEX CONCURRENTLY IF NOT EXISTS logical_messages_series_lookup_idx
  ON logical_messages (user_id, account_id, canonical_subject, message_date DESC);

-- Resolving waiting references (conversationPersistence.ts, the reference
-- resolution UPDATE):
--   UPDATE unresolved_message_references SET resolved_logical_message_id = ...
--    WHERE user_id = $2 AND account_id = $4 AND referenced_message_id = $3
--      AND resolved_at IS NULL
-- Only unresolved rows are ever matched, so the partial predicate keeps the
-- index proportional to the waiting set instead of every historical reference.
CREATE INDEX CONCURRENTLY IF NOT EXISTS unresolved_message_references_pending_idx
  ON unresolved_message_references (user_id, account_id, referenced_message_id)
  WHERE resolved_at IS NULL;

-- Reference bookkeeping by the logical message they point at
-- (conversationPersistence.ts: the merge remap `resolved_logical_message_id = ANY(...)`
-- and the force-exclude reset `resolved_logical_message_id = $1`). The same
-- composite is the referencing side of fk_unresolved_resolved_account
-- (ON DELETE SET NULL), so deleting a logical message no longer scans the table.
CREATE INDEX CONCURRENTLY IF NOT EXISTS unresolved_message_references_resolved_idx
  ON unresolved_message_references (user_id, account_id, resolved_logical_message_id);

-- Evidence deletes and remaps by logical message
-- (conversationPersistence.ts: `DELETE FROM conversation_evidence WHERE
-- user_id = $1 AND account_id = $3 AND logical_message_id = ANY($2::uuid[])`,
-- the force-exclude delete, and the merge INSERT ... SELECT that reads the same
-- predicate). uq_conversation_evidence_identity leads with conversation_id and
-- cannot serve a logical-message predicate, and this index also covers the
-- referencing side of fk_evidence_logical_account (ON DELETE CASCADE).
CREATE INDEX CONCURRENTLY IF NOT EXISTS conversation_evidence_logical_message_idx
  ON conversation_evidence (user_id, account_id, logical_message_id);
