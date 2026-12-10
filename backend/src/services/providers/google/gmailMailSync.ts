import { populatedMessageSql, visiblePhysicalMessageSql } from '../../messageVisibility.js';
import { deferMailFlagReadback } from '../../mailFlagState.js';
import { publishMailStateChanged } from '../../mailStateEvents.js';
import type { PoolClient } from 'pg';
import { query, withSavepoint, withTransaction } from '../../db.js';
import { toAppError } from '../../../utils/errors.js';
import { ProviderAuthError } from '../../providerAuthService.js';
import {
  acquireSyncLease,
  commitSyncCheckpoint,
  ensureSyncState,
  failSyncRun,
  finishSyncRun,
  readSyncState,
  releaseSyncLease,
  renewSyncLease,
  SyncLeaseLostError,
  withFencedSyncLease,
} from '../../syncCoordinator.js';
import { GoogleApiError } from './googleApiClient.js';
import type { GoogleApiOptions } from './googleApiClient.js';
import { fetchGmailLabels, gmailFolderPathMap, primaryFolderPathForGmailLabels } from './gmailLabels.js';
import type { GmailLabel, LocalMailFolder } from './gmailLabels.js';
import {
  fetchGmailHistoryPage,
  fetchGmailMessageIds,
  fetchGmailMessage,
  fetchGmailProfileHistoryId,
  fetchGmailThread,
  gmailHistoryChanges,
  localMessageForGmailMessage,
  providerUidForGmailMessage,
} from './gmailMail.js';
import type { GmailMessage, GmailMessageListEntry, GmailThread, LocalGmailMessage } from './gmailMail.js';
import { applyIngestRulesToRows } from '../../providerIngestRules.js';
import { scheduleProviderMailNotifications } from '../../providerMailNotifications.js';
import { persistConversationCopiesForRows } from '../../conversationRowIngest.js';
import type { ConversationAccountRow } from '../../conversationRowIngest.js';
import type { FetchLike, GoogleConfig } from '../../providerAuthService.js';
import { mapConcurrent } from '../../../utils/mapConcurrent.js';

/**
 * Gmail **label discovery** (P08, first slice).
 *
 * The first step of the Gmail API vertical: a connected mailbox's labels become the
 * local `folders` rows the rest of the application already reads, and each label is
 * linked to its Gmail label id through `integration_collections` (`kind =
 * 'mail_label'`, a value migration 0101 already declares), so a message sync has
 * somewhere to put its cursor, a rename is recognised as a rename, and the folder a
 * move must add/remove is addressable by the provider's own id.
 *
 * A label listing is a full snapshot rather than a delta — Gmail has no label delta
 * — and a label tree is small enough that a snapshot is the simpler correct answer.
 * The run still takes the P03 sync lease, so two passes cannot interleave.
 *
 * A label that disappeared from Gmail is reconciled rather than left behind: its
 * collection and local folder go, and the messages that were filed under it are
 * **re-homed** to the next mailbox their stored label set names, or removed from
 * the local view when the message is now archived. Messages are never deleted
 * merely because a label was; a Gmail message is in several places at once and
 * dropping it would lose mail the user still has.
 */

export interface GmailLabelSyncResult {
  accountId: string;
  /** Folder-bearing labels in the provider's listing. */
  labels: number;
  /** False when the listing matched the local projection, so no apply ran. */
  changed: boolean;
  created: number;
  updated: number;
  renamed: number;
  /** Local folders removed because their Gmail label no longer exists. */
  deleted: number;
  /** Messages re-homed or removed from the local view by that reconciliation. */
  relocatedMessages: number;
}

interface LabelContext {
  userId: string;
  connectionId: string;
  accountId: string;
}

/**
 * Bounded Gmail reads: enough to hide the round-trip latency, few enough to stay
 * well inside the per-user quota. The same limit is used by the baseline and the
 * history delta, so a mailbox's read pattern does not depend on which mode it is in.
 */
export const GMAIL_FETCH_CONCURRENCY = 6;

/**
 * How often the expensive maintenance passes (a full folder-count aggregate and
 * the visibility reconciliation) may run without an actual change. A run that
 * changed rows always runs them; an idle run only refreshes them this often.
 */
export const GMAIL_MAINTENANCE_INTERVAL_MS = 15 * 60_000;

const gmailFolderCountsRefreshedAt = new Map<string, number>();
const gmailVisibilityReconciledAt = new Map<string, number>();

/** Whether a time-gated maintenance pass is due for one account. */
export function gmailMaintenanceDue(
  lastAt: ReadonlyMap<string, number>,
  accountId: string,
  intervalMs: number,
  now = Date.now(),
): boolean {
  const last = lastAt.get(accountId);
  return last === undefined || now - last >= intervalMs;
}

/**
 * Serialize the label and message work of one Gmail account in this process.
 *
 * The two syncs use different sync-state rows (and therefore different leases),
 * so the lease alone cannot keep a push-hint label snapshot from overlapping the
 * history delta of the same mailbox. The lock is per account, held for the whole
 * run, and a failed holder never blocks the next one.
 */
const gmailAccountQueues = new Map<string, Promise<unknown>>();

/** Whether this process is currently running a Gmail sync (label or message pass)
 * for the account. Used to pause speculative body prefetch while sync owns the mailbox. */
export function isGmailAccountSyncRunning(accountId: string): boolean {
  return gmailAccountQueues.has(accountId);
}

export async function withGmailAccountLock<T>(accountId: string, run: () => Promise<T>): Promise<T> {
  const previous = gmailAccountQueues.get(accountId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  // The queue entry resolves when this holder releases, so the next caller waits
  // for the whole run rather than for the lock request.
  const queued = previous.catch(() => {}).then(() => current);
  gmailAccountQueues.set(accountId, queued);
  await previous.catch(() => {});
  try {
    return await run();
  } finally {
    release();
    if (gmailAccountQueues.get(accountId) === queued) gmailAccountQueues.delete(accountId);
  }
}

/** The Gmail mail accounts of one connection belong to a single owner. */
/**
 * The mailboxes a connection's sync should cover.
 *
 * The account is matched by its own link **or** by the connection's verified identity, because an identity can
 * have more than one connection row: the one its cutover created and the one a consent stored scopes on. The
 * features are read through the account's link, while the scheduler walks the connection that holds the
 * collections — and requiring the account's link to equal *that* id returned nothing at all, which is how a
 * native mailbox reported as connected stopped fetching mail entirely ("total silence" with no error, because
 * there was no account to synchronise).
 */
export async function listGmailMailAccounts(client: PoolClient, input: { userId: string; connectionId: string }): Promise<string[]> {
  const result = await client.query<{ id: string }>(
    `SELECT a.id FROM email_accounts a
      WHERE a.user_id = $1 AND a.mail_transport = 'gmail_api' AND a.enabled = true
        AND (
          a.provider_connection_id = $2
          OR EXISTS (
            SELECT 1
              FROM integration_collections ic
              LEFT JOIN folders f ON f.id = ic.local_folder_id
             WHERE ic.user_id = $1
               AND ic.connection_id = $2
               AND ic.kind = 'mail_label'
               AND (ic.account_id = a.id OR f.account_id = a.id)
          )
          OR lower(a.email_address) = lower(COALESCE((
            SELECT c.provider_user_id FROM provider_connections c WHERE c.id = $2 AND c.user_id = $1
          ), ''))
        )
      ORDER BY a.created_at ASC`,
    [input.userId, input.connectionId],
  );
  return result.rows.map(row => row.id);
}

/** One stored label link joined to its local folder (folder columns are null when it is gone). */
interface StoredGmailLabel {
  collection_id: string;
  remote_id: string;
  local_folder_id: string | null;
  folder_id: string | null;
  path: string | null;
  name: string | null;
  delimiter: string | null;
  special_use: string | null;
  total_count: number | null;
  unread_count: number | null;
}

/** A label that disappeared from Gmail and still owns a local folder to retire. */
export interface GmailDeletedLabel {
  collectionId: string;
  path: string;
}

/**
 * Every stored label link of the connection, with its folder when the folder
 * belongs to this account. One read replaces the per-label link+folder lookups.
 */
async function loadStoredGmailLabels(client: PoolClient, context: LabelContext): Promise<StoredGmailLabel[]> {
  const result = await client.query<StoredGmailLabel>(
    `SELECT DISTINCT ON (ic.remote_id)
            ic.id AS collection_id, ic.remote_id, ic.local_folder_id,
            f.id AS folder_id, f.path, f.name, f.delimiter, f.special_use, f.total_count, f.unread_count
       FROM integration_collections ic
       LEFT JOIN folders f ON f.id = ic.local_folder_id AND f.account_id = $2
      WHERE ic.connection_id = $1 AND ic.kind = 'mail_label'
      ORDER BY ic.remote_id, ic.id`,
    [context.connectionId, context.accountId],
  );
  return result.rows;
}

/** How many message rows one re-home batch locks and rewrites. */
export const GMAIL_REHOME_BATCH = 500;

/**
 * Re-home the messages filed under a label that no longer exists.
 *
 * The stored `provider_labels` is the authority: it is the label id set Gmail
 * reported for the message when it was ingested. A message that still carries
 * another mailbox label is moved to it; a message that now names no mailbox is
 * archived, which is the state this adapter models by **not** keeping a local
 * folder row. Preserve its physical identity and flags in the virtual Archive;
 * deleting a label is not evidence that its messages were deleted.
 *
 * A row with no stored label set (an IMAP-ingested row, or one written before
 * migration 0111) is left untouched: deleting it would be guessing.
 *
 * The former loop locked and updated every message of the label in one
 * transaction. This walks the same rows by id in bounded, committed batches and
 * moves each batch with one statement per outcome, so a mailbox with a large
 * label cannot hold the ingest path for minutes. A re-run after a crash simply
 * continues: moved rows no longer match the label, archived rows are a no-op.
 */
async function rehomeMessagesFromDeletedLabel(
  context: LabelContext,
  removedPath: string,
  pathByLabelId: ReadonlyMap<string, string>,
  fenced: <T>(run: (client: PoolClient) => Promise<T>) => Promise<T>,
): Promise<number> {
  let changed = 0;
  let afterId: string | null = null;
  for (;;) {
    const batch = await fenced(async client => {
      const rows = await client.query<{ id: string; provider_labels: string[] | null }>(
        `SELECT id, provider_labels FROM messages
          WHERE account_id = $1 AND folder = $2 AND provider_labels IS NOT NULL
            AND ($3::uuid IS NULL OR id > $3)
          ORDER BY id LIMIT $4 FOR UPDATE`,
        [context.accountId, removedPath, afterId, GMAIL_REHOME_BATCH],
      );
      if (!rows.rows.length) return { processed: 0, changed: 0, lastId: null as string | null };
      const archived: string[] = [];
      const moves: Array<{ id: string; destination: string }> = [];
      for (const row of rows.rows) {
        const destination = primaryFolderPathForGmailLabels(row.provider_labels ?? [], pathByLabelId);
        if (destination === null) archived.push(row.id);
        else if (destination !== removedPath) moves.push({ id: row.id, destination });
      }
      let batchChanged = 0;
      if (archived.length) {
        // Already-archived rows stay untouched, so a resumed batch is not rewritten.
        const result = await client.query(
          'UPDATE messages SET is_archived = true WHERE id = ANY($1::uuid[]) AND folder = $2 AND is_archived = false',
          [archived, removedPath],
        );
        batchChanged += result.rowCount ?? 0;
      }
      if (moves.length) {
        const result = await client.query(
          `UPDATE messages m SET folder = v.destination, synced_at = NOW()
             FROM unnest($2::uuid[], $3::text[]) AS v(id, destination)
            WHERE m.id = v.id AND m.folder = $1`,
          [removedPath, moves.map(move => move.id), moves.map(move => move.destination)],
        );
        batchChanged += result.rowCount ?? 0;
      }
      return { processed: rows.rows.length, changed: batchChanged, lastId: rows.rows[rows.rows.length - 1]!.id };
    });
    changed += batch.changed;
    if (batch.processed < GMAIL_REHOME_BATCH) break;
    afterId = batch.lastId;
  }
  return changed;
}

/**
 * Retire the labels that a complete snapshot no longer lists.
 *
 * Runs after the label-apply transaction commits and re-homes in short fenced
 * batches; the folder and its link are removed only once every message has been
 * settled. A crash in between leaves the stale link in place, so the next run
 * repeats the (idempotent) re-home instead of losing it.
 */
export async function reconcileDeletedGmailLabels(
  context: LabelContext,
  labels: readonly GmailDeletedLabel[],
  pathByLabelId: ReadonlyMap<string, string>,
  fenced: <T>(run: (client: PoolClient) => Promise<T>) => Promise<T>,
): Promise<number> {
  let relocated = 0;
  for (const label of labels) {
    relocated += await rehomeMessagesFromDeletedLabel(context, label.path, pathByLabelId, fenced);
    await fenced(async client => {
      await client.query('DELETE FROM folders WHERE account_id = $1 AND path = $2', [context.accountId, label.path]);
      await client.query('DELETE FROM integration_collections WHERE id = $1', [label.collectionId]);
      await refreshGmailFolderCounts(client, context.accountId);
    });
  }
  return relocated;
}

/** Match the list's physical copies and label memberships, not absent labels.list counters. */
export async function refreshGmailFolderCounts(client: PoolClient, accountId: string): Promise<void> {
  await client.query(`WITH visible AS MATERIALIZED (
    SELECT m.id,m.folder,m.is_archived,m.is_read FROM messages m
    WHERE m.account_id=$1 AND m.is_deleted=false AND (${visiblePhysicalMessageSql}) AND (${populatedMessageSql})
  ), membership AS (
    SELECT id,is_read,folder AS path FROM visible WHERE is_archived=false
    UNION
    SELECT v.id,v.is_read,ml.folder_path FROM visible v JOIN message_labels ml ON ml.message_id=v.id
      WHERE ml.account_id=$1 AND ml.folder_path IS NOT NULL AND v.is_archived=false
    UNION
    SELECT id,is_read,'Archive' FROM visible WHERE is_archived=true
  ), counts AS (
    SELECT path,COUNT(*)::int AS total,COUNT(*) FILTER(WHERE is_read=false)::int AS unread
    FROM membership GROUP BY path
  ), expected AS (
    SELECT f.id,COALESCE(c.total,0) AS total,COALESCE(c.unread,0) AS unread
    FROM folders f LEFT JOIN counts c ON c.path=f.path WHERE f.account_id=$1
  ) UPDATE folders f SET total_count=e.total,unread_count=e.unread
    FROM expected e WHERE f.id=e.id AND (f.total_count IS DISTINCT FROM e.total OR f.unread_count IS DISTINCT FROM e.unread)`, [accountId]);
}

/**
 * Apply a whole label snapshot for one account inside one transaction.
 *
 * The snapshot is diffed against the stored projection first: a label whose
 * identity, path and display data did not change writes nothing, and the
 * remaining folders, links and renames are written with one set-based statement
 * per kind instead of five round trips per label.
 *
 * `complete` says whether the listing was the provider's whole label set. A
 * truncated listing must not be read as "every other label was deleted", so
 * reconciliation only runs on a complete snapshot. A deleted label's messages are
 * re-homed after this transaction commits (see
 * {@link reconcileDeletedGmailLabels}); its folder and link are only retired then.
 */
export async function applyGmailMailLabels(
  client: PoolClient,
  context: LabelContext,
  folders: ReadonlyMap<string, LocalMailFolder>,
  options: { complete?: boolean } = {},
): Promise<{ created: number; updated: number; renamed: number; deleted: number; relocatedMessages: number; pendingDeletedLabels: GmailDeletedLabel[] }> {
  const totals = { created: 0, updated: 0, renamed: 0, deleted: 0, relocatedMessages: 0, pendingDeletedLabels: [] as GmailDeletedLabel[] };
  const stored = await loadStoredGmailLabels(client, context);
  const storedByRemoteId = new Map(stored.map(row => [row.remote_id, row]));
  const creates: Array<{ remoteId: string; local: LocalMailFolder; collectionId: string | null }> = [];
  const updates: Array<{ folderId: string; local: LocalMailFolder }> = [];
  const renames: Array<{ folderId: string; collectionId: string; previousPath: string; local: LocalMailFolder }> = [];

  for (const [remoteId, local] of folders) {
    const row = storedByRemoteId.get(remoteId);
    // A folder deleted locally is recreated from the source on the next run.
    const folderId = row?.folder_id ?? null;
    if (!row || !folderId) {
      creates.push({ remoteId, local, collectionId: row?.collection_id ?? null });
      continue;
    }
    if (row.path === local.path) {
      if (row.name !== local.name || (row.delimiter ?? '/') !== local.delimiter || (row.special_use ?? null) !== local.specialUse) {
        updates.push({ folderId, local });
      }
      continue;
    }
    renames.push({ folderId, collectionId: row.collection_id, previousPath: row.path ?? '', local });
  }

  if (updates.length) {
    await client.query(
      `UPDATE folders f
          SET name = v.name, delimiter = v.delimiter, special_use = v.special_use,
              total_count = v.total_count, unread_count = v.unread_count, updated_at = NOW()
         FROM unnest($2::uuid[], $3::text[], $4::text[], $5::text[], $6::int[], $7::int[])
              AS v(id, name, delimiter, special_use, total_count, unread_count)
        WHERE f.id = v.id AND f.account_id = $1`,
      [context.accountId, updates.map(entry => entry.folderId), updates.map(entry => entry.local.name),
        updates.map(entry => entry.local.delimiter), updates.map(entry => entry.local.specialUse),
        updates.map(entry => entry.local.totalCount), updates.map(entry => entry.local.unreadCount)],
    );
    totals.updated += updates.length;
  }

  if (creates.length) {
    const inserted = await client.query<{ id: string; path: string }>(
      `INSERT INTO folders (account_id, path, name, delimiter, special_use, total_count, unread_count)
       SELECT $1, v.path, v.name, v.delimiter, v.special_use, v.total_count, v.unread_count
         FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::int[], $7::int[])
              AS v(path, name, delimiter, special_use, total_count, unread_count)
       ON CONFLICT (account_id, path) DO UPDATE SET
         name = EXCLUDED.name, delimiter = EXCLUDED.delimiter, special_use = EXCLUDED.special_use,
         total_count = EXCLUDED.total_count, unread_count = EXCLUDED.unread_count, updated_at = NOW()
       RETURNING id, path`,
      [context.accountId, creates.map(entry => entry.local.path), creates.map(entry => entry.local.name),
        creates.map(entry => entry.local.delimiter), creates.map(entry => entry.local.specialUse),
        creates.map(entry => entry.local.totalCount), creates.map(entry => entry.local.unreadCount)],
    );
    const folderIdByPath = new Map(inserted.rows.map(row => [row.path, row.id]));
    const folderIdOf = (local: LocalMailFolder): string => {
      const folderId = folderIdByPath.get(local.path);
      if (!folderId) throw new Error('Could not create the Gmail label folder');
      return folderId;
    };
    const linked = creates.filter(entry => entry.collectionId !== null);
    if (linked.length) {
      await client.query(
        `UPDATE integration_collections ic
            SET local_folder_id = v.folder_id, account_id = COALESCE(ic.account_id, $3), updated_at = NOW()
           FROM unnest($4::uuid[], $5::uuid[]) AS v(collection_id, folder_id)
          WHERE ic.id = v.collection_id AND (ic.account_id IS NULL OR ic.account_id = $3)`,
        [context.userId, context.connectionId, context.accountId,
          linked.map(entry => entry.collectionId), linked.map(entry => folderIdOf(entry.local))],
      );
    }
    const unlinked = creates.filter(entry => entry.collectionId === null);
    if (unlinked.length) {
      await client.query(
        `INSERT INTO integration_collections
           (user_id, connection_id, account_id, kind, remote_id, local_folder_id, enabled, source_access, user_access, dav_mode)
         SELECT $1, $2, $3, 'mail_label', v.remote_id, v.folder_id, true, 'read_only', 'source', 'off'
           FROM unnest($4::text[], $5::uuid[]) AS v(remote_id, folder_id)
         ON CONFLICT DO NOTHING`,
        [context.userId, context.connectionId, context.accountId,
          unlinked.map(entry => entry.remoteId), unlinked.map(entry => folderIdOf(entry.local))],
      );
    }
    totals.created += creates.length;
  }

  // A rename is rare and order-sensitive (two labels can exchange paths), so it
  // stays one label at a time; its message moves are set-based.
  for (const rename of renames) {
    // A path conflict means another folder now owns the new path; resolve it by
    // taking the path over rather than failing the whole run.
    await client.query('DELETE FROM folders WHERE account_id = $1 AND path = $2 AND id <> $3', [context.accountId, rename.local.path, rename.folderId]);
    await client.query(
      `UPDATE folders
          SET path = $2, name = $3, delimiter = $4, special_use = $5, total_count = $6, unread_count = $7, updated_at = NOW()
        WHERE id = $1`,
      [rename.folderId, rename.local.path, rename.local.name, rename.local.delimiter, rename.local.specialUse, rename.local.totalCount, rename.local.unreadCount],
    );
    const moved = await client.query('UPDATE messages SET folder = $2 WHERE account_id = $1 AND folder = $3', [context.accountId, rename.local.path, rename.previousPath]);
    // Mailbox reads and folder counts join label memberships by path, so a
    // renamed label must move them in the same transaction as the messages.
    await client.query('UPDATE message_labels SET folder_path = $2 WHERE account_id = $1 AND folder_path = $3', [context.accountId, rename.local.path, rename.previousPath]);
    await client.query(
      `UPDATE integration_collections SET account_id = COALESCE(account_id, $2), updated_at = NOW()
        WHERE id = $1 AND (account_id IS NULL OR account_id = $2)`,
      [rename.collectionId, context.accountId],
    );
    totals.renamed += 1;
    totals.relocatedMessages += moved.rowCount ?? 0;
  }

  if (options.complete !== false) {
    const stale = await client.query<{ id: string; remote_id: string; path: string | null }>(
      `SELECT ic.id, ic.remote_id, f.path
         FROM integration_collections ic
         LEFT JOIN folders f ON f.id = ic.local_folder_id
        WHERE ic.connection_id = $1 AND ic.account_id = $2 AND ic.kind = 'mail_label'
          AND ic.remote_id <> ALL($3::text[])`,
      [context.connectionId, context.accountId, [...folders.keys()]],
    );
    for (const row of stale.rows) {
      if (row.path) totals.pendingDeletedLabels.push({ collectionId: row.id, path: row.path });
      else await client.query('DELETE FROM integration_collections WHERE id = $1', [row.id]);
      totals.deleted += 1;
    }
  }

  // A label that was only re-applied unchanged cannot have moved a message; the
  // aggregate is reserved for a snapshot that created or renamed one. Deferred
  // deletions refresh the counts once their messages are re-homed.
  if (totals.created || totals.renamed) await refreshGmailFolderCounts(client, context.accountId);
  return totals;
}

/**
 * Discover the labels of every Gmail API account on one connection.
 *
 * A connection with no Gmail API mail account is a no-op rather than an error: the
 * provider connection also serves calendars and contacts.
 */
export async function syncGmailMailLabels(input: {
  userId: string;
  connectionId: string;
  config: GoogleConfig;
  fetchImpl?: FetchLike;
  owner?: string;
}): Promise<GmailLabelSyncResult[]> {
  const accountIds = await withTransaction(client => listGmailMailAccounts(client, {
    userId: input.userId,
    connectionId: input.connectionId,
  }));

  const results: GmailLabelSyncResult[] = [];
  for (const accountId of accountIds) {
    results.push(await syncGmailMailLabelsForAccount({ ...input, accountId }));
  }
  return results;
}

/**
 * Whether a provider label snapshot differs from the local label projection.
 *
 * `labels.list` is a full snapshot, so the cheap comparison of ids, paths and
 * display data decides whether the expensive apply (and its count aggregate) is
 * needed at all. A truncated listing is never considered unchanged.
 */
async function gmailLabelSnapshotChanged(
  client: PoolClient,
  context: LabelContext,
  folders: ReadonlyMap<string, LocalMailFolder>,
): Promise<boolean> {
  const existing = await client.query<{ remote_id: string; path: string | null; name: string | null; special_use: string | null }>(
    `SELECT ic.remote_id, f.path, f.name, f.special_use
       FROM integration_collections ic
       LEFT JOIN folders f ON f.id = ic.local_folder_id
      WHERE ic.connection_id = $1 AND ic.kind = 'mail_label'
        AND (ic.account_id = $2 OR (ic.account_id IS NULL AND f.account_id = $2))`,
    [context.connectionId, context.accountId],
  );
  if (existing.rows.length !== folders.size) return true;
  const byId = new Map(existing.rows.map(row => [row.remote_id, row]));
  for (const [remoteId, local] of folders) {
    const row = byId.get(remoteId);
    if (!row || row.path !== local.path || row.name !== local.name || (row.special_use ?? null) !== local.specialUse) return true;
  }
  return false;
}

/** Discover the labels of one Gmail API account under the P03 sync lease. */
export async function syncGmailMailLabelsForAccount(input: {
  userId: string;
  connectionId: string;
  accountId: string;
  config: GoogleConfig;
  fetchImpl?: FetchLike;
  owner?: string;
}): Promise<GmailLabelSyncResult> {
  // The label snapshot and the history delta use different leases; this lock
  // keeps them from overlapping inside this process.
  return withGmailAccountLock(input.accountId, () => syncGmailMailLabelsForAccountLocked(input));
}

async function syncGmailMailLabelsForAccountLocked(input: {
  userId: string;
  connectionId: string;
  accountId: string;
  config: GoogleConfig;
  fetchImpl?: FetchLike;
  owner?: string;
}): Promise<GmailLabelSyncResult> {
  const syncStateId = await withTransaction(client => ensureSyncState(client, {
    userId: input.userId,
    connectionId: input.connectionId,
    accountId: input.accountId,
    feature: 'mail',
    coverage: 'labels',
  }));

  const owner = input.owner ?? `gmail-labels:${input.accountId}`;
  const lease = await withTransaction(client => acquireSyncLease(client, { syncStateId, owner }));
  if (!lease) {
    throw new GoogleApiError({
      code: 'SYNC_ALREADY_RUNNING',
      message: 'Another Gmail label sync is already running for this account',
      status: 409,
      retryable: true,
    });
  }

  const api: GoogleApiOptions = {
    userId: input.userId,
    connectionId: input.connectionId,
    config: input.config,
    owner,
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  };
  const context: LabelContext = {
    userId: input.userId,
    connectionId: input.connectionId,
    accountId: input.accountId,
  };

  try {
    const { labels, complete } = await fetchGmailLabels(api);
    const mapped = gmailFolderPathMap(labels);
    // `labels.list` is a snapshot: when ids, paths and display data are all
    // unchanged, the apply (and the folder-count aggregate it can trigger) is
    // pure overhead. A truncated listing is never treated as unchanged.
    const unchanged = complete && !await withTransaction(client => gmailLabelSnapshotChanged(client, context, mapped));
    const applied = unchanged
      ? { created: 0, updated: 0, renamed: 0, deleted: 0, relocatedMessages: 0, pendingDeletedLabels: [] as GmailDeletedLabel[] }
      : await withFencedSyncLease({ syncStateId, generation: lease.generation, run: client => applyGmailMailLabels(client, context, mapped, { complete }) });
    // Retire deleted labels after the apply transaction commits: each re-home
    // batch is short and fenced, so one large label cannot hold ingest for minutes.
    const pathByLabelId = new Map([...mapped].map(([remoteId, local]) => [remoteId, local.path]));
    const relocatedMessages = applied.relocatedMessages + await reconcileDeletedGmailLabels(
      context, applied.pendingDeletedLabels, pathByLabelId,
      run => withFencedSyncLease({ syncStateId, generation: lease.generation, run }),
    );
    // The label snapshot completed its declared scope, so this is a finished run, not a progress checkpoint.
    const committed = await withTransaction(async client => {
      const saved = await commitSyncCheckpoint(client, {
        syncStateId,
        generation: lease.generation,
        clearPageCheckpoint: true,
        lastErrorCode: null,
      });
      if (!saved) return false;
      return finishSyncRun(client, { syncStateId, generation: lease.generation, lastErrorCode: null });
    });
    if (!committed) {
      throw new GoogleApiError({
        code: 'MUTATION_OUTCOME_UNKNOWN',
        message: 'The sync lease was lost before the label snapshot could be recorded',
        status: 409,
      });
    }
    await withTransaction(client => releaseSyncLease(client, { syncStateId, generation: lease.generation })).catch(() => {});
    return {
      accountId: input.accountId,
      labels: mapped.size,
      changed: !unchanged,
      created: applied.created,
      updated: applied.updated,
      renamed: applied.renamed,
      deleted: applied.deleted,
      relocatedMessages,
    };
  } catch (caught) {
    // See the Graph mail sync: an authorization failure is a `ProviderAuthError`, not a `GoogleApiError`, and
    // reporting it as INTERNAL_ERROR hides the instruction the user needs.
    const code = caught instanceof GoogleApiError || caught instanceof ProviderAuthError || caught instanceof SyncLeaseLostError ? caught.code : 'INTERNAL_ERROR';
    await withTransaction(client => failSyncRun(client, { syncStateId, generation: lease.generation, errorCode: code })).catch(() => {});
    throw caught;
  }
}

/**
 * The Gmail label id a local folder path projects from.
 *
 * A move addresses a label by the provider's own id, and everything above this
 * layer addresses a folder by its local path, so the link the label slice created
 * (`integration_collections.local_folder_id` ↔ `remote_id`) is read backwards
 * here. `null` means the path is not a label this connection discovered, which is a
 * refusal rather than an invitation to guess.
 */
export async function gmailLabelIdForPath(input: { connectionId: string; accountId: string; path: string }): Promise<string | null> {
  const result = await query<{ remote_id: string }>(
    `SELECT ic.remote_id
       FROM integration_collections ic
       JOIN folders f ON f.id = ic.local_folder_id
      WHERE ic.connection_id = $1
        AND ic.kind = 'mail_label'
        AND f.path = $3
        AND (ic.account_id = $2 OR (ic.account_id IS NULL AND f.account_id = $2))
      LIMIT 1`,
    [input.connectionId, input.accountId, input.path],
  );
  return result.rows[0]?.remote_id ?? null;
}

/**
 * Every local path's label id for one connection, resolved once for a batch.
 *
 * A bulk move needs the destination and each source path of every message; asking
 * per message repeats the same catalog read hundreds of times. This is the inverse
 * of {@link gmailFolderPathByLabelId}, so it answers the same question as
 * {@link gmailLabelIdForPath} for every path with one query.
 */
export async function gmailLabelIdsByPath(input: { connectionId: string; accountId: string }): Promise<Map<string, string>> {
  const pathByLabelId = await gmailFolderPathByLabelId(input);
  const labelIdByPath = new Map<string, string>();
  for (const [labelId, path] of pathByLabelId) labelIdByPath.set(path, labelId);
  return labelIdByPath;
}

/** The folder-bearing labels of one account as the message sync reads them. */
export interface GmailFolderTarget {
  collectionId: string;
  remoteId: string;
  folderPath: string;
}

export async function listGmailFolderTargets(client: PoolClient, input: { connectionId: string; accountId: string }): Promise<GmailFolderTarget[]> {
  const result = await client.query<{ collection_id: string; remote_id: string; path: string }>(
    `SELECT ic.id AS collection_id, ic.remote_id, f.path
       FROM integration_collections ic
       JOIN folders f ON f.id = ic.local_folder_id
      WHERE ic.connection_id = $1
        AND ic.kind = 'mail_label'
        AND ic.enabled = true
        AND (ic.account_id = $2 OR (ic.account_id IS NULL AND f.account_id = $2))
      ORDER BY f.path`,
    [input.connectionId, input.accountId],
  );
  return result.rows.map(row => ({ collectionId: row.collection_id, remoteId: row.remote_id, folderPath: row.path }));
}

/** The label ids that are mailboxes for this account, as a path lookup. */
export async function gmailFolderPathByLabelId(input: { connectionId: string; accountId: string }): Promise<Map<string, string>> {
  const result = await query<{ remote_id: string; path: string }>(
    `SELECT ic.remote_id, f.path
       FROM integration_collections ic
       JOIN folders f ON f.id = ic.local_folder_id
      WHERE ic.connection_id = $1
        AND ic.kind = 'mail_label'
        AND (ic.account_id = $2 OR (ic.account_id IS NULL AND f.account_id = $2))`,
    [input.connectionId, input.accountId],
  );
  const map = new Map<string, string>();
  for (const row of result.rows) map.set(row.remote_id, row.path);
  return map;
}

// ── Message and thread ingest ────────────────────────────────────────────────

/**
 * Gmail **message and thread ingest** (P08, second slice).
 *
 * Gmail is read the way its own API models it: a mailbox-wide **history cursor**
 * (`users.history.list` from a stored `historyId`) names the threads that changed,
 * and each changed thread is re-read whole so the projector can derive every
 * message's current primary folder from its current label set. A first run has no
 * cursor and builds a **baseline** from `users.messages.list` per mailbox label,
 * recording the mailbox's `historyId` *before* it starts so every change that
 * happens while it runs is replayed afterwards rather than lost.
 *
 * Two rules are inherited deliberately from the IMAP/Graph paths rather than
 * invented: the `*_changed_at` local-wins window, so a flag the user just changed is
 * not reverted by a sync that read the provider before the change landed; and an
 * expired history id (Gmail answers `404`) rebuilding the mailbox from a baseline
 * **and reconciling**, because a plain re-read would miss whatever was deleted while
 * the cursor was unusable.
 *
 * A baseline is resumable: its position (label, page token and the captured history
 * id) lives in the sync state's `page_checkpoint`, so a mailbox larger than one run's
 * budget continues from where it stopped instead of restarting, and the cursor is
 * only advanced once every label has been listed.
 */

export interface GmailMailMessageSyncResult {
  accountId: string;
  /** Mailbox labels the run wrote messages for. */
  labels: number;
  created: number;
  updated: number;
  deleted: number;
  skipped: number;
  /** True when this run rebuilt from a baseline (first run, or an expired cursor). */
  fullSync: boolean;
  /** True when the baseline stopped at its budget and a later run must continue it. */
  incomplete: boolean;
  /** The mailbox history id stored after the run. */
  cursor: string | null;
  mode: 'baseline' | 'incremental';
}

/** The local-wins window the IMAP path uses, in seconds. */
const LOCAL_WINS_SECONDS = 30;
/** Threads one run may read. A larger baseline resumes; a larger delta rebuilds. */
export const GMAIL_MAX_THREADS_PER_RUN = 1000;
const MAX_LIST_PAGES_PER_LABEL = 200;
const MAX_HISTORY_PAGES = 200;

/** The context one thread or folder is applied in. */
export interface GmailMessageContext {
  accountId: string;
  /** The account's folder-bearing labels, as label id → local path. */
  pathByLabelId: ReadonlyMap<string, string>;
  /** Overridable in tests; the API host is what the provider namespace records. */
  host?: string;
  /** Only the current-read repair may restore a hidden projection. */
  verifiedVisibility?: boolean;
}

/** The baseline's own resume position. */
interface GmailBaselineCheckpoint {
  /** Stable scan target id (`label:<remote id>` or the account-wide `all`). */
  targetId: string | null;
  pageToken: string | null;
  startHistoryId: string | null;
  baselineRunId: string | null;
  processedThreadIds: string[];
}

interface GmailBaselineTarget {
  id: string;
  remoteId: string | null;
  folderPath: string | null;
  accountWide: boolean;
}

function parseBaselineCheckpoint(raw: string | null): GmailBaselineCheckpoint | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object') return null;
    const candidate = parsed as Record<string, unknown>;
    const legacyLabelId = typeof candidate.labelId === 'string' ? candidate.labelId : null;
    return {
      // A checkpoint written before baseline generations is parsed for backwards
      // compatibility; runBaseline restarts it because it has no durable seen set.
      targetId: typeof candidate.targetId === 'string' ? candidate.targetId : legacyLabelId ? `label:${legacyLabelId}` : null,
      pageToken: typeof candidate.pageToken === 'string' ? candidate.pageToken : null,
      startHistoryId: typeof candidate.startHistoryId === 'string' ? candidate.startHistoryId : null,
      baselineRunId: typeof candidate.baselineRunId === 'string' ? candidate.baselineRunId : null,
      processedThreadIds: Array.isArray(candidate.processedThreadIds)
        ? candidate.processedThreadIds.filter((id): id is string => typeof id === 'string')
        : [],
    };
  } catch {
    // A checkpoint written by another version, or a truncated one, is not a reason to
    // fail the sync: the run starts the baseline again from the beginning.
    return null;
  }
}

/**
 * Upsert one Gmail message.
 *
 * The `ON CONFLICT` target is the partial provider-identity index: an identical
 * message is updated in place, so re-reading the same thread changes nothing. A `uid`
 * collision — astronomically unlikely, and possible only between two *different*
 * provider ids — is resolved by asking for the next derived number instead of
 * failing the thread.
 *
 * The former pre-read (`SELECT … FOR UPDATE`) and the separate header update are
 * folded into this one statement. The conflict target already locks the row, so the
 * "a stale thread must not unhide a locally archived/deleted message" guard is a
 * `WHERE` on the update, and the header is only rewritten when it differs. A row the
 * guard refuses is settled by one narrow update that records the visibility replay.
 */
export async function applyGmailMessage(
  client: PoolClient,
  context: GmailMessageContext,
  local: LocalGmailMessage,
): Promise<{ id: string; inserted: boolean } | null> {
  // Gmail's archive state has no folder label. `folder` remains a legacy non-null
  // storage coordinate while `is_archived` is the source of visibility; it is never
  // presented as a provider-side Archive folder.
  const archived = local.folderPath === null;
  const storageFolder = local.folderPath ?? 'INBOX';
  const verifiedVisibility = context.verifiedVisibility === true;
  let applied: { id: string; inserted: boolean; flags_protected: boolean } | null = null;
  for (let attempt = 0; attempt < 3 && !applied; attempt++) {
    const uid = attempt === 0 ? local.uid : providerUidForGmailMessage(local.providerMessageId, attempt);
    try {
      applied = await withSavepoint(client, `gmail_uid_${attempt}`, async () => {
        const result = await client.query<{ id: string; inserted: boolean; flags_protected: boolean }>(
          `INSERT INTO messages (
             account_id, uid, folder, provider_message_id, message_id, thread_id, provider_thread_id,
             provider_namespace, provider_labels, subject, from_name, from_email,
             to_addresses, cc_addresses, reply_to, list_unsubscribe, list_unsubscribe_post,
             date, snippet, is_read, is_starred, has_attachments, is_archived, synced_at, provider_visibility_checked_at,
             draft_bcc_addresses, parsed_headers
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::text[],$10,$11,$12,$13::jsonb,$14::jsonb,$15::jsonb,$16,$17,$18,$19,$20,$21,$22,$23,NOW(),CASE WHEN $23 THEN NOW() ELSE NULL END,$25::jsonb,$27::jsonb)
           ON CONFLICT (account_id, provider_message_id) WHERE provider_message_id IS NOT NULL DO UPDATE SET
             provider_visibility_checked_at = CASE WHEN messages.is_deleted OR messages.is_archived
               THEN NULL ELSE messages.provider_visibility_checked_at END,
             folder = CASE WHEN EXCLUDED.is_archived THEN messages.folder ELSE EXCLUDED.folder END,
             uid = EXCLUDED.uid,
             message_id = EXCLUDED.message_id,
             thread_id = EXCLUDED.thread_id,
             provider_thread_id = EXCLUDED.provider_thread_id,
             provider_namespace = EXCLUDED.provider_namespace,
             provider_labels = EXCLUDED.provider_labels,
             subject = EXCLUDED.subject,
             from_name = EXCLUDED.from_name,
             from_email = EXCLUDED.from_email,
             to_addresses = EXCLUDED.to_addresses,
             cc_addresses = EXCLUDED.cc_addresses,
             draft_bcc_addresses = EXCLUDED.draft_bcc_addresses,
             reply_to = EXCLUDED.reply_to,
             -- Metadata can be absent on a later provider response; retain the prior
             -- hydrated action rather than making a message falsely non-actionable.
             list_unsubscribe = COALESCE(EXCLUDED.list_unsubscribe, messages.list_unsubscribe),
             list_unsubscribe_post = COALESCE(EXCLUDED.list_unsubscribe_post, messages.list_unsubscribe_post),
             date = EXCLUDED.date,
             snippet = EXCLUDED.snippet,
             is_read = CASE
               WHEN NOT EXISTS (
                   SELECT 1 FROM mail_flag_intents intent WHERE intent.message_id = messages.id
                     AND intent.flag = '\\Seen' AND intent.status IN ('pending','writing','readback')
                 ) AND (messages.read_changed_at IS NULL OR messages.read_changed_at < NOW() - make_interval(secs => $24))
                 THEN EXCLUDED.is_read ELSE messages.is_read END,
             is_starred = CASE
               WHEN NOT EXISTS (
                   SELECT 1 FROM mail_flag_intents intent WHERE intent.message_id = messages.id
                     AND intent.flag = '\\Flagged' AND intent.status IN ('pending','writing','readback')
                 ) AND (messages.star_changed_at IS NULL OR messages.star_changed_at < NOW() - make_interval(secs => $24))
                 THEN EXCLUDED.is_starred ELSE messages.is_starred END,
             has_attachments = CASE WHEN messages.gmail_attachment_metadata_complete
                THEN messages.has_attachments ELSE EXCLUDED.has_attachments END,
             -- A header that did not change must not create a new row version/WAL.
             parsed_headers = CASE
               WHEN messages.parsed_headers_complete THEN messages.parsed_headers
               WHEN messages.parsed_headers IS DISTINCT FROM EXCLUDED.parsed_headers THEN EXCLUDED.parsed_headers
               ELSE messages.parsed_headers END,
             is_archived = EXCLUDED.is_archived,
             synced_at = NOW()
           -- A thread response may have started before a local archive/delete. The
           -- conflict lock is held here, so this guard is the former pre-read: a
           -- hidden row is only re-projected by an independent current read.
           WHERE $26::boolean OR EXCLUDED.is_archived OR NOT (messages.is_deleted OR messages.is_archived)
           RETURNING id, (xmax = 0) AS inserted,
               (read_changed_at >= NOW() - make_interval(secs => $24)
                OR star_changed_at >= NOW() - make_interval(secs => $24)
                OR EXISTS (SELECT 1 FROM mail_flag_intents intent WHERE intent.message_id = messages.id
                            AND intent.status IN ('pending','writing','readback'))) IS TRUE AS flags_protected`,
          [
            context.accountId, uid, storageFolder, local.providerMessageId, local.messageId, local.threadId,
            local.providerThreadId, local.providerNamespace, local.labels,
            local.subject, local.fromName, local.fromEmail,
            JSON.stringify(local.toAddresses), JSON.stringify(local.ccAddresses), JSON.stringify(local.replyTo),
            local.listUnsubscribe, local.listUnsubscribePost,
            local.date, local.snippet, local.isRead, local.isStarred, local.hasAttachments, archived, LOCAL_WINS_SECONDS,
            JSON.stringify(local.bccAddresses), verifiedVisibility, JSON.stringify(local.parsedHeaders),
          ],
        );
        return result.rows[0] ?? null;
      });
    } catch (caught) {
      if (toAppError(caught).code === '23505') continue;
      throw caught;
    }
    // A successful statement with no returned row is the visibility guard, not a
    // uid collision: another attempt cannot change its answer.
    if (!applied) break;
  }
  if (!applied) {
    // The update guard refused: the row is hidden locally and this thread read is
    // not an independent current read. Record that it must be replayed instead.
    const hidden = await client.query<{ id: string }>(
      `UPDATE messages SET provider_visibility_checked_at = NULL
        WHERE account_id = $1 AND provider_message_id = $2 AND (is_deleted OR is_archived)
        RETURNING id`,
      [context.accountId, local.providerMessageId],
    );
    const row = hidden.rows[0];
    if (!row) return null;
    await deferMailFlagReadback(row.id, client);
    return { id: row.id, inserted: false };
  }
  // Persist before the delta/history cursor can advance, including when the
  // protected value happens to agree: the provider may change again meanwhile.
  if (applied.flags_protected) await deferMailFlagReadback(applied.id, client);
  await recordGmailMessageLabels(client, context, applied.id, local.labels);
  return applied;
}

/** One `format=minimal` message read: its id and complete current label set. */
export interface GmailFlagSnapshot {
  providerMessageId: string;
  labelIds: string[];
}

/**
 * Apply flag-only history changes from minimal message reads.
 *
 * Gmail's `labelsAdded`/`labelsRemoved` for `UNREAD`/`STARRED` change two booleans,
 * not membership, so the whole thread does not need to be re-read. The update keeps
 * the same protections as the full thread projector: a pending mail-flag intent or
 * a local flag change inside the local-wins window keeps the local value, and a
 * protected row records a readback instead of being silently overwritten.
 */
export async function applyGmailFlagChanges(
  client: PoolClient,
  context: GmailMessageContext,
  messages: readonly GmailFlagSnapshot[],
): Promise<number> {
  let changed = 0;
  for (const message of messages) {
    const labels = message.labelIds.filter(label => typeof label === 'string' && label);
    const isRead = !labels.includes('UNREAD');
    const isStarred = labels.includes('STARRED');
    const result = await client.query<{ id: string; flags_protected: boolean }>(
      `UPDATE messages m SET
         is_read = CASE
           WHEN NOT EXISTS (
               SELECT 1 FROM mail_flag_intents intent WHERE intent.message_id = m.id
                 AND intent.flag = '\\Seen' AND intent.status IN ('pending','writing','readback'))
             AND (m.read_changed_at IS NULL OR m.read_changed_at < NOW() - make_interval(secs => $4))
             THEN $2 ELSE m.is_read END,
         is_starred = CASE
           WHEN NOT EXISTS (
               SELECT 1 FROM mail_flag_intents intent WHERE intent.message_id = m.id
                 AND intent.flag = '\\Flagged' AND intent.status IN ('pending','writing','readback'))
             AND (m.star_changed_at IS NULL OR m.star_changed_at < NOW() - make_interval(secs => $4))
             THEN $3 ELSE m.is_starred END,
         provider_labels = $5::text[],
         synced_at = NOW()
       WHERE m.account_id = $1 AND m.provider_message_id = $6
       RETURNING m.id,
         (m.read_changed_at >= NOW() - make_interval(secs => $4)
          OR m.star_changed_at >= NOW() - make_interval(secs => $4)
          OR EXISTS (SELECT 1 FROM mail_flag_intents intent WHERE intent.message_id = m.id
                      AND intent.status IN ('pending','writing','readback'))) IS TRUE AS flags_protected`,
      [context.accountId, isRead, isStarred, LOCAL_WINS_SECONDS, labels, message.providerMessageId],
    );
    const row = result.rows[0];
    if (!row) continue;
    // Persist the protected readback before the history cursor can advance.
    if (row.flags_protected) await deferMailFlagReadback(row.id, client);
    await recordGmailMessageLabels(client, context, row.id, labels);
    changed += 1;
  }
  return changed;
}

/** Which of these provider message ids already have a local row. */
async function existingGmailMessageIds(accountId: string, providerMessageIds: readonly string[]): Promise<Set<string>> {
  if (providerMessageIds.length === 0) return new Set();
  const result = await query<{ provider_message_id: string }>(
    'SELECT provider_message_id FROM messages WHERE account_id = $1 AND provider_message_id = ANY($2::text[])',
    [accountId, [...providerMessageIds]],
  );
  return new Set(result.rows.map(row => row.provider_message_id));
}

/**
 * Record every label a message carries, as membership (MAIL-02).
 *
 * The message's own `provider_labels` array is the label set as Gmail reported it, and this is that set written as
 * rows: one per label, with the local folder the label projects into when this account models one. It is the
 * durable form a view can be built on — today a message is presented only in the folder of its *primary* label, so
 * a message carrying several is missing from the others — and it is written here, with the message, in the same
 * transaction. Nothing reads it yet: the reads change together with the model, and recording the membership first
 * is what makes that change verifiable.
 *
 * One statement, and only actual differences are written: the former unconditional delete+insert rewrote every
 * membership row of every re-read message (new row versions, WAL) even when Gmail reported the same label set.
 */
async function recordGmailMessageLabels(
  client: PoolClient,
  context: GmailMessageContext,
  messageId: string,
  labels: readonly string[],
): Promise<void> {
  const labelIds = labels.filter(label => typeof label === 'string' && label);
  const folderPaths = labelIds.map(labelId => context.pathByLabelId.get(labelId) ?? null);
  await client.query(
    `WITH desired AS (
       SELECT label.label_id, label.folder_path
         FROM unnest($3::text[], $4::text[]) AS label(label_id, folder_path)
     ), removed AS (
       DELETE FROM message_labels ml
        WHERE ml.message_id = $1
          AND NOT EXISTS (SELECT 1 FROM desired d WHERE d.label_id = ml.label_id)
     )
     INSERT INTO message_labels (message_id, account_id, label_id, folder_path)
     SELECT $1, $2, d.label_id, d.folder_path FROM desired d
     ON CONFLICT (message_id, label_id) DO UPDATE SET folder_path = EXCLUDED.folder_path
     WHERE message_labels.folder_path IS DISTINCT FROM EXCLUDED.folder_path`,
    [messageId, context.accountId, labelIds, folderPaths],
  );
}

/** Per-thread projection totals, plus the rows the post-commit hooks need. */
export interface GmailThreadApplyTotals {
  created: number;
  updated: number;
  deleted: number;
  skipped: number;
  rowIds: string[];
  insertedRowIds: string[];
}

/**
 * Apply one whole thread.
 *
 * A thread is reconciled as a unit on purpose: the history feed names the thread,
 * and re-reading it gives every message's current label set — so a message that left
 * a mailbox, arrived in one, was renamed or was trashed is all handled by the same
 * projection, with no separate delta shape to get wrong.
 */
export async function applyGmailThread(
  client: PoolClient,
  context: GmailMessageContext,
  thread: GmailThread,
  seenProviderIds?: Set<string>,
): Promise<GmailThreadApplyTotals> {
  const totals = { created: 0, updated: 0, deleted: 0, skipped: 0, rowIds: [] as string[], insertedRowIds: [] as string[] };
  for (const message of thread.messages ?? []) {
    const local = localMessageForGmailMessage(message, {
      accountId: context.accountId,
      pathByLabelId: context.pathByLabelId,
      ...(context.host ? { host: context.host } : {}),
    });
    if (!local) { totals.skipped += 1; continue; }
    // Account-wide baseline scans must also retain archived messages in their durable
    // membership: no folder label is not a remote deletion.
    seenProviderIds?.add(local.providerMessageId);
    const applied = await applyGmailMessage(client, context, local);
    if (!applied) { totals.skipped += 1; continue; }
    // Collected so the caller can run the conversation projection **after** this
    // transaction commits: the engine opens its own, and nesting the two is the
    // mistake this return value exists to prevent.
    totals.rowIds.push(applied.id);
    if (applied.inserted) {
      totals.created += 1;
      totals.insertedRowIds.push(applied.id);
    } else {
      totals.updated += 1;
    }
  }
  return totals;
}

/** Remove the local messages of one provider id set (the history's deletions). */
export async function deleteGmailMessagesByProviderId(
  client: PoolClient,
  accountId: string,
  providerMessageIds: readonly string[],
): Promise<number> {
  if (providerMessageIds.length === 0) return 0;
  const removed = await client.query(
    'DELETE FROM messages WHERE account_id = $1 AND provider_message_id = ANY($2::text[])',
    [accountId, [...providerMessageIds]],
  );
  return removed.rowCount ?? 0;
}

/** Remove the local provider messages of a folder that a rebuilt baseline did not list. */
export async function reconcileGmailFolder(
  client: PoolClient,
  context: GmailMessageContext,
  folderPath: string,
  seenProviderIds: ReadonlySet<string>,
): Promise<number> {
  const removed = await client.query(
    `DELETE FROM messages
      WHERE account_id = $1 AND folder = $2 AND provider_message_id IS NOT NULL
        AND is_archived = false
        AND provider_message_id <> ALL($3::text[])`,
    [context.accountId, folderPath, [...seenProviderIds]],
  );
  return removed.rowCount ?? 0;
}

interface GmailBaselineRun {
  id: string;
  started_at: Date;
}

async function createGmailBaselineRun(client: PoolClient, input: {
  syncStateId: string;
  userId: string;
  connectionId: string;
  accountId: string;
  startHistoryId: string | null;
}): Promise<GmailBaselineRun> {
  // A checkpointless rebuild supersedes an abandoned/failed generation. The sync
  // lease makes this transition single-writer for one account.
  await client.query(
    `UPDATE gmail_baseline_runs SET status = 'abandoned', updated_at = NOW()
      WHERE sync_state_id = $1 AND status = 'active'`,
    [input.syncStateId],
  );
  const result = await client.query<GmailBaselineRun>(
    `INSERT INTO gmail_baseline_runs (sync_state_id, user_id, connection_id, account_id, start_history_id)
     VALUES ($1,$2,$3,$4,$5) RETURNING id, started_at`,
    [input.syncStateId, input.userId, input.connectionId, input.accountId, input.startHistoryId],
  );
  const run = result.rows[0];
  if (!run) throw new Error('Could not create Gmail baseline generation');
  return run;
}

async function loadGmailBaselineRun(client: PoolClient, input: { id: string; syncStateId: string }): Promise<GmailBaselineRun | null> {
  const result = await client.query<GmailBaselineRun>(
    `SELECT id, started_at FROM gmail_baseline_runs WHERE id = $1 AND sync_state_id = $2 AND status = 'active'`,
    [input.id, input.syncStateId],
  );
  return result.rows[0] ?? null;
}

async function recordGmailBaselineSeen(client: PoolClient, runId: string, providerMessageIds: ReadonlySet<string>): Promise<void> {
  if (providerMessageIds.size === 0) return;
  await client.query(
    `INSERT INTO gmail_baseline_seen (baseline_run_id, provider_message_id)
     SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING`,
    [runId, [...providerMessageIds]],
  );
}

/**
 * Which of one listing page's message ids this baseline generation already applied.
 *
 * Bounded by the page, not by the mailbox: the durable seen set of a large account
 * grows into the hundreds of thousands, and only the ids the page actually names can
 * decide whether its threads still need a fetch. Kept in SQL so the set never has to
 * be loaded into memory.
 */
async function loadGmailBaselineSeenMessageIds(
  client: PoolClient,
  runId: string,
  providerMessageIds: readonly string[],
): Promise<Set<string>> {
  if (providerMessageIds.length === 0) return new Set();
  const result = await client.query<{ provider_message_id: string }>(
    `SELECT provider_message_id FROM gmail_baseline_seen
      WHERE baseline_run_id = $1 AND provider_message_id = ANY($2::text[])`,
    [runId, [...providerMessageIds]],
  );
  return new Set(result.rows.map(row => row.provider_message_id));
}

/** Reconcile only after the account-wide scan completed in this generation. */
async function reconcileGmailBaseline(client: PoolClient, input: { run: GmailBaselineRun; accountId: string }): Promise<number> {
  const removed = await client.query(
    `DELETE FROM messages m
      WHERE m.account_id = $1
        AND m.provider_message_id IS NOT NULL
        AND (m.synced_at IS NULL OR m.synced_at <= $2)
        AND NOT EXISTS (
          SELECT 1 FROM gmail_baseline_seen seen
           WHERE seen.baseline_run_id = $3 AND seen.provider_message_id = m.provider_message_id
        )`,
    [input.accountId, input.run.started_at, input.run.id],
  );
  return removed.rowCount ?? 0;
}

async function finishGmailBaselineRun(client: PoolClient, runId: string): Promise<void> {
  await client.query(
    `UPDATE gmail_baseline_runs
        SET status = 'completed', completed_at = NOW(), updated_at = NOW()
      WHERE id = $1 AND status = 'active'`,
    [runId],
  );
}

/**
 * Project the messages a thread/page wrote into the conversation engine.
 *
 * Called **after** the sync transaction commits — the engine opens its own. The
 * whole page is projected in one SERIALIZABLE transaction under the per-account
 * serialize key, with a SAVEPOINT per row, so a single failure is recorded against
 * that row rather than costing a transaction (and a commit) per message. The body of
 * a Gmail message is not needed here: delivery and provider metadata come from the
 * persisted row, which is what the ingest paths share.
 */
async function persistConversations(rowIds: readonly string[], account: ConversationAccountRow): Promise<void> {
  await persistConversationCopiesForRows(rowIds, account).catch(error =>
    console.warn('Gmail conversation projection failed:', error instanceof Error ? error.message : error));
}

/** The totals one pass (baseline or incremental) produced. */
interface MessageTotals {
  created: number; updated: number; deleted: number; skipped: number;
}

function addTotals(target: MessageTotals, source: MessageTotals): void {
  target.created += source.created;
  target.updated += source.updated;
  target.deleted += source.deleted;
  target.skipped += source.skipped;
}


/**
 * Bound recovery work to hidden projections. A delta is not proof of current
 * visibility: read the physical provider identity and fence the response against
 * both the message/account snapshot and every recorded delete or move intent.
 * Historical delete/move records remain a conservative operator-review boundary.
 */
export async function reconcileGmailMailVisibility(input: GoogleApiOptions & { accountId: string }): Promise<number> {
  const candidates = await query<{
    id: string; provider_message_id: string; row_version: string; account_version: string;
    folder: string; synced_at: string | null;
  }>(
    `SELECT m.id, m.provider_message_id, m.xmin::text AS row_version, a.xmin::text AS account_version,
            m.folder, m.synced_at::text AS synced_at
       FROM messages m JOIN email_accounts a ON a.id = m.account_id
      WHERE a.id = $1 AND a.user_id = $2 AND a.provider_connection_id = $3
        AND a.mail_transport = 'gmail_api'
        AND m.provider_message_id IS NOT NULL
        AND (m.is_deleted OR (m.is_archived AND (m.provider_visibility_checked_at IS NULL OR m.synced_at < NOW() - interval '1 hour')))
        AND (m.provider_visibility_checked_at IS NULL OR m.provider_visibility_checked_at < NOW() - interval '1 hour')
        AND NOT EXISTS (
          SELECT 1 FROM provider_operations op
           WHERE op.user_id = a.user_id AND op.account_id = a.id
             AND (op.resource_id = m.id OR op.payload->>'providerMessageId' = m.provider_message_id)
             AND (op.operation = 'delete' OR op.payload ?| ARRAY['destinationFolderId','addLabelIds','removeLabelIds']
                  OR op.idempotency_key LIKE '%mail-move:%' OR op.idempotency_key LIKE '%mail-delete:%')
        )
      ORDER BY m.provider_visibility_checked_at NULLS FIRST, m.id LIMIT 20`,
    [input.accountId, input.userId, input.connectionId],
  );
  let recovered = 0;
  const pathByLabelId = candidates.rows.length ? await gmailFolderPathByLabelId(input) : new Map<string, string>();
  // Bounded concurrency: the candidates are independent rows, and a serial read
  // of twenty of them is twenty round trips of latency. An authorization or
  // throttling answer applies to the account, so it stops the remaining work.
  let stop = false;
  const outcomes = await mapConcurrent(candidates.rows, 4, async candidate => {
    if (stop) return false;
    let remote: GmailMessage | null;
    try {
      remote = await fetchGmailMessage(input, candidate.provider_message_id);
      if (remote) {
        const labels = remote.labelIds === undefined ? [] : remote.labelIds;
        if (remote.id !== candidate.provider_message_id || !Array.isArray(labels) || !labels.every(label => typeof label === 'string')) {
          throw new Error('Invalid Gmail visibility snapshot');
        }
        remote = { ...remote, labelIds: labels };
      }
    } catch (error) {
      if (error instanceof GoogleApiError && error.status === 404) remote = null;
      else {
        // Recovery is optional after the normal delta committed. Back off this
        // exact snapshot so a broken item cannot starve later hidden messages.
        await query(`UPDATE messages m SET provider_visibility_checked_at=clock_timestamp()
          FROM email_accounts a WHERE m.id=$1 AND m.xmin::text=$2 AND a.id=m.account_id
            AND a.xmin::text=$3 AND a.id=$4 AND a.user_id=$5 AND a.provider_connection_id=$6`,
          [candidate.id,candidate.row_version,candidate.account_version,input.accountId,input.userId,input.connectionId]);
        console.warn('Gmail visibility recovery deferred', error instanceof GoogleApiError ? error.code : 'INVALID_OR_UNAVAILABLE_SNAPSHOT');
        if (error instanceof GoogleApiError && [401,403,429].includes(error.status)) stop = true;
        return false;
      }
    }
    return await withTransaction(async client => {
      const held = await client.query<{ id: string }>(
        `SELECT m.id FROM messages m JOIN email_accounts a ON a.id = m.account_id
          WHERE m.id = $1 AND m.xmin::text = $2 AND a.xmin::text = $3
            AND a.id = $4 AND a.user_id = $5 AND a.provider_connection_id = $6
            AND a.mail_transport = 'gmail_api'
            AND NOT EXISTS (
              SELECT 1 FROM provider_operations op
               WHERE op.user_id = a.user_id AND op.account_id = a.id
                 AND (op.resource_id = m.id OR op.payload->>'providerMessageId' = m.provider_message_id)
                 AND (op.operation = 'delete' OR op.payload ?| ARRAY['destinationFolderId','addLabelIds','removeLabelIds']
                      OR op.idempotency_key LIKE '%mail-move:%' OR op.idempotency_key LIKE '%mail-delete:%')
            )
          FOR UPDATE OF m FOR SHARE OF a`,
        [candidate.id, candidate.row_version, candidate.account_version, input.accountId, input.userId, input.connectionId],
      );
      if (!held.rows.length) return false;
      await client.query('UPDATE messages SET provider_visibility_checked_at = clock_timestamp() WHERE id = $1', [candidate.id]);
      if (!remote) return false;
      const local = localMessageForGmailMessage(remote, { accountId: input.accountId, pathByLabelId });
      if (!local) return false;
      const applied = await applyGmailMessage(client, { accountId: input.accountId, pathByLabelId, verifiedVisibility: true }, local);
      if (!applied || applied.id !== candidate.id) throw new Error('Gmail visibility identity changed');
      await client.query('UPDATE messages SET is_deleted = false, provider_visibility_checked_at = clock_timestamp() WHERE id = $1', [candidate.id]);
      return true;
    });
  });
  for (const changed of outcomes) if (changed) recovered += 1;
  if (recovered) publishMailStateChanged({ userId: input.userId, accountId: input.accountId });
  return recovered;
}

/**
 * Sync the messages of one Gmail API account.
 *
 * Labels must have been discovered first: a label with no collection and no local
 * path has no `messages.folder` value to write, and a message's primary folder is
 * only resolvable against those paths.
 */
export async function syncGmailMailMessagesForAccount(input: {
  userId: string;
  connectionId: string;
  accountId: string;
  config: GoogleConfig;
  fetchImpl?: FetchLike;
  owner?: string;
  /**
   * How many threads one run may read. Defaults to
   * {@link GMAIL_MAX_THREADS_PER_RUN}; injectable so the resume path is provable
   * without a mailbox of a thousand threads.
   */
  maxThreadsPerRun?: number;
  /** Retry policy for Gmail reads; injectable so tests are fast and deterministic. */
  retry?: GmailRetryOptions;
  /**
   * How often an unchanged run still refreshes folder counts and reconciles
   * visibility. Defaults to {@link GMAIL_MAINTENANCE_INTERVAL_MS}; injectable so
   * both the "skipped on a no-op" and the "forced" path are provable.
   */
  maintenanceIntervalMs?: number;
}): Promise<GmailMailMessageSyncResult> {
  // The label snapshot and the history delta use different leases; this lock
  // keeps them from overlapping inside this process.
  return withGmailAccountLock(input.accountId, () => syncGmailMailMessagesForAccountLocked(input));
}

async function syncGmailMailMessagesForAccountLocked(input: {
  userId: string;
  connectionId: string;
  accountId: string;
  config: GoogleConfig;
  fetchImpl?: FetchLike;
  owner?: string;
  maxThreadsPerRun?: number;
  retry?: GmailRetryOptions;
  maintenanceIntervalMs?: number;
}): Promise<GmailMailMessageSyncResult> {
  const accountResult = await query<ConversationAccountRow>(
    "SELECT id, user_id, imap_host, mail_transport FROM email_accounts WHERE id = $1 AND user_id = $2 AND enabled = true AND mail_transport = 'gmail_api'",
    [input.accountId, input.userId],
  );
  const account = accountResult.rows[0];
  if (!account) {
    return {
      accountId: input.accountId, labels: 0, created: 0, updated: 0, deleted: 0, skipped: 0,
      fullSync: false, incomplete: false, cursor: null, mode: 'baseline',
    };
  }

  const targets = await withTransaction(client => listGmailFolderTargets(client, input));
  // Folder scans preserve per-folder ingest behaviour. The final account-wide scan
  // discovers archived mail (which carries no folder label) and is the only scope
  // trusted to reconcile absent provider identities.
  const baselineTargets: GmailBaselineTarget[] = [
    ...targets.map(target => ({ id: `label:${target.remoteId}`, remoteId: target.remoteId, folderPath: target.folderPath, accountWide: false })),
    { id: 'all', remoteId: null, folderPath: null, accountWide: true },
  ];
  const pathByLabelId = await gmailFolderPathByLabelId({ connectionId: input.connectionId, accountId: input.accountId });
  const context: GmailMessageContext = { accountId: input.accountId, pathByLabelId };

  const syncStateId = await withTransaction(client => ensureSyncState(client, {
    userId: input.userId,
    connectionId: input.connectionId,
    accountId: input.accountId,
    feature: 'mail',
    coverage: 'history',
  }));

  const owner = input.owner ?? `gmail-mail:${input.accountId}`;
  const lease = await withTransaction(client => acquireSyncLease(client, { syncStateId, owner }));
  if (!lease) {
    throw new GoogleApiError({
      code: 'SYNC_ALREADY_RUNNING',
      message: 'Another Gmail message sync is already running for this account',
      status: 409,
      retryable: true,
    });
  }

  const api: GoogleApiOptions = {
    userId: input.userId,
    connectionId: input.connectionId,
    config: input.config,
    owner,
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  };

  const renew = async (): Promise<void> => {
    const held = await withTransaction(client => renewSyncLease(client, { syncStateId, generation: lease.generation }));
    if (!held) {
      throw new GoogleApiError({
        code: 'MUTATION_OUTCOME_UNKNOWN',
        message: 'The Gmail message sync lost its lease while it was running',
        status: 409,
      });
    }
  };
  const commit = async (checkpoint: { cursor?: string | null; pageCheckpoint?: string | null; clearPageCheckpoint?: boolean; lastErrorCode?: string | null }): Promise<void> => {
    const committed = await withTransaction(client => commitSyncCheckpoint(client, {
      syncStateId,
      generation: lease.generation,
      ...(checkpoint.cursor !== undefined ? { cursor: checkpoint.cursor } : {}),
      ...(checkpoint.pageCheckpoint !== undefined ? { pageCheckpoint: checkpoint.pageCheckpoint } : {}),
      ...(checkpoint.clearPageCheckpoint ? { clearPageCheckpoint: true } : {}),
      lastErrorCode: checkpoint.lastErrorCode ?? null,
    }));
    if (!committed) {
      throw new GoogleApiError({
        code: 'MUTATION_OUTCOME_UNKNOWN',
        message: 'The Gmail message sync lost its lease before it could store its cursor',
        status: 409,
      });
    }
  };
  /**
   * Apply one page/thread in a transaction fenced to this run's generation. A worker whose lease expired and
   * was superseded cannot commit its projection over the newer run's (SYNC-03).
   */
  const fenced = async <T>(run: (client: PoolClient) => Promise<T>): Promise<T> => {
    const result = await withFencedSyncLease({ syncStateId, generation: lease.generation, run });
    // Gmail membership is multi-label: invalidate the account after the commit,
    // not merely the thread's current primary storage folder.
    publishMailStateChanged({ userId: input.userId, accountId: input.accountId });
    return result;
  };
  /** Mark the run finished. Only a run that completed its declared scope may claim a successful sync (SYNC-02). */
  const finish = async (): Promise<void> => {
    const done = await withTransaction(client => finishSyncRun(client, { syncStateId, generation: lease.generation, lastErrorCode: null }));
    if (!done) {
      throw new GoogleApiError({
        code: 'MUTATION_OUTCOME_UNKNOWN',
        message: 'The Gmail message sync lost its lease before it could record its completion',
        status: 409,
      });
    }
  };

  // MAIL-01: the block list runs on the rows this sync just stored, exactly as the IMAP path runs it on the
  // messages it fetched. It acts through the provider port, so a blocked sender's mail leaves the inbox on a
  // native account too. The label the rows were stored under is the engine's `folder`, and only INBOX is a target.
  const afterIngest = async (rowIds: readonly string[], labelPath: string, notifyRowIds?: readonly string[]): Promise<void> => {
    await applyIngestRulesToRows({
      userId: input.userId,
      connectionId: input.connectionId,
      account,
      folder: labelPath,
      rowIds,
      providerName: 'Gmail',
    }).catch((error: unknown) => console.warn('Gmail ingest block list failed:', error instanceof Error ? error.message : error));
    if (rowIds.length) publishMailStateChanged({ userId: input.userId, accountId: input.accountId });
    // Notification parity with the IMAP sync's canonical new-mail event. Only
    // the incremental history feed passes the rows it created, and only the
    // INBOX label is a target: a baseline is the mailbox's past, not new mail.
    if (labelPath === 'INBOX' && notifyRowIds && notifyRowIds.length > 0) {
      scheduleProviderMailNotifications({ userId: input.userId, rowIds: notifyRowIds });
    }
  };

  const maxThreadsPerRun = input.maxThreadsPerRun ?? GMAIL_MAX_THREADS_PER_RUN;
  const retry = input.retry ?? {};
  const state = await withTransaction(client => readSyncState(client, syncStateId));
  let cursor = state?.cursor ?? null;
  let pageCheckpoint = state?.pageCheckpoint ?? null;
  const totals: MessageTotals = { created: 0, updated: 0, deleted: 0, skipped: 0 };
  let mode: 'baseline' | 'incremental' = cursor === null ? 'baseline' : 'incremental';
  let incomplete = false;
  let fullSync = cursor === null;

  /**
   * The history position is written in the same transaction as the page it
   * describes. The cursor is only ever set here when the last page is settled;
   * every earlier page keeps it at the delta's start.
   */
  const writeHistoryCheckpoint = async (client: PoolClient, checkpoint: {
    startHistoryId: string;
    pageToken: string | null;
    nextHistoryId: string | null;
    appliedThreadIds: readonly string[];
    failure: GmailHistoryFailure | null;
    complete: boolean;
  }): Promise<void> => {
    const saved = await commitSyncCheckpoint(client, {
      syncStateId,
      generation: lease.generation,
      ...(checkpoint.complete
        ? {
            ...(checkpoint.nextHistoryId !== null ? { cursor: checkpoint.nextHistoryId } : {}),
            clearPageCheckpoint: true,
            lastErrorCode: null,
          }
        : {
            pageCheckpoint: JSON.stringify({
              kind: 'history',
              startHistoryId: checkpoint.startHistoryId,
              pageToken: checkpoint.pageToken,
              nextHistoryId: checkpoint.nextHistoryId,
              appliedThreadIds: [...checkpoint.appliedThreadIds],
              failedThreadId: checkpoint.failure?.threadId ?? null,
              forceBaseline: checkpoint.failure !== null,
            } satisfies GmailHistoryCheckpoint),
            lastErrorCode: checkpoint.failure?.code ?? null,
          }),
    });
    if (!saved) throw new SyncLeaseLostError();
  };

  try {
    // A previous run parked the delta on a thread it could not apply. Rebuild from
    // the baseline (which reconciles) instead of resuming past it.
    const parked = parseGmailHistoryCheckpoint(pageCheckpoint);
    if (mode === 'incremental' && parked?.forceBaseline) {
      console.warn(`Gmail history delta parked at thread ${parked.failedThreadId ?? 'unknown'}; rebuilding from a baseline`);
      cursor = null;
      pageCheckpoint = null;
      mode = 'baseline';
      fullSync = true;
    }

    if (mode === 'incremental' && cursor !== null) {
      const applied = await runIncremental(
        api, context, account, cursor, pageCheckpoint, totals, renew, fenced, maxThreadsPerRun,
        (rowIds, _labelPath, notifyRowIds) => afterIngest(rowIds, 'INBOX', notifyRowIds),
        retry, writeHistoryCheckpoint,
      );
      if (applied.kind === 'rebuild') {
        // Gmail answered `404`/`410` for the stored history id (or rejected its page
        // token): it has aged out. A baseline is the only honest recovery, and it reconciles.
        cursor = null;
        pageCheckpoint = null;
        mode = 'baseline';
        fullSync = true;
      } else if (applied.kind === 'complete') {
        cursor = applied.cursor;
      } else {
        // Parked on a failing thread, out of budget or out of pages: the page
        // checkpoint is durable, so the next run continues instead of rebuilding.
        incomplete = true;
      }
    }

    if (mode === 'baseline') {
      const baseline = await runBaseline(
        api, context, account, baselineTargets, totals, pageCheckpoint, commit, renew, fenced, maxThreadsPerRun,
        { syncStateId, userId: input.userId, connectionId: input.connectionId, accountId: input.accountId },
        (rowIds, labelPath) => afterIngest(rowIds, labelPath),
      );
      incomplete = baseline.incomplete;
      if (!incomplete) {
        cursor = baseline.startHistoryId ?? cursor;
        pageCheckpoint = null;
      }
    }

    // Counts are a full aggregate: only a run that changed rows must pay it, and
    // an idle run refreshes it on a time gate as a safety net.
    const maintenanceIntervalMs = input.maintenanceIntervalMs ?? GMAIL_MAINTENANCE_INTERVAL_MS;
    const now = Date.now();
    const changed = totals.created > 0 || totals.updated > 0 || totals.deleted > 0;
    if (changed || gmailMaintenanceDue(gmailFolderCountsRefreshedAt, input.accountId, maintenanceIntervalMs, now)) {
      await fenced(client => refreshGmailFolderCounts(client, input.accountId));
      gmailFolderCountsRefreshedAt.set(input.accountId, now);
    }
    if (!incomplete) {
      await commit({ cursor, clearPageCheckpoint: true });
      await finish();
    }
    // One reconciliation per run, after the delta; a no-op run only checks it on
    // the time gate.
    if (changed || gmailMaintenanceDue(gmailVisibilityReconciledAt, input.accountId, maintenanceIntervalMs, now)) {
      await reconcileGmailMailVisibility(input);
      gmailVisibilityReconciledAt.set(input.accountId, now);
    }
    await withTransaction(client => releaseSyncLease(client, { syncStateId, generation: lease.generation })).catch(() => {});
    if (changed) {
      publishMailStateChanged({ userId: input.userId, accountId: input.accountId });
    }
    return { accountId: input.accountId, labels: targets.length, ...totals, fullSync, incomplete, cursor, mode };
  } catch (caught) {
    // See the Graph mail sync: an authorization failure is a `ProviderAuthError`, not a `GoogleApiError`, and
    // reporting it as INTERNAL_ERROR hides the instruction the user needs.
    const code = caught instanceof GoogleApiError || caught instanceof ProviderAuthError || caught instanceof SyncLeaseLostError ? caught.code : 'INTERNAL_ERROR';
    await withTransaction(client => failSyncRun(client, { syncStateId, generation: lease.generation, errorCode: code })).catch(() => {});
    throw caught;
  }
}

/**
 * Where one history feed stands, durably.
 *
 * The sync cursor is deliberately not the page position. It stays at
 * `startHistoryId` until every page has been applied, so a cursor can never skip a
 * page that was only read; this checkpoint carries the page position instead. A
 * run that stops for its budget, a transient provider error or a restart resumes
 * the same delta from here rather than discarding it and rebuilding the mailbox.
 */
export interface GmailHistoryCheckpoint {
  kind: 'history';
  /** The cursor the delta started from; only valid while the sync cursor still equals it. */
  startHistoryId: string;
  /** The page to read next: the following page when the current one is settled, else the current page's token. */
  pageToken: string | null;
  /** Latest mailbox history id read from the feed; stored in the cursor only when every page is applied. */
  nextHistoryId: string | null;
  /** Threads of the page at `pageToken` already applied (a partially applied page re-reads only the rest). */
  appliedThreadIds: string[];
  /** A thread that exhausted its retries; the delta may not advance past it. */
  failedThreadId: string | null;
  /** The next run must rebuild from a reconciling baseline instead of resuming this delta. */
  forceBaseline: boolean;
}

/** Parse a history checkpoint. A baseline checkpoint (or any other shape) is not one. */
export function parseGmailHistoryCheckpoint(raw: string | null): GmailHistoryCheckpoint | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object') return null;
    const candidate = parsed as Record<string, unknown>;
    if (candidate.kind !== 'history' || typeof candidate.startHistoryId !== 'string' || !candidate.startHistoryId) return null;
    return {
      kind: 'history',
      startHistoryId: candidate.startHistoryId,
      pageToken: typeof candidate.pageToken === 'string' ? candidate.pageToken : null,
      nextHistoryId: typeof candidate.nextHistoryId === 'string' ? candidate.nextHistoryId : null,
      appliedThreadIds: Array.isArray(candidate.appliedThreadIds)
        ? candidate.appliedThreadIds.filter((id): id is string => typeof id === 'string')
        : [],
      failedThreadId: typeof candidate.failedThreadId === 'string' ? candidate.failedThreadId : null,
      forceBaseline: candidate.forceBaseline === true,
    };
  } catch {
    // A checkpoint written by another version is not a reason to fail the sync.
    return null;
  }
}

/** Retry policy for provider calls. Injectable so tests stay fast and deterministic. */
export interface GmailRetryOptions {
  /** Total tries including the first. */
  attempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Uniform [0,1) source for the jitter. */
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Override the retryable classification (e.g. for a transient database error around an apply). */
  retryable?: (error: unknown) => boolean;
  onRetry?: (error: unknown, retry: number, delayMs: number) => void;
}

/**
 * Whether a Gmail call is worth repeating.
 *
 * Only errors the provider itself classifies as retryable (429 and 5xx) and the
 * transport's own network/timeout failures are retried. A request that was
 * aborted by its caller, an authorization failure and a 404 are answers, not
 * hiccups: repeating them only delays the recovery the caller must perform.
 */
export function isRetryableGmailError(error: unknown): boolean {
  if (error instanceof GoogleApiError) return error.retryable;
  if (error instanceof ProviderAuthError || error instanceof SyncLeaseLostError) return false;
  if (error instanceof Error) return error.name === 'TypeError' || error.name === 'TimeoutError';
  return false;
}

/**
 * Run one provider operation with exponential backoff and jitter.
 *
 * The delay doubles per retry (capped), honours Gmail's `Retry-After` hint when it
 * is larger, and spreads half of the delay randomly so many accounts throttled at
 * once do not retry in lockstep.
 */
export async function retryGmailRequest<T>(operation: () => Promise<T>, options: GmailRetryOptions = {}): Promise<T> {
  const attempts = Math.max(1, options.attempts ?? 4);
  const baseDelay = Math.max(1, options.baseDelayMs ?? 500);
  const maxDelay = Math.max(baseDelay, options.maxDelayMs ?? 15_000);
  const random = options.random ?? Math.random;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const retryable = options.retryable ?? isRetryableGmailError;

  for (let attempt = 1; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= attempts || !retryable(error)) throw error;
      const exponential = Math.min(maxDelay, baseDelay * 2 ** (attempt - 1));
      const hinted = error instanceof GoogleApiError && error.retryAfterSeconds
        ? error.retryAfterSeconds * 1000
        : 0;
      const target = Math.min(maxDelay, Math.max(exponential, hinted));
      // Half fixed, half jitter.
      const delayMs = Math.round(target / 2 + (target / 2) * random());
      options.onRetry?.(error, attempt, delayMs);
      await sleep(delayMs);
    }
  }
}

/** PostgreSQL errors that mean the transaction lost a race and may simply be replayed. */
function isTransientDatabaseError(error: unknown): boolean {
  const code = toAppError(error).code;
  return code === '40001' || code === '40P01';
}

/** The stable code recorded when a thread cannot be applied. */
export function gmailFailureCode(error: unknown): string {
  if (error instanceof GoogleApiError || error instanceof ProviderAuthError || error instanceof SyncLeaseLostError) return error.code;
  return toAppError(error).code ?? 'INTERNAL_ERROR';
}

/** A thread the delta could not settle; recorded so it is never skipped silently. */
export interface GmailHistoryFailure {
  threadId: string;
  code: string;
}

/**
 * Apply one fetched history page inside the caller's fenced transaction.
 *
 * Threads are applied through their own savepoint, so a failure of one keeps the
 * others' work. Deletion evidence is applied only once every thread the page named
 * is settled, and the checkpoint is written last, in the same transaction: a
 * committed checkpoint always describes applied data, and a rolled-back page
 * always re-runs from the checkpoint before it.
 */
export async function applyGmailHistoryPage(input: {
  /** Every thread id the page named, applied or not. */
  pageThreadIds: readonly string[];
  /** Fetched threads still to apply, in provider order. */
  threads: readonly GmailThread[];
  deletedMessageIds: readonly string[];
  /** Threads already settled before this chunk (an earlier run, or a thread Gmail answered 404 for). */
  appliedThreadIds: readonly string[];
  /** A thread that could not be fetched; recorded without being skipped. */
  fetchFailure?: GmailHistoryFailure | null;
  applyThread: (thread: GmailThread) => Promise<GmailThreadApplyTotals>;
  deleteMessages: (providerMessageIds: readonly string[]) => Promise<number>;
  writeCheckpoint: (outcome: {
    appliedThreadIds: string[];
    failure: GmailHistoryFailure | null;
    pageSettled: boolean;
  }) => Promise<void>;
}): Promise<GmailThreadApplyTotals & {
  appliedThreadIds: string[];
  failure: GmailHistoryFailure | null;
  pageSettled: boolean;
}> {
  const totals: GmailThreadApplyTotals = { created: 0, updated: 0, deleted: 0, skipped: 0, rowIds: [], insertedRowIds: [] };
  const applied = new Set(input.appliedThreadIds);
  let failure: GmailHistoryFailure | null = null;

  for (const thread of input.threads) {
    try {
      const result = await input.applyThread(thread);
      applied.add(thread.id);
      totals.created += result.created;
      totals.updated += result.updated;
      totals.deleted += result.deleted;
      totals.skipped += result.skipped;
      totals.rowIds.push(...result.rowIds);
      totals.insertedRowIds.push(...result.insertedRowIds);
    } catch (error) {
      failure = { threadId: thread.id, code: gmailFailureCode(error) };
      break;
    }
  }
  failure ??= input.fetchFailure ?? null;

  const pageSettled = failure === null && input.pageThreadIds.every(threadId => applied.has(threadId));
  if (pageSettled && input.deletedMessageIds.length > 0) {
    totals.deleted += await input.deleteMessages(input.deletedMessageIds);
  }
  await input.writeCheckpoint({ appliedThreadIds: [...applied], failure, pageSettled });
  return { ...totals, appliedThreadIds: [...applied], failure, pageSettled };
}

/** What one run of the history feed achieved. */
export type GmailHistoryOutcome =
  | { kind: 'complete'; cursor: string }
  | { kind: 'incomplete' }
  | { kind: 'rebuild'; reason: 'expired' }
  | { kind: 'parked'; failedThreadId: string; errorCode: string };

/**
 * Read the history feed and apply it in resumable, bounded chunks.
 *
 * Every page is applied and checkpointed together, and the cursor is left at the
 * delta's start until the last page has committed. `'rebuild'` means the stored
 * cursor (or its page token) is unusable and the caller must reconcile from a
 * baseline; `'parked'` means a thread could not be applied and the delta must not
 * advance past it.
 */
async function runIncremental(
  api: GoogleApiOptions,
  context: GmailMessageContext,
  account: ConversationAccountRow,
  cursor: string,
  pageCheckpoint: string | null,
  totals: MessageTotals,
  renew: () => Promise<void>,
  fenced: <T>(run: (client: PoolClient) => Promise<T>) => Promise<T>,
  maxThreadsPerRun: number,
  afterIngest: (rowIds: readonly string[], labelPath: string, notifyRowIds?: readonly string[]) => Promise<void>,
  retry: GmailRetryOptions,
  writeCheckpoint: (client: PoolClient, checkpoint: {
    startHistoryId: string;
    pageToken: string | null;
    nextHistoryId: string | null;
    appliedThreadIds: readonly string[];
    failure: GmailHistoryFailure | null;
    complete: boolean;
  }) => Promise<void>,
): Promise<GmailHistoryOutcome> {
  const resumed = parseGmailHistoryCheckpoint(pageCheckpoint);
  // A checkpoint from another cursor is stale: the delta it describes no longer exists.
  const checkpoint = resumed && resumed.startHistoryId === cursor ? resumed : null;
  let pageToken: string | null = checkpoint?.pageToken ?? null;
  let appliedThreadIds = new Set(checkpoint?.appliedThreadIds ?? []);
  let nextHistoryId: string | null = checkpoint?.nextHistoryId ?? null;
  let budget = maxThreadsPerRun;
  let fetchedSinceRenew = 0;

  for (let pagesRead = 0; pagesRead < MAX_HISTORY_PAGES; pagesRead++) {
    let fetched;
    try {
      fetched = await retryGmailRequest(() => fetchGmailHistoryPage(api, { startHistoryId: cursor, pageToken }), retry);
    } catch (caught) {
      // Gmail answers `404` for a history id that has aged out (and for a stale
      // page token); the local classifier calls that `RESOURCE_NOT_FOUND`, `410`
      // is `INVALID_SYNC_CURSOR`, and a rejected page token is a 400. All of them
      // mean the same thing here: the delta cannot be continued.
      if (caught instanceof GoogleApiError && (caught.code === 'RESOURCE_NOT_FOUND' || caught.code === 'INVALID_SYNC_CURSOR' || caught.status === 400)) {
        return { kind: 'rebuild', reason: 'expired' };
      }
      throw caught;
    }
    const changes = gmailHistoryChanges(fetched.history ?? []);
    if (fetched.historyId) nextHistoryId = fetched.historyId;
    const nextPageToken = fetched.nextPageToken ?? null;

    // Flag-only entries (UNREAD/STARRED) name one message whose row already models
    // the attribute: read that message minimally instead of the whole thread. A
    // message not stored yet may be new, so its thread is read as before.
    const localFlagIds = changes.flagOnlyMessages.length
      ? await existingGmailMessageIds(context.accountId, changes.flagOnlyMessages.map(entry => entry.messageId))
      : new Set<string>();
    const flagOnlyMessageIds = changes.flagOnlyMessages
      .filter(entry => localFlagIds.has(entry.messageId))
      .map(entry => entry.messageId);
    const threadChanges = [...new Set([
      ...changes.threadIds,
      ...changes.flagOnlyMessages.filter(entry => !localFlagIds.has(entry.messageId)).map(entry => entry.threadId),
    ])];

    // Fetch what this run can afford, with bounded concurrency. A thread that keeps
    // failing transiently is left pending: the checkpoint below keeps the page, so
    // the next run retries it instead of the delta being thrown away.
    const pending: string[] = [];
    for (const threadId of threadChanges) {
      if (appliedThreadIds.has(threadId)) continue;
      if (pending.length >= Math.max(0, budget)) break;
      pending.push(threadId);
    }
    const threads: GmailThread[] = [];
    let fetchFailure: GmailHistoryFailure | null = null;
    let stopFetching = false;
    let renewChain: Promise<void> = Promise.resolve();
    const fetchedSinceRenewTick = (): void => {
      fetchedSinceRenew += 1;
      if (fetchedSinceRenew < 25) return;
      fetchedSinceRenew = 0;
      // Serialize renewals: concurrent workers must not race the lease update.
      renewChain = renewChain.then(renew);
    };
    // Flags are cheap reads and do not consume the thread budget. A 404 means the
    // message is gone; its deletion evidence (or the next thread read) settles it.
    const flagSnapshots = (await mapConcurrent(flagOnlyMessageIds, GMAIL_FETCH_CONCURRENCY, async messageId => {
      try {
        const message = await retryGmailRequest(() => fetchGmailMessage(api, messageId, 'minimal'), retry);
        fetchedSinceRenewTick();
        if (!message || !Array.isArray(message.labelIds)) return null;
        return { providerMessageId: messageId, labelIds: message.labelIds.filter(label => typeof label === 'string') };
      } catch (caught) {
        if (caught instanceof GoogleApiError && caught.status === 404) return null;
        throw caught;
      }
    })).filter((snapshot): snapshot is GmailFlagSnapshot => snapshot !== null);
    const fetchedThreads = await mapConcurrent(pending, GMAIL_FETCH_CONCURRENCY, async threadId => {
      if (stopFetching) return { threadId, thread: null, settled: false, failed: false, code: null };
      try {
        const thread = await retryGmailRequest(() => fetchGmailThread(api, threadId), retry);
        fetchedSinceRenewTick();
        return { threadId, thread, settled: thread === null, failed: false, code: null };
      } catch (caught) {
        // Retries are exhausted: a transient error leaves the thread pending for the
        // next run, a permanent one parks the delta for a reconciling baseline.
        stopFetching = true;
        return { threadId, thread: null, settled: false, failed: !isRetryableGmailError(caught), code: gmailFailureCode(caught) };
      }
    });
    await renewChain;
    // Provider order decides: keep the threads fetched before the first failure and
    // leave that thread (and everything after it) to the next run.
    for (const outcome of fetchedThreads) {
      if (outcome.settled) { appliedThreadIds.add(outcome.threadId); budget -= 1; continue; }
      if (outcome.thread) { threads.push(outcome.thread); budget -= 1; continue; }
      if (outcome.failed && outcome.code) fetchFailure = { threadId: outcome.threadId, code: outcome.code };
      break;
    }

    const applied = await retryGmailRequest(() => fenced(async client => {
      let savepoint = 0;
      // Flags first: they are part of this page, so their commit and the page
      // checkpoint are one transaction (a re-read after a rollback reapplies them
      // idempotently).
      const flagsUpdated = flagSnapshots.length ? await applyGmailFlagChanges(client, context, flagSnapshots) : 0;
      const page = await applyGmailHistoryPage({
        pageThreadIds: threadChanges,
        threads,
        deletedMessageIds: changes.deletedMessageIds,
        appliedThreadIds: [...appliedThreadIds],
        fetchFailure,
        applyThread: thread => withSavepoint(client, `gmail_history_${savepoint++}`, () => applyGmailThread(client, context, thread)),
        deleteMessages: providerMessageIds => deleteGmailMessagesByProviderId(client, context.accountId, providerMessageIds),
        writeCheckpoint: async outcome => {
          await writeCheckpoint(client, {
            startHistoryId: cursor,
            // Resume at the next page only when this one is settled; otherwise re-read this one.
            pageToken: outcome.pageSettled ? nextPageToken : pageToken,
            nextHistoryId,
            appliedThreadIds: outcome.pageSettled ? [] : outcome.appliedThreadIds,
            failure: outcome.failure,
            complete: outcome.pageSettled && nextPageToken === null,
          });
        },
      });
      return { ...page, flagsUpdated };
    }), { ...retry, retryable: error => isRetryableGmailError(error) || isTransientDatabaseError(error), attempts: retry.attempts ?? 3 });

    await persistConversations(applied.rowIds, account);
    await afterIngest(applied.rowIds, 'INBOX', applied.insertedRowIds);
    addTotals(totals, applied);
    totals.updated += applied.flagsUpdated;

    if (applied.failure) {
      // Never skip it while advancing: the checkpoint keeps the failing page and
      // asks the next run to rebuild with reconciliation instead.
      console.error(`Gmail history delta stopped at thread ${applied.failure.threadId}: ${applied.failure.code}`);
      return { kind: 'parked', failedThreadId: applied.failure.threadId, errorCode: applied.failure.code };
    }
    if (applied.pageSettled && nextPageToken === null) {
      return { kind: 'complete', cursor: nextHistoryId ?? cursor };
    }
    if (!applied.pageSettled || budget <= 0) {
      // The page is checkpointed (settled or partial) and the next run continues it.
      return { kind: 'incomplete' };
    }
    // The page is settled and the feed has more: continue from the checkpointed token.
    pageToken = nextPageToken;
    appliedThreadIds = new Set();
    await renew();
  }
  return { kind: 'incomplete' };
}

/**
 * One thread named by a baseline listing page, with every message id the page
 * listed for it (the same thread can repeat across labels).
 */
export interface GmailBaselinePageThread {
  threadId: string;
  messageIds: string[];
  /** False when the page named a message without an id, so the thread cannot be proven seen. */
  identified: boolean;
}

/** Group one listing page by thread, preserving the provider's order. */
export function gmailBaselinePageThreads(messages: readonly GmailMessageListEntry[]): GmailBaselinePageThread[] {
  const byThread = new Map<string, { messageIds: Set<string>; identified: boolean }>();
  for (const message of messages) {
    const threadId = message.threadId?.trim();
    if (!threadId) continue;
    const entry = byThread.get(threadId) ?? { messageIds: new Set<string>(), identified: true };
    if (message.id) entry.messageIds.add(message.id);
    else entry.identified = false;
    byThread.set(threadId, entry);
  }
  return [...byThread].map(([threadId, entry]) => ({
    threadId,
    messageIds: [...entry.messageIds],
    identified: entry.identified,
  }));
}

/**
 * A thread may be skipped only when the page identified **every** message it listed
 * and all of them were already applied in this run. A partial thread is still
 * fetched: the unseen message may be the one that moved or arrived.
 */
export function gmailBaselineThreadAlreadySeen(
  thread: GmailBaselinePageThread,
  seenProviderMessageIds: ReadonlySet<string>,
): boolean {
  return thread.identified
    && thread.messageIds.length > 0
    && thread.messageIds.every(id => seenProviderMessageIds.has(id));
}

/**
 * Process one baseline listing page.
 *
 * The page's message ids are checked against the generation's durable seen set in
 * one bounded query, so a thread already applied under another label (or in an
 * earlier page of the same label) costs no Gmail thread fetch and no budget. The
 * budget is spent only by threads that are actually fetched, which is what raises
 * the effective throughput of a baseline whose labels overlap heavily.
 *
 * The provider reads run with bounded concurrency, and every fetched thread of the
 * page is then handed to one `applyThreads` call so the caller can apply them in a
 * single fenced transaction with a SAVEPOINT per thread. A thread that failed is
 * left out of `processedThreadIds`, so the page is re-read and only the rest is
 * retried.
 */
export async function runGmailBaselinePage(input: {
  messages: readonly GmailMessageListEntry[];
  /** Threads already handled on this page; extended with every thread the page settles. */
  processedThreadIds: Set<string>;
  budget: number;
  loadSeenProviderMessageIds: (providerMessageIds: readonly string[]) => Promise<ReadonlySet<string>>;
  fetchThread: (threadId: string) => Promise<GmailThread | null>;
  /** Threads fetched at once; defaults to {@link GMAIL_FETCH_CONCURRENCY}. */
  fetchConcurrency?: number;
  /**
   * Apply the page's fetched threads. The callback decides how (the sync applies
   * them in one fenced transaction with a SAVEPOINT per thread) and reports which
   * ones committed plus the first failure.
   */
  applyThreads: (threads: readonly GmailThread[]) => Promise<{
    appliedThreadIds: readonly string[];
    failure: GmailHistoryFailure | null;
  }>;
}): Promise<{ budget: number; pageComplete: boolean; failure: GmailHistoryFailure | null }> {
  const threads = gmailBaselinePageThreads(input.messages);
  const listedMessageIds = [...new Set(threads.flatMap(thread => thread.messageIds))];
  const seen = listedMessageIds.length > 0
    ? await input.loadSeenProviderMessageIds(listedMessageIds)
    : new Set<string>();
  const pending: GmailBaselinePageThread[] = [];
  let budget = input.budget;
  let truncated = false;
  for (const thread of threads) {
    if (input.processedThreadIds.has(thread.threadId)) continue;
    if (gmailBaselineThreadAlreadySeen(thread, seen)) {
      input.processedThreadIds.add(thread.threadId);
      continue;
    }
    if (budget <= 0) { truncated = true; break; }
    pending.push(thread);
    budget -= 1;
  }
  if (pending.length === 0) return { budget, pageComplete: !truncated, failure: null };

  const fetched = await mapConcurrent(
    pending,
    input.fetchConcurrency ?? GMAIL_FETCH_CONCURRENCY,
    thread => input.fetchThread(thread.threadId),
  );
  const fetchedThreads: GmailThread[] = [];
  for (const [index, thread] of fetched.entries()) {
    // A 404 thread is settled: Gmail no longer has it and a re-read cannot change that.
    input.processedThreadIds.add(pending[index]!.threadId);
    if (thread) fetchedThreads.push(thread);
  }
  if (fetchedThreads.length === 0) return { budget, pageComplete: !truncated, failure: null };

  const applied = await input.applyThreads(fetchedThreads);
  if (applied.failure) {
    const settled = new Set(applied.appliedThreadIds);
    for (const thread of fetchedThreads) if (!settled.has(thread.id)) input.processedThreadIds.delete(thread.id);
    return { budget, pageComplete: false, failure: applied.failure };
  }
  // A page cut short by the budget applies what it fetched, then stops: the
  // checkpoint keeps its position and the next run continues with the rest.
  return { budget, pageComplete: !truncated, failure: null };
}

/**
 * Build (or continue) the baseline, one label at a time.
 *
 * The captured `historyId` is stored in the checkpoint **before** the listing starts,
 * so a change that lands while the baseline is still running is replayed from the
 * history feed afterwards instead of being skipped — the baseline is allowed to be
 * incomplete, and that is what makes it safe.
 */
async function runBaseline(
  api: GoogleApiOptions,
  context: GmailMessageContext,
  account: ConversationAccountRow,
  targets: readonly GmailBaselineTarget[],
  totals: MessageTotals,
  pageCheckpoint: string | null,
  commit: (checkpoint: { cursor?: string | null; pageCheckpoint?: string | null; clearPageCheckpoint?: boolean; lastErrorCode?: string | null }) => Promise<void>,
  renew: () => Promise<void>,
  fenced: <T>(run: (client: PoolClient) => Promise<T>) => Promise<T>,
  maxThreadsPerRun: number,
  identity: { syncStateId: string; userId: string; connectionId: string; accountId: string },
  afterIngest: (rowIds: readonly string[], labelPath: string) => Promise<void>,
): Promise<{ incomplete: boolean; startHistoryId: string | null }> {
  const parsedCheckpoint = parseBaselineCheckpoint(pageCheckpoint) ?? {
    targetId: null, pageToken: null, startHistoryId: null, baselineRunId: null, processedThreadIds: [],
  };
  const resumedRun = parsedCheckpoint.baselineRunId
    ? await withTransaction(client => loadGmailBaselineRun(client, { id: parsedCheckpoint.baselineRunId!, syncStateId: identity.syncStateId }))
    : null;
  // A legacy or broken checkpoint cannot safely skip its former page: it has no
  // durable seen set. Restart it as a new snapshot instead of reconciling against
  // only the tail of the listing.
  const checkpoint = resumedRun ? parsedCheckpoint : {
    targetId: null, pageToken: null, startHistoryId: null, baselineRunId: null, processedThreadIds: [],
  };
  const startHistoryId = checkpoint.startHistoryId ?? await fetchGmailProfileHistoryId(api);
  const baselineRun = resumedRun ?? await withTransaction(client => createGmailBaselineRun(client, { ...identity, startHistoryId }));

  let startIndex = 0;
  if (checkpoint.targetId) {
    const found = targets.findIndex(target => target.id === checkpoint.targetId);
    startIndex = found >= 0 ? found : 0;
  }

  let budget = maxThreadsPerRun;
  for (let index = startIndex; index < targets.length; index++) {
    const target = targets[index];
    if (!target) continue;
    const resumed = index === startIndex && checkpoint.targetId === target.id
      && (checkpoint.pageToken !== null || checkpoint.processedThreadIds.length > 0);
    let pageToken: string | null = resumed ? checkpoint.pageToken : null;
    let processedOnPage = resumed ? new Set(checkpoint.processedThreadIds) : new Set<string>();
    let completed = false;

    for (let page = 0; page < MAX_LIST_PAGES_PER_LABEL; page++) {
      const listing = await fetchGmailMessageIds(api, {
        ...(target.remoteId ? { labelId: target.remoteId } : {}),
        pageToken,
        includeSpamTrash: true,
      });
      const outcome = await runGmailBaselinePage({
        messages: listing.messages,
        processedThreadIds: processedOnPage,
        budget,
        loadSeenProviderMessageIds: providerMessageIds => withTransaction(client =>
          loadGmailBaselineSeenMessageIds(client, baselineRun.id, providerMessageIds)),
        fetchThread: threadId => fetchGmailThread(api, threadId),
        applyThreads: async pageThreads => {
          // The whole page applies in one fenced transaction: one commit, one
          // checkpoint opportunity, and a SAVEPOINT per thread so a bad one is
          // rolled back alone instead of discarding the page.
          const applied = await fenced(async client => {
            const results: Array<{ threadId: string; totals: GmailThreadApplyTotals }> = [];
            let failure: GmailHistoryFailure | null = null;
            let savepoint = 0;
            for (const thread of pageThreads) {
              try {
                const threadTotals = await withSavepoint(client, `gmail_baseline_${savepoint++}`, async () => {
                  const seenInThread = new Set<string>();
                  const result = await applyGmailThread(client, context, thread, seenInThread);
                  await recordGmailBaselineSeen(client, baselineRun.id, seenInThread);
                  return result;
                });
                results.push({ threadId: thread.id, totals: threadTotals });
              } catch (error) {
                failure = { threadId: thread.id, code: gmailFailureCode(error) };
                break;
              }
            }
            return { results, failure };
          });
          const rowIds = applied.results.flatMap(entry => entry.totals.rowIds);
          for (const entry of applied.results) addTotals(totals, entry.totals);
          // The conversation projection stays outside the sync transaction: it opens its own.
          await persistConversations(rowIds, account);
          // The all-mail scan has no local folder of its own. It is a discovery and
          // reconciliation scope, not an invitation to run INBOX actions on every row.
          if (target.folderPath && rowIds.length) await afterIngest(rowIds, target.folderPath);
          return { appliedThreadIds: applied.results.map(entry => entry.threadId), failure: applied.failure };
        },
      });
      budget = outcome.budget;
      const pageComplete = outcome.pageComplete;

      if (!pageComplete) {
        await commit({
          cursor: null,
          pageCheckpoint: JSON.stringify({
            targetId: target.id, pageToken, startHistoryId, baselineRunId: baselineRun.id,
            processedThreadIds: [...processedOnPage],
          } satisfies GmailBaselineCheckpoint),
          // Progress is committed; the failing thread is retried on the next run.
          ...(outcome.failure ? { lastErrorCode: outcome.failure.code } : {}),
        });
        if (outcome.failure) {
          console.error(`Gmail baseline thread ${outcome.failure.threadId} could not be applied: ${outcome.failure.code}`);
        }
        return { incomplete: true, startHistoryId };
      }

      pageToken = listing.nextPageToken;
      processedOnPage = new Set<string>();
      if (!pageToken) { completed = true; break; }
      await renew();
    }

    if (!completed) {
      await commit({
        cursor: null,
        pageCheckpoint: JSON.stringify({
          targetId: target.id, pageToken, startHistoryId, baselineRunId: baselineRun.id, processedThreadIds: [...processedOnPage],
        } satisfies GmailBaselineCheckpoint),
      });
      return { incomplete: true, startHistoryId };
    }

    if (target.accountWide) {
      totals.deleted += await fenced(async client => {
        const deleted = await reconcileGmailBaseline(client, { run: baselineRun, accountId: identity.accountId });
        await finishGmailBaselineRun(client, baselineRun.id);
        return deleted;
      });
    }

    const next = targets[index + 1];
    await commit({
      cursor: null,
      pageCheckpoint: JSON.stringify({
        targetId: next?.id ?? null, pageToken: null, startHistoryId, baselineRunId: baselineRun.id, processedThreadIds: [],
      } satisfies GmailBaselineCheckpoint),
    });
    await renew();
  }

  return { incomplete: false, startHistoryId };
}

export type { GmailLabel };
