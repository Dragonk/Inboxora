import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { createCoalescedTask } from './coalescedTask.ts';
import { createMailListCache } from './mailListCache.ts';

// Execute the real coordinator with store/HTTP boundaries replaced. No source-text
// assertion is used to stand in for behavior; the compiler is already a dev dependency.
const source = readFileSync(new URL('./mailRefresh.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
type Methods = { requestMailRefresh: (id?: string, options?: { invalidateCache?: boolean }) => void; cancelMailRefresh: () => void; noteMailListLoaded: () => void; mailListNeedsRefresh: (age?: number) => boolean };
function harness(getFolders: (id: string) => Promise<Array<{ path: string }>> = async () => [{ path: 'INBOX' }]) {
  const cache = createMailListCache();
  const events: string[] = []; const folderReads: string[] = [];
  let counts = 0; let invalidated = 0; let now = 100_000;
  const state = {
    user: { id: 'user-A' }, authEpoch: 1, isLocked: false, selectedAccountId: 'A' as string | null,
    selectedFolder: 'INBOX', searchQuery: '', messagesRefreshToken: 0, showContacts: false, showCalendar: false,
    accounts: [{ id: 'A', include_in_unified_inbox: true }, { id: 'B', include_in_unified_inbox: false }],
    folders: { A: [], B: [] },
  };
  const context = { exports: {}, setTimeout, clearTimeout, Date: { now: () => now },
    window: { dispatchEvent: (event: { type: string }) => { events.push(event.type); } },
    CustomEvent: class { constructor(public type: string) {} },
    require: (name: string) => {
      if (name === './mailListCache.ts') return { invalidateMailListCache: (id?: string) => cache.invalidate(id) };
      if (name === './api.ts') return { api: { getFolders: (id: string) => { folderReads.push(id); return getFolders(id); } } };
      if (name === '../store/index.ts') return { useStore: { getState: () => state } };
      if (name === './coalescedTask.ts') return { createCoalescedTask };
      if (name === './diagEvents.ts') return { recordDiagEvent: () => {} };
      if (name === './unreadRefresh.ts') return {
        refreshUnreadCounts: async () => { counts += 1; }, invalidateUnreadCountRequests: () => { invalidated += 1; },
      };
      if (name === './unifiedInbox.ts') return { accountAffectsUnifiedInbox: (_accounts: unknown, id: string) => id === 'A' };
      throw new Error(`Unexpected coordinator dependency ${name}`);
    },
  };
  vm.runInNewContext(compiled, context);
  return { cache, methods: context.exports as Methods, state, events, folderReads, counts: () => counts,
    invalidated: () => invalidated, advance: (ms: number) => { now += ms; } };
}

test('an unrelated/opted-out account refreshes counters without resetting the visible list', async () => {
  const h = harness(); h.state.selectedAccountId = null;
  try {
    h.methods.requestMailRefresh('B'); await wait(330);
    assert.deepEqual(h.events, []); assert.equal(h.counts(), 1);
    // A mail event reconciles counters only; folder structure is refreshed by folders_synced.
    assert.deepEqual(h.folderReads, []);
  } finally { h.methods.cancelMailRefresh(); }
});
test('a burst produces one scoped list invalidation and one count refresh', async () => {
  const h = harness();
  try {
    for (let i = 0; i < 100; i += 1) h.methods.requestMailRefresh('A');
    await wait(330);
    assert.deepEqual(h.events, ['inboxora:refresh', 'inboxora:sync_done']); assert.equal(h.counts(), 1);
    assert.deepEqual(h.folderReads, []);
  } finally { h.methods.cancelMailRefresh(); }
});
test('lock fences queued work even when authEpoch stays the same', async () => {
  const h = harness();
  try {
    h.methods.requestMailRefresh('A');
    // Locked before the debounce fires: the task must not run at all.
    h.state.isLocked = true;
    await wait(330);
    assert.deepEqual(h.events, []); assert.equal(h.counts(), 0);
  } finally { h.methods.cancelMailRefresh(); }
});
test('an old-session request cannot run in a new user session', async () => {
  const h = harness();
  try {
    h.methods.requestMailRefresh('A');
    h.state.authEpoch += 1; h.state.user = { id: 'user-B' };
    await wait(330);
    assert.deepEqual(h.events, []); assert.equal(h.counts(), 0);
  } finally { h.methods.cancelMailRefresh(); }
});
test('freshness is measured from a successful view read, not WebSocket liveness', () => {
  const h = harness();
  try {
    assert.equal(h.methods.mailListNeedsRefresh(), true);
    h.methods.noteMailListLoaded(); h.advance(49_999);
    assert.equal(h.methods.mailListNeedsRefresh(), false);
    h.advance(1); assert.equal(h.methods.mailListNeedsRefresh(), true);
    h.methods.noteMailListLoaded(); h.state.selectedAccountId = 'B';
    assert.equal(h.methods.mailListNeedsRefresh(), true);
  } finally { h.methods.cancelMailRefresh(); }
});


test('remote account hints evict warm snapshots immediately, before the refresh debounce', () => {
  const h = harness();
  try {
    // Bootstrap the coordinator, then cache data obtained during this session.
    h.methods.requestMailRefresh('A');
    const unified = { limit: 50, offset: 0 };
    const account = { ...unified, accountId: 'A' };
    const other = { ...unified, accountId: 'B' };
    const snapshot = { messages: [{ id: 'm', account_id: 'A' }], total: 1 };
    for (const params of [unified, account, other]) h.cache.finish(h.cache.begin(params, 1), snapshot);
    const pending = h.cache.begin(account, 1);
    h.methods.requestMailRefresh('A');
    h.cache.finish(pending, snapshot);
    assert.equal(h.cache.get(unified, 1), undefined);
    assert.equal(h.cache.get(account, 1), undefined);
    assert.ok(h.cache.get(other, 1));
    h.methods.cancelMailRefresh();
    assert.equal(h.cache.get(other, 1), undefined);
  } finally { h.methods.cancelMailRefresh(); }
});


test('wake and freshness checks retain bounded snapshots, but concrete changes and lock still evict', async () => {
  const h = harness();
  const scopes = [{ limit: 50 }, { limit: 50, accountId: 'A' }, { limit: 50, accountId: 'B' }];
  try {
    h.methods.requestMailRefresh('A'); await wait(330);
    for (const params of scopes) h.cache.finish(h.cache.begin(params, 1), {
      messages: [{ id: 'copy', account_id: params.accountId || 'A' }], total: 1,
    });
    h.events.length = 0;
    h.methods.requestMailRefresh(undefined, { invalidateCache: false });
    for (const params of scopes) assert.ok(h.cache.get(params, 1));
    await wait(330);
    assert.deepEqual(h.events, ['inboxora:refresh', 'inboxora:sync_done']);
    for (const params of scopes) assert.ok(h.cache.get(params, 1));
    h.methods.requestMailRefresh('A');
    assert.equal(h.cache.get(scopes[0], 1), undefined);
    assert.equal(h.cache.get(scopes[1], 1), undefined);
    assert.ok(h.cache.get(scopes[2], 1));
    h.methods.cancelMailRefresh();
    assert.equal(h.cache.get(scopes[2], 1), undefined);
  } finally { h.methods.cancelMailRefresh(); }
});
