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
const { default: LoginPage } = await import('./LoginPage.tsx');

const originalLogin = api.login;
const originalRegistrationStatus = api.getRegistrationStatus;
const originalOidcProviders = api.oidc.getProviders;
const originalTotpChallenge = api.totp.challenge;
const originalLoadPreferences = useStore.getState().loadPreferences;

let loginCalls: Array<{ username: string; password: string }> = [];
let challengeCalls: Array<{ code: string; rememberDevice: boolean }> = [];
let preferencesLoaded = 0;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState({}, '', '/login');
  useStore.setState({ user: null, isLocked: false, authEpoch: 0 });
  useStore.setState({ loadPreferences: async () => { preferencesLoaded += 1; } });
  loginCalls = [];
  challengeCalls = [];
  preferencesLoaded = 0;
  api.getRegistrationStatus = async () => ({ open: false, internalAuthDisabled: false });
  api.oidc.getProviders = async () => ({ providers: [] });
  api.login = async (username, password) => {
    loginCalls.push({ username, password });
    return { user: { id: 'user-1', username } };
  };
  api.totp.challenge = async (code, rememberDevice) => {
    challengeCalls.push({ code, rememberDevice });
    return { user: { id: 'user-1' } };
  };
});

afterEach(() => {
  cleanup();
  api.login = originalLogin;
  api.getRegistrationStatus = originalRegistrationStatus;
  api.oidc.getProviders = originalOidcProviders;
  api.totp.challenge = originalTotpChallenge;
  useStore.setState({ loadPreferences: originalLoadPreferences, user: null, isLocked: false });
});

function fillCredentials(username = 'alice', password = 'secret') {
  fireEvent.change(screen.getByLabelText('Username'), { target: { value: username } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: password } });
}

function submitLogin() {
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
}

test('signing in sets the user and loads preferences', async () => {
  render(<LoginPage />);

  fillCredentials();
  submitLogin();

  await waitFor(() => assert.equal(useStore.getState().user?.id, 'user-1'));
  assert.deepEqual(loginCalls, [{ username: 'alice', password: 'secret' }]);
  assert.equal(preferencesLoaded, 1);
});

test('a rejected sign-in shows the server error and keeps the user signed out', async () => {
  api.login = async () => { throw new Error('Invalid credentials'); };
  render(<LoginPage />);

  fillCredentials();
  submitLogin();

  assert.ok(await screen.findByText('Invalid credentials'));
  assert.equal(useStore.getState().user, null);
  assert.equal(preferencesLoaded, 0);
});

test('the TOTP step verifies the code before setting the user', async () => {
  api.login = async () => ({ requiresTOTP: true, deviceTrustAvailable: true });
  render(<LoginPage />);

  fillCredentials();
  submitLogin();

  await screen.findByText('Two-factor auth');
  const verifyButton = screen.getByRole('button', { name: 'Verify' });
  assert.equal((verifyButton as HTMLButtonElement).disabled, true);

  fireEvent.change(screen.getByPlaceholderText('000000'), { target: { value: '12a3456' } });
  assert.equal((screen.getByPlaceholderText('000000') as HTMLInputElement).value, '123456');
  assert.equal((verifyButton as HTMLButtonElement).disabled, false);
  assert.equal(useStore.getState().user, null);

  fireEvent.click(screen.getByLabelText('Remember this device'));
  fireEvent.click(verifyButton);

  await waitFor(() => assert.equal(challengeCalls.length, 1));
  assert.deepEqual(challengeCalls[0], { code: '123456', rememberDevice: true });
  await waitFor(() => assert.equal(useStore.getState().user?.id, 'user-1'));
  assert.equal(preferencesLoaded, 1);
});

test('a rejected TOTP code is reported and the field cleared', async () => {
  api.login = async () => ({ requiresTOTP: true, deviceTrustAvailable: false });
  api.totp.challenge = async () => { throw new Error('Invalid code'); };
  render(<LoginPage />);

  fillCredentials();
  submitLogin();

  await screen.findByText('Two-factor auth');
  fireEvent.change(screen.getByPlaceholderText('000000'), { target: { value: '654321' } });
  fireEvent.click(screen.getByRole('button', { name: 'Verify' }));

  assert.ok(await screen.findByText('Invalid code'));
  assert.equal((screen.getByPlaceholderText('000000') as HTMLInputElement).value, '');
  assert.equal(useStore.getState().user, null);
});
