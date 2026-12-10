-- no-transaction
--
-- Contacts indexes from the 2026-12 performance audit (H1, H2, H6).
--
-- The audit named 0182 for the list-order index, but 0182_worker_backlog_indexes.sql
-- already occupies that number on main, so this migration is 0183 and must run
-- after it.
--
-- Additive only: every index is built CONCURRENTLY so contact sync, imports and
-- the API keep writing while the table is scanned. No row is rewritten and no
-- existing index is dropped. An interrupted CONCURRENTLY build can leave an
-- INVALID index that IF NOT EXISTS keeps; repair it with a follow-up migration
-- that drops and rebuilds the index (the 0175 precedent).

-- H1: GET /api/contacts orders one user's contacts by is_auto, send_count,
-- normalized name and id with LIMIT/OFFSET. No index matched that order, so
-- every page sorted the whole filtered set. The trailing id makes the order
-- total, so the same index also serves a keyset cursor if one is added later.
CREATE INDEX CONCURRENTLY IF NOT EXISTS contacts_user_list_order_idx
  ON contacts (
    user_id,
    is_auto,
    send_count DESC,
    lower(COALESCE(display_name, primary_email, '')),
    id
  );

-- H2: the address-book list counts each book's contacts. This covering index
-- lets that count run as an index-only scan per book instead of aggregating
-- the whole contacts heap through a LEFT JOIN.
CREATE INDEX CONCURRENTLY IF NOT EXISTS contacts_book_user_count_idx
  ON contacts (address_book_id, user_id);

-- H6: the provider-write duplicate check compares lower(primary_email) inside
-- one address book, which the plain (address_book_id, primary_email) index
-- cannot serve. The expression index matches that predicate exactly.
CREATE INDEX CONCURRENTLY IF NOT EXISTS contacts_book_lower_primary_email_idx
  ON contacts (address_book_id, lower(primary_email))
  WHERE primary_email IS NOT NULL;
