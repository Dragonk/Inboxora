// CardDAV sync orchestration + scheduler. Pulls contacts from a user's connected
// CardDAV server (provider='carddav' in user_integrations) into per-remote-book,
// read-only local address books. One-way / read-only. Duplicate handling across
// books is chosen by the user: 'separate' | 'merge' | 'skip'.

import crypto from 'crypto';
import type { PoolClient } from 'pg';
import { query } from './db.js';
import { captureDavSourceFence, withDavSourceProjection, isDavCollectionBlocked, canRetireDavCollection, retireDavAddressBook } from './davCollectionLifecycle.js';
import { normalizeDavCollectionUrl } from './davCollectionClient.js';
import { decrypt } from './encryption.js';
import { parseVCard } from '../utils/vcard.js';
import { getConnectionPolicy } from './connectionPolicy.js';
import { discoverAddressBookSnapshot, discoverDavWriteAccess, fetchAddressBookCards } from './carddavClient.js';
import { ensureExternalCollectionLink, ensureExternalSourceConnection } from './providers/externalCollectionLinks.js';
import { toAppError } from '../utils/errors.js';

const DEFAULT_INTERVAL_MIN = 60;
type CardavTimer = { userId: string; interval: ReturnType<typeof setInterval> };
const timers = new Map<string, CardavTimer>(); // sourceId -> timer, owned by user
const sourceFlights = new Map<string, Promise<{ ok: boolean; bookCount?: number; contactCount?: number; error?: string }>>();
const SOURCE_LEASE_SECONDS = 10 * 60;

export type CardavConfig = { serverUrl?: string | null; username?: string | null; password?: string | null; dupMode?: string | null; intervalMin?: number | null; [key: string]: unknown };
export type CardavSourceConfig = { id: string; label: string | null; config: CardavConfig };

/** Legacy reader: the unlabelled source, preserving existing callers until the UI is source-aware. */
export async function getCardavConfig(userId: string, sourceId?: string | null): Promise<CardavConfig | null> {
  const r = await query<{ config?: CardavConfig | null }>(
    sourceId
      ? "SELECT config FROM user_integrations WHERE id = $1 AND user_id = $2 AND provider = 'carddav'"
      : "SELECT config FROM user_integrations WHERE user_id = $1 AND provider = 'carddav' AND label IS NULL LIMIT 1",
    sourceId ? [sourceId, userId] : [userId],
  );
  return r.rows[0]?.config || null;
}

/** All CardDAV source rows, so a source-aware UI/scheduler can address them independently (DAV-01). */
export async function listCardavConfigs(userId: string): Promise<CardavSourceConfig[]> {
  const r = await query<{ id: string; label: string | null; config?: CardavConfig | null }>(
    "SELECT id, label, config FROM user_integrations WHERE user_id = $1 AND provider = 'carddav' ORDER BY label NULLS FIRST, created_at",
    [userId],
  );
  return r.rows.map(row => ({ id: row.id, label: row.label ?? null, config: row.config ?? {} }));
}

// Shallow-merge a patch into the stored JSONB config.
export async function saveCardavConfig(userId: string, patch: Record<string, unknown>, sourceId?: string | null) {
  await query(
    sourceId
      ? `UPDATE user_integrations SET config = config || $2::jsonb, updated_at = NOW()
         WHERE id = $1 AND user_id = $3 AND provider = 'carddav'`
      : `UPDATE user_integrations SET config = config || $2::jsonb, updated_at = NOW()
         WHERE user_id = $1 AND provider = 'carddav' AND label IS NULL`,
    sourceId ? [sourceId, JSON.stringify(patch), userId] : [userId, JSON.stringify(patch)],
  );
}

type CardavSourceLease = { owner: string; generation: string };

/**
 * PostgreSQL exposes BIGINT values as strings by default. Keep the generation in that exact decimal
 * representation so a valid fence above Number.MAX_SAFE_INTEGER cannot be rounded before it is used
 * in the owner-checked SQL predicates.
 */
export function parseCardavLeaseGeneration(value: unknown): string | null {
  if (typeof value === 'string') return /^[1-9][0-9]*$/.test(value) ? value : null;
  if (typeof value === 'bigint') return value > 0n ? value.toString() : null;
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? String(value) : null;
}

/** Claim a source-owned, cross-process lease before any remote snapshot is read. */
async function claimCardavSourceLease(userId: string, sourceId: string): Promise<CardavSourceLease | null> {
  const owner = crypto.randomUUID();
  const claimed = await query<{ generation: unknown }>(
    `INSERT INTO carddav_source_sync_leases (integration_id, owner, generation, lease_expires_at)
       SELECT id, $3, 1, NOW() + make_interval(secs => $4)
         FROM user_integrations
        WHERE id = $1 AND user_id = $2 AND provider = 'carddav' AND COALESCE(config->>'enabled','true') <> 'false'
     ON CONFLICT (integration_id) DO UPDATE
       SET owner = EXCLUDED.owner,
           generation = carddav_source_sync_leases.generation + 1,
           lease_expires_at = EXCLUDED.lease_expires_at,
           updated_at = NOW()
     WHERE carddav_source_sync_leases.lease_expires_at <= NOW()
     RETURNING generation`,
    [sourceId, userId, owner, SOURCE_LEASE_SECONDS],
  );
  const generation = parseCardavLeaseGeneration(claimed.rows[0]?.generation);
  return generation === null ? null : { owner, generation };
}

async function saveCardavSyncStatus(userId: string, sourceId: string, lease: CardavSourceLease, patch: Record<string, unknown>, generation: string): Promise<void> {
  await withDavSourceProjection(userId, 'addressbook', sourceId, generation, async client => {
    await client.query(
      `UPDATE user_integrations source
          SET config = source.config || $4::jsonb, updated_at = NOW()
        WHERE source.id = $1 AND source.user_id = $2 AND source.provider = 'carddav'
          AND EXISTS (
            SELECT 1 FROM carddav_source_sync_leases lease
             WHERE lease.integration_id = source.id AND lease.owner = $3
               AND lease.generation = $5 AND lease.lease_expires_at > NOW()
          )`,
      [sourceId, userId, lease.owner, JSON.stringify(patch), lease.generation],
    );
  });
}

async function releaseCardavSourceLease(sourceId: string, lease: CardavSourceLease): Promise<void> {
  await query(
    `UPDATE carddav_source_sync_leases
        SET lease_expires_at = NOW(), updated_at = NOW()
      WHERE integration_id = $1 AND owner = $2 AND generation = $3`,
    [sourceId, lease.owner, lease.generation],
  );
}

/** A stale/disconnected run may never commit a projection after it loses its lease. */
async function assertCardavSourceLease(
  execute: (sql: string, params: unknown[]) => Promise<{ rows: Array<{ ok: unknown }> }>,
  userId: string,
  sourceId: string,
  lease: CardavSourceLease,
): Promise<void> {
  const active = await execute(
    `SELECT 1 AS ok
       FROM carddav_source_sync_leases lease
       JOIN user_integrations source ON source.id = lease.integration_id
      WHERE lease.integration_id = $1 AND source.user_id = $2 AND source.provider = 'carddav'
        AND COALESCE(source.config->>'enabled','true') <> 'false'
        AND lease.owner = $3 AND lease.generation = $4 AND lease.lease_expires_at > NOW()
      FOR UPDATE OF lease`,
    [sourceId, userId, lease.owner, lease.generation],
  );
  if (!active.rows[0]) throw new Error('CardDAV sync lease was lost or the source was disconnected');
}

// Find or create the local read-only address book mirroring a remote collection.
// A remote URL alone is not an owner: two CardDAV credentials can legitimately expose
// the same URL. The immutable source-connection identity is therefore part of the
// projection key; unowned legacy URL-only rows are deliberately never adopted.
async function ensureCardavBook(client: PoolClient, userId: string, sourceConnectionId: string, book: { url: string; displayName: string }) {
  const existing = await client.query<{ id: string }>(
    `SELECT id FROM address_books
      WHERE user_id = $1 AND source = 'carddav'
        AND source_connection_id = $2 AND external_url = $3`,
    [userId, sourceConnectionId, book.url],
  );
  if (existing.rows.length) return existing.rows[0].id;
  const legacy = await client.query<{ id: string; external_url: string }>(
    `SELECT id, external_url FROM address_books WHERE user_id = $1 AND source = 'carddav'
      AND source_connection_id = $2 AND external_url IS NOT NULL ORDER BY created_at, id`, [userId, sourceConnectionId]);
  const canonical = normalizeDavCollectionUrl(book.url);
  const matching = legacy.rows.find(row => normalizeDavCollectionUrl(row.external_url) === canonical);
  if (matching) return matching.id;

  for (let attempt = 0; attempt < 20; attempt++) {
    const name = attempt === 0 ? book.displayName : `${book.displayName} (${attempt + 1})`;
    const r = await client.query<{ id: string }>(
      // An external address book is published to DAV devices by default.
      `INSERT INTO address_books (user_id, name, source, external_url, source_connection_id, dav_mode)
       VALUES ($1, $2, 'carddav', $3, $4, 'read_write') ON CONFLICT DO NOTHING RETURNING id`,
      [userId, name, book.url, sourceConnectionId],
    );
    if (r.rows[0]) return r.rows[0].id;
  }
  throw new Error(`Could not create a local address book for "${book.displayName}"`);
}

function contactFromVCard(vcard: string, href: string, etag: string | null = null) {
  const c = parseVCard(vcard);
  const uid = c.uid || crypto.createHash('md5').update(href).digest('hex');
  const primaryEmail = c.emails.find(e => e.primary)?.value || c.emails[0]?.value || null;
  return {
    uid,
    /** The card's own address at the source, and its version — the identity a write-back needs (DAV-04). */
    href,
    etag,
    displayName: c.displayName || primaryEmail || null,
    firstName: c.firstName, lastName: c.lastName,
    primaryEmail: primaryEmail ? primaryEmail.toLowerCase().trim() : null,
    emails: c.emails, phones: c.phones,
    organization: c.organization, notes: c.notes, birthday: c.birthday, anniversary: c.anniversary, contactDates: c.contactDates, photoData: c.photoData,
    title: c.title, role: c.role, nickname: c.nickname, urls: c.urls,
    instantMessages: c.instantMessages, categories: c.categories, addresses: c.addresses,
    invalidDates: c.invalidDates, invalidDateLabels: c.invalidDateLabels,
    vcard,
  };
}

type CardavContact = ReturnType<typeof contactFromVCard>;
type CardavBook = { url: string; displayName: string };
type CardavCredentials = { username: string; password: string; allowPrivate: boolean };

function assertValidContactDates(contact: CardavContact): void {
  if (contact.invalidDates.length || contact.invalidDateLabels.length) {
    throw new Error('Remote CardDAV vCard contains an invalid contact date');
  }
}

/**
 * Upsert every parsed card of one book in a single statement.
 *
 * The former loop issued one INSERT (plus a fallback SELECT when the
 * IS DISTINCT FROM predicate suppressed the update) per card. Rows are staged
 * through `unnest`, so the conflict handling and the no-op predicate are
 * exactly the same, but the book pays one round trip and its triggers fire once
 * per actually-changed row. Returns the local id of every card, including rows
 * the predicate left untouched (read back with one query).
 */
async function upsertCardavContacts(client: PoolClient, bookId: string, userId: string, contacts: readonly CardavContact[]): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  if (!contacts.length) return ids;
  const upserted = await client.query<{ id: string; uid: string }>(`
    INSERT INTO contacts (
      address_book_id, user_id, uid, vcard, etag,
      display_name, first_name, last_name, primary_email,
      emails, phones, organization, notes, birthday, anniversary, contact_dates, photo_data,
      title, role, nickname, urls, instant_messages, categories, addresses, is_auto
    )
    SELECT $1, $2, c.uid, c.vcard, c.etag,
      c.display_name, c.first_name, c.last_name, c.primary_email,
      c.emails::jsonb, c.phones::jsonb, c.organization, c.notes, c.birthday::date, c.anniversary::date, c.contact_dates::jsonb, c.photo_data,
      c.title, c.role, c.nickname, c.urls::jsonb, c.instant_messages::jsonb, c.categories::jsonb, c.addresses::jsonb, false
    FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[], $11::text[], $12::text[], $13::text[], $14::text[], $15::text[], $16::text[], $17::text[], $18::text[], $19::text[], $20::text[], $21::text[], $22::text[], $23::text[], $24::text[])
      AS c(uid, vcard, etag, display_name, first_name, last_name, primary_email, emails, phones, organization, notes, birthday, anniversary, contact_dates, photo_data, title, role, nickname, urls, instant_messages, categories, addresses)
    ON CONFLICT (address_book_id, uid) DO UPDATE SET
      vcard = EXCLUDED.vcard, etag = EXCLUDED.etag,
      display_name = EXCLUDED.display_name, first_name = EXCLUDED.first_name,
      last_name = EXCLUDED.last_name, primary_email = EXCLUDED.primary_email,
      emails = EXCLUDED.emails, phones = EXCLUDED.phones,
      organization = EXCLUDED.organization, notes = EXCLUDED.notes,
      birthday = EXCLUDED.birthday, anniversary = EXCLUDED.anniversary,
      contact_dates = EXCLUDED.contact_dates,
      title = EXCLUDED.title, role = EXCLUDED.role, nickname = EXCLUDED.nickname,
      urls = EXCLUDED.urls, instant_messages = EXCLUDED.instant_messages,
      categories = EXCLUDED.categories, addresses = EXCLUDED.addresses,
      photo_data = EXCLUDED.photo_data, updated_at = NOW()
    WHERE (contacts.vcard, contacts.etag, contacts.display_name, contacts.first_name, contacts.last_name, contacts.primary_email, contacts.emails, contacts.phones, contacts.organization, contacts.notes, contacts.birthday, contacts.anniversary, contacts.contact_dates, contacts.title, contacts.role, contacts.nickname, contacts.urls, contacts.instant_messages, contacts.categories, contacts.addresses, contacts.photo_data)
      IS DISTINCT FROM (EXCLUDED.vcard, EXCLUDED.etag, EXCLUDED.display_name, EXCLUDED.first_name, EXCLUDED.last_name, EXCLUDED.primary_email, EXCLUDED.emails, EXCLUDED.phones, EXCLUDED.organization, EXCLUDED.notes, EXCLUDED.birthday, EXCLUDED.anniversary, EXCLUDED.contact_dates, EXCLUDED.title, EXCLUDED.role, EXCLUDED.nickname, EXCLUDED.urls, EXCLUDED.instant_messages, EXCLUDED.categories, EXCLUDED.addresses, EXCLUDED.photo_data)
    RETURNING id, uid
  `, [
    bookId, userId,
    contacts.map(c => c.uid), contacts.map(c => c.vcard), contacts.map(c => crypto.createHash('md5').update(c.vcard).digest('hex')),
    contacts.map(c => c.displayName), contacts.map(c => c.firstName), contacts.map(c => c.lastName), contacts.map(c => c.primaryEmail),
    contacts.map(c => JSON.stringify(c.emails)), contacts.map(c => JSON.stringify(c.phones)),
    contacts.map(c => c.organization), contacts.map(c => c.notes), contacts.map(c => c.birthday), contacts.map(c => c.anniversary),
    contacts.map(c => JSON.stringify(c.contactDates)), contacts.map(c => c.photoData),
    contacts.map(c => c.title), contacts.map(c => c.role), contacts.map(c => c.nickname),
    contacts.map(c => JSON.stringify(c.urls)), contacts.map(c => JSON.stringify(c.instantMessages)), contacts.map(c => JSON.stringify(c.categories)), contacts.map(c => JSON.stringify(c.addresses)),
  ]);
  for (const row of upserted.rows) ids.set(row.uid, row.id);
  const missing = contacts.map(c => c.uid).filter(uid => !ids.has(uid));
  if (missing.length) {
    // The ON CONFLICT predicate suppressed these updates; the rows already
    // exist with exactly the staged values, so only their ids are needed.
    const existing = await client.query<{ id: string; uid: string }>(
      'SELECT id, uid FROM contacts WHERE address_book_id = $1 AND user_id = $2 AND uid = ANY($3::text[])',
      [bookId, userId, missing],
    );
    for (const row of existing.rows) ids.set(row.uid, row.id);
  }
  return ids;
}

/**
 * Record where one snapshot's cards live at their source, and the version they
 * were read at (DAV-04), in one statement.
 *
 * The CardDAV write-back resolves a contact through this table; without the row it had to scan the whole address
 * book for the UID and could not present the ETag the source issued. The UID is the object identity — the same
 * value the writer looks up — so the row is keyed by it and re-written on every pull.
 */
async function upsertCardavLinks(client: PoolClient, input: {
  userId: string;
  collectionId: string;
  collectionRemoteId: string;
  rows: Array<{ localId: string; uid: string; href: string; etag: string | null }>;
}): Promise<void> {
  if (!input.rows.length) return;
  await client.query(
    `INSERT INTO remote_object_links
       (user_id, collection_id, object_type, local_id, collection_remote_id, object_remote_id, remote_href, remote_version, status)
     SELECT $1, $2, 'contact', l.local_id, $3, l.uid, l.href, l.etag, 'active'
       FROM unnest($4::uuid[], $5::text[], $6::text[], $7::text[]) AS l(local_id, uid, href, etag)
     ON CONFLICT (collection_id, object_remote_id) DO UPDATE SET
       local_id = EXCLUDED.local_id, remote_href = EXCLUDED.remote_href,
       remote_version = EXCLUDED.remote_version, status = 'active', updated_at = NOW()`,
    [input.userId, input.collectionId, input.collectionRemoteId,
      input.rows.map(row => row.localId), input.rows.map(row => row.uid), input.rows.map(row => row.href), input.rows.map(row => row.etag)],
  );
}

/**
 * Whether a duplicate found in another book may be merged into by this pull (DAV-03).
 *
 * A local book is the user's own and another DAV book belongs to the same source, so the vCard's descriptive
 * fields can be applied to either. A Google or Microsoft contact is synchronized with its provider, and this pull
 * has no way to push the change back, so writing to it here would be an overwrite the other source then undoes.
 */
function mergesIntoSource(ownerSource: string | null): boolean {
  return ownerSource !== 'google' && ownerSource !== 'microsoft';
}

// Enrich an existing contact (in another book) with the vCard's descriptive
// fields. We deliberately leave primary_email/emails untouched to avoid churning
// that book's per-book email-uniqueness index.
async function mergeIntoExisting(client: PoolClient, id: string, c: CardavContact) {
  const etag = crypto.createHash('md5').update(c.vcard).digest('hex');
  await client.query(`
    UPDATE contacts SET
      display_name = $2, first_name = $3, last_name = $4,
      phones = $5::jsonb, organization = $6, notes = $7, birthday = $8, anniversary = $9,
      contact_dates = $10::jsonb, photo_data = COALESCE($11, photo_data), title = $12, role = $13, nickname = $14,
      urls = $15::jsonb, instant_messages = $16::jsonb, categories = $17::jsonb, addresses = $18::jsonb,
      vcard = $19, etag = $20, updated_at = NOW()
    WHERE id = $1
  `, [id, c.displayName, c.firstName, c.lastName, JSON.stringify(c.phones),
      c.organization, c.notes, c.birthday, c.anniversary, JSON.stringify(c.contactDates), c.photoData, c.title, c.role, c.nickname,
      JSON.stringify(c.urls), JSON.stringify(c.instantMessages), JSON.stringify(c.categories), JSON.stringify(c.addresses), c.vcard, etag]);
}

type StoredCardLink = {
  uid: string;
  local_id: string | null;
  href: string | null;
  remote_version: string | null;
  contact_etag: string | null;
  primary_email: string | null;
};

async function syncBook(userId: string, book: CardavBook, dupMode: string, creds: CardavCredentials, integrationId: string, sourceConnectionId: string, lease: CardavSourceLease, generation: string, missingBookIds: readonly string[] = []) {
  const rawCards = await fetchAddressBookCards({ ...book, ...creds });
  const discoveredAccess = await discoverDavWriteAccess({ ...book, ...creds });
  return withDavSourceProjection(userId, 'addressbook', integrationId, generation, async client => {
    await assertCardavSourceLease((sql, params) => client.query<{ ok: unknown }>(sql, params), userId, integrationId, lease);
    if (await isDavCollectionBlocked(client, userId, 'addressbook', integrationId, book.url)) return { bookId: null, count: 0 };
    const bookId = await ensureCardavBook(client, userId, sourceConnectionId, book);
    // Link ownership and discovered access in the same fenced transaction.
    const collectionId = await ensureExternalCollectionLink({
        userId,
        kind: 'carddav',
        url: book.url,
        remoteId: book.url,
        label: book.displayName ?? null,
        localAddressBookId: bookId,
        discoveredAccess: discoveredAccess ?? 'read_only',
        integrationId,
      }, client);

    // The stored identity and version per card href, so a card whose content
    // and remote ETag are unchanged is recognized before its vCard is parsed.
    // Reading it inside the fenced transaction keeps it authoritative: the
    // lease and the projection fence still guard every row written below.
    const storedByHref = new Map<string, StoredCardLink>();
    if (collectionId) {
      const stored = await client.query<StoredCardLink>(
        `SELECT l.object_remote_id AS uid, l.local_id, l.remote_href AS href, l.remote_version,
                c.etag AS contact_etag, c.primary_email
           FROM remote_object_links l
           LEFT JOIN contacts c ON c.id = l.local_id AND c.address_book_id = $2 AND c.user_id = $3
          WHERE l.collection_id = $1 AND l.object_type = 'contact' AND l.status = 'active'`,
        [collectionId, bookId, userId],
      );
      for (const row of stored.rows) if (row.href) storedByHref.set(row.href, row);
    }

    // Emails present in the user's OTHER books, for cross-book duplicate handling. The owning book's source comes
    // with it, because a contact that belongs to another provider must not be written by this pull (DAV-03).
    const otherEmail = new Map<string, { id: string; source: string | null }>();
    if (dupMode !== 'separate') {
      const rows = await client.query<{ primary_email: string; id: string; source: string | null }>(
        `SELECT c.id, c.primary_email, b.source
           FROM contacts c JOIN address_books b ON b.id = c.address_book_id
          WHERE c.user_id = $1 AND c.address_book_id <> $2 AND c.primary_email IS NOT NULL
            AND (b.source <> 'carddav' OR b.source_connection_id = $3)
            AND b.id <> ALL($4::uuid[])`,
        [userId, bookId, sourceConnectionId, [...missingBookIds]],
      );
      for (const r of rows.rows) otherEmail.set(r.primary_email.toLowerCase(), { id: r.id, source: r.source });
    }

    // Classify first (no writes) so we know the final set before touching the DB.
    const seenInBook = new Set<string>();
    const toUpsert: CardavContact[] = [];
    const toMerge: Array<{ id: string; contact: CardavContact }> = []; // { id, contact }
    const unchangedUids: string[] = [];
    for (const rc of rawCards) {
      const stored = collectionId ? storedByHref.get(rc.href) : undefined;
      const duplicateStoredEmail = Boolean(stored?.primary_email) && seenInBook.has(String(stored?.primary_email));
      if (stored?.primary_email) seenInBook.add(stored.primary_email);
      // Same content and same source version as the row already stored: its
      // parsed projection is already the stored one, so parsing it again can
      // only reproduce it. Duplicate-email bookkeeping above still matches the
      // old pass; a stored duplicate email falls through to the old mutate path.
      if (stored?.local_id && !duplicateStoredEmail
        && stored.contact_etag === crypto.createHash('md5').update(rc.vcard).digest('hex')
        && (stored.remote_version ?? null) === (rc.etag ?? null)) {
        const email = stored.primary_email;
        if (email && dupMode !== 'separate' && otherEmail.has(email)) {
          if (dupMode === 'skip') continue;
          const owner = otherEmail.get(email);
          // A merge overwrites the other book's contact, which is not
          // idempotent if it changed since, so it still needs the parsed card.
          if (owner && mergesIntoSource(owner.source)) {
            const contact = contactFromVCard(rc.vcard, rc.href, rc.etag);
            assertValidContactDates(contact);
            toMerge.push({ id: owner.id, contact });
            continue;
          }
        }
        unchangedUids.push(stored.uid);
        continue;
      }
      const c = contactFromVCard(rc.vcard, rc.href, rc.etag);
      assertValidContactDates(c);
      // Avoid violating this book's (address_book_id, primary_email) uniqueness when
      // two cards in the same book share an email — keep the email on the first only.
      if (c.primaryEmail && seenInBook.has(c.primaryEmail)) c.primaryEmail = null;
      else if (c.primaryEmail) seenInBook.add(c.primaryEmail);

      if (c.primaryEmail && dupMode !== 'separate' && otherEmail.has(c.primaryEmail)) {
        if (dupMode === 'skip') continue;
        if (dupMode === 'merge') {
          const owner = otherEmail.get(c.primaryEmail);
          // A merge may only write a contact this pull owns: another book of the same DAV source, or one of the
          // user's own local books. A contact that belongs to Google or Microsoft is left **untouched** — the pull
          // has no write-through to that provider, so merging into it would overwrite the other source's data here
          // and that source's next sync would clobber it back, silently losing whichever change came second
          // (DAV-03). The incoming card is created as its own contact instead, so both copies survive.
          if (owner && mergesIntoSource(owner.source)) { toMerge.push({ id: owner.id, contact: c }); continue; }
        }
      }
      toUpsert.push(c);
    }

    const presentUids = [...toUpsert.map(c => c.uid), ...unchangedUids];
    // One statement cannot touch the same conflict target twice. The old loop
    // wrote repeated UIDs one after another, so the last card won; stage
    // exactly that one for each UID.
    const staged = [...new Map(toUpsert.map(c => [c.uid, c])).values()];
    // DAV-04: the whole pull is applied in **one transaction**. The delete of rows the snapshot no longer lists
    // must happen before the upserts (a uid or email freed this round cannot then collide with an incoming card),
    // but it must not be visible without them either: a failure halfway used to leave the book missing rows until
    // the next successful pass. Delete, upsert, merge, the links and the token now commit together or not at all.

    await client.query(
      `DELETE FROM contacts WHERE address_book_id = $1 AND uid <> ALL($2::text[])`,
      [bookId, presentUids.length ? presentUids : ['']],
    );
    const localIds = await upsertCardavContacts(client, bookId, userId, staged);
    if (collectionId) {
      // DAV-04: each card's address at the source and the version it was read
      // at are recorded with it, in one statement, so a write-back resolves the
      // resource from a stored identity instead of scanning the book for the UID.
      await upsertCardavLinks(client, {
        userId,
        collectionId,
        collectionRemoteId: book.url,
        rows: staged.flatMap(c => {
          const localId = localIds.get(c.uid);
          return localId ? [{ localId, uid: c.uid, href: c.href, etag: c.etag }] : [];
        }),
      });
    }
    for (const m of toMerge) await mergeIntoExisting(client, m.id, m.contact);
    if (collectionId) {
      // The cards this snapshot no longer lists keep their rows only as tombstones: their links are retired so a
      // write-back cannot address a resource this book no longer holds.
      await client.query(
        `UPDATE remote_object_links
            SET status = 'deleted', local_id = NULL, updated_at = NOW()
          WHERE collection_id = $1 AND object_type = 'contact' AND status = 'active'
            AND object_remote_id <> ALL($2::text[])`,
        [collectionId, presentUids.length ? presentUids : ['']],
      );
    }

    await client.query(
      "UPDATE address_books SET sync_token = gen_random_uuid()::text, updated_at = NOW() WHERE id = $1",
      [bookId],
    );
    return { bookId, count: presentUids.length };
  });
}

async function syncOneCardavSource(userId: string, source: CardavSourceConfig): Promise<{ ok: boolean; bookCount?: number; contactCount?: number; error?: string }> {
  let config = source.config;
  if (!config.serverUrl) return { ok: false, error: 'not connected' };
  const lease = await claimCardavSourceLease(userId, source.id);
  if (!lease) return { ok: false, error: 'A sync for this source is already in progress' };
  let generation: string | undefined;
  try {
    generation = await captureDavSourceFence(userId, 'addressbook', source.id);
    config = await getCardavConfig(userId, source.id) ?? {};
    if (!config.serverUrl) throw new Error('CardDAV source was disconnected');
    const policy = await getConnectionPolicy();
    if (typeof config.username !== 'string') throw new Error('CardDAV username is missing');
    const decryptedPassword: unknown = decrypt(config.password);
    if (typeof decryptedPassword !== 'string') throw new Error('CardDAV password could not be decrypted');
    const creds: CardavCredentials = { username: config.username, password: decryptedPassword, allowPrivate: policy.allowPrivateHosts };
    // Resolve durable ownership before projecting any remote collection. This row is
    // scoped to the integration, not merely the collection URL.
    const sourceConnectionId = await ensureExternalSourceConnection({
      userId, kind: 'carddav', url: config.serverUrl, integrationId: source.id,
    });
    if (!sourceConnectionId) throw new Error('CardDAV source ownership could not be established');
    // Capture pruning candidates before HTTP. A collection created or changed
    // during discovery belongs to a newer local intent and is not evidence of absence.
    const candidates = await withDavSourceProjection(userId, 'addressbook', source.id, generation, async client => {
      await assertCardavSourceLease((sql, params) => client.query<{ ok: unknown }>(sql, params), userId, source.id, lease);
      return (await client.query<{ id: string; external_url: string; revision: string }>(
        `SELECT id, external_url, updated_at::text AS revision FROM address_books WHERE user_id = $1 AND source = 'carddav'
          AND source_connection_id = $2`, [userId, sourceConnectionId])).rows;
    });
    const snapshot = await discoverAddressBookSnapshot({ serverUrl: config.serverUrl, ...creds,
      ...(typeof config.homeSetUrl === 'string' ? { homeSetUrl: config.homeSetUrl } : {}) });
    const books = snapshot.collections;
    const present = new Set(snapshot.resourceUrls.map(normalizeDavCollectionUrl));
    const home = normalizeDavCollectionUrl(snapshot.homeUrl);
    // Do not merge/skip a surviving contact into a book this complete snapshot
    // no longer lists: retiring that old owner would remove the only local copy.
    // Cleanup still waits for all card reads and its revision/lease checks below.
    const missingBookIds = candidates.filter(book => {
      const url = normalizeDavCollectionUrl(book.external_url);
      return normalizeDavCollectionUrl(new URL('..', url).href) === home && !present.has(url);
    }).map(book => book.id);
    let contactCount = 0;
    for (const book of books) {
      const { count } = await syncBook(userId, book, config.dupMode || 'separate', creds, source.id, sourceConnectionId, lease, generation, missingBookIds);
      contactCount += count;
    }
    // Only a validated home-set snapshot can retire collections. A changed home
    // is a different scope even when the same credentials expose both directories.
    await withDavSourceProjection(userId, 'addressbook', source.id, generation, async client => {
      await assertCardavSourceLease((sql, params) => client.query<{ ok: unknown }>(sql, params), userId, source.id, lease);
      for (const book of candidates) {
        const url = normalizeDavCollectionUrl(book.external_url);
        if (normalizeDavCollectionUrl(new URL('..', url).href) !== home || present.has(url)) continue;
        const unchanged = await client.query(`SELECT id FROM address_books WHERE id = $1 AND user_id = $2
          AND source_connection_id = $3 AND external_url = $4 AND updated_at = $5::timestamptz FOR UPDATE`,
        [book.id, userId, sourceConnectionId, book.external_url, book.revision]);
        if (!unchanged.rows[0] || !await canRetireDavCollection(client, userId, 'addressbook', source.id, url, book.id)) continue;
        await retireDavAddressBook(client, userId, sourceConnectionId, book.id);
        await client.query(`UPDATE dav_collection_operations SET status = 'completed', updated_at = NOW()
          WHERE user_id = $1 AND kind = 'addressbook' AND source_id = $2 AND local_id = $3
            AND status IN ('pending', 'confirmed')`, [userId, source.id, book.id]);
      }
    });
    await saveCardavSyncStatus(userId, source.id, lease, { lastSyncAt: new Date().toISOString(), lastError: null, bookCount: books.length, contactCount }, generation);
    return { ok: true, bookCount: books.length, contactCount };
  } catch (caught) {
    const err = toAppError(caught);
    if (generation) {
      try {
        await saveCardavSyncStatus(userId, source.id, lease, { lastError: err.message, lastSyncAt: new Date().toISOString() }, generation);
      } catch (fenceError) {
        console.warn('CardDAV sync failure could not be recorded for its original source generation:', toAppError(fenceError).message);
      }
    }
    return { ok: false, error: err.message };
  } finally {
    // A completion makes the source immediately eligible; owner+generation prevents
    // an old worker from clearing a lease acquired by a newer one.
    await releaseCardavSourceLease(source.id, lease).catch(error => {
      console.warn('CardDAV sync lease release failed:', toAppError(error).message);
    });
  }
}

function syncSourceSingleFlight(userId: string, source: CardavSourceConfig) {
  const active = sourceFlights.get(source.id);
  if (active) return active;
  const flight = syncOneCardavSource(userId, source).finally(() => {
    if (sourceFlights.get(source.id) === flight) sourceFlights.delete(source.id);
  });
  sourceFlights.set(source.id, flight);
  return flight;
}

export async function syncUser(userId: string, sourceId?: string | null) {
  let sources = await listCardavConfigs(userId);
  // Legacy/test fallback: an older reader or a rolling deployment may expose only the old config query. Treat it
  // as the unlabelled source until all application instances know the labeled form.
  if (sources.length === 0) {
    const legacy = await getCardavConfig(userId, sourceId);
    if (legacy) sources = [{ id: sourceId ?? `legacy:${userId}`, label: null, config: legacy }];
  }
  const selected = sources.filter(source => source.config.enabled !== false && (!sourceId || source.id === sourceId));
  if (selected.length === 0) return { ok: false, error: 'not connected' };
  // Each source is independently single-flight. A `sync all` joins the same
  // flights as timers and source-specific API calls, so it cannot drop B because A runs.
  const results = await Promise.all(selected.map(async source => ({
    sourceId: source.id,
    label: source.label,
    ...(await syncSourceSingleFlight(userId, source)),
  })));
  const failed = results.filter(result => !result.ok);
  return {
    ok: failed.length === 0,
    sources: results,
    bookCount: results.reduce((sum, result) => sum + (result.bookCount ?? 0), 0),
    contactCount: results.reduce((sum, result) => sum + (result.contactCount ?? 0), 0),
    ...(failed.length ? { error: failed.map(result => result.error).filter(Boolean).join('; ') } : {}),
  };
}

// ── Scheduler ─────────────────────────────────────────────────────────────────

export function scheduleCardavUser(userId: string, intervalMin: string | number | null | undefined, sourceId?: string | null) {
  const effectiveSourceId = sourceId ?? `legacy:${userId}`;
  stopCardavUser(effectiveSourceId);
  const min = Math.max(15, Math.min(1440, parseInt(String(intervalMin ?? ''), 10) || DEFAULT_INTERVAL_MIN));
  const id = setInterval(() => {
    syncUser(userId, sourceId).catch(e => console.warn(`CardDAV sync failed for ${effectiveSourceId}:`, e.message));
  }, min * 60 * 1000);
  timers.set(effectiveSourceId, { userId, interval: id });
}

/** Stop one source's timer without affecting the user's other CardDAV sources. */
export function stopCardavUser(sourceId: string) {
  const timer = timers.get(sourceId);
  if (timer) { clearInterval(timer.interval); timers.delete(sourceId); }
}

/** Stop every timer owned by a deleted user, including all labelled sources. */
export function stopCardavUserSources(userId: string) {
  for (const [sourceId, timer] of timers) {
    if (timer.userId === userId) stopCardavUser(sourceId);
  }
}

export async function startCardavScheduler() {
  try {
    const rows = await query<{ id: string; user_id: string; config?: { serverUrl?: string | null; intervalMin?: number | null; enabled?: boolean } | null }>("SELECT id, user_id, config FROM user_integrations WHERE provider = 'carddav'");
    for (const row of rows.rows) {
      if (row.config?.serverUrl && row.config.enabled !== false) scheduleCardavUser(row.user_id, row.config?.intervalMin, row.id);
    }
    if (rows.rows.length) console.log(`CardDAV: scheduled sync for ${rows.rows.length} source(s)`);
  } catch (caught) {
    const err = toAppError(caught);
    console.warn('CardDAV scheduler start failed:', err.message);
  }
}
