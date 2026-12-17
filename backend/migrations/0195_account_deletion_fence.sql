-- Durable state for an account removal that has already started.
--
-- Removing a mailbox deletes its message rows in bounded batches before the
-- account row can go (the single cascade used to exceed the statement timeout
-- and deadlock with live sync). If the final delete then fails - a calendar
-- invitation can acquire the account reference after the pre-check - the
-- deletion has committed irreversible cleanup but the account row survives.
-- Recording when removal was requested makes that partial state explicit and
-- retryable instead of an unexplained empty account, and it lets the connect,
-- sync and backfill paths stay fenced while the removal is pending. Re-enabling
-- the account in the interface clears the marker (the user cancels removal; the
-- mailbox re-syncs from the server).
--
-- Nullable and additive: every existing account has no pending removal.

ALTER TABLE email_accounts ADD COLUMN IF NOT EXISTS deletion_requested_at TIMESTAMPTZ;
