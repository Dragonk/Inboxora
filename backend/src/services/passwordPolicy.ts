/**
 * The one password policy for every place a password is set.
 *
 * Registration and reset used different rules - registration accepted a
 * one-character password while reset required eight - so the weakest entry
 * point decided the strength of every account.
 */
export const MIN_PASSWORD_LENGTH = 8;

/** Why a password is unacceptable, or null when it is fine. */
export function passwordPolicyError(password: unknown): string | null {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    return `Password must be at least ${MIN_PASSWORD_LENGTH} characters`;
  }
  return null;
}
