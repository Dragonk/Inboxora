import 'global-jsdom/register';
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('../test/css-stub-loader.mjs', import.meta.url);
if (typeof window.matchMedia !== 'function') {
  window.matchMedia = ((query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener() {}, removeEventListener() {},
    addListener() {}, removeListener() {}, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

const { cleanup, fireEvent, render, waitFor } = await import('@testing-library/react');
const { initI18n } = await import('../i18n.ts');
await initI18n();
const { useStore } = await import('../store/index.ts');
const { api } = await import('../utils/api.ts');
const { AccountForm } = await import('./AdminPanel.tsx');

const originalGetSettings = api.admin.getSettings;
beforeEach(() => {
  useStore.setState({ authEpoch: 3, categorizationEnabled: false });
  api.admin.getSettings = async () => ({ settings: {} } as unknown as Awaited<ReturnType<typeof api.admin.getSettings>>);
});
afterEach(() => {
  cleanup();
  api.admin.getSettings = originalGetSettings;
});

const initial = {
  id: 'acc',
  name: 'Mailbox',
  email_address: 'me@example.com',
  imap_host: 'imap.example.com',
  auth_user: 'me',
  catch_all_domains: ['old.catch.example.com'],
};

test('account settings save the normalized catch-all domains from the form payload', async () => {
  const saved: Array<Record<string, unknown>> = [];
  const view = render(<AccountForm initial={initial} onSave={(form) => { saved.push(form); }} onCancel={() => {}} />);
  const input = await view.findByTestId('account-catch-all-domains');
  fireEvent.change(input, { target: { value: ' Catch.example.com, sub.catch.example.com; catch.example.com ' } });
  fireEvent.click(view.getByRole('button', { name: 'Save changes' }));

  await waitFor(() => assert.equal(saved.length, 1));
  assert.deepEqual(saved[0].catch_all_domains, ['catch.example.com', 'sub.catch.example.com']);
});

test('disabling the catch-all switch clears the saved domain list', async () => {
  const saved: Array<Record<string, unknown>> = [];
  const view = render(<AccountForm initial={initial} onSave={(form) => { saved.push(form); }} onCancel={() => {}} />);
  const toggle = await view.findByTestId('account-catch-all-enabled');
  fireEvent.click(toggle);
  assert.equal(view.queryByTestId('account-catch-all-domains'), null);
  fireEvent.click(view.getByRole('button', { name: 'Save changes' }));

  await waitFor(() => assert.equal(saved.length, 1));
  assert.deepEqual(saved[0].catch_all_domains, []);
});
