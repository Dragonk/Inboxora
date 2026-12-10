/** Account/conversation hints carried by inbox refresh events. */
export interface ReaderRefreshDetail {
  refreshThreads?: boolean;
  conversationId?: string;
  accountId?: string;
  accountIds?: string[];
}

/**
 * Whether an inbox refresh hint can concern an open conversation reader.
 * Unknown scope is conservative: it matches. A hint naming another account is
 * ignored when the reader shows one account; the unified inbox keeps refreshing.
 */
export function conversationRefreshConcerns(
  eventType: string,
  detail: ReaderRefreshDetail | undefined,
  conversationId: string,
  selectedAccountId: string | null,
): boolean {
  const scope = detail || {};
  const concernsReader = eventType === 'inboxora:refresh'
    || Boolean(scope.refreshThreads)
    || scope.conversationId === conversationId;
  if (!concernsReader) return false;
  // A hint that names another conversation is not evidence for this reader.
  if (scope.conversationId && scope.conversationId !== conversationId) return false;
  const accountIds = scope.accountIds ?? (scope.accountId ? [scope.accountId] : null);
  if (accountIds && accountIds.length && selectedAccountId
    && !accountIds.some(id => String(id) === String(selectedAccountId))) return false;
  return true;
}
