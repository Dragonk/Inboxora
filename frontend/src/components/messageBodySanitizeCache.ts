import { ByteLruCache } from '../utils/byteLruCache.ts';
import { sanitizeMessageHtml } from './messageBodySecurity.ts';

/**
 * Bounded memo for sanitized message HTML.
 *
 * The div renderer asks for the same body repeatedly: collapsing and
 * re-expanding a conversation card, re-selecting a message still in the body
 * cache, or a theme/remote-image toggle that changes only the key. DOMPurify
 * plus the PostCSS pass is the most expensive step of that path, so the result
 * is kept per (message, policy) with the exact source HTML checked on read.
 * The cache is byte-bounded, not count-bounded, because sanitized newsletters
 * are large.
 */

interface SanitizeOptions {
  remoteImages?: boolean;
  tone?: string | null;
  blockAllNetwork?: boolean;
  documentLayout?: boolean;
}

interface SanitizedEntry {
  source: string;
  sanitized: string;
}

/** Sanitized output is an intermediate copy; half the body budget is enough. */
const SANITIZED_HTML_CACHE_BUDGET_BYTES = 16 * 1024 * 1024;
const cache = new ByteLruCache<SanitizedEntry>(SANITIZED_HTML_CACHE_BUDGET_BYTES);

function cacheKey(messageId: string, options: SanitizeOptions): string {
  return JSON.stringify([
    messageId,
    options.remoteImages === true,
    options.tone ?? null,
    options.blockAllNetwork === true,
    options.documentLayout === true,
  ]);
}

/**
 * Sanitizes one message body, reusing the previous result when the message id,
 * policy and source HTML are unchanged. `source` is compared by value so a
 * re-fetched body with different HTML can never be served stale output.
 */
export function sanitizeMessageHtmlCached(messageId: string, html: string, options: SanitizeOptions = {}): string {
  const key = cacheKey(messageId, options);
  const cached = cache.get(key);
  if (cached && cached.source === html) return cached.sanitized;
  const sanitized = sanitizeMessageHtml(html, options);
  cache.set(key, { source: html, sanitized }, (html.length + sanitized.length) * 2);
  return sanitized;
}

/** Test hook: drops every memoized body. */
export function clearSanitizedMessageHtmlCache(): void {
  cache.clear();
}

/** Test hook: current bounded-cache occupancy. */
export function sanitizedMessageHtmlCacheStats(): { entries: number; bytes: number } {
  return { entries: cache.size, bytes: cache.bytes };
}
