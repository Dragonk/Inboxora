import { AddressBookCollectionDeletedError, assertAddressBookCollectionPresent, reconcileAddressBookCollections, withAddressBookCollectionSyncFence } from '../../addressBookCollectionFence.js';
import crypto from 'crypto';
import type { PoolClient } from 'pg';
import { withSavepoint, withTransaction } from '../../db.js';
import { toAppError } from '../../../utils/errors.js';
import { generateVCard } from '../../../utils/vcard.js';
import {
  acquireSyncLease,
  commitSyncCheckpoint,
  ensureSyncState,
  failSyncRun,
  finishSyncRun,
  readSyncState,
  releaseSyncLease,
  SyncLeaseLostError,
  withFencedSyncLease,
} from '../../syncCoordinator.js';
import { GraphApiError } from './graphApiClient.js';
import type { GraphApiOptions } from './graphApiClient.js';
import { graphDatabaseNowIso, parseGraphPageCheckpoint } from './graphPageCheckpoint.js';
import type { GraphPageCheckpoint } from './graphPageCheckpoint.js';
import { contactUidForGraphContact, DEFAULT_GRAPH_CONTACTS_TARGET, discoverGraphContactFolders, fetchContactsPage, graphContactToVCard } from './graphContacts.js';
import type { GraphContact, GraphContactFolder } from './graphContacts.js';
import { ProviderAuthError, graphGrantCoversScope, REQUIRED_GRAPH_CONTACT_WRITE_SCOPE } from '../../providerAuthService.js';
import { MICROSOFT_GRANT_AUDIENCE } from '../../providerAuthService.js';
import { readGrantForUser } from '../../providerTokenService.js';
import type { FetchLike } from '../../providerAuthService.js';

/**
 * Microsoft Graph contacts sync (P07/P09, read path).
 *
 * The default collection uses `/me/contacts`, independently of discovered folder
 * ids or display names. Contacts are linked by Graph contact id; the e-mail address
 * is never a key. Folder delta cursors keep later runs incremental, and a
 * cursor Graph rejects (HTTP 410) rebuilds from a baseline **and reconciles**: a
 * plain re-read would miss whatever was deleted while the cursor was unusable.
 */

export const GRAPH_CONTACTS_BOOK_NAME = 'Microsoft Contacts';
/** Historical collection key; not a resolvable Graph folder id or the default target. */
export const GRAPH_CONTACTS_FOLDER = 'contacts';
const MAX_PAGES = 1000;
const PAGE_SIZE = 200;

export interface GraphContactsSyncResult extends GraphContactsFolderResult {
  /**
   * Every contact folder this run synchronised, the mailbox's default folder first (GRAPH-03).
   *
   * A mailbox has more than one contact folder, and a contact in any of them is invisible while only the default
   * one is pulled. Each folder becomes its own local address book, with its own cursor and its own `enabled` and
   * write-back choices.
   */
  books: GraphContactsFolderResult[];
  /**
   * Additional folders whose run failed. The default folder's failure is thrown instead — it is the mailbox's
   * own contacts and a silent success would report a mailbox that pulled nothing as healthy — while one extra
   * folder must not stop the others (the rule GRAPH-06 established for mail folders).
   */
  errors: Array<{ folderId: string; code: string; stage: 'discovery' | 'provider-request' | 'decode-contact' | 'db-project' | 'reconcile' | 'checkpoint'; status?: number; providerReason?: string }>;
}

/** One folder's outcome. */
export interface GraphContactsFolderResult {
  addressBookId: string;
  created: number;
  updated: number;
  deleted: number;
  skipped: number;
  fullSync: boolean;
  cursor: string | null;
  /** The delta did not reach its end within one run; the local book is a prefix, not the book (SYNC-04). */
  incomplete: boolean;
  /** The collection is disabled by the user, so nothing was pulled (SYNC-09). */
  disabled: boolean;
}

interface ApplyContext {
  userId: string;
  connectionId: string;
  addressBookId: string;
  collectionId: string;
  /** The provider's contact-folder id this collection mirrors, so a link names the folder it came from. */
  collectionRemoteId: string;
}

/**
 * What the granted Graph permission actually permits for this connection.
 *
 * A connection authorized for `Contacts.Read` can be read and nothing else, while `Contacts.ReadWrite`
 * (or a variant of it) is the consent the write path needs. Recording this is what lets the per-collection
 * write-back switch be offered at all: the capability model refuses to enable write-back on a collection
 * whose source is marked read-only, and a blanket `read_only` here made every Microsoft address book
 * unreachable for writing even when the grant allowed it. `user_access` still starts at `source`, so the
 * user's own opt-in remains a separate decision.
 */
async function graphContactSourceAccess(client: PoolClient, userId: string, connectionId: string): Promise<'read_only' | 'read_write'> {
  try {
    // The caller's own client: this runs inside the transaction that creates or finds the link, and opening
    // a second one for one `SELECT` would take a pool connection per sync for no reason.
    const grant = await readGrantForUser(client, { userId, connectionId, audience: MICROSOFT_GRANT_AUDIENCE });
    return grant?.status === 'active' && graphGrantCoversScope(grant.currentScopes, REQUIRED_GRAPH_CONTACT_WRITE_SCOPE) ? 'read_write' : 'read_only';
  } catch {
    // A transient read failure must not be recorded as a permission the connection may not have.
    return 'read_only';
  }
}

/** Find or create the local address book and collection link for a connection. */
export async function ensureGraphAddressBook(client: PoolClient, input: {
  userId: string;
  connectionId: string;
  label?: string;
  /**
   * A discovered provider folder id or DEFAULT_GRAPH_CONTACTS_TARGET for `/me/contacts`.
   * The legacy literal fallback is retained only for older callers; sync always supplies an explicit target.
   */
  folderId?: string;
}): Promise<{ addressBookId: string; collectionId: string }> {
  const remoteId = input.folderId?.trim() || GRAPH_CONTACTS_FOLDER;
  await assertAddressBookCollectionPresent(client, { ...input, remoteAddressBookId: remoteId });
  const sourceAccess = await graphContactSourceAccess(client, input.userId, input.connectionId);
  const linkQuery = `SELECT id, local_address_book_id FROM integration_collections
     WHERE connection_id = $1 AND kind = 'address_book' AND remote_id = $2`;
  let existing = await client.query<{ id: string; local_address_book_id: string | null }>(
    linkQuery,
    [input.connectionId, remoteId],
  );
  // A historical literal `contacts` does not prove which modern target it was
  // intended to represent. Do not transfer its cursor, contacts or write-back choice
  // to the default collection or to the first discovered folder without provider-side
  // evidence; a later dedicated adoption flow may bind it explicitly.
  if (existing.rows[0]?.local_address_book_id) {
    // Already linked: refresh the source's own permission, which is what repairs a collection created
    // before this was recorded, and never touch `user_access` or `enabled` — those are the user's.
    await client.query(
      `UPDATE integration_collections SET source_access = $2, updated_at = NOW()
        WHERE id = $1 AND source_access IS DISTINCT FROM $2`,
      [existing.rows[0].id, sourceAccess],
    );
    return { addressBookId: existing.rows[0].local_address_book_id, collectionId: existing.rows[0].id };
  }

  const label = input.label?.trim() || GRAPH_CONTACTS_BOOK_NAME;
  for (let attempt = 0; attempt < 20; attempt++) {
    const name = attempt === 0 ? label : `${label} (${attempt + 1})`;
    try {
      // Each attempt runs under its own savepoint, so a `23505` on the local book name can actually be retried
      // instead of aborting the transaction with `25P02` (DB-01).
      return await withSavepoint(client, `graph_book_${attempt}`, async () => {
        const created = await client.query<{ id: string }>(
          // A provider book starts exposed to DAV devices.
          `INSERT INTO address_books (user_id, name, source, dav_mode) VALUES ($1, $2, 'microsoft', 'read_write') RETURNING id`,
          [input.userId, name],
        );
        const addressBookId = created.rows[0]?.id;
        if (!addressBookId) throw new Error('Could not create the Microsoft address book');

        if (existing.rows[0]) {
          // Link the book to the row that exists, without re-asserting `enabled`: a user who
          // disabled this collection must not have a sync switch it back on.
          await client.query(
            `UPDATE integration_collections
                SET local_address_book_id = $2, source_access = $3, dav_mode = 'read_write', updated_at = NOW()
              WHERE id = $1`,
            [existing.rows[0].id, addressBookId, sourceAccess],
          );
          return { addressBookId, collectionId: existing.rows[0].id };
        }

        const collection = await client.query<{ id: string }>(
          `INSERT INTO integration_collections
             (user_id, connection_id, kind, remote_id, local_address_book_id, enabled, source_access, user_access, dav_mode)
           VALUES ($1, $2, 'address_book', $3, $4, true, $5, 'source', 'read_write')
           ON CONFLICT DO NOTHING
           RETURNING id`,
          [input.userId, input.connectionId, remoteId, addressBookId, sourceAccess],
        );
        const collectionId = collection.rows[0]?.id
          ?? (await client.query<{ id: string }>(linkQuery, [input.connectionId, remoteId])).rows[0]?.id;
        if (!collectionId) throw new Error('Could not link the Microsoft address book');
        return { addressBookId, collectionId };
      });
    } catch (caught) {
      if (toAppError(caught).code === '23505') continue; // name taken — try the next suffix
      throw caught;
    }
  }
  throw new Error('Could not create the Microsoft address book');
}

/**
 * One contact projected onto the local `contacts` columns.
 *
 * Built from the Graph contact directly: the vCard text is still stored (and hashed for the etag),
 * but its fields are no longer regenerated and parsed back just to recover what the mapping
 * already knew.
 */
interface ContactProjection {
  remoteId: string;
  uid: string;
  vcard: string;
  etag: string;
  displayName: string | null;
  firstName: string | null;
  lastName: string | null;
  primaryEmail: string | null;
  emails: Array<{ value: string; type: string; primary?: boolean }>;
  phones: Array<{ value: string; type: string }>;
  organization: string | null;
  notes: string | null;
  birthday: string | null;
  anniversary: string | null;
  contactDates: Array<{ label: string; value: string }>;
  photoData: string | null;
  title: string | null;
  role: string | null;
  nickname: string | null;
  urls: Array<{ value: string; type: string }>;
  instantMessages: Array<{ value: string; type: string }>;
  categories: string[];
  addresses: Array<Record<string, string>>;
}

function projectGraphContact(contact: GraphContact): ContactProjection {
  const uid = contactUidForGraphContact(contact.id);
  const card = graphContactToVCard(contact, uid);
  const vcard = generateVCard(card);
  const emails = (card.emails ?? [])
    .filter(email => email.value)
    .map(email => ({ value: email.value!, type: email.type ?? 'other', ...(email.primary ? { primary: true } : {}) }));
  return {
    remoteId: contact.id,
    uid,
    vcard,
    etag: crypto.createHash('sha256').update(vcard).digest('hex'),
    displayName: card.displayName ?? null,
    firstName: card.firstName ?? null,
    lastName: card.lastName ?? null,
    primaryEmail: ((emails.find(email => email.primary) || emails[0])?.value ?? null)?.toLowerCase() || null,
    emails,
    phones: (card.phones ?? []).filter(phone => phone.value).map(phone => ({ value: phone.value!, type: phone.type ?? 'other' })),
    organization: card.organization ?? null,
    notes: card.notes ?? null,
    birthday: card.birthday ?? null,
    anniversary: card.anniversary ?? null,
    contactDates: (card.contactDates ?? []).filter(date => date.value).map(date => ({ label: date.label ?? '', value: date.value! })),
    photoData: null,
    title: card.title ?? null,
    role: card.role ?? null,
    nickname: card.nickname ?? null,
    urls: (card.urls ?? []).filter(url => url.value).map(url => ({ value: url.value!, type: url.type ?? 'other' })),
    instantMessages: (card.instantMessages ?? []).filter(im => im.value).map(im => ({ value: im.value!, type: im.type ?? 'other' })),
    categories: card.categories ?? [],
    addresses: (card.addresses ?? []) as Array<Record<string, string>>,
  };
}

/**
 * Upsert a whole page of contacts and their links with a bounded number of statements.
 *
 * The former loop did a link SELECT, an UPDATE, a second SELECT, an INSERT and a link upsert per
 * contact. Here the page reads its links once, writes all contacts in one multi-row upsert, resolves
 * every id in one read and writes all links in one statement.
 */
async function applyContactsBatch(client: PoolClient, context: ApplyContext, contacts: readonly GraphContact[]): Promise<{ created: number; updated: number }> {
  const projections = contacts.map(projectGraphContact);
  const remoteIds = projections.map(projection => projection.remoteId);

  const links = await client.query<{ object_remote_id: string; local_id: string | null }>(
    `SELECT object_remote_id, local_id FROM remote_object_links
      WHERE collection_id = $1 AND object_type = 'contact' AND object_remote_id = ANY($2::text[])`,
    [context.collectionId, remoteIds],
  );
  const linked = new Map(links.rows.map(row => [row.object_remote_id, row.local_id]));

  const values: unknown[] = [];
  const rowsSql: string[] = [];
  for (const projection of projections) {
    const base = values.length;
    values.push(
      context.addressBookId, context.userId, projection.uid, projection.vcard, projection.etag,
      projection.displayName, projection.firstName, projection.lastName, projection.primaryEmail,
      JSON.stringify(projection.emails), JSON.stringify(projection.phones), projection.organization,
      projection.notes, projection.birthday, projection.anniversary, JSON.stringify(projection.contactDates),
      projection.photoData, projection.title, projection.role, projection.nickname,
      JSON.stringify(projection.urls), JSON.stringify(projection.instantMessages),
      JSON.stringify(projection.categories), JSON.stringify(projection.addresses),
    );
    rowsSql.push(`(${Array.from({ length: 24 }, (_, index) => `$${base + index + 1}`).join(',')},false)`);
  }
  const upserted = await client.query<{ id: string; uid: string }>(
    `INSERT INTO contacts (
       address_book_id, user_id, uid, vcard, etag, display_name, first_name, last_name, primary_email,
       emails, phones, organization, notes, birthday, anniversary, contact_dates, photo_data,
       title, role, nickname, urls, instant_messages, categories, addresses, is_auto
     ) VALUES ${rowsSql.join(',')}
     ON CONFLICT (address_book_id, uid) DO UPDATE SET
       vcard = EXCLUDED.vcard, etag = EXCLUDED.etag, display_name = EXCLUDED.display_name,
       first_name = EXCLUDED.first_name, last_name = EXCLUDED.last_name, primary_email = EXCLUDED.primary_email,
       emails = EXCLUDED.emails, phones = EXCLUDED.phones, organization = EXCLUDED.organization,
       notes = EXCLUDED.notes, birthday = EXCLUDED.birthday,
       -- Graph v1.0 has no anniversary property, so the sync has nothing to say about it; a value the user
       -- or another source stored must survive the upsert rather than being cleared (GRAPH-03).
       anniversary = COALESCE(EXCLUDED.anniversary, contacts.anniversary),
       contact_dates = EXCLUDED.contact_dates, photo_data = EXCLUDED.photo_data, title = EXCLUDED.title,
       role = EXCLUDED.role, nickname = EXCLUDED.nickname, urls = EXCLUDED.urls,
       instant_messages = EXCLUDED.instant_messages, categories = EXCLUDED.categories,
       addresses = EXCLUDED.addresses, is_auto = false, updated_at = NOW()
     WHERE (contacts.vcard, contacts.etag, contacts.display_name, contacts.first_name, contacts.last_name, contacts.primary_email, contacts.emails, contacts.phones, contacts.organization, contacts.notes, contacts.birthday, contacts.contact_dates, contacts.photo_data, contacts.title, contacts.role, contacts.nickname, contacts.urls, contacts.instant_messages, contacts.categories, contacts.addresses, contacts.is_auto)
       IS DISTINCT FROM (EXCLUDED.vcard, EXCLUDED.etag, EXCLUDED.display_name, EXCLUDED.first_name, EXCLUDED.last_name, EXCLUDED.primary_email, EXCLUDED.emails, EXCLUDED.phones, EXCLUDED.organization, EXCLUDED.notes, EXCLUDED.birthday, EXCLUDED.contact_dates, EXCLUDED.photo_data, EXCLUDED.title, EXCLUDED.role, EXCLUDED.nickname, EXCLUDED.urls, EXCLUDED.instant_messages, EXCLUDED.categories, EXCLUDED.addresses, false)
     RETURNING id, uid`,
    values,
  );

  // Rows the upsert left unchanged return nothing, so the page resolves every id it needs for the
  // links in one read instead of trusting the write's RETURNING alone.
  const resolved = await client.query<{ id: string; uid: string }>(
    `SELECT id, uid FROM contacts WHERE address_book_id = $1 AND user_id = $2 AND uid = ANY($3::text[])`,
    [context.addressBookId, context.userId, projections.map(projection => projection.uid)],
  );
  const idByUid = new Map<string, string>();
  for (const row of [...resolved.rows, ...upserted.rows]) idByUid.set(row.uid, row.id);

  const linkable = projections.filter(projection => idByUid.has(projection.uid));
  if (linkable.length) {
    await client.query(
      `INSERT INTO remote_object_links
         (user_id, connection_id, collection_id, object_type, local_id, collection_remote_id, object_remote_id, remote_href, remote_version, status)
       SELECT $1, $2, $3, 'contact', input.local_id, $4, input.remote_id, $4, NULL, 'active'
         FROM unnest($5::uuid[], $6::text[]) AS input(local_id, remote_id)
       ON CONFLICT (collection_id, object_remote_id) DO UPDATE SET
         local_id = EXCLUDED.local_id, remote_version = EXCLUDED.remote_version,
         status = EXCLUDED.status, updated_at = NOW()`,
      [
        context.userId, context.connectionId, context.collectionId, context.collectionRemoteId,
        linkable.map(projection => idByUid.get(projection.uid)),
        linkable.map(projection => projection.remoteId),
      ],
    );
  }

  let created = 0;
  let updated = 0;
  for (const projection of projections) {
    if (!idByUid.has(projection.uid)) continue;
    if (linked.has(projection.remoteId)) updated += 1;
    else created += 1;
  }
  return { created, updated };
}

/** Retire a page of deleted contacts and their links in two set-based statements. */
async function deleteContactsBatch(client: PoolClient, context: ApplyContext, remoteIds: readonly string[]): Promise<number> {
  await client.query(
    `DELETE FROM contacts
      WHERE user_id = $2 AND id IN (
        SELECT local_id FROM remote_object_links
         WHERE collection_id = $1 AND object_type = 'contact' AND local_id IS NOT NULL
           AND object_remote_id = ANY($3::text[])
      )`,
    [context.collectionId, context.userId, remoteIds],
  );
  const retired = await client.query(
    `UPDATE remote_object_links SET status = 'deleted', local_id = NULL, updated_at = NOW()
      WHERE collection_id = $1 AND object_type = 'contact' AND object_remote_id = ANY($2::text[])`,
    [context.collectionId, remoteIds],
  );
  return retired.rowCount ?? 0;
}

/**
 * Apply one delta page. `seenRemoteIds` collects what the provider still lists, so
 * a rebuilt baseline can remove what it no longer mentions.
 */
export async function applyGraphContactsPage(client: PoolClient, context: ApplyContext, contacts: readonly GraphContact[], seenRemoteIds?: Set<string>): Promise<{
  created: number; updated: number; deleted: number; skipped: number;
}> {
  const totals = { created: 0, updated: 0, deleted: 0, skipped: 0 };
  const live: GraphContact[] = [];
  const removed: string[] = [];
  for (const contact of contacts) {
    if (!contact.id) { totals.skipped += 1; continue; }
    if (contact.removed) { removed.push(contact.id); continue; }
    seenRemoteIds?.add(contact.id);
    live.push(contact);
  }
  if (removed.length) totals.deleted = await deleteContactsBatch(client, context, removed);
  if (live.length) {
    const applied = await applyContactsBatch(client, context, live);
    totals.created += applied.created;
    totals.updated += applied.updated;
    totals.skipped += live.length - applied.created - applied.updated;
  }
  return totals;
}

/**
 * Remove local contacts that the rebuilt baseline did not list. Only used after a
 * full baseline: during an incremental delta the provider reports deletions
 * explicitly, and anything absent is simply unchanged.
 */
export async function reconcileGraphContacts(client: PoolClient, context: ApplyContext, seenRemoteIds: ReadonlySet<string>): Promise<number> {
  const links = await client.query<{ id: string; object_remote_id: string; local_id: string | null }>(
    `SELECT id, object_remote_id, local_id FROM remote_object_links
      WHERE collection_id = $1 AND object_type = 'contact' AND status = 'active'`,
    [context.collectionId],
  );
  let removed = 0;
  for (const link of links.rows) {
    if (seenRemoteIds.has(link.object_remote_id)) continue;
    if (link.local_id) await client.query('DELETE FROM contacts WHERE id = $1 AND user_id = $2', [link.local_id, context.userId]);
    await client.query(
      `UPDATE remote_object_links SET status = 'deleted', local_id = NULL, updated_at = NOW() WHERE id = $1`,
      [link.id],
    );
    removed += 1;
  }
  return removed;
}

/** Sync one explicit target (default collection or discovered folder) into its own leased book. */
async function syncGraphContactFolder(input: {
  userId: string;
  connectionId: string;
  config?: GraphApiOptions['config'];
  label?: string;
  fetchImpl?: FetchLike;
  /** The page cap for one delta; injectable so the "limited run is not complete" path is provable. */
  maxPages?: number;
  discoveryLease: { syncStateId: string; generation: number };
}, folder: GraphContactFolder, owner: string, api: GraphApiOptions): Promise<GraphContactsFolderResult> {
  const ensured = await withFencedSyncLease({ ...input.discoveryLease, run: client => ensureGraphAddressBook(client, {
    userId: input.userId,
    connectionId: input.connectionId,
    label: input.label ?? folder.displayName ?? undefined,
    folderId: folder.id,
  }) });
  const syncStateId = await withTransaction(client => ensureSyncState(client, {
    userId: input.userId,
    connectionId: input.connectionId,
    feature: 'contacts',
    collectionId: ensured.collectionId,
    coverage: 'personal',
  }));

  const lease = await withTransaction(client => acquireSyncLease(client, { syncStateId, owner }));
  if (!lease) {
    throw new GraphApiError({
      code: 'SYNC_ALREADY_RUNNING',
      message: 'Another Microsoft contacts sync is already running for this connection',
      status: 409,
      retryable: true,
    });
  }

  const context: ApplyContext = {
    userId: input.userId,
    connectionId: input.connectionId,
    addressBookId: ensured.addressBookId,
    collectionId: ensured.collectionId,
    collectionRemoteId: folder.id,
  };

  try {
    // SYNC-09: a collection the user disabled is not pulled, on a manual run as well as on the schedule.
    const collectionState = await withTransaction(client => client.query<{ enabled: boolean }>(
      'SELECT enabled FROM integration_collections WHERE id = $1 AND user_id = $2',
      [ensured.collectionId, input.userId],
    ));
    if (collectionState.rows[0]?.enabled === false) {
      await withTransaction(client => releaseSyncLease(client, { syncStateId, generation: lease.generation })).catch(() => {});
      return { addressBookId: ensured.addressBookId, created: 0, updated: 0, deleted: 0, skipped: 0, fullSync: false, cursor: null, incomplete: false, disabled: true };
    }

    const state = await withTransaction(client => readSyncState(client, syncStateId));
    let checkpoint = parseGraphPageCheckpoint(state?.pageCheckpoint);
    let cursor = state?.cursor ?? null;
    // A checkpoint written before baselineStartedAt existed cannot safely support
    // destructive reconciliation. Restart that baseline instead of guessing.
    if (checkpoint?.fullSync && checkpoint.baselineStartedAt === null) checkpoint = null;
    const resumedFromCheckpoint = checkpoint !== null;
    let fullSync = checkpoint?.fullSync ?? cursor === null;
    let nextLink: string | null = checkpoint?.nextLink ?? null;
    let baselineStartedAt: string | null = fullSync
      ? (checkpoint?.baselineStartedAt ?? await graphDatabaseNowIso())
      : null;
    let deltaLink: string | null = null;
    // Only a baseline needs the seen-set: a delta reports deletions explicitly.
    const seen = new Set<string>();
    const totals = { created: 0, updated: 0, deleted: 0, skipped: 0 };
    let complete = false;

    for (let page = 0; page < (input.maxPages ?? MAX_PAGES); page++) {
      let fetched;
      try {
        fetched = await fetchContactsPage(api, {
          ...(folder.id === DEFAULT_GRAPH_CONTACTS_TARGET ? { defaultContacts: true } : { folderId: folder.id }),
          nextLink, deltaLink: nextLink ? null : cursor, top: PAGE_SIZE,
        });
      } catch (caught) {
        // The delta token expired: rebuild from a baseline instead of failing. The rejected
        // continuation is cleared durably first, so a restart cannot resume it for ever.
        if (caught instanceof GraphApiError && caught.code === 'INVALID_SYNC_CURSOR' && (cursor || nextLink)) {
          cursor = null;
          nextLink = null;
          fullSync = true;
          baselineStartedAt = await graphDatabaseNowIso();
          seen.clear();
          const resetSaved = await withTransaction(client => commitSyncCheckpoint(client, {
            syncStateId,
            generation: lease.generation,
            cursor: null,
            clearPageCheckpoint: true,
            lastErrorCode: null,
          }));
          if (!resetSaved) throw new SyncLeaseLostError();
          continue;
        }
        throw caught;
      }
      const applied = await withAddressBookCollectionSyncFence({ ...input, remoteAddressBookId: folder.id }, { syncStateId, generation: lease.generation, run: client => applyGraphContactsPage(client, context, fetched.contacts, seen) });
      totals.created += applied.created;
      totals.updated += applied.updated;
      totals.deleted += applied.deleted;
      totals.skipped += applied.skipped;

      if (fetched.deltaLink) deltaLink = fetched.deltaLink;
      nextLink = fetched.nextLink;
      if (!nextLink) { complete = true; break; }
      const continuation = nextLink;

      // Persist the continuation only after the page it follows was applied.
      const checkpointSaved = await withTransaction(client => commitSyncCheckpoint(client, {
        syncStateId,
        generation: lease.generation,
        pageCheckpoint: JSON.stringify({ nextLink: continuation, fullSync, baselineStartedAt } satisfies GraphPageCheckpoint),
        lastErrorCode: null,
      }));
      if (!checkpointSaved) throw new SyncLeaseLostError();
    }

    if (!complete) {
      // The page cap was reached before the delta ended. Reconciling deletions against a prefix would remove
      // contacts that were merely not read yet, and storing a cursor would skip the rest for ever (SYNC-04). The
      // stored cursor is left as it is and the run does not claim a successful synchronisation; the page
      // checkpoint is what lets the next run continue rather than start over.
      await withTransaction(client => releaseSyncLease(client, { syncStateId, generation: lease.generation })).catch(() => {});
      return { addressBookId: ensured.addressBookId, ...totals, fullSync, cursor, incomplete: true, disabled: false };
    }

    if (fullSync && !resumedFromCheckpoint) {
      // A baseline lists everything that still exists, so anything else is gone. A resumed baseline is not
      // reconciled: its earlier pages are not in `seen`, so they would look deleted.
      const removed = await withAddressBookCollectionSyncFence({ ...input, remoteAddressBookId: folder.id }, { syncStateId, generation: lease.generation, run: client => reconcileGraphContacts(client, context, seen) });
      totals.deleted += removed;
    }

    const finalCursor = deltaLink ?? cursor;
    const committed = await withTransaction(async client => {
      const saved = await commitSyncCheckpoint(client, {
        syncStateId,
        generation: lease.generation,
        cursor: finalCursor,
        clearPageCheckpoint: true,
        lastErrorCode: null,
      });
      if (!saved) return false;
      // Every page was applied, so the run completed its declared scope (SYNC-02).
      return finishSyncRun(client, { syncStateId, generation: lease.generation, lastErrorCode: null });
    });
    if (!committed) {
      throw new GraphApiError({
        code: 'MUTATION_OUTCOME_UNKNOWN',
        message: 'The sync lease was lost before the cursor could be stored',
        status: 409,
      });
    }
    await withTransaction(client => releaseSyncLease(client, { syncStateId, generation: lease.generation })).catch(() => {});
    return { addressBookId: ensured.addressBookId, ...totals, fullSync, cursor: finalCursor, incomplete: false, disabled: false };
  } catch (caught) {
    const code = caught instanceof AddressBookCollectionDeletedError || caught instanceof GraphApiError || caught instanceof ProviderAuthError || caught instanceof SyncLeaseLostError ? caught.code : 'INTERNAL_ERROR';
    await withTransaction(client => failSyncRun(client, { syncStateId, generation: lease.generation, errorCode: code })).catch(() => {});
    throw caught;
  }
}

/**
 * Synchronise the explicit default collection and every discovered contact folder.
 *
 * `/me/contacts` has its own local book and lease, independent of discovery. Each
 * discovered folder id has a separate book and cursor; no display name or list
 * position establishes that it aliases the default collection. Discovery failure
 * is reported without suppressing the default read.
 *
 * The default folder runs first and its failure is thrown: it holds the mailbox's own contacts, and reporting a
 * mailbox that pulled nothing as healthy would be worse than the error. A failure in any **additional** folder is
 * recorded in `errors` and the remaining folders still run, which is the isolation GRAPH-06 established for mail
 * folders.
 */
export async function syncGraphContacts(input: {
  userId: string;
  connectionId: string;
  config?: GraphApiOptions['config'];
  label?: string;
  fetchImpl?: FetchLike;
  owner?: string;
  /** The page cap for one delta; injectable so the "limited run is not complete" path is provable. */
  maxPages?: number;
}): Promise<GraphContactsSyncResult> {
  const owner = input.owner ?? `graph-contacts:${input.connectionId}`;
  const api: GraphApiOptions = {
    userId: input.userId,
    connectionId: input.connectionId,
    owner,
    ...(input.config ? { config: input.config } : {}),
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  };
  const discoveryStateId = await withTransaction(client => ensureSyncState(client, { ...input, feature: 'contacts', coverage: 'collection_discovery' }));
  const discoveryClaim = await withTransaction(client => acquireSyncLease(client, { syncStateId: discoveryStateId, owner }));
  if (!discoveryClaim) throw new GraphApiError({ code: 'SYNC_ALREADY_RUNNING', message: 'Microsoft contacts discovery is already running', status: 409 });
  const discoveryLease = { syncStateId: discoveryStateId, generation: discoveryClaim.generation };
  try {
    // The default collection is independent from contact-folder discovery. A broken
    // child branch must not prevent the documented `/me/contacts` read from running.
    const errors: GraphContactsSyncResult['errors'] = [];
    let discovered: GraphContactFolder[] = [];
    try {
      discovered = await discoverGraphContactFolders(api);
      await withFencedSyncLease({ ...discoveryLease, run: async client => {
        await reconcileAddressBookCollections(client, { ...input, syncStateId: discoveryStateId, generation: discoveryClaim.generation, seenRemoteIds: discovered.map(folder => folder.id) });
        await finishSyncRun(client, { ...discoveryLease, lastErrorCode: null });
      } });
    } catch (caught) {
      discovered = [];
      const code = caught instanceof AddressBookCollectionDeletedError || caught instanceof GraphApiError || caught instanceof ProviderAuthError || caught instanceof SyncLeaseLostError
        ? caught.code : 'INTERNAL_ERROR';
      errors.push({ folderId: 'discovery', code, stage: 'discovery', ...(caught instanceof GraphApiError ? { status: caught.status, providerReason: caught.providerReason } : {}) });
      console.warn(`Microsoft contacts folder discovery failed for connection ${input.connectionId}:`, code);
    }
    // Names (including "Contacts"), localization and discovery order do not prove
    // that a folder is the default collection. Keep its explicit endpoint and state
    // independent until provider evidence establishes an identity we can safely adopt.
    const primary: GraphContactFolder = { id: DEFAULT_GRAPH_CONTACTS_TARGET, displayName: GRAPH_CONTACTS_BOOK_NAME };
    const ordered = [primary, ...discovered].filter((folder, index, all) =>
      all.findIndex(candidate => candidate.id === folder.id) === index,
    );
    const books: GraphContactsFolderResult[] = [];
    for (const folder of ordered) {
      try {
        const result = await syncGraphContactFolder(
          { ...input, label: folder.id === primary.id ? input.label : undefined, discoveryLease },
          folder,
          // A distinct owner per folder keeps the lease keyed to the collection's own sync state, so two folders of
          // one connection cannot appear as each other's concurrent run.
          `${owner}:${folder.id}`,
          api,
        );
        books.push(result);
      } catch (caught) {
        const db = toAppError(caught);
        const emailCollision = db.code === '23505'
          && (db.constraint === 'contacts_book_primary_email_idx' || db.constraint === 'contacts_address_book_primary_email_idx');
        // Preserve distinct provider identities: only the historical address-book
        // e-mail constraint is diagnosed this way. Other integrity violations keep
        // their own failure code rather than being misreported as an e-mail clash.
        const code = emailCollision ? 'CONTACT_EMAIL_COLLISION' : caught instanceof AddressBookCollectionDeletedError || caught instanceof GraphApiError || caught instanceof ProviderAuthError || caught instanceof SyncLeaseLostError
          ? caught.code : 'INTERNAL_ERROR';
        if (folder.id === primary.id) throw caught;
        errors.push({
          folderId: folder.id, code, stage: emailCollision ? 'db-project' : 'provider-request',
          ...(caught instanceof GraphApiError ? { status: caught.status, providerReason: caught.providerReason } : {}),
        });
        console.warn(`Microsoft contacts sync failed for folder ${folder.id} of connection ${input.connectionId}:`, code);
      }
    }

    const totals = books.reduce((sum, book) => ({
      created: sum.created + book.created,
      updated: sum.updated + book.updated,
      deleted: sum.deleted + book.deleted,
      skipped: sum.skipped + book.skipped,
    }), { created: 0, updated: 0, deleted: 0, skipped: 0 });
    // The explicit `/me/contacts` collection always runs first.
    const primaryBook = books[0];
    return {
      addressBookId: primaryBook?.addressBookId ?? '',
      ...totals,
      // The run is complete when every folder that ran reached the end of its delta; a folder that failed is not
      // a completed folder, so its book's state is not claimed as synchronised either.
      fullSync: books.length > 0 && books.every(book => book.fullSync),
      cursor: primaryBook?.cursor ?? null,
      incomplete: books.some(book => book.incomplete) || errors.length > 0,
      disabled: books.length > 0 && books.every(book => book.disabled),
      books,
      errors,
    };
  } finally {
    await withTransaction(client => releaseSyncLease(client, discoveryLease));
  }
}
