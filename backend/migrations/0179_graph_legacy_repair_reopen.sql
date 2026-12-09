-- CG11 follow-up: a completed legacy Graph binding repair must notice a legacy row
-- inserted after it finished. A buffered IMAP search can insert one post-cutover and its
-- writer does not check the transport generation. A plain EXISTS over NULL-provider rows
-- cannot be the completion test: an unmatched legacy row stays NULL forever, so it would
-- permanently re-open the pass and bring back the per-sync scan. Invalidating the state
-- at insert time is atomic and exact; the partial index keeps the repair's own lookup of
-- legacy rows bounded.
CREATE INDEX IF NOT EXISTS idx_messages_legacy_null_provider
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
