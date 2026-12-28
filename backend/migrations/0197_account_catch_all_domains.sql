-- Opt-in catch-all sender domains per account.
--
-- An empty array keeps the previous behaviour: only the primary address and
-- configured aliases may be selected as sender. A non-empty list names bare
-- lowercase domains whose arbitrary local parts may be used as ad-hoc senders.
-- The application still validates every address against this list and the
-- account's transport send-as permissions. Additive: existing accounts keep
-- catch-all sending disabled.

ALTER TABLE email_accounts ADD COLUMN IF NOT EXISTS catch_all_domains TEXT[] NOT NULL DEFAULT '{}';
