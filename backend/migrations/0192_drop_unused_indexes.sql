-- no-transaction
--
-- Index review from production pg_stat_user_indexes (audit I15/G20).
--
-- The statistics window is cumulative since the cluster started (stats_reset is
-- empty and messages_pkey alone reports 80M scans). Every index below had
-- idx_scan = 0 in that window, and each one is either not referenced by any
-- runtime query or is fully covered by a longer index on the same table, so
-- dropping it cannot remove a lookup capability. Keeping them only pays their
-- write amplification and disk on every message write.
--
-- None of them backs a constraint (all are plain indexes), so DROP is legal.
-- Recreating one later is a CONCURRENTLY build.

-- Old threaded-list de-duplication shape; threaded reads now page by thread_key.
DROP INDEX CONCURRENTLY IF EXISTS idx_messages_threaded_dedup;

-- Old per-thread count; the thread total now rides the page CTE.
DROP INDEX CONCURRENTLY IF EXISTS idx_messages_thread_count;

-- The list uses the ordered (account_id, date, id) index and category counts
-- aggregate the account without a folder predicate.
DROP INDEX CONCURRENTLY IF EXISTS idx_messages_category;

-- Thread grouping and joins use thread_key; thread_id is kept as data only.
DROP INDEX CONCURRENTLY IF EXISTS idx_messages_thread_id;

-- No runtime query filters on provider_thread_id.
DROP INDEX CONCURRENTLY IF EXISTS idx_messages_provider_thread;

-- The search rewrite (0180) added indexes matching the actual query
-- expressions; this GIN on to_tsvector(body_text) matches none of them.
DROP INDEX CONCURRENTLY IF EXISTS idx_messages_body;

-- normalized_subject is not referenced by runtime SQL (only legacy relocate).
DROP INDEX CONCURRENTLY IF EXISTS idx_messages_norm_subject;

-- Covered by messages_header_repair_account_id_idx (account_id, id).
DROP INDEX CONCURRENTLY IF EXISTS idx_messages_graph_attachment_metadata_incomplete;

-- Prefix of uq_logical_messages_account_canonical_collision
-- (user_id, account_id, canonical_message_id, message_id_collision_key).
DROP INDEX CONCURRENTLY IF EXISTS idx_logical_messages_user_account_message;
