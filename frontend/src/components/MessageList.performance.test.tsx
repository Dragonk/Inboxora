import 'global-jsdom/register';
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

// Component stylesheets are irrelevant here and Node cannot import `.css`, so a
// test-only loader stubs them and the real MessageList can be rendered.
register('../test/css-stub-loader.mjs', import.meta.url);

if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}
if (typeof window.matchMedia !== 'function') {
  window.matchMedia = ((query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener() {}, removeEventListener() {},
    addListener() {}, removeListener() {}, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}
Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });

const { Profiler, createElement } = await import('react');
const { act, cleanup, render: renderTree } = await import('@testing-library/react');
await import('../i18n.ts');
const { useStore } = await import('../store/index.ts');
const { api } = await import('../utils/api.ts');
const { default: MessageList } = await import('./MessageList.tsx');

const originals = {
  getMessages: api.getMessages,
  getCategoryCounts: api.getCategoryCounts,
};

interface RowProbe { subjectReads: number }

function seedMessages(count: number, probe: RowProbe) {
  return Array.from({ length: count }, (_, index) => {
    const row: Record<string, unknown> = {
      id: `m${index}`,
      account_id: 'a1',
      from_email: `sender${index}@example.com`,
      from_name: `Sender ${index}`,
      snippet: `Snippet ${index}`,
      date: '2026-01-01T10:00:00.000Z',
      is_read: true,
      is_starred: false,
      folder: 'INBOX',
    };
    Object.defineProperty(row, 'subject', {
      enumerable: true,
      configurable: true,
      get() { probe.subjectReads += 1; return `Subject ${index}`; },
    });
    return row;
  });
}

function seedStore(messages: ReturnType<typeof seedMessages>) {
  useStore.setState({
    authEpoch: 1,
    user: { id: 'u1', username: 'alice' },
    isLocked: false,
    accounts: [{ id: 'a1', name: 'Alice', email_address: 'alice@example.com', enabled: true }],
    accountsReady: true,
    selectedAccountId: 'a1',
    selectedFolder: 'INBOX',
    messages: messages as never,
    messagesTotal: messages.length,
    messagesRefreshToken: 1,
    pageSize: 50,
    scrollMode: 'infinite',
    threadedView: false,
    layout: 'comfortable',
    fontSize: 100,
    notifications: [],
    searchQuery: '',
    searchResults: [],
  });
}

beforeEach(() => {
  localStorage.clear();
  api.getMessages = async () => ({ messages: [], total: 0, hasMore: false });
  api.getCategoryCounts = async () => ({ counts: {} });
});

afterEach(() => {
  cleanup();
  api.getMessages = originals.getMessages;
  api.getCategoryCounts = originals.getCategoryCounts;
});

async function renderList() {
  const commits: string[] = [];
  const tree = createElement(
    Profiler,
    { id: 'message-list', onRender: (id: string, phase: string) => { commits.push(`${id}:${phase}`); } },
    createElement(MessageList),
  );
  const result = renderTree(tree);
  await act(async () => { await Promise.resolve(); });
  return { commits, ...result };
}

test('a store field MessageList does not read does not re-render it', async () => {
  const probe: RowProbe = { subjectReads: 0 };
  const rows = seedMessages(5, probe);
  seedStore(rows);
  api.getMessages = async () => ({ messages: rows as never, total: rows.length, hasMore: false });

  const { commits } = await renderList();
  assert.ok(document.querySelectorAll('[data-msgid]').length > 0, 'rows are mounted');
  const commitsBefore = commits.length;
  const readsBefore = probe.subjectReads;

  await act(async () => { useStore.setState({ rightSidebarWidth: 333 }); });

  assert.equal(commits.length, commitsBefore, 'an unrelated store field must not re-render MessageList');
  assert.equal(probe.subjectReads, readsBefore, 'rows must not re-render either');
});

test('a field the list shell reads re-renders it without touching memoized rows', async () => {
  const probe: RowProbe = { subjectReads: 0 };
  const rows = seedMessages(5, probe);
  seedStore(rows);
  api.getMessages = async () => ({ messages: rows as never, total: rows.length, hasMore: false });

  const { commits } = await renderList();
  assert.ok(document.querySelectorAll('[data-msgid]').length > 0, 'rows are mounted');
  const commitsBefore = commits.length;
  const readsBefore = probe.subjectReads;

  await act(async () => {
    useStore.setState({ notifications: [{ id: 'n1', title: 'Saved' }] });
  });

  assert.ok(commits.length > commitsBefore, 'the list shell subscribes to notifications');
  assert.equal(probe.subjectReads, readsBefore, 'memoized rows must not re-render');
});

test('a changed row prop still re-renders rows (memo positive control)', async () => {
  const probe: RowProbe = { subjectReads: 0 };
  const rows = seedMessages(5, probe);
  seedStore(rows);
  api.getMessages = async () => ({ messages: rows as never, total: rows.length, hasMore: false });

  await renderList();
  assert.ok(document.querySelectorAll('[data-msgid]').length > 0, 'rows are mounted');
  const readsBefore = probe.subjectReads;

  await act(async () => { useStore.setState({ showMessagePreviews: !useStore.getState().showMessagePreviews }); });

  assert.ok(probe.subjectReads > readsBefore, 'a prop change must re-render the affected rows');
});
