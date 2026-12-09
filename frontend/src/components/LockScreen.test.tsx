import 'global-jsdom/register';
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

// The component, store and i18n read DOM globals at import time, so everything
// that depends on them is imported after global-jsdom has registered the DOM.
const { cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react');
const { initI18n } = await import('../i18n.ts');
await initI18n();
const { useStore } = await import('../store/index.ts');
const { api } = await import('../utils/api.ts');
const { default: LockScreen } = await import('./LockScreen.tsx');

const originalUnlock = api.unlock;
const originalLogout = api.logout;
const originalLoadPreferences = useStore.getState().loadPreferences;

let unlockCalls: string[] = [];
let logoutCalls = 0;
let preferencesLoaded = 0;

beforeEach(() => {
  localStorage.clear();
  useStore.setState({
    user: { id: 'user-1', username: 'alice', displayName: 'Alice' },
    isLocked: true,
    authEpoch: 0,
  });
  useStore.setState({ loadPreferences: async () => { preferencesLoaded += 1; } });
  unlockCalls = [];
  logoutCalls = 0;
  preferencesLoaded = 0;
  api.unlock = async (pin: string) => {
    unlockCalls.push(pin);
    return {};
  };
  api.logout = async () => {
    logoutCalls += 1;
    return { ok: true };
  };
});

afterEach(() => {
  cleanup();
  api.unlock = originalUnlock;
  api.logout = originalLogout;
  useStore.setState({ loadPreferences: originalLoadPreferences, user: null, isLocked: false });
});

function enterPin(pin: string) {
  fireEvent.change(screen.getByPlaceholderText('Enter PIN'), { target: { value: pin } });
}

function unlockButton() {
  return screen.getByRole('button', { name: 'Unlock' }) as HTMLButtonElement;
}

test('unlocking with a PIN clears the lock and reloads preferences', async () => {
  render(<LockScreen />);

  assert.ok(screen.getByText('Alice'));
  assert.equal(unlockButton().disabled, true);

  enterPin('12ab34');
  assert.equal((screen.getByPlaceholderText('Enter PIN') as HTMLInputElement).value, '1234');
  assert.equal(unlockButton().disabled, false);

  fireEvent.click(unlockButton());

  await waitFor(() => assert.equal(useStore.getState().isLocked, false));
  assert.deepEqual(unlockCalls, ['1234']);
  assert.equal(preferencesLoaded, 1);
});

test('a wrong PIN is reported, the field cleared and the screen stays locked', async () => {
  api.unlock = async () => { throw new Error('Incorrect PIN'); };
  render(<LockScreen />);

  enterPin('9999');
  fireEvent.click(unlockButton());

  assert.ok(await screen.findByText('Incorrect PIN'));
  assert.equal((screen.getByPlaceholderText('Enter PIN') as HTMLInputElement).value, '');
  assert.equal(useStore.getState().isLocked, true);
  assert.equal(preferencesLoaded, 0);
});

test('signing out from the lock screen clears the session', async () => {
  render(<LockScreen />);

  fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));

  await waitFor(() => assert.equal(useStore.getState().user, null));
  assert.equal(useStore.getState().isLocked, false);
  assert.equal(logoutCalls, 1);
  assert.deepEqual(unlockCalls, []);
});
