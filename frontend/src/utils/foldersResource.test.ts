import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

// The store reads localStorage at import time; this suite runs without a DOM.
Reflect.set(globalThis, 'localStorage', (() => {
  let values: Record<string, string> = {};
  return {
    getItem: (key: string) => values[key] ?? null,
    setItem: (key: string, value: unknown) => { values[key] = String(value); },
    removeItem: (key: string) => { delete values[key]; },
    clear: () => { values = {}; },
  };
})());

const { api } = await import('./api.ts');
const { useStore } = await import('../store/index.ts');
const { getAuthEpoch, setAuthEpoch } = await import('./authEpoch.ts');
const { foldersResource, invalidateFoldersResource, resetFoldersResource, FOLDERS_TTL_MS, FOLDERS_RETRY_BASE_MS } = await import('./foldersResource.ts');

const originalGetFolders = api.getFolders;
const realNow = Date.now;
let now = 1_000_000;

const deferred = <T,>() => {
  let resolve: (value: T) => void = () => {};
  let reject: (error: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

beforeEach(() => {
  now = 1_000_000;
  Date.now = () => now;
  resetFoldersResource();
  useStore.setState({
    user: { id: 'folders-owner' },
    isLocked: false,
    folders: {},
  });
});

afterEach(() => {
  Date.now = realNow;
  api.getFolders = originalGetFolders;
  resetFoldersResource();
});

describe('foldersResource', () => {
  it('serves two concurrent callers with one request', async () => {
    let calls = 0;
    const gate = deferred<Array<{ path: string }>>();
    api.getFolders = () => { calls += 1; return gate.promise; };

    const first = foldersResource('a');
    const second = foldersResource('a');
    assert.equal(calls, 1);

    gate.resolve([{ path: 'INBOX' }, { path: 'Sent' }]);
    assert.deepEqual((await first).map(folder => folder.path), ['INBOX', 'Sent']);
    assert.deepEqual((await second).map(folder => folder.path), ['INBOX', 'Sent']);
    assert.deepEqual(useStore.getState().folders.a.map(folder => folder.path), ['INBOX', 'Sent']);
    assert.equal(calls, 1);
  });

  it('reads the store first and revalidates in the background', async () => {
    let calls = 0;
    const gate = deferred<Array<{ path: string }>>();
    api.getFolders = () => { calls += 1; return gate.promise; };
    useStore.setState({ folders: { a: [{ path: 'CACHED' }] } });

    // The cached list answers immediately; the network read continues behind it.
    assert.deepEqual((await foldersResource('a')).map(folder => folder.path), ['CACHED']);
    assert.equal(calls, 1);

    gate.resolve([{ path: 'FRESH' }]);
    await gate.promise;
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(useStore.getState().folders.a.map(folder => folder.path), ['FRESH']);

    // Within the TTL a caller neither waits nor re-reads.
    assert.deepEqual((await foldersResource('a')).map(folder => folder.path), ['FRESH']);
    assert.equal(calls, 1);

    // Past the TTL the cached answer is still immediate, but it revalidates once.
    now += FOLDERS_TTL_MS;
    api.getFolders = async () => { calls += 1; return [{ path: 'LATER' }]; };
    assert.deepEqual((await foldersResource('a')).map(folder => folder.path), ['FRESH']);
    await Promise.resolve(); await Promise.resolve();
    assert.equal(calls, 2);
  });

  it('backs off after a failure instead of retrying on every unrelated update', async () => {
    let calls = 0;
    api.getFolders = async () => { calls += 1; throw new Error('offline'); };

    await assert.rejects(foldersResource('a'), /offline/);
    // An unrelated store update (a folder list for another account) must not retry.
    useStore.getState().setFolders('b', [{ path: 'INBOX' }]);
    await assert.rejects(foldersResource('a'), /backing off/);
    assert.equal(calls, 1);

    // The backoff expires and the next read is allowed through.
    now += FOLDERS_RETRY_BASE_MS;
    await assert.rejects(foldersResource('a'), /offline/);
    assert.equal(calls, 2);
  });

  it('never applies a response from a previous auth epoch and aborts it', async () => {
    const gate = deferred<Array<{ path: string }>>();
    let signal: AbortSignal | undefined;
    api.getFolders = (_id, options) => { signal = options?.signal; return gate.promise; };

    const pending = foldersResource('a');
    setAuthEpoch(getAuthEpoch() + 1);
    assert.equal(signal?.aborted, true);

    gate.resolve([{ path: 'OLD_SESSION' }]);
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(useStore.getState().folders.a, undefined);
  });

  it('does not apply a response that lands while the app is locked', async () => {
    const gate = deferred<Array<{ path: string }>>();
    api.getFolders = () => gate.promise;

    const pending = foldersResource('a');
    useStore.setState({ isLocked: true });
    gate.resolve([{ path: 'WHILE_LOCKED' }]);
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(useStore.getState().folders.a, undefined);
    useStore.setState({ isLocked: false });
  });

  it('aborts an in-flight read when the list is invalidated', async () => {
    const gate = deferred<Array<{ path: string }>>();
    let signal: AbortSignal | undefined;
    api.getFolders = (_id, options) => { signal = options?.signal; return gate.promise; };

    const pending = foldersResource('a');
    invalidateFoldersResource('a');
    assert.equal(signal?.aborted, true);
    gate.reject(new DOMException('Aborted', 'AbortError'));
    await assert.rejects(pending, { name: 'AbortError' });
  });
});
