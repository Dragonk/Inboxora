import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { redisClient } from './redis.js';

type RedisKey = Parameters<typeof redisClient.incr>[0];
type RedisEntry = { v: number; exp: number };

// Shared mock Redis state (hoisted so the vi.mock factory can reference it).
// `eval` is the only command the limiter is allowed to use: one script does the
// increment, the TTL read and the re-arm. The mock applies the script's
// documented semantics so the limit behaviour is still asserted for real.
const { rs } = vi.hoisted(() => ({
  rs: { fail: false, evalCalls: 0, store: new Map<RedisKey, RedisEntry>() },
}));
vi.mock('./redis.js', () => ({
  redisClient: {
    async eval(_script: string, options: { keys: RedisKey[]; arguments: string[] }) {
      if (rs.fail) throw new Error('down');
      rs.evalCalls++;
      const key = options.keys[0];
      if (key === undefined) throw new Error('missing key');
      const entry = rs.store.get(key) ?? { v: 0, exp: 0 };
      entry.v++;
      let ttl = entry.exp - Date.now();
      if (ttl < 0) {
        entry.exp = Date.now() + Number(options.arguments[0]);
        ttl = Number(options.arguments[0]);
      }
      rs.store.set(key, entry);
      return [entry.v, ttl];
    },
    async del(k: RedisKey) { if (rs.fail) throw new Error('down'); rs.store.delete(k); return 1; },
  },
}));

const { consume, reset, _memoryBucketCount } = vi.mocked(await import('./rateLimiter.js'));

describe('rateLimiter — Redis path', () => {
  beforeEach(() => { rs.fail = false; rs.evalCalls = 0; rs.store.clear(); });

  it('allows up to max requests then limits', async () => {
    const out = [];
    for (let i = 0; i < 4; i++) out.push((await consume('k1', 3, 60000)).limited);
    expect(out).toEqual([false, false, false, true]);
  });

  it('makes one Redis round trip per request', async () => {
    await consume('one-trip', 3, 60000);
    expect(rs.evalCalls).toBe(1);
    await consume('one-trip', 3, 60000);
    expect(rs.evalCalls).toBe(2);
  });

  it('reports a positive resetMs while limited', async () => {
    await consume('k2', 1, 60000);
    const r = await consume('k2', 1, 60000);
    expect(r.limited).toBe(true);
    expect(r.resetMs).toBeGreaterThan(0);
  });

  it('reset() clears the counter', async () => {
    await consume('k3', 1, 60000);
    expect((await consume('k3', 1, 60000)).limited).toBe(true);
    await reset('k3');
    expect((await consume('k3', 1, 60000)).limited).toBe(false);
  });
});

describe('rateLimiter — in-memory fallback when Redis is down', () => {
  beforeEach(() => { rs.fail = true; });

  it('still enforces the limit', async () => {
    const key = 'mem-' + Math.random();
    const out = [];
    for (let i = 0; i < 4; i++) out.push((await consume(key, 3, 60000)).limited);
    expect(out).toEqual([false, false, false, true]);
  });

  it('reset() clears the in-memory counter', async () => {
    const key = 'mem-' + Math.random();
    await consume(key, 1, 60000);
    expect((await consume(key, 1, 60000)).limited).toBe(true);
    await reset(key);
    expect((await consume(key, 1, 60000)).limited).toBe(false);
  });

  it('caps the fallback map during a long outage instead of growing with the key space', async () => {
    for (let i = 0; i < 5000; i++) await consume(`flood-${i}`, 3, 60000);
    expect(_memoryBucketCount()).toBeLessThanOrEqual(4096);
  });
});
