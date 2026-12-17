-- Re-normalise the provider identity of IMAP copies after the application
-- stopped writing it there.
--
-- `messages_provider_identity_key` is UNIQUE (account_id, provider_message_id).
-- That is a per-mailbox identity, which only the native transports have:
-- Microsoft Graph's immutable message id and Gmail API's message id (labels are
-- membership, not extra rows). On IMAP a message legitimately exists once per
-- folder/label copy, and Gmail's X-GM-MSGID (returned by ImapFlow as `emailId`
-- on every FETCH) is identical for all of them. 0108 and 0114 already cleared
-- those values, but the conversation projection wrote X-GM-MSGID back into the
-- column on each ingest, so the second copy of a self-sent or labelled message
-- failed with 23505 and stayed unprojected.
--
-- The projection now writes `provider_message_id` only for
-- `gmail_api`/`microsoft_graph` accounts, so this migration clears what the old
-- code left behind on every IMAP account. It is the same rule as 0114:
--
--   * `mail_transport` NULL or `imap_smtp` (every IMAP account, including the
--     ones upgraded from 4.0.4) — cleared. IMAP identity is the physical
--     (account_id, uid, folder) triple, and X-GM-THRID stays in
--     `provider_thread_id` for threading.
--   * a native transport (`microsoft_graph`, `gmail_api`) — untouched: its
--     adapter reconciles on this column.
--
-- `UPDATE … SET NULL` cannot violate the unique index, no row is deleted, and
-- no other column (message_id, thread_id, provider_thread_id, uid, folder,
-- logical/conversation identity) changes. Idempotent and safe to run on any
-- state. Apply in order, after 0192, before rolling out the application.

UPDATE messages m
   SET provider_message_id = NULL
  FROM email_accounts a
 WHERE m.account_id = a.id
   AND m.provider_message_id IS NOT NULL
   AND COALESCE(a.mail_transport, 'imap_smtp') = 'imap_smtp';
