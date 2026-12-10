import { query } from './db.js';
import { providerIntegrationsEnabled } from './providerSwitches.js';
import { ingestGraphMailSearch } from './providers/microsoft/graphMailSearch.js';
import { ingestGmailMailSearch } from './providers/google/gmailMailSearch.js';
import { graphSearchQuery } from './mailSearchRemoteQuery.js';
import { digest } from '../mcp/config.js';

export interface RemoteSearchResult { rowIds: string[]; truncated: boolean; coverageIncomplete?: boolean; errors?: string[]; retryable?: boolean;
  /** The shared coordinator is still working; a later request for the same query can pick up its results. */
  pending?: boolean; }
export interface RemoteSearchInput { userId: string; accountId: string; query: string; folders: string[] | null; maxResults: number; }
export interface RemoteSearchAccount { id: string; user_id: string; mail_transport?: string | null; provider_connection_id?: string | null; }
let imapSearch: ((input: RemoteSearchInput) => Promise<RemoteSearchResult>) | undefined;
export function registerImapMailSearch(search: (input: RemoteSearchInput) => Promise<RemoteSearchResult>): void { imapSearch = search; }

// ── Shared remote coordinator ────────────────────────────────────────────────
// A provider search is keyed by (user, account, transport, connection, query,
// folders) and NOT by maxResults: the ordered provider hit list is reused by
// later requests and pagination reads more of it instead of starting another
// provider search. The coordinator keeps working after the HTTP request that
// started it returned, so a short live-search budget never cancels hydration;
// the next request (or the client's retry) reads whatever completed meanwhile.

interface RemoteJob {
  key: string;
  ids: string[];
  truncated: boolean;
  coverageIncomplete: boolean;
  errors: string[];
  retryable: boolean;
  /** Provider result window this run asks for (never part of the cache key). */
  requested: number;
  done: boolean;
  error?: unknown;
  promise: Promise<void>;
}
interface CompletedRemote { until: number; result: RemoteSearchResult; requested: number }

const jobs = new Map<string, RemoteJob>();
const completed = new Map<string, CompletedRemote>();
const MAX_JOBS = 40;
const COMPLETED_TTL_MS = 15000;

function remoteKey(account: RemoteSearchAccount, input: Omit<RemoteSearchInput, 'userId' | 'accountId'>): string {
  return digest(JSON.stringify([account.user_id, account.id, account.mail_transport, account.provider_connection_id, input.query, input.folders]));
}

function snapshot(job: RemoteJob): RemoteSearchResult {
  return {
    rowIds: [...job.ids],
    truncated: job.truncated,
    ...(job.coverageIncomplete ? { coverageIncomplete: true } : {}),
    ...(job.errors.length ? { errors: [...job.errors] } : {}),
    ...(job.retryable ? { retryable: true } : {}),
    ...(!job.done ? { pending: true } : {}),
  };
}

async function executeRemote(account: RemoteSearchAccount, input: Omit<RemoteSearchInput, 'userId' | 'accountId'>): Promise<RemoteSearchResult> {
  if (account.mail_transport === 'microsoft_graph' || account.mail_transport === 'gmail_api') {
    if (!providerIntegrationsEnabled()) return { rowIds: [], truncated: true, errors: ['Provider integrations are disabled; only locally synchronized mail was searched.'] };
    if (!account.provider_connection_id) return { rowIds: [], truncated: true, errors: ['This native account needs to be reconnected.'] };
    const args = { userId: account.user_id, accountId: account.id, connectionId: account.provider_connection_id, maxResults: input.maxResults };
    if (account.mail_transport === 'gmail_api') return ingestGmailMailSearch({ ...args, query: input.query, folders: input.folders });
    const result = await ingestGraphMailSearch({ ...args, query: graphSearchQuery(input.query), folders: input.folders });
    const coverageIncomplete = result.skipped > 0 || result.unresolvedFolders > 0;
    return { rowIds: result.rowIds, truncated: result.truncated, coverageIncomplete,
      ...(coverageIncomplete ? { errors: ['Some Microsoft search hits could not be projected into the local mailbox model.'] } : {}) };
  }
  if (!imapSearch) return { rowIds: [], truncated: true, errors: ['IMAP search is unavailable; only locally synchronized mail was searched.'] };
  return imapSearch({ ...input, userId: account.user_id, accountId: account.id });
}

function launchJob(account: RemoteSearchAccount, input: Omit<RemoteSearchInput, 'userId' | 'accountId'>,
  key: string, requested: number, seed?: RemoteSearchResult): RemoteJob {
  const job: RemoteJob = {
    key, ids: seed ? [...seed.rowIds] : [], truncated: seed?.truncated ?? false,
    coverageIncomplete: seed?.coverageIncomplete === true, errors: seed?.errors ? [...seed.errors] : [],
    retryable: seed?.retryable === true, requested, done: false, promise: Promise.resolve(),
  };
  jobs.set(key, job);
  job.promise = (async () => {
    try {
      const result = await executeRemote(account, { ...input, maxResults: requested });
      // A run for a larger window replaces the seeded list: the provider returns
      // hits in its own order, so the wider answer is the authoritative prefix.
      job.ids = [...new Set(result.rowIds)];
      job.truncated = result.truncated;
      job.coverageIncomplete = result.coverageIncomplete === true;
      job.errors = result.errors ? [...result.errors] : [];
      job.retryable = result.retryable === true;
    } catch (error) {
      job.error = error;
      job.truncated = true;
      job.coverageIncomplete = true;
      job.retryable = true;
      // Seeded ids stay usable; the snapshot must say their window is not the answer.
      if (job.ids.length) job.errors = ['The provider search did not finish; previously known provider matches are shown.'];
    } finally {
      job.done = true;
      jobs.delete(key);
      const now = Date.now();
      for (const [id, entry] of completed) if (entry.until <= now) completed.delete(id);
      if (!job.error) {
        if (completed.size >= 300) completed.delete(completed.keys().next().value!);
        completed.set(key, { until: now + COMPLETED_TTL_MS, result: snapshot(job), requested: job.requested });
      }
    }
  })();
  return job;
}

/**
 * Search one account at its provider through the shared coordinator.
 *
 * Resolves when the requested window has been fetched (or with the current
 * snapshot when a wider job is already running); it never starts a second
 * provider search for the same query just because a page asks for more hits.
 * Callers bound how long they wait with `waitForRemoteSearch`; the coordinator
 * keeps working after that deadline and a later call reuses its result.
 */
export async function searchRemoteAccount(account: RemoteSearchAccount, input: Omit<RemoteSearchInput, 'userId' | 'accountId'>): Promise<RemoteSearchResult> {
  if (input.folders?.length === 0) return { rowIds: [], truncated: false };
  const key = remoteKey(account, input);
  const wanted = Math.min(1000, Math.max(1, input.maxResults));
  const now = Date.now();
  const cached = completed.get(key);
  if (cached && cached.until > now && (cached.requested >= wanted || !cached.result.truncated)) return cached.result;
  const running = jobs.get(key);
  if (running) {
    // A larger request chains onto the running job instead of racing it: the
    // provider search is serialized per query and the wider window starts once
    // the narrower one settles.
    await running.promise;
    if (running.requested >= wanted || !running.truncated) {
      if (running.error && !running.ids.length) throw running.error;
      return snapshot(running);
    }
    return searchRemoteAccount(account, input);
  }
  if (jobs.size >= MAX_JOBS) return { rowIds: [], truncated: true, coverageIncomplete: true, retryable: true, errors: ['Remote search capacity reached. Retry shortly.'] };
  const seed = cached && cached.until > now ? cached.result : undefined;
  const job = launchJob(account, input, key, wanted, seed);
  await job.promise;
  if (job.error && !job.ids.length) throw job.error;
  return snapshot(job);
}

// ── Folder resolution ────────────────────────────────────────────────────────
// The folder list changes rarely and was read once per account per keystroke.
// A short TTL keeps a rename visible quickly while collapsing a search session
// (and its pagination) onto one query per account.
const folderCache = new Map<string, { until: number; paths: string[] }>();
const folderInflight = new Map<string, Promise<string[]>>();
const FOLDER_CACHE_TTL_MS = 30000;

async function accountFolderPaths(accountId: string): Promise<string[]> {
  const now = Date.now();
  const cached = folderCache.get(accountId);
  if (cached && cached.until > now) return cached.paths;
  const pending = folderInflight.get(accountId);
  if (pending) return pending;
  const operation = (async () => {
    const rows = await query<{ path: string }>('SELECT path FROM folders WHERE account_id=$1', [accountId]);
    const paths = rows.rows.map(folder => folder.path);
    folderCache.set(accountId, { until: Date.now() + FOLDER_CACHE_TTL_MS, paths });
    return paths;
  })();
  folderInflight.set(accountId, operation);
  try { return await operation; } finally { folderInflight.delete(accountId); }
}

/** Resolve exact folders before remote calls. In: aliases are evaluated by the
 * same case-insensitive full/leaf matching as the final SQL predicate. */
export async function remoteSearchFolders(accountId: string, scope: string | null, fuzzy: boolean,
  allowed: Array<{ accountId: string; path: string }> | null | undefined): Promise<string[] | null> {
  if (!scope && allowed == null) return null;
  const paths = await accountFolderPaths(accountId);
  return paths.filter(folder => (!scope || (fuzzy ? folder.toLocaleLowerCase() === scope.toLocaleLowerCase()
    || folder.toLocaleLowerCase().endsWith(`/${scope.toLocaleLowerCase()}`) : folder === scope))
    && (allowed == null || allowed.some(item => item.accountId === accountId && item.path === folder)));
}

/** Test seam: drop the in-process coordinator and folder caches. */
export function resetRemoteSearchState(): void {
  jobs.clear(); completed.clear(); folderCache.clear(); folderInflight.clear();
}

/** Bound the whole request, not 35 seconds per account in the worker queue.
 * In-flight, coalesced provider reads retain their own finite transport deadlines.
 * A late result never mutates the already returned partial response: the
 * coordinator keeps it for the next request instead.
 */
export async function waitForRemoteSearch(run: () => Promise<RemoteSearchResult>, deadline: number): Promise<RemoteSearchResult> {
  const partial = (): RemoteSearchResult => ({rowIds:[],truncated:true,coverageIncomplete:true,retryable:true,pending:true,errors:['The remote search deadline was reached. Locally synchronized matches are shown; the server search is still finishing.']});
  const remaining = deadline - Date.now();
  if (remaining <= 0) return partial();
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const operation = run().catch(error => {
    if (expired) console.warn('Late remote mail search failed:', error instanceof Error ? error.name : 'UnknownError');
    throw error;
  });
  try {
    return await Promise.race([operation, new Promise<RemoteSearchResult>(resolve => {
      timer = setTimeout(() => { expired = true; resolve(partial()); }, remaining);
      timer.unref();
    })]);
  } finally { if (timer) clearTimeout(timer); }
}
