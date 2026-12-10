import 'global-jsdom/register';
import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// jsdom has no layout APIs; the list subscribes to a media query and observes
// its container size on mount. The virtualizer keeps a fallback viewport, so a
// bounded window of rows still renders without a real clientHeight.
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
// jsdom has no scrolling: implement the one write the list uses so a
// programmatic scroll is observable, like it is in a browser.
Element.prototype.scrollTo = function (this: Element, options?: ScrollToOptions | number) {
  if (typeof options !== 'object' || options === null) return;
  if (options.top !== undefined) (this as HTMLElement).scrollTop = options.top;
  if (options.left !== undefined) (this as HTMLElement).scrollLeft = options.left;
};
Element.prototype.scrollIntoView = () => {};

// The component, store and i18n read DOM globals at import time, so everything
// that depends on them is imported after global-jsdom has registered the DOM.
const { act, cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react');
const React = await import('react');
const { initI18n } = await import('../i18n.ts');
await initI18n();
const { useStore } = await import('../store/index.ts');
const { api } = await import('../utils/api.ts');
const { mailListCache } = await import('../utils/mailListCache.ts');
const { default: MessageList } = await import('./MessageList.tsx');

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
const rows = (count: number) => Array.from({ length: count }, (_, index) => row(`m${index}`, index));

const pristine = useStore.getState();
let loaded: StoreMessageRow[] = [];

function seed(count: number, overrides: Partial<typeof pristine> = {}) {
  loaded = rows(count);
  useStore.setState({
    accountsReady: true, accounts: [account], selectedAccountId: 'a', selectedFolder: 'INBOX',
    messages: loaded, messagesOffset: 0, messagesTotal: count, hasMoreMessages: false,
    loadingMessages: false, pageSize: 200, scrollMode: 'infinite', threadedView: false,
    categorizationEnabled: false, searchQuery: '', searchResults: [], isSearching: false,
    expandedThreadId: null, threadMessages: {}, selectedMessageId: null,
    notifications: [], unreadCounts: { total: 0, byAccount: {} }, folders: {}, enabledPlugins: [],
    ...overrides,
  });
}

beforeEach(() => {
  api.getMessages = (async () => ({ messages: loaded, total: loaded.length, hasMore: false })) as unknown as typeof api.getMessages;
  api.getCategoryCounts = (async () => ({ counts: {} })) as unknown as typeof api.getCategoryCounts;
  mailListCache.clear();
  useStore.setState(pristine, true);
});

afterEach(() => {
  cleanup();
});

const mountedIds = () => [...document.querySelectorAll('[data-msgid]')].map(element => element.getAttribute('data-msgid'));

async function mountList() {
  render(React.createElement(MessageList));
  await waitFor(() => assert.ok(document.querySelector('[data-msgid="m0"]'), 'first row is mounted'));
}

test('1 000 loaded rows mount a bounded window that follows the scroll', async () => {
  seed(1000);
  await mountList();

  const initial = mountedIds();
  assert.ok(initial.length > 0, 'rows are mounted');
  assert.ok(initial.length < 60, `expected a bounded window, mounted ${initial.length}`);
  assert.equal(document.querySelector('[data-msgid="m999"]'), null, 'the end of the list is not mounted yet');

  const scroll = screen.getByTestId('message-list-scroll');
  scroll.scrollTop = 71200;
  fireEvent.scroll(scroll);

  await waitFor(() => assert.ok(document.querySelector('[data-msgid="m999"]'), 'the end of the list mounts after scrolling'));
  assert.equal(document.querySelector('[data-msgid="m0"]'), null, 'early rows are unmounted');
  const after = mountedIds();
  assert.ok(after.length < 60, `expected a bounded window after scrolling, mounted ${after.length}`);
});

test('selecting an offscreen message scrolls to its index and mounts its row', async () => {
  seed(1000);
  await mountList();
  assert.equal(document.querySelector('[data-msgid="m900"]'), null, 'the selected row starts offscreen');

  // jsdom reports no scrollable metrics; give the virtualizer the same
  // viewport and content height a browser would have for these estimated rows.
  const scroll = screen.getByTestId('message-list-scroll');
  Object.defineProperty(scroll, 'clientHeight', { configurable: true, value: 768 });
  Object.defineProperty(scroll, 'scrollHeight', { configurable: true, value: 72000 });

  await act(async () => { useStore.setState({ selectedMessageId: 'm900' }); });

  await waitFor(() => assert.ok(scroll.scrollTop > 0, `a programmatic scroll was issued, got ${scroll.scrollTop}`));
  // jsdom does not emit a scroll event when scrollTop is written; a browser does.
  fireEvent.scroll(scroll);

  await waitFor(() => assert.ok(document.querySelector('[data-msgid="m900"]'), 'the selected row is mounted after the scroll'));
  assert.equal(document.querySelector('[data-msgid="m0"]'), null, 'the window moved away from the top');
});
