-- Identity of one account-removal request.
--
-- `deletion_requested_at` says that a removal is pending; it is not a safe
-- identity for it. A replacement request can get a timestamp within the same
-- millisecond, and timestamps reaching JavaScript lose PostgreSQL's microsecond
-- precision, so an old cleanup could compare equal and continue under a newer
-- request. A random UUID per request is exact and survives restarts: the delete
-- route keeps the value while a removal is pending, and re-enabling the account
-- clears it together with the fence. Cleanup batches compare it under the
-- account row lock.
--
-- Nullable and additive: existing accounts have no pending removal.

ALTER TABLE email_accounts ADD COLUMN IF NOT EXISTS deletion_generation UUID;
