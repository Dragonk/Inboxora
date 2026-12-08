-- Recovery email ownership verification and deterministic reset lookup.
-- Apply before rolling out the backend that requires a confirmation link: the
-- unique index is what makes "SELECT ... WHERE recovery_email = $1" return at
-- most one account.
--
-- Existing duplicates cannot be resolved automatically without a decision, so
-- they are preserved in recovery_email_conflicts (operator-visible) and only the
-- oldest account keeps the active value. No address is silently discarded.

CREATE TABLE IF NOT EXISTS recovery_email_conflicts (
  user_id        UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  recovery_email VARCHAR(255) NOT NULL,
  detected_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Normalize legacy values exactly like the application lookup (trim + lowercase),
-- so a case variant cannot bypass the unique constraint added below.
UPDATE users
   SET recovery_email = lower(regexp_replace(recovery_email, '^\s+|\s+$', '', 'g'))
 WHERE recovery_email IS NOT NULL
   AND recovery_email IS DISTINCT FROM lower(regexp_replace(recovery_email, '^\s+|\s+$', '', 'g'));

-- Keep one owner per address (oldest account wins) and archive the rest before
-- clearing their active value. The archive row is the record needed to resolve a
-- dispute; the active column must stay unique for password-reset lookups.
WITH ranked AS (
  SELECT id, recovery_email,
         ROW_NUMBER() OVER (PARTITION BY recovery_email ORDER BY created_at, id) AS rank
    FROM users
   WHERE recovery_email IS NOT NULL
), archived AS (
  INSERT INTO recovery_email_conflicts (user_id, recovery_email)
  SELECT id, recovery_email FROM ranked WHERE rank > 1
  ON CONFLICT (user_id) DO UPDATE
    SET recovery_email = EXCLUDED.recovery_email, detected_at = NOW()
  RETURNING user_id
)
UPDATE users u
   SET recovery_email = NULL
  FROM archived a
 WHERE u.id = a.user_id;

CREATE UNIQUE INDEX IF NOT EXISTS users_recovery_email_unique_idx
  ON users (recovery_email)
  WHERE recovery_email IS NOT NULL;

-- Pending recovery-address changes. Only the hash of the mailed token is stored,
-- one pending change per user, and the address becomes active only after the
-- link sent to that address is opened.
CREATE TABLE IF NOT EXISTS recovery_email_change_tokens (
  user_id    UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  new_email  VARCHAR(255) NOT NULL,
  token_hash VARCHAR(64) NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
