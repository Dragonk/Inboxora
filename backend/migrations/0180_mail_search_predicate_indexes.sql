-- no-transaction
--
-- Performance audit E1 (critical): make every arm of the per-term mail-search
-- OR index-supported so PostgreSQL can use a BitmapOr instead of sequentially
-- scanning every message of the account and evaluating the html-stripping
-- regexp and to_tsvector() on each row.
--
-- mailSearch.ts is intentionally unchanged: the indexes below mirror its
-- expressions exactly, so match semantics stay byte-identical (substring
-- ILIKE, not FTS-only). Existing indexes already cover from_name, from_email,
-- subject (trigram) and the stored search_vector (GIN).
--
-- Additive only: no row is rewritten and no existing index is dropped. Every
-- index is built CONCURRENTLY so live mail traffic keeps flowing. An
-- interrupted CONCURRENTLY build can leave an INVALID index behind;
-- IF NOT EXISTS keeps it, so a follow-up repair migration (the 0175
-- precedent: DROP INDEX then rebuild) must handle that case.

CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_to_addresses_trgm_idx
  ON messages USING GIN ((to_addresses::text) gin_trgm_ops);

CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_cc_addresses_trgm_idx
  ON messages USING GIN ((cc_addresses::text) gin_trgm_ops);

CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_snippet_trgm_idx
  ON messages USING GIN (snippet gin_trgm_ops);

-- The ILIKE arm searches the whole stored body, so this index is on the plain
-- column; the tsvector arm below is the one that applies the 600k cap.
CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_body_text_trgm_idx
  ON messages USING GIN (body_text gin_trgm_ops);

-- Must match to_tsvector('english', LEFT(coalesce(body_text,''), 600000)) in
-- mailSearch.ts byte for byte (FTS_BODY_CHAR_CAP), otherwise the planner cannot
-- use it for the body FTS arm.
CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_body_fts_capped_idx
  ON messages USING GIN (to_tsvector('english', LEFT(coalesce(body_text,''), 600000)));

-- Must match the regexp_replace(LEFT(coalesce(body_html,''), 600000), ...)
-- expression in mailSearch.ts byte for byte.
CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_body_html_stripped_trgm_idx
  ON messages USING GIN (regexp_replace(LEFT(coalesce(body_html,''), 600000), '<[^>]*>', ' ', 'g') gin_trgm_ops);
