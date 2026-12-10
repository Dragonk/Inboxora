/**
 * Short-lived cache for the expensive mailbox-wide count queries behind
 * `GET /api/mail/unread-counts` and `GET /api/mail/category-counts`.
 *
 * Design choice: an in-process, generation-guarded cache instead of exact
 * counters. `messages` stays the single source of truth: a miss always runs the
 * full query, and a missed invalidation can only serve a value for the TTL
 * (bounded staleness), never drift a counter permanently. Exact counters would
 * have to be maintained for every folder of every copy under a lock, with
 * clamp/reconciliation of their own; the audit itself asks to unify the two
 * folder semantics before any counter is treated as authoritative.
 *
 * Identity: an entry is keyed by `(userId, generation, scope)`. The user id is
 * the authenticated principal and the only authorization boundary, so one
 * user's cached counts can never be read for another. The generation advances
 * on every invalidation (mail mutation broadcast, category override, auth
 * revocation), so a load that started before a change can never populate the
 * key of the generation after it. There is no separate backend auth generation
 * today; bumping on credential/session revocation gives the same guarantee: a
 * value computed under an older authenticated state is never reused.
 *
 * A promise is cached, not just a value, so a burst of refreshes (WS event,
 * focus, the 50 s loop) collapses into one database query. Failed loads are
 * evicted immediately and never cached.
 */

const DEFAULT_TTL_MS = 10_000;
const MAX_ENTRIES = 1_000;

interface CacheEntry {
  value: Promise<unknown>;
  expiresAt: number;
}

const entries = new Map<string, CacheEntry>();
const generations = new Map<string, number>();

function keyPrefix(userId: string): string {
  return `${userId}\u0000`;
}

/** The current invalidation generation for one authenticated user. */
export function mailCountGeneration(userId: string): number {
  return generations.get(userId) ?? 0;
}

/**
 * Discard every cached count for one user by advancing their generation.
 * Old-generation entries are removed eagerly; a load still in flight settles
 * under the old key and is never read again.
 */
export function invalidateMailCounts(userId: string | null | undefined): void {
  if (!userId) return;
  generations.set(userId, mailCountGeneration(userId) + 1);
  const prefix = keyPrefix(userId);
  for (const key of entries.keys()) {
    if (key.startsWith(prefix)) entries.delete(key);
  }
}

/** Test helper: forget all values and generations. */
export function resetMailCountCache(): void {
  entries.clear();
  generations.clear();
}

function prune(): void {
  const now = Date.now();
  for (const [key, entry] of entries) {
    if (entry.expiresAt <= now) entries.delete(key);
  }
  // Map iteration is insertion order, so this drops the oldest entries first.
  while (entries.size > MAX_ENTRIES) {
    const oldest = entries.keys().next();
    if (oldest.done) break;
    entries.delete(oldest.value);
  }
}

/**
 * Read one count under the user's current generation, or run `load` and cache
 * its promise for `ttlMs`. `scope` must describe every input of `load` that can
 * change its result (account scope, folder view, ...), or two different views
 * would share one entry.
 */
export function cachedMailCount<T>(
  userId: string,
  scope: string,
  load: () => Promise<T>,
  ttlMs: number = DEFAULT_TTL_MS,
): Promise<T> {
  const generation = mailCountGeneration(userId);
  const key = `${keyPrefix(userId)}${generation}\u0000${scope}`;
  const now = Date.now();
  const hit = entries.get(key);
  if (hit && hit.expiresAt > now) return hit.value as Promise<T>;
  if (hit) entries.delete(key);

  const value = load();
  const entry: CacheEntry = { value, expiresAt: now + ttlMs };
  entries.set(key, entry);
  // A failed load is not evidence of anything; evict it so the next refresh retries.
  value.catch(() => {
    if (entries.get(key) === entry) entries.delete(key);
  });
  // Never keep a value that was computed before an invalidation.
  void value.finally(() => {
    if (mailCountGeneration(userId) !== generation && entries.get(key) === entry) entries.delete(key);
  }).catch(() => {});
  if (entries.size > MAX_ENTRIES) prune();
  return value;
}
