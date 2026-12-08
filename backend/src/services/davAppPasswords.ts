import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { query } from './db.js';

const PREFIX_RE = /^(mf_dav_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9_-]{16,})$/;
const BCRYPT_ROUNDS = 12;

/**
 * The most a device password may do, regardless of what the collections allow.
 * It is a ceiling, never a grant: a `read_only` credential cannot write even to a
 * read-write calendar, and no credential can widen a collection's own mode.
 */
export type DavMaxMode = 'read_only' | 'read_write';

/** An unknown/absent value keeps the pre-0106 behaviour (fully capable). */
export function davMaxModeOf(value: unknown): DavMaxMode {
  return value === 'read_only' ? 'read_only' : 'read_write';
}

export function isDavMaxMode(value: unknown): value is DavMaxMode {
  return value === 'read_only' || value === 'read_write';
}

export function parseDavAppPassword(value: unknown) {
  if (typeof value !== 'string') return null;
  const match = value.match(PREFIX_RE);
  return match ? { prefix: match[1], secret: match[2] } : null;
}

function normalizedLabel(label: string) {
  const value = typeof label === 'string' ? label.trim() : '';
  if (!value || value.length > 120) throw new Error('A device label between 1 and 120 characters is required');
  return value;
}

export async function createDavAppPassword(userId: string, label: string, maxDavMode: unknown = 'read_write') {
  if (!userId) throw new Error('User id is required');
  if (!isDavMaxMode(maxDavMode)) throw new Error('DAV access mode must be read_only or read_write');
  const prefix = `mf_dav_${crypto.randomUUID()}`;
  const secretPart = crypto.randomBytes(32).toString('base64url');
  const secret = `${prefix}.${secretPart}`;
  const secretHash = await bcrypt.hash(secretPart, BCRYPT_ROUNDS);
  const result = await query(
    `INSERT INTO dav_app_passwords (user_id, label, token_prefix, secret_hash, max_dav_mode)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, label, created_at, max_dav_mode`,
    [userId, normalizedLabel(label), prefix, secretHash, maxDavMode],
  );
  return { ...result.rows[0], secret };
}

export async function listDavAppPasswords(userId: string) {
  if (!userId) throw new Error('User id is required');
  const result = await query(
    `SELECT id, label, created_at, last_used_at, max_dav_mode
     FROM dav_app_passwords
     WHERE user_id = $1 AND revoked_at IS NULL
     ORDER BY created_at DESC`,
    [userId],
  );
  return result.rows;
}

export async function revokeDavAppPassword(userId: string, passwordId: unknown) {
  if (!userId || !passwordId) return null;
  const result = await query(
    `UPDATE dav_app_passwords
     SET revoked_at = NOW()
     WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
     RETURNING id, revoked_at`,
    [passwordId, userId],
  );
  return result.rows[0] || null;
}

// One hash for every rejected credential, so a miss costs the same bcrypt work
// as a hit. Shared with the unknown-user path in davCredentials.
export const DUMMY_DAV_SECRET_HASH = bcrypt.hashSync('inboxora-dav-timing-equalizer', 12);

export async function findActiveDavAppPassword(userId: string, value: unknown) {
  const parsed = parseDavAppPassword(value);
  if (!userId || !parsed) {
    // Equalise the cost: an unparsable value must not be distinguishable from a
    // wrong secret by how quickly it is rejected.
    await bcrypt.compare(typeof value === 'string' ? value : '', DUMMY_DAV_SECRET_HASH);
    return null;
  }
  const result = await query<{ id: string; secret_hash: string; max_dav_mode?: string | null }>(
    `SELECT id, secret_hash, max_dav_mode FROM dav_app_passwords
     WHERE user_id = $1 AND token_prefix = $2 AND revoked_at IS NULL`,
    [userId, parsed.prefix],
  );
  const password = result.rows[0];
  // An unknown prefix runs the same comparison against the dummy hash.
  if (!password) {
    await bcrypt.compare(parsed.secret, DUMMY_DAV_SECRET_HASH);
    return null;
  }
  if (!(await bcrypt.compare(parsed.secret, password.secret_hash))) return null;
  await query('UPDATE dav_app_passwords SET last_used_at = NOW() WHERE id = $1', [password.id]);
  return { id: password.id, maxDavMode: davMaxModeOf(password.max_dav_mode) };
}

export async function verifyDavAppPassword(userId: string, value: unknown) {
  return Boolean(await findActiveDavAppPassword(userId, value));
}
