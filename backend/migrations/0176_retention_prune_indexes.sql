-- no-transaction
-- Indexes for the retention prune (storageMaintenance.pruneOperationalHistory).
--
-- The existing indexes on these histories lead with user_id, status or
-- next_attempt_at, so each prune pass had to scan and sort the whole table by age.
-- Each index matches one predicate and the ORDER BY of the delete it serves.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_conversation_rebuild_audit_created
  ON conversation_rebuild_audit (created_at);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_conversation_ingest_failures_resolved_created
  ON conversation_ingest_failures (created_at) WHERE resolved_at IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_conversation_ingest_failures_abandoned_created
  ON conversation_ingest_failures (created_at) WHERE resolved_at IS NULL AND attempts >= 50;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_domain_outbox_done_updated
  ON domain_outbox (updated_at) WHERE status = 'done';
