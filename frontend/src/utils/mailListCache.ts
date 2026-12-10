import type { StoreMessageRow } from '../store/index.ts';

/**
 * Per-view state kept for warm navigation: the first page of rows plus what the
 * network response cannot know (where the reader was scrolled).
 */
export interface MailListSnapshot {
  messages: StoreMessageRow[];
  total?: number;
  hasMore?: boolean;
  scrollTop?: number;
}

export interface MailListViewState { scrollTop?: number }

export interface MailListCacheStats { entries: number; rows: number; bytes: number }

export interface MailListCacheOptions {
  maxEntries?: number;
  maxRows?: number;
  maxBytes?: number;
  maxAgeMs?: number;
  now?: () => number;
  measureBytes?: (value: MailListSnapshot) => number;
}

type Params = Record<string, string | number | boolean | null | undefined>;
type Ticket = { key: string; epoch: number; revision: number; request: number; accountId: string | null };
type Entry = { value: MailListSnapshot; at: number; accountId: string | null; bytes: number };

// The fixed overhead covers the row objects themselves, their many short
// fields and the Map/array bookkeeping around them. Text fields dominate real
// rows, so they are measured individually as UTF-16 code units (the
// representation JavaScript keeps in memory).
const SNAPSHOT_BYTES_OVERHEAD = 64;
const ROW_BYTES_OVERHEAD = 160;
const ROW_TEXT_FIELDS = [
  'subject', 'snippet', 'from_name', 'from_email', 'to_addresses', 'cc_addresses',
  'message_id', 'thread_id', 'thread_key', 'folder', 'category', 'delivery_addresses',
] as const;

/** Conservative estimate of the heap a snapshot retains; feeds the byte budget. */
export function estimateMailListSnapshotBytes(value: MailListSnapshot): number {
  let bytes = SNAPSHOT_BYTES_OVERHEAD;
  for (const row of value.messages) {
    bytes += ROW_BYTES_OVERHEAD;
    for (const field of ROW_TEXT_FIELDS) {
      const text = row[field];
      if (typeof text === 'string') bytes += text.length * 2;
    }
  }
  return bytes;
}

/** Bounded, memory-only view snapshots. They are never a substitute for revalidation. */
export function createMailListCache({
  maxEntries = 24,
  maxRows = 2000,
  maxBytes = 2_000_000,
  maxAgeMs = 300_000,
  now = Date.now,
  measureBytes = estimateMailListSnapshotBytes,
}: MailListCacheOptions = {}) {
  const entries = new Map<string, Entry>();
  const latest = new Map<string, { request: number; accountId: string | null }>();
  let epoch = -1;
  let revision = 0;
  let sequence = 0;
  let rowCount = 0;
  let byteCount = 0;
  const remove = (key: string) => {
    const entry = entries.get(key);
    if (entry) { rowCount -= entry.value.messages.length; byteCount -= entry.bytes; }
    entries.delete(key);
  };
  const clear = () => {
    revision += 1;
    entries.clear(); latest.clear(); rowCount = 0; byteCount = 0;
  };
  const enter = (nextEpoch: number) => {
    if (epoch !== nextEpoch) { clear(); epoch = nextEpoch; }
  };
  const evict = () => {
    while (entries.size > maxEntries || rowCount > maxRows || byteCount > maxBytes) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      remove(oldest);
    }
  };
  const keyFor = (params: Params) => JSON.stringify(Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== null).sort(([a], [b]) => a.localeCompare(b)));
  return {
    clear,
    invalidate(scope?: string | readonly string[]) {
      if (scope === undefined) { clear(); return; }
      const affected = new Set(typeof scope === 'string' ? [scope] : scope);
      const matches = (accountId: string | null) => !accountId || affected.has(accountId);
      for (const [key, entry] of entries) if (matches(entry.accountId)) remove(key);
      // Evict matching in-flight tickets too. Unrelated revalidations can still
      // populate their own snapshots; unified requests always intersect a change.
      for (const [key, entry] of latest) if (matches(entry.accountId)) latest.delete(key);
    },
    get(params: Params, authEpoch: number): MailListSnapshot | undefined {
      enter(authEpoch);
      const key = keyFor(params);
      const entry = entries.get(key);
      if (!entry) return undefined;
      const age = now() - entry.at;
      if (age < 0 || age >= maxAgeMs) { remove(key); return undefined; }
      entries.delete(key); entries.set(key, entry);
      return entry.value;
    },
    /**
     * Records where the reader was in an already cached view. It never creates
     * an entry (there are no rows to paint) and never extends the snapshot's age.
     */
    rememberViewState(params: Params, authEpoch: number, view: MailListViewState): boolean {
      enter(authEpoch);
      if (typeof view.scrollTop !== 'number' || !Number.isFinite(view.scrollTop)) return false;
      const entry = entries.get(keyFor(params));
      if (!entry) return false;
      const value: MailListSnapshot = { ...entry.value, scrollTop: Math.max(0, Math.round(view.scrollTop)) };
      const bytes = measureBytes(value);
      byteCount += bytes - entry.bytes;
      entry.value = value;
      entry.bytes = bytes;
      evict();
      return true;
    },
    /** True while a request for this view is in flight (a prefetch must not duplicate it). */
    hasPending(params: Params, authEpoch: number): boolean {
      enter(authEpoch);
      return latest.has(keyFor(params));
    },
    stats(): MailListCacheStats {
      return { entries: entries.size, rows: rowCount, bytes: byteCount };
    },
    begin(params: Params, authEpoch: number): Ticket | undefined {
      enter(authEpoch);
      // Long infinite-scroll windows and offset pages should not evict all of
      // the useful navigation snapshots or retain an unbounded mailbox history.
      if (Number(params.offset || 0) !== 0 || Number(params.limit || 50) > 500) return undefined;
      const key = keyFor(params);
      const request = ++sequence;
      const accountId = typeof params.accountId === 'string' ? params.accountId : null;
      latest.set(key, { request, accountId });
      return { key, epoch, revision, request, accountId };
    },
    finish(ticket: Ticket | undefined, value?: MailListSnapshot): void {
      if (!ticket || ticket.epoch !== epoch || ticket.revision !== revision || latest.get(ticket.key)?.request !== ticket.request) return;
      latest.delete(ticket.key);
      if (!value || value.messages.length > maxRows) return;
      // A later page (or a partial response) has no exact total; keep the last
      // known one for this scope instead of erasing it from the cached snapshot.
      // View state is preserved the same way: a revalidation response does not
      // know where the reader was scrolled.
      const previous = entries.get(ticket.key)?.value;
      const merged = previous === undefined ? value : {
        ...value,
        total: value.total ?? previous.total,
        hasMore: value.hasMore ?? previous.hasMore,
        scrollTop: value.scrollTop ?? previous.scrollTop,
      };
      remove(ticket.key);
      const bytes = measureBytes(merged);
      entries.set(ticket.key, { value: merged, at: now(), accountId: ticket.accountId, bytes });
      rowCount += merged.messages.length;
      byteCount += bytes;
      evict();
    },
  };
}

export const mailListCache = createMailListCache();
export const invalidateMailListCache = (accountId?: string): void => invalidateMailListCacheForAccounts(accountId === undefined ? undefined : [accountId]);


/** Scope must cover every target. Missing/invalid hints retain the safe global fallback. */
export function invalidateMailListCacheForAccounts(accountIds?: readonly unknown[]): void {
  if (!accountIds?.length || !accountIds.every((id): id is string => typeof id === 'string' && id.length > 0 && id === id.trim())) {
    mailListCache.invalidate();
    return;
  }
  mailListCache.invalidate(accountIds);
}
