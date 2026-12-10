-- Separate Gmail's label and message push hints.
--
-- A Gmail Pub/Sub notification only says that a mailbox changed. One `mail`
-- hint used to run the label snapshot, the history delta and both maintenance
-- passes; the label and message syncs have different sync-state rows and
-- leases, so they could overlap, and a message-only change still paid for a
-- full label apply. The two scopes are now queued as separate hint rows.
--
-- Additive and backwards compatible: only the allowed values widen. Existing
-- `mail` rows keep working and are dispatched as both scopes, and the unique
-- scope index already distinguishes the new values. This migration must run
-- before the backend that enqueues `mail_labels`/`mail_messages`; it has no
-- ordering dependency on 0183 beyond being next in sequence.

ALTER TABLE provider_sync_hints DROP CONSTRAINT IF EXISTS provider_sync_hints_resource_type_check;
ALTER TABLE provider_sync_hints ADD CONSTRAINT provider_sync_hints_resource_type_check
  CHECK (resource_type IN ('mail', 'calendar', 'contacts', 'mail_labels', 'mail_messages'));
