/**
 * A least-recently-used cache bounded by an estimated byte budget.
 *
 * The message-body caches used to be capped by entry count only, so fifty
 * short plain-text messages and fifty multi-megabyte newsletters were treated
 * as equal. A `Map` gives insertion order for free: re-inserting a key on read
 * moves it to the end, and eviction removes from the front.
 *
 * Entries larger than the whole budget are never stored: keeping one such
 * entry would evict every useful smaller body and still exceed the budget.
 */
export class ByteLruCache<V> {
  private readonly byKey = new Map<string, { value: V; bytes: number }>();
  private usedBytes = 0;

  constructor(private readonly budgetBytes: number) {}

  get size(): number {
    return this.byKey.size;
  }

  get bytes(): number {
    return this.usedBytes;
  }

  has(key: string): boolean {
    return this.byKey.has(key);
  }

  /** Reads a value without changing its recency (policy scans, lookups). */
  peek(key: string): V | undefined {
    return this.byKey.get(key)?.value;
  }

  /** Reads a value and marks it as the most recently used entry. */
  get(key: string): V | undefined {
    const entry = this.byKey.get(key);
    if (!entry) return undefined;
    this.byKey.delete(key);
    this.byKey.set(key, entry);
    return entry.value;
  }

  /** Stores a value and evicts the least recently used entries over budget. */
  set(key: string, value: V, bytes: number): boolean {
    const size = Number.isFinite(bytes) && bytes > 0 ? Math.ceil(bytes) : 0;
    if (size > this.budgetBytes) {
      this.delete(key);
      return false;
    }
    this.delete(key);
    this.byKey.set(key, { value, bytes: size });
    this.usedBytes += size;
    for (const oldest of this.byKey.keys()) {
      if (this.usedBytes <= this.budgetBytes) break;
      this.delete(oldest);
    }
    return true;
  }

  delete(key: string): boolean {
    const entry = this.byKey.get(key);
    if (!entry) return false;
    this.byKey.delete(key);
    this.usedBytes -= entry.bytes;
    return true;
  }

  clear(): void {
    this.byKey.clear();
    this.usedBytes = 0;
  }

  /** Keys from least to most recently used. */
  keys(): IterableIterator<string> {
    return this.byKey.keys();
  }

  /** Entries from least to most recently used; safe to delete while iterating. */
  *entries(): IterableIterator<[string, V]> {
    for (const [key, entry] of this.byKey) yield [key, entry.value];
  }
}

/** Default budget for one message-body cache: 32 MiB of retained bodies. */
export const MESSAGE_BODY_CACHE_BUDGET_BYTES = 32 * 1024 * 1024;

/** A body's fields that can hold the message content. */
interface BodyContentFields {
  html?: string | null;
  text?: string | null;
  body_html?: string | null;
  body_text?: string | null;
  attachments?: unknown;
}

/**
 * Approximate retained bytes of one fetched body.
 *
 * JavaScript strings are UTF-16, so two bytes per code unit is the honest
 * baseline; attachment sizes are added when the server reported them. It is an
 * estimate for budgeting, not an exact heap measurement.
 */
export function estimateMessageBodyBytes(body: BodyContentFields): number {
  let bytes = 256; // object and field overhead
  for (const value of [body.html, body.text, body.body_html, body.body_text]) {
    if (typeof value === 'string') bytes += value.length * 2;
  }
  if (Array.isArray(body.attachments)) {
    for (const attachment of body.attachments) {
      const size = attachment && typeof attachment === 'object' ? (attachment as { size?: unknown }).size : undefined;
      bytes += typeof size === 'number' && Number.isFinite(size) && size > 0 ? size : 256;
    }
  }
  return bytes;
}
