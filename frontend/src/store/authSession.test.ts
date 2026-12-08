import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

registerHooks({ load(url, context, nextLoad) {
  if (url.endsWith('.json')) return { format: 'module', source: `export default ${readFileSync(new URL(url), 'utf8')}`, shortCircuit: true };
  return nextLoad(url, context);
} });

const storage = new Map<string, string>();
Reflect.set(globalThis, 'localStorage', {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => { storage.set(key, String(value)); },
  removeItem: (key: string) => { storage.delete(key); },
});

const { useStore } = await import('./index.ts');

function reset() {
  storage.clear();
  useStore.setState({ user: null, authEpoch: 0, selectedAccountId: null, selectedFolder: 'INBOX' });
}

test('owned navigation survives the same user bootstrap', () => {
  reset();
  storage.set('mailflow_selected_account', 'account-a');
  storage.set('mailflow_selected_folder', 'Archive');
  storage.set('mailflow_selected_navigation_owner', 'user-a');
  useStore.setState({ selectedAccountId: 'account-a', selectedFolder: 'Archive' });

  useStore.getState().setUser({ id: 'user-a' });

  assert.equal(useStore.getState().selectedAccountId, 'account-a');
  assert.equal(useStore.getState().selectedFolder, 'Archive');
  assert.equal(useStore.getState().authEpoch, 1);
});

test('a bootstrap never restores navigation owned by another user', () => {
  reset();
  storage.set('mailflow_selected_account', 'account-a');
  storage.set('mailflow_selected_folder', 'Archive');
  storage.set('mailflow_selected_navigation_owner', 'user-a');
  useStore.setState({ selectedAccountId: 'account-a', selectedFolder: 'Archive' });

  useStore.getState().setUser({ id: 'user-b' });

  assert.equal(useStore.getState().selectedAccountId, null);
  assert.equal(useStore.getState().selectedFolder, 'INBOX');
  assert.equal(storage.has('mailflow_selected_account'), false);
  assert.equal(storage.has('mailflow_selected_navigation_owner'), false);
});

test('identity changes advance the generation used to discard late callbacks', () => {
  reset();
  useStore.getState().setUser({ id: 'user-a' });
  const afterA = useStore.getState().authEpoch;
  useStore.getState().setUser(null);
  const afterLogout = useStore.getState().authEpoch;
  useStore.getState().setUser({ id: 'user-b' });

  assert.equal(afterLogout, afterA + 1);
  assert.equal(useStore.getState().authEpoch, afterLogout + 1);
});

test('a new identity does not inherit privacy or folder preferences', () => {
  reset();
  storage.set('mailflow_gravatar_avatars', 'true');
  storage.set('mailflow_favorite_folders', JSON.stringify([{ accountId: 'a', path: 'INBOX' }]));
  storage.set('mailflow_recent_folders', JSON.stringify([{ accountId: 'a', path: 'INBOX' }]));
  storage.set('mailflow_expanded_accounts', JSON.stringify({ a: true }));
  storage.set('mailflow_collapsed_folders', JSON.stringify(['a:INBOX']));
  storage.set('mailflow_folder_order', JSON.stringify({ a: ['INBOX'] }));
  useStore.setState({
    user: { id: 'user-a' },
    blockRemoteImages: false,
    imageWhitelist: { addresses: ['x@y.test'], domains: ['y.test'] },
    gravatarAvatars: true,
    favoriteFolders: [{ accountId: 'a', path: 'INBOX' }],
    recentFolders: [{ accountId: 'a', path: 'INBOX' }],
    hiddenFolders: { a: ['INBOX'] },
    expandedAccounts: { a: true },
    collapsedFolders: ['a:INBOX'],
    folderOrder: { a: ['INBOX'] },
  });

  useStore.getState().setUser({ id: 'user-b' });

  const state = useStore.getState();
  // The next identity starts from safe defaults, not from the previous one's UI.
  assert.equal(state.blockRemoteImages, true);
  assert.deepEqual(state.imageWhitelist, { addresses: [], domains: [] });
  assert.equal(state.gravatarAvatars, false);
  assert.deepEqual(state.favoriteFolders, []);
  assert.deepEqual(state.recentFolders, []);
  assert.deepEqual(state.hiddenFolders, {});
  assert.deepEqual(state.expandedAccounts, {});
  assert.deepEqual(state.collapsedFolders, []);
  assert.deepEqual(state.folderOrder, {});
  for (const key of ['mailflow_gravatar_avatars', 'mailflow_favorite_folders', 'mailflow_recent_folders',
    'mailflow_expanded_accounts', 'mailflow_collapsed_folders', 'mailflow_folder_order']) {
    assert.equal(storage.has(key), false, key);
  }
});
