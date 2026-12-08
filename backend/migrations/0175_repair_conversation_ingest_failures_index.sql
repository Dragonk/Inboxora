-- Repair the partial unique index added concurrently in 0169.
--
-- An interrupted CREATE INDEX CONCURRENTLY leaves an INVALID index behind, and
-- neither IF NOT EXISTS nor a rerun of 0169 replaces it: the ON CONFLICT lookup
-- in conversationIngestFailures then fails with 42P10. The table is small
-- operational bookkeeping, so the rebuild is transactional and atomic.

-- Deduplicate again: while the index was invalid, its uniqueness was not enforced.
WITH ranked AS (
  SELECT id,
         ROW_NUMBER() OVER (
           PARTITION BY user_id, account_id, message_row_id, operation
           ORDER BY created_at DESC, id DESC
         ) AS rank
    FROM conversation_ingest_failures
   WHERE resolved_at IS NULL
     AND message_row_id IS NOT NULL
)
UPDATE conversation_ingest_failures f
   SET resolved_at = NOW(), updated_at = NOW()
  FROM ranked
 WHERE f.id = ranked.id
   AND ranked.rank > 1;

DROP INDEX IF EXISTS idx_conversation_ingest_failures_unresolved_lookup;

CREATE UNIQUE INDEX idx_conversation_ingest_failures_unresolved_lookup
  ON conversation_ingest_failures(user_id, account_id, message_row_id, operation)
  WHERE resolved_at IS NULL AND message_row_id IS NOT NULL;
