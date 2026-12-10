-- no-transaction
--
-- Contacts-with-dates flag from the 2026-12 performance audit (G7).
--
-- GET /api/calendar/events reads every contact that has a birthday, an
-- anniversary or a labelled date. That predicate tested
-- jsonb_typeof(contact_dates) and jsonb_array_length(contact_dates), which the
-- 0074 GIN index cannot serve, so the default calendar view scanned and
-- detoasted every contact of the user. A stored generated column is the same
-- predicate as data PostgreSQL maintains itself (no trigger can drift from it),
-- and the partial index below turns the read into an index scan over exactly the
-- matching rows.
--
-- Additive only: no existing column, index or row is dropped or rewritten
-- semantically. Ordering: this migration must run after 0186 and before the
-- application build that reads `has_dates`. Adding the generated column
-- rewrites contacts once under an ACCESS EXCLUSIVE lock; the index is then built
-- CONCURRENTLY so the API keeps writing. An interrupted CONCURRENTLY build can
-- leave an INVALID index that IF NOT EXISTS keeps; repair it with a follow-up
-- migration that drops and rebuilds it (the 0175 precedent).

ALTER TABLE contacts
  ADD COLUMN IF NOT EXISTS has_dates BOOLEAN
  GENERATED ALWAYS AS (
    birthday IS NOT NULL
    OR anniversary IS NOT NULL
    OR (jsonb_typeof(contact_dates) = 'array' AND jsonb_array_length(contact_dates) > 0)
  ) STORED;

CREATE INDEX CONCURRENTLY IF NOT EXISTS contacts_user_has_dates_idx
  ON contacts (user_id)
  WHERE has_dates;
