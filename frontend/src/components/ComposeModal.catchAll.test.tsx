import 'global-jsdom/register';
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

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

const { cleanup, fireEvent, render, waitFor } = await import('@testing-library/react');
const { initI18n } = await import('../i18n.ts');
await initI18n();
const { useStore } = await import('../store/index.ts');
const { api } = await import('../utils/api.ts');
const { default: ComposeModal } = await import('./ComposeModal.tsx');

const original = {
  post: api.post,
  put: api.put,
  saveDraft: api.saveDraft,
  deleteDraft: api.deleteDraft,
  getSendLimits: api.getSendLimits,
  suggestContacts: api.suggestContacts,
  status: api.ai.status,
};

beforeEach(() => {
  localStorage.clear();
  useStore.setState({
    user: { id: 'owner' },
    authEpoch: 7,
    isLocked: false,
    selectedAccountId: 'acc',
    undoSendPreferencesStatus: 'ready',
    undoSendSeconds: 0,
    plaintextEmail: true,
    composing: false,
    composeData: null,
    pendingComposeData: null,
    accounts: [{
      id: 'acc',
      name: 'Catch-all',
      email_address: 'me@example.com',
      catch_all_domains: ['catch.example.com'],
      signature: '',
      aliases: [],
    }],
  });
  api.getSendLimits = async () => ({ transport: 'smtp', limits: {} });
  api.suggestContacts = async () => ({ contacts: [] });
  api.ai.status = async () => ({ enabled: false });
  api.saveDraft = async () => ({ uid: 1, folder: 'Drafts', uidValidity: 1 });
  api.deleteDraft = async () => ({});
  api.put = async () => ({ revision: 1 });
});

afterEach(() => {
  cleanup();
  Object.assign(api, original);
  useStore.setState({ composing: false, composeData: null, pendingComposeData: null });
});

function openDraft() {
  useStore.getState().openCompose({
    accountId: 'acc',
    to: ['recipient@example.test'],
    subject: 'Catch-all payload',
    body: 'Hello',
    bodyIsHtml: false,
  });
}

test('the composer submits the normalized custom catch-all From address', async () => {
  const sent: Array<{ path: string; body: Record<string, unknown> }> = [];
  api.post = async (path: string, body: unknown) => {
    sent.push({ path, body: body as Record<string, unknown> });
    return { rejected: [], sentCopySaved: true, sentFolder: 'Sent' };
  };
  openDraft();
  const view = render(<ComposeModal />);
  const input = await view.findByTestId('compose-from-custom');
  fireEvent.change(input, { target: { value: ' Shop@Catch.example.com ' } });
  fireEvent.click(view.getByTestId('compose-send'));

  await waitFor(() => assert.equal(sent.length, 1));
  assert.equal(sent[0].path, '/mail/send');
  assert.equal(sent[0].body.fromAddress, 'shop@catch.example.com');
  assert.equal(sent[0].body.accountId, 'acc');
  assert.equal(sent[0].body.aliasId, undefined);
});

test('the composer blocks sending an invalid custom catch-all sender', async () => {
  const sent: unknown[] = [];
  api.post = async (path: string, body: unknown) => {
    sent.push({ path, body: body as Record<string, unknown> });
    return { rejected: [], sentCopySaved: true, sentFolder: 'Sent' };
  };
  openDraft();
  const view = render(<ComposeModal />);
  const input = await view.findByTestId('compose-from-custom');
  fireEvent.change(input, { target: { value: 'shop@other.example' } });
  fireEvent.click(view.getByTestId('compose-send'));

  assert.ok(view.getByTestId('compose-from-error'));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(sent, []);
});
