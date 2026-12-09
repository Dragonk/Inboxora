-- no-transaction
--
-- Ordered mail-list scans from the 2026-12 performance audit (A2/A3).
--
-- The flat list filters one account (or a resolved account set), excludes
-- deleted and archived rows, and orders by date DESC NULLS LAST, id DESC.
-- Without an index in that order PostgreSQL materializes the whole folder
-- membership and sorts every message of the account before LIMIT can return a
-- page. Both indexes are additive and built CONCURRENTLY so live mail traffic
-- keeps flowing; IF NOT EXISTS keeps a rerun harmless. An interrupted
-- CONCURRENTLY build can leave an INVALID index behind, which IF NOT EXISTS
-- keeps, so a follow-up repair migration (the 0175 precedent) must rebuild it.
CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_account_list_order_idx
  ON messages (account_id, date DESC NULLS LAST, id DESC)
  WHERE is_deleted = false AND is_archived = false;

-- The Archive view is (folder = 'Archive' OR is_archived = true), so it does
-- not imply the partial predicate above. A second is_archived = true partial
-- index could not serve that OR as one ordered scan, because non-archived
-- physical Archive rows live outside it; the is_deleted-only index lets one
-- index scan produce the page in order and is only chosen when the partial
-- predicate is not implied. It is the superset of the index above.
CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_account_archive_order_idx
  ON messages (account_id, date DESC NULLS LAST, id DESC)
  WHERE is_deleted = false;
