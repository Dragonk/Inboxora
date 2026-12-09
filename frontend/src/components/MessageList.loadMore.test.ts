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

// The component, store and i18n read DOM globals at import time, so everything
// that depends on them is imported after global-jsdom has registered the DOM.
const { act, cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react');
const React = await import('react');
await import('../i18n.ts');
const { useStore } = await import('../store/index.ts');
const { api } = await import('../utils/api.ts');
const { mailListCache } = await import('../utils/mailListCache.ts');
const { default: MessageList } = await import('./MessageList.tsx');

type MailListSnapshot = import('../utils/mailListCache.ts').MailListSnapshot;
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
const rows = (count: number, prefix: string) => Array.from({ length: count }, (_, index) => row(`${prefix}-${index}`, index));

type Pending = {
  limit: number;
  offset: number;
  promise: Promise<MailListSnapshot>;
  resolve: (value: MailListSnapshot) => void;
};
let pending: Pending[] = [];
const originalGetMessages = api.getMessages;
const pristine = useStore.getState();

function seed(overrides: Partial<typeof pristine> = {}) {
  useStore.setState({
    accountsReady: true, accounts: [account], selectedAccountId: 'a', selectedFolder: 'INBOX',
    messages: [], messagesOffset: 0, messagesTotal: 77, hasMoreMessages: true,
    loadingMessages: false, pageSize: 50, scrollMode: 'infinite', threadedView: false,
    categorizationEnabled: false, searchQuery: '', searchResults: [], isSearching: false,
    expandedThreadId: null, threadMessages: {}, selectedMessageId: null,
    notifications: [], unreadCounts: { total: 0, byAccount: {} }, folders: {}, enabledPlugins: [],
    ...overrides,
  });
}

beforeEach(() => {
  pending = [];
  api.getMessages = ((params: { limit?: unknown; offset?: unknown }) => {
    let resolve!: (value: MailListSnapshot) => void;
    const promise = new Promise<MailListSnapshot>(settle => { resolve = settle; });
    pending.push({ limit: Number(params.limit) || 50, offset: Number(params.offset) || 0, promise, resolve });
    return promise;
  }) as unknown as typeof api.getMessages;
  mailListCache.clear();
  useStore.setState(pristine, true);
  seed();
});

afterEach(() => {
  cleanup();
  api.getMessages = originalGetMessages;
});

async function mount(overrides: Partial<typeof pristine> = {}) {
  seed(overrides);
  render(React.createElement(MessageList));
  await waitFor(() => assert.equal(pending.length, 1));
}

async function respond(index: number, value: MailListSnapshot) {
  await act(async () => {
    pending[index].resolve(value);
    await pending[index].promise;
  });
}

async function nextRequest(count: number) {
  await waitFor(() => assert.equal(pending.length, count), { timeout: 3000 });
}

function fullPage(index: number, prefix: string, extra: Partial<MailListSnapshot> = {}): MailListSnapshot {
  return { messages: rows(pending[index].limit, prefix), ...extra };
}

type Variant = { name: string; page: { total?: number; hasMore: boolean }; hasMore: boolean };
const variants: Variant[] = [
  { name: 'prefers hasMore:false over a conflicting total', page: { total: 100, hasMore: false }, hasMore: false },
  { name: 'keeps the known total when the page omits it', page: { hasMore: false }, hasMore: false },
  { name: 'honours hasMore:true without a total', page: { hasMore: true }, hasMore: true },
];

const expectedTotal = (variant: Variant, previous: number) =>
  variant.page.total !== undefined ? variant.page.total : previous;

for (const variant of variants) {
  test(`initial load ${variant.name}`, async () => {
    await mount();
    await respond(0, { messages: [row('first')], ...variant.page });
    await waitFor(() => {
      assert.equal(useStore.getState().hasMoreMessages, variant.hasMore);
      assert.equal(useStore.getState().messagesTotal, expectedTotal(variant, 77));
    });
  });

  test(`loadMore ${variant.name}`, async () => {
    await mount();
    await respond(0, { messages: [row('first')], total: 100, hasMore: true });
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    await nextRequest(2);
    await respond(1, { messages: [row('second')], ...variant.page });
    await waitFor(() => {
      assert.equal(useStore.getState().hasMoreMessages, variant.hasMore);
      assert.equal(useStore.getState().messagesTotal, expectedTotal(variant, 100));
    });
  });

  test(`background refresh ${variant.name}`, async () => {
    await mount();
    await respond(0, { messages: [row('first')], total: 100, hasMore: true });
    await act(async () => { window.dispatchEvent(new window.Event('inboxora:refresh')); });
    await nextRequest(2);
    await respond(1, fullPage(1, 'refresh', variant.page));
    await waitFor(() => {
      assert.equal(useStore.getState().hasMoreMessages, variant.hasMore);
      assert.equal(useStore.getState().messagesTotal, expectedTotal(variant, 100));
    });
  });
}

test('paginated navigation keeps page-local hasMore beyond the retained total', async () => {
  await mount({ pageSize: 2, scrollMode: 'paginated', messagesTotal: 0, hasMoreMessages: false });
  await respond(0, { messages: rows(2, 'page-1'), total: 4, hasMore: true });
  const next = await screen.findByRole('button', { name: /Next/ });
  assert.equal((next as HTMLButtonElement).disabled, false);

  fireEvent.click(next);
  await nextRequest(2);
  await respond(1, { messages: [row('page-2')], hasMore: true });
  await waitFor(() => {
    assert.equal(useStore.getState().messagesTotal, 4);
    assert.equal(useStore.getState().hasMoreMessages, true);
  });
  assert.equal((screen.getByRole('button', { name: /Next/ }) as HTMLButtonElement).disabled, false);

  await act(async () => { window.dispatchEvent(new window.Event('inboxora:refresh')); });
  await nextRequest(3);
  await respond(2, fullPage(2, 'page-2-refresh', { hasMore: true }));
  await waitFor(() => assert.equal(useStore.getState().hasMoreMessages, true));
  assert.equal((screen.getByRole('button', { name: /Next/ }) as HTMLButtonElement).disabled, false);
});
