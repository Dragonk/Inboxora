import { api } from './api.ts';
import { useStore } from '../store/index.ts';
import { getAuthEpoch, isCurrentAuthEpoch, onAuthEpochChange } from './authEpoch.ts';

// One shared folder-list resource per account.
//
// Folder lists used to be fetched independently by every surface that needed
// them (sidebar, pickers, context menus, admin). Expanding an account fired two
// identical requests, a failed fetch was retried by every unrelated store
// update, and responses were applied without an auth-epoch guard.
//
// This helper keeps that in one place: callers read the store first and get a
// background revalidation, concurrent callers share one in-flight request, a
// short TTL bounds staleness, failures back off, and a request from a previous
// session is aborted and never written.

/** A folder row as the resource hands it out (compatible with the store shape). */
export interface FolderResourceEntry {
  path: string;
  name?: string;
  special_use?: string;
  delimiter?: string;
  unread_count?: number;
  [key: string]: unknown;
}

/** How long a successful read is reused before a background revalidation. */
export const FOLDERS_TTL_MS = 15_000;
/** First retry delay after a failure; doubles per failure. */
export const FOLDERS_RETRY_BASE_MS = 5_000;
/** Cap for the failure backoff. */
export const FOLDERS_RETRY_MAX_MS = 60_000;

interface FolderResourceState {
  epoch: number;
  /** When the last successful read landed. */
  at: number;
  promise: Promise<FolderResourceEntry[]> | null;
  controller: AbortController | null;
  failures: number;
  retryAt: number;
}

const entries = new Map<string, FolderResourceState>();
let listeningForSession = false;

function abortEntry(entry: FolderResourceState | undefined): void {
  entry?.controller?.abort();
}

/** Forget every folder list and abort pending reads (lock/logout or tests). */
export function resetFoldersResource(): void {
  for (const entry of entries.values()) abortEntry(entry);
  entries.clear();
}

/** Forget one account's folder list (after a folder mutation or a sync event). */
export function invalidateFoldersResource(accountId?: string): void {
  if (accountId === undefined) { resetFoldersResource(); return; }
  abortEntry(entries.get(accountId));
  entries.delete(accountId);
}

function listenForSessionChange(): void {
  if (listeningForSession) return;
  listeningForSession = true;
  // A new auth generation owns new data: abort the old reads and drop them.
  onAuthEpochChange(() => resetFoldersResource());
}

function normalizeFolders(value: unknown): FolderResourceEntry[] {
  if (!Array.isArray(value)) return [];
  const rows: unknown[] = value;
  const result: FolderResourceEntry[] = [];
  for (const row of rows) {
    if (typeof row !== 'object' || row === null) continue;
    const record = row as Record<string, unknown>;
    if (typeof record.path !== 'string') continue;
    const entry: FolderResourceEntry = { ...record, path: record.path };
    for (const key of ['name', 'special_use', 'delimiter'] as const) {
      if (typeof record[key] === 'string') entry[key] = record[key] as string;
      else delete entry[key];
    }
    if (typeof record.unread_count !== 'number') delete entry.unread_count;
    result.push(entry);
  }
  return result;
}

function aborted(): DOMException {
  return new DOMException('Folders request was superseded', 'AbortError');
}

function read(accountId: string, epoch: number, fresh: boolean): Promise<FolderResourceEntry[]> {
  const existing = entries.get(accountId);
  if (existing && existing.epoch !== epoch) { abortEntry(existing); entries.delete(accountId); }
  const entry: FolderResourceState = entries.get(accountId) ?? {
    epoch, at: 0, promise: null, controller: null, failures: 0, retryAt: 0,
  };
  entries.set(accountId, entry);
  // Concurrent callers share the request already on the wire.
  if (entry.promise) return entry.promise;
  const now = Date.now();
  if (!fresh && now < entry.retryAt) {
    const cached = useStore.getState().folders[accountId] as FolderResourceEntry[] | undefined;
    return cached ? Promise.resolve(cached) : Promise.reject(new Error('Folders request is backing off'));
  }

  const controller = new AbortController();
  entry.epoch = epoch;
  entry.controller = controller;
  const request = api.getFolders(accountId, { signal: controller.signal })
    .then((rows: unknown) => {
      const folders = normalizeFolders(rows);
      const current = useStore.getState();
      // A response from an older session is never applied.
      if (!isCurrentAuthEpoch(epoch) || current.isLocked || !current.user) throw aborted();
      entry.at = Date.now();
      entry.failures = 0;
      entry.retryAt = 0;
      current.setFolders(accountId, folders);
      return folders;
    })
    .catch((error: unknown) => {
      if (!isCurrentAuthEpoch(epoch)) throw aborted();
      entry.failures += 1;
      entry.retryAt = Date.now() + Math.min(FOLDERS_RETRY_MAX_MS, FOLDERS_RETRY_BASE_MS * 2 ** (entry.failures - 1));
      throw error;
    })
    .finally(() => {
      if (entry.promise === request) entry.promise = null;
      if (entry.controller === controller) entry.controller = null;
    });
  entry.promise = request;
  return request;
}

/**
 * The folder list for one account.
 *
 * Reads the store first: a cached list is returned immediately and a stale one
 * is revalidated in the background. Without a cached list the request is
 * awaited. `fresh` skips the cached answer and the failure backoff (use it after
 * an explicit invalidation, e.g. a folder mutation or a `folders_synced` event).
 */
export function foldersResource(accountId: string, { fresh = false }: { fresh?: boolean } = {}): Promise<FolderResourceEntry[]> {
  listenForSessionChange();
  const epoch = getAuthEpoch();
  const cached = useStore.getState().folders[accountId] as FolderResourceEntry[] | undefined;
  if (cached && !fresh) {
    const entry = entries.get(accountId);
    const stale = !entry || entry.epoch !== epoch || entry.at === 0 || Date.now() - entry.at >= FOLDERS_TTL_MS;
    if (stale) void read(accountId, epoch, false).catch(() => { /* keep the snapshot; backoff bounds retries */ });
    return Promise.resolve(cached);
  }
  return read(accountId, epoch, fresh);
}
