import 'global-jsdom/register';
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

// The component, store and i18n read DOM globals at import time, so everything
// that depends on them is imported after global-jsdom has registered the DOM.
const { cleanup, render, waitFor } = await import('@testing-library/react');
const { initI18n } = await import('../i18n.ts');
await initI18n();
const { useStore } = await import('../store/index.ts');
const { api } = await import('../utils/api.ts');
const { default: ElectronNotificationBridge } = await import('./ElectronNotificationBridge.tsx');

const originalResolve = api.resolveMessage;
const row = (id: string) => ({ id, account_id: 'account-b', folder: 'Inbox/Alerts', subject: `Message ${id}` });

beforeEach(() => {
  localStorage.clear();
  useStore.setState({
    user: { id: 'owner' },
    authEpoch: 12,
    isLocked: false,
    selectedAccountId: 'account-a',
    selectedFolder: 'INBOX',
    selectedMessageId: null,
    showAdmin: false,
    showCalendar: false,
    showContacts: false,
    showScheduled: false,
    searchQuery: '',
    messages: [],
    threadMessages: {},
  });
  window.inboxoraNative = { platform: 'android', actions: { ack: async () => ({}) } };
  api.resolveMessage = async id => row(id);
});

afterEach(() => {
  cleanup();
  api.resolveMessage = originalResolve;
  delete window.inboxoraNative;
  delete window.__inboxoraPendingNativeActions;
  delete window.__inboxoraNativeBridgeReady;
  Reflect.deleteProperty(window, '__inboxoraNativeCompat');
});

test('an Android notification tap opens its message with the unified inbox underneath', async () => {
  render(<ElectronNotificationBridge />);
  await waitFor(() => assert.equal(window.__inboxoraNativeBridgeReady, true));

  // This is the queue the Android shell injects before it fires the ready event.
  window.__inboxoraPendingNativeActions = [{
    action: 'open-message',
    messageId: 'physical-b',
    accountId: 'account-b',
    folder: 'Inbox/Alerts',
  }];
  window.dispatchEvent(new window.Event('inboxora:native-actions-ready'));

  await waitFor(() => assert.equal(useStore.getState().selectedMessageId, 'physical-b'));
  const state = useStore.getState();
  // Back from the reader must land in the combined inbox, not account-b's folder.
  assert.equal(state.selectedAccountId, null);
  assert.equal(state.selectedFolder, 'INBOX');
  // The reader's row is parked where the mail-list reload cannot evict it.
  assert.deepEqual(state.threadMessages['__dl_physical-b'].map(message => message.id), ['physical-b']);
});

test('a camelCase mail row in the native action does not discard the open', async () => {
  const requested: Array<[string, string | undefined]> = [];
  api.resolveMessage = async (id, accountId) => {
    requested.push([id, accountId]);
    return row(id);
  };

  render(<ElectronNotificationBridge />);
  await waitFor(() => assert.equal(window.__inboxoraNativeBridgeReady, true));

  // The WebSocket mail event carries `accountId`/`fromEmail`, not the store's
  // snake_case row. It must not invalidate the whole open-message action.
  window.__inboxoraPendingNativeActions = [{
    action: 'open-message',
    messageId: 'physical-b',
    accountId: 'account-b',
    message: { id: 'physical-b', accountId: 'account-b', fromEmail: 'sender@example.com', subject: 'Hello' },
  }];
  window.dispatchEvent(new window.Event('inboxora:native-actions-ready'));

  await waitFor(() => assert.equal(useStore.getState().selectedMessageId, 'physical-b'));
  assert.deepEqual(requested, [['physical-b', 'account-b']]);
});

test('unmounting the bridge cancels its in-flight notification lookup', async () => {
  let release!: (value: ReturnType<typeof row>) => void;
  api.resolveMessage = () => new Promise(resolve => { release = resolve; });

  const view = render(<ElectronNotificationBridge />);
  await waitFor(() => assert.equal(window.__inboxoraNativeBridgeReady, true));

  window.__inboxoraPendingNativeActions = [{
    action: 'open-message',
    messageId: 'physical-b',
    accountId: 'account-b',
    folder: 'Inbox/Alerts',
  }];
  window.dispatchEvent(new window.Event('inboxora:native-actions-ready'));
  await waitFor(() => assert.equal(typeof release, 'function'));

  // Locking unmounts the workspace; the lookup must stay cancelled even after
  // the next unlock clears isLocked again.
  view.unmount();
  release(row('physical-b'));
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.equal(useStore.getState().selectedMessageId, null);
  assert.equal(useStore.getState().selectedAccountId, 'account-a');
});

test('a native bridge installed after mount becomes active on the ready event', async () => {
  delete window.inboxoraNative;
  render(<ElectronNotificationBridge />);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(window.__inboxoraNativeBridgeReady, undefined);

  window.__inboxoraNativeCompat = true;
  window.inboxoraNative = { platform: 'android', __compat: true, actions: { ack: async () => ({}) } };
  window.dispatchEvent(new window.Event('inboxora:native-bridge-ready'));

  await waitFor(() => assert.equal(window.__inboxoraNativeBridgeReady, true));
});

test('a persisted notification target is consumed and acknowledged', async () => {
  const acknowledged: string[] = [];
  window.inboxoraNative = {
    platform: 'android',
    actions: {
      ack: async () => ({}),
      getPendingOpenMessage: async () => ({ messageId: 'physical-b', accountId: 'account-b', folder: 'Inbox/Alerts' }),
      ackPendingOpenMessage: async (messageId: string) => { acknowledged.push(messageId); return {}; },
    },
  };

  render(<ElectronNotificationBridge />);
  await waitFor(() => assert.equal(useStore.getState().selectedMessageId, 'physical-b'));
  await waitFor(() => assert.deepEqual(acknowledged, ['physical-b']));
  assert.equal(useStore.getState().selectedAccountId, null);
});
