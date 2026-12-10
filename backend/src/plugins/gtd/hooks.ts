// GTD plugin — sync-engine hook handlers (v3.0 plugin platform).
//
// These are the handlers core's sync engine (imapManager) consults through the generic
// plugin registry, so the sync engine itself holds no GTD imports. Each handler is the GTD-
// specific half of a generic capability; core owns the mechanism (when/where it fires), the
// plugin owns the policy (which folders, which event, what to re-evaluate).
//
// Registered on the GTD manifest's `hooks` map (see ./index.js). Handlers must never throw
// into core — the registry swallows per-plugin errors — but they still guard internally so a
// transient DB blip degrades to "nothing contributed" rather than a noisy rejection.
import { getGtdFolderSet, getGtdConfig, gtdTickFolders, sanitizeGtdFoldersDetailed, findGtdFolderCollisions, DEFAULT_GTD_FOLDERS, invalidateGtdConfigCache } from './gtdConfig.js';
import { runGtdTransitions, threadKeysForMessageIds, threadKeysInFolders, runTransitionsForSentMessage, invalidateOwnerAddressesCache } from './gtdTransitions.js';
import type { TransitionMailEngine } from './gtdTransitions.js';
import { emitGtdIfRelevant } from './gtdSections.js';
import { deleteUserPet } from './gtdPet.js';
import { logger, getThreadKeyForUid, listUserAccounts, getAccountConfig, getAccountConfigs, setAccountConfig, toAppError } from '../api.js';
import type { PluginContext } from '../api.js';

// Pure helper: candidate INBOX ids minus the ones a rule genuinely deleted.
export function selectGtdReevalIds(newInboxIds: string[], deletedIds: Iterable<string> | null | undefined): string[] {
  const removed = deletedIds instanceof Set ? deletedIds : new Set(deletedIds || []);
  return newInboxIds.filter((id: string) => !removed.has(id));
}


/** The mail-account row a GTD hook context carries. */
interface GtdAccount {
  id: string;
  user_id?: string;
  [key: string]: unknown;
}

/** The slice of the mail engine the GTD hooks use. */
interface GtdMailEngine {
  broadcast(payload: unknown, userId?: string): void;
  isConnected?(accountId: string): boolean;
  tryClaimFolderSync?(accountId: string, folder: string): boolean;
  releaseFolderSync?(accountId: string, folder: string): void;
  folderFingerprint?(accountId: string, folder: string): Promise<unknown>;
  syncFolderViaPool?(account: GtdAccount, folder: string): Promise<unknown>;
  syncFolderOnDemand?(account: GtdAccount, folder: string): Promise<unknown>;
  [key: string]: unknown;
}

/** The result a validateAccountSettings hook may return to reject a patch. */
export interface GtdValidationResult {
  error?: { status: number; body: { reserved?: unknown[]; collisions?: unknown[]; rejected?: unknown[]; [key: string]: unknown } };
  rejected?: Record<string, string>;
  requiresReconnect?: boolean;
}

/** The GTD settings patch a plugin hook receives. */
interface GtdSettingsPatch {
  [key: string]: unknown;
}


// collectHook('relocateExemptFolders'): a labeled GTD message intentionally lives as sibling
// rows across its state folders, so those folders must be exempt from the sync move-detector's
// relocate (which would collapse the siblings). Returns this account's designated GTD folder
// paths, or [] when GTD is disabled (getGtdFolderSet already returns an empty set then), so a
// non-GTD account contributes nothing and the relocate SQL stays byte-identical.
export async function relocateExemptFolders({ accountId }: { accountId: string }): Promise<string[]> {
  return Array.from(await getGtdFolderSet(accountId), String);
}

// runHook('sectionsChanged'): an ordinary mail mutation (delete/purge/backfill/flag flip) that
// core detected changed the messages table outside the GTD tick. Broadcast gtd_sections_updated
// so GTD clients refetch, but only when GTD is enabled for the account (getGtdConfig is cached,
// so a disabled account adds no query on the hot path, and — per the cache's TTL — an account
// whose GTD was just toggled converges within a tick). changedCount is already > 0 by the time
// core dispatches this, but we re-check defensively. Never throws into core; a config-fetch blip
// degrades to a skipped emit (the next tick still reconciles).
export async function sectionsChanged({ mgr, account, changedCount }: { mgr: GtdMailEngine; account: GtdAccount; changedCount: number }): Promise<void> {
  if (!(changedCount > 0)) return;
  try {
    const { enabled } = await getGtdConfig(account.id);
    if (enabled) mgr.broadcast({ type: 'gtd_sections_updated', accountId: account.id }, account.user_id);
  } catch (caught) {
    const err = toAppError(caught);
    logger.debug(`GTD sections refresh emit skipped for ${account.id}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// runHook('inboxIngest'): core hands over the ids this sync newly inserted into INBOX plus the
// ids its rules genuinely deleted. Re-evaluate the affected threads so a self-reply strips its
// thread's Watch/Delegated label, an inbound reply re-opens a snoozed thread, etc. Registered
// with a per-hook isActive gate (account.gtd_enabled) so core only collects candidates and
// dispatches this when GTD is on for the account — a non-GTD account issues zero extra queries.
// Never throws into core; a transition failure degrades to a logged skip (the tick reconciles).
export async function inboxIngest({ mgr, account, newInboxIds, deletedIds }: { mgr: GtdMailEngine; account: GtdAccount; newInboxIds: string[]; deletedIds: Iterable<string> | null | undefined }): Promise<void> {
  const ids = selectGtdReevalIds(newInboxIds || [], deletedIds);
  if (!ids.length) return;
  try {
    const threadKeys = await threadKeysForMessageIds(account.id, ids);
    await runGtdTransitions(mgr, account, threadKeys);
  } catch (caught) {
    const err = toAppError(caught);
    logger.debug(`GTD inbox-ingest transitions failed for ${account.id}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// True when GTD's account-scoped participation (the inbox-ingest transition run and the periodic
// tick) should be active: GTD is enabled for this account. Kept as a named predicate so the
// manifest hooks and the sync descriptor share one definition. Async because the per-account
// enabled flag now lives in the plugin config store (getGtdConfig), not on the account row — core
// gates on it via registry.hasActiveAsync / an awaited sync.isActive.
export const gtdEnabledForAccount = async (ctx: PluginContext | undefined): Promise<boolean> => {
  const id = ctx?.account?.id;
  if (!id) return false;
  return (await getGtdConfig(id)).enabled;
};

// sync.tick: one GTD tick's body. Sync each designated label folder for a connected account, then
// broadcast a single gtd_sections_updated if any folder actually changed. Folders are synced one
// at a time (not in parallel) so a multi-folder account doesn't grab a handful of pooled
// connections at once, and core's on-demand sync lock is respected so a user-triggered folder open
// and this tick never double-sync the same folder. `mgr` is core's bounded engine facade (see
// mailEngineFacade): only the reviewed sync-capability primitives (isConnected, tryClaim/
// releaseFolderSync, folderFingerprint, syncFolderViaPool, broadcast) — no raw engine. The body is
// wrapped in one try/catch so a config-fetch DB blip is logged with account context instead of
// escaping as an unhandled rejection.
export async function gtdSyncTick({ mgr, account }: { mgr: GtdMailEngine; account: GtdAccount }): Promise<void> {
  try {
    // Live persistent connection is our signal the account is healthy; syncFolderViaPool runs on
    // a pooled connection, so it never disturbs the IDLE sync client.
    if (!mgr.isConnected?.(account.id)) return;
    const config = await getGtdConfig(account.id);
    const folders = gtdTickFolders(config); // [] when GTD was turned off — inert
    if (folders.length === 0) return;

    const changedFolders: string[] = [];
    for (const folder of folders) {
      if (!mgr.tryClaimFolderSync?.(account.id, folder)) continue; // a user-triggered sync owns this folder
      try {
        const before = await mgr.folderFingerprint?.(account.id, folder);
        await mgr.syncFolderViaPool?.(account, folder);
        const after = await mgr.folderFingerprint?.(account.id, folder);
        if (before !== after) changedFolders.push(folder);
      } catch (caught) {
        const err = toAppError(caught);
        console.warn(`GTD sync error ${account.id}/${folder}:`, err instanceof Error ? err.message : String(err));
      } finally {
        mgr.releaseFolderSync?.(account.id, folder);
      }
    }

    if (changedFolders.length > 0) {
      // A label folder's membership changed (a state added/removed elsewhere — another client or
      // an external automation). Re-run transitions for the threads those folders now touch so a
      // newly-labeled thread whose newest message already satisfies a strip rule converges without
      // waiting for new INBOX mail. Idempotent: re-evaluating a thread the tick just stripped finds
      // nothing left. Runs before the emit so the sections refetch reflects the post-strip state.
      try {
        const threadKeys = await threadKeysInFolders(account.id, changedFolders);
        await runGtdTransitions(mgr, account, threadKeys);
      } catch (caught) {
        const err = toAppError(caught);
        console.warn(`GTD transitions error ${account.id}:`, err instanceof Error ? err.message : String(err));
      }
      mgr.broadcast({ type: 'gtd_sections_updated', accountId: account.id }, account.user_id);
    }
  } catch (caught) {
    const err = toAppError(caught);
    console.warn(`GTD tick error ${account.id}:`, err instanceof Error ? err.message : String(err));
  }
}

// On a non-UIDPLUS COPY the destination sibling row is deferred to syncFolderOnDemand, so the
// early gtd_sections_updated emit (afterLabelCopy below) can leave section data stale until that
// sync lands (up to a GTD tick away). Re-emit once the deferred sync resolves so the data
// converges immediately; on sync failure keep the warn and skip the re-emit (the next tick still
// reconciles). srcUid/fromFolder identify the copied message so the transition engine can be
// re-run over its thread now that the sibling exists: a transition run that raced ahead of the
// deferred insert saw stale thread state, so re-running here applies any needed strip immediately.
// Gated on gtd_enabled; transition failures are debug-level. Uses only generic mgr primitives
// (syncFolderOnDemand, broadcast) plus GTD's own DB read + transition engine.
export function emitAfterDeferredCopySync(mgr: GtdMailEngine, account: GtdAccount, toFolder: string, srcUid: number | string, fromFolder: string): Promise<void> {
  return Promise.resolve(mgr.syncFolderOnDemand?.(account, toFolder))
    .then(async () => {
      mgr.broadcast({ type: 'gtd_sections_updated', accountId: account.id }, account.user_id);
      if (!(await getGtdConfig(account.id)).enabled) return;
      try {
        const threadKey = await getThreadKeyForUid(account.id, Number(srcUid), fromFolder);
        if (threadKey) await runGtdTransitions(mgr, account, [threadKey]);
      } catch (caught) {
        const err = toAppError(caught);
        logger.debug(`post-copy transition re-run failed for ${toFolder}: ${err instanceof Error ? err.message : String(err)}`);
      }
    })
    .catch(err => console.warn(`post-copy destination sync failed for ${toFolder}:`, err.message));
}

// runHook('afterLabelCopy'): core just COPY'd a message into a label folder. Broadcast the GTD
// section refresh (unconditional, mirroring the pre-plugin manager-level emit — it carries no row
// and is safe on both paths), then, on the deferred (non-UIDPLUS) path where the sibling row isn't
// inserted yet, kick off the deferred reconcile. That reconcile is intentionally NOT awaited so
// the label write never blocks on the destination sync. Never throws into core.
export async function afterLabelCopy({ mgr, account, toFolder, fromFolder, srcUid, newUid }: { mgr: GtdMailEngine; account: GtdAccount; toFolder: string; fromFolder: string; srcUid: number | string; newUid?: number | string | null }): Promise<void> {
  mgr.broadcast({ type: 'gtd_sections_updated', accountId: account.id }, account.user_id);
  if (newUid == null) {
    emitAfterDeferredCopySync(mgr, account, toFolder, srcUid, fromFolder);
  }
}

// runHook('afterLabelRemove'): core just deleted one folder's copy of a message. Broadcast the
// GTD section refresh so clients refetch — same manager-level emit the pre-plugin code did.
export async function afterLabelRemove({ mgr, account }: { mgr: GtdMailEngine; account: GtdAccount }): Promise<void> {
  mgr.broadcast({ type: 'gtd_sections_updated', accountId: account.id }, account.user_id);
}

// runHook('onMailMutation'): an ordinary mail mutation (archive/delete/move/read/star/snooze)
// acted on a batch of rows in the mail route. Broadcast the GTD section refresh when the mutation
// touched a labelled thread. Thin adapter over emitGtdIfRelevant, which self-gates on gtd_enabled
// and delegates the relevance check + scoped broadcast to core's notifyOnLabelTouch. The route
// fires this per affected account; the hook swallows per-plugin errors so a completed mutation is
// never turned into a 500.
export async function onMailMutation({ imapManager, accountId, userId, messageIds, actedFolders }: { imapManager: TransitionMailEngine; accountId: string; userId: string; messageIds: Array<string | number>; actedFolders: string[] | null }): Promise<void> {
  await emitGtdIfRelevant(imapManager, accountId, userId, messageIds, actedFolders);
}

// runHook('onSentMessage'): a sent message just synced into the Sent folder. Re-run GTD
// transitions for its thread — a reply to a Todo/Someday thread means the owner acted, so that
// label should drop. Self-gates on gtd_enabled inside runTransitionsForSentMessage; a Sent copy
// that hasn't synced yet resolves to an empty thread set (no-op) and a later attempt retries.
export async function onSentMessage({ imapManager, account, messageId }: { imapManager: TransitionMailEngine; account: GtdAccount; messageId: string }): Promise<void> {
  await runTransitionsForSentMessage(imapManager, account, messageId);
}

// runHook('onUserDelete'): a user was deleted. Remove their imported GTD pet from plugin storage
// (migrated pet rows carry a NULL owner_id, so the plugin_data cascade doesn't reach them).
// Best-effort: the user row is already gone, so a failure here must not surface as an error.
export async function onUserDelete({ userId }: { userId: string }): Promise<void> {
  await deleteUserPet(userId).catch(err => console.warn('pet cleanup on delete:', err.message));
}

// collectHook('enrichAccount'): the accounts list/read endpoints let a plugin attach its own
// account-scoped fields onto the response so the client sees them as if they were columns. GTD's
// per-account config (gtd_enabled / gtd_folders) used to be email_accounts columns; now it lives in
// the plugin config store, so re-attach it here. gtd_enabled is the RAW per-account flag (the
// checkbox state), not the effective gate — activation is folded in only on the backend read path
// (getGtdConfig). Read-only; a failure contributes nothing and the account still returns.
export async function enrichAccount({ account }: { account: GtdAccount }): Promise<Record<string, unknown> | undefined> {
  if (!account?.id) return undefined;
  const cfg = await getAccountConfig('gtd', account.id);
  return {
    gtd_enabled: cfg?.enabled === true,
    gtd_folders: (cfg?.folders && typeof cfg.folders === 'object') ? cfg.folders : {},
  };
}

// collectHook('enrichAccounts'): the batched form of enrichAccount for the accounts
// list endpoint. One plugin-config read covers every account id instead of one
// query per account; the result maps account id -> field patch (same fields as
// enrichAccount, defaults included).
export async function enrichAccounts({ accounts }: { accounts: GtdAccount[] }): Promise<Record<string, Record<string, unknown>>> {
  const ids = [...new Set((accounts ?? [])
    .map(account => account?.id)
    .filter((id): id is string => typeof id === 'string' && Boolean(id)))];
  const patches: Record<string, Record<string, unknown>> = {};
  if (!ids.length) return patches;
  const configs = await getAccountConfigs('gtd', ids);
  for (const id of ids) {
    const cfg = configs[id] ?? {};
    patches[id] = {
      gtd_enabled: cfg?.enabled === true,
      gtd_folders: (cfg?.folders && typeof cfg.folders === 'object') ? cfg.folders : {},
    };
  }
  return patches;
}

// collectHook('validateAccountSettings'): the account-settings PATCH endpoint lets a plugin
// validate the fields it owns before anything is persisted. GTD owns `gtd_folders` (the state→
// folder override map) and `gtd_enabled`. Returns undefined (contributes nothing) unless a GTD
// field is being set. On a hard validation failure returns { error: { status, body } } so the route
// aborts with that response; otherwise returns { rejected } (per-field sub-values reset to defaults,
// surfaced to the client) and { requiresReconnect } (a folder remap / enable toggle needs a
// reconnect so connectAccount arms the tick / backfills the newly designated folder). The actual
// write is done in persistAccountSettings (below); this only validates. Async because the
// reconnect-diff reads the stored config.
export async function validateAccountSettings({ updates, accountId }: { updates: GtdSettingsPatch; accountId: string }): Promise<GtdValidationResult | undefined> {
  const touchesGtd = updates && ('gtd_folders' in updates || 'gtd_enabled' in updates);
  if (!touchesGtd) return undefined;
  // Toggling gtd_enabled always needs a reconnect: the sync tick is only armed/torn down at
  // connectAccount, and the persistent-connection account object the transition hooks close over
  // must pick up the new flag.
  let requiresReconnect = 'gtd_enabled' in updates;
  const out: Record<string, unknown> = {};
  if ('gtd_folders' in updates) {
    const { folders, rejected, reserved } = sanitizeGtdFoldersDetailed(updates.gtd_folders);
    // A state mapped onto a live system folder (INBOX, Sent, …) is a hard error: /done would
    // permanently delete that folder's real mail.
    if (reserved.length) {
      return { error: { status: 400, body: { error: 'A GTD state cannot map to a reserved system folder', reserved } } };
    }
    const collisions = findGtdFolderCollisions({ ...DEFAULT_GTD_FOLDERS, ...folders });
    if (collisions.length) {
      return { error: { status: 400, body: { error: 'Two GTD states cannot map to the same folder', collisions } } };
    }
    // A folder remap needs a reconnect so connectAccount's backfill pulls the newly designated
    // folder's existing mail into the rail. Canonicalize both sides through the same sanitizer.
    const cfg = await getAccountConfig('gtd', accountId);
    const before = sanitizeGtdFoldersDetailed(cfg?.folders).folders;
    requiresReconnect = requiresReconnect || JSON.stringify(before) !== JSON.stringify(folders);
    out.rejected = { gtd_folders: rejected };
  }
  out.requiresReconnect = requiresReconnect;
  return out;
}

// collectHook('persistAccountSettings'): the account-settings PATCH lets a plugin persist the fields
// it owns into its OWN store rather than core writing columns. GTD writes gtd_enabled / gtd_folders
// into the plugin config store (plugin_account_config) and drops its cache. Returns { patch } — the
// saved values echoed back on the response so the client sees them — or undefined when nothing GTD
// owns changed. Runs after validateAccountSettings has already hard-rejected bad input; the folder
// re-sanitize here is defensive (idempotent) so the stored blob is always canonical.
export async function persistAccountSettings({ accountId, updates }: { accountId: string; updates: GtdSettingsPatch }): Promise<{ patch?: Record<string, unknown> } | undefined> {
  const touchesGtd = updates && ('gtd_folders' in updates || 'gtd_enabled' in updates);
  if (!touchesGtd) return undefined;
  const cfg = await getAccountConfig('gtd', accountId);
  const next = {
    enabled: 'gtd_enabled' in updates ? !!updates.gtd_enabled : cfg?.enabled === true,
    folders: (cfg?.folders && typeof cfg.folders === 'object') ? cfg.folders : {},
  };
  if ('gtd_folders' in updates) {
    next.folders = sanitizeGtdFoldersDetailed(updates.gtd_folders).folders;
  }
  await setAccountConfig('gtd', accountId, next);
  invalidateGtdConfigCache(accountId);
  return { patch: { gtd_enabled: next.enabled, gtd_folders: next.folders } };
}

// runHook('onAccountIdentityChanged'): the account's aliases/identity changed — invalidate the
// owner-address cache the GTD delegation detector uses to tell "the owner replied" apart from an
// inbound reply.
export async function onAccountIdentityChanged({ accountId }: { accountId: string }): Promise<void> {
  invalidateOwnerAddressesCache(accountId);
}

// runHook('onPluginActivationChanged'): the user activated/deactivated a plugin. When it's GTD,
// drop the cached { enabled, folders } for ALL this user's accounts — getGtdConfig folds activation
// into its `enabled`, so the live tick, hooks, and classify/done routes must re-read to see the
// flip immediately. The per-account gtd_enabled/folders config in the DB is untouched, so
// reactivating restores everything.
export async function onPluginActivationChanged({ userId, pluginId, activated: _activated = undefined }: { userId?: string; pluginId?: string; activated?: boolean } = {}) {
  if (pluginId !== 'gtd' || !userId) return;
  const accounts = await listUserAccounts(userId);
  for (const a of accounts) invalidateGtdConfigCache(a.id);
}
