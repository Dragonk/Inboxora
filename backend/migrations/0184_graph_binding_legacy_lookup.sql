-- no-transaction
--
-- Mail-list and conversation read paths anti-join graph_legacy_message_bindings
-- on (legacy_message_id, account_id) with status = 'bound'
-- (visiblePhysicalMessageSql). 0126 indexed canonical_message_id and
-- (account_id, connection_id), so the anti-join could only use the primary key
-- on legacy_message_id and had to check the account and status in the heap for
-- every candidate row.
--
-- Partial on status = 'bound' for the same reason as the 0126 indexes: every
-- visibility anti-join requires a bound binding, and a needs_review row is not
-- a visibility decision. Additive only; CONCURRENTLY keeps mail writes flowing.
-- If this build is interrupted, IF NOT EXISTS keeps an INVALID index: repair it
-- with a follow-up migration that drops and rebuilds it (the 0175 precedent).
CREATE INDEX CONCURRENTLY IF NOT EXISTS graph_legacy_message_bindings_legacy_lookup_idx
  ON graph_legacy_message_bindings (legacy_message_id, account_id)
  WHERE status = 'bound';
