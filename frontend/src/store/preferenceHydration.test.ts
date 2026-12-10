import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.json')) {
      return {
        format: 'module',
        source: `export default ${readFileSync(new URL(url), 'utf8')}`,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

Reflect.set(globalThis, 'localStorage', (() => {
  let values: Record<string, string> = { mailflow_theme: 'dark' };
  return {
    getItem: (key: string) => values[key] ?? null,
    setItem: (key: string, value: unknown) => { values[key] = String(value); },
    removeItem: (key: string) => { delete values[key]; },
    clear: () => { values = {}; },
  };
})());

const { api } = await import('../utils/api.ts');
const { useStore } = await import('./index.ts');
const originalGetPreferences = api.getPreferences;
const originalSavePreferences = api.savePreferences;

function deferred(): { promise: Promise<unknown>; resolve: (value: unknown) => void; reject: (reason?: unknown) => void } {
  let resolve: (value: unknown) => void = () => {};
  let reject: (reason?: unknown) => void = () => {};
  const promise = new Promise<unknown>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe('preference hydration ownership', () => {
  beforeEach(() => {
    useStore.getState().setUser(null);
    useStore.getState().setUser({ id: 'preferences-owner' });
    useStore.setState({
      threadedView: false,
      plaintextEmail: false,
      hiddenFolders: {},
      aiActions: [],
    });
    api.savePreferences = async () => ({});
  });

  afterEach(() => {
    useStore.getState().setUser(null);
    api.getPreferences = originalGetPreferences;
    api.savePreferences = originalSavePreferences;
  });

  it('keeps a preference changed while the hydration GET is in flight', async () => {
    const load = deferred();
    api.getPreferences = () => load.promise;
    const hydrating = useStore.getState().loadPreferences();

    useStore.getState().setThreadedView(true);

    // The response was produced before the change, so it carries the old value.
    load.resolve({ threadedView: false, plaintextEmail: true, aiActions: [] });
    await hydrating;

    assert.equal(useStore.getState().threadedView, true);
    // Untouched preferences from the same response still hydrate.
    assert.equal(useStore.getState().plaintextEmail, true);
  });

  it('keeps a directly saved preference changed while the hydration GET is in flight', async () => {
    const load = deferred();
    api.getPreferences = () => load.promise;
    const hydrating = useStore.getState().loadPreferences();

    useStore.getState().setHiddenFolders({ 'account-1': ['Archive'] });

    load.resolve({ hiddenFolders: { 'account-1': ['Trash'] }, aiActions: [] });
    await hydrating;

    assert.deepEqual(useStore.getState().hiddenFolders, { 'account-1': ['Archive'] });
  });

  it('does not seed default AI actions over a local change', async () => {
    const load = deferred();
    api.getPreferences = () => load.promise;
    const hydrating = useStore.getState().loadPreferences();
    const customActions = [{ id: 'custom', label: 'Custom', prompt: 'Summarise' }];

    useStore.getState().setAiActions(customActions);

    load.resolve({});
    await hydrating;

    assert.deepEqual(useStore.getState().aiActions, customActions);
  });

  it('hydrates a large preference response with one store notification', async () => {
    api.getPreferences = async () => ({
      notificationSound: 'marimba', pageSize: '100', scrollMode: 'paginated',
      swipeActions: { left: 'archive', right: 'markRead' }, syncInterval: '30', folderSyncInterval: 900,
      blockRemoteImages: false, autoLockMinutes: 5, imageWhitelist: { addresses: [], domains: [] },
      shortcuts: { compose: 'c' }, aiActions: [], hiddenFolders: {}, expandedAccounts: {}, collapsedFolders: [],
      favoriteFolders: [], recentFolders: [], calendarWeekStartsOn: 1, visibleCalendarIds: ['cal-1'],
      mobileNavigationPosition: 'bottom', mobileSidebarSwipeEnabled: true, calendarShowAgenda: false,
      calendarInviteAccountId: 'a', calendarInviteAliasId: '', calendarWorkDays: [1, 2, 3, 4, 5],
      calendarWorkHoursStart: '08:00', calendarWorkHoursEnd: '16:00', threadedView: true,
      plaintextEmail: true, hoverQuickActions: false, showMobileAvatars: true, gravatarAvatars: false,
      showMessagePreviews: true, replyDefault: 'replyAll', markReadBehavior: 'delay', markReadDelay: '3',
      sidebarWidth: '300', showAppBadge: true, categorizationEnabled: true, rightSidebarWidth: 420,
      gtdCollapsedSections: { inbox: true }, gtdPetSlug: 'pet', rightSidebarHidden: true,
      conversation_reader_view_enabled: true,
    });
    let notifications = 0;
    const unsubscribe = useStore.subscribe(() => { notifications += 1; });
    try {
      await useStore.getState().loadPreferences();
    } finally {
      unsubscribe();
    }
    assert.equal(notifications, 1);
    assert.equal(useStore.getState().notificationSound, 'marimba');
    assert.equal(useStore.getState().threadedView, true);
    assert.equal(useStore.getState().rightSidebarWidth, 420);
    assert.equal(useStore.getState().conversationReaderViewEnabled, true);
  });
});
