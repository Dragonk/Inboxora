import 'global-jsdom/register';
import test from 'node:test';
import assert from 'node:assert/strict';

const { createMailListCache } = await import('./mailListCache.ts');
const { createMailViewPrefetcher } = await import('./mailViewPrefetch.ts');

type QueryParams = import('./api.ts').QueryParams;

const params: QueryParams = { limit: 50, offset: 0, accountId: 'a', folder: 'INBOX' };
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test('repeated hover intents coalesce into one request and a cached view is not fetched again', async () => {
  const cache = createMailListCache();
  const calls: QueryParams[] = [];
  const prefetcher = createMailViewPrefetcher({
    delayMs: 1,
    cache,
    authEpoch: () => 1,
    fetchView: async query => {
      calls.push(query);
      cache.finish(cache.begin(query, 1), { messages: [{ id: 'm', account_id: 'a' }], total: 1 });
    },
  });
  prefetcher.prefetch(params);
  prefetcher.prefetch(params);
  prefetcher.prefetch(params);
  await delay(15);
  assert.equal(calls.length, 1);
  assert.ok(cache.get(params, 1));
  prefetcher.prefetch(params);
  await delay(15);
  assert.equal(calls.length, 1, 'a cached view costs no request');
});

test('a prefetch does not duplicate an in-flight request', async () => {
  const cache = createMailListCache();
  let release: () => void = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  const calls: QueryParams[] = [];
  const prefetcher = createMailViewPrefetcher({
    delayMs: 1,
    cache,
    authEpoch: () => 1,
    fetchView: async query => {
      calls.push(query);
      const ticket = cache.begin(query, 1);
      await gate;
      cache.finish(ticket, { messages: [{ id: 'm', account_id: 'a' }], total: 1 });
    },
  });
  prefetcher.prefetch(params);
  await delay(10);
  assert.equal(calls.length, 1);
  prefetcher.prefetch(params);
  await delay(10);
  assert.equal(calls.length, 1);
  release();
  await delay(5);
  assert.ok(cache.get(params, 1));
});

test('a newer intent aborts the low-priority request still in flight', async () => {
  const cache = createMailListCache();
  const signals: AbortSignal[] = [];
  const prefetcher = createMailViewPrefetcher({
    delayMs: 1,
    cache,
    authEpoch: () => 1,
    fetchView: (query, options) => {
      signals.push(options.signal);
      if (query.folder !== 'Sent') return new Promise((_, reject) => {
        options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      });
      return Promise.resolve();
    },
  });
  prefetcher.prefetch(params);
  await delay(10);
  assert.equal(signals[0]?.aborted, false);
  prefetcher.prefetch({ ...params, folder: 'Sent' });
  await delay(10);
  assert.equal(signals[0]?.aborted, true);
});

test('cancel and a disallowed context stop queued work', async () => {
  const cache = createMailListCache();
  let calls = 0;
  let allowed = true;
  const prefetcher = createMailViewPrefetcher({
    delayMs: 5,
    cache,
    authEpoch: () => 1,
    canPrefetch: () => allowed,
    fetchView: async () => { calls += 1; },
  });
  prefetcher.prefetch(params);
  prefetcher.cancel();
  await delay(15);
  assert.equal(calls, 0);
  allowed = false;
  prefetcher.prefetch(params);
  await delay(15);
  assert.equal(calls, 0);
});
