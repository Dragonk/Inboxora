-- no-transaction
--
-- CG11: a completed legacy Graph binding repair must not rescan on every mail sync.
--
-- The generation is the account's transport generation at the last run: a later
-- transport cutover is what can introduce new legacy rows, so it re-opens the pass.
-- Existing rows default to 0 and therefore re-open once, which is safe.
ALTER TABLE graph_legacy_message_binding_repair_state
  ADD COLUMN IF NOT EXISTS generation BIGINT NOT NULL DEFAULT 0;

-- A buffered IMAP search can insert a legacy row after the repair completed, and its
-- writer does not check the transport generation. A plain EXISTS over NULL-provider rows
-- cannot be the completion test: an unmatched legacy row stays NULL forever, so it would
-- permanently re-open the pass and bring back the per-sync scan. Invalidating the state
-- at insert time is atomic and exact; this partial index keeps both the trigger's and the
-- repair's own legacy-row lookup bounded.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_messages_legacy_null_provider
  ON messages (account_id)
  WHERE provider_message_id IS NULL;

CREATE OR REPLACE FUNCTION reopen_graph_legacy_binding_repair()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.provider_message_id IS NULL OR BTRIM(NEW.provider_message_id) = '' THEN
    UPDATE graph_legacy_message_binding_repair_state
       SET status = 'pending',
           -- The row's UUID is random and may sort before the checkpoint, so restart the
           -- bounded pass; keeping the checkpoint would hide it.
           checkpoint = NULL,
           updated_at = NOW()
     WHERE account_id = NEW.account_id;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS messages_reopen_graph_legacy_binding_repair ON messages;
CREATE TRIGGER messages_reopen_graph_legacy_binding_repair
  AFTER INSERT ON messages
  FOR EACH ROW
  EXECUTE FUNCTION reopen_graph_legacy_binding_repair();
