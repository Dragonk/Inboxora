import crypto from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type QueryResult = { rows: Record<string, unknown>[] };
type QueryParameter = unknown;
type Query = (sql: string, params: QueryParameter[]) => Promise<QueryResult>;
type AddressBook = { url: string; displayName: string };
type AddressBookCard = { href: string; vcard: string; etag?: string | null };
type ConnectionPolicy = { allowPrivateHosts: boolean };

const { query, transactionQuery, discoverAddressBooks, fetchAddressBookCards, discoverDavWriteAccess, getConnectionPolicy } = vi.hoisted(() => ({
  query: vi.fn<Query>(),
  transactionQuery: vi.fn<Query>(),
  discoverAddressBooks: vi.fn<(input: { serverUrl: string; username: string; password: string; allowPrivate: boolean }) => Promise<AddressBook[]>>(),
  fetchAddressBookCards: vi.fn<() => Promise<AddressBookCard[]>>(),
  discoverDavWriteAccess: vi.fn<() => Promise<'read_write' | 'read_only' | null>>(),
  getConnectionPolicy: vi.fn<() => Promise<ConnectionPolicy>>(),
}));
vi.mock('./db.js', () => ({
  query,
  // DAV-04: the pull's delete/upsert/merge/token phase runs in one transaction. The transaction client is a
  // separate mock, so a case can prove those statements went through it rather than through the pool.
  withTransaction: async (fn: (client: { query: Query }) => unknown) => fn({ query: transactionQuery }),
}));
vi.mock('./carddavClient.js', () => ({
  discoverAddressBookSnapshot: async (input: { serverUrl: string; username: string; password: string; allowPrivate: boolean }) => {
    const collections = await discoverAddressBooks(input);
    return { homeUrl: new URL('/books/', input.serverUrl).href,
      collections, resourceUrls: collections.map(book => book.url) };
  }, fetchAddressBookCards, discoverDavWriteAccess,
}));
vi.mock('./davCollectionLifecycle.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./davCollectionLifecycle.js')>();
  return { ...actual,
    captureDavSourceFence: async () => 'fence-1',
    withDavSourceProjection: async (_user: string, _kind: string, _source: string, _generation: string, fn: (client: { query: Query }) => unknown) => fn({ query: transactionQuery }),
    isDavCollectionBlocked: async () => false,
    canRetireDavCollection: async () => true,
  };
});
vi.mock('./connectionPolicy.js', () => ({ getConnectionPolicy }));
vi.mock('./encryption.js', () => ({ decrypt: (value: string) => value, encrypt: (value: string) => `enc:v1:${value}` }));
// Spy on the vCard parser while keeping its real output: an unchanged card must
// be recognized from its stored hash/ETag before it is parsed again.
vi.mock('../utils/vcard.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../utils/vcard.js')>();
  return { ...actual, parseVCard: vi.fn(actual.parseVCard) };
});

import { parseVCard } from '../utils/vcard.js';
import { parseCardavLeaseGeneration, scheduleCardavUser, startCardavScheduler, stopCardavUser, stopCardavUserSources, syncUser } from './carddavSync.js';

const appleCard = 'BEGIN:VCARD\r\nVERSION:3.0\r\nUID:apple-1\r\nFN:Apple Contact\r\nPHOTO;TYPE=JPEG:YWJj\r\nX-ABDATE;TYPE=Wedding:2020-09-14\r\nX-ABDATE;TYPE=Wedding:20200914\r\nEND:VCARD\r\n';
const androidCard = 'BEGIN:VCARD\r\nVERSION:3.0\r\nUID:android-1\r\nFN:Android Contact\r\nX-ANDROID-CUSTOM:vnd.android.cursor.item/contact_event;2019-10-19;0;Rencontre;\r\nEND:VCARD\r\n';
const appleMergeCard = appleCard.replace('FN:Apple Contact\r\n', 'FN:Apple Contact\r\nEMAIL:duplicate@example.com\r\nBDAY:1990-01-02\r\nANNIVERSARY:2020-09-14\r\n');
const androidMergeCard = androidCard.replace('FN:Android Contact\r\n', 'FN:Android Contact\r\nEMAIL:duplicate@example.com\r\nBDAY:1991-02-03\r\nANNIVERSARY:2021-10-19\r\n');
const invalidBirthdayCard = 'BEGIN:VCARD\r\nVERSION:3.0\r\nUID:invalid-birthday\r\nFN:Invalid Birthday\r\nBDAY:2020-02-30\r\nEND:VCARD\r\n';
const invalidAndroidDateCard = 'BEGIN:VCARD\r\nVERSION:3.0\r\nUID:invalid-android-date\r\nFN:Invalid Android Date\r\nX-ANDROID-CUSTOM:vnd.android.cursor.item/contact_event;2024-04-31;0;Meeting;\r\nEND:VCARD\r\n';

describe('CardDAV lease generation parsing', () => {
  it('preserves a PostgreSQL BIGINT string above JavaScript’s safe integer range', () => {
    expect(parseCardavLeaseGeneration('9007199254740993')).toBe('9007199254740993');
    expect(parseCardavLeaseGeneration(9007199254740992)).toBeNull();
    expect(parseCardavLeaseGeneration('0')).toBeNull();
    expect(parseCardavLeaseGeneration('1.5')).toBeNull();
  });
});

function parseJsonParameter(value: QueryParameter): unknown {
  if (typeof value !== 'string') throw new Error('Expected a JSON query parameter');
  return JSON.parse(value);
}

function configureQueries(handler: Query) {
  query.mockImplementation(handler);
  transactionQuery.mockImplementation(handler);
}

function configureSync(options: { storedLinks?: Array<Record<string, unknown>> } = {}) {
  const handler = async (sql: string, params?: unknown[]) => {
    if (sql.includes('SELECT config FROM user_integrations')) return { rows: [{ config: { serverUrl: 'https://dav.example', username: 'user', password: 'password' } }] };
    if (sql.includes('INSERT INTO carddav_source_sync_leases')) return { rows: [{ generation: 1 }] };
    if (sql.includes('SELECT 1 AS ok') && sql.includes('carddav_source_sync_leases')) return { rows: [{ ok: 1 }] };
    if (sql.includes('SELECT id FROM address_books')) return { rows: [{ id: 'book-1' }] };
    // The external-collection link (P02/P10): the helper asks for the source connection and then for the
    // collection, and a real database returns the new ids.
    if (sql.includes('INSERT INTO source_connections')) return { rows: [{ id: 'source-conn-1' }] };
    if (sql.includes('INSERT INTO integration_collections')) return { rows: [{ id: 'collection-1' }] };
    // Stored link identity per card href, for the unchanged-card fast path.
    if (sql.includes('FROM remote_object_links')) return { rows: options.storedLinks ?? [] };
    // The contact upsert returns the rows it wrote, staged as parallel arrays. The uid array is the
    // third parameter, so the id is stable per card and an assertion can name it.
    if (sql.includes('INSERT INTO contacts')) {
      const uids = Array.isArray(params?.[2]) ? params[2] as string[] : [];
      return { rows: uids.map(uid => ({ id: `contact-${uid}`, uid })) };
    }
    return { rows: [] };
  };
  configureQueries(handler);
  // The transaction client sees the same database (DAV-04).
  transactionQuery.mockImplementation(handler);
  getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: false });
  discoverDavWriteAccess.mockResolvedValue(null);
  discoverAddressBooks.mockResolvedValue([{ url: 'https://dav.example/contacts', displayName: 'Contacts' }]);
  fetchAddressBookCards.mockResolvedValue([
    { href: '/apple.vcf', vcard: appleCard, etag: '"etag-apple"' },
    { href: '/android.vcf', vcard: androidCard, etag: '"etag-android"' },
  ]);
}

describe('remote CardDAV contact-date persistence', () => {
  beforeEach(() => {
    query.mockReset(); transactionQuery.mockReset();
    discoverAddressBooks.mockReset(); fetchAddressBookCards.mockReset(); getConnectionPolicy.mockReset();
    configureSync();
  });

  it('applies the whole pull through one transaction', async () => {
    // DAV-04: the delete of rows the snapshot no longer lists, the upserts, the merges and the new sync token
    // used to run as separate statements, so a failure halfway left the book missing rows until the next
    // successful pass. They are now issued through one transaction client.
    await expect(syncUser('user-1')).resolves.toMatchObject({ ok: true });

    const inTransaction = transactionQuery.mock.calls.map(([sql]) => String(sql));
    expect(inTransaction.some(sql => sql.includes('DELETE FROM contacts'))).toBe(true);
    expect(inTransaction.some(sql => sql.includes('INSERT INTO contacts'))).toBe(true);
    expect(inTransaction.some(sql => sql.includes('UPDATE address_books SET sync_token'))).toBe(true);

    // None of the apply statements ran outside it.
    const outside = query.mock.calls.map(([sql]) => String(sql));
    expect(outside.some(sql => sql.includes('DELETE FROM contacts'))).toBe(false);
    expect(outside.some(sql => sql.includes('INSERT INTO contacts'))).toBe(false);
    expect(outside.some(sql => sql.includes('UPDATE address_books SET sync_token'))).toBe(false);
  });

  it('links the external address book to its source connection so write-back has something to enable', async () => {
    // P02/P10: a CardDAV book belongs to the user and is addressed with the user's own credentials, so the
    // link records the source's permission as writable while the user's choice stays read-only until they
    // opt in. Without the link the write-back switch has no collection id and is never offered.
    await expect(syncUser('user-1')).resolves.toMatchObject({ ok: true });

    const link = transactionQuery.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO integration_collections'));
    expect(link).toBeDefined();
    const sql = String(link?.[0]);
    expect(sql).toContain('INSERT INTO integration_collections');
    expect(sql).toContain("'source', 'read_write'");
    expect(link?.[1]).toEqual([
      'user-1', expect.any(String), 'address_book', 'https://dav.example/contacts', null, 'book-1', 'read_only',
    ]);

    // Idempotency is a database property (the helper's SELECT finds the row a previous pass wrote), so it is
    // proven against a real PostgreSQL by `providers/externalCollectionLinks.integration.test.ts` rather than
    // by a mock that would have to remember its own inserts.
  });

  it('binds Apple and Android labelled dates to contact_dates and updates them idempotently', async () => {
    await expect(syncUser('user-1')).resolves.toMatchObject({ ok: true, contactCount: 2 });

    const upserts = transactionQuery.mock.calls.filter(([sql]) => sql.includes('INSERT INTO contacts'));
    // Both cards are staged into one set-based statement.
    expect(upserts).toHaveLength(1);
    const [upsertSql, upsertParams] = upserts[0];
    expect(upsertSql).toContain('anniversary, contact_dates, photo_data');
    expect(upsertSql).toContain('FROM unnest');
    expect(upsertSql).toContain('contact_dates = EXCLUDED.contact_dates');
    expect((upsertParams[15] as string[]).map(parseJsonParameter)).toEqual([
      [{ label: 'Wedding', value: '2020-09-14' }],
      [{ label: 'Rencontre', value: '2019-10-19' }],
    ]);
    expect(upsertParams[2]).toEqual(['apple-1', 'android-1']);
    for (const vcard of upsertParams[3] as string[]) expect(vcard).toMatch(/^BEGIN:VCARD/);
    for (const etag of upsertParams[4] as string[]) expect(etag).toMatch(/^[a-f0-9]{32}$/);
    expect(upsertParams[16]).toEqual(['data:image/jpeg;base64,YWJj', null]);

    // The staged rows are exactly what the old per-card loop wrote, field by field.
    const staged = (upsertParams[2] as string[]).map((uid, index) => ({
      uid,
      vcard: (upsertParams[3] as string[])[index],
      etag: (upsertParams[4] as string[])[index],
      displayName: (upsertParams[5] as string[])[index],
      contactDates: parseJsonParameter((upsertParams[15] as string[])[index]),
      photoData: (upsertParams[16] as string[])[index],
    }));
    expect(staged).toEqual([
      { uid: 'apple-1', vcard: appleCard, etag: crypto.createHash('md5').update(appleCard).digest('hex'), displayName: 'Apple Contact', contactDates: [{ label: 'Wedding', value: '2020-09-14' }], photoData: 'data:image/jpeg;base64,YWJj' },
      { uid: 'android-1', vcard: androidCard, etag: crypto.createHash('md5').update(androidCard).digest('hex'), displayName: 'Android Contact', contactDates: [{ label: 'Rencontre', value: '2019-10-19' }], photoData: null },
    ]);

    query.mockClear();
    transactionQuery.mockClear();
    await expect(syncUser('user-1')).resolves.toMatchObject({ ok: true, contactCount: 2 });
    const secondUpserts = transactionQuery.mock.calls.filter(([sql]) => sql.includes('INSERT INTO contacts'));
    expect(secondUpserts).toHaveLength(1);
    expect(secondUpserts[0][1][15]).toEqual(upsertParams[15]);
  });

  it.each([
    ['Apple', '/apple.vcf', appleMergeCard, [
      { label: 'Birthday', value: '1990-01-02' }, { label: 'Anniversary', value: '2020-09-14' }, { label: 'Wedding', value: '2020-09-14' },
    ]],
    ['Android', '/android.vcf', androidMergeCard, [
      { label: 'Birthday', value: '1991-02-03' }, { label: 'Anniversary', value: '2021-10-19' }, { label: 'Rencontre', value: '2019-10-19' },
    ]],
  ])('merges %s labelled dates into an existing matching-email contact idempotently', async (_source, href, vcard, contactDates) => {
    configureQueries(async (sql: string) => {
      if (sql.includes('SELECT config FROM user_integrations')) return { rows: [{ config: { serverUrl: 'https://dav.example', username: 'user', password: 'password', dupMode: 'merge' } }] };
      if (sql.includes('INSERT INTO carddav_source_sync_leases')) return { rows: [{ generation: 1 }] };
      if (sql.includes('SELECT 1 AS ok') && sql.includes('carddav_source_sync_leases')) return { rows: [{ ok: 1 }] };
      if (sql.includes('INSERT INTO source_connections')) return { rows: [{ id: 'source-connection-1' }] };
      if (sql.includes('SELECT id FROM address_books')) return { rows: [{ id: 'book-1' }] };
      // The owner's book source travels with the match, because a provider-owned contact may not be merged
      // into (DAV-03). A local book is the user's own, so the merge applies.
      if (sql.includes('JOIN address_books')) return { rows: [{ id: 'existing-contact-1', primary_email: 'duplicate@example.com', source: 'local' }] };
      return { rows: [] };
    });
    fetchAddressBookCards.mockResolvedValue([{ href, vcard }]);

    await expect(syncUser('user-1')).resolves.toMatchObject({ ok: true, contactCount: 0 });
    const mergeCall = transactionQuery.mock.calls.find(([sql]) => sql.includes('UPDATE contacts SET'));
    expect(mergeCall).toBeDefined();
    if (!mergeCall) throw new Error('Expected an existing-contact merge query');
    const [mergeSql, mergeParams] = mergeCall;

    expect(mergeSql).toContain('contact_dates = $10::jsonb');
    expect(mergeSql).toContain('photo_data = COALESCE($11, photo_data)');
    expect(mergeSql).toContain('urls = $15::jsonb, instant_messages = $16::jsonb, categories = $17::jsonb, addresses = $18::jsonb');
    expect(mergeSql).not.toContain('primary_email =');
    expect(mergeParams[0]).toBe('existing-contact-1');
    expect(mergeParams[1]).toBe('Apple Contact'.replace('Apple', _source));
    expect(mergeParams[2]).toBeNull();
    expect(mergeParams[3]).toBeNull();
    expect(mergeParams[7]).toBe(_source === 'Apple' ? '1990-01-02' : '1991-02-03');
    expect(mergeParams[8]).toBe(_source === 'Apple' ? '2020-09-14' : '2021-10-19');
    expect(parseJsonParameter(mergeParams[9])).toEqual(contactDates);
    expect(mergeParams[10]).toBe(_source === 'Apple' ? 'data:image/jpeg;base64,YWJj' : null);
    expect(mergeParams.slice(14, 18)).toEqual(['[]', '[]', '[]', '[]']);
    expect(mergeParams[18]).toBe(vcard);
    expect(mergeParams[19]).toBe(crypto.createHash('md5').update(vcard).digest('hex'));

    query.mockClear();
    await expect(syncUser('user-1')).resolves.toMatchObject({ ok: true, contactCount: 0 });
    const secondMergeCall = transactionQuery.mock.calls.find(([sql]) => sql.includes('UPDATE contacts SET'));
    expect(secondMergeCall).toBeDefined();
    if (!secondMergeCall) throw new Error('Expected a repeated existing-contact merge query');
    const [, secondMergeParams] = secondMergeCall;
    expect(secondMergeParams[9]).toBe(mergeParams[9]);
  });

  it('records each card’s href and ETag, and retires the links the snapshot no longer lists', async () => {
    // DAV-04: the write-back resolves a contact through `remote_object_links`. Without a row it had to scan the
    // whole book for the UID and had no ETag to present, so the pull now records where each card lives and the
    // version it was read at, and retires the links of cards that left the snapshot.
    await expect(syncUser('user-1')).resolves.toMatchObject({ ok: true, contactCount: 2 });

    const links = transactionQuery.mock.calls.filter(([sql]) => sql.includes('INSERT INTO remote_object_links'));
    // Both cards' links are written by one set-based statement.
    expect(links).toHaveLength(1);
    const [linkSql, linkParams] = links[0];
    expect(linkSql).toContain('FROM unnest');
    expect(linkParams[0]).toBe('user-1');
    expect(linkParams[1]).toBe('collection-1');
    expect(linkParams[2]).toBe('https://dav.example/contacts');
    expect(linkParams[3]).toEqual(['contact-apple-1', 'contact-android-1']);
    expect(linkParams[4]).toEqual(['apple-1', 'android-1']);
    expect(linkParams[5]).toEqual(['/apple.vcf', '/android.vcf']);
    // The ETag the source issued travels with the card, so a write-back can present it as a precondition.
    expect(linkParams[6]).toEqual(['"etag-apple"', '"etag-android"']);

    const retire = transactionQuery.mock.calls.find(([sql]) => sql.includes("status = 'deleted', local_id = NULL"));
    expect(retire, 'links of cards that left the snapshot are not retired').toBeDefined();
    expect(String(retire?.[0])).toContain('object_type = \'contact\'');
  });

  it('records what the collection itself says about writing, not an assumption (DAV-02)', async () => {
    // The audit's DAV-02: the source's permission was asserted as `read_write` for every DAV collection, so the
    // interface offered writes the server then refused. The server's own privilege list is now asked first, and a
    // book that answers read-only is recorded as read-only.
    discoverDavWriteAccess.mockResolvedValue('read_only');

    await expect(syncUser('user-1')).resolves.toMatchObject({ ok: true, contactCount: 2 });

    const link = transactionQuery.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO integration_collections'));
    expect(link).toBeDefined();
    // The link's `source_access` is the discovered value, not the assumed one.
    expect((link?.[1] as unknown[])[6]).toBe('read_only');
    // And the question was asked of the book's own URL, with the credentials the pull uses.
    expect(discoverDavWriteAccess).toHaveBeenCalledWith(expect.objectContaining({
      url: 'https://dav.example/contacts', username: 'user', password: 'password',
    }));
  });

  it('never merges into a contact that another provider owns', async () => {
    // DAV-03: `dupMode=merge` wrote the DAV card's fields onto a matching contact in a Google or Microsoft book.
    // This pull has no write-through to that provider, so the overwrite existed only locally and the provider's
    // next sync reverted it — whichever change came second was lost. The card is created in its own book instead.
    configureQueries(async (sql: string) => {
      if (sql.includes('SELECT config FROM user_integrations')) return { rows: [{ config: { serverUrl: 'https://dav.example', username: 'user', password: 'password', dupMode: 'merge' } }] };
      if (sql.includes('INSERT INTO carddav_source_sync_leases')) return { rows: [{ generation: 1 }] };
      if (sql.includes('SELECT 1 AS ok') && sql.includes('carddav_source_sync_leases')) return { rows: [{ ok: 1 }] };
      if (sql.includes('INSERT INTO source_connections')) return { rows: [{ id: 'source-connection-1' }] };
      if (sql.includes('SELECT id FROM address_books')) return { rows: [{ id: 'book-1' }] };
      if (sql.includes('JOIN address_books')) return { rows: [{ id: 'google-contact-1', primary_email: 'duplicate@example.com', source: 'google' }] };
      return { rows: [] };
    });
    fetchAddressBookCards.mockResolvedValue([{ href: '/apple.vcf', vcard: appleMergeCard }]);

    await expect(syncUser('user-1')).resolves.toMatchObject({ ok: true, contactCount: 1 });

    // The other source's row is not touched, and the card lands as its own contact in this book.
    expect(transactionQuery.mock.calls.some(([sql]) => sql.includes('UPDATE contacts SET'))).toBe(false);
    const upserts = transactionQuery.mock.calls.filter(([sql]) => sql.includes('INSERT INTO contacts'));
    expect(upserts).toHaveLength(1);
    expect((upserts[0]?.[1] as unknown[])[2]).toEqual(['apple-1']);
  });

  it('skips parsing and upserting cards whose stored content and ETag are unchanged', async () => {
    configureSync({ storedLinks: [
      { uid: 'apple-1', local_id: 'contact-apple-1', href: '/apple.vcf', remote_version: '"etag-apple"', contact_etag: crypto.createHash('md5').update(appleCard).digest('hex'), primary_email: null },
      { uid: 'android-1', local_id: 'contact-android-1', href: '/android.vcf', remote_version: '"etag-android"', contact_etag: crypto.createHash('md5').update(androidCard).digest('hex'), primary_email: null },
    ] });
    vi.mocked(parseVCard).mockClear();

    await expect(syncUser('user-1')).resolves.toMatchObject({ ok: true, contactCount: 2 });

    expect(parseVCard).not.toHaveBeenCalled();
    expect(transactionQuery.mock.calls.some(([sql]) => sql.includes('INSERT INTO contacts'))).toBe(false);
    expect(transactionQuery.mock.calls.some(([sql]) => sql.includes('INSERT INTO remote_object_links'))).toBe(false);
    // The unchanged cards stay in the snapshot, so they are not deleted or retired.
    const deletion = transactionQuery.mock.calls.find(([sql]) => sql.includes('DELETE FROM contacts'));
    expect(deletion?.[1]).toEqual(['book-1', ['apple-1', 'android-1']]);
    const retire = transactionQuery.mock.calls.find(([sql]) => sql.includes("status = 'deleted', local_id = NULL"));
    expect(retire?.[1]).toEqual(['collection-1', ['apple-1', 'android-1']]);
  });

  it.each([
    ['birthday', invalidBirthdayCard],
    ['Android labelled date', invalidAndroidDateCard],
  ])('rejects a remote vCard with an invalid %s before address-book or contact writes', async (_source, vcard) => {
    fetchAddressBookCards.mockResolvedValue([{ href: '/invalid.vcf', vcard }]);

    await expect(syncUser('user-1')).resolves.toMatchObject({
      ok: false,
      error: 'Remote CardDAV vCard contains an invalid contact date',
    });

    expect(transactionQuery.mock.calls.some(([sql]) => /(?:INSERT INTO|UPDATE|DELETE FROM) (?:contacts|address_books)/.test(sql))).toBe(false);
    // Error status belongs to the original fenced source transaction.
    const configUpdates = transactionQuery.mock.calls.filter(([sql]) => String(sql).includes('UPDATE user_integrations source'));
    expect(configUpdates).toHaveLength(1);
  });
});

it('releases the sync lock when loading connection policy fails', async () => {
  query.mockReset(); configureSync();
  getConnectionPolicy.mockRejectedValueOnce(new Error('Temporary policy failure'));
  expect(await syncUser('policy-retry-user')).toMatchObject({ ok: false, error: 'Temporary policy failure' });
  expect(await syncUser('policy-retry-user')).toMatchObject({ ok: true, contactCount: 2 });
});

describe('CardDAV source isolation and scheduling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    query.mockReset(); transactionQuery.mockReset();
    discoverAddressBooks.mockReset(); fetchAddressBookCards.mockReset(); getConnectionPolicy.mockReset();
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: false });
    discoverDavWriteAccess.mockResolvedValue(null);
    fetchAddressBookCards.mockResolvedValue([]);
  });

  afterEach(() => {
    stopCardavUser('source-a');
    stopCardavUser('source-b');
    stopCardavUser('source-other-user');
    vi.useRealTimers();
  });

  it('prunes only books linked to the selected source', async () => {
    configureQueries(async (sql: string, params) => {
      if (sql.includes('SELECT config FROM user_integrations')) {
        const name = params[0] === 'source-other-user' ? 'other' : params[0] === 'source-b' ? 'b' : 'a';
        return { rows: [{ config: { serverUrl: `https://${name}.example`, username: name, password: `secret-${name}` } }] };
      }
      if (sql.includes('INSERT INTO integration_collections')) return { rows: [{ id: 'collection-a' }] };
      if (sql.includes('SELECT id, external_url, updated_at::text AS revision FROM address_books')) return { rows: [
        { id: 'stale-book-a', external_url: 'https://a.example/books/gone/', revision: '2026-01-01 00:00:00+00' },
        { id: 'different-home', external_url: 'https://a.example/another/gone/', revision: '2026-01-01 00:00:00+00' },
      ] };
      if (sql.includes('SELECT id, label, config FROM user_integrations')) {
        return { rows: [
          { id: 'source-a', label: null, config: { serverUrl: 'https://a.example', username: 'a', password: 'secret-a' } },
          { id: 'source-b', label: 'B', config: { serverUrl: 'https://b.example', username: 'b', password: 'secret-b' } },
        ] };
      }
      if (sql.includes('INSERT INTO carddav_source_sync_leases')) return { rows: [{ generation: 1 }] };
      if (sql.includes('SELECT 1 AS ok') && sql.includes('carddav_source_sync_leases')) return { rows: [{ ok: 1 }] };
      if (sql.includes('INSERT INTO source_connections')) return { rows: [{ id: 'source-connection-a' }] };
      if (sql.includes('SELECT id FROM address_books')) return { rows: [{ id: 'book-a' }] };
      return { rows: [] };
    });
    discoverAddressBooks.mockResolvedValue([{ url: 'https://a.example/books/a', displayName: 'A' }]);

    await expect(syncUser('user-1', 'source-a')).resolves.toMatchObject({ ok: true });

    expect(discoverAddressBooks).toHaveBeenCalledOnce();
    expect(discoverAddressBooks).toHaveBeenCalledWith(expect.objectContaining({ serverUrl: 'https://a.example', username: 'a', password: 'secret-a' }));
    const prunes = transactionQuery.mock.calls.filter(([sql]) => String(sql).includes('DELETE FROM address_books WHERE'));
    expect(prunes).toHaveLength(1);
    expect(prunes[0]?.[1]).toEqual(['user-1', 'source-connection-a', 'stale-book-a']);
    expect(String(prunes[0]?.[0])).toContain('source_connection_id = $2');
    const owned = transactionQuery.mock.calls.find(([sql]) => sql.includes('SELECT id, external_url, updated_at::text AS revision FROM address_books'));
    expect(owned?.[1]).toEqual(['user-1', 'source-connection-a']);
  });

  it('joins concurrent requests for one source before the remote discovery begins', async () => {
    let releaseDiscovery!: (books: AddressBook[]) => void;
    const discovery = new Promise<AddressBook[]>(resolve => { releaseDiscovery = resolve; });
    configureQueries(async (sql: string, params) => {
      if (sql.includes('SELECT config FROM user_integrations')) {
        const name = params[0] === 'source-other-user' ? 'other' : params[0] === 'source-b' ? 'b' : 'a';
        return { rows: [{ config: { serverUrl: `https://${name}.example`, username: name, password: `secret-${name}` } }] };
      }
      if (sql.includes('INSERT INTO integration_collections')) return { rows: [{ id: 'collection-a' }] };
      if (sql.includes('SELECT id, external_url, updated_at::text AS revision FROM address_books')) return { rows: [
        { id: 'stale-book-a', external_url: 'https://a.example/books/gone/', revision: '2026-01-01 00:00:00+00' },
        { id: 'different-home', external_url: 'https://a.example/another/gone/', revision: '2026-01-01 00:00:00+00' },
      ] };
      if (sql.includes('SELECT id, label, config FROM user_integrations')) return { rows: [{ id: 'source-a', label: null, config: { serverUrl: 'https://a.example', username: 'a', password: 'secret-a' } }] };
      if (sql.includes('INSERT INTO carddav_source_sync_leases')) return { rows: [{ generation: 1 }] };
      if (sql.includes('SELECT 1 AS ok') && sql.includes('carddav_source_sync_leases')) return { rows: [{ ok: 1 }] };
      if (sql.includes('INSERT INTO source_connections')) return { rows: [{ id: 'source-connection-a' }] };
      if (sql.includes('SELECT id FROM address_books')) return { rows: [{ id: 'book-a' }] };
      return { rows: [] };
    });
    discoverAddressBooks.mockImplementation(() => discovery);

    const first = syncUser('user-1', 'source-a');
    await vi.waitFor(() => expect(discoverAddressBooks).toHaveBeenCalledOnce());
    const second = syncUser('user-1', 'source-a');
    releaseDiscovery([{ url: 'https://a.example/books/a', displayName: 'A' }]);

    await expect(Promise.all([first, second])).resolves.toEqual([
      expect.objectContaining({ ok: true }), expect.objectContaining({ ok: true }),
    ]);
    expect(discoverAddressBooks).toHaveBeenCalledOnce();
  });

  it('runs independent source timers at their own intervals and stops all timers for one user only', async () => {
    const calls: string[] = [];
    configureQueries(async (sql: string, params) => {
      if (sql.includes('SELECT config FROM user_integrations')) {
        const name = params[0] === 'source-other-user' ? 'other' : params[0] === 'source-b' ? 'b' : 'a';
        return { rows: [{ config: { serverUrl: `https://${name}.example`, username: name, password: `secret-${name}` } }] };
      }
      if (sql.includes('INSERT INTO integration_collections')) return { rows: [{ id: 'collection-a' }] };
      if (sql.includes('SELECT id, external_url, updated_at::text AS revision FROM address_books')) return { rows: [
        { id: 'stale-book-a', external_url: 'https://a.example/books/gone/', revision: '2026-01-01 00:00:00+00' },
        { id: 'different-home', external_url: 'https://a.example/another/gone/', revision: '2026-01-01 00:00:00+00' },
      ] };
      if (sql.includes('SELECT id, label, config FROM user_integrations')) {
        return { rows: [
          { id: 'source-a', label: null, config: { serverUrl: 'https://a.example', username: 'a', password: 'secret-a' } },
          { id: 'source-b', label: 'B', config: { serverUrl: 'https://b.example', username: 'b', password: 'secret-b' } },
          { id: 'source-other-user', label: null, config: { serverUrl: 'https://other.example', username: 'other', password: 'secret-other' } },
        ] };
      }
      if (sql.includes('INSERT INTO carddav_source_sync_leases')) return { rows: [{ generation: 1 }] };
      if (sql.includes('SELECT 1 AS ok') && sql.includes('carddav_source_sync_leases')) return { rows: [{ ok: 1 }] };
      if (sql.includes('INSERT INTO source_connections')) return { rows: [{ id: 'source-connection-1' }] };
      if (sql.includes('SELECT id FROM address_books')) return { rows: [{ id: 'book-1' }] };
      return { rows: [] };
    });
    discoverAddressBooks.mockImplementation(async ({ serverUrl }: { serverUrl: string }) => {
      calls.push(serverUrl);
      return [];
    });

    scheduleCardavUser('user-1', 15, 'source-a');
    scheduleCardavUser('user-1', 120, 'source-b');
    scheduleCardavUser('user-2', 15, 'source-other-user');
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    expect(calls).toEqual(['https://a.example', 'https://other.example']);

    await vi.advanceTimersByTimeAsync(105 * 60 * 1000);
    expect(calls.filter(url => url === 'https://a.example')).toHaveLength(8);
    expect(calls.filter(url => url === 'https://b.example')).toHaveLength(1);
    expect(calls.filter(url => url === 'https://other.example')).toHaveLength(8);

    stopCardavUserSources('user-1');
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    expect(calls.filter(url => url === 'https://a.example')).toHaveLength(8);
    expect(calls.filter(url => url === 'https://b.example')).toHaveLength(1);
    expect(calls.filter(url => url === 'https://other.example')).toHaveLength(9);
  });

  it('restores one timer per source regardless of database row order', async () => {
    query.mockResolvedValue({ rows: [
      { id: 'source-b', user_id: 'user-1', config: { serverUrl: 'https://b.example', intervalMin: 120 } },
      { id: 'source-a', user_id: 'user-1', config: { serverUrl: 'https://a.example', intervalMin: 15 } },
    ] });

    await startCardavScheduler();
    expect(vi.getTimerCount()).toBe(2);
  });
});
