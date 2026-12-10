import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.json')) {
      return { format: 'module', source: `export default ${readFileSync(new URL(url), 'utf8')}`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

Reflect.set(globalThis, 'localStorage', (() => {
  let values: Record<string, string> = {};
  return {
    getItem: (key: string) => values[key] ?? null,
    setItem: (key: string, value: unknown) => { values[key] = String(value); },
    removeItem: (key: string) => { delete values[key]; },
    clear: () => { values = {}; },
  };
})());

const { useStore, selectSelectedMessageMid } = await import('./index.ts');
const { refreshUnreadCounts } = await import('../utils/unreadRefresh.ts');
const { api } = await import('../utils/api.ts');

function countNotifications(run: () => void): number {
  let count = 0;
  const unsubscribe = useStore.subscribe(() => { count += 1; });
  try { run(); } finally { unsubscribe(); }
  return count;
}

describe('remaining frontend performance batch', () => {
  beforeEach(() => {
    useStore.setState({
      threadMessages: {},
      unreadCounts: { total: 0, byAccount: {} },
      accounts: [{ id: 'a', enabled: true, include_in_unified_inbox: true }, { id: 'b', enabled: true, include_in_unified_inbox: true }],
      selectedMessageId: null,
      searchQuery: '',
      searchResults: [],
      messages: [],
      user: { id: 'perf-owner' },
      isLocked: false,
    });
  });

  it('clears the whole thread cache with one store notification', () => {
    useStore.setState({
      expandedThreadId: 'keep',
      threadMessages: {
        keep: [{ id: 'k1', account_id: 'a' }],
        staleA: [{ id: 'a1', account_id: 'a' }],
        staleB: [{ id: 'b1', account_id: 'b' }],
        __dl_deep: [{ id: 'd1', account_id: 'a' }],
      },
    });
    const notifications = countNotifications(() => useStore.getState().clearThreadMessagesExcept('keep'));
    assert.equal(notifications, 1);
    assert.deepEqual(Object.keys(useStore.getState().threadMessages).sort(), ['__dl_deep', 'keep']);
  });

  it('keeps cached threads from accounts a scoped refresh did not touch', () => {
    useStore.setState({
      threadMessages: {
        aThread: [{ id: 'a1', account_id: 'a' }],
        bThread: [{ id: 'b1', account_id: 'b' }],
        unknown: [{ id: 'u1' } as never],
      },
    });
    useStore.getState().clearThreadMessagesExcept(null, ['a']);
    // Unknown ownership is cleared conservatively; the untouched account survives.
    assert.deepEqual(Object.keys(useStore.getState().threadMessages), ['bThread']);
  });

  it('does not notify when every cached thread is kept', () => {
    useStore.setState({ threadMessages: { keep: [{ id: 'k1', account_id: 'a' }], __dl_x: [] } });
    const notifications = countNotifications(() => useStore.getState().clearThreadMessagesExcept('keep'));
    assert.equal(notifications, 0);
  });

  it('resolves the selected message id without re-flattening an unchanged thread cache', () => {
    let iterations = 0;
    const rows = new Proxy([{ id: 'thread-row', account_id: 'a', message_id: '<mid@example.test>' }], {
      get(target, property, receiver) {
        if (property === Symbol.iterator) iterations += 1;
        return Reflect.get(target, property, receiver);
      },
    });
    const threadMessages = { thread: rows } as never;
    const state = { selectedMessageId: 'thread-row', searchQuery: '', searchResults: [], messages: [], threadMessages };
    assert.equal(selectSelectedMessageMid(state), '<mid@example.test>');
    assert.equal(iterations, 1);
    // An unrelated store notification reuses the index instead of flattening again.
    assert.equal(selectSelectedMessageMid({ ...state }), '<mid@example.test>');
    assert.equal(iterations, 1);
    // A new thread cache is a new snapshot and must rebuild.
    selectSelectedMessageMid({ ...state, threadMessages: { thread: rows } as never });
    assert.equal(iterations, 2);
  });

  it('does not notify for no-op unread count writes', () => {
    useStore.setState({ unreadCounts: { total: 0, byAccount: { a: 0 } } });
    let notifications = countNotifications(() => {
      useStore.getState().decrementUnread('a');
      useStore.getState().incrementUnread('a', 0);
      useStore.getState().setUnreadCounts({ total: 0, byAccount: { a: 0 } });
    });
    assert.equal(notifications, 0);
    notifications = countNotifications(() => useStore.getState().incrementUnread('a'));
    assert.equal(notifications, 1);
    assert.deepEqual(useStore.getState().unreadCounts, { total: 1, byAccount: { a: 1 } });
  });

  it('does not write unread counts when the server snapshot is unchanged', async () => {
    const original = api.getUnreadCounts;
    useStore.setState({ unreadCounts: { total: 2, byAccount: { a: 2 } } });
    api.getUnreadCounts = async () => ({ total: 2, byAccount: { a: 2 } });
    try {
      let notifications = 0;
      const unsubscribe = useStore.subscribe(() => { notifications += 1; });
      await refreshUnreadCounts();
      unsubscribe();
      assert.equal(notifications, 0);
      assert.deepEqual(useStore.getState().unreadCounts, { total: 2, byAccount: { a: 2 } });
    } finally {
      api.getUnreadCounts = original;
    }
  });

  it('restores messages in newest-first order', () => {
    useStore.setState({ messages: [], searchQuery: '', selectedAccountId: 'a', selectedFolder: 'INBOX' });
    useStore.getState().restoreMessages([
      { id: 'old', account_id: 'a', folder: 'INBOX', date: '2026-01-01T00:00:00Z' },
      { id: 'new', account_id: 'a', folder: 'INBOX', date: '2026-02-01T00:00:00Z' },
      { id: 'mid', account_id: 'a', folder: 'INBOX', date: '2026-01-15T00:00:00Z' },
    ]);
    assert.deepEqual(useStore.getState().messages.map(row => row.id), ['new', 'mid', 'old']);
  });
});
