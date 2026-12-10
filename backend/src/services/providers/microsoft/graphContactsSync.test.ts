import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PoolClient } from 'pg';
import { DEFAULT_GRAPH_CONTACTS_TARGET } from './graphContacts.js';
import type { GraphContact } from './graphContacts.js';
import { GraphApiError } from './graphApiClient.js';
import { applyGraphContactsPage, syncGraphContacts } from './graphContactsSync.js';

const mocks = vi.hoisted(() => ({
  discover: vi.fn(),
  fetchPage: vi.fn(),
  query: vi.fn(),
  acquire: vi.fn(),
}));
vi.mock('./graphContacts.js', async importOriginal => ({
  ...await importOriginal<typeof import('./graphContacts.js')>(),
  discoverGraphContactFolders: mocks.discover,
  fetchContactsPage: mocks.fetchPage,
}));
vi.mock('../../db.js', () => ({
  withTransaction: async (run: (client: { query: typeof mocks.query }) => unknown) => run({ query: mocks.query }),
  query: mocks.query,
}));
vi.mock('../../providerTokenService.js', () => ({ readGrantForUser: async () => null }));
vi.mock('../../syncCoordinator.js', () => ({
  ensureSyncState: async () => 'state',
  fenceSyncLease: async () => undefined,
  acquireSyncLease: mocks.acquire,
  readSyncState: async () => ({ cursor: null }),
  withFencedSyncLease: async (input: { run: (client: { query: typeof mocks.query }) => unknown }) => input.run({ query: mocks.query }),
  commitSyncCheckpoint: async () => true,
  finishSyncRun: async () => true,
  releaseSyncLease: async () => true,
  failSyncRun: async () => true,
  SyncLeaseLostError: class extends Error {},
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.query.mockImplementation(async (sql: string, params: unknown[]) => {
    if (sql.startsWith('SELECT clock_timestamp()')) return { rows: [{ now: new Date('2026-12-10T00:00:00Z') }] };
    if (sql.startsWith('SELECT pc.provider,og.current_scopes')) return { rows: [{ provider: 'microsoft', current_scopes: ['Contacts.ReadWrite'] }] };
    if (sql.startsWith('SELECT id FROM provider_connections')) return { rows: [{ id: 'connection' }] };
    if (sql.startsWith('SELECT id, local_address_book_id')) {
      return { rows: [{ id: `collection:${params[1]}`, local_address_book_id: `book:${params[1]}` }] };
    }
    return { rows: [] };
  });
  mocks.acquire.mockResolvedValue({ generation: 1 });
  mocks.fetchPage.mockResolvedValue({ contacts: [], nextLink: null, deltaLink: null });
});

describe('Graph contacts target isolation', () => {
  it.each(['Contacts', 'Kontakte', 'First arbitrary folder'])('syncs the explicit default separately from %s', async displayName => {
    mocks.discover.mockResolvedValue([{ id: 'arbitrary-id', displayName }]);
    const result = await syncGraphContacts({ userId: 'user', connectionId: 'connection' });
    expect(mocks.fetchPage.mock.calls.map(call => call[1])).toEqual([
      { defaultContacts: true, nextLink: null, deltaLink: null, top: 200 },
      { folderId: 'arbitrary-id', nextLink: null, deltaLink: null, top: 200 },
    ]);
    expect(result.books.map(book => book.addressBookId)).toEqual([`book:${DEFAULT_GRAPH_CONTACTS_TARGET}`, 'book:arbitrary-id']);
    expect(mocks.acquire.mock.calls.map(call => call[1].owner)).toEqual([
      'graph-contacts:connection',
      `graph-contacts:connection:${DEFAULT_GRAPH_CONTACTS_TARGET}`, 'graph-contacts:connection:arbitrary-id',
    ]);
  });

  it.each(['contacts_book_primary_email_idx', 'contacts_address_book_primary_email_idx', 'contacts_address_book_id_uid_key'])('classifies only historical email uniqueness violations: %s', async constraint => {
    mocks.discover.mockResolvedValue([{ id: 'folder', displayName: 'Contacts' }]);
    mocks.fetchPage.mockResolvedValueOnce({ contacts: [], nextLink: null, deltaLink: null })
      .mockRejectedValueOnce(Object.assign(new Error('unique violation'), { code: '23505', constraint }));
    const result = await syncGraphContacts({ userId: 'user', connectionId: 'connection' });
    const emailConstraint = constraint !== 'contacts_address_book_id_uid_key';
    expect(result.errors).toEqual([{ folderId: 'folder', code: emailConstraint ? 'CONTACT_EMAIL_COLLISION' : 'INTERNAL_ERROR', stage: emailConstraint ? 'db-project' : 'provider-request' }]);
    expect(result.books).toHaveLength(1);
    expect(result.addressBookId).toBe(`book:${DEFAULT_GRAPH_CONTACTS_TARGET}`);
  });

  it('still reads default contacts when discovery fails', async () => {
    mocks.discover.mockRejectedValue(new GraphApiError({ code: 'UPSTREAM_UNAVAILABLE', message: 'unavailable', status: 503 }));
    const result = await syncGraphContacts({ userId: 'user', connectionId: 'connection' });
    expect(mocks.fetchPage).toHaveBeenCalledExactlyOnceWith(expect.anything(), { defaultContacts: true, nextLink: null, deltaLink: null, top: 200 });
    expect(result).toMatchObject({ addressBookId: `book:${DEFAULT_GRAPH_CONTACTS_TARGET}`, incomplete: true, errors: [{ folderId: 'discovery', stage: 'discovery', code: 'UPSTREAM_UNAVAILABLE' }] });
  });
});

describe('Graph contacts page ingest', () => {
  const context = {
    userId: 'user', connectionId: 'connection', addressBookId: 'book',
    collectionId: 'collection', collectionRemoteId: 'remote',
  };
  const contact = (id: string): GraphContact => ({
    id,
    displayName: `Contact ${id}`,
    givenName: 'Ada',
    surname: 'Lovelace',
    emailAddresses: [{ address: `${id}@contoso.test`, name: 'Ada' }],
    companyName: 'Analytical Engines',
  });

  it('projects a whole page with four statements, independent of the number of contacts', async () => {
    const contacts = Array.from({ length: 50 }, (_, index) => contact(`c${index}`));
    const statements: string[] = [];
    const client = {
      query: async (sql: string) => {
        statements.push(String(sql));
        if (String(sql).includes('FROM remote_object_links')) return { rows: [], rowCount: 0 };
        if (String(sql).startsWith('INSERT INTO contacts')) {
          return { rows: contacts.map((entry, index) => ({ id: `id-${index}`, uid: `msgraph-${entry.id}` })), rowCount: contacts.length };
        }
        if (String(sql).includes('SELECT id, uid FROM contacts')) {
          return { rows: contacts.map((entry, index) => ({ id: `id-${index}`, uid: `msgraph-${entry.id}` })), rowCount: contacts.length };
        }
        if (String(sql).includes('INSERT INTO remote_object_links')) return { rows: [], rowCount: contacts.length };
        return { rows: [], rowCount: 0 };
      },
    };

    const applied = await applyGraphContactsPage(client as unknown as PoolClient, context, contacts);

    expect(applied).toMatchObject({ created: 50, updated: 0, deleted: 0, skipped: 0 });
    // One link read, one contact upsert, one id read, one link upsert.
    expect(statements).toHaveLength(4);
    const upsert = statements.find(sql => sql.startsWith('INSERT INTO contacts')) ?? '';
    // The multi-row VALUES is what makes the statement count independent of the page size.
    expect((upsert.match(/\),\s*\(/g) ?? []).length).toBe(49);
  });

  it('retires a deleted contact and its link with two statements', async () => {
    const statements: string[] = [];
    const client = {
      query: async (sql: string) => {
        statements.push(String(sql));
        if (String(sql).startsWith('UPDATE remote_object_links')) return { rows: [], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      },
    };

    const applied = await applyGraphContactsPage(client as unknown as PoolClient, context, [{ id: 'gone', removed: { reason: 'deleted' } }]);

    expect(applied).toMatchObject({ deleted: 1 });
    expect(statements).toHaveLength(2);
    expect(statements[0]).toContain('DELETE FROM contacts');
    expect(statements[1]).toContain("status = 'deleted'");
  });
});
