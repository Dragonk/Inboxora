import 'global-jsdom/register';
import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// jsdom has no layout APIs; the list subscribes to a media query and observes
// its container size on mount.
Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: (media: string) => ({
    matches: false, media, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
    dispatchEvent() { return false; },
  }),
});
class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
Object.defineProperty(globalThis, 'ResizeObserver', { writable: true, value: ResizeObserverStub });
window.scrollTo = () => {};
Element.prototype.scrollTo = () => {};
Element.prototype.scrollIntoView = () => {};

const { act, cleanup, render, waitFor } = await import('@testing-library/react');
const React = await import('react');
const { initI18n } = await import('../i18n.ts');
await initI18n();
const { useStore } = await import('../store/index.ts');
const { api } = await import('../utils/api.ts');
const { mailListCache } = await import('../utils/mailListCache.ts');
const { default: MessageList } = await import('./MessageList.tsx');

const account = {
  id: 'a', name: 'A', email_address: 'a@example.test', enabled: true,
  include_in_unified_inbox: true, color: '#336699',
};
const pristine = useStore.getState();

function seed() {
  useStore.setState({
    accountsReady: true, accounts: [account], selectedAccountId: 'a', selectedFolder: 'Archive',
    messages: [], messagesOffset: 0, messagesTotal: 0, hasMoreMessages: false,
    loadingMessages: false, pageSize: 50, scrollMode: 'infinite', threadedView: false,
    categorizationEnabled: false, searchQuery: '', searchResults: [], isSearching: false,
    expandedThreadId: null, threadMessages: {}, selectedMessageId: null,
    notifications: [], unreadCounts: { total: 0, byAccount: {} }, folders: {}, enabledPlugins: [],
  });
}

const originalGetMessages = api.getMessages;
const originalSyncFolder = api.syncFolder;
let syncCalls: Array<{ accountId: string; folder: string }> = [];

beforeEach(() => {
  mailListCache.clear();
  useStore.setState(pristine, true);
  seed();
  syncCalls = [];
  api.getMessages = (async () => ({ messages: [] })) as unknown as typeof api.getMessages;
  api.syncFolder = (async (accountId: string, folder: string) => {
    syncCalls.push({ accountId, folder });
    return { ok: true };
  }) as unknown as typeof api.syncFolder;
});

afterEach(() => {
  cleanup();
  api.getMessages = originalGetMessages;
  api.syncFolder = originalSyncFolder;
});

test('re-opening an empty non-INBOX folder does not trigger a second sync', async () => {
  const first = render(React.createElement(MessageList));
  await waitFor(() => assert.equal(syncCalls.length, 1), { timeout: 3000 });
  assert.deepEqual(syncCalls[0], { accountId: 'a', folder: 'Archive' });

  first.unmount();
  render(React.createElement(MessageList));
  // Give the reload effect the same chance to fire again; the negative cache
  // must answer it without another account-wide sweep.
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
  assert.equal(syncCalls.length, 1);
});
