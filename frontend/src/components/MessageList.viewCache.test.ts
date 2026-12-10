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

const { act, cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react');
const React = await import('react');
const { initI18n } = await import('../i18n.ts');
await initI18n();
const { useStore } = await import('../store/index.ts');
const { api } = await import('../utils/api.ts');
const { mailListCache } = await import('../utils/mailListCache.ts');
const { setAuthEpoch } = await import('../utils/authEpoch.ts');
const { default: MessageList } = await import('./MessageList.tsx');

type MailListSnapshot = import('../utils/mailListCache.ts').MailListSnapshot;
type QueryParams = import('../utils/api.ts').QueryParams;
type StoreMessageRow = import('../store/index.ts').StoreMessageRow;

const account = {
  id: 'a', name: 'A', email_address: 'a@example.test', enabled: true,
  include_in_unified_inbox: true, color: '#336699',
};
const row = (id: string, index = 0): StoreMessageRow => ({
  id, account_id: 'a', folder: 'INBOX', thread_id: `a:${id}`, thread_key: id,
  message_id: `<${id}@example.test>`, subject: id, from_name: 'Sender', from_email: 'sender@example.test',
  date: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
  is_read: true, is_starred: false, message_count: 1, unread_count: 0, snippet: id, has_attachments: false,
});

type PendingRequest = {
  params: QueryParams;
  promise: Promise<MailListSnapshot>;
  resolve: (value: MailListSnapshot) => void;
  settled: boolean;
};
let requests: PendingRequest[] = [];
const originalGetMessages = api.getMessages;
const originalSearch = api.search;
const pristine = useStore.getState();
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function seed(overrides: Partial<typeof pristine> = {}) {
  useStore.setState({
    authEpoch: 1, user: { id: 'u1', username: 'alice' }, isLocked: false,
    accountsReady: true, accounts: [account], selectedAccountId: 'a', selectedFolder: 'Sent',
    messages: [], messagesOffset: 0, messagesTotal: 0, hasMoreMessages: true,
    loadingMessages: false, pageSize: 50, scrollMode: 'infinite', threadedView: false,
    categorizationEnabled: false, searchQuery: '', searchResults: [], isSearching: false,
    expandedThreadId: null, threadMessages: {}, selectedMessageId: null,
    notifications: [], unreadCounts: { total: 0, byAccount: {} }, folders: {}, enabledPlugins: [],
    ...overrides,
  });
}

beforeEach(() => {
  requests = [];
  api.getMessages = ((params: QueryParams) => {
    let resolve!: (value: MailListSnapshot) => void;
    const promise = new Promise<MailListSnapshot>(settle => { resolve = settle; });
    requests.push({ params, promise, resolve, settled: false });
    return promise;
  }) as unknown as typeof api.getMessages;
  api.search = (async () => ({ messages: [], nextOffset: null })) as unknown as typeof api.search;
  mailListCache.clear();
  setAuthEpoch(1);
  useStore.setState(pristine, true);
  seed();
});

afterEach(() => {
  cleanup();
  api.getMessages = originalGetMessages;
  api.search = originalSearch;
  mailListCache.clear();
  setAuthEpoch(0);
});

async function nextRequest(match: (request: PendingRequest) => boolean): Promise<PendingRequest> {
  return waitFor(() => {
    const request = requests.find(item => !item.settled && match(item));
    assert.ok(request);
    return request;
  }, { timeout: 3000 });
}

async function respond(request: PendingRequest, value: MailListSnapshot) {
  request.settled = true;
  await act(async () => {
    request.resolve(value);
    await request.promise;
  });
}

const inboxParams: QueryParams = { limit: 50, offset: 0, accountId: 'a', folder: 'INBOX' };

test('switching back to a folder paints its cached rows before the fetch resolves', async () => {
  const cachedRows = [row('cached-1'), row('cached-2')];
  mailListCache.finish(mailListCache.begin(inboxParams, 1), { messages: cachedRows, total: 2, hasMore: false });
  render(React.createElement(MessageList));
  await nextRequest(request => request.params.folder === 'Sent');

  // flushSync runs layout effects but not passive ones, so the assertion below
  // holds only if the restore happens in the same commit as the navigation.
  const { flushSync } = await import('react-dom');
  flushSync(() => { useStore.getState().setSelectedAccount('a', 'INBOX'); });

  assert.deepEqual(useStore.getState().messages.map(message => message.id), ['cached-1', 'cached-2']);
  const inboxRequest = await nextRequest(request => request.params.folder === 'INBOX');
  assert.equal(inboxRequest.settled, false, 'the revalidation is still in flight');
  assert.equal(useStore.getState().messagesTotal, 2);
  assert.equal(useStore.getState().hasMoreMessages, false);
  assert.deepEqual([...document.querySelectorAll('[data-msgid]')].map(element => element.getAttribute('data-msgid')), ['cached-1', 'cached-2']);
});

test('an auth-epoch change discards the snapshot instead of restoring it', async () => {
  mailListCache.finish(mailListCache.begin(inboxParams, 1), { messages: [row('private')], total: 1 });
  render(React.createElement(MessageList));
  await nextRequest(request => request.params.folder === 'Sent');

  setAuthEpoch(2); // identity change; the cache is fenced without an explicit clear
  await act(async () => { useStore.getState().setSelectedAccount('a', 'INBOX'); });
  await nextRequest(request => request.params.folder === 'INBOX');

  assert.equal(useStore.getState().messages.length, 0);
  assert.equal(mailListCache.stats().entries, 0);
});

test('an empty background revalidation keeps the visible rows and the scroll position', async () => {
  render(React.createElement(MessageList));
  const initial = await nextRequest(request => request.params.folder === 'Sent');
  await respond(initial, { messages: [row('visible-1'), row('visible-2')], total: 2, hasMore: false });
  await waitFor(() => assert.equal(useStore.getState().messages.length, 2));

  const list = screen.getByTestId('message-list-scroll');
  list.scrollTop = 120;
  fireEvent.scroll(list);

  await act(async () => { window.dispatchEvent(new window.Event('inboxora:refresh')); });
  const refresh = await nextRequest(request => request.params.folder === 'Sent');
  await respond(refresh, { messages: [] });

  assert.deepEqual(useStore.getState().messages.map(message => message.id), ['visible-1', 'visible-2']);
  assert.equal(list.scrollTop, 120);
});

test('leaving a view remembers its scroll offset for the next visit', async () => {
  const sentParams: QueryParams = { limit: 50, offset: 0, accountId: 'a', folder: 'Sent' };
  mailListCache.finish(mailListCache.begin(sentParams, 1), { messages: [row('visible-1')], total: 1, hasMore: false });
  render(React.createElement(MessageList));
  const initial = await nextRequest(request => request.params.folder === 'Sent');
  await respond(initial, { messages: [row('visible-1')], total: 1, hasMore: false });
  await waitFor(() => assert.equal(useStore.getState().messages.length, 1));

  const list = screen.getByTestId('message-list-scroll');
  list.scrollTop = 96;
  fireEvent.scroll(list);

  await act(async () => { useStore.getState().setSelectedAccount('a', 'INBOX'); });
  await nextRequest(request => request.params.folder === 'INBOX');

  assert.equal(mailListCache.get(sentParams, 1)?.scrollTop, 96);
});

test('hovering a folder result prefetches its first page once for repeated hovers', async () => {
  seed({ searchQuery: 'archive', folders: { a: [{ path: 'Archive', name: 'Archive' }] } });
  render(React.createElement(MessageList));
  const target = await waitFor(() => {
    const element = document.querySelector('[data-folder-result="Archive"]');
    assert.ok(element);
    return element;
  });
  fireEvent.mouseEnter(target);
  fireEvent.mouseEnter(target);
  fireEvent.mouseEnter(target);
  await nextRequest(request => request.params.folder === 'Archive');
  await delay(250); // past the prefetch debounce: no second request may appear
  assert.equal(requests.filter(request => request.params.folder === 'Archive').length, 1);
});
