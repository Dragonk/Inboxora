import 'global-jsdom/register';
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

// Component stylesheets are irrelevant here and Node cannot import `.css`, so a
// test-only loader stubs them and the real ContactsPage can be rendered.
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

const { cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react');
await import('../i18n.ts');
const { useStore } = await import('../store/index.ts');
const { api } = await import('../utils/api.ts');
const { default: ContactsPage } = await import('./ContactsPage.tsx');

const originals = {
  list: api.addressBooks.list,
  google: api.googleContacts.status,
  microsoft: api.microsoftContacts.status,
  dav: api.carddav.status,
  presentation: api.contactPresentation.get,
  getContacts: api.getContacts,
  getContact: api.getContact,
};

const calls: Record<string, number> = {};
const bump = (key: string) => { calls[key] = (calls[key] ?? 0) + 1; };

function plainContacts(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `c${index}`,
    display_name: `Contact ${index}`,
    primary_email: `c${index}@example.com`,
    address_book_id: 'b1',
  }));
}

beforeEach(() => {
  for (const key of Object.keys(calls)) delete calls[key];
  localStorage.clear();
  useStore.setState({ showContacts: true, authEpoch: 0, user: { id: 'user-1', username: 'alice' }, fontSize: 100, accounts: [] });
  api.addressBooks.list = async () => {
    bump('list');
    return { addressBooks: [{ id: 'b1', name: 'Personal', source: 'local', visible: true }] };
  };
  api.googleContacts.status = async () => { bump('google'); return { configured: true, connected: true, books: [] }; };
  api.microsoftContacts.status = async () => { bump('microsoft'); return { configured: false, books: [] }; };
  api.carddav.status = async () => { bump('dav'); return { connected: false }; };
  api.contactPresentation.get = async () => { bump('presentation'); return ({ selectedIds: null, collapsedSourceIds: [] }); };
  api.getContacts = async () => { bump('contacts'); return ({ contacts: plainContacts(500), total: 500 }); };
  api.getContact = async (id: string) => ({ id, display_name: `Full ${id}`, primary_email: `${id}@example.com` });
});

afterEach(() => {
  cleanup();
  api.addressBooks.list = originals.list;
  api.googleContacts.status = originals.google;
  api.microsoftContacts.status = originals.microsoft;
  api.carddav.status = originals.dav;
  api.contactPresentation.get = originals.presentation;
  api.getContacts = originals.getContacts;
  api.getContact = originals.getContact;
});

async function renderPage() {
  const result = render(<ContactsPage />);
  await waitFor(() => assert.ok(document.querySelector('[data-contact-id]')));
  return result;
}

function scrollTo(element: HTMLElement, top: number) {
  Object.defineProperty(element, 'scrollTop', { configurable: true, value: top });
  fireEvent.scroll(element);
}

test('a large contact list mounts only the rows around the viewport', async () => {
  await renderPage();
  const mounted = document.querySelectorAll('[data-contact-id]').length;
  assert.ok(mounted > 0, 'rows are mounted');
  assert.ok(mounted <= 20, `expected a bounded window, mounted ${mounted}`);

  // Scrolling far down mounts later rows and releases the first ones.
  scrollTo(screen.getByTestId('contacts-list-scroll'), 5000);
  await waitFor(() => assert.ok(document.querySelector('[data-contact-id="c70"]')));
  assert.equal(document.querySelector('[data-contact-id="c0"]'), null);
  assert.ok(document.querySelectorAll('[data-contact-id]').length <= 24);
});

test('typing in search does not re-render rows whose data did not change', async () => {
  const reads = { count: 0 };
  const contacts = Array.from({ length: 200 }, (_, index) => {
    const contact: Record<string, unknown> = { id: `c${index}`, primary_email: `c${index}@example.com`, address_book_id: 'b1' };
    Object.defineProperty(contact, 'display_name', {
      enumerable: true, configurable: true,
      get() { reads.count += 1; return `Contact ${index}`; },
    });
    return contact;
  });
  api.getContacts = async () => { bump('contacts'); return ({ contacts, total: contacts.length }); };

  await renderPage();
  const before = reads.count;
  assert.ok(before > 0, 'the probe observed the initial render');

  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'alice' } });
  assert.equal(reads.count, before, 'a keystroke must not re-render unchanged rows');

  // The probe does catch a real re-render: selecting a row changes its props.
  fireEvent.click(document.querySelector('[data-contact-id="c0"]') as HTMLElement);
  await waitFor(() => assert.equal(document.querySelector('[data-contact-id="c0"]')?.getAttribute('aria-pressed'), 'true'));
  assert.ok(reads.count > before, 'a changed row is re-rendered');
});

test('book change bursts refresh the list once and never refetch provider status', async () => {
  await renderPage();
  const list = calls.list;
  const google = calls.google;
  const microsoft = calls.microsoft;
  const dav = calls.dav;

  window.dispatchEvent(new window.Event('inboxora:contact-books-changed'));
  window.dispatchEvent(new window.Event('inboxora:contact-books-changed'));

  await waitFor(() => assert.equal(calls.list, list + 1));
  // Give a second (uncoalesced) timer the chance to fire before asserting.
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(calls.list, list + 1);
  assert.equal(calls.google, google);
  assert.equal(calls.microsoft, microsoft);
  assert.equal(calls.dav, dav);
});
