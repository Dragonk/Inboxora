-- no-transaction
--
-- Provider-operation journal retention (performance audit I2).
--
-- The journal is append-only and only terminal rows are ever pruned, but the
-- prune must find them without walking every historical operation. Both
-- indexes are partial so they cover only the rows the retention statement can
-- consider: the terminal-status age branch and the (rare) explicit expiry.
--
-- Additive only: no row is rewritten and no existing index is dropped. Built
-- CONCURRENTLY so live mail traffic keeps flowing. Ordering: after 0190, before
-- the application build that prunes. PostgreSQL answers the prune without them,
-- just slower. An interrupted CONCURRENTLY build can leave an INVALID index
-- that IF NOT EXISTS keeps; repair it with a forward migration that drops and
-- rebuilds it (the 0175 precedent).

CREATE INDEX CONCURRENTLY IF NOT EXISTS provider_operations_terminal_retention_idx
  ON provider_operations (updated_at)
  WHERE status IN ('committed', 'accepted_pending', 'failed', 'cancelled');

CREATE INDEX CONCURRENTLY IF NOT EXISTS provider_operations_expiry_idx
  ON provider_operations (expires_at)
  WHERE expires_at IS NOT NULL;
