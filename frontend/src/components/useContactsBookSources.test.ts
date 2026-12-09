import 'global-jsdom/register';
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

// The store reads DOM globals at import time, so it is imported after jsdom registers.
const { act, cleanup, renderHook } = await import('@testing-library/react');
await import('../i18n.ts');
const { useStore } = await import('../store/index.ts');
const { api } = await import('../utils/api.ts');
const { useContactsBookSources } = await import('./useContactsBookSources.ts');

const originals = {
  list: api.addressBooks.list,
  create: api.addressBooks.create,
  update: api.addressBooks.update,
  remove: api.addressBooks.remove,
  writeBack: api.setCollectionWriteBack,
  google: api.googleContacts.status,
  microsoft: api.microsoftContacts.status,
  dav: api.carddav.status,
};

let calls: string[] = [];

beforeEach(() => {
  calls = [];
  useStore.setState({ authEpoch: 0 });
  api.addressBooks.list = async () => {
    calls.push('list');
    return { addressBooks: [{ id: 'b1', name: 'Personal', source: 'local' }] };
  };
  api.addressBooks.create = async (name: string) => {
    calls.push(`create:${name}`);
    return { id: 'b2', name, source: 'local' };
  };
  api.addressBooks.update = async (id: string) => {
    calls.push(`update:${id}`);
    return {};
  };
  api.addressBooks.remove = async (id: string) => {
    calls.push(`remove:${id}`);
    return null;
  };
  api.setCollectionWriteBack = async (id: string) => {
    calls.push(`writeBack:${id}`);
    return {};
  };
  api.googleContacts.status = async () => { calls.push('google'); return { configured: true }; };
  api.microsoftContacts.status = async () => { calls.push('microsoft'); return { configured: true }; };
  api.carddav.status = async () => { calls.push('dav'); return { connected: true }; };
});

afterEach(() => {
  cleanup();
  api.addressBooks.list = originals.list;
  api.addressBooks.create = originals.create;
  api.addressBooks.update = originals.update;
  api.addressBooks.remove = originals.remove;
  api.setCollectionWriteBack = originals.writeBack;
  api.googleContacts.status = originals.google;
  api.microsoftContacts.status = originals.microsoft;
  api.carddav.status = originals.dav;
  useStore.setState({ authEpoch: 0 });
});

const mount = () => renderHook(() => useContactsBookSources({ authEpoch: 0, includeDeletionCapabilities: false }));
const sorted = () => calls.slice().sort();

test('the initial load fetches the book list and every provider status once', async () => {
  const { result } = mount();
  await act(async () => { await result.current.refreshAll(); });
  assert.deepEqual(sorted(), ['dav', 'google', 'list', 'microsoft']);
  assert.equal(result.current.booksLoaded, true);
  assert.deepEqual(result.current.addressBooks.map(book => book.id), ['b1']);
});

test('a rename refreshes the book list without refetching provider status', async () => {
  const { result } = mount();
  await act(async () => { await result.current.refreshAll(); });
  calls = [];
  await act(async () => { await result.current.renameBook('b1', { name: 'Renamed' }); });
  assert.deepEqual(calls, ['update:b1', 'list']);
});

test('book mutations refresh only the list', async () => {
  const { result } = mount();
  await act(async () => { await result.current.refreshAll(); });
  calls = [];
  await act(async () => { await result.current.setBookVisibility('b1', false); });
  await act(async () => { await result.current.setBookWriteBack('col-1', true); });
  assert.deepEqual(calls, ['update:b1', 'list', 'writeBack:col-1', 'list']);
});

test('a provider sync refetches only that provider status', async () => {
  const { result } = mount();
  await act(async () => { await result.current.refreshAll(); });
  calls = [];
  await act(async () => { await result.current.refreshProviderStatus(['microsoft']); });
  assert.deepEqual(calls, ['microsoft']);
});

test('a book list response from an older login is discarded', async () => {
  let resolveList: ((value: unknown) => void) | undefined;
  api.addressBooks.list = () => new Promise(resolve => { resolveList = resolve; });
  const { result, rerender } = renderHook(
    ({ epoch }: { epoch: number }) => useContactsBookSources({ authEpoch: epoch, includeDeletionCapabilities: false }),
    { initialProps: { epoch: 0 } },
  );
  let pending: Promise<void> | undefined;
  act(() => { pending = result.current.refreshBooks(); });
  useStore.setState({ authEpoch: 1 });
  rerender({ epoch: 1 });
  await act(async () => {
    resolveList?.({ addressBooks: [{ id: 'stale' }] });
    await pending;
  });
  assert.deepEqual(result.current.addressBooks, []);
});
