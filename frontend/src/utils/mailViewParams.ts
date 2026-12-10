import type { QueryParams } from './api.ts';

/** Everything that identifies a first-page mail view, as the list queries it. */
export interface MailViewQuery {
  accountId: string | null;
  folder: string;
  pageSize: number;
  offset?: number;
  unreadOnly?: boolean;
  threaded?: boolean;
  /** Only set for the INBOX when categorization is active. */
  category?: string | null;
}

/**
 * One canonical parameter set for the list, the navigation snapshot restore and
 * the hover prefetch. They must agree exactly or the prefetched page is never
 * read back.
 */
export function mailViewQueryParams(view: MailViewQuery): QueryParams {
  const params: QueryParams = { limit: view.pageSize, offset: view.offset ?? 0 };
  if (view.accountId) {
    params.accountId = view.accountId;
    params.folder = view.folder;
  }
  if (view.unreadOnly) params.unreadOnly = 'true';
  if (view.threaded) params.threaded = 'true';
  if (view.category) params.category = view.category;
  return params;
}

// The unread filter lives in MessageList's local state, but a prefetch from the
// sidebar must build the same key the navigation will use. This module-level
// mirror is updated whenever the filter changes; it never holds mail data.
let unreadOnlyIntent = false;

export function noteMailViewUnreadOnly(value: boolean): void {
  unreadOnlyIntent = value;
}

export function mailViewUnreadOnly(): boolean {
  return unreadOnlyIntent;
}
