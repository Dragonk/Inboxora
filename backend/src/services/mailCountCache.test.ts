import { afterEach, describe, expect, it, vi } from 'vitest';
import { cachedMailCount, invalidateMailCounts, mailCountGeneration, resetMailCountCache } from './mailCountCache.js';

afterEach(() => {
  resetMailCountCache();
  vi.useRealTimers();
});

describe('mail count cache', () => {
  it('reuses one load per user and scope, and never shares across users', async () => {
    const load = vi.fn(async (value: number) => value);
    expect(await cachedMailCount('user-1', 'inbox', () => load(1))).toBe(1);
    expect(await cachedMailCount('user-1', 'inbox', () => load(2))).toBe(1);
    expect(await cachedMailCount('user-1', 'archive', () => load(3))).toBe(3);
    expect(await cachedMailCount('user-2', 'inbox', () => load(4))).toBe(4);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('advances the generation and reloads after invalidation', async () => {
    const load = vi.fn(async () => load.mock.calls.length);
    expect(await cachedMailCount('user-1', 'inbox', load)).toBe(1);
    const generation = mailCountGeneration('user-1');
    invalidateMailCounts('user-1');
    expect(mailCountGeneration('user-1')).toBe(generation + 1);
    expect(await cachedMailCount('user-1', 'inbox', load)).toBe(2);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('never lets a load started before an invalidation populate the next generation', async () => {
    let resolveFirst!: (value: string) => void;
    const first = cachedMailCount('user-1', 'inbox', () => new Promise<string>(resolve => { resolveFirst = resolve; }));
    invalidateMailCounts('user-1');
    const second = cachedMailCount('user-1', 'inbox', async () => 'fresh');
    expect(await second).toBe('fresh');
    resolveFirst('stale');
    expect(await first).toBe('stale');
    expect(await cachedMailCount('user-1', 'inbox', async () => 'third')).toBe('fresh');
  });

  it('collapses concurrent refreshes into one load', async () => {
    const load = vi.fn(async () => 'value');
    const [a, b, c] = await Promise.all([
      cachedMailCount('user-1', 'inbox', load),
      cachedMailCount('user-1', 'inbox', load),
      cachedMailCount('user-1', 'inbox', load),
    ]);
    expect([a, b, c]).toEqual(['value', 'value', 'value']);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('does not cache a failed load', async () => {
    const load = vi.fn()
      .mockRejectedValueOnce(new Error('database down'))
      .mockResolvedValueOnce('recovered');
    await expect(cachedMailCount('user-1', 'inbox', load)).rejects.toThrow('database down');
    await expect(cachedMailCount('user-1', 'inbox', load)).resolves.toBe('recovered');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('expires entries after the TTL', async () => {
    vi.useFakeTimers();
    const load = vi.fn(async () => load.mock.calls.length);
    expect(await cachedMailCount('user-1', 'inbox', load, 1000)).toBe(1);
    vi.advanceTimersByTime(1001);
    expect(await cachedMailCount('user-1', 'inbox', load, 1000)).toBe(2);
    expect(load).toHaveBeenCalledTimes(2);
  });
});
