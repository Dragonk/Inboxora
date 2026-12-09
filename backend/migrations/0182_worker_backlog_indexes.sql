-- no-transaction
--
-- Worker backlog and retention indexes from the 2026-12 performance audit
-- (I8, I9, I10, I16, I17).
--
-- Additive only: no row is rewritten and no existing index is dropped. Every
-- index is built CONCURRENTLY so live mail and worker traffic keeps flowing.
-- An interrupted CONCURRENTLY build can leave an INVALID index behind;
-- IF NOT EXISTS keeps it, so a follow-up repair migration (the 0175
-- precedent: DROP INDEX then rebuild) must handle that case.

-- I8: the deferred-rule claim filters rows that are still pending or
-- dispatching and have not crossed the action boundary, ordered by
-- available_at, created_at. provider_rule_deferred_ready_idx leads with
-- available_at but has no dispatch_state/action_started_at predicate, so every
-- tick also walked terminal rows.
CREATE INDEX CONCURRENTLY IF NOT EXISTS provider_rule_deferred_claim_idx
  ON provider_rule_deferred_messages (available_at, created_at)
  WHERE dispatch_state IN ('pending', 'dispatching') AND action_started_at IS NULL;

-- I9: the global retry claim orders every unresolved ingest failure by
-- next_attempt_at; the existing unique lookup index leads with user_id.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_conversation_ingest_failures_next_attempt
  ON conversation_ingest_failures (next_attempt_at)
  WHERE resolved_at IS NULL;

-- I10: the snippet scheduler probes the backlog per account and the indexer
-- draws it per folder ordered by date DESC. Without a matching partial index
-- every 10-minute tick scanned the whole account.
CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_snippet_backlog_idx
  ON messages (account_id, folder, date DESC)
  WHERE snippet_attempted_at IS NULL AND (snippet IS NULL OR snippet = '');

-- I17: scheduled-mail receipt recovery probes uncertain rows ordered by
-- updated_at, id.
CREATE INDEX CONCURRENTLY IF NOT EXISTS scheduled_mail_uncertain_idx
  ON scheduled_mail (updated_at, id)
  WHERE state = 'uncertain';

-- I16: the DAV journal prune selects one collection by age, while the compact
-- primary keys lead with collection + filename/uid.
CREATE INDEX CONCURRENTLY IF NOT EXISTS calendar_sync_changes_created_idx
  ON calendar_sync_changes (calendar_id, created_at);

CREATE INDEX CONCURRENTLY IF NOT EXISTS contact_sync_changes_created_idx
  ON contact_sync_changes (address_book_id, created_at);
