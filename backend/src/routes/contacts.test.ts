import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DbClient, DbQueryResult, DbRow } from '../services/db.js';
import type { ParsedVCard } from '../utils/vcard.js';

type WithTransaction = <T>(callback: (client: DbClient) => Promise<T>) => Promise<T>;
type MockQuery = (text: string, params?: unknown[]) => Promise<DbQueryResult<DbRow>>;

const { query, withTransaction } = vi.hoisted(() => {
  const query = vi.fn<MockQuery>();
  const transactionQuery: DbClient['query'] = async (text, params) => {
    await query(text, params);
    return { rows: [] };
  };
  const withTransaction = vi.fn<WithTransaction>(async callback => callback({ query: transactionQuery }));
  return { query, withTransaction };
});
vi.mock('../services/db.js', () => ({ query, withTransaction }));

const collectionManagement = vi.hoisted(() => ({describe:vi.fn(),remove:vi.fn()}));
vi.mock('../services/addressBookCollectionManagement.js',()=>({
  describeAddressBookDeletion:collectionManagement.describe,
  deleteProviderAddressBook:collectionManagement.remove,
  AddressBookCollectionError:class extends Error {status=403;code='COLLECTION_PROTECTED';},
}));

import express from 'express';
import session from 'express-session';
import contactsRouter from './contacts.js';
import { listeningPort } from '../test/net.js';

const existingVCard = [
  'BEGIN:VCARD',
  'VERSION:3.0',
  'UID:contact-1',
  'FN:Ada',
  'BDAY;TYPE=Birthday:1990-01-02',
  'X-ABDATE;TYPE=Wedding:2020-09-14',
  'ANNIVERSARY;TYPE=Anniversary:2021-05-06',
  'END:VCARD',
].join('\r\n') + '\r\n';

type ContactDateEntry = ParsedVCard['contactDates'][number];

const updatedContact: {
  id: string; uid: string; display_name: string;
  emails: unknown[]; phones: unknown[]; contactDates: ContactDateEntry[];
  birthday: string | null; anniversary: string | null;
} = {
  id: 'contact-1', uid: 'contact-1', display_name: 'Ada',
  emails: [], phones: [], contactDates: [], birthday: null, anniversary: null,
};

function createApp() {
  const app = express();
  app.use(express.json());
  app.use(session({ secret: 'test-session-secret', resave: false, saveUninitialized: true }));
  app.use((req, _res, next) => { req.session.userId = 'user-1'; next(); });
  app.use('/api/contacts', contactsRouter);
  return app;
}

function findQuery(sqlFragment: string): [string, unknown[]] {
  const call = query.mock.calls.find(([sql]) => sql.includes(sqlFragment));
  if (call === undefined || call[1] === undefined) {
    throw new Error(`Expected query containing "${sqlFragment}" with parameters`);
  }
  return [call[0], call[1]];
}

function stringParameter(params: unknown[], index: number): string {
  const value = params[index];
  if (typeof value !== 'string') throw new Error(`Expected string query parameter at index ${index}`);
  return value;
}

function arrangeQuery(contact: ContactDateEntry[], result: typeof updatedContact) {
  query
    .mockResolvedValueOnce({ rows: [{ id: 'user-1' }] })
    .mockResolvedValueOnce({ rows: [{
      id: 'contact-1', uid: 'contact-1', display_name: 'Ada', first_name: null, last_name: null,
      primary_email: null, emails: [], phones: [], organization: null, notes: null,
      birthday: '1990-01-02', anniversary: '2021-05-06', contact_dates: contact,
      title: null, role: null, nickname: null, urls: [], instant_messages: [], categories: [], addresses: [],
      vcard: existingVCard, book_source: 'local', address_book_id: 'book-1',
    }] })
    // The writer is resolved from the book's collection row; a local book has none.
    .mockResolvedValueOnce({ rows: [{ id: 'book-1', source: 'local', collection_id: null, remote_id: null, connection_id: null, source_access: null, user_access: null }] })
    .mockResolvedValueOnce({ rows: [result] })
    .mockResolvedValueOnce({ rows: [] });
}

beforeEach(() => {
  query.mockReset();
  withTransaction.mockClear();
  collectionManagement.describe.mockReset().mockResolvedValue({supported:false,reason:"The provider does not support deleting this address book."});
  collectionManagement.remove.mockReset();
});

describe('the address-book list exposes the write-back switch', () => {
  it('reports the collection id and the capability model’s read-only verdict per book', async () => {
    // A pulled book: the capability model refuses a write until the user opts in, so `read_only` is true —
    // and the `collection_id` is what the interface addresses the opt-in by. Without both, a contacts
    // write-back switch had nothing to offer.
    query.mockResolvedValueOnce({ rows: [{ id: 'user-1' }] });
    query.mockResolvedValueOnce({
      rows: [
        { id: 'book-pulled', name: 'Contacts', source: 'google', visible: true, dav_mode: 'off', contact_count: 3, collection_id: 'collection-1', connection_id: 'connection-1', provider: 'google', account_id: 'account-1', account_email: 'one@example.test', source_access: 'read_write', user_access: 'source' },
        { id: 'book-local', name: 'Personal', source: 'local', visible: true, dav_mode: 'off', contact_count: 1, collection_id: null, source_access: null, user_access: null },
      ],
    });
    const server = createApp().listen(0);
    try {
      const response = await fetch(`http://127.0.0.1:${listeningPort(server)}/api/contacts/address-books?includeDeletionCapabilities=true`);
      expect(response.status).toBe(200);
      const body = await response.json() as { addressBooks: Array<{ id: string; collection_id: string | null; account_id?: string | null; account_email?: string | null; provider?: string | null; read_only: boolean }> };
      expect(body.addressBooks.find(book => book.id === 'book-pulled')).toMatchObject({ collection_id: 'collection-1', provider: 'google', account_id: 'account-1', account_email: 'one@example.test', read_only: true, deletion: {supported:false,reason:expect.any(String)} });
      // A local book has no collection and is writable, so it offers no write-back switch at all.
      expect(body.addressBooks.find(book => book.id === 'book-local')).toMatchObject({ collection_id: null, read_only: false, deletion: {supported:true} });
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });
});

describe('ordinary address book list has no provider IO',()=>{
 it('leaves remote deletion capabilities for the explicit management read',async()=>{
   query.mockResolvedValueOnce({rows:[{id:'user-1'}]}).mockResolvedValueOnce({rows:[{id:'book-1',source:'microsoft'}]});
   const server=createApp().listen(0);
   try {
     const response=await fetch(`http://127.0.0.1:${listeningPort(server)}/api/contacts/address-books`);
     expect(response.status).toBe(200);
     expect(await response.json()).toMatchObject({addressBooks:[{id:'book-1'}]});
     expect(collectionManagement.describe).not.toHaveBeenCalled();
   } finally {await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
 });
});

describe('Contact REST PATCH legacy date synchronization', () => {
  it('clearing birthday removes its legacy labelled date while preserving custom dates', async () => {
    arrangeQuery([
      { label: 'Birthday', value: '1990-01-02' },
      { label: 'Wedding', value: '2020-09-14' },
      { label: 'Anniversary', value: '2021-05-06' },
    ], { ...updatedContact, contactDates: [{ label: 'Wedding', value: '2020-09-14' }] });

    const server = createApp().listen(0);
    const response = await fetch(`http://127.0.0.1:${listeningPort(server)}/api/contacts/contact-1`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ birthday: null }),
    });
    await new Promise(resolve => server.close(resolve));

    expect(response.status).toBe(200);
    const update = findQuery('UPDATE contacts SET');
    expect(update[1][8]).toBeNull();
    expect(JSON.parse(stringParameter(update[1], 10))).toEqual([
      { label: 'Wedding', value: '2020-09-14' },
      { label: 'Anniversary', value: '2021-05-06' },
    ]);
    expect(stringParameter(update[1], 18)).not.toContain('BDAY');
    expect(stringParameter(update[1], 18)).toContain('ANNIVERSARY;TYPE=Anniversary:2021-05-06');
    expect(stringParameter(update[1], 18)).toContain('X-ABDATE;TYPE=Wedding:2020-09-14');
  });

  it('changing anniversary replaces its old legacy labelled date with exactly one new date', async () => {
    arrangeQuery([
      { label: 'Birthday', value: '1990-01-02' },
      { label: 'Anniversary', value: '2021-05-06' },
    ], { ...updatedContact, birthday: '1990-01-02', anniversary: '2022-06-07', contactDates: [
      { label: 'Birthday', value: '1990-01-02' }, { label: 'Anniversary', value: '2022-06-07' },
    ] });

    const server = createApp().listen(0);
    const response = await fetch(`http://127.0.0.1:${listeningPort(server)}/api/contacts/contact-1`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ anniversary: '2022-06-07' }),
    });
    await new Promise(resolve => server.close(resolve));

    expect(response.status).toBe(200);
    const update = findQuery('UPDATE contacts SET');
    const dates = JSON.parse(stringParameter(update[1], 10));
    expect(dates).toEqual([
      { label: 'Birthday', value: '1990-01-02' },
      { label: 'Anniversary', value: '2022-06-07' },
    ]);
    expect(stringParameter(update[1], 18).match(/ANNIVERSARY/g)).toHaveLength(1);
    expect(stringParameter(update[1], 18)).toContain('ANNIVERSARY;TYPE=Anniversary:2022-06-07');
    expect(stringParameter(update[1], 18)).not.toContain('2021-05-06');
  });

  it('keeps explicitly supplied contactDates authoritative when legacy fields are also supplied', async () => {
    arrangeQuery([{ label: 'Birthday', value: '1990-01-02' }], {
      ...updatedContact, birthday: '1990-01-02', contactDates: [{ label: 'Birthday', value: '1990-01-02' }],
    });

    const server = createApp().listen(0);
    const response = await fetch(`http://127.0.0.1:${listeningPort(server)}/api/contacts/contact-1`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ birthday: '1991-01-02', contactDates: [{ label: 'Birthday', value: '1990-01-02' }] }),
    });
    await new Promise(resolve => server.close(resolve));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ birthday: '1990-01-02' });
    const update = findQuery('UPDATE contacts SET');
    expect(update[1][8]).toBe('1990-01-02');
    expect(JSON.parse(stringParameter(update[1], 10))).toEqual([{ label: 'Birthday', value: '1990-01-02' }]);
    expect(stringParameter(update[1], 18).match(/BDAY/g)).toHaveLength(1);
    expect(stringParameter(update[1], 18)).toContain('BDAY;TYPE=Birthday:1990-01-02');
    expect(stringParameter(update[1], 18)).not.toContain('1991-01-02');
  });

  it('preserves a yearless birthday through REST editing without writing a fake SQL date', async () => {
    const dates = [{ label: 'Birthday', value: '--02-29' }];
    arrangeQuery(dates, { ...updatedContact, birthday: null, contactDates: dates });
    const server = createApp().listen(0);
    const response = await fetch(`http://127.0.0.1:${listeningPort(server)}/api/contacts/contact-1`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ contactDates: dates }),
    });
    await new Promise(resolve => server.close(resolve));
    expect(response.status).toBe(200);
    const update = findQuery('UPDATE contacts SET');
    expect(update[1][8]).toBeNull();
    expect(JSON.parse(stringParameter(update[1], 10))).toEqual(dates);
    expect(stringParameter(update[1], 18)).toContain('BDAY;TYPE=Birthday:--02-29');
  });

  it('clears the legacy anniversary when authoritative contactDates omits it', async () => {
    arrangeQuery([
      { label: 'Anniversary', value: '2021-05-06' },
      { label: 'Wedding', value: '2020-09-14' },
    ], { ...updatedContact, anniversary: null, contactDates: [{ label: 'Wedding', value: '2020-09-14' }] });

    const server = createApp().listen(0);
    const response = await fetch(`http://127.0.0.1:${listeningPort(server)}/api/contacts/contact-1`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ anniversary: '2022-06-07', contactDates: [{ label: 'Wedding', value: '2020-09-14' }] }),
    });
    await new Promise(resolve => server.close(resolve));

    expect(response.status).toBe(200);
    const update = findQuery('UPDATE contacts SET');
    expect(update[1][9]).toBeNull();
    expect(JSON.parse(stringParameter(update[1], 10))).toEqual([{ label: 'Wedding', value: '2020-09-14' }]);
    expect(stringParameter(update[1], 18)).not.toContain('ANNIVERSARY');
  });
});

describe('Contact REST labelled date validation', () => {
  it.each([
    ['Family\r\nX-Evil: injected'],
    ['Family"Other'],
  ])('rejects unsafe labelled dates on POST before any write query: %s', async label => {
    query.mockResolvedValueOnce({ rows: [{ id: 'user-1' }] });
    const server = createApp().listen(0);
    const response = await fetch(`http://127.0.0.1:${listeningPort(server)}/api/contacts`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ displayName: 'Ada', contactDates: [{ label, value: '2020-09-14' }] }),
    });
    await new Promise(resolve => server.close(resolve));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'contactDates must be an array of safe labelled YYYY-MM-DD or --MM-DD dates' });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0]).toContain('SELECT id FROM users');
  });

  it.each([
    ['Family\r\nX-Evil: injected'],
    ['Family"Other'],
  ])('rejects unsafe labelled dates on PATCH before loading or writing: %s', async label => {
    query.mockResolvedValueOnce({ rows: [{ id: 'user-1' }] });
    const server = createApp().listen(0);
    const response = await fetch(`http://127.0.0.1:${listeningPort(server)}/api/contacts/contact-1`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contactDates: [{ label, value: '2020-09-14' }] }),
    });
    await new Promise(resolve => server.close(resolve));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'contactDates must be an array of safe labelled YYYY-MM-DD or --MM-DD dates' });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0]).toContain('SELECT id FROM users');
  });

  it('stores colon and semicolon labels exactly once and serializes them losslessly', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'user-1' }] })
      .mockResolvedValueOnce({ rows: [{ id: 'book-1' }] })
      .mockResolvedValueOnce({ rows: [{ ...updatedContact, contactDates: [
        { label: 'Family:Other', value: '2020-09-14' },
        { label: 'Family;Other', value: '2021-05-06' },
      ] }] })
      .mockResolvedValueOnce({ rows: [] });
    const server = createApp().listen(0);
    const response = await fetch(`http://127.0.0.1:${listeningPort(server)}/api/contacts`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ displayName: 'Ada', contactDates: [
        { label: 'Family:Other', value: '2020-09-14' },
        { label: 'Family;Other', value: '2021-05-06' },
        { label: 'Family:Other', value: '2020-09-14' },
      ] }),
    });
    await new Promise(resolve => server.close(resolve));

    expect(response.status).toBe(201);
    const insert = findQuery('INSERT INTO contacts');
    expect(JSON.parse(stringParameter(insert[1], 15))).toEqual([
      { label: 'Family:Other', value: '2020-09-14' },
      { label: 'Family;Other', value: '2021-05-06' },
    ]);
    expect(stringParameter(insert[1], 3)).toContain('X-ABDATE;TYPE="Family:Other":2020-09-14');
    expect(stringParameter(insert[1], 3)).toContain('X-ABDATE;TYPE="Family;Other":2021-05-06');
  });
});

describe('Google CSV import persistence', () => {
  it('persists normalized rich fields and every non-empty source column', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'user-1' }] })
      .mockResolvedValueOnce({ rows: [{ id: 'book-1', source: 'local', visible: true }] })
      .mockResolvedValueOnce({ rows: [] });
    const csv = [
      'First Name,Last Name,Nickname,Organization Name,Organization Title,Organization Department,Birthday,Event 1 - Label,Event 1 - Value,Address 1 - Label,Address 1 - Street,Address 1 - City,Website 1 - Label,Website 1 - Value,Labels,Custom Field 1 - Label,Custom Field 1 - Value',
      'Ada,Lovelace,Ada,Analytical Society,Mathematician,Research,1815-12-10,Anniversary,1835-01-01,Home,St James Square,London,Portfolio,https://example.test,Friends ::: VIP,Legacy ID,42',
    ].join('\n');
    const server = createApp().listen(0);
    const response = await fetch(`http://127.0.0.1:${listeningPort(server)}/api/contacts/address-books/book-1/import/google-csv`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ csv }),
    });
    await new Promise(resolve => server.close(resolve));

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ imported: 1 });
    const insert = findQuery('INSERT INTO contacts');
    expect(insert[0]).toContain('google_fields');
    expect(JSON.parse(stringParameter(insert[1], 15))).toEqual([
      { label: 'Birthday', value: '1815-12-10' }, { label: 'Anniversary', value: '1835-01-01' },
    ]);
    expect(JSON.parse(stringParameter(insert[1], 19))).toEqual([{ value: 'https://example.test', type: 'portfolio' }]);
    expect(JSON.parse(stringParameter(insert[1], 20))).toEqual([]);
    expect(JSON.parse(stringParameter(insert[1], 22))).toEqual([{ type: 'home', pobox: '', extended: '', street: 'St James Square', locality: 'London', region: '', postalCode: '', country: '' }]);
    expect(JSON.parse(stringParameter(insert[1], 23))).toMatchObject({ 'Custom Field 1 - Label': 'Legacy ID', 'Custom Field 1 - Value': '42' });
  });
});

describe('an address book written by a source requires explicit provider deletion', () => {
  // A provider collection must never be removed by the unconfirmed local-delete path.
  for (const source of ['google', 'microsoft', 'carddav']) {
    it(`refuses to delete a ${source} book without confirmation, deleting nothing`, async () => {
      query.mockReset();
      query
        .mockResolvedValueOnce({ rows: [{ id: 'user-1' }] })
        .mockResolvedValueOnce({ rows: [{ id: '22222222-2222-4222-8222-222222222222', name: 'Imported', source }] });

      const server = createApp().listen(0);
      const response = await fetch(`http://127.0.0.1:${listeningPort(server)}/api/contacts/address-books/22222222-2222-4222-8222-222222222222`, { method: 'DELETE' });
      await new Promise(resolve => server.close(resolve));

      expect(response.status).toBe(400);
      expect(query.mock.calls.some(([sql]) => String(sql).includes('DELETE FROM address_books'))).toBe(false);
    });
  }

  it('still deletes a local book when another local book remains', async () => {
    query.mockReset();
    query
      .mockResolvedValueOnce({ rows: [{ id: 'user-1' }] })
      .mockResolvedValueOnce({ rows: [{ id: '22222222-2222-4222-8222-222222222222', name: 'Personal', source: 'local' }] })
      .mockResolvedValueOnce({ rows: [{ count: 2 }] })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 });

    const server = createApp().listen(0);
    const response = await fetch(`http://127.0.0.1:${listeningPort(server)}/api/contacts/address-books/22222222-2222-4222-8222-222222222222`, { method: 'DELETE' });
    await new Promise(resolve => server.close(resolve));

    expect(response.status).toBe(204);
    expect(query.mock.calls.some(([sql]) => String(sql).includes('DELETE FROM address_books'))).toBe(true);
  });
});

describe('Address book DAV sharing (dav_mode)', () => {
  it('stores a DAV mode on a local address book', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'user-1' }] })
      .mockResolvedValueOnce({ rows: [{ id: 'book-1', name: 'Personal', source: 'local', visible: true }] })
      .mockResolvedValueOnce({ rows: [{ id: 'book-1', name: 'Personal', source: 'local', visible: true, dav_mode: 'read_only' }] });

    const server = createApp().listen(0);
    const response = await fetch(`http://127.0.0.1:${listeningPort(server)}/api/contacts/address-books/book-1`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ davMode: 'read_only' }),
    });
    await new Promise(resolve => server.close(resolve));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ dav_mode: 'read_only' });
    const update = findQuery('UPDATE address_books SET');
    expect(update[0]).toContain('dav_mode = COALESCE($3, dav_mode)');
    expect(stringParameter(update[1], 2)).toBe('read_only');
  });

  it('stores a DAV mode on a provider address book and syncs integration_collections', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'user-1' }] })
      .mockResolvedValueOnce({ rows: [{ id: 'book-google' }] })
      .mockResolvedValueOnce({ rows: [{ id: 'book-google', name: 'Google Contacts', source: 'google', visible: true, dav_mode: 'read_write' }] })
      .mockResolvedValueOnce({ rows: [] });

    const server = createApp().listen(0);
    const response = await fetch(`http://127.0.0.1:${listeningPort(server)}/api/contacts/address-books/book-google`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ davMode: 'read_write' }),
    });
    await new Promise(resolve => server.close(resolve));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ dav_mode: 'read_write' });
    const updateCollection = findQuery('UPDATE integration_collections SET dav_mode');
    expect(updateCollection[1]).toEqual(['read_write', 'book-google', 'user-1']);
  });

  it('rejects an unknown DAV mode before touching the book', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: 'user-1' }] });
    const server = createApp().listen(0);
    const response = await fetch(`http://127.0.0.1:${listeningPort(server)}/api/contacts/address-books/book-1`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ davMode: 'shared' }),
    });
    await new Promise(resolve => server.close(resolve));

    expect(response.status).toBe(400);
    expect(query.mock.calls.some(([sql]) => sql.includes('UPDATE address_books'))).toBe(false);
  });
});

describe('a contact whose book is written by a source refuses REST edits', () => {
  // The REST counterpart of the DAV rule pinned in davVisibility: the source is the
  // writer, so a local edit would be an apparent change the next sync discards. The
  // guard covers every non-local source, not only CardDAV, and that is what is pinned
  // here — including the original CardDAV behaviour it generalised.
  const contactRow = (bookSource: string) => ({
    id: 'contact-1', uid: 'contact-1', display_name: 'Ada', first_name: null, last_name: null,
    primary_email: null, emails: [], phones: [], organization: null, notes: null,
    birthday: null, anniversary: null, contact_dates: [],
    title: null, role: null, nickname: null, urls: [], instant_messages: [], categories: [], addresses: [],
    vcard: existingVCard, book_source: bookSource, address_book_id: 'book-1',
  });

  for (const source of ['carddav', 'google', 'microsoft']) {
    it(`refuses to edit a contact from a ${source} book, writing nothing`, async () => {
      query
        .mockResolvedValueOnce({ rows: [{ id: 'user-1' }] })
        .mockResolvedValueOnce({ rows: [contactRow(source)] })
        // A provider book the user has not enabled for write-back stays read-only, whichever source it is.
        .mockResolvedValueOnce({ rows: [{
          id: 'book-1', source, collection_id: 'collection-1', remote_id: 'contacts',
          connection_id: 'connection-1', source_access: 'read_write', user_access: 'source',
        }] })
        // The shared resolver refused, so the Google resolver is asked whether this is a write-enabled
        // Google book; it is not (its own query returns nothing here), and the refusal stands.
        .mockResolvedValue({ rows: [] });

      const server = createApp().listen(0);
      const response = await fetch(`http://127.0.0.1:${listeningPort(server)}/api/contacts/contact-1`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ displayName: 'Changed' }),
      });
      await new Promise(resolve => server.close(resolve));

      expect(response.status).toBe(403);
      expect(query.mock.calls.some(([sql]) => String(sql).includes('UPDATE contacts SET'))).toBe(false);
    });
  }

  for (const source of ['carddav', 'google', 'microsoft']) {
    it(`refuses to delete a contact from a ${source} book, deleting nothing`, async () => {
      query.mockReset();
      // `requireAuth` performs the session lookup first, so the source row is second.
      query
        .mockResolvedValueOnce({ rows: [{ id: 'user-1' }] })
        .mockResolvedValueOnce({ rows: [{ address_book_id: 'book-1' }] })
        .mockResolvedValueOnce({ rows: [{
          id: 'book-1', source, collection_id: 'collection-1', remote_id: 'contacts',
          connection_id: 'connection-1', source_access: 'read_write', user_access: 'source',
        }] })
        // As above: the Google resolver's own lookup finds no write-enabled Google book.
        .mockResolvedValue({ rows: [] });

      const server = createApp().listen(0);
      const response = await fetch(`http://127.0.0.1:${listeningPort(server)}/api/contacts/contact-1`, { method: 'DELETE' });
      await new Promise(resolve => server.close(resolve));

      expect(response.status).toBe(403);
      expect(query.mock.calls.some(([sql]) => String(sql).includes('DELETE FROM contacts'))).toBe(false);
    });
  }

  it('still allows editing a contact in a local book', async () => {
    // The mirror image: the guard must not become a blanket refusal.
    arrangeQuery([], updatedContact);
    const server = createApp().listen(0);
    const response = await fetch(`http://127.0.0.1:${listeningPort(server)}/api/contacts/contact-1`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ displayName: 'Ada' }),
    });
    await new Promise(resolve => server.close(resolve));
    expect(response.status).toBe(200);
  });
});

describe('the read-only flag comes from the capability model, for every provider', () => {
  // The list and the single-contact read used to infer editability from one
  // adapter's source value (`ab.source = 'carddav'`), so a Google or Microsoft
  // book looked editable in the interface while the server refused the write.
  for (const [source, expected] of [['local', false], ['carddav', true], ['google', true], ['microsoft', true], ['ical_url', true]] as const) {
    it(`reports read_only=${expected} for a ${source} address book in the list`, async () => {
      query
        .mockResolvedValueOnce({ rows: [{ id: 'user-1' }] })
        .mockResolvedValueOnce({ rows: [{ id: 'contact-1', display_name: 'Ada', book_source: source }] })
        .mockResolvedValueOnce({ rows: [{ count: '1' }] });
      const server = createApp().listen(0);
      const response = await fetch(`http://127.0.0.1:${listeningPort(server)}/api/contacts`);
      await new Promise(resolve => server.close(resolve));

      expect(response.status).toBe(200);
      const payload = await response.json() as { contacts: Array<{ read_only: boolean; book_source: string }> };
      expect(payload.contacts[0].read_only).toBe(expected);
      // The origin is still reported, so the interface can explain who owns it.
      expect(payload.contacts[0].book_source).toBe(source);
    });
  }

  it('reports read_only on a single contact read too', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'user-1' }] })
      .mockResolvedValueOnce({ rows: [{ id: 'contact-1', display_name: 'Ada', book_source: 'google', vcard: null }] });
    const server = createApp().listen(0);
    const response = await fetch(`http://127.0.0.1:${listeningPort(server)}/api/contacts/contact-1`);
    await new Promise(resolve => server.close(resolve));

    expect(response.status).toBe(200);
    expect((await response.json() as { read_only: boolean }).read_only).toBe(true);
  });
});

describe('native address book deletion routing',()=>{
 async function requestDeletion(body:unknown,source:string|null='microsoft',nativeReceipt=true) {
   query.mockResolvedValueOnce({rows:[{id:'user-1'}]}).mockResolvedValueOnce({rows:source?[{source,name:'Work'}]:[]});
   if (!source) query.mockResolvedValueOnce({rows:[]}).mockResolvedValueOnce({rows:nativeReceipt?[{id:'op'}]:[]});
   const server=createApp().listen(0);
   try {
     const response=await fetch(`http://127.0.0.1:${listeningPort(server)}/api/contacts/address-books/22222222-2222-4222-8222-222222222222`,{method:'DELETE',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
     return {status:response.status,body:await response.json()};
   } finally {await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
 }
 it('dispatches confirmed native deletion with session ownership and explicit intent',async()=>{
   collectionManagement.remove.mockResolvedValue({status:'confirmed',operationId:'op',replayed:false});
   const result=await requestDeletion({confirmName:'Work',idempotencyKey:'delete-key',userId:'foreign',connectionId:'untrusted'});
   expect(result).toMatchObject({status:200,body:{state:'confirmed',operationId:'op'}});
   expect(collectionManagement.remove).toHaveBeenCalledWith({userId:'user-1',addressBookId:'22222222-2222-4222-8222-222222222222',confirmName:'Work',idempotencyKey:'delete-key'});
   expect(query.mock.calls.some(([sql])=>sql.includes('DELETE FROM address_books'))).toBe(false);
 });
 it('preserves local data and exposes ambiguous provider outcomes',async()=>{
   collectionManagement.remove.mockResolvedValue({status:'outcome_unknown',operationId:'op',replayed:false,code:'MUTATION_OUTCOME_UNKNOWN'});
   const result=await requestDeletion({confirmName:'Work',idempotencyKey:'delete-key'});
   expect(result).toMatchObject({status:502,body:{state:'outcome_unknown',code:'MUTATION_OUTCOME_UNKNOWN'}});
   expect(query.mock.calls.some(([sql])=>sql.includes('DELETE FROM address_books'))).toBe(false);
 });
 it('allows the service to replay the same durable intent after projection removal',async()=>{
   collectionManagement.remove.mockResolvedValue({status:'confirmed',operationId:'op',replayed:true});
   expect(await requestDeletion({confirmName:'Work',idempotencyKey:'delete-key'},null)).toMatchObject({status:200,body:{replayed:true}});
 });
 it('does not send missing books without an owned matching receipt to native deletion',async()=>{
   expect(await requestDeletion({confirmName:'Work',idempotencyKey:'delete-key'},null,false)).toMatchObject({status:404});
   expect(collectionManagement.remove).not.toHaveBeenCalled();
   expect(query.mock.calls.some(([sql])=>sql.includes('DELETE FROM address_books'))).toBe(false);
   const receiptLookup = query.mock.calls.find(([sql])=>sql.includes('FROM provider_operations'));
   expect(receiptLookup?.[0]).toContain("payload->>'confirmName'=$4");
   expect(receiptLookup?.[1]).toEqual(['user-1','22222222-2222-4222-8222-222222222222','delete-key','Work']);
 });
 it('rejects a blank idempotency key before provider IO',async()=>{
   expect(await requestDeletion({confirmName:'Work',idempotencyKey:' '})).toMatchObject({status:400});
   expect(collectionManagement.remove).not.toHaveBeenCalled();
 });
});

describe('contact list paging', () => {
  const listRow = (id: string) => ({ id, uid: id, book_source: 'local', book_source_access: null, book_user_access: null });

  it('returns hasMore from the extra row and the exact total for the first page', async () => {
    query.mockImplementation(async sql => {
      if (sql.includes('FROM users')) return { rows: [{ id: 'user-1' }] };
      if (sql.includes('SELECT COUNT(*) FROM contacts c')) return { rows: [{ count: '7' }] };
      if (sql.includes('FROM contacts c') && sql.includes('ORDER BY')) return { rows: [listRow('1'), listRow('2'), listRow('3')] };
      throw new Error(`Unexpected query: ${sql}`);
    });
    const server = createApp().listen(0);
    try {
      const response = await fetch(`http://127.0.0.1:${listeningPort(server)}/api/contacts?limit=2`);
      expect(response.status).toBe(200);
      const body = await response.json() as { contacts: Array<{ id: string }>; total?: number; hasMore: boolean };
      // The third row only proves there is another page; it is not returned.
      expect(body.contacts.map(contact => contact.id)).toEqual(['1', '2']);
      expect(body.total).toBe(7);
      expect(body.hasMore).toBe(true);
      const listCall = query.mock.calls.find(([sql]) => sql.includes('ORDER BY'));
      const listParams = listCall?.[1] ?? [];
      expect(listParams[listParams.length - 2]).toBe(3);
      expect(listParams[listParams.length - 1]).toBe(0);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('does not repeat the count on later pages and reports the last page', async () => {
    query.mockImplementation(async sql => {
      if (sql.includes('FROM users')) return { rows: [{ id: 'user-1' }] };
      if (sql.includes('FROM contacts c') && sql.includes('ORDER BY')) return { rows: [listRow('3')] };
      throw new Error(`Later pages must not run this query: ${sql}`);
    });
    const server = createApp().listen(0);
    try {
      const response = await fetch(`http://127.0.0.1:${listeningPort(server)}/api/contacts?limit=2&offset=2`);
      expect(response.status).toBe(200);
      const body = await response.json() as { contacts: Array<{ id: string }>; total?: number; hasMore: boolean };
      expect(body.contacts.map(contact => contact.id)).toEqual(['3']);
      expect(body.total).toBeUndefined();
      expect(body.hasMore).toBe(false);
      expect(query.mock.calls.some(([sql]) => sql.includes('SELECT COUNT(*) FROM contacts c'))).toBe(false);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });
});
