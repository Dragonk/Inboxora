// Fixed-window rate limiter backed by Redis, so counters are shared across
// backend replicas and survive within the window (they still reset on the window
// elapsing, which is the intended behaviour). Falls back to a per-process in-memory
// window if Redis is unavailable, so auth never hard-fails on a Redis hiccup.

import { redisClient } from './redis.js';

// One round trip per request: the counter, its TTL and the re-arm for a key
// without an expiry all happen inside Redis. The reply is {count, ttlMs}.
// Semantics match the previous INCR / PEXPIRE / PTTL sequence exactly: the first
// hit (or a key that lost its TTL) gets the full window, later hits keep the
// remaining TTL, and `count > max` is the limit.
const CONSUME_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {count, ttl}
`;

// Fallback store, pruned aggressively. Only used when Redis errors.
type MemoryBucket = { count: number; resetAt: number };
const memory = new Map<string, MemoryBucket>();
// A Redis outage with attacker-chosen keys must not grow this map without
// bound. Sweep expired windows every few writes and hard-cap the live entries;
// Map iteration is insertion order, so the oldest windows are evicted first.
// An evicted key simply restarts its window (fail-open for that key), which is
// the same trade-off the fallback already makes for an unavailable Redis.
const MEMORY_SWEEP_EVERY = 256;
const MEMORY_MAX_BUCKETS = 4096;
let memoryWrites = 0;

function pruneMemory(now: number, force = false): void {
  memoryWrites++;
  if (!force && memoryWrites % MEMORY_SWEEP_EVERY !== 0) return;
  for (const [key, bucket] of memory) if (now > bucket.resetAt) memory.delete(key);
}

/** Evict the oldest windows (Map preserves insertion order) down to the cap. */
function capMemory(): void {
  while (memory.size > MEMORY_MAX_BUCKETS) {
    const oldest = memory.keys().next();
    if (oldest.done) return;
    memory.delete(oldest.value);
  }
}

const pruneTimer = setInterval(() => pruneMemory(Date.now(), true), 60 * 1000);
pruneTimer.unref();

/** Number of in-memory fallback buckets (diagnostics and tests). */
export function _memoryBucketCount(): number {
  return memory.size;
}

// Count this hit against `key`. Returns { limited, resetMs }.
// `max` requests are allowed per `windowMs`; the (max+1)th is limited.
export async function consume(key: string, max: number, windowMs: number) {
  const rk = `rl:${key}`;
  try {
    const reply = await redisClient.eval(CONSUME_SCRIPT, { keys: [rk], arguments: [String(windowMs)] });
    if (!Array.isArray(reply) || reply.length < 2) throw new Error('Unexpected rate-limiter reply');
    const count = Number(reply[0]);
    const ttl = Number(reply[1]);
    if (!Number.isFinite(count) || !Number.isFinite(ttl)) throw new Error('Unexpected rate-limiter reply');
    return { limited: count > max, resetMs: ttl };
  } catch {
    const now = Date.now();
    pruneMemory(now);
    const b = memory.get(key);
    let outcome: { limited: boolean; resetMs: number };
    if (!b || now > b.resetAt) {
      memory.set(key, { count: 1, resetAt: now + windowMs });
      outcome = { limited: max < 1, resetMs: windowMs };
    } else {
      b.count++;
      outcome = { limited: b.count > max, resetMs: b.resetAt - now };
    }
    capMemory();
    return outcome;
  }
}

// Clear a key's counter (e.g. after a successful login).
export async function reset(key: string) {
  try { await redisClient.del(`rl:${key}`); } catch { /* best effort */ }
  memory.delete(key);
}
