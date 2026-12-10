import { deferMailFlagReadback } from '../../mailFlagState.js';
import { publishMailStateChanged } from '../../mailStateEvents.js';
import type { PoolClient } from 'pg';
import { graphDeltaFields } from './graphDeltaFields.js';
import { graphDatabaseNowIso, parseGraphPageCheckpoint } from './graphPageCheckpoint.js';
import { lockGraphMailWrites, admitGraphDeltaLocation, prepareGraphDeltaPage, readGraphLocationSnapshots } from './graphMailContinuity.js';
import type { GraphLocationChecks } from './graphMailContinuity.js';
import { query, withTransaction } from '../../db.js';
import { bindVerifiedLegacyGraphMessages } from './graphLegacyMessageBindings.js';
import type { GraphLegacyBindingCandidate } from './graphLegacyMessageBindings.js';
import { runGraphLegacyMessageBindingRepair } from './graphLegacyMessageBindingRepair.js';
import { ProviderAuthError } from '../../providerAuthService.js';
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
import { GraphApiError, graphGet, graphUrl } from './graphApiClient.js';
import type { GraphApiOptions } from './graphApiClient.js';
import {
  GRAPH_MESSAGE_SELECT,
  compareGraphFoldersForSync,
  fetchMailFolderDeltaPage,
  fetchMailFolderSnapshot,
  fetchWellKnownFolderIds,
  fetchMessagesDeltaPage,
  graphFolderPathMap,
  localFolderForGraphFolder,
  localMessageForGraphMessage,
  providerUidForGraphMessage,
} from './graphMail.js';
import type { GraphMailFolder, GraphMailFolderSnapshot, GraphMessage, LocalGraphMessage, LocalMailFolder } from './graphMail.js';
import { applyIngestRulesToRows } from '../../providerIngestRules.js';
import { scheduleProviderMailNotifications } from '../../providerMailNotifications.js';
import { persistConversationCopiesForRows } from '../../conversationRowIngest.js';
import { immutableIdsEnabled } from './graphMessageIdType.js';
import {
  enqueueGraphBaselineRemovalCandidates,
  enqueueGraphPendingRemoval,
  processGraphPendingRemovals,
} from './graphPendingMessageRemovals.js';
import type { ConversationAccountRow } from '../../conversationRowIngest.js';
import type { FetchLike } from '../../providerAuthService.js';

/**
 * Microsoft Graph mail **folder discovery** (P07b).
 *
 * The first step of the Graph mail vertical: a connected mailbox's folder tree
 * becomes the local `folders` rows the rest of the application already reads, and
 * each folder is linked to its Graph id through `integration_collections`, so a
 * later message sync has somewhere to put its cursor and a rename is recognised as
 * a rename.
 *
 * A folder sync starts from Graph's folder delta with a stored cursor: the delta is
 * the cheap steady-state read, and the authoritative tree walk only runs when it
 * reports a structural change (a new, renamed, moved or removed folder). Counters
 * are refreshed in place, because message delivery changes them constantly and a
 * full walk on every tick would be the cost this design removes. The run still
 * takes the P03 sync lease, so two passes cannot interleave.
 *
 * When a folder's derived path changes, the messages stored under the old path are
 * moved with it. Skipping that would orphan every message in a renamed folder —
 * they would stay in the table under a path no folder owns, which is exactly the
 * silent-loss shape this work has been correcting.
 */

export interface GraphMailFolderSyncResult {
  accountId: string;
  /** Folders in the provider's tree. */
  folders: number;
  created: number;
  updated: number;
  renamed: number;
  /** Messages re-homed because their folder was renamed. */
  relocatedMessages: number;
}

interface FolderContext {
  userId: string;
  connectionId: string;
  accountId: string;
}

/** The Graph mail accounts of one connection belong to a single owner. */
/**
 * The mailboxes a connection's sync should cover.
 *
 * There are three durable ways a Graph connection can identify the mailbox it is already synchronising:
 *
 *  1. the account directly points at this provider connection;
 *  2. one of this connection's `mail_folder` projections points at the account (directly through
 *     `integration_collections.account_id`, or through the local folder for legacy rows);
 *  3. the provider connection carries the same verified provider identity as the account address.
 *
 * #2 is important. Microsoft consent/cutover can legitimately leave more than one provider_connection for the
 * same mailbox. The scheduler walks the connection that owns the mail-folder collections, while
 * `email_accounts.provider_connection_id` may point at the newer consent/cutover connection. Some older
 * collection-owning connections also do not have `provider_user_id` populated. In that state the previous
 * implementation returned zero accounts and the scheduler silently did no work.
 *
 * Persisted collection ownership is the strongest local evidence here; `folders.account_id` keeps
 * pre-account_id collection rows recoverable after upgrades.
 */
export async function listGraphMailAccounts(client: PoolClient, input: { userId: string; connectionId: string }): Promise<string[]> {
  const result = await client.query<{ id: string }>(
    `SELECT a.id FROM email_accounts a
      WHERE a.user_id = $1 AND a.mail_transport = 'microsoft_graph'
        AND (
          a.provider_connection_id = $2
          OR EXISTS (
             SELECT 1
               FROM integration_collections ic
               LEFT JOIN folders f ON f.id = ic.local_folder_id
              WHERE ic.user_id = $1
                AND ic.connection_id = $2
                AND ic.kind = 'mail_folder'
                AND (
                  ic.account_id = a.id
                  OR f.account_id = a.id
                )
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

async function graphConnectionHasMailCollections(
  client: PoolClient,
  input: { userId: string; connectionId: string },
): Promise<boolean> {
  const result = await client.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1
         FROM integration_collections ic
        WHERE ic.user_id = $1
          AND ic.connection_id = $2
          AND ic.kind = 'mail_folder'
          AND ic.enabled = true
     ) AS exists`,
    [input.userId, input.connectionId],
  );
  return result.rows[0]?.exists === true;
}

/** Find or create the local folder a Graph folder projects onto, and link it. */
async function applyFolder(client: PoolClient, context: FolderContext, remoteId: string, local: LocalMailFolder): Promise<{
  outcome: 'created' | 'updated';
  renamed: boolean;
  movedMessages: number;
  folderId: string;
}> {
  const link = await client.query<{ id: string; local_folder_id: string | null }>(
    `SELECT id, local_folder_id FROM integration_collections
      WHERE connection_id = $1 AND kind = 'mail_folder' AND remote_id = $2`,
    [context.connectionId, remoteId],
  );

  let folderId = link.rows[0]?.local_folder_id ?? null;
  let previousPath: string | null = null;
  if (folderId) {
    const current = await client.query<{ path: string }>(
      'SELECT path FROM folders WHERE id = $1 AND account_id = $2',
      [folderId, context.accountId],
    );
    // A folder deleted locally is recreated from the source on the next run.
    if (current.rows[0]) previousPath = current.rows[0].path;
    else folderId = null;
  }

  const outcome: 'created' | 'updated' = folderId ? 'updated' : 'created';
  let movedMessages = 0;
  if (folderId) {
    await client.query(
      `UPDATE folders
          SET name = $2, delimiter = $3, special_use = $4, total_count = $5, unread_count = $6, updated_at = NOW()
        WHERE id = $1`,
      [folderId, local.name, local.delimiter, local.specialUse, local.totalCount, local.unreadCount],
    );
    if (previousPath !== null && previousPath !== local.path) {
      // A path conflict means another folder now owns the new path; resolve it by
      // taking the path over rather than failing the whole run.
      await client.query('DELETE FROM folders WHERE account_id = $1 AND path = $2 AND id <> $3', [context.accountId, local.path, folderId]);
      await client.query('UPDATE folders SET path = $2, updated_at = NOW() WHERE id = $1', [folderId, local.path]);
      // One rename can re-home a whole mailbox's worth of messages. The statement is bounded so a
      // single UPDATE never locks the entire folder, while looping here keeps the move atomic with
      // the path change it belongs to.
      for (;;) {
        const moved = await client.query(
          `UPDATE messages SET folder = $2
            WHERE id IN (
              SELECT id FROM messages WHERE account_id = $1 AND folder = $3 ORDER BY id LIMIT ${MESSAGE_RELOCATE_BATCH}
            )`,
          [context.accountId, local.path, previousPath],
        );
        movedMessages += moved.rowCount ?? 0;
        if ((moved.rowCount ?? 0) < MESSAGE_RELOCATE_BATCH) break;
      }
    }
  } else {
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO folders (account_id, path, name, delimiter, special_use, total_count, unread_count)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (account_id, path) DO UPDATE SET
         name = EXCLUDED.name, delimiter = EXCLUDED.delimiter, special_use = EXCLUDED.special_use,
         total_count = EXCLUDED.total_count, unread_count = EXCLUDED.unread_count, updated_at = NOW()
       RETURNING id`,
      [context.accountId, local.path, local.name, local.delimiter, local.specialUse, local.totalCount, local.unreadCount],
    );
    folderId = inserted.rows[0]?.id ?? null;
    if (!folderId) throw new Error('Could not create the Microsoft mail folder');
  }

  if (link.rows[0]) {
    await client.query(
      `UPDATE integration_collections
          SET local_folder_id = $2,
              account_id = COALESCE(account_id, $3),
              updated_at = NOW()
        WHERE id = $1
          AND (account_id IS NULL OR account_id = $3)`,
      [link.rows[0].id, folderId, context.accountId],
    );
  } else {
    await client.query(
      `INSERT INTO integration_collections
         (user_id, connection_id, account_id, kind, remote_id, local_folder_id, enabled, source_access, user_access, dav_mode)
       VALUES ($1,$2,$3,'mail_folder',$4,$5,true,'read_only','source','off')
       ON CONFLICT DO NOTHING`,
      [context.userId, context.connectionId, context.accountId, remoteId, folderId],
    );
  }

  return { outcome, renamed: previousPath !== null && previousPath !== local.path, movedMessages, folderId };
}

/** Apply a whole folder snapshot for one account inside one transaction. */
export async function applyGraphMailFolders(
  client: PoolClient,
  context: FolderContext,
  folders: ReadonlyMap<string, LocalMailFolder>,
  options: { complete?: boolean } = {},
): Promise<{ created: number; updated: number; renamed: number; relocatedMessages: number; retracted: number }> {
  const totals = { created: 0, updated: 0, renamed: 0, relocatedMessages: 0, retracted: 0 };
  for (const [remoteId, local] of folders) {
    const applied = await applyFolder(client, context, remoteId, local);
    if (applied.outcome === 'created') totals.created += 1;
    else totals.updated += 1;
    if (applied.renamed) totals.renamed += 1;
    totals.relocatedMessages += applied.movedMessages;
  }
  // A **complete** snapshot is authoritative, so a folder it does not list no longer exists at the provider.
  // Its link is retracted rather than left as a target: a stale target kept being synced and answered 404,
  // which ended the whole account's run (GRAPH-06). The local folder and its messages are kept — deleting them
  // here would be destructive on the strength of a snapshot that could be wrong, and a message that moved is
  // re-homed by the destination folder's own delta, which is the authority on where it now lives.
  if (options.complete !== false) {
    totals.retracted = await retractGraphMailCollectionLinks(client, context, [...folders.keys()]);
  }
  return totals;
}

/** Disable the mail-folder links a complete snapshot no longer lists. */
async function retractGraphMailCollectionLinks(client: PoolClient, context: FolderContext, remoteIds: readonly string[]): Promise<number> {
  const retracted = await client.query(
    `UPDATE integration_collections
        SET enabled = false, updated_at = NOW()
      WHERE user_id = $1 AND connection_id = $2 AND account_id = $3 AND kind = 'mail_folder'
        AND enabled = true AND remote_id <> ALL($4::text[])
      RETURNING id`,
    [context.userId, context.connectionId, context.accountId, remoteIds],
  );
  return retracted.rowCount ?? retracted.rows.length;
}

/**
 * Discover the mail folders of every Graph account on one connection.
 *
 * A connection with no Graph mail account is a no-op rather than an error: the
 * provider connection exists for calendars or contacts too.
 */
export async function syncGraphMailFolders(input: {
  userId: string;
  connectionId: string;
  config?: GraphApiOptions['config'];
  fetchImpl?: FetchLike;
  owner?: string;
  /** Bound on delta rounds read before falling back to a tree snapshot; injectable for tests. */
  maxDeltaPages?: number;
  /** Folders per fenced transaction; injectable so the chunk boundary is provable. */
  folderApplyChunk?: number;
}): Promise<GraphMailFolderSyncResult[]> {
  const resolution = await withTransaction(async client => {
    const accountIds = await listGraphMailAccounts(client, {
      userId: input.userId,
      connectionId: input.connectionId,
    });
    const hasMailCollections = accountIds.length === 0
      ? await graphConnectionHasMailCollections(client, {
        userId: input.userId,
        connectionId: input.connectionId,
      })
      : false;
    return { accountIds, hasMailCollections };
  });

  if (resolution.accountIds.length === 0 && resolution.hasMailCollections) {
    throw new GraphApiError({
      code: 'NO_ACCOUNT_FOR_CONNECTION',
      message: 'Microsoft mail folders exist for this connection, but no Graph mailbox can be resolved for them',
      status: 409,
      retryable: false,
    });
  }

  // One role map for the whole connection: every account of it belongs to the same mailbox owner,
  // and resolving the eight well-known aliases once (one JSON `$batch`) is the cost we refuse to pay
  // per account and per tick.
  const wellKnownById = resolution.accountIds.length > 0
    ? await fetchWellKnownFolderIds({
      userId: input.userId,
      connectionId: input.connectionId,
      ...(input.config ? { config: input.config } : {}),
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    })
    : new Map<string, string>();

  const results: GraphMailFolderSyncResult[] = [];
  for (const accountId of resolution.accountIds) {
    results.push(await syncGraphMailFoldersForAccount({ ...input, accountId, wellKnownById }));
  }
  return results;
}

/**
 * Whether a folder-delta entry is a structural change rather than a counter refresh.
 *
 * Counts change on every delivered message, so treating any delta entry as "the tree changed" would
 * walk the whole tree on every tick. A new id, a removal, a rename, a move (the parent's stored path no
 * longer matches) or an id whose parent is unknown is structural and needs the authoritative snapshot.
 */
function graphFolderStructureChanged(
  folder: GraphMailFolder,
  localByRemoteId: ReadonlyMap<string, { path: string; name: string }>,
  wellKnownById: ReadonlyMap<string, string>,
): boolean {
  if (folder['@removed']) return true;
  const local = localByRemoteId.get(folder.id);
  if (!local) return true;
  const name = (folder.displayName ?? '').trim() || folder.id;
  if (local.name !== name) return true;
  const parentPath = folder.parentFolderId ? localByRemoteId.get(folder.parentFolderId)?.path ?? null : null;
  if (folder.parentFolderId && parentPath === null) return true;
  return localFolderForGraphFolder(folder, parentPath, wellKnownById.get(folder.id) ?? null).path !== local.path;
}

/** Refresh the counts a counts-only delta reported, without walking the tree. */
async function applyGraphFolderCounts(client: PoolClient, context: FolderContext, folders: readonly GraphMailFolder[]): Promise<void> {
  for (const folder of folders) {
    if (folder['@removed']) continue;
    await client.query(
      `UPDATE folders f
          SET total_count = $3, unread_count = $4, updated_at = NOW()
         FROM integration_collections ic
        WHERE ic.connection_id = $1 AND ic.account_id = $2 AND ic.kind = 'mail_folder'
          AND ic.remote_id = $5 AND f.id = ic.local_folder_id`,
      [context.connectionId, context.accountId, Math.max(0, folder.totalItemCount ?? 0), Math.max(0, folder.unreadItemCount ?? 0), folder.id],
    );
  }
}

/** Discover the folders of one Graph mail account under the P03 sync lease. */
export async function syncGraphMailFoldersForAccount(input: {
  userId: string;
  connectionId: string;
  accountId: string;
  config?: GraphApiOptions['config'];
  fetchImpl?: FetchLike;
  owner?: string;
  /** Resolved once per connection by the caller; a standalone pass resolves it itself. */
  wellKnownById?: ReadonlyMap<string, string>;
  /** Bound on delta rounds read in one run; injectable for tests. */
  maxDeltaPages?: number;
  /** Folders per fenced transaction; injectable so the chunk boundary is provable. */
  folderApplyChunk?: number;
}): Promise<GraphMailFolderSyncResult> {
  const owner = input.owner ?? `graph-mail-folders:${input.accountId}`;
  // One transaction for the bookkeeping that must agree: the state row, its lease and the cursor the
  // run resumes from. Splitting them cost three round trips per folder even when the delta was empty.
  const opened = await withTransaction(async client => {
    const syncStateId = await ensureSyncState(client, {
      userId: input.userId,
      connectionId: input.connectionId,
      accountId: input.accountId,
      feature: 'mail',
      coverage: 'folders',
    });
    const lease = await acquireSyncLease(client, { syncStateId, owner });
    const state = lease ? await readSyncState(client, syncStateId) : null;
    return { syncStateId, lease, state };
  });
  const { syncStateId, lease, state } = opened;
  if (!lease) {
    throw new GraphApiError({
      code: 'SYNC_ALREADY_RUNNING',
      message: 'Another Microsoft mail folder sync is already running for this account',
      status: 409,
      retryable: true,
    });
  }

  const api: GraphApiOptions = {
    userId: input.userId,
    connectionId: input.connectionId,
    owner,
    // GRAPH-04: the immutable-id preference is only used for a mailbox whose stored ids have already been
    // translated into that form; read here, from the connection's own record, never assumed.
    immutableIds: await immutableIdsEnabled(input.connectionId),
    ...(input.config ? { config: input.config } : {}),
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  };
  const context: FolderContext = {
    userId: input.userId,
    connectionId: input.connectionId,
    accountId: input.accountId,
  };

  try {
    // The listing carries no role: `wellKnownName` is a beta-only property and requesting it from v1.0 can fail
    // the whole request (GRAPH-01). Roles come from resolving each well-known alias to its real id instead. The
    // snapshot's completeness decides whether a folder that is absent may be retracted (GRAPH-06).
    const wellKnownById = input.wellKnownById ?? await fetchWellKnownFolderIds(api);
    let storedCursor = state?.cursor ?? null;
    let link: string | null = null;
    let deltaLink: string | null = storedCursor;
    let baseline = storedCursor === null;
    let deltaComplete = false;
    const deltaFolders: GraphMailFolder[] = [];

    // The folder delta is the cheap steady-state read: no entry means no tree walk at all. A rejected
    // cursor clears durably before the baseline, so a restart cannot restore it for ever.
    for (let page = 0; page < (input.maxDeltaPages ?? 10); page++) {
      let fetched;
      try {
        fetched = await fetchMailFolderDeltaPage(api, { nextLink: link, deltaLink: link ? null : deltaLink, top: FOLDER_DELTA_PAGE_SIZE });
      } catch (caught) {
        if (caught instanceof GraphApiError && caught.code === 'INVALID_SYNC_CURSOR' && deltaLink) {
          const reset = await withTransaction(client => commitSyncCheckpoint(client, {
            syncStateId, generation: lease.generation, cursor: null, clearPageCheckpoint: true, lastErrorCode: null,
          }));
          if (!reset) throw new SyncLeaseLostError();
          storedCursor = null;
          deltaLink = null;
          link = null;
          baseline = true;
          deltaFolders.length = 0;
          continue;
        }
        throw caught;
      }
      deltaFolders.push(...fetched.folders);
      if (fetched.deltaLink) deltaLink = fetched.deltaLink;
      link = fetched.nextLink;
      if (!link) { deltaComplete = true; break; }
    }

    const localRows = await withTransaction(client => client.query<{ remote_id: string; path: string; name: string }>(
      `SELECT ic.remote_id, f.path, f.name
         FROM integration_collections ic JOIN folders f ON f.id = ic.local_folder_id
        WHERE ic.connection_id = $1 AND ic.account_id = $2 AND ic.kind = 'mail_folder'`,
      [input.connectionId, input.accountId],
    ));
    const localByRemoteId = new Map(localRows.rows.map(row => [row.remote_id, { path: row.path, name: row.name }]));
    const structural = baseline || deltaFolders.some(folder => graphFolderStructureChanged(folder, localByRemoteId, wellKnownById));

    if (deltaComplete && !structural) {
      // Only counters (or nothing) moved: refresh them in place and store the cursor. The tree walk and
      // the per-folder link writes are skipped entirely. An empty delta writes nothing at all beyond the
      // one transaction that finishes the run and releases its lease.
      if (deltaFolders.length) {
        await withTransaction(client => applyGraphFolderCounts(client, context, deltaFolders));
      }
      const nextCursor = deltaLink ?? storedCursor;
      const committed = await withTransaction(async client => {
        const saved = await commitSyncCheckpoint(client, {
          syncStateId, generation: lease.generation, cursor: nextCursor, clearPageCheckpoint: true, lastErrorCode: null,
        });
        if (!saved) return false;
        if (!await finishSyncRun(client, { syncStateId, generation: lease.generation, lastErrorCode: null })) return false;
        // The checkpoint is what must not be lost; a lease release that fails here expires on its own.
        try { await releaseSyncLease(client, { syncStateId, generation: lease.generation }); } catch { /* expires on its own */ }
        return true;
      });
      if (!committed) {
        throw new GraphApiError({
          code: 'MUTATION_OUTCOME_UNKNOWN',
          message: 'The sync lease was lost before the folder delta cursor could be stored',
          status: 409,
        });
      }
      return { accountId: input.accountId, folders: localByRemoteId.size, created: 0, updated: 0, renamed: 0, relocatedMessages: 0 };
    }

    // Structural change (or a first run): read the authoritative tree. The first delta round *is* the
    // complete folder list, so a baseline that reached its delta link does not need a second walk.
    let snapshot: GraphMailFolderSnapshot;
    if (baseline && deltaComplete) {
      snapshot = { folders: deltaFolders.filter(folder => !folder['@removed']), complete: true };
    } else {
      snapshot = await fetchMailFolderSnapshot(api);
    }
    const mapped = graphFolderPathMap(snapshot.folders, wellKnownById);
    // INBOX, Sent and Drafts first, then parents before their children: the folders a user notices
    // first are projected first instead of following an opaque provider id order.
    const ordered = new Map([...mapped.entries()].sort((a, b) => compareGraphFoldersForSync(a[1], b[1])));
    // Apply the snapshot in bounded chunks, each fenced by the same lease. A chunk commits on its own,
    // so one slow or oversized folder tree never holds a single transaction (and its locks) for the
    // whole walk; the projection is idempotent, so a later chunk failing is retried by the next run.
    const entries = [...ordered.entries()];
    const applied = { created: 0, updated: 0, renamed: 0, relocatedMessages: 0, retracted: 0 };
    const chunkSize = Math.max(1, input.folderApplyChunk ?? FOLDER_APPLY_CHUNK);
    for (let offset = 0; offset < entries.length; offset += chunkSize) {
      const chunk = new Map(entries.slice(offset, offset + chunkSize));
      const partial = await withFencedSyncLease({
        syncStateId, generation: lease.generation,
        run: client => applyGraphMailFolders(client, context, chunk, { complete: false }),
      });
      applied.created += partial.created;
      applied.updated += partial.updated;
      applied.renamed += partial.renamed;
      applied.relocatedMessages += partial.relocatedMessages;
    }
    if (snapshot.complete) {
      // Retraction is a set operation against the whole snapshot, so it runs once after every chunk.
      applied.retracted = await withFencedSyncLease({
        syncStateId, generation: lease.generation,
        run: client => retractGraphMailCollectionLinks(client, context, entries.map(entry => entry[0])),
      });
    }
    if (applied.created || applied.updated || applied.renamed || applied.retracted) {
      // Progress for the interface: folders changed, so the account's mail views may be stale.
      publishMailStateChanged({ userId: input.userId, accountId: input.accountId });
    }
    const cursorToStore = deltaComplete && snapshot.complete ? (deltaLink ?? storedCursor) : storedCursor;
    const committed = await withTransaction(async client => {
      const saved = await commitSyncCheckpoint(client, {
        syncStateId,
        generation: lease.generation,
        cursor: cursorToStore,
        clearPageCheckpoint: true,
        lastErrorCode: null,
      });
      if (!saved) return false;
      // The folder snapshot is the whole declared scope of this run (SYNC-02).
      if (!await finishSyncRun(client, { syncStateId, generation: lease.generation, lastErrorCode: null })) return false;
      // The checkpoint is what must not be lost; a lease release that fails here expires on its own.
      try { await releaseSyncLease(client, { syncStateId, generation: lease.generation }); } catch { /* expires on its own */ }
      return true;
    });
    if (!committed) {
      throw new GraphApiError({
        code: 'MUTATION_OUTCOME_UNKNOWN',
        message: 'The sync lease was lost before the folder snapshot could be recorded',
        status: 409,
      });
    }
    return { accountId: input.accountId, folders: ordered.size, ...applied };
  } catch (caught) {
    // `ProviderAuthError` is not a `GraphApiError`, and a token or grant problem is the most common reason a
    // provider sync fails. Classifying it as INTERNAL_ERROR hid the one instruction that helps — reconnect or
    // grant the scope — so the authorization failures are reported by their own code, as the calendar and
    // contacts syncs already did.
    const code = caught instanceof GraphApiError || caught instanceof ProviderAuthError || caught instanceof SyncLeaseLostError ? caught.code : 'INTERNAL_ERROR';
    await withTransaction(client => failSyncRun(client, { syncStateId, generation: lease.generation, errorCode: code })).catch(() => {});
    throw caught;
  }
}

/**
 * Microsoft Graph **message metadata** sync (P07b, second slice).
 *
 * One delta cursor per folder collection in `sync_states`, so a later run reads
 * only what changed. Identity is the provider's immutable message id
 * (`messages.provider_message_id`, migration `0108`), never the RFC `Message-ID`
 * and never a hash of it; `uid` is derived so the column's legacy
 * `UNIQUE (account_id, uid, folder)` stays meaningful.
 *
 * Two rules are inherited deliberately from the IMAP path rather than invented:
 * the `*_changed_at` local-wins window, so a flag the user just changed is not
 * reverted by a sync that read the server before the change landed; and a delta
 * token Graph rejects (`410`) rebuilding the folder from a baseline **and
 * reconciling**, because a plain re-read would miss whatever was deleted while the
 * cursor was unusable.
 *
 * Not yet here: body, attachments and message mutations. This slice brings the
 * message list — subject, correspondents, date, snippet, flags, thread — into the
 * local model, which is what the interface lists.
 */


export interface GraphMailMessageSyncResult {
  accountId: string;
  folders: number;
  created: number;
  updated: number;
  deleted: number;
  skipped: number;
  fullSyncFolders: number;
  /** Folders whose delta did not reach its end within one run, so their snapshot is only a prefix (SYNC-04). */
  incompleteFolders: number;
  /** Folders that could not be synchronised at all this run; the others still were (GRAPH-06). */
  failedFolders: number;
}

/** One folder's outcome, so a caller can tell a baseline from an incremental run. */
interface FolderMessageSyncResult {
  created: number;
  updated: number;
  deleted: number;
  skipped: number;
  fullSync: boolean;
  /** The delta did not reach its end within one run; the local snapshot is a prefix, not the folder (SYNC-04). */
  incomplete: boolean;
}

/** The local folder a mail-folder collection projects onto. */
interface FolderTarget {
  collectionId: string;
  remoteId: string;
  folderPath: string;
}

interface MessageContext {
  userId: string;
  accountId: string;
  connectionId: string;
  folderPath: string;
  remoteFolderId?: string;
}

const MESSAGE_MAX_PAGES = 1000;
/** Folder-delta page size preference; the tree walk in the adapter pages at the same size. */
const FOLDER_DELTA_PAGE_SIZE = 100;
/**
 * How many folders one fenced transaction applies.
 *
 * The folder tree is bounded at 2 000 entries and each entry costs several statements, so one
 * transaction for the whole snapshot held locks for the entire walk. Chunks commit independently:
 * a failed run keeps the folders it already applied (the projection is idempotent) and the cursor is
 * only advanced after the last chunk.
 */
const FOLDER_APPLY_CHUNK = 100;
/** Rows moved per statement when a folder rename re-homes its messages. */
const MESSAGE_RELOCATE_BATCH = 500;

/**
 * Graph message delta is folder-scoped: @removed(reason=deleted) may mean a
 * true deletion or a move out of this folder. Tombstones therefore never
 * authorize an immediate local DELETE. They are persisted for delayed,
 * repeatable reconciliation after the normal folder deltas have run.
 *
 * The paging checkpoint itself is shared with the calendar and contacts
 * deltas (`GraphPageCheckpoint`), so all three resume the same way.
 */

/** The local-wins window the IMAP path uses, in seconds. */
const LOCAL_WINS_SECONDS = 30;

/**
 * The compatibility UIDs a page will write, resolved against the target folder in one read.
 *
 * `messages` keeps the legacy UNIQUE (account_id, uid, folder) beside the provider
 * identity. The derived number is stable, but two different provider ids can collide on
 * it, and a collision used to abort the row and need a SAVEPOINT retry. Reading the
 * folder's numbers once lets the page pick a free one up front, so the ordinary insert
 * needs no savepoint. Numbers are reserved in page order, so no two messages of one page
 * pick the same one.
 */
async function planGraphMessageUids(
  client: PoolClient,
  input: { accountId: string; folderPath: string; messages: ReadonlyArray<{ providerMessageId: string; uid: string }> },
): Promise<Map<string, string>> {
  const candidates = input.messages.map(message =>
    [0, 1, 2].map(attempt => providerUidForGraphMessage(message.providerMessageId, attempt)));
  const wanted = [...new Set(candidates.flat())];
  const taken = new Map<string, string>();
  if (wanted.length) {
    const existing = await client.query<{ uid: string; provider_message_id: string | null }>(
      `SELECT uid::text AS uid, provider_message_id
         FROM messages
        WHERE account_id = $1 AND folder = $2 AND uid = ANY($3::bigint[])`,
      [input.accountId, input.folderPath, wanted],
    );
    for (const row of existing.rows) taken.set(row.uid, row.provider_message_id ?? '');
  }
  const planned = new Map<string, string>();
  for (const [index, message] of input.messages.entries()) {
    const uid = candidates[index]!.find(candidate => {
      const owner = taken.get(candidate);
      return owner === undefined || owner === message.providerMessageId;
    });
    if (!uid) continue;
    planned.set(message.providerMessageId, uid);
    taken.set(uid, message.providerMessageId);
  }
  return planned;
}

interface AppliedGraphRow {
  id: string;
  inserted: boolean;
  flags_protected: boolean;
}

/** Upsert one message row, including the header hydration the caller used to update separately. */
async function upsertGraphMessageRow(
  client: PoolClient,
  context: MessageContext,
  message: GraphMessage,
  local: LocalGraphMessage,
  uid: string,
): Promise<AppliedGraphRow | null> {
  const result = await client.query<AppliedGraphRow>(
    `INSERT INTO messages (
       account_id, uid, folder, provider_message_id, message_id, thread_id, subject, from_name, from_email,
       to_addresses, cc_addresses, reply_to, list_unsubscribe, list_unsubscribe_post,
       date, snippet, is_read, is_starred, has_attachments, synced_at, draft_bcc_addresses,
       parsed_headers, parsed_headers_complete
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12::jsonb,$13,$14,$15,$16,$17,$18,$19,NOW(),$22::jsonb,$23::jsonb,$24)
     ON CONFLICT (account_id, provider_message_id) WHERE provider_message_id IS NOT NULL DO UPDATE SET
     provider_visibility_checked_at = CASE WHEN messages.is_deleted OR messages.is_archived
       THEN NULL ELSE messages.provider_visibility_checked_at END,
       folder = EXCLUDED.folder,
       uid = EXCLUDED.uid,
       message_id = CASE WHEN $21::jsonb ? 'internetMessageId' THEN EXCLUDED.message_id ELSE messages.message_id END,
       thread_id = CASE WHEN $21::jsonb ? 'conversationId' THEN EXCLUDED.thread_id ELSE messages.thread_id END,
       subject = CASE WHEN $21::jsonb ? 'subject' THEN EXCLUDED.subject ELSE messages.subject END,
       from_name = CASE WHEN $21::jsonb ? 'from' THEN EXCLUDED.from_name ELSE messages.from_name END,
       from_email = CASE WHEN $21::jsonb ? 'from' THEN EXCLUDED.from_email ELSE messages.from_email END,
       to_addresses = CASE WHEN $21::jsonb ? 'toRecipients' THEN EXCLUDED.to_addresses ELSE messages.to_addresses END,
       cc_addresses = CASE WHEN $21::jsonb ? 'ccRecipients' THEN EXCLUDED.cc_addresses ELSE messages.cc_addresses END,
       draft_bcc_addresses = CASE WHEN $21::jsonb ? 'bccRecipients' THEN EXCLUDED.draft_bcc_addresses ELSE messages.draft_bcc_addresses END,
       reply_to = CASE WHEN $21::jsonb ? 'replyTo' THEN EXCLUDED.reply_to ELSE messages.reply_to END,
       -- Graph delta entries may omit internet headers; retain prior hydration.
       list_unsubscribe = COALESCE(EXCLUDED.list_unsubscribe, messages.list_unsubscribe),
       list_unsubscribe_post = COALESCE(EXCLUDED.list_unsubscribe_post, messages.list_unsubscribe_post),
       date = CASE WHEN $21::jsonb ?| ARRAY['receivedDateTime','sentDateTime'] THEN EXCLUDED.date ELSE messages.date END,
       snippet = CASE WHEN $21::jsonb ? 'bodyPreview' THEN EXCLUDED.snippet ELSE messages.snippet END,
       is_read = CASE
         WHEN NOT ($21::jsonb ? 'isRead') THEN messages.is_read
         WHEN NOT EXISTS (
           SELECT 1 FROM mail_flag_intents intent WHERE intent.message_id = messages.id
             AND intent.flag = '\\Seen' AND intent.status IN ('pending','writing','readback')
         ) AND (messages.read_changed_at IS NULL OR messages.read_changed_at < NOW() - make_interval(secs => $20))
           THEN EXCLUDED.is_read ELSE messages.is_read END,
       is_starred = CASE
         WHEN NOT ($21::jsonb ? 'flag') THEN messages.is_starred
         WHEN NOT EXISTS (
           SELECT 1 FROM mail_flag_intents intent WHERE intent.message_id = messages.id
             AND intent.flag = '\\Flagged' AND intent.status IN ('pending','writing','readback')
         ) AND (messages.star_changed_at IS NULL OR messages.star_changed_at < NOW() - make_interval(secs => $20))
           THEN EXCLUDED.is_starred ELSE messages.is_starred END,
       has_attachments = CASE WHEN $21::jsonb ? 'hasAttachments' THEN EXCLUDED.has_attachments ELSE messages.has_attachments END,
       -- The former separate headers UPDATE, folded into the same statement.
       parsed_headers = CASE WHEN $24::boolean THEN $23::jsonb ELSE messages.parsed_headers END,
       parsed_headers_complete = messages.parsed_headers_complete OR $24::boolean,
       synced_at = NOW()
     RETURNING id, (xmax = 0) AS inserted,
       (read_changed_at >= NOW() - make_interval(secs => $20)
        OR star_changed_at >= NOW() - make_interval(secs => $20)
        OR EXISTS (SELECT 1 FROM mail_flag_intents intent WHERE intent.message_id = messages.id
                    AND intent.status IN ('pending','writing','readback'))) IS TRUE AS flags_protected`,
    [
      context.accountId, uid, context.folderPath, local.providerMessageId, local.messageId, local.threadId,
      local.subject, local.fromName, local.fromEmail,
      JSON.stringify(local.toAddresses), JSON.stringify(local.ccAddresses), JSON.stringify(local.replyTo),
      local.listUnsubscribe, local.listUnsubscribePost,
      local.date, local.snippet, local.isRead, local.isStarred, local.hasAttachments, LOCAL_WINS_SECONDS,
      JSON.stringify(graphDeltaFields(message)),
      JSON.stringify(local.bccAddresses),
      local.parsedHeadersComplete ? JSON.stringify(local.parsedHeaders) : null,
      local.parsedHeadersComplete,
    ],
  );
  return result.rows[0] ?? null;
}

/**
 * Upsert one page of messages.
 *
 * The `ON CONFLICT` target is the partial provider-identity index: an identical
 * message is updated in place, so re-reading the same page changes nothing. A `uid`
 * collision — astronomically unlikely, and possible only between two *different*
 * provider ids — is resolved before any row is written instead of failing the page.
 *
 * The page's repeated reads and writes are batched: one location read for every
 * identity, one UID read, one upsert per row, one legacy-binding candidate join and
 * one pending-removal delete. Each statement is still page-scoped by the same
 * account lock, so the projection order and outcome do not change.
 */
export async function applyGraphMailMessagesPage(
  client: PoolClient,
  context: MessageContext,
  messages: readonly GraphMessage[],
  locationChecks: GraphLocationChecks = new Map(),
): Promise<{ created: number; updated: number; deleted: number; skipped: number; rowIds: string[]; ingestRowIds: string[] }> {
  await lockGraphMailWrites(client, context.accountId);
  const totals = { created: 0, updated: 0, deleted: 0, skipped: 0, rowIds: [] as string[], ingestRowIds: [] as string[] };

  // Everything a page can decide in one read is read once, before any row is written.
  const live: Array<{ index: number; local: LocalGraphMessage }> = [];
  for (const [index, message] of messages.entries()) {
    if (!message.id || message['@removed']) continue;
    const local = localMessageForGraphMessage(message);
    if (local) live.push({ index, local });
  }
  const locationSnapshots = await readGraphLocationSnapshots(
    client, context.accountId, live.map(entry => entry.local.providerMessageId),
  );
  const plannedUids = await planGraphMessageUids(client, {
    accountId: context.accountId,
    folderPath: context.folderPath,
    messages: live.map(entry => ({ providerMessageId: entry.local.providerMessageId, uid: entry.local.uid })),
  });
  const localByIndex = new Map(live.map(entry => [entry.index, entry.local]));

  // One DELETE for the page, flushed before a tombstone could enqueue a row again so
  // the order-dependent outcome of the former per-message deletes is preserved exactly.
  const pendingRemovalClears: string[] = [];
  const flushPendingRemovalClears = async () => {
    if (!pendingRemovalClears.length) return;
    const rowIds = pendingRemovalClears.splice(0);
    await client.query('DELETE FROM graph_pending_message_removals WHERE message_row_id = ANY($1::uuid[])', [rowIds]);
  };
  const legacyCandidates: GraphLegacyBindingCandidate[] = [];

  for (const [messageIndex, message] of messages.entries()) {
    if (!message.id) { totals.skipped += 1; continue; }
    if (message['@removed']) {
      // Be conservative with destructive provider events. Only an explicit
      // `deleted` removal is authoritative enough to remove the local row.
      if (message['@removed'].reason !== 'deleted') {
        totals.skipped += 1;
        continue;
      }
      // Only folder-delta callers know the provider folder identity needed
      // for durable tombstone reconciliation. Search/import callers never use
      // tombstones and must not fabricate a remote folder id.
      if (!context.remoteFolderId) {
        totals.skipped += 1;
        continue;
      }

      // Preserve the former order: a live row applied earlier cleared its
      // tombstone immediately, so it must be cleared before this one is queued.
      await flushPendingRemovalClears();
      await enqueueGraphPendingRemoval(client, {
        connectionId: context.connectionId,
        accountId: context.accountId,
        providerMessageId: message.id,
        sourceFolderPath: context.folderPath,
        sourceFolderRemoteId: context.remoteFolderId,
      });
      totals.skipped += 1;
      continue;
    }
    if (!await admitGraphDeltaLocation(client, {
      accountId: context.accountId, connectionId: context.connectionId,
      folderPath: context.folderPath, messageId: message.id, checks: locationChecks,
      snapshots: locationSnapshots,
    })) { totals.skipped += 1; continue; }
    const local = localByIndex.get(messageIndex);
    if (!local) { totals.skipped += 1; continue; }
    const uid = plannedUids.get(local.providerMessageId);
    // No free compatibility number among the bounded attempts: the row is skipped,
    // exactly as the former three-attempt retry loop ended.
    if (!uid) { totals.skipped += 1; continue; }
    // The UID was resolved against the folder under the page lock, so the ordinary
    // insert needs no SAVEPOINT. A residual unique violation is a genuine conflict
    // (a writer outside this account lock); the page fails, its cursor is not
    // advanced and the next run retries it.
    const applied = await upsertGraphMessageRow(client, context, message, local, uid);
    if (!applied) { totals.skipped += 1; continue; }
    // This transaction has now written the row, so a later duplicate of the same
    // identity in this page must re-read it instead of trusting the page snapshot.
    locationSnapshots.delete(message.id);
    // Persist before the delta/history cursor can advance, including when the
    // protected value happens to agree: the provider may change again meanwhile.
    if (applied.flags_protected) await deferMailFlagReadback(applied.id, client);
    // A legacy IMAP row remains a distinct physical copy. Bind it only after
    // Graph has given us one verified provider record and strict corroborating
    // metadata makes exactly one counterpart eligible. The candidate read runs
    // once for the page and the binding writes keep this row order.
    legacyCandidates.push({
      canonicalMessageId: applied.id,
      providerMessageId: local.providerMessageId,
      rfcMessageId: local.messageId,
      fromEmail: local.fromEmail,
      date: local.date,
    });
    // The id is collected so the caller can run the conversation projection
    // **after** this transaction commits: the engine opens its own, and nesting
    // the two is the mistake this return value exists to prevent.
    pendingRemovalClears.push(applied.id);
    totals.rowIds.push(applied.id);
    if (applied.inserted) { totals.created += 1; totals.ingestRowIds.push(applied.id); }
    else totals.updated += 1;
  }

  await bindVerifiedLegacyGraphMessages(client, {
    accountId: context.accountId,
    connectionId: context.connectionId,
    folderPath: context.folderPath,
    messages: legacyCandidates,
  });
  await flushPendingRemovalClears();
  return totals;
}

/** The enabled mail-folder collections of one connection, with their local paths. */
export async function listGraphFolderTargets(client: PoolClient, input: { connectionId: string; accountId: string }): Promise<FolderTarget[]> {
  const result = await client.query<{ collection_id: string; remote_id: string; path: string }>(
    `SELECT ic.id AS collection_id, ic.remote_id, f.path
       FROM integration_collections ic
       JOIN folders f ON f.id = ic.local_folder_id
      WHERE ic.connection_id = $1
         AND ic.kind = 'mail_folder'
         AND ic.enabled = true
         AND (
           ic.account_id = $2
           OR (ic.account_id IS NULL AND f.account_id = $2)
         )
      ORDER BY CASE f.path WHEN 'INBOX' THEN 0 WHEN 'Sent' THEN 1 WHEN 'Drafts' THEN 2 ELSE 3 END,
               f.path`,
    [input.connectionId, input.accountId],
  );
  return result.rows.map(row => ({ collectionId: row.collection_id, remoteId: row.remote_id, folderPath: row.path }));
}


/**
 * Project the messages a page wrote into the conversation engine.
 *
 * Called **after** the page's transaction commits. The engine runs the whole page
 * in one SERIALIZABLE transaction under the per-account serialize key, with a
 * SAVEPOINT per row, so a single failure is recorded against that row instead of
 * aborting the sync. The body of a Graph message is not needed here: delivery and
 * provider metadata come from the persisted row, which is what the ingest paths share.
 *
 * Exported because provider-side search writes rows through the same projection and
 * must run the same post-commit step, rather than a second copy of it.
 */
export async function persistConversations(rowIds: readonly string[], account: ConversationAccountRow): Promise<void> {
  await persistConversationCopiesForRows(rowIds, account).catch(error =>
    console.warn('Graph conversation projection failed:', error instanceof Error ? error.message : error));
}


/**
 * Bound recovery work to hidden projections. A delta is not proof of current
 * visibility: read the physical provider identity and fence the response against
 * both the message/account snapshot and every recorded delete or move intent.
 * Historical delete/move records remain a conservative operator-review boundary.
 */
export async function reconcileGraphMailVisibility(input: GraphApiOptions & { accountId: string; connectionId: string }): Promise<number> {
  const candidates = await query<{
    id: string; provider_message_id: string; row_version: string; account_version: string;
    folder: string; synced_at: string | null;
  }>(
    `SELECT m.id, m.provider_message_id, m.xmin::text AS row_version, a.xmin::text AS account_version,
            m.folder, m.synced_at::text AS synced_at
       FROM messages m JOIN email_accounts a ON a.id = m.account_id
      WHERE a.id = $1 AND a.user_id = $2 AND a.provider_connection_id = $3
        AND a.mail_transport = 'microsoft_graph'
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
  const api: GraphApiOptions = { ...input, immutableIds: input.immutableIds ?? (candidates.rows.length > 0 && await immutableIdsEnabled(input.connectionId)) };
  for (const candidate of candidates.rows) {
    let remote: GraphMessage | null;
    try {
      remote = await graphGet<GraphMessage>(api, graphUrl(`/me/messages/${encodeURIComponent(candidate.provider_message_id)}`, { $select: GRAPH_MESSAGE_SELECT }));
      if (!remote || remote.id !== candidate.provider_message_id
          || typeof remote.parentFolderId !== 'string' || !remote.parentFolderId) {
        throw new Error('Invalid Graph visibility snapshot');
      }
    } catch (error) {
      // Authorization loss applies to the account, not just this candidate.
      if (error instanceof ProviderAuthError || (error instanceof GraphApiError
          && ['PROVIDER_AUTH_REQUIRED', 'INSUFFICIENT_SCOPES'].includes(error.code))) throw error;
      if (error instanceof GraphApiError && error.status === 404) remote = null;
      else {
        // An unavailable or malformed item is not evidence of absence. Back off
        // this exact snapshot so it cannot starve later recovery or folder sync.
        await query(`UPDATE messages m SET provider_visibility_checked_at=clock_timestamp()
          FROM email_accounts a WHERE m.id=$1 AND m.xmin::text=$2 AND a.id=m.account_id
            AND a.xmin::text=$3 AND a.id=$4 AND a.user_id=$5 AND a.provider_connection_id=$6
            AND a.mail_transport='microsoft_graph'`,
          [candidate.id, candidate.row_version, candidate.account_version, input.accountId, input.userId, input.connectionId]);
        console.warn('Graph visibility recovery deferred', error instanceof GraphApiError ? error.code : 'INVALID_OR_UNAVAILABLE_SNAPSHOT');
        if (error instanceof GraphApiError && error.status === 429) break;
        continue;
      }
    }
    const changed = await withTransaction(async client => {
      await lockGraphMailWrites(client, input.accountId);
      const held = await client.query<{ id: string }>(
        `SELECT m.id FROM messages m JOIN email_accounts a ON a.id = m.account_id
          WHERE m.id = $1 AND m.xmin::text = $2 AND a.xmin::text = $3
            AND a.id = $4 AND a.user_id = $5 AND a.provider_connection_id = $6
            AND a.mail_transport = 'microsoft_graph'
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
      if (!remote?.parentFolderId) return false;
      const target = await client.query<{ path: string }>(
        `SELECT f.path FROM integration_collections ic JOIN folders f ON f.id = ic.local_folder_id
          WHERE ic.connection_id = $1 AND ic.user_id = $2 AND ic.remote_id = $3
            AND ic.kind = 'mail_folder' AND ic.enabled AND f.account_id = $4`,
        [input.connectionId, input.userId, remote.parentFolderId, input.accountId],
      );
      const folderPath = target.rows[0]?.path;
      if (!folderPath) return false;
      const applied = await applyGraphMailMessagesPage(client, {
        userId: input.userId, accountId: input.accountId, connectionId: input.connectionId,
        folderPath, remoteFolderId: remote.parentFolderId,
      }, [remote], new Map([[candidate.provider_message_id, candidate]]));
      if (!applied.rowIds.includes(candidate.id)) return false;
      await client.query('UPDATE messages SET is_deleted = false, is_archived = false, provider_visibility_checked_at = clock_timestamp() WHERE id = $1', [candidate.id]);
      return true;
    });
    if (changed) recovered += 1;
  }
  if (recovered) publishMailStateChanged({ userId: input.userId, accountId: input.accountId });
  return recovered;
}

/**
 * Sync the messages of every discovered folder of one Graph mail account.
 *
 * Folder discovery must have run first: a folder with no collection and no local
 * path has no cursor to keep and no `messages.folder` value to write.
 */
export async function syncGraphMailMessagesForAccount(input: {
  userId: string;
  connectionId: string;
  accountId: string;
  config?: GraphApiOptions['config'];
  fetchImpl?: FetchLike;
  owner?: string;
  /** The page cap for one folder's delta; injectable so the "limited run is not complete" path is provable. */
  maxPages?: number;
  /** Bounded local legacy-alias recovery slice; test/operational injection only. */
  legacyBindingRepairLimit?: number;
  /**
   * A push hint names the resource that changed, not the whole mailbox. When set, only that
   * collection (or the first folders, INBOX first, for a mailbox-wide notification) is pulled;
   * the periodic schedule still covers everything.
   */
  folderScope?: { collectionId?: string | null; maxFolders?: number };
}): Promise<GraphMailMessageSyncResult> {
  // Loaded once, for the conversation projection: the folder-level function would
  // otherwise query it per folder, and the projection needs the transport and host to
  // derive the provider identity.
  const accountResult = await query<ConversationAccountRow>(
    'SELECT id, user_id, imap_host, mail_transport, provider_connection_id, folder_mappings FROM email_accounts WHERE id = $1',
    [input.accountId],
  );
  const account = accountResult.rows[0];
  if (!account) return { accountId: input.accountId, folders: 0, created: 0, updated: 0, deleted: 0, skipped: 0, fullSyncFolders: 0, incompleteFolders: 0, failedFolders: 0 };

  // Resolve the immutable-id preference once per account run and hand it to every
  // folder/visibility/removal pass, instead of re-reading the connection per folder.
  const immutableIds = await immutableIdsEnabled(input.connectionId);
  await reconcileGraphMailVisibility({ ...input, immutableIds });
  const allTargets = await withTransaction(client => listGraphFolderTargets(client, input));
  // `listGraphFolderTargets` already orders INBOX first, so a mailbox-wide hint's bounded slice is the
  // folder the user notices first; a hint that names a collection pulls exactly that one.
  const targets = input.folderScope
    ? (input.folderScope.collectionId
      ? allTargets.filter(target => target.collectionId === input.folderScope!.collectionId)
      : allTargets.slice(0, Math.max(1, input.folderScope.maxFolders ?? 1)))
    : allTargets;
  const totals: GraphMailMessageSyncResult = {
    accountId: input.accountId, folders: 0, created: 0, updated: 0, deleted: 0, skipped: 0, fullSyncFolders: 0, incompleteFolders: 0, failedFolders: 0,
  };

  for (const target of targets) {
    try {
      const result = await syncGraphMailMessagesForFolder({ ...input, account, target, immutableIds });
      totals.folders += 1;
      totals.created += result.created;
      totals.updated += result.updated;
      totals.deleted += result.deleted;
      totals.skipped += result.skipped;
      if (result.fullSync) totals.fullSyncFolders += 1;
      if (result.incomplete) totals.incompleteFolders += 1;
    } catch (caught) {
      const code = caught instanceof GraphApiError || caught instanceof ProviderAuthError || caught instanceof SyncLeaseLostError
        ? caught.code : 'INTERNAL_ERROR';
      // One unusable folder must not end the whole mailbox's run (GRAPH-06), but an error that says the *run*
      // or the *connection* is over must still stop it: a lost lease means another worker owns the collection,
      // and a revoked grant or missing scope is not one folder's problem.
      const fatal = caught instanceof SyncLeaseLostError
        || caught instanceof ProviderAuthError
        || (caught instanceof GraphApiError && (caught.code === 'PROVIDER_AUTH_REQUIRED' || caught.code === 'INSUFFICIENT_SCOPES'));
      if (fatal) throw caught;

      totals.failedFolders += 1;
      console.warn(`Graph mail: folder ${target.remoteId} could not be synchronised (${code}):`, caught instanceof Error ? caught.message : caught);
      // A folder the provider no longer has (404) is retracted from the targets so the next discovery drops
      // it, instead of failing the same way on every run.
      if (caught instanceof GraphApiError && caught.code === 'RESOURCE_NOT_FOUND') {
        await withTransaction(client => client.query(
          `UPDATE integration_collections SET enabled = false, updated_at = NOW()
            WHERE id = $1 AND user_id = $2`,
          [target.collectionId, input.userId],
        )).catch(() => { /* the run's other folders are what matter here */ });
      }
    }
  }
  // Reconcile delayed tombstones only after the normal folder deltas. A fresh
  // provider row gets the first chance to cancel its pending removal, so a due
  // tombstone can never race ahead of current mailbox state.
  const pending = await processGraphPendingRemovals({
    userId: input.userId,
    connectionId: input.connectionId,
    accountId: input.accountId,
    immutableIds,
    ...(input.config ? { config: input.config } : {}),
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  });

  totals.deleted += pending.deleted;
  totals.updated += pending.relocated;
  if (pending.deleted || pending.relocated) {
    publishMailStateChanged({ userId: input.userId, accountId: input.accountId });
  }

  // Existing IMAP-era rows are not re-emitted by a current Graph delta. Repair one bounded local slice after the
  // regular account pass; it has separate durable state and cannot alter any folder cursor or provider data.
  try {
    const repair = await withTransaction(client => runGraphLegacyMessageBindingRepair(client, {
      userId: input.userId, accountId: input.accountId, connectionId: input.connectionId,
      ...(input.legacyBindingRepairLimit !== undefined ? { limit: input.legacyBindingRepairLimit } : {}),
    }));
    if (repair.needsReview || repair.failed) {
      console.warn(`Graph mail legacy binding repair for ${input.accountId}: bound=${repair.bound}, needs_review=${repair.needsReview}, failed=${repair.failed}`);
    }
  } catch (error) {
    // The normal delta was already committed. Do not turn a local optional repair failure into a cursor retry.
    console.warn(`Graph mail legacy binding repair failed for ${input.accountId}:`, error instanceof Error ? error.message : error);
  }
  return totals;
}

/** Sync one folder collection under the P03 lease that owns its delta cursor. */
export async function syncGraphMailMessagesForFolder(input: {
  userId: string;
  connectionId: string;
  accountId: string;
  /** Loaded once by the account-level caller; the conversation projection needs it. */
  account: ConversationAccountRow;
  target: FolderTarget;
  config?: GraphApiOptions['config'];
  fetchImpl?: FetchLike;
  owner?: string;
  /** The page cap for this folder's delta; see the account-level input. */
  maxPages?: number;
  /** Resolved once by the account-level caller; omitted callers read the connection here. */
  immutableIds?: boolean;
}): Promise<FolderMessageSyncResult> {
  const syncStateId = await withTransaction(client => ensureSyncState(client, {
    userId: input.userId,
    connectionId: input.connectionId,
    accountId: input.accountId,
    feature: 'mail',
    collectionId: input.target.collectionId,
    coverage: 'messages',
  }));

  const owner = input.owner ?? `graph-mail-messages:${input.target.collectionId}`;
  const lease = await withTransaction(client => acquireSyncLease(client, { syncStateId, owner }));
  if (!lease) {
    throw new GraphApiError({
      code: 'SYNC_ALREADY_RUNNING',
      message: `Another Microsoft message sync is already running for folder ${input.target.remoteId}`,
      status: 409,
      retryable: true,
    });
  }

  const api: GraphApiOptions = {
    userId: input.userId,
    connectionId: input.connectionId,
    owner,
    immutableIds: input.immutableIds ?? await immutableIdsEnabled(input.connectionId),
    ...(input.config ? { config: input.config } : {}),
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  };
  const context: MessageContext = {
    userId: input.userId,
    accountId: input.accountId,
    connectionId: input.connectionId,
    folderPath: input.target.folderPath,
    remoteFolderId: input.target.remoteId,
  };

  try {
    const state = await withTransaction(client => readSyncState(client, syncStateId));
    let checkpoint = parseGraphPageCheckpoint(state?.pageCheckpoint);
    let cursor = state?.cursor ?? null;

    // A checkpoint written before baselineStartedAt existed cannot safely support
    // destructive reconciliation. Restart that baseline instead of guessing.
    if (checkpoint?.fullSync && checkpoint.baselineStartedAt === null) {
      checkpoint = null;
    }

    let fullSync = checkpoint?.fullSync ?? cursor === null;
    let nextLink: string | null = checkpoint?.nextLink ?? null;
    let baselineStartedAt: string | null = fullSync
      ? (checkpoint?.baselineStartedAt ?? await graphDatabaseNowIso())
      : null;

    const totals = { created: 0, updated: 0, deleted: 0, skipped: 0 };
    let complete = false;
    let pagesFetched = 0;
    const maxPages = input.maxPages ?? MESSAGE_MAX_PAGES;

    while (pagesFetched < maxPages) {
      let fetched;
      try {
        fetched = await fetchMessagesDeltaPage(api, {
          folderId: input.target.remoteId,
          nextLink,
          deltaLink: nextLink ? null : cursor,
        });
      } catch (caught) {
        // Either a saved deltaLink or an in-flight nextLink may expire. Clear the
        // rejected continuation DURABLY before starting a new baseline; otherwise
        // a process restart can restore the same broken nextLink forever.
        if (caught instanceof GraphApiError && caught.code === 'INVALID_SYNC_CURSOR' && (cursor || nextLink)) {
          cursor = null;
          nextLink = null;
          fullSync = true;
          baselineStartedAt = await graphDatabaseNowIso();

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
      pagesFetched += 1;

      const prepared = await prepareGraphDeltaPage(api, {
        accountId: input.accountId, folderPath: input.target.folderPath,
        remoteFolderId: input.target.remoteId, messages: fetched.messages,
      });
      const applied = await withFencedSyncLease({
        syncStateId,
        generation: lease.generation,
        run: client => applyGraphMailMessagesPage(
          client, context, prepared.messages, prepared.checks,
        ),
      });
      await persistConversations(applied.rowIds, input.account);
      // MAIL-01: a blocked sender's mail must not stay in a native account's inbox either. The block list
      // runs on the rows this page just stored, through the provider port, and only for a folder that is the
      // account's inbox.
      await applyIngestRulesToRows({
        userId: input.userId,
        connectionId: input.connectionId,
        account: input.account,
        folder: input.target.folderPath,
        rowIds: applied.ingestRowIds,
        providerName: 'Microsoft Graph',
      }).catch((error: unknown) => console.warn('Microsoft Graph ingest block list failed:', error instanceof Error ? error.message : error));
      // Notification parity with the IMAP sync's canonical new-mail event: an
      // incremental INBOX delta notifies once per page, using only the rows the
      // delta created (ingestRowIds). A full baseline is the mailbox's past, not
      // new mail, and non-inbox folders never notify.
      if (!fullSync && input.target.folderPath === 'INBOX' && applied.ingestRowIds.length > 0) {
        scheduleProviderMailNotifications({ userId: input.userId, rowIds: applied.ingestRowIds });
      }
      // Rules can finish after the first invalidation. Reconcile their final state too.
      if (applied.created || applied.updated || applied.deleted) {
        publishMailStateChanged({ userId: input.userId, accountId: input.accountId });
      }
      totals.created += applied.created;
      totals.updated += applied.updated;
      totals.deleted += applied.deleted;
      totals.skipped += applied.skipped;
      if (fetched.deltaLink) cursor = fetched.deltaLink;
      nextLink = fetched.nextLink;
      if (!nextLink) { complete = true; break; }

      // Keep the continuation checkpoint bounded. The watermark stays constant
      // for the whole full baseline and survives worker/process restarts.
      const checkpointSaved = await withTransaction(client => commitSyncCheckpoint(client, {
        syncStateId,
        generation: lease.generation,
        pageCheckpoint: JSON.stringify({ nextLink, fullSync, baselineStartedAt }),
        lastErrorCode: null,
      }));
      if (!checkpointSaved) throw new SyncLeaseLostError();
    }

    if (!complete) {
      // The page cap was reached before the delta ended, so `seen` (and the local snapshot) is only a prefix.
      // Reconciling deletions against a prefix would delete messages that simply had not been read yet, and
      // storing a cursor would skip everything after the cap for ever (SYNC-04). The stored cursor is left
      // untouched and the run does not claim a successful synchronisation.
      await withTransaction(client => releaseSyncLease(client, { syncStateId, generation: lease.generation })).catch(() => {});
      return { ...totals, fullSync, incomplete: true };
    }

    // A rebuilt Graph baseline is authoritative for messages it returns, but
    // absence from that enumeration is never an immediate deletion. Stale rows
    // become durable reconciliation candidates and must pass delayed provider
    // verification before a local DELETE is allowed.
    //
    // This is deliberately fail-safe. A baseline can be restarted or overlap
    // mailbox changes, and inferring deletion from absence previously caused
    // newly delivered mail to disappear minutes after it had been displayed.
    const committed = await withTransaction(async client => {
      const saved = await commitSyncCheckpoint(client, {
        syncStateId,
        generation: lease.generation,
        cursor,
        clearPageCheckpoint: true,
        lastErrorCode: null,
      });
      if (!saved) return false;

      // Baseline omission may only feed destructive reconciliation when the
      // per-item verifier has established stable Graph identity. Absence is
      // never sufficient deletion evidence.
      if (fullSync && baselineStartedAt) {
        await enqueueGraphBaselineRemovalCandidates(client, {
          connectionId: input.connectionId,
          accountId: input.accountId,
          sourceFolderPath: input.target.folderPath,
          sourceFolderRemoteId: input.target.remoteId,
          baselineStartedAt,
        });
      }

      // The delta was read to its end, so the run may claim a successful synchronisation (SYNC-02).
      if (!await finishSyncRun(client, { syncStateId, generation: lease.generation, lastErrorCode: null })) return false;
      // The checkpoint is what must not be lost; a lease release that fails here expires on its own.
      try { await releaseSyncLease(client, { syncStateId, generation: lease.generation }); } catch { /* expires on its own */ }
      return true;
    });
    if (!committed) {
      throw new GraphApiError({
        code: 'MUTATION_OUTCOME_UNKNOWN',
        message: 'The sync lease was lost before the delta cursor could be stored',
        status: 409,
      });
    }
    return { ...totals, fullSync, incomplete: false };
  } catch (caught) {
    // `ProviderAuthError` is not a `GraphApiError`, and a token or grant problem is the most common reason a
    // provider sync fails. Classifying it as INTERNAL_ERROR hid the one instruction that helps — reconnect or
    // grant the scope — so the authorization failures are reported by their own code, as the calendar and
    // contacts syncs already did.
    const code = caught instanceof GraphApiError || caught instanceof ProviderAuthError || caught instanceof SyncLeaseLostError ? caught.code : 'INTERNAL_ERROR';
    await withTransaction(client => failSyncRun(client, { syncStateId, generation: lease.generation, errorCode: code })).catch(() => {});
    throw caught;
  }
}

/**
 * The provider folder id a local path projects from.
 *
 * A move addresses the destination by the provider's folder id, and everything
 * above this layer addresses a folder by its local path, so the link the folder
 * slice created (`integration_collections.local_folder_id` ↔ `remote_id`) is read
 * backwards here. `null` means the path is not a folder this connection discovered,
 * which is a refusal rather than an invitation to guess.
 */
export async function graphFolderIdForPath(input: { connectionId: string; accountId: string; path: string }): Promise<string | null> {
  const result = await query<{ remote_id: string }>(
    `SELECT ic.remote_id
       FROM integration_collections ic
       JOIN folders f ON f.id = ic.local_folder_id
      WHERE ic.connection_id = $1
        AND ic.kind = 'mail_folder'
        AND f.path = $3
        AND (ic.account_id = $2 OR (ic.account_id IS NULL AND f.account_id = $2))
      LIMIT 1`,
    [input.connectionId, input.accountId, input.path],
  );
  return result.rows[0]?.remote_id ?? null;
}
