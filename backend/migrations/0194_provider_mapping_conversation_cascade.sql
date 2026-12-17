-- Make a provider thread mapping follow the lifetime of its conversation.
--
-- 0062 re-created `fk_provider_mapping_conversation_account` without an
-- ON DELETE action. A mapping is derived state: it records which conversation
-- currently owns a provider thread. Every path that removes a conversation had
-- to move the mapping first, and the automatic merge/duplicate-consolidation
-- paths in the conversation projection did not, so the whole ingest transaction
-- failed with 23503 ("update or delete on table conversations violates foreign
-- key constraint ... on table provider_thread_mappings"). The application now
-- re-points the mapping to the surviving conversation before a merge; this
-- constraint is the database-level guarantee for every other path (account
-- removal included): deleting the conversation deletes the stale mapping.
--
-- provider_thread_mappings is small, so re-validating the constraint is cheap.
-- No row is changed and no column is added or dropped. Apply in order, after
-- 0193, before rolling out the application.

ALTER TABLE provider_thread_mappings
  DROP CONSTRAINT IF EXISTS fk_provider_mapping_conversation_account;

ALTER TABLE provider_thread_mappings
  ADD CONSTRAINT fk_provider_mapping_conversation_account
  FOREIGN KEY (conversation_id, user_id, account_id)
  REFERENCES conversations(id, user_id, account_id)
  ON DELETE CASCADE;
