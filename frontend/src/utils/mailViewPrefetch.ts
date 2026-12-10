import { api, type QueryParams } from './api.ts';
import { getAuthEpoch, onAuthEpochChange } from './authEpoch.ts';
import { mailListCache } from './mailListCache.ts';
import { mailViewQueryParams, mailViewUnreadOnly } from './mailViewParams.ts';
import { useStore } from '../store/index.ts';

/** The slice of the snapshot cache a prefetcher reads; injectable for tests. */
export interface PrefetchCache {
  get(params: QueryParams, authEpoch: number): unknown;
  hasPending(params: QueryParams, authEpoch: number): boolean;
}

export interface MailViewPrefetcherOptions {
  /** Coalesces a mouse moving across the folder tree into one request. */
  delayMs?: number;
  fetchView?: (params: QueryParams, options: { signal: AbortSignal }) => Promise<unknown>;
  cache?: PrefetchCache;
  authEpoch?: () => number;
  /** Re-checked when the debounce fires, not when the intent is recorded. */
  canPrefetch?: () => boolean;
}

export interface MailViewPrefetcher {
  prefetch(params: QueryParams): void;
  cancel(): void;
  dispose(): void;
}

/**
 * Low-priority first-page prefetch. At most one request is in flight, a newer
 * intent aborts it, and a view that is cached or already loading is skipped.
 */
export function createMailViewPrefetcher({
  delayMs = 150,
  fetchView = (params, options) => api.getMessages(params, options),
  cache = mailListCache,
  authEpoch = getAuthEpoch,
  canPrefetch = () => true,
}: MailViewPrefetcherOptions = {}): MailViewPrefetcher {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;
  let queued: QueryParams | undefined;
  let disposed = false;
  const abort = () => {
    controller?.abort();
    controller = undefined;
  };
  const cancel = () => {
    queued = undefined;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    abort();
  };
  const flush = async () => {
    timer = undefined;
    if (disposed || !queued) return;
    const params = queued;
    queued = undefined;
    if (!canPrefetch()) return;
    const epoch = authEpoch();
    if (cache.get(params, epoch) || cache.hasPending(params, epoch)) return;
    abort();
    const active = new AbortController();
    controller = active;
    try {
      await fetchView(params, { signal: active.signal });
    } catch { /* Best effort: if it fails, navigation loads the view itself. */ }
    finally { if (controller === active) controller = undefined; }
  };
  return {
    prefetch(params: QueryParams) {
      if (disposed) return;
      queued = params;
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => { void flush(); }, delayMs);
    },
    cancel,
    dispose() {
      disposed = true;
      cancel();
    },
  };
}

let sharedPrefetcher: MailViewPrefetcher | undefined;

function shared(): MailViewPrefetcher {
  if (!sharedPrefetcher) {
    sharedPrefetcher = createMailViewPrefetcher({
      canPrefetch: () => {
        const state = useStore.getState();
        return !!state.user && !state.isLocked && state.accountsReady;
      },
    });
    // An identity change must never let an old session's request populate the
    // new one's cache; the cache itself is also fenced by auth epoch.
    onAuthEpochChange(() => sharedPrefetcher?.cancel());
  }
  return sharedPrefetcher;
}

/**
 * Prefetch the first page a folder/account row will show, on hover or focus.
 * Repeated intents for the same view coalesce, and a cached view costs nothing.
 */
export function prefetchMailView(accountId: string | null, folder = 'INBOX'): void {
  const state = useStore.getState();
  if (!state.user || state.isLocked || !state.accountsReady) return;
  const account = accountId ? state.accounts.find(item => item.id === accountId) : undefined;
  if (accountId && !account) return;
  shared().prefetch(mailViewQueryParams({
    accountId,
    folder,
    pageSize: state.pageSize,
    unreadOnly: mailViewUnreadOnly(),
    threaded: state.threadedView,
    category: folder === 'INBOX' && (state.categorizationEnabled || account?.categorization_enabled) ? 'primary' : null,
  }));
}
