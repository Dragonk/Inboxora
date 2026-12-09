-- no-transaction
--
-- Hot-path supporting indexes from the 2026-12 performance audit.
--
-- Additive only: no row is rewritten and no existing index is dropped. Every
-- index is built CONCURRENTLY so live mail traffic keeps flowing. An interrupted
-- CONCURRENTLY build can leave an INVALID index behind; IF NOT EXISTS keeps it,
-- so a follow-up repair migration (the 0175 precedent) must rebuild it.

-- provider_operations is an append-only journal probed by visibility
-- reconciliation and body-cache retention through resource_id and the provider
-- message id stored in the payload. Neither column had an index, so each probe
-- scanned a table that only grows. resource_id leads because retention
-- constrains only that column; the visibility probes constrain all three keys.
CREATE INDEX CONCURRENTLY IF NOT EXISTS provider_operations_resource_idx
  ON provider_operations (resource_id, user_id, account_id)
  WHERE resource_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS provider_operations_provider_message_idx
  ON provider_operations (user_id, account_id, (payload->>'providerMessageId'))
  WHERE (payload->>'providerMessageId') IS NOT NULL;

-- The composite tenant foreign keys on messages are enforced by RI triggers on
-- every parent delete (conversation merge, logical-message cleanup, account
-- deletion). The existing supporting indexes are partial (is_deleted = false),
-- which RI cannot use, so each parent delete sequentially scanned messages.
CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_fk_conversation_owner_idx
  ON messages (conversation_id, conversation_user_id, account_id);

CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_fk_logical_owner_idx
  ON messages (logical_message_id, conversation_user_id, account_id);
