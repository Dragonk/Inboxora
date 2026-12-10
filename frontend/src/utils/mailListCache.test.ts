import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createMailListCache, estimateMailListSnapshotBytes } from './mailListCache.ts';

const params = { limit: 50, offset: 0, threaded: 'true' };
const snapshot = (id = 'm', size = 1, accountId = 'a') => ({ messages: Array.from({ length: size }, (_, index) => ({ id: `${id}-${index}`, account_id: accountId })), total: size });

describe('bounded navigation snapshots', () => {
  it('separates account, folder, filter, grouping, category and page-size scopes', () => {
    const cache = createMailListCache();
    const value = snapshot();
    cache.finish(cache.begin(params, 1), value);
    assert.equal(cache.get({ threaded: 'true', offset: 0, limit: 50 }, 1), value);
    for (const change of [{ accountId: 'a' }, { folder: 'Sent' }, { unreadOnly: 'true' }, { threaded: 'false' }, { category: 'social' }, { limit: 25 }, { offset: 50 }]) {
      assert.equal(cache.get({ ...params, ...change }, 1), undefined);
    }
  });
  it('expires old snapshots and rejects a clock moving backward', () => {
    let time = 100;
    const cache = createMailListCache({ now: () => time, maxAgeMs: 60 });
    cache.finish(cache.begin(params, 1), snapshot());
    time = 159; assert.ok(cache.get(params, 1));
    time = 160; assert.equal(cache.get(params, 1), undefined);
    cache.finish(cache.begin(params, 1), snapshot());
    time = 159; assert.equal(cache.get(params, 1), undefined);
  });
  it('caps entries with LRU eviction and caps retained row count', () => {
    const cache = createMailListCache({ maxEntries: 2, maxRows: 4 });
    const a = { ...params, accountId: 'a' }, b = { ...params, accountId: 'b' }, c = { ...params, accountId: 'c' };
    cache.finish(cache.begin(a, 1), snapshot('a', 2, 'a')); cache.finish(cache.begin(b, 1), snapshot('b', 2, 'b'));
    assert.ok(cache.get(a, 1));
    cache.finish(cache.begin(c, 1), snapshot('c', 2, 'c'));
    assert.equal(cache.get(b, 1), undefined); assert.ok(cache.get(a, 1));
    cache.finish(cache.begin(params, 1), snapshot('new', 4));
    assert.equal(cache.get(a, 1), undefined); assert.equal(cache.get(c, 1), undefined);
    assert.equal(cache.get(params, 1)?.messages.length, 4);
    assert.equal(cache.begin({ ...params, offset: 50 }, 1), undefined);
    assert.equal(cache.begin({ ...params, limit: 1000 }, 1), undefined);
  });
  it('never accepts an older request after a newer response for the same key', () => {
    const cache = createMailListCache();
    const old = cache.begin(params, 1), recent = cache.begin(params, 1);
    const value = snapshot('new');
    cache.finish(recent, value); cache.finish(old, snapshot('old'));
    assert.equal(cache.get(params, 1), value);
  });
  it('fences an in-flight response on local mutations or remote invalidations', () => {
    const cache = createMailListCache();
    cache.finish(cache.begin(params, 1), snapshot());
    const old = cache.begin(params, 1);
    cache.invalidate(); cache.finish(old, snapshot('stale'));
    assert.equal(cache.get(params, 1), undefined);
  });
  it('invalidates the affected account and unified view without evicting unrelated accounts', () => {
    const cache = createMailListCache();
    const a = { ...params, accountId: 'a' }, b = { ...params, accountId: 'b' };
    for (const query of [params, a, b]) cache.finish(cache.begin(query, 1), snapshot('m', 1, 'accountId' in query ? String(query.accountId) : 'a'));
    cache.invalidate('a');
    assert.equal(cache.get(params, 1), undefined); assert.equal(cache.get(a, 1), undefined); assert.ok(cache.get(b, 1));
  });
  it('drops private data on epoch changes or lock and rejects late old-session responses', () => {
    const cache = createMailListCache();
    cache.finish(cache.begin(params, 1), snapshot('private'));
    const pending = cache.begin(params, 1);
    assert.equal(cache.get(params, 2), undefined);
    cache.finish(pending, snapshot('late-private'));
    assert.equal(cache.get(params, 2), undefined);
    const beforeLock = cache.begin(params, 2); cache.clear(); cache.finish(beforeLock, snapshot());
    assert.equal(cache.get(params, 2), undefined);
  });
  it('keeps a valid snapshot after a failed revalidation without extending its age', () => {
    let time = 0;
    const cache = createMailListCache({ now: () => time, maxAgeMs: 10 });
    const value = snapshot(); cache.finish(cache.begin(params, 1), value);
    time = 9; cache.finish(cache.begin(params, 1));
    assert.equal(cache.get(params, 1), value);
    time = 10; assert.equal(cache.get(params, 1), undefined);
  });
  it('keeps a previously known total when a later snapshot for the scope has none', () => {
    const cache = createMailListCache();
    cache.finish(cache.begin(params, 1), { messages: [{ id: 'first', account_id: 'a' }], total: 42, hasMore: true });
    cache.finish(cache.begin(params, 1), { messages: [{ id: 'second', account_id: 'a' }], hasMore: false });
    const cached = cache.get(params, 1);
    assert.equal(cached?.total, 42);
    assert.equal(cached?.hasMore, false);
    assert.deepEqual(cached?.messages.map(row => row.id), ['second']);
  });
});

describe('account-scoped invalidation fences', () => {
  it('fences affected and unified requests while preserving unrelated in-flight snapshots', () => {
    const cache = createMailListCache();
    const a = { ...params, accountId: 'a' }, b = { ...params, accountId: 'b' }, c = { ...params, accountId: 'c' };
    const pending = [params, a, b, c].map(query => ({ query, ticket: cache.begin(query, 1) }));
    cache.invalidate(['a', 'b', 'a']);
    pending.forEach(({ query, ticket }) => {
      const accountId = 'accountId' in query ? String(query.accountId) : 'a';
      cache.finish(ticket, snapshot(accountId, 1, accountId));
    });
    for (const query of [params, a, b]) assert.equal(cache.get(query, 1), undefined);
    assert.equal(cache.get(c, 1)?.messages[0]?.account_id, 'c');
  });
  it('never permits a matching older request to overwrite a post-invalidation response', () => {
    const cache = createMailListCache();
    const a = { ...params, accountId: 'a' };
    const old = cache.begin(a, 1);
    cache.invalidate('a');
    const value = snapshot('fresh');
    cache.finish(cache.begin(a, 1), value);
    cache.finish(old, snapshot('stale'));
    assert.equal(cache.get(a, 1), value);
  });
});

it('retains a visited inbox across a normal two-minute reading session, with a five-minute hard limit', () => {
  let time = 0;
  const cache = createMailListCache({ now: () => time });
  cache.finish(cache.begin(params, 1), snapshot());
  time = 120_000;
  assert.ok(cache.get(params, 1));
  time = 300_000;
  assert.equal(cache.get(params, 1), undefined);
});

describe('view state and the byte budget', () => {
  it('evicts by the byte budget as well as by entries and rows', () => {
    const cache = createMailListCache({ maxEntries: 10, maxRows: 100, maxBytes: 250, measureBytes: value => value.messages.length * 100 });
    const a = { ...params, accountId: 'a' }, b = { ...params, accountId: 'b' }, c = { ...params, accountId: 'c' };
    cache.finish(cache.begin(a, 1), snapshot('a', 1, 'a'));
    cache.finish(cache.begin(b, 1), snapshot('b', 1, 'b'));
    assert.deepEqual(cache.stats(), { entries: 2, rows: 2, bytes: 200 });
    cache.finish(cache.begin(c, 1), snapshot('c', 1, 'c'));
    assert.equal(cache.get(a, 1), undefined, 'the least recently used entry is evicted first');
    assert.ok(cache.get(b, 1));
    assert.ok(cache.get(c, 1));
    cache.finish(cache.begin(a, 1), snapshot('a2', 2, 'a'));
    assert.deepEqual(cache.stats(), { entries: 1, rows: 2, bytes: 200 });
    assert.equal(cache.get(b, 1), undefined);
    assert.equal(cache.get(c, 1), undefined);
  });

  it('estimates more bytes for rows with long text', () => {
    const short = estimateMailListSnapshotBytes({ messages: [{ id: 'm', account_id: 'a' }] });
    const long = estimateMailListSnapshotBytes({ messages: [{ id: 'm', account_id: 'a', subject: 'x'.repeat(1000), snippet: 'y'.repeat(500) }] });
    assert.ok(long > short + 2000);
  });

  it('remembers the scroll offset of an existing view without creating one or extending its age', () => {
    let time = 0;
    const cache = createMailListCache({ now: () => time, maxAgeMs: 10 });
    cache.finish(cache.begin(params, 1), snapshot());
    assert.equal(cache.rememberViewState(params, 1, { scrollTop: 321.4 }), true);
    assert.equal(cache.get(params, 1)?.scrollTop, 321);
    // A revalidation response does not know where the reader was.
    cache.finish(cache.begin(params, 1), snapshot('again'));
    assert.equal(cache.get(params, 1)?.scrollTop, 321);
    assert.equal(cache.rememberViewState({ ...params, folder: 'Sent' }, 1, { scrollTop: 10 }), false);
    assert.equal(cache.rememberViewState(params, 1, { scrollTop: Number.NaN }), false);
    time = 10;
    assert.equal(cache.get(params, 1), undefined, 'remembering does not refresh the TTL');
  });

  it('drops remembered view state on an auth-epoch change', () => {
    const cache = createMailListCache();
    cache.finish(cache.begin(params, 1), snapshot('private'));
    cache.rememberViewState(params, 1, { scrollTop: 77 });
    assert.equal(cache.get(params, 2), undefined);
    assert.equal(cache.rememberViewState(params, 2, { scrollTop: 5 }), false);
    assert.equal(cache.get(params, 2), undefined);
  });

  it('reports in-flight requests so a prefetch can skip them', () => {
    const cache = createMailListCache();
    const ticket = cache.begin(params, 1);
    assert.equal(cache.hasPending(params, 1), true);
    assert.equal(cache.hasPending({ ...params, limit: 25 }, 1), false);
    cache.finish(ticket, snapshot());
    assert.equal(cache.hasPending(params, 1), false);
  });
});
