import { mailViewScopeMatches } from '../utils/mailViewScope.ts';
import { sendMailRead } from '../utils/mailReadBatch.ts';
import { MailListHeader, MailListTitle, MailRowHeading, MailRowSubject, MailRowSender, MailRowDate, MailRowAvatar, MailRowSelection, mailRowStyle, mailListSurfaceStyle } from './MailListPresentation.tsx';
import { noteMailListLoaded, requestMailRefresh } from '../utils/mailRefresh.ts';
import { createCoalescedTask } from '../utils/coalescedTask.ts';
import { readMailWindow } from '../utils/mailWindow.ts';
import { mailListCache, type MailListSnapshot } from '../utils/mailListCache.ts';
import { getAuthEpoch } from '../utils/authEpoch.ts';
import { mailViewQueryParams, noteMailViewUnreadOnly } from '../utils/mailViewParams.ts';
import { prefetchMailView } from '../utils/mailViewPrefetch.ts';
import { refreshUnreadCounts } from '../utils/unreadRefresh.ts';
import { MobileModuleHeader, HeaderAction } from './MobileModuleHeader.tsx';
import MobileFloatingAction from './MobileFloatingAction.tsx';
import { useBackLayer } from '../hooks/useBackNavigation.ts';
import i18n from '../i18n.ts';
import { folderLabel } from '../utils/folderLabels.ts';
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useCallback, useState } from 'react';
import { useVirtualizer, observeElementRect, type Rect, type Virtualizer } from '@tanstack/react-virtual';
import { useTranslation } from 'react-i18next';
import { useStore } from '../store/index.ts';
import { api, isAbortError } from '../utils/api.ts';
import { LAYOUTS, localizedLayout, normalizeLayout } from '../layouts.ts';
import { useMobile } from '../hooks/useMobile.ts';
import { isAccountInUnifiedInbox } from '../utils/unifiedInbox.ts';
import { useSwipeRow } from '../hooks/useSwipeRow.ts';
import { isExpandableNativeThread, nativeThreadCacheMatchesRow, normalizedNativeThreadDisplayMembers, normalizedNativeThreadMembers, singletonNativeThreadTarget } from '../utils/nativeThreadMembership.ts';
import ContextMenu from './ContextMenu.tsx';
import RowHoverActions from './RowHoverActions.tsx';
import GtdTabList from './GtdTabList.tsx';
import { useUiScale, descale } from '../hooks/useUiScale.ts';
import {
  gtdActiveForContext, buildGtdDisplaySections, GTD_COLORS, GTD_CHIP_BG, sectionBadge,
} from '../utils/gtd.ts';
import { formatDate } from '../utils/formatDate.ts';
import { advanceSelectionAfterRemoval } from '../utils/listSelection.ts';
import { openReplyFromMessage, openForwardFromMessage } from '../utils/composeFromMessage.ts';
import SenderAvatarImage from './SenderAvatarImage.tsx';
import { accountOwnAddresses, directionFromAddress, MessageDirection } from './MessagePresentation.tsx';
import { shortcutBus } from '../utils/shortcutBus.ts';
import { createLatestRequest } from '../utils/latestRequest.ts';
import { pendingMarkReadMap, completedMarkReadMap, setPending } from '../utils/pendingReads.ts';
import { queueReadStateMutation, isLatestReadStateMutation, pendingReadState, currentReadStateMutationVersion, readStateMutationRevision } from '../utils/readStateMutation.ts';
import { beginMutation, invalidateMutation, isLatestMutation } from '../utils/mutationIntent.ts';
import { queuePerCopyMutation, isLatestPerCopyMutation, invalidatePerCopyMutation } from '../utils/perCopyMutation.ts';
import { mergeThreadReadSnapshot } from '../utils/threadCacheState.ts';
import { queueStarStateMutation, isLatestStarStateMutation, pendingStarState, currentStarStateMutationVersion, starStateMutationRevision } from '../utils/starStateMutation.ts';
import { applyDeleteGuard, clearDeleteGuard, clearPendingDelete, setCompletedDelete, setPendingDelete, threadDeleteGuardKey } from '../utils/pendingDeletes.ts';
import { isInboxPhysicalMessage, scopedThreadUnreadCount } from '../utils/mailFlagIntents.ts';
import { mailMutationStatus, mailMutationFailure, mutationNotice } from '../utils/mailMutationOutcome.ts';
import { dismissMessageNotifications } from '../utils/nativeNotificationDismiss.ts';
import { toAppError } from '../utils/errors.ts';
import { createSessionOperationGuard } from '../utils/sessionOperationGuard.ts';
import { legacySignatureHtmlToText } from '../utils/legacySignatureText.ts';
import type { ArchiveMessage } from '../utils/threadedArchive.ts';
import {
  archiveInChunks,
  archiveTargetGroupsForRows,
  archiveTargetsForFolder,
  archiveViewKey,
  findVisibleArchiveMessage,
  invalidateThreadLoad,
  isCurrentThreadLoad,
  threadRowsTouchAccounts,
  unreadCountsByAccount,
} from '../utils/threadedArchive.ts';
import { createUndoableCommit, UNDO_COMMIT_DELAY_MS, UNDO_WINDOW_MS } from '../utils/undoableAction.ts';
import { bulkUnreadDelta, failedBulkRow, failedBulkTargets } from '../utils/threadedBulkRollback.ts';
import type { StoreState } from '../store/index.ts';
import type { StoreMessageRow } from '../store/index.ts';
import type { QueryParams } from '../utils/api.ts';
import { isElectronShell } from '../utils/desktopShell.ts';
import { foldersResource, invalidateFoldersResource } from '../utils/foldersResource.ts';

// The Electron shell renders the search field in DesktopTitleBar instead, so the
// in-list field would be a duplicate. Fixed for the page load (the preload runs
// before the bundle), which keeps the render condition stable.
const DESKTOP_TITLEBAR_SEARCH = isElectronShell();
const SEARCH_MAX_ATTEMPTS = 4;
const SEARCH_RETRY_DELAY_MS = 750;

// Opening an empty folder asks the server for an on-demand sync. The server sweep
// is account-wide, so re-opening the same still-empty folder must not repeat it:
// remember the attempt per account+folder for a minute. The list effect re-runs on
// every refresh, which used to turn each one into another full sweep.
const FOLDER_SYNC_NEGATIVE_MS = 60_000;
const folderSyncAttempts = new Map<string, number>();
function shouldRequestFolderSync(accountId: string, folder: string): boolean {
  const key = `${accountId}\u0000${folder}`;
  const now = Date.now();
  const at = folderSyncAttempts.get(key);
  if (at !== undefined && now - at < FOLDER_SYNC_NEGATIVE_MS) return false;
  folderSyncAttempts.set(key, now);
  if (folderSyncAttempts.size > 100) {
    for (const [entry, timestamp] of folderSyncAttempts) {
      if (now - timestamp >= FOLDER_SYNC_NEGATIVE_MS) folderSyncAttempts.delete(entry);
    }
  }
  return true;
}

// Mail rows are virtualized: only the rows around the viewport stay mounted.
// Rows have dynamic heights (snippets, expanded thread children, mobile
// layout), so this is only the size used until a row reports its real height.
const MESSAGE_ROW_ESTIMATE_PX = 72;
const MESSAGE_ROW_OVERSCAN = 6;
// Assumed viewport until the scroll container reports a height: jsdom has no
// layout, and a hidden mail panel measures 0. Keeping a plausible height
// renders a bounded window instead of mounting every row (or none).
const FALLBACK_LIST_VIEWPORT_PX = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 800;

// The default rect observer reports a 0-height viewport for an unmeasurable
// container. Keep the last known (or fallback) height instead: a hidden list
// must stay windowed, not collapse to zero rows and not mount all of them.
function observeListRect(instance: Virtualizer<HTMLDivElement, Element>, callback: (rect: Rect) => void) {
  let lastHeight = FALLBACK_LIST_VIEWPORT_PX;
  return observeElementRect(instance, rect => {
    if (rect.height > 0) lastHeight = rect.height;
    callback({ width: rect.width, height: rect.height > 0 ? rect.height : lastHeight });
  });
}

// Folder icon for move picker
interface FolderIconProps { specialUse?: string | null; size?: number }
interface SwipeActionSvgProps { icon?: string; fill?: string }
interface SwipeBackgroundProps { side: string; actionView?: { icon?: string; fill?: string; label?: string; color?: string; [key: string]: unknown } | null; innerRef?: { current: HTMLDivElement | null } }
interface UndoBarProps { notification: { id?: string; title?: React.ReactNode; message?: React.ReactNode; onUndo?: () => void; undoDurationMs?: number; [key: string]: unknown }; onDismiss: () => void; showTopBorder?: boolean }
interface BulkBtnProps { children?: React.ReactNode; onClick?: (event: React.MouseEvent<HTMLButtonElement>) => void; title?: string; disabled?: boolean; danger?: boolean }
interface RowMenuButtonProps { onOpen: (event: React.MouseEvent<HTMLButtonElement>) => void; label: string }


function FolderIcon({ specialUse, size = 13 }: FolderIconProps) {
  const s = (specialUse || '').toLowerCase();
  if (s.includes('sent'))   return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>;
  if (s.includes('trash'))  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a1 1 0 011-1h4a1 1 0 011 1v2"/></svg>;
  if (s.includes('draft'))  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 013 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>;
  if (s.includes('spam') || s.includes('junk')) return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M12 3L4 7v5c0 5 3.5 9.3 8 10.3C16.5 21.3 20 17 20 12V7L12 3z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>;
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/></svg>;
}


function restoreMessagesIfViewCurrent(viewKey: string | null, currentViewKeyRef: { current: string | null }, messages: StoreMessageRow[]) {
  if (currentViewKeyRef.current === viewKey) useStore.getState().restoreMessages(messages);
}

function destructiveMutationKey(message: StoreMessageRow) {
  return `${message.account_id || ''}:${message.thread_id || message.id}`;
}

/** Narrow the archive util's loosely-typed row back to the store row it came from. */
function isStoreMessageRow(message: ArchiveMessage | null): message is StoreMessageRow {
  return !!message && typeof message.id === 'string';
}

/** One visible row plus the physical copies a bulk archive will act on. */
type ArchiveRowGroup = { row: StoreMessageRow; targets: StoreMessageRow[] };

function isArchiveRowGroup(value: unknown): value is ArchiveRowGroup {
  if (typeof value !== 'object' || value === null) return false;
  if (!('row' in value) || !('targets' in value)) return false;
  return Array.isArray(value.targets);
}

const SWIPE_ACTIONS = {
  archive: { color: 'var(--amber, #d97706)' },
  delete: { color: 'var(--red, #ef4444)' },
  star: { color: 'var(--amber, #d97706)' },
  markRead: { color: 'var(--accent)' },
  reply: { color: 'var(--green, #22c55e)' },
  replyAll: { color: '#3b82f6' },
  disabled: { color: 'transparent' },
};

function getSwipeActionView(action: string | null | undefined, message: StoreMessageRow, t: (key: string, options?: Record<string, unknown>) => string, unreadCount: number | null = null) {
  const unread = unreadCount != null ? unreadCount > 0 : !message.is_read;
  if (action === 'archive') return { label: t('message.archive'), color: SWIPE_ACTIONS.archive.color, icon: 'archive' };
  if (action === 'delete') return { label: t('contextMenu.delete'), color: SWIPE_ACTIONS.delete.color, icon: 'delete' };
  if (action === 'star') return { label: message.is_starred ? t('messageList.swipeUnstar') : t('messageList.swipeStar'), color: SWIPE_ACTIONS.star.color, icon: 'star' };
  if (action === 'markRead') return { label: unread ? t('contextMenu.markRead') : t('contextMenu.markUnread'), color: SWIPE_ACTIONS.markRead.color, icon: unread ? 'unread' : 'read' };
  if (action === 'reply') return { label: t('message.reply'), color: SWIPE_ACTIONS.reply.color, icon: 'reply' };
  if (action === 'replyAll') return { label: t('message.replyAll'), color: SWIPE_ACTIONS.replyAll.color, icon: 'replyAll' };
  return null;
}

function SwipeActionSvg({ icon, fill = 'none' }: SwipeActionSvgProps) {
  if (icon === 'delete') return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a1 1 0 011-1h4a1 1 0 011 1v2"/></svg>;
  if (icon === 'star') return <svg width="18" height="18" viewBox="0 0 24 24" fill={fill} stroke="white" strokeWidth="2"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>;
  if (icon === 'markRead') return <svg width="18" height="18" viewBox="0 0 24 24" fill={fill} stroke="white" strokeWidth="2"><path style={{strokeLinecap: 'round'}} d="M22,9v9c0,1.1-.9,2-2,2H4c-1.1,0-2-.9-2-2v-9"/><polyline points="22 9 12 16 2 9"/><polyline points="2 9 12 2 22 9"/></svg>;
  if (icon === 'unread') return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2"><path style={{ strokeLinecap: 'round' }} d="M22,9v9c0,1.1-.9,2-2,2H4c-1.1,0-2-.9-2-2v-9"/><polyline points="22 9 12 16 2 9" /><polyline points="2 9 12 2 22 9" /></svg>;
  if (icon === 'read') return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2"><path style={{ strokeLinecap: 'round' }} d="M22,10.91v7.09c0,1.1-.9,2-2,2H4c-1.1,0-2-.9-2-2V6c0-1.1.9-2,2-2h11"/><polyline style={{ strokeLinecap: 'round' }} points="16.36 9.95 12 13 2 6"/><circle style={{ strokeMiterlimit: 10, fill: 'white' }} cx="19.96" cy="6" r="3"/></svg>;
  if (icon === 'reply') return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2"><polyline points="9 17 4 12 9 7"/><path d="M20 18v-2a4 4 0 00-4-4H4"/></svg>;
  if (icon === 'replyAll') return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2"><polyline points="7 17 2 12 7 7"/><polyline points="12 17 7 12 12 7"/><path d="M22 18v-2a4 4 0 00-4-4H7"/></svg>;
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2"><rect x="2" y="3" width="20" height="5" rx="1"/><path d="M4 8v11a1 1 0 001 1h14a1 1 0 001-1V8"/><polyline points="9 13 12 16 15 13"/><line x1="12" y1="11" x2="12" y2="16"/></svg>;
}

function SwipeBackground({ side, actionView, innerRef }: SwipeBackgroundProps) {
  if (!actionView) return null;
  const isLeft = side === 'left';
  return (
    <div ref={innerRef} style={{
      position: 'absolute', [isLeft ? 'left' : 'right']: 0, top: 0, bottom: 0, width: '50%',
      background: actionView.color,
      display: 'none', alignItems: 'center', justifyContent: isLeft ? 'flex-start' : 'flex-end',
      paddingLeft: isLeft ? 20 : undefined, paddingRight: isLeft ? undefined : 20, gap: 6,
    }}>
      {isLeft && <SwipeActionSvg icon={actionView.icon} fill={actionView.fill} />}
      <span style={{ color: 'white', fontSize: 12, fontWeight: 600 }}>{actionView.label}</span>
      {!isLeft && <SwipeActionSvg icon={actionView.icon} fill={actionView.fill} />}
    </div>
  );
}

/** Server `hasMore` wins over `total`; `total` is only a fallback for older responses. */
function pageHasMore(data: { messages: unknown[]; total?: number; hasMore?: boolean }, offset: number, limit: number): boolean {
  if (data.hasMore !== undefined) return data.hasMore;
  if (data.total !== undefined) return offset + data.messages.length < data.total;
  return data.messages.length >= limit;
}

function MessageList() {
  const { t } = useTranslation();
  const uiScale = useUiScale();
  const authEpoch = useStore((s: StoreState) => s.authEpoch);
  const selectedAccountId = useStore((s: StoreState) => s.selectedAccountId);
  const selectedFolder = useStore((s: StoreState) => s.selectedFolder);
  const messages = useStore((s: StoreState) => s.messages);
  const setMessages = useStore((s: StoreState) => s.setMessages);
  const appendMessages = useStore((s: StoreState) => s.appendMessages);
  const messagesTotal = useStore((s: StoreState) => s.messagesTotal);
  const setMessagesTotal = useStore((s: StoreState) => s.setMessagesTotal);
  const setMessagesOffset = useStore((s: StoreState) => s.setMessagesOffset);
  const hasMoreMessages = useStore((s: StoreState) => s.hasMoreMessages);
  const setHasMoreMessages = useStore((s: StoreState) => s.setHasMoreMessages);
  const loadingMessages = useStore((s: StoreState) => s.loadingMessages);
  const setLoadingMessages = useStore((s: StoreState) => s.setLoadingMessages);
  const selectedMessageId = useStore((s: StoreState) => s.selectedMessageId);
  const lastViewedMessageId = useStore((s: StoreState) => s.lastViewedMessageId);
  const setSelectedMessage = useStore((s: StoreState) => s.setSelectedMessage);
  const updateMessage = useStore((s: StoreState) => s.updateMessage);
  const removeMessage = useStore((s: StoreState) => s.removeMessage);
  const removeMessages = useStore((s: StoreState) => s.removeMessages);
  const decrementUnread = useStore((s: StoreState) => s.decrementUnread);
  const incrementUnread = useStore((s: StoreState) => s.incrementUnread);
  const addNotification = useStore((s: StoreState) => s.addNotification);
  const notifications = useStore((s: StoreState) => s.notifications);
  const removeNotification = useStore((s: StoreState) => s.removeNotification);
  const searchQuery = useStore((s: StoreState) => s.searchQuery);
  const setSearchQuery = useStore((s: StoreState) => s.setSearchQuery);
  const setIsSearching = useStore((s: StoreState) => s.setIsSearching);
  const searchResults = useStore((s: StoreState) => s.searchResults);
  const setSearchResults = useStore((s: StoreState) => s.setSearchResults);
  const openCompose = useStore((s: StoreState) => s.openCompose);
  const accountsReady = useStore((s: StoreState) => s.accountsReady);
  const accounts = useStore((s: StoreState) => s.accounts);
  const messagesRefreshToken = useStore((s: StoreState) => s.messagesRefreshToken);
  const layout = useStore((s: StoreState) => s.layout);
  const setLayout = useStore((s: StoreState) => s.setLayout);
  const pageSize = useStore((s: StoreState) => s.pageSize);
  const setPageSize = useStore((s: StoreState) => s.setPageSize);
  const scrollMode = useStore((s: StoreState) => s.scrollMode);
  const setMobileSidebarOpen = useStore((s: StoreState) => s.setMobileSidebarOpen);
  const unreadCounts = useStore((s: StoreState) => s.unreadCounts);
  const threadedView = useStore((s: StoreState) => s.threadedView);
  const expandedThreadId = useStore((s: StoreState) => s.expandedThreadId);
  const setExpandedThreadId = useStore((s: StoreState) => s.setExpandedThreadId);
  const threadMessages = useStore((s: StoreState) => s.threadMessages);
  const setThreadMessages = useStore((s: StoreState) => s.setThreadMessages);
  const clearThreadMessages = useStore((s: StoreState) => s.clearThreadMessages);
  const loadingThread = useStore((s: StoreState) => s.loadingThread);
  const setLoadingThread = useStore((s: StoreState) => s.setLoadingThread);
  const hoverQuickActions = useStore((s: StoreState) => s.hoverQuickActions);
  const showMobileAvatars = useStore((s: StoreState) => s.showMobileAvatars);
  const showMessagePreviews = useStore((s: StoreState) => s.showMessagePreviews);
  const swipeActions = useStore((s: StoreState) => s.swipeActions);
  const folders = useStore((s: StoreState) => s.folders);
  const favoriteFolders = useStore((s: StoreState) => s.favoriteFolders);
  const addFavoriteFolder = useStore((s: StoreState) => s.addFavoriteFolder);
  const removeFavoriteFolder = useStore((s: StoreState) => s.removeFavoriteFolder);
  const setSelectedAccount = useStore((s: StoreState) => s.setSelectedAccount);
  const categorizationEnabled = useStore((s: StoreState) => s.categorizationEnabled);
  const categoryCounts = useStore((s: StoreState) => s.categoryCounts);
  const setCategoryCounts = useStore((s: StoreState) => s.setCategoryCounts);
  const adjustCategoryCount = useStore((s: StoreState) => s.adjustCategoryCount);
  const markReadBehavior = useStore((s: StoreState) => s.markReadBehavior);
  const markReadDelay = useStore((s: StoreState) => s.markReadDelay);
  const conversationReaderViewEnabled = useStore((s: StoreState) => s.conversationReaderViewEnabled);
  const searchAllFolders = useStore((s: StoreState) => s.searchAllFolders);
  const activeGtdTab = useStore((s: StoreState) => s.activeGtdTab);
  const setActiveGtdTab = useStore((s: StoreState) => s.setActiveGtdTab);
  const gtdSections = useStore((s: StoreState) => s.gtdSections);
  const enabledPlugins = useStore((s: StoreState) => s.enabledPlugins);
  const openMessageWindow = useStore((s: StoreState) => s.openMessageWindow);
  const mobileNavigationPosition = useStore((s: StoreState) => s.mobileNavigationPosition);
  // GTD's UI surfaces (pills, rail, per-row "done") gate on the GTD plugin being activated for the
  // user, on top of each account's gtd_enabled — deactivating hides them entirely.
  const gtdPluginActive = enabledPlugins.includes('gtd');
  const draftOpenGuardRef = useRef<ReturnType<typeof createSessionOperationGuard> | null>(null);
  useEffect(() => {
    const guard = createSessionOperationGuard(() => useStore.getState().authEpoch);
    draftOpenGuardRef.current = guard;
    return () => { guard.invalidate(); };
  }, []);

  // Navigation updates the store synchronously, before passive-effect cleanup.
  // An old response in that interval must not write into the newly selected tab.
  const isCurrentListScope = useCallback(() => mailViewScopeMatches(useStore.getState(), {
    authEpoch, selectedAccountId, selectedFolder, messagesRefreshToken,
  }), [authEpoch, selectedAccountId, selectedFolder, messagesRefreshToken]);

  const isMobile = useMobile();
  const isUnified = selectedAccountId === null;
  const selectedAccount = accounts.find(a => a.id === selectedAccountId);
  const unifiedInboxAccountKey = accounts
    .filter(isAccountInUnifiedInbox)
    .map(account => account.id)
    .join(',');
  // Search is scoped to the current folder unless we're in the unified view or the
  // user toggled "search all folders". An in: operator in the query overrides this
  // server-side. undefined = search all folders.
  const searchFolder = (!isUnified && !searchAllFolders) ? selectedFolder : undefined;
  const searchPageSize = Math.max(1, Math.min(Number(pageSize) || 50, 200));
  const undoableNotifications = notifications.filter(n => n.onUndo);

  const currentLayout = LAYOUTS[normalizeLayout(layout)];
  const isColumn = currentLayout.direction === 'column';
  const isNarrow = !isColumn && (currentLayout.listWidth === null || currentLayout.listWidth <= 260);

  // Apply optimistic read guard to a batch of messages from the server.
  // Prevents a concurrent sync refresh from reverting a pending or recently-completed
  // mark-read before the IMAP flag has propagated back to the DB.
  const applyReadGuard = useCallback((msgs: StoreMessageRow[]) => {
    msgs = applyDeleteGuard(msgs);
    return msgs.map(m => {
      // A representative flag cannot determine the whole conversation flag.
      if (Number(m.message_count) > 1) return m;
      const readIntent = pendingReadState(m.id);
      if (readIntent !== undefined) return { ...m, is_read: readIntent };
      const inFlight = pendingMarkReadMap.has(m.id);
      const inGrace  = completedMarkReadMap.has(m.id);
      if (!inFlight && !inGrace) return m;
      if (!m.is_read) return { ...m, is_read: true };
      if (inGrace) completedMarkReadMap.delete(m.id);
      return m;
    });
  }, []);

  const [unreadOnly, setUnreadOnly] = useState(false);
  const [activeCategory, setActiveCategory] = useState('primary');
  // The sidebar prefetch reads the unread filter through this mirror so both
  // build the same cache key.
  useEffect(() => { noteMailViewUnreadOnly(unreadOnly); }, [unreadOnly]);
  // One canonical parameter set for loading, snapshot restore and prefetch.
  const viewParams = useCallback(() => mailViewQueryParams({
    accountId: selectedAccountId,
    folder: selectedFolder,
    pageSize,
    unreadOnly,
    threaded: threadedView,
    category: selectedFolder === 'INBOX' && (categorizationEnabled || selectedAccount?.categorization_enabled) ? activeCategory : null,
  }), [selectedAccountId, selectedFolder, pageSize, unreadOnly, threadedView, activeCategory, categorizationEnabled, selectedAccount?.categorization_enabled]);
  const [currentPage, setCurrentPage] = useState(1);
  const currentPageRef = useRef(1);
  const archiveViewKeyRef = useRef<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [folderSyncing, setFolderSyncing] = useState(false);
  const [showScrollTop, setShowScrollTop] = useState(false);
  const [listScrolled, setListScrolled] = useState(false);
  const [fabVisible, setFabVisible] = useState(true);
  const threadLoadVersionsRef = useRef(new Map<string, number>());
  const threadLoadLifetimeRef = useRef(0);
  const threadListGenerationRef = useRef(0);
  const reconciledThreadSnapshotRef = useRef<string | null>(null);
  const threadReconciliationKey = useCallback((tid: string) => JSON.stringify([
    useStore.getState().authEpoch, useStore.getState().messagesRefreshToken,
    archiveViewKeyRef.current, threadListGenerationRef.current, tid,
  ]), []);
  useEffect(() => () => { threadLoadLifetimeRef.current += 1; }, []);
  const captureThreadScope = useCallback(() => {
    const epoch = useStore.getState().authEpoch;
    const view = archiveViewKeyRef.current;
    const lifetime = threadLoadLifetimeRef.current;
    const navigation = useStore.getState().messagesRefreshToken;
    return () => useStore.getState().authEpoch === epoch && !useStore.getState().isLocked
      && useStore.getState().messagesRefreshToken === navigation
      && archiveViewKeyRef.current === view && threadLoadLifetimeRef.current === lifetime;
  }, []);
  const archiveVisibleMessageRef = useRef<((message: StoreMessageRow, options?: { alreadyRemoved?: boolean; viewKey?: string | null; onResolution?: (version: string | number) => void; intentKey?: string; intentVersion?: number | null }) => Promise<void>) | null>(null);
  const setMessagesReadStateRef = useRef<((message: StoreMessageRow, read: boolean) => Promise<void>) | null>(null);
  const lastScrollTopRef = useRef(0);
  const [pullDistance, setPullDistance] = useState(0);
  const pullStartXRef = useRef<number | null>(null);
  const pullStartYRef = useRef<number | null>(null);
  const pullDirectionRef = useRef<'h' | 'v' | null>(null);
  const pullDistRef = useRef(0);
  const handleSyncRef = useRef<(() => Promise<void>) | null>(null);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; message: StoreMessageRow; defaultMoveView?: boolean } | null>(null); // { x, y, message, defaultMoveView? }
  const [searchFocused, setSearchFocused] = useState(false);
  const [searchHasMore, setSearchHasMore] = useState(false);
  const [searchStatus, setSearchStatus] = useState<'retrying' | 'partial' | 'failed' | null>(null);
  const [searchLoadingMore, setSearchLoadingMore] = useState(false);
  const searchFetchedOffsetRef = useRef(0);
  const listRef = useRef<HTMLDivElement | null>(null);
  // Virtualized rows: the sizer wrapper, its offset inside the scroll
  // container (pull indicator, folder hits, bulk toolbar sit above it) and a
  // row that a programmatic scroll still has to focus once it is mounted.
  const virtualRowsRef = useRef<HTMLDivElement | null>(null);
  const [listScrollMargin, setListScrollMargin] = useState(0);
  const pendingRowFocusRef = useRef<string | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null); // for focusSearch shortcut
  const pendingDeleteTimers = useRef(new Map()); // id/thread key -> pending delete metadata

  const recentMessageOpenUntilRef = useRef(0);

  // Bulk selection state
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [selectionModeActive, setSelectionModeActive] = useState(false);
  const [showFolderPicker, setShowFolderPicker] = useState(false);
  interface PickerFolder { path: string; name?: string; special_use?: string | null; [key: string]: unknown }
  const [pickerFolders, setPickerFolders] = useState<PickerFolder[]>([]);
  const [pickerLoading, setPickerLoading] = useState(false);
  const [pickerSearch, setPickerSearch] = useState('');
  const folderPickerRef = useRef<HTMLDivElement | null>(null);
  const pickerMenuRef = useRef<HTMLDivElement | null>(null);
  const [pickerPos, setPickerPos] = useState<{ x: number; y: number } | null>(null);
  // Tracks the index of the last toggled row for shift-click range selection
  const lastSelectIdxRef = useRef(-1);

  // Layout picker
  const [showLayoutPicker, setShowLayoutPicker] = useState(false);
  const [layoutPickerPos, setLayoutPickerPos] = useState<{ top: number; right: number } | null>(null);
  const mailListActive = useStore((state: StoreState) => !state.showContacts && !state.showCalendar && !state.showScheduled && !state.selectedMessageId);
  useBackLayer(mailListActive && (selectionModeActive || selectedIds.size > 0), () => { setSelectedIds(new Set()); setSelectionModeActive(false); }, 5);
  useBackLayer(mailListActive && (showFolderPicker || showLayoutPicker), () => { setShowFolderPicker(false); setShowLayoutPicker(false); }, 4000);
  useBackLayer(mailListActive && searchQuery, () => setSearchQuery(''), 4);
  const layoutPickerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => { currentPageRef.current = currentPage; }, [currentPage]);
  useEffect(() => { setActiveCategory('primary'); setActiveGtdTab(null); }, [selectedAccountId, selectedFolder, setActiveGtdTab]);
  useEffect(() => {
    const markOpening = () => {
      recentMessageOpenUntilRef.current = Date.now() + 1500;
    };
    window.addEventListener('inboxora:message-opening', markOpening);
    return () => window.removeEventListener('inboxora:message-opening', markOpening);
  }, []);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // Category tab scroll arrows
  const catScrollRef = useRef<HTMLDivElement | null>(null);
  const [catScrollEdges, setCatScrollEdges] = useState({ left: false, right: false });
  const updateCatScrollEdges = useCallback(() => {
    const el = catScrollRef.current;
    if (!el) return;
    setCatScrollEdges({
      left: el.scrollLeft > 1,
      right: el.scrollLeft + el.clientWidth < el.scrollWidth - 1,
    });
  }, []);
  useEffect(() => {
    updateCatScrollEdges();
  }, [activeCategory, selectedAccountId, selectedFolder, categorizationEnabled, updateCatScrollEdges]);

  // GTD surfaces (pills + tab list) apply when GTD is enabled for the context.
  const gtdActive = gtdActiveForContext(accounts, selectedAccountId, gtdPluginActive);
  // While a GTD tab is selected the list body shows that section instead of the
  // folder listing. Same visibility envelope as the tab strip (INBOX, no search).
  const showGtdTab = gtdActive && !!activeGtdTab && selectedFolder === 'INBOX' && !searchQuery.trim();
  // Unread badge per GTD tab, from the shared sections store (Waiting merged).
  const gtdTabUnread = useMemo(() => {
    const map: Record<string, number> = {};
    for (const s of buildGtdDisplaySections(gtdSections)) map[s.key] = s.unread;
    return map;
  }, [gtdSections]);

  // Fetch unread counts per category for the tab bar badges.
  // Re-fetches whenever the account/folder changes or new mail arrives.
  const categorizationActive = categorizationEnabled || (!isUnified && selectedAccount?.categorization_enabled);
  const currentArchiveViewKey = useMemo(() => archiveViewKey({
    selectedAccountId,
    selectedFolder,
    searchQuery,
    threadedView,
    unreadOnly,
    activeCategory,
    currentPage,
    searchAllFolders,
    activeGtdTab,
    pageSize,
    scrollMode,
    categorizationEnabled,
    accountCategorizationEnabled: selectedAccount?.categorization_enabled,
    unifiedInboxAccountKey,
    showGtdTab,
  }), [selectedAccountId, selectedFolder, searchQuery, threadedView, unreadOnly, activeCategory, currentPage, searchAllFolders, activeGtdTab, pageSize, scrollMode, categorizationEnabled, selectedAccount?.categorization_enabled, unifiedInboxAccountKey, showGtdTab]);
  archiveViewKeyRef.current = currentArchiveViewKey;
  useEffect(() => {
    if (!categorizationActive || selectedFolder !== 'INBOX') {
      setCategoryCounts({});
      return;
    }
    let cancelled = false;
    const params = selectedAccountId ? { accountId: selectedAccountId } : {};
    api.getCategoryCounts(params)
      .then(data => { if (!cancelled) setCategoryCounts(data.counts || {}); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [categorizationActive, selectedAccountId, selectedFolder, messagesRefreshToken, unifiedInboxAccountKey, setCategoryCounts]);

  const searchSeq = useRef(0);
  const pendingLiveRefreshRef = useRef(false);
  const searchInProgress = useStore((state: StoreState) => state.isSearching);
  type RefreshRequest = ReturnType<typeof createLatestRequest>;
  const refreshRequestRef = useRef<RefreshRequest | null>(null);
  const listAbortRef = useRef<AbortController | null>(null);
  if (refreshRequestRef.current === null) refreshRequestRef.current = createLatestRequest();
  // Non-null alias: the request object is created once above and never reassigned.
  const refreshRequest: RefreshRequest = refreshRequestRef.current;
  // Bumped to force the search effect to re-run (e.g. after rules move messages) so an
  // active search snapshot drops messages that no longer match. See #223.
  const [searchReloadToken, setSearchReloadToken] = useState(0);

  // Ref that always holds the latest values needed by shortcut handlers.
  // Updated synchronously on every render so handlers are never stale.
  /** A row in the list: the store's message row plus the addressing fields the list renders. */
  type ListMessage = StoreMessageRow & {
    to_addresses?: string | null;
    cc_addresses?: string | null;
  };

  type ScRef = {
    messages: StoreMessageRow[];
    selectedIds: Set<string>;
    setSelectedIds: (updater: Set<string> | ((prev: Set<string>) => Set<string>)) => void;
    updateMessage: (id: string, patch: Record<string, unknown>) => void;
    decrementUnread: (accountId: string, delta: number) => void;
    addNotification: StoreState['addNotification'];
    displayMessages?: StoreMessageRow[];
  };
  const scRef = useRef<ScRef>({ messages, selectedIds, setSelectedIds, updateMessage, decrementUnread, addNotification });
  scRef.current = { messages, selectedIds, setSelectedIds, updateMessage, decrementUnread, addNotification };
  const tRef = useRef(t);
  useEffect(() => { tRef.current = t; }, [t]);

  // Clear selection whenever the message list resets (nav, folder change, etc.)
  useEffect(() => {
    setSelectedIds(new Set());
    setSelectionModeActive(false);
    setShowFolderPicker(false);
    lastSelectIdxRef.current = -1;
  }, [messagesRefreshToken]);

  // Escape clears selection; click-outside closes folder picker
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowFolderPicker(false);
        setShowLayoutPicker(false);
        setSelectedIds(new Set());
        setSelectionModeActive(false);
      }
    };
    const onPointer = (e: PointerEvent) => {
      if (folderPickerRef.current && e.target instanceof Node && !folderPickerRef.current.contains(e.target)) {
        setShowFolderPicker(false);
      }
      if (layoutPickerRef.current && e.target instanceof Node && !layoutPickerRef.current.contains(e.target)) {
        setShowLayoutPicker(false);
      }
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointer);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointer);
    };
  }, []);

  useEffect(() => {
    if (!showFolderPicker) setPickerSearch('');
  }, [showFolderPicker]);

  // Fixed-position the bulk-move picker against its toolbar button, clamped to
  // the viewport. The button sits near the panel's left edge, so a plain
  // right-aligned absolute popover clips against ancestor overflow once the
  // folder labels widen it; re-place on every size change (folders load async,
  // search filtering grows/shrinks the list).
  useLayoutEffect(() => {
    if (!showFolderPicker || isMobile) { setPickerPos(null); return; }
    const menu = pickerMenuRef.current;
    const anchor = folderPickerRef.current;
    if (!menu || !anchor) return;
    const place = () => {
      const a = anchor.getBoundingClientRect();
      const m = menu.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const x = Math.max(8, Math.min(a.right - m.width, vw - m.width - 8));
      const below = a.bottom + 4;
      const y = Math.max(8, below + m.height > vh ? a.top - m.height - 4 : below);
      setPickerPos(prev => (prev?.x === x && prev?.y === y ? prev : { x, y }));
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(menu);
    return () => observer.disconnect();
  }, [showFolderPicker, isMobile]);

  // Collapse any open thread when the message list resets
  useEffect(() => {
    setExpandedThreadId(null);
  }, [messagesRefreshToken, setExpandedThreadId]);

  // ── Warm-navigation view snapshot ─────────────────────────────
  // setSelectedAccount clears the list synchronously on every navigation, so a
  // passive effect would paint one empty frame (and its skeleton) before the
  // cached page came back. A layout effect restores the snapshot into the store
  // in the same commit, before the browser paints and before the load effect
  // starts its network request. The request below still always revalidates.
  const currentViewParamsRef = useRef<QueryParams | null>(null);
  const viewScrollTopRef = useRef(0);
  const viewScrollSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingViewScrollRef = useRef<{ top: number; token: number } | null>(null);
  const viewScrollTokenRef = useRef(0);
  const saveViewScroll = useCallback(() => {
    const params = currentViewParamsRef.current;
    if (!params) return;
    mailListCache.rememberViewState(params, getAuthEpoch(), { scrollTop: viewScrollTopRef.current });
  }, []);
  useLayoutEffect(() => {
    if (!accountsReady) return;
    const params = viewParams();
    currentViewParamsRef.current = params;
    const cached = api.getCachedMessages(params);
    // A row from another account must never be painted, even if a malformed
    // snapshot somehow reached the cache.
    if (cached && !(selectedAccountId && cached.messages.some(row => row.account_id !== selectedAccountId))) {
      if (cached.total !== undefined) setMessagesTotal(cached.total);
      setMessages(applyReadGuard(cached.messages));
      setMessagesOffset(cached.messages.length);
      if (cached.hasMore !== undefined) setHasMoreMessages(cached.hasMore);
      else if (cached.total !== undefined) setHasMoreMessages(cached.messages.length < cached.total);
      viewScrollTopRef.current = cached.scrollTop ?? 0;
      pendingViewScrollRef.current = cached.scrollTop
        ? { top: cached.scrollTop, token: ++viewScrollTokenRef.current }
        : null;
    } else {
      viewScrollTopRef.current = 0;
      pendingViewScrollRef.current = null;
    }
    return () => {
      // Leaving this view: persist where the reader was before the list is
      // emptied. The cleanup still sees the params of the view being left.
      if (viewScrollSaveTimerRef.current) {
        clearTimeout(viewScrollSaveTimerRef.current);
        viewScrollSaveTimerRef.current = null;
      }
      saveViewScroll();
    };
  }, [viewParams, accountsReady, messagesRefreshToken, selectedAccountId, applyReadGuard, saveViewScroll,
    setMessages, setMessagesOffset, setMessagesTotal, setHasMoreMessages]);

  // Apply a remembered scroll offset once the restored rows are mounted. The
  // virtualizer may not have measured the full list on the first frame, so one
  // follow-up frame re-applies it if the browser clamped the offset.
  useLayoutEffect(() => {
    const pending = pendingViewScrollRef.current;
    const el = listRef.current;
    if (!pending || !el) return;
    if (pending.token !== viewScrollTokenRef.current) { pendingViewScrollRef.current = null; return; }
    const apply = (final: boolean) => {
      if (pendingViewScrollRef.current?.token !== pending.token || listRef.current !== el) return;
      const max = Math.max(0, el.scrollHeight - el.clientHeight);
      el.scrollTop = Math.min(pending.top, max);
      if (final || pending.top <= max) pendingViewScrollRef.current = null;
    };
    apply(false);
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => apply(true));
    else apply(true);
  }, [messages]);

  // Reset and load fresh when account/folder/filter changes
  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    listAbortRef.current = controller;
    const run = async () => {
      // Don't attempt to load until we know which accounts exist.
      // Without this guard, the unified inbox query fires before getAccounts()
      // resolves, finds no account IDs, and returns empty — causing the blank
      // "All Inboxes" on first load.
      if (!accountsReady || !isCurrentListScope()) return;
      setLoadingMessages(true);
      setMessagesOffset(0);
      setHasMoreMessages(true);
      setCurrentPage(1);
      try {
        const params = viewParams();
        // A bounded, session-scoped snapshot removes the network from warm
        // navigation's first paint (restored in the layout effect above). This
        // is a fallback for re-runs the layout effect does not observe; always
        // revalidate, and never restore an old thread expansion.
        const cached = api.getCachedMessages(params);
        if (cached) {
          if (cached.total !== undefined) setMessagesTotal(cached.total);
          setMessages(applyReadGuard(cached.messages));
          setMessagesOffset(cached.messages.length);
          if (cached.hasMore !== undefined) setHasMoreMessages(cached.hasMore);
          else if (cached.total !== undefined) setHasMoreMessages(cached.messages.length < cached.total);
        }
        const __t0 = Date.now();
        await refreshRequest.run(
          () => api.getMessages(params, { signal: controller.signal }),
          (data: MailListSnapshot) => {
            if (cancelled || !isCurrentListScope()) return;
            console.info(`[perf] messages load ${Date.now() - __t0}ms unified=${!selectedAccountId} count=${data.messages.length} total=${data.total ?? '-'} hasMore=${data.hasMore}`);
            noteMailListLoaded();
            threadListGenerationRef.current += 1;
            // A revalidation may refresh the visible list, but it must not
            // blank it with an empty/partial response that carries no explicit
            // empty total; the next response or folder sync reconciles it.
            if (data.messages.length > 0 || useStore.getState().messages.length === 0 || data.total === 0) {
              if (data.total !== undefined) setMessagesTotal(data.total);
              setMessages(applyReadGuard(data.messages));
              setMessagesOffset(data.messages.length);
              setHasMoreMessages(pageHasMore(data, 0, pageSize));
            }

            // If a specific non-INBOX folder opened empty, trigger an on-demand sync.
            // The backend will broadcast sync_complete → inboxora:refresh once done.
            // A repeat within the negative-cache window is the same empty answer, so
            // it neither re-sweeps the account nor flashes the syncing state.
            if (data.messages.length === 0 && selectedAccountId && selectedFolder !== 'INBOX'
              && shouldRequestFolderSync(selectedAccountId, selectedFolder)) {
              setFolderSyncing(true);
              api.syncFolder(selectedAccountId, selectedFolder)
                .catch(err => console.error('syncFolder failed:', toAppError(err).message))
                .finally(() => { if (!cancelled && isCurrentListScope()) setFolderSyncing(false); });
            } else {
              setFolderSyncing(false);
            }
          },
        );
      } catch (err) {
        if (cancelled || !isCurrentListScope() || isAbortError(err)) return;
        console.error('Failed to load messages:', err);
        setFolderSyncing(false);
      } finally {
        if (!cancelled && isCurrentListScope()) setLoadingMessages(false);
      }
    };
    run();
    return () => { cancelled = true; controller.abort(); refreshRequest.invalidate(); };
  }, [viewParams, selectedAccountId, selectedFolder, pageSize, scrollMode, accountsReady, unifiedInboxAccountKey, messagesRefreshToken, applyReadGuard, setHasMoreMessages, setLoadingMessages, setMessages, setMessagesOffset, setMessagesTotal, refreshRequest, isCurrentListScope]);

  // Load next page (called by scroll or button)
  const loadMore = useCallback(async () => {
    if (loadingMessages || !hasMoreMessages || !isCurrentListScope()) return;
    setLoadingMessages(true);
    const signal = listAbortRef.current?.signal;
    try {
      // Read current offset directly from store to avoid stale closure
      const currentOffset = useStore.getState().messagesOffset;
      const params = mailViewQueryParams({
        accountId: selectedAccountId,
        folder: selectedFolder,
        pageSize,
        offset: currentOffset,
        unreadOnly,
        threaded: useStore.getState().threadedView,
        category: selectedFolder === 'INBOX' && (categorizationEnabled || selectedAccount?.categorization_enabled) ? activeCategory : null,
      });
      // Use the same request generation as reset/refresh loads. If navigation
      // changes the account/folder while this offset page is in flight, its
      // callback is stale and cannot append rows into the new scope.
      await refreshRequest.run(
        () => api.getMessages(params, { signal }),
        (data: MailListSnapshot) => {
          if (!isCurrentListScope()) return;
          appendMessages(applyDeleteGuard(applyReadGuard(data.messages)));
          setMessagesOffset(currentOffset + data.messages.length);
          // Offset pages carry no exact total; the server's hasMore is the
          // page-boundary signal (LIMIT+1) and must not fall back to `total`.
          setHasMoreMessages(pageHasMore(data, currentOffset, pageSize));
        },
      );
    } catch (err) {
      if (!isAbortError(err)) console.error('Failed to load more messages:', err);
    } finally {
      if (!signal?.aborted && isCurrentListScope()) setLoadingMessages(false);
    }
  }, [selectedAccountId, selectedFolder, unreadOnly, activeCategory, pageSize, loadingMessages, hasMoreMessages, categorizationEnabled, selectedAccount?.categorization_enabled, applyReadGuard, appendMessages, setHasMoreMessages, setLoadingMessages, setMessagesOffset, refreshRequest, isCurrentListScope]);

  useEffect(() => {
    if (!loadingMessages && !searchInProgress && pendingLiveRefreshRef.current) {
      pendingLiveRefreshRef.current = false;
      window.dispatchEvent(new CustomEvent('inboxora:refresh'));
    }
  }, [loadingMessages, searchInProgress]);

  // One in-flight refresh and one remembered follow-up. Never reset the view
  // token, selection, open reader or expanded thread for a background update.
  useEffect(() => {
    let active = true;
    const epoch = useStore.getState().authEpoch;
    const isCurrent = () => active && useStore.getState().authEpoch === epoch && isCurrentListScope();
    const run = async () => {
      if (!isCurrent()) return;
      if (useStore.getState().loadingMessages || useStore.getState().isSearching) {
        pendingLiveRefreshRef.current = true;
        return;
      }
      if (searchQuery.trim()) {
        setSearchReloadToken(value => value + 1);
        return;
      }
      const state = useStore.getState();
      const ps = state.pageSize;
      const sm = state.scrollMode;
      const params: QueryParams = sm === 'paginated'
        ? { limit: ps, offset: (currentPageRef.current - 1) * ps }
        : { limit: Math.max(state.messagesOffset || 0, ps), offset: 0 };
      if (selectedAccountId) { params.accountId = selectedAccountId; params.folder = selectedFolder; }
      if (unreadOnly) params.unreadOnly = 'true';
      if (state.threadedView) params.threaded = 'true';
      if (selectedFolder === 'INBOX' && (categorizationEnabled || selectedAccount?.categorization_enabled)) params.category = activeCategory;
      const signal = listAbortRef.current?.signal;
      await refreshRequest.run(
        () => readMailWindow<StoreMessageRow>(
          (limit, offset) => api.getMessages({ ...params, limit, offset }, { signal }),
          Number(params.limit), Number(params.offset),
        ),
        (data: { messages: StoreMessageRow[]; total?: number; hasMore?: boolean }) => {
          if (!isCurrent()) return;
          noteMailListLoaded();
          threadListGenerationRef.current += 1;
          // Never replace a visible list with an empty/partial background result
          // that carries no explicit empty total; keep the warm snapshot and let
          // the next response reconcile it. Scroll position is untouched.
          if (data.messages.length > 0 || useStore.getState().messages.length === 0 || data.total === 0) {
            // A later paginated page has no exact total; keep the last known one so
            // the footer does not lose its page count.
            if (data.total !== undefined) setMessagesTotal(data.total);
            let msgs = applyDeleteGuard(applyReadGuard(data.messages));
            const activeId = useStore.getState().selectedMessageId;
            if (unreadOnly && activeId && !msgs.some(message => message.id === activeId)) {
              const kept = useStore.getState().messages.find(message => message.id === activeId);
              if (kept) msgs = [kept, ...msgs];
            }
            setMessages(msgs);
            if (sm !== 'paginated') setMessagesOffset(data.messages.length);
            setHasMoreMessages(pageHasMore(data, Number(params.offset), Number(params.limit)));
          }
        },
      );
      if (isCurrent() && selectedFolder === 'INBOX' && (categorizationEnabled || selectedAccount?.categorization_enabled)) {
        try {
          const data = await api.getCategoryCounts(selectedAccountId ? { accountId: selectedAccountId } : {});
          if (isCurrent()) useStore.getState().setCategoryCounts(data.counts || {});
        } catch { /* Keep the previous categories; subsequent invalidation retries. */ }
      }
    };
    const refresh = createCoalescedTask(run, {
      onError: error => { if (!isAbortError(error)) console.warn('Background mail refresh failed; keeping the previous view'); },
    });
    const handler = () => {
      if (!isCurrent()) return;
      refresh.request(Math.max(250, recentMessageOpenUntilRef.current - Date.now()));
    };
    window.addEventListener('inboxora:refresh', handler);
    return () => {
      active = false;
      refresh.dispose();
      window.removeEventListener('inboxora:refresh', handler);
    };
  }, [selectedAccountId, selectedFolder, unreadOnly, activeCategory, searchQuery, categorizationEnabled, selectedAccount?.categorization_enabled, applyReadGuard, setHasMoreMessages, setMessages, setMessagesOffset, setMessagesTotal, refreshRequest, isCurrentListScope]);

  // Search. A provider search is allowed to outlive the first eight-second HTTP
  // response. When that happens the backend coalesces retries onto the same bounded
  // provider operation, so keep retrying automatically instead of presenting a
  // temporary timeout as "no results".
  useEffect(() => {
    clearTimeout(searchTimer.current);
    setSearchLoadingMore(false);
    setSearchStatus(null);
    if (!searchQuery.trim()) {
      setIsSearching(false);
      setSearchResults([]);
      setSearchHasMore(false);
      searchFetchedOffsetRef.current = 0;
      return;
    }
    setIsSearching(true);
    setSearchResults([]);
    setSearchHasMore(false);
    const seq = ++searchSeq.current;
    const attemptSearch = async (attempt: number) => {
      let retryScheduled = false;
      try {
        const data = await api.search(searchQuery, selectedAccountId || undefined, { offset: 0, limit: searchPageSize, folder: searchFolder });
        if (searchSeq.current !== seq || !isCurrentListScope()) return;
        noteMailListLoaded();
        searchFetchedOffsetRef.current = data.messages.length;
        setSearchResults(applyReadGuard(data.messages));
        setSearchHasMore('nextOffset' in data ? data.nextOffset !== null : data.messages.length === searchPageSize);
        const partial = data.partial || data.providerErrors?.length;
        if (partial && data.retryablePartial === true && attempt < SEARCH_MAX_ATTEMPTS) {
          retryScheduled = true;
          setSearchStatus('retrying');
          searchTimer.current = setTimeout(() => { void attemptSearch(attempt + 1); }, SEARCH_RETRY_DELAY_MS);
          return;
        }
        setSearchStatus(partial ? 'partial' : null);
      } catch (err) {
        if (searchSeq.current === seq && isCurrentListScope()) {
          setSearchStatus('failed');
          console.error('Search failed:', err);
        }
      } finally {
        if (!retryScheduled && searchSeq.current === seq && isCurrentListScope()) setIsSearching(false);
      }
    };
    searchTimer.current = setTimeout(() => { void attemptSearch(1); }, 300);
    return () => { clearTimeout(searchTimer.current); searchSeq.current += 1; };
  }, [searchQuery, selectedAccountId, searchFolder, searchPageSize, searchReloadToken, unifiedInboxAccountKey, applyReadGuard, setIsSearching, setSearchResults, isCurrentListScope]);

  // Re-run an active search (and refresh the folder view) after inbox rules run, since
  // rules can move messages out of the searched folder and a search snapshot would
  // otherwise keep showing them. Scoped to the explicit rules-ran event rather than the
  // coalesced inboxora:refresh (which preserves the current query and scope). Fixes #223.
  useEffect(() => {
    const handler = () => {
      // Bumps the search effect if a query is active (it no-ops on an empty query);
      // the refresh event reloads the folder list when not searching.
      setSearchReloadToken(t => t + 1);
      window.dispatchEvent(new Event('inboxora:refresh'));
    };
    window.addEventListener('inboxora:rules-ran', handler);
    return () => window.removeEventListener('inboxora:rules-ran', handler);
  }, []);

  const loadMoreSearch = useCallback(async () => {
    if (searchLoadingMore || !isCurrentListScope()) return;
    const qSnapshot = searchQuery; // capture before async gap
    setSearchLoadingMore(true);
    try {
      const offset = searchFetchedOffsetRef.current;
      const data = await api.search(qSnapshot, selectedAccountId || undefined, { offset, limit: searchPageSize, folder: searchFolder });
      // Discard results if the query changed while we were fetching
      if (useStore.getState().searchQuery !== qSnapshot || !isCurrentListScope()) return;
      searchFetchedOffsetRef.current = offset + data.messages.length;
      const current = useStore.getState().searchResults;
      const known = new Set(current.map(message => message.id));
      useStore.setState({ searchResults: [...current, ...applyReadGuard(data.messages).filter(message => !known.has(message.id))] });
      if (data.partial || data.providerErrors?.length) setSearchStatus('partial');
      setSearchHasMore('nextOffset' in data ? data.nextOffset !== null : data.messages.length === searchPageSize);
    } catch (err) {
      if (useStore.getState().searchQuery === qSnapshot && isCurrentListScope()) setSearchStatus('failed');
      console.error('Search load more failed:', err);
    } finally {
      if (isCurrentListScope()) setSearchLoadingMore(false);
    }
  }, [searchQuery, selectedAccountId, searchFolder, searchPageSize, searchLoadingMore, applyReadGuard, isCurrentListScope]);

  const prefetchSearchAfterRemoval = useCallback(async (offset: number) => {
    const qSnapshot = useStore.getState().searchQuery;
    if (!qSnapshot.trim() || !isCurrentListScope()) return;
    try {
      const data = await api.search(qSnapshot, selectedAccountId || undefined, { offset, limit: searchPageSize, folder: searchFolder });
      if (useStore.getState().searchQuery !== qSnapshot || !isCurrentListScope()) return;
      searchFetchedOffsetRef.current = Math.max(searchFetchedOffsetRef.current, offset + data.messages.length);
      const additions = applyReadGuard(data.messages);
      if (!additions.length) {
        setSearchHasMore('nextOffset' in data ? data.nextOffset !== null : data.messages.length === searchPageSize);
        return;
      }
      useStore.setState(state => {
        const existing = new Set(state.searchResults.map(m => m.id));
        const missing = additions.filter(m => m && !existing.has(m.id));
        return missing.length ? { searchResults: [...state.searchResults, ...missing] } : {};
      });
      setSearchHasMore('nextOffset' in data ? data.nextOffset !== null : data.messages.length === searchPageSize);
    } catch (err) {
      console.error('Search prefetch after delete failed:', err);
    }
  }, [selectedAccountId, searchFolder, searchPageSize, applyReadGuard, isCurrentListScope]);

  // Infinite scroll + scroll-to-top visibility
  const handleScroll = useCallback(() => {
    if (!listRef.current) return;
    const { scrollTop, scrollHeight, clientHeight } = listRef.current;
    // Remember the offset of a view that actually has rows. During the empty
    // transition of a navigation the browser clamps scrollTop to 0, and that
    // must not overwrite the position of the view being left.
    if (useStore.getState().messages.length > 0) {
      viewScrollTopRef.current = scrollTop;
      if (viewScrollSaveTimerRef.current) clearTimeout(viewScrollSaveTimerRef.current);
      viewScrollSaveTimerRef.current = setTimeout(() => {
        viewScrollSaveTimerRef.current = null;
        saveViewScroll();
      }, 250);
    }
    setShowScrollTop(scrollTop > 400);
    setListScrolled(scrollTop > 2);
    // FAB: hide when scrolling down, show when scrolling up or near top
    const delta = scrollTop - lastScrollTopRef.current;
    lastScrollTopRef.current = scrollTop;
    if (Math.abs(delta) > 4) setFabVisible(delta < 0 || scrollTop < 60);
    if (scrollMode !== 'infinite' || loadingMessages || !hasMoreMessages) return;
    if (scrollTop + clientHeight >= scrollHeight - 300) {
      loadMore();
    }
  }, [scrollMode, loadMore, loadingMessages, hasMoreMessages, saveViewScroll]);

  // Load a specific page (paginated mode)
  const loadPage = useCallback(async (pageNum: number) => {
    if (loadingMessages || !isCurrentListScope()) return;
    setLoadingMessages(true);
    setCurrentPage(pageNum);
    const signal = listAbortRef.current?.signal;
    try {
      const params = mailViewQueryParams({
        accountId: selectedAccountId,
        folder: selectedFolder,
        pageSize,
        offset: (pageNum - 1) * pageSize,
        unreadOnly,
        threaded: threadedView,
        category: selectedFolder === 'INBOX' && (categorizationEnabled || selectedAccount?.categorization_enabled) ? activeCategory : null,
      });
      await refreshRequest.run(
        () => api.getMessages(params, { signal }),
        (data: MailListSnapshot) => {
          if (!isCurrentListScope()) return;
          noteMailListLoaded();
          threadListGenerationRef.current += 1;
          // Paginated navigation keeps the first page's exact total: later pages
          // only carry hasMore and must not reset the footer's page count.
          if (data.total !== undefined) setMessagesTotal(data.total);
          setMessages(applyReadGuard(data.messages));
          setMessagesOffset((pageNum - 1) * pageSize + data.messages.length);
          // Keep the page-local hasMore: the retained total may be stale (new
          // mail arrived), and it must not disable Next on the last known page.
          setHasMoreMessages(pageHasMore(data, (pageNum - 1) * pageSize, pageSize));
          setExpandedThreadId(null);
          if (listRef.current) listRef.current.scrollTop = 0;
        },
      );
    } catch (err) {
      if (!isAbortError(err)) console.error('Failed to load page:', err);
    } finally {
      if (!signal?.aborted && isCurrentListScope()) setLoadingMessages(false);
    }
  }, [selectedAccountId, selectedFolder, unreadOnly, activeCategory, pageSize, loadingMessages, threadedView, categorizationEnabled, selectedAccount?.categorization_enabled, applyReadGuard, setExpandedThreadId, setHasMoreMessages, setLoadingMessages, setMessages, setMessagesOffset, setMessagesTotal, refreshRequest, isCurrentListScope]);

  const handleSync = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      await api.syncNow(selectedAccountId || undefined);
      // The server will send sync_complete via WebSocket when done, which triggers
      // inboxora:refresh (list reload) and inboxora:sync_done (spinner off).
      // Safety fallback: stop spinner after 15s in case WS event never arrives.
      setTimeout(() => setSyncing(false), 15000);
    } catch (err) {
      console.error('Sync failed:', err);
      setSyncing(false);
    }
  };
  // Always keep ref current so touch handlers never go stale
  handleSyncRef.current = handleSync;

  // Pull-to-refresh touch listeners (mobile only)
  useEffect(() => {
    if (!isMobile) return;
    const el = listRef.current;
    if (!el) return;
    const THRESHOLD = 64;
    const MAX_PULL = 80;

    const onTouchStart = (e: TouchEvent) => {
      if (el.scrollTop !== 0) return;
      pullStartXRef.current = e.touches[0].clientX;
      pullStartYRef.current = e.touches[0].clientY;
      pullDirectionRef.current = null;
    };

    const onTouchMove = (e: TouchEvent) => {
      if (pullStartYRef.current === null || pullStartXRef.current === null) return;
      const dx = e.touches[0].clientX - pullStartXRef.current;
      const delta = e.touches[0].clientY - pullStartYRef.current;
      if (!pullDirectionRef.current) {
        if (Math.abs(dx) < 6 && Math.abs(delta) < 6) return;
        pullDirectionRef.current = Math.abs(dx) > Math.abs(delta) ? 'h' : 'v';
      }
      if (pullDirectionRef.current === 'h') return;
      if (delta > 0 && el.scrollTop === 0) {
        e.preventDefault();
        const d = Math.min(delta * 0.5, MAX_PULL);
        pullDistRef.current = d;
        setPullDistance(d);
      } else if (el.scrollTop > 0) {
        pullStartYRef.current = null;
        pullDistRef.current = 0;
        setPullDistance(0);
      }
    };

    const resetPull = () => {
      pullStartXRef.current = null;
      pullStartYRef.current = null;
      pullDirectionRef.current = null;
      pullDistRef.current = 0;
      setPullDistance(0);
    };

    const onTouchEnd = () => {
      if (pullStartYRef.current === null) return;
      const dist = pullDistRef.current;
      resetPull();
      if (dist >= THRESHOLD) handleSyncRef.current?.();
    };

    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    el.addEventListener('touchend', onTouchEnd, { passive: true });
    el.addEventListener('touchcancel', resetPull, { passive: true });
    return () => {
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
      el.removeEventListener('touchcancel', resetPull);
    };
  }, [isMobile]);

  // Animate the sync icon on WS sync_complete — the actual list refresh is handled
  // by the inboxora:refresh listener above (also fired on sync_complete), so this
  // handler only needs to toggle the spinner. Having both handlers re-fetch the list
  // caused two concurrent setMessages() calls racing each other.
  useEffect(() => {
    const handler = async () => {
      setSyncing(true);
      setTimeout(() => setSyncing(false), 1200);
    };
    window.addEventListener('inboxora:sync_done', handler);
    return () => window.removeEventListener('inboxora:sync_done', handler);
  }, []);

  const isThreadListRow = useCallback((message: StoreMessageRow) => {
    const messageCount = Number(message.message_count);
    return Boolean(
      threadedView && !searchQuery.trim() && !message._normalizedSingleton && message.thread_id && messageCount > 1,
    );
  }, [threadedView, searchQuery]);

  const resolveMessagesForThreadAction = useCallback(async (message: StoreMessageRow, { forceRefresh = false }: { forceRefresh?: boolean } = {}) => {
    const tid = message.thread_id || message.id;
    const threadKey = message.thread_key || message.thread_id || message.id;
    if (!isThreadListRow(message)) return [message];
    if (!forceRefresh && nativeThreadCacheMatchesRow(message, threadMessages[tid])) {
      return normalizedNativeThreadMembers(threadMessages[tid]);
    }
    const effectiveFolder = selectedAccountId ? selectedFolder : 'INBOX';
    const data = await api.getThread(threadKey, effectiveFolder, false, message.account_id || selectedAccountId || null);
    const members = normalizedNativeThreadMembers(data.messages);
    return members.length ? members : [message];
  }, [isThreadListRow, threadMessages, selectedAccountId, selectedFolder]);

  const invalidateThreadCache = useCallback((threadId: string) => {
    invalidateThreadLoad(threadLoadVersionsRef.current, threadId);
    clearThreadMessages(threadId);
    if (useStore.getState().loadingThread === threadId) setLoadingThread(null);
  }, [clearThreadMessages, setLoadingThread]);

  const setCachedThreadStates = useCallback((message: StoreMessageRow, field: string, states: { has(id: string): boolean; get(id: string): unknown }) => {
    const tid = message.thread_id || message.id;
    const cached = useStore.getState().threadMessages[tid];
    if (!cached) return;
    setThreadMessages(tid, cached.map(msg => (
      states.has(String(msg.id)) ? { ...msg, [field]: states.get(String(msg.id)) } : msg
    )));
  }, [setThreadMessages]);

  const setMessagesReadState = useCallback(async (message: StoreMessageRow, read: boolean) => {
    const isThreadRow = isThreadListRow(message);
    const tid = message.thread_id || message.id;
    const intentId = isThreadRow ? `thread-read:${message.account_id || ''}:${message.thread_key || tid}` : message.id;
    const sessionEpoch = useStore.getState().authEpoch;
    const sessionLifetime = threadLoadLifetimeRef.current;
    const isCurrentSession = () => useStore.getState().authEpoch === sessionEpoch && !useStore.getState().isLocked
      && threadLoadLifetimeRef.current === sessionLifetime;
    // An unread-only refresh can replace the representative during the action.
    const updateReadRow = (updates: Record<string, unknown>) => {
      if (!isCurrentScope()) return;
      const currentRow = isThreadRow ? useStore.getState().messages.find(row => (
        (row.thread_id || row.id) === tid && row.account_id === message.account_id
      )) : undefined;
      updateMessage(currentRow?.id || message.id, updates);
    };
    // Reserve the logical intent before any asynchronous thread resolution. A
    // later click must invalidate this action even if this GET is still pending.
    const isCurrentScope = captureThreadScope();
    const listGenerationAtIntent = threadListGenerationRef.current;
    const readRevisionAtIntent = readStateMutationRevision();
    // The user requested the whole thread, not only the children cached before
    // new replies arrived. Resolve server membership for every explicit intent.
    const resolution = queuePerCopyMutation(intentId, 'read', () => resolveMessagesForThreadAction(message, { forceRefresh: true }));
    const unreadCount = Number(message.unread_count);
    const previousUnread = isThreadRow && Number.isFinite(unreadCount) ? Math.max(0, unreadCount) : (message.is_read ? 0 : 1);
    const estimatedTotal = isThreadRow ? Math.max(previousUnread, Number(message.message_count) || 1) : 1;

    // Immediate optimistic update — do not wait for thread resolution.
    // For unexpanded thread rows this avoids a visible delay caused by the
    // api.getThread call inside resolveMessagesForThreadAction.
    if (isThreadRow) {
      updateReadRow({ is_read: read, unread_count: read ? 0 : estimatedTotal });
      // Cached read flags are intentionally deferred until after resolution so
      // that actionMessages still reflects the pre-update sub-message states,
      // letting us compute the exact delta for any needed correction.
    } else {
      updateReadRow({ is_read: read });
    }
    // Resolve the individual sub-messages needed for the bulk API call.
    // For unexpanded thread rows this fires api.getThread, but the UI has
    // already updated above so the user sees no delay.
    let actionMessages;
    try {
      actionMessages = await resolution.promise;
    } catch (err) {
      console.error('Failed to load thread for read state change:', toAppError(err).message);
      if (!isCurrentSession() || !isLatestPerCopyMutation(intentId, resolution.version)) return;
      // Revert the optimistic update
      updateReadRow({ is_read: message.is_read, ...(isThreadRow ? { unread_count: previousUnread } : {}) });
      addNotification(mutationNotice('failed'));
      return;
    }

    // A native thread response is normalized, but retain one canonical action target
    // per physical ID if an older provider response contains a duplicate.
    actionMessages = [...new Map(actionMessages.map(msg => [String(msg.id), { ...msg, is_read: pendingReadState(msg.id) ?? msg.is_read }])).values()];
    if (!isCurrentSession() || !isLatestPerCopyMutation(intentId, resolution.version)) return;
    // A later child action takes precedence even while membership was loading.
    const eligibleMessages = actionMessages.filter(msg => (currentReadStateMutationVersion(msg.id) ?? 0) <= readRevisionAtIntent);
    const eligibleIds = new Set(eligibleMessages.map(msg => msg.id));
    // Sidebar and category badges describe INBOX membership, not every folder
    // represented by a conversation. Count each transitioning physical copy once.
    const countTransitions = eligibleMessages.filter(msg => Boolean(msg.is_read) !== read && isInboxPhysicalMessage(msg));
    const adjustInboxCounts = (copies: StoreMessageRow[], targetRead: boolean) => copies.forEach(msg => {
      if (targetRead) decrementUnread(msg.account_id, 1);
      else incrementUnread(msg.account_id, 1);
      useStore.getState().adjustFolderUnread(msg.account_id, 'INBOX', targetRead ? -1 : 1);
      adjustCategoryCount(msg.category, targetRead ? -1 : 1);
    });

    // The whole thread was just read in the interface: drop every native
    // notification it covers instead of waiting for another device's readback.
    if (read) dismissMessageNotifications(eligibleMessages.map(msg => msg.id));

    // Register each physical intent before cache setters project pending flags.
    const mutations = eligibleMessages.map(msg => ({ msg, mutation: queueReadStateMutation(
      msg.id, read, targetRead => sendMailRead(msg.id, targetRead, msg.account_id),
    ) }));

    // Now update the thread cache and correct the parent row if our estimate was off.
    if (isThreadRow && isCurrentScope()) {
      invalidateThreadLoad(threadLoadVersionsRef.current, tid);
      const snapshot = mergeThreadReadSnapshot(useStore.getState().threadMessages[tid], actionMessages, read)
        .map((msg, index) => eligibleIds.has(msg.id) ? msg : { ...msg, is_read: actionMessages[index].is_read });
      setThreadMessages(tid, snapshot);
      if (useStore.getState().loadingThread === tid) setLoadingThread(null);
      const unread = scopedThreadUnreadCount(message, snapshot);
      updateReadRow({ message_count: actionMessages.length, is_read: unread === 0, unread_count: unread });
    }

    adjustInboxCounts(countTransitions, read);

    if (read) {
      countTransitions.forEach(msg => setPending(msg.id, msg.account_id));
    } else {
      eligibleMessages.forEach(msg => {
        pendingMarkReadMap.delete(msg.id);
        completedMarkReadMap.delete(msg.id);
      });
    }

    try {
      const results = await Promise.allSettled(mutations.map(({ mutation }) => mutation.promise));
      if (!isCurrentSession() || !isLatestPerCopyMutation(intentId, resolution.version)) return;
      const statuses = new Map(results.flatMap((result, index) => {
        const { msg, mutation } = mutations[index];
        if (!isLatestReadStateMutation(msg.id, mutation.version)) return [];
        return [[msg.id, result.status === 'fulfilled'
          ? mailMutationStatus(result.value, msg.id) : mailMutationFailure(result.reason)] as const];
      }));
      const failedIds = new Set([...statuses].filter(([, status]) => status === 'failed').map(([id]) => id));
      if (failedIds.size) addNotification(mutationNotice('failed'));
      if ([...statuses.values()].includes('pending')) addNotification(mutationNotice('pending'));
      if (failedIds.size > 0) {
        adjustInboxCounts(countTransitions.filter(msg => failedIds.has(msg.id)), !read);
        failedIds.forEach(id => pendingMarkReadMap.delete(id));
      }
      if (isThreadRow && isCurrentScope()) {
        // A list SELECT may finish during the writes or after their completion.
        // Fence it, then reconcile only when a request actually raced this intent;
        // steady-state read actions must not introduce another list GET.
        const listRaced = threadListGenerationRef.current !== listGenerationAtIntent || refreshRequest.isPending();
        if (listRaced) refreshRequest.invalidate();
        const finalStates = new Map(actionMessages.filter(msg => statuses.has(msg.id)).map(msg => [String(msg.id), failedIds.has(String(msg.id)) ? msg.is_read : read]));
        setCachedThreadStates(message, 'is_read', finalStates);
        const current = useStore.getState();
        const row = current.messages.find(row => (row.thread_id || row.id) === tid && row.account_id === message.account_id);
        const cached = current.threadMessages[tid];
        // Count newer replies too, rather than silently marking a post-snapshot
        // arrival read or deriving a whole-thread total from incomplete children.
        if (row && nativeThreadCacheMatchesRow(row, cached)) {
          const unread = scopedThreadUnreadCount(row, normalizedNativeThreadMembers(cached));
          updateReadRow({ is_read: unread === 0, unread_count: unread });
        }
        if (listRaced) window.dispatchEvent(new Event('inboxora:refresh'));
      } else if (!isThreadRow && failedIds.has(String(message.id))) {
        updateReadRow({ is_read: message.is_read });
      }
      actionMessages.filter(msg => statuses.has(msg.id)).forEach(msg => window.dispatchEvent(new CustomEvent('inboxora:read-state', {
        detail: { id: msg.id, read: failedIds.has(String(msg.id)) ? Boolean(msg.is_read) : read },
      })));
      if (read) {
        actionMessages
          .filter(msg => statuses.get(msg.id) === 'confirmed')
          .forEach(msg => {
            pendingMarkReadMap.delete(msg.id);
            completedMarkReadMap.set(msg.id, msg.account_id);
            const version = mutations.find(item => item.msg.id === msg.id)?.mutation.version;
            setTimeout(() => {
              if (useStore.getState().authEpoch === sessionEpoch && version !== undefined && isLatestReadStateMutation(msg.id, version)) completedMarkReadMap.delete(msg.id);
            }, 10000);
          });
      }
      // A queued or uncertain result must trigger fresh server evidence even
      // when the current list did not race the write. Otherwise optimism can linger.
      if (!isCurrentScope() || [...statuses.values()].includes('pending')) requestMailRefresh(message.account_id);
    } catch (err) {
      // Do not let a stale request roll back a newer explicit user intent.
      const stale = !isCurrentSession() || !isLatestPerCopyMutation(intentId, resolution.version)
        || mutations.some(({ msg, mutation }) => !isLatestReadStateMutation(msg.id, mutation.version));
      if (stale) return;
      console.error('markRead failed:', err);
      if (isThreadRow) {
        const originalUnread = scopedThreadUnreadCount(message, actionMessages);
        updateReadRow({ is_read: originalUnread === 0, unread_count: originalUnread });
        if (isCurrentScope()) setCachedThreadStates(message, 'is_read', new Map(actionMessages.map(msg => [String(msg.id), msg.is_read])));
      } else {
        updateReadRow({ is_read: message.is_read });
      }
      adjustInboxCounts(countTransitions, !read);
      if (read) eligibleMessages.forEach(msg => pendingMarkReadMap.delete(msg.id));
    }
  }, [
    resolveMessagesForThreadAction, isThreadListRow, updateMessage,
    setCachedThreadStates, setThreadMessages, setLoadingThread, captureThreadScope, refreshRequest,
    decrementUnread, incrementUnread, adjustCategoryCount, addNotification,
  ]);

  const handleMarkRead = (e: React.MouseEvent, message: StoreMessageRow) => {
    e.stopPropagation();
    setMessagesReadState(message, !message.is_read);
  };

  const setMessagesStarredState = useCallback(async (message: StoreMessageRow, starred: boolean) => {
    const isThreadRow = isThreadListRow(message);
    const previousStarred = pendingStarState(message.id) ?? Boolean(message.is_starred);
    const starIntentKey = `star:${message.account_id}:${message.thread_id || message.id}`;
    const starIntentVersion = beginMutation(starIntentKey);
    const starRevisionAtIntent = starStateMutationRevision();
    const isCurrentScope = captureThreadScope();
    const epoch = useStore.getState().authEpoch;
    const isCurrentSession = () => useStore.getState().authEpoch === epoch && !useStore.getState().isLocked;
    updateMessage(message.id, { is_starred: starred });
    let actionMessages;
    try {
      actionMessages = await resolveMessagesForThreadAction(message, { forceRefresh: true });
    } catch (err) {
      console.error('Failed to load thread for star state change:', toAppError(err).message);
      if (!isCurrentScope() || !isLatestMutation(starIntentKey, starIntentVersion)) return;
      updateMessage(message.id, { is_starred: previousStarred });
      addNotification(mutationNotice('failed'));
      return;
    }
    if (!isCurrentSession() || !isLatestMutation(starIntentKey, starIntentVersion)) return;
    actionMessages = [...new Map(actionMessages.map(msg => [String(msg.id), {
      ...msg, is_starred: pendingStarState(msg.id) ?? (msg.id === message.id && !isThreadRow ? previousStarred : Boolean(msg.is_starred)),
    }])).values()];
    const eligibleMessages = actionMessages.filter(msg => (currentStarStateMutationVersion(msg.id) ?? 0) <= starRevisionAtIntent);
    const mutations = eligibleMessages.map(msg => ({ msg, mutation: queueStarStateMutation(msg.id, starred, targetStarred => {
      if (!isCurrentSession()) return Promise.reject(new Error('Star action belongs to an expired session'));
      return api.markStarred(msg.id, targetStarred);
    }) }));
    if (isCurrentScope() && isThreadRow) {
      const tid = message.thread_id || message.id;
      const targets = new Set(eligibleMessages.map(msg => msg.id));
      const cached = useStore.getState().threadMessages[tid];
      setThreadMessages(tid, (cached || actionMessages).map(msg => targets.has(msg.id) ? { ...msg, is_starred: starred } : msg));
    }
    const results = await Promise.allSettled(mutations.map(({ mutation }) => mutation.promise));
    if (!isCurrentSession() || !isLatestMutation(starIntentKey, starIntentVersion)) return;
    const states = new Map<string, boolean>();
    let failed = false;
    let pending = false;
    results.forEach((result, index) => {
      const { msg, mutation } = mutations[index];
      if (!isLatestStarStateMutation(msg.id, mutation.version)) return;
      const status = result.status === 'fulfilled' ? mailMutationStatus(result.value, msg.id) : mailMutationFailure(result.reason);
      failed ||= status === 'failed';
      pending ||= status === 'pending';
      states.set(msg.id, status === 'failed' ? msg.is_starred : starred);
    });
    if (isCurrentScope()) {
      setCachedThreadStates(message, 'is_starred', states);
      const cached = useStore.getState().threadMessages[message.thread_id || message.id];
      const finalStarred = isThreadRow && cached ? cached.some(msg => msg.is_starred) : states.get(message.id);
      if (finalStarred !== undefined) updateMessage(message.id, { is_starred: finalStarred });
    } else requestMailRefresh(message.account_id);
    if (failed) addNotification(mutationNotice('failed'));
    if (pending) {
      addNotification(mutationNotice('pending'));
      requestMailRefresh(message.account_id);
    }
  }, [resolveMessagesForThreadAction, isThreadListRow, updateMessage, setThreadMessages, setCachedThreadStates, captureThreadScope, addNotification]);

  const handleStar = (e: React.MouseEvent, message: StoreMessageRow) => {
    e.stopPropagation();
    setMessagesStarredState(message, !message.is_starred);
  };

  // Undo-able delete: optimistically remove, delay the API call by 4.5s so user can undo
  const scheduleDelete = useCallback(async (message: StoreMessageRow) => {
    const tid = message.thread_id || message.id;
    const isThreadRow = isThreadListRow(message);
    const key = isThreadRow ? `thread:${tid}` : message.id;
    if (pendingDeleteTimers.current.has(key)) return;
    const intentKey = destructiveMutationKey(message);
    const intentVersion = beginMutation(intentKey);

    const visibleMessage = message;
    const unreadCount = Number(message.unread_count);
    const optimisticUnreadDelta = Number.isFinite(unreadCount) ? unreadCount : (message.is_read ? 0 : 1);
    let deleteMessages = [message];
    let ids = [message.id].filter(Boolean);

    // Advance selection to the next visible message before removing this one
    const { selectedMessageId, setSelectedMessage } = useStore.getState();
    if (selectedMessageId === visibleMessage.id) {
      const displayMsgs = scRef.current.displayMessages || [];
      const idx = displayMsgs.findIndex(m => m.id === visibleMessage.id);
      const next = displayMsgs[idx + 1] || displayMsgs[idx - 1] || null;
      setSelectedMessage(next?.id ?? null);
    }

    removeMessage(visibleMessage.id);
    if (expandedThreadId === tid) setExpandedThreadId(null);
    if (optimisticUnreadDelta > 0) decrementUnread(message.account_id, optimisticUnreadDelta);

    const resolution = queuePerCopyMutation(message.id, 'destructive', () => resolveMessagesForThreadAction(message));
    pendingDeleteTimers.current.set(key, { message: visibleMessage, ids, resolving: true, resolution });

    const timer = setTimeout(async () => {
      try {
        if (!isLatestMutation(intentKey, intentVersion)) return;
        deleteMessages = await resolution.promise;
        ids = [...new Set(deleteMessages.map(msg => msg.id).filter(Boolean))];
        if (!isLatestMutation(intentKey, intentVersion) || !isLatestPerCopyMutation(message.id, resolution.version)) return;
        ids.forEach((id: string) => setPendingDelete(id));
        if (ids.length > 1) {
          const result = await api.bulkDelete(ids);
          if (!isLatestMutation(intentKey, intentVersion) || !isLatestPerCopyMutation(message.id, resolution.version)) return;
          pendingDeleteTimers.current.delete(key);
          const deletedSet = new Set(result.deleted ?? []);
          ids.forEach(id => (deletedSet.has(id) ? setCompletedDelete(id) : clearDeleteGuard(id)));
          const failedIds = ids.filter(id => !deletedSet.has(id));
          if (failedIds.length > 0) {
            const idToMsg = new Map(deleteMessages.map(m => [m.id, m]));
            const failedUnreadDelta = failedIds.filter(id => { const failedMsg = idToMsg.get(id); return !!failedMsg && !failedMsg.is_read; }).length;
            if (isLatestMutation(intentKey, intentVersion)
              && isLatestPerCopyMutation(message.id, resolution.version)) {
              useStore.getState().restoreMessages([visibleMessage]);
              if (failedUnreadDelta > 0) incrementUnread(message.account_id, failedUnreadDelta);
            }
            addNotification({
              type: 'error',
              title: t('messageList.bulkDeleted.failTitle'),
              body: t('messageList.bulkDeleted.failBody', { count: failedIds.length }),
            });
          }
        } else {
          await api.deleteMessage(ids[0] || visibleMessage.id);
          if (!isLatestMutation(intentKey, intentVersion) || !isLatestPerCopyMutation(message.id, resolution.version)) return;
          pendingDeleteTimers.current.delete(key);
          ids.forEach((id: string) => setCompletedDelete(id));
        }
      } catch {
        if (!isLatestMutation(intentKey, intentVersion) || !isLatestPerCopyMutation(message.id, resolution.version)) return;
        ids.forEach((id: string) => clearDeleteGuard(id));
        useStore.getState().restoreMessages([visibleMessage]);
        if (optimisticUnreadDelta > 0) incrementUnread(message.account_id, optimisticUnreadDelta);
        addNotification({
          type: 'error',
          title: ids.length > 1 ? t('messageList.bulkDeleted.failTitle') : t('messageList.deleted.failTitle'),
          body: ids.length > 1 ? t('messageList.bulkDeleted.failBody', { count: ids.length }) : t('messageList.deleted.failBody'),
        });
      }
    }, 4500);
    pendingDeleteTimers.current.set(key, { timer, message: visibleMessage, ids, resolution });
    addNotification({
      title: ids.length > 1 ? t('messageList.bulkDeleted.title', { count: ids.length }) : t('messageList.deleted.title'),
      body: ids.length > 1 ? t('messageList.bulkDeleted.body') : t('messageList.deleted.body'),
      undoDurationMs: 5000,
      onUndo: () => {
        const pending = pendingDeleteTimers.current.get(key);
        if (!pending) return;
        invalidatePerCopyMutation(message.id, pending.resolution.version);
        invalidateMutation(intentKey);
        clearTimeout(pending.timer);
        pendingDeleteTimers.current.delete(key);
        ids.forEach((id: string) => clearPendingDelete(id));
        useStore.getState().restoreMessages([visibleMessage]);
        if (optimisticUnreadDelta > 0) incrementUnread(message.account_id, optimisticUnreadDelta);
      },
    });
  }, [
    isThreadListRow, expandedThreadId, resolveMessagesForThreadAction,
    removeMessage, setExpandedThreadId, decrementUnread, incrementUnread,
    addNotification, t,
  ]);

  // Antispam helpers (v0.1).
  //
  // Strategy for both mark-as-spam and mark-as-ham:
  //   1. Optimistically remove the message(s) from the visible list and decrement
  //      unread counts — same pattern as scheduleDelete above.
  //   2. Show a toast with Undo (4.5s window). Undo restores the message locally
  //      and cancels the API call via a per-message timer.
  //   3. After the timer fires, call api.markSpam / api.markHam per id in parallel
  //      (Promise.allSettled). On any failure, restore the messages that failed
  //      and show an error toast.
  //
  // Bulk is handled by collecting `messages` from selectedIds if multiple are
  // selected; the caller (handleContextAction) decides which set to pass.

  const performSpamLabel = useCallback(async (messages: StoreMessageRow[], label: string) => {
    if (!messages.length) return;
    const ids = messages.map((m: StoreMessageRow) => m.id);
    const isBulk = ids.length > 1;

    // Optimistic local update: remove from view + drop unread badge.
    const unreadCount = messages.reduce((sum: number, m: StoreMessageRow) => sum + (m.is_read ? 0 : 1), 0);
    const accountId = messages[0].account_id;
    messages.forEach((m: StoreMessageRow) => removeMessage(m.id));
    if (unreadCount > 0) decrementUnread(accountId, unreadCount);

    // Folder-aware unread badge updates for the sidebar.
    //
    // For spam (move INTO the junk folder) we decrement whichever folder the
    // messages came from (typically INBOX, but possibly some other folder the
    // user is in). For ham (move OUT of junk into inbox) we decrement the
    // source folder (junk) and increment the destination folder (inbox).
    //
    // We aggregate by folder path because a bulk action may touch messages
    // from different folders in theory (the UI currently only selects from
    // one folder at a time, but the data model allows otherwise).
    const { adjustFolderUnread } = useStore.getState();
    const account = accounts.find(a => a.id === accountId);
    const spamDest = account?.folder_mappings?.spam;
    const inboxDest = account?.folder_mappings?.inbox || 'INBOX';
    const unreadBySource = new Map();
    const unreadByHamSource = new Map<string, number>(); // for ham: track source folder
    messages.forEach(m => {
      if (m.is_read) return;
      const src = m.folder;
      if (!src) return;
      if (label === 'spam') {
        unreadBySource.set(src, (unreadBySource.get(src) || 0) + 1);
      } else if (label === 'ham') {
        unreadByHamSource.set(src, (unreadByHamSource.get(src) || 0) + 1);
      }
    });
    if (label === 'spam') {
      // origin folder loses its unread messages; junk gains them
      for (const [src, n] of unreadBySource) adjustFolderUnread(accountId, src, -n);
      if (spamDest && unreadCount > 0) adjustFolderUnread(accountId, spamDest, +unreadCount);
    } else if (label === 'ham') {
      // junk loses them; inbox gains them
      for (const [src, n] of unreadByHamSource) adjustFolderUnread(accountId, src, -n);
      if (inboxDest && unreadCount > 0) adjustFolderUnread(accountId, inboxDest, +unreadCount);
    }

    // Per-id timer map so Undo can cancel any pending API call.
    const timers = new Map();
    let settled = false;
    const undo = () => {
      settled = true;
      timers.forEach(timer => clearTimeout(timer));
      timers.clear();
      // Restore the messages in their original position (re-sort by date).
      useStore.getState().restoreMessages(messages);
      if (unreadCount > 0) incrementUnread(accountId, unreadCount);
      // Reverse the folder badge adjustments so undo behaves like the move
      // never happened.
      if (label === 'spam') {
        for (const [src, n] of unreadBySource) adjustFolderUnread(accountId, src, +n);
        if (spamDest && unreadCount > 0) adjustFolderUnread(accountId, spamDest, -unreadCount);
      } else if (label === 'ham') {
        for (const [src, n] of unreadByHamSource) adjustFolderUnread(accountId, src, +n);
        if (inboxDest && unreadCount > 0) adjustFolderUnread(accountId, inboxDest, -unreadCount);
      }
    };

    // One bulk request per chunk instead of one HTTP request per message; the
    // server bounds the moves and trains the whole chunk in one transaction.
    const BULK_SPAM_CHUNK = 100;
    const performChunk = async (chunk: string[]): Promise<string[]> => {
      try {
        const result = await (label === 'spam' ? api.bulkMarkSpam(chunk) : api.bulkMarkHam(chunk)) as {
          failed?: Array<{ id: string }>;
        };
        return (result.failed ?? []).map(failure => failure.id);
      } catch (err) {
        console.error('Bulk spam action failed:', toAppError(err).message);
        return chunk;
      }
    };

    // The call fires 4.5s later; a logout in between must not let it update the
    // next session's UI (or leave the undo window acting on a reset store).
    const epochAtSchedule = useStore.getState().authEpoch;
    timers.set('__call__', setTimeout(async () => {
      if (settled) return;
      if (useStore.getState().authEpoch !== epochAtSchedule) return;
      timers.delete('__call__');
      const failed: string[] = [];
      for (let start = 0; start < ids.length; start += BULK_SPAM_CHUNK) {
        const chunkFailures = await performChunk(ids.slice(start, start + BULK_SPAM_CHUNK));
        // Undo restores everything itself; never restore or re-count a later chunk over it.
        if (settled) return;
        failed.push(...chunkFailures);
      }
      if (failed.length) {
        const failedMsgs = messages.filter(m => failed.includes(m.id));
        useStore.getState().restoreMessages(failedMsgs);
        const failedUnread = failedMsgs.reduce((sum: number, m: StoreMessageRow) => sum + (m.is_read ? 0 : 1), 0);
        if (failedUnread > 0) incrementUnread(accountId, failedUnread);
        const titleKey = label === 'spam' ? 'spam.failTitle' : 'spam.failHamTitle';
        const bodyKey = label === 'spam' ? 'spam.failBody' : 'spam.failHamBody';
        addNotification({
          type: 'error',
          title: t(titleKey),
          body: isBulk ? t('spam.failBodyBulk', { count: failed.length }) : t(bodyKey),
        });
      }
      // Safety net: after the IMAP move actually completes (or partially
      // fails), reconcile sidebar counts and folder badges with the server.
      // Even if our optimistic math was right, edge cases like the user
      // moving messages between two folders that share a parent, or a
      // concurrent IMAP IDLE update, can desync the local counters.
      refreshUnreadCounts();
      invalidateFoldersResource(accountId);
      foldersResource(accountId, { fresh: true }).catch(() => {});
    }, 4500));

    addNotification({
      title: label === 'spam'
        ? (isBulk ? t('spam.movedToSpamBulk', { count: ids.length }) : t('spam.movedToSpam'))
        : (isBulk ? t('spam.movedToInboxBulk', { count: ids.length }) : t('spam.movedToInbox')),
      body: messages[0].subject || t('common.noSubject'),
      onUndo: undo,
    });
  }, [removeMessage, decrementUnread, incrementUnread, addNotification, t, accounts]);

  // On page unload (refresh/close), fire pending deletes with keepalive:true so the
  // browser completes the request even after the page tears down. Clears the map so
  // the unmount cleanup below does not double-fire on normal navigation.
  useEffect(() => {
    const handleBeforeUnload = () => {
      pendingDeleteTimers.current.forEach(({ timer, message, ids }) => {
        clearTimeout(timer);
        const deleteIds: string[] = ids?.length ? ids : [message.id];
        try {
          if (deleteIds.length > 1) {
            fetch('/api/mail/messages/bulk-delete', {
              method: 'POST',
              credentials: 'include',
              headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MailFlow' },
              body: JSON.stringify({ ids: deleteIds }),
              keepalive: true,
            });
          } else {
            fetch(`/api/mail/messages/${deleteIds[0]}`, {
              method: 'DELETE',
              credentials: 'include',
              headers: { 'X-Requested-With': 'MailFlow' },
              keepalive: true,
            });
          }
        } catch { /* keepalive not supported — best effort */ }
      });
      pendingDeleteTimers.current.clear();
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, []);

  // On normal unmount (navigating away), immediately fire any pending deletes.
  // Navigating away during the 4.5s undo window should still delete the message —
  // cancelling the timer would silently leave it on the server.
  // (Page refresh is handled by the beforeunload listener above which clears the map first.)
  useEffect(() => () => {
    pendingDeleteTimers.current.forEach(({ timer, message, ids }) => {
      clearTimeout(timer);
      const deleteIds: string[] = ids?.length ? ids : [message.id];
      const deletePromise =
        deleteIds.length > 1
          ? api.bulkDelete(deleteIds)
          : api.deleteMessage(deleteIds[0]);
      deletePromise
        .then(result => {
          const actuallyDeleted = new Set(result?.deleted ?? deleteIds);
          deleteIds.forEach(id => (actuallyDeleted.has(id) ? setCompletedDelete(id) : clearDeleteGuard(id)));
        })
        .catch(() => { deleteIds.forEach((id: string) => clearDeleteGuard(id)); });
    });
  }, []);

  const handleDelete = (e: React.MouseEvent, message: ListMessage) => {
    e.stopPropagation();
    scheduleDelete(message);
  };

  // Mobile swipe action handlers (no event object needed)
  const handleSwipeDelete = useCallback((message: StoreMessageRow) => {
    scheduleDelete(message);
  }, [scheduleDelete]);

  const handleSwipeToggleRead = useCallback(async (message: StoreMessageRow) => {
    const unreadCount = Number(message.unread_count);
    const hasThreadUnreadCount = Number.isFinite(unreadCount);
    const isUnread = hasThreadUnreadCount ? unreadCount > 0 : !message.is_read;
    await setMessagesReadState(message, isUnread);
  }, [setMessagesReadState]);

  const handleSwipeArchive = useCallback(async (message: StoreMessageRow) => {
    const archiveMessage = archiveVisibleMessageRef.current;
    if (!archiveMessage) return;
    const threadRow = isThreadListRow(message);
    const threadId = message.thread_id || message.id;
    const activeFolder = selectedAccountId ? selectedFolder : 'INBOX';
    const threadGuard = threadRow
      ? threadDeleteGuardKey(threadId, activeFolder, selectedAccountId)
      : null;
    const guards = [message.id, threadGuard].filter(Boolean);
    const viewKey = archiveViewKeyRef.current;

    refreshRequest.invalidate();
    guards.forEach(setPendingDelete);
    advanceSelectionAfterRemoval(message.id);
    removeMessage(message.id);
    if (threadRow && expandedThreadId === threadId) setExpandedThreadId(null);
    const aggregateUnread = Number(message.unread_count);
    const optimisticUnread = threadRow && Number.isFinite(aggregateUnread)
      ? aggregateUnread
      : (message.is_read ? 0 : 1);
    if (optimisticUnread > 0) decrementUnread(message.account_id, optimisticUnread);
    const archiveAction = createUndoableCommit({
      delayMs: UNDO_COMMIT_DELAY_MS,
      commit: async () => {
        guards.forEach(clearDeleteGuard);
        await archiveMessage(message, { alreadyRemoved: true, viewKey });
      },
      undo: () => {
        guards.forEach(clearDeleteGuard);
        restoreMessagesIfViewCurrent(viewKey, archiveViewKeyRef, [message]);
        if (optimisticUnread > 0) incrementUnread(message.account_id, optimisticUnread);
      },
    });
    addNotification({
      title: t('messageList.bulkArchived.title', { count: 1 }),
      body: message.subject || '',
      onUndo: archiveAction.undo,
    });
  }, [
    isThreadListRow, selectedAccountId, selectedFolder, expandedThreadId,
    removeMessage, setExpandedThreadId, decrementUnread, incrementUnread,
    addNotification, t, refreshRequest,
  ]);

  const handleSwipeStar = useCallback((message: StoreMessageRow) => {
    setMessagesStarredState(message, !message.is_starred);
  }, [setMessagesStarredState]);

  const handleSwipeReply = useCallback((message: ListMessage, replyAll = false) => {
    // List, menu and swipe entry points intentionally use the same helper as
    // the single reader and Conversation Reader. It carries the physical row
    // identity to /send; RFC headers remain only a compatibility hint.
    void openReplyFromMessage(message, {
      accounts,
      openCompose,
      getMessageBody: api.getMessageBody,
      replyAll,
    });
  }, [accounts, openCompose]);
  
  const runSwipeAction = useCallback((action: string, message: StoreMessageRow) => {
    switch (action) {
      case 'archive':
        handleSwipeArchive(message);
        break;
      case 'delete':
        handleSwipeDelete(message);
        break;
      case 'star':
        handleSwipeStar(message);
        break;
      case 'markRead':
        handleSwipeToggleRead(message);
        break;
      case 'reply':
        handleSwipeReply(message, false);
        break;
      case 'replyAll':
        handleSwipeReply(message, true);
        break;
      default:
        break;
    }
  }, [handleSwipeArchive, handleSwipeDelete, handleSwipeReply, handleSwipeStar, handleSwipeToggleRead]);

  // ── Bulk selection helpers ───────────────────────────────────
  const toggleSelect = useCallback((id: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  }, []);

  const selectAll = useCallback((msgs: StoreMessageRow[]) => {
    setSelectedIds(new Set(msgs.map(m => m.id)));
  }, []);

  const clearSelection = useCallback(() => {
    setSelectedIds(new Set());
    setSelectionModeActive(false);
    setShowFolderPicker(false);
    lastSelectIdxRef.current = -1;
  }, []);

  // Derived from store — must be declared before callbacks that use it in dependency arrays
  const displayMessages: StoreMessageRow[] = searchQuery.trim() ? searchResults : messages;

  // Folder search results — shown at the top when searching with a plain query
  // (no special operator prefixes like from:, to:, subject:, has:, is:)
  const folderSearchResults = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return [];
    if (/(?:^|\s)-?(?:from|to|subject|has|is|cc|bcc|in|after|before):/.test(q)) return [];
    const results: Array<{ accountId: string; accountName: string; path: string; name?: string | null; [key: string]: unknown }> = [];
    for (const [accountId, folderList] of Object.entries(folders)) {
      if (!Array.isArray(folderList)) continue;
      const account = accounts.find(a => a.id === accountId);
      for (const folder of folderList) {
        const name = `${folderLabel(folder, t, account?.folder_mappings)} ${folder.path}`.toLowerCase();
        const path = (folder.path || '').toLowerCase();
        if (name.includes(q) || path.includes(q)) {
          results.push({ ...folder, accountId, accountName: account?.name || account?.email_address || '' });
        }
      }
    }
    return results;
  }, [searchQuery, folders, accounts, t]);
  // Keep scRef in sync so scheduleDelete can read displayMessages without a stale closure
  scRef.current.displayMessages = displayMessages;

  // Arrow-key navigation: intercepts ArrowDown/ArrowUp when the list container has focus.
  const handleListKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); shortcutBus.emit('nextMessage'); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); shortcutBus.emit('prevMessage'); }
  }, []);

  // Called when the avatar is clicked: enters selection mode and selects that message
  const handleAvatarClick = useCallback((id: string) => {
    const idx = displayMessages.findIndex(m => m.id === id);
    lastSelectIdxRef.current = idx;
    setSelectionModeActive(true);
    setSelectedIds(prev => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  }, [displayMessages]);

  // Called for normal (non-shift) row checkbox toggles — tracks anchor for range select
  const handleRowToggleSelect = useCallback((id: string) => {
    const idx = displayMessages.findIndex(m => m.id === id);
    lastSelectIdxRef.current = idx;
    setSelectedIds(prev => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  }, [displayMessages]);

  // Called on shift-click: selects all rows between anchor and current index
  const handleRangeSelect = useCallback((id: string) => {
    const msgs = displayMessages;
    const clickedIdx = msgs.findIndex(m => m.id === id);
    if (clickedIdx === -1) return;
    const anchor = lastSelectIdxRef.current >= 0 ? lastSelectIdxRef.current : clickedIdx;
    const lo = Math.min(anchor, clickedIdx);
    const hi = Math.max(anchor, clickedIdx);
    setSelectedIds(prev => {
      const next = new Set(prev);
      for (let i = lo; i <= hi; i++) next.add(msgs[i].id);
      return next;
    });
    lastSelectIdxRef.current = clickedIdx;
  }, [displayMessages]);

  const handleBulkDelete = useCallback(async (ids: string[], msgs: StoreMessageRow[]) => {
    const key = `bulk:${ids[0]}`;
    // Selected thread rows delete the whole conversation, matching the
    // single-row delete path — without this only each thread's visible
    // (newest) message was deleted and the rest of the thread survived.
    let deleteIds = ids;
    const targetsByRow = new Map<string, Map<string, ListMessage>>(msgs.map(msg => [msg.id, new Map([[String(msg.id), msg]])]));
    try {
      const resolved = await Promise.all(msgs.map(m => resolveMessagesForThreadAction(m)));
      resolved.forEach((thread, index) => {
        thread.forEach(message => message?.id && targetsByRow.get(msgs[index].id)?.set(String(message.id), message));
      });
      deleteIds = [...new Set([...ids, ...resolved.flat().map(m => m?.id).filter(Boolean)])];
    } catch (err) {
      console.error('Failed to load thread for bulk delete:', toAppError(err).message);
    }
    const searchOffsetBeforeRemoval = searchFetchedOffsetRef.current;
    const shouldPrefetchSearch = Boolean(useStore.getState().searchQuery.trim() && searchHasMore);
    deleteIds.forEach(id => setPendingDelete(id));
    ids.forEach(id => removeMessage(id));
    if (shouldPrefetchSearch) {
      prefetchSearchAfterRemoval(searchOffsetBeforeRemoval);
    }
    msgs.forEach(msg => {
      const delta = bulkUnreadDelta(msg);
      if (delta > 0) decrementUnread(msg.account_id, delta);
    });
    setSelectedIds(new Set());
    setSelectionModeActive(false);
    setShowFolderPicker(false);
    let undone = false;
    const timer = setTimeout(async () => {
      pendingDeleteTimers.current.delete(key);
      if (undone) return;
      const chunks: string[][] = [];
      for (let i = 0; i < deleteIds.length; i += 500) chunks.push(deleteIds.slice(i, i + 500));
      const results = await Promise.allSettled(chunks.map(chunk => api.bulkDelete(chunk)));
      results
        .filter(r => r.status === 'rejected')
        .forEach(r => console.error('Bulk delete failed:', r.reason?.message));
      const deleted = results
        .filter(r => r.status === 'fulfilled')
        .flatMap(r => r.value.deleted ?? []);
      const deletedSet = new Set(deleted);
      deleteIds.forEach(id => (deletedSet.has(id) ? setCompletedDelete(id) : clearDeleteGuard(id)));
      const failedIds = deleteIds.filter(id => !deletedSet.has(id));
      if (failedIds.length > 0) {
        const failedSet = new Set(failedIds);
        const failedMsgs = msgs.map(msg => failedBulkRow(msg, targetsByRow.get(msg.id) || new Map(), failedSet))
          .filter(msg => [...(targetsByRow.get(msg.id) || new Map()).keys()].some(id => failedSet.has(id)));
        useStore.getState().restoreMessages(failedMsgs);
        failedMsgs.forEach(msg => {
          setThreadMessages(msg.thread_id || msg.id, failedBulkTargets(targetsByRow.get(msg.id) || new Map(), failedSet));
          useStore.getState().updateMessage(msg.id, msg);
          const delta = bulkUnreadDelta(msg);
          if (delta > 0) incrementUnread(msg.account_id, delta);
        });
        addNotification({ type: 'error', title: t('messageList.bulkDeleted.failTitle'), body: t('messageList.bulkDeleted.failBody', { count: failedIds.length }) });
      }
      if (useStore.getState().searchQuery.trim()) {
        setSearchReloadToken(token => token + 1);
      }
    }, 4500);
    pendingDeleteTimers.current.set(key, { timer, message: msgs[0], ids: deleteIds });
    addNotification({
      title: t('messageList.bulkDeleted.title', { count: deleteIds.length }),
      body: t('messageList.bulkDeleted.body'),
      onUndo: () => {
        undone = true;
        clearTimeout(timer);
        pendingDeleteTimers.current.delete(key);
        deleteIds.forEach(id => clearPendingDelete(id));
        useStore.getState().restoreMessages(msgs);
        msgs.forEach(msg => {
          const delta = bulkUnreadDelta(msg);
          if (delta > 0) incrementUnread(msg.account_id, delta);
        });
      },
    });
  }, [searchHasMore, removeMessage, prefetchSearchAfterRemoval, resolveMessagesForThreadAction, decrementUnread, incrementUnread, addNotification, setThreadMessages, t]);

  const handleBulkMove = useCallback(async (ids: string[], msgs: ListMessage[], folder: string) => {
    // Selected thread rows move the whole conversation. A folder path is
    // account-specific, so scope each thread's expansion to its row's own
    // account — the server would just skip (and previously silently drop)
    // another account's copies from a folder that doesn't exist there.
    let moveIds = ids;
    const targetsByRow = new Map<string, Map<string, ListMessage>>(msgs.map(msg => [msg.id, new Map([[String(msg.id), msg]])]));
    try {
      const resolved = await Promise.all(msgs.map(async (m: StoreMessageRow) => {
        const thread = await resolveMessagesForThreadAction(m);
        const targets = thread.filter(tm => tm?.account_id === m.account_id);
        targets.forEach(message => message?.id && targetsByRow.get(m.id)?.set(String(message.id), message));
        return targets;
      }));
      moveIds = [...new Set([...ids, ...resolved.flat().map(m => m?.id).filter(Boolean)])];
    } catch (err) {
      console.error('Failed to load thread for bulk move:', toAppError(err).message);
    }
    ids.forEach(id => removeMessage(id));
    msgs.forEach(msg => {
      const delta = bulkUnreadDelta(msg);
      if (delta > 0) decrementUnread(msg.account_id, delta);
    });
    setSelectedIds(new Set());
    setSelectionModeActive(false);
    setShowFolderPicker(false);
    let undone = false;
    const timer = setTimeout(async () => {
      if (undone) return;
      try {
        const result = await api.bulkMove(moveIds, folder);
        const movedSet = new Set(result.moved ?? []);
        const failedCount = moveIds.filter(id => !movedSet.has(id)).length;
        if (failedCount > 0) {
          const failedIds = new Set(moveIds.filter(id => !movedSet.has(id)));
          const failedMsgs = msgs.map(msg => failedBulkRow(msg, targetsByRow.get(msg.id) || new Map(), failedIds))
            .filter(msg => [...(targetsByRow.get(msg.id) || new Map()).keys()].some(id => failedIds.has(id)));
          if (failedMsgs.length > 0) {
            useStore.getState().restoreMessages(failedMsgs);
            failedMsgs.forEach(msg => {
              setThreadMessages(msg.thread_id || msg.id, failedBulkTargets(targetsByRow.get(msg.id) || new Map(), failedIds));
              useStore.getState().updateMessage(msg.id, msg);
            });
          }
          failedMsgs.forEach(msg => {
            const delta = bulkUnreadDelta(msg);
            if (delta > 0) incrementUnread(msg.account_id, delta);
          });
          addNotification({ title: t('messageList.bulkMoved.failTitle'), body: t('messageList.bulkMoved.failBody', { count: failedCount }) });
        } else if (msgs[0]?.account_id) {
          useStore.getState().recordRecentFolder({ accountId: msgs[0].account_id, path: folder });
        }
      } catch (err) {
        console.error('Bulk move failed:', err);
        useStore.getState().restoreMessages(msgs);
        msgs.forEach(msg => {
          const delta = bulkUnreadDelta(msg);
          if (delta > 0) incrementUnread(msg.account_id, delta);
        });
        addNotification({ title: t('messageList.bulkMoved.failTitle'), body: t('messageList.bulkMoved.failBody', { count: moveIds.length }) });
      }
    }, 4500);
    addNotification({
      title: t('messageList.bulkMoved.title', { count: moveIds.length }),
      body: folder,
      onUndo: () => {
        undone = true;
        clearTimeout(timer);
        useStore.getState().restoreMessages(msgs);
        msgs.forEach(msg => {
          const delta = bulkUnreadDelta(msg);
          if (delta > 0) incrementUnread(msg.account_id, delta);
        });
      },
    });
  }, [removeMessage, decrementUnread, incrementUnread, resolveMessagesForThreadAction, addNotification, setThreadMessages, t]);

  const handleRowMove = useCallback((e: React.MouseEvent, msg: StoreMessageRow) => {
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    setContextMenu({ x: rect.left, y: rect.bottom + 4, message: msg, defaultMoveView: true });
  }, []);

  const handleRowDragStart = useCallback((e: React.DragEvent, message: StoreMessageRow) => {
    const { selectedIds } = scRef.current;
    const isMulti = selectedIds.size > 1 && selectedIds.has(message.id);
    const payload = isMulti
      ? { messageIds: [...selectedIds], accountId: message.account_id }
      : { messageId: message.id, accountId: message.account_id };
    e.dataTransfer.setData('application/x-mailflow-message', JSON.stringify(payload));
    e.dataTransfer.effectAllowed = 'move';
  }, []);

  const handleBulkArchive = useCallback((ids: string[], msgs: StoreMessageRow[]) => {
    const activeFolder = selectedAccountId ? selectedFolder : 'INBOX';
    const threadGuardsByRow = new Map<string, string>(
      msgs
        .filter(message => isThreadListRow(message))
        .map((message: StoreMessageRow): [string, string | null] => [
          message.id,
          threadDeleteGuardKey(message.thread_id || message.id, activeFolder, selectedAccountId),
        ])
        .filter((entry): entry is [string, string] => Boolean(entry[1])),
    );
    const initialGuards = [...new Set([...ids, ...threadGuardsByRow.values()])];
    const viewKey = archiveViewKeyRef.current;

    refreshRequest.invalidate();
    initialGuards.forEach(setPendingDelete);
    removeMessages(ids);
    let unreadByAccount = new Map();
    msgs.forEach((message: StoreMessageRow) => {
      const aggregateUnread = Number(message.unread_count);
      const count = isThreadListRow(message) && Number.isFinite(aggregateUnread)
        ? aggregateUnread
        : (message.is_read ? 0 : 1);
      if (count <= 0) return;
      decrementUnread(message.account_id, count);
      unreadByAccount.set(message.account_id, (unreadByAccount.get(message.account_id) || 0) + count);
    });
    setSelectedIds(new Set());
    setSelectionModeActive(false);
    setShowFolderPicker(false);
    const archiveAction = createUndoableCommit({
      delayMs: UNDO_COMMIT_DELAY_MS,
      commit: async () => {
        let groups: ArchiveRowGroup[];
        let targets: StoreMessageRow[] = [];
        try {
          groups = (await archiveTargetGroupsForRows(
            msgs,
            (message: StoreMessageRow) => resolveMessagesForThreadAction(message, { forceRefresh: true }),
            activeFolder,
            isThreadListRow,
            selectedAccountId,
          )).filter(isArchiveRowGroup);
          const seen = new Set();
          targets = groups.flatMap(group => group.targets).filter((target) => {
            if (!target?.id || seen.has(target.id)) return false;
            seen.add(target.id);
            return true;
          });
          const archiveIds = targets.map(target => target.id);
          archiveIds.forEach(setPendingDelete);

          const resolvedUnreadByAccount = unreadCountsByAccount(targets);
          const accountIds = new Set([...unreadByAccount.keys(), ...resolvedUnreadByAccount.keys()]);
          accountIds.forEach((accountId) => {
            const correction = (resolvedUnreadByAccount.get(accountId) || 0) - (unreadByAccount.get(accountId) || 0);
            if (correction > 0) decrementUnread(accountId, correction);
            else if (correction < 0) incrementUnread(accountId, -correction);
          });
          unreadByAccount = resolvedUnreadByAccount;

          groups.forEach(({ row }) => {
            if (isThreadListRow(row)) invalidateThreadCache(row.thread_id || row.id);
          });

          const result = await archiveInChunks(archiveIds, api.bulkArchive);
          if (result.error) console.error('Bulk archive chunk failed:', result.error);
          const archivedSet = new Set(result.archived);
          archiveIds.forEach(id => (archivedSet.has(id) ? setCompletedDelete(id) : clearDeleteGuard(id)));
          ids.filter(id => !seen.has(id)).forEach(clearDeleteGuard);
          groups.forEach(({ row, targets: groupTargets }) => {
            const threadGuard = threadGuardsByRow.get(row.id);
            if (!threadGuard) return;
            if (groupTargets.every(target => archivedSet.has(target.id))) setCompletedDelete(threadGuard);
            else clearDeleteGuard(threadGuard);
          });

          const failedTargets = targets.filter(target => !archivedSet.has(target.id));
          if (failedTargets.length > 0) {
            const failedVisibleRows = groups
              .filter(({ row, targets: groupTargets }) => (
                !archivedSet.has(row.id) && groupTargets.some(target => !archivedSet.has(target.id))
              ))
              .map(({ row }) => row);
            if (failedVisibleRows.length > 0) restoreMessagesIfViewCurrent(viewKey, archiveViewKeyRef, failedVisibleRows);
            unreadCountsByAccount(failedTargets).forEach((count, accountId) => incrementUnread(accountId, count));
            window.dispatchEvent(new Event('inboxora:refresh'));
            if (!result.error && result.noArchiveFolder.length) {
              addNotification({ title: t('messageList.bulkArchived.noFolderTitle'), body: t('messageList.bulkArchived.noFolderBody') });
            } else {
              addNotification({ title: t('messageList.bulkArchived.failTitle'), body: t('messageList.bulkArchived.failBody', { count: failedTargets.length }) });
            }
          }
        } catch (err) {
          console.error('Bulk archive failed:', err);
          const targetIds = targets?.map(target => target.id) || [];
          [...new Set([...initialGuards, ...targetIds])].forEach(clearDeleteGuard);
          restoreMessagesIfViewCurrent(viewKey, archiveViewKeyRef, msgs);
          unreadByAccount.forEach((count, accountId) => incrementUnread(accountId, count));
          addNotification({ title: t('messageList.bulkArchived.failTitle'), body: t('messageList.bulkArchived.failBody', { count: targets?.length || ids.length }) });
        }
      },
      undo: () => {
        initialGuards.forEach(clearDeleteGuard);
        restoreMessagesIfViewCurrent(viewKey, archiveViewKeyRef, msgs);
        unreadByAccount.forEach((count, accountId) => incrementUnread(accountId, count));
      },
    });
    addNotification({
      title: t('messageList.bulkArchived.title', { count: ids.length }),
      body: t('messageList.bulkArchived.body'),
      onUndo: archiveAction.undo,
    });
  }, [
    selectedAccountId, selectedFolder, isThreadListRow, resolveMessagesForThreadAction,
    removeMessages, decrementUnread, incrementUnread, invalidateThreadCache,
    addNotification, t, refreshRequest,
  ]);

  const archiveVisibleMessage = useCallback(async (message: StoreMessageRow, {
    alreadyRemoved = false,
    viewKey: actionViewKey = archiveViewKeyRef.current,
    onResolution,
    intentKey = destructiveMutationKey(message),
    intentVersion = null,
  }: {
    alreadyRemoved?: boolean;
    viewKey?: string | null;
    onResolution?: (version: string | number) => void;
    intentKey?: string;
    intentVersion?: number | null;
  } = {}) => {
    const threadRow = isThreadListRow(message);
    const threadId = message.thread_id || message.id;
    const activeFolder = selectedAccountId ? selectedFolder : 'INBOX';
    const threadGuard = threadRow
      ? threadDeleteGuardKey(threadId, activeFolder, selectedAccountId)
      : null;
    const initialGuards = [message.id, threadGuard].filter(Boolean);
    const viewKey = actionViewKey;

    refreshRequest.invalidate();
    initialGuards.forEach(setPendingDelete);
    if (!alreadyRemoved) {
      advanceSelectionAfterRemoval(message.id, true);
      removeMessage(message.id);
      if (threadRow && expandedThreadId === threadId) setExpandedThreadId(null);
    }

    const aggregateUnread = Number(message.unread_count);
    const optimisticUnread = threadRow && Number.isFinite(aggregateUnread)
      ? aggregateUnread
      : (message.is_read ? 0 : 1);
    let unreadByAccount = new Map();
    if (!alreadyRemoved && optimisticUnread > 0) decrementUnread(message.account_id, optimisticUnread);
    if (optimisticUnread > 0) unreadByAccount.set(message.account_id, optimisticUnread);

    let targets;
    const archiveResolution = queuePerCopyMutation(message.id, 'destructive', () => (
      resolveMessagesForThreadAction(message, { forceRefresh: true })
    ));
    onResolution?.(archiveResolution.version);
    try {
      if (intentVersion !== null && !isLatestMutation(intentKey, intentVersion)) return;
      const resolved = await archiveResolution.promise;
      if ((intentVersion !== null && !isLatestMutation(intentKey, intentVersion))
        || !isLatestPerCopyMutation(message.id, archiveResolution.version)) return;
      targets = archiveTargetsForFolder(message, resolved, activeFolder, threadRow, selectedAccountId);

      const resolvedUnreadByAccount = unreadCountsByAccount(targets);
      const accounts = new Set([...unreadByAccount.keys(), ...resolvedUnreadByAccount.keys()]);
      accounts.forEach((accountId) => {
        const correction = (resolvedUnreadByAccount.get(accountId) || 0) - (unreadByAccount.get(accountId) || 0);
        if (correction > 0) decrementUnread(accountId, correction);
        else if (correction < 0) incrementUnread(accountId, -correction);
      });
      unreadByAccount = resolvedUnreadByAccount;
    } catch (err) {
      if ((intentVersion !== null && !isLatestMutation(intentKey, intentVersion))
        || !isLatestPerCopyMutation(message.id, archiveResolution.version)) return;
      initialGuards.forEach(clearDeleteGuard);
      restoreMessagesIfViewCurrent(viewKey, archiveViewKeyRef, [message]);
      unreadByAccount.forEach((count, accountId) => incrementUnread(accountId, count));
      addNotification({ title: t('messageList.bulkArchived.failTitle'), body: t('messageList.bulkArchived.failBody', { count: 1 }) });
      console.error('Failed to load thread for archive:', toAppError(err).message);
      return;
    }

    const ids = targets.map(target => target.id);
    ids.forEach(setPendingDelete);
    try {
      const result = await archiveInChunks(ids, api.bulkArchive);
      if ((intentVersion !== null && !isLatestMutation(intentKey, intentVersion))
        || !isLatestPerCopyMutation(message.id, archiveResolution.version)) return;
      if (result.error) console.error('Archive chunk failed:', result.error);
      const archived = new Set(result.archived);
      ids.forEach(id => (archived.has(id) ? setCompletedDelete(id) : clearDeleteGuard(id)));
      if (!archived.has(message.id)) clearDeleteGuard(message.id);

      const failed = targets.filter(target => !archived.has(target.id));
      if (threadRow) invalidateThreadCache(threadId);
      if (failed.length === 0) {
        if (threadGuard) setCompletedDelete(threadGuard);
        return;
      }

      if (threadGuard) clearDeleteGuard(threadGuard);
      unreadCountsByAccount(failed).forEach((count, accountId) => incrementUnread(accountId, count));
      if (!archived.has(message.id)) {
        restoreMessagesIfViewCurrent(viewKey, archiveViewKeyRef, [message]);
      }
      window.dispatchEvent(new Event('inboxora:refresh'));
      const noArchiveFolder = !result.error && result.noArchiveFolder.length > 0;
      addNotification({
        title: t(noArchiveFolder ? 'messageList.noArchiveFolder.title' : 'messageList.bulkArchived.failTitle'),
        body: t(noArchiveFolder ? 'messageList.noArchiveFolder.body' : 'messageList.bulkArchived.failBody', { count: failed.length }),
      });
    } catch (err) {
      if (intentVersion !== null && !isLatestMutation(intentKey, intentVersion)) return;
      [...initialGuards, ...ids].forEach(clearDeleteGuard);
      restoreMessagesIfViewCurrent(viewKey, archiveViewKeyRef, [message]);
      unreadByAccount.forEach((count, accountId) => incrementUnread(accountId, count));
      addNotification({ title: t('messageList.bulkArchived.failTitle'), body: t('messageList.bulkArchived.failBody', { count: ids.length }) });
      console.error('Archive failed:', toAppError(err).message);
    }
  }, [
    isThreadListRow, selectedAccountId, selectedFolder, expandedThreadId,
    resolveMessagesForThreadAction, removeMessage, setExpandedThreadId,
    decrementUnread, incrementUnread, invalidateThreadCache, addNotification, t, refreshRequest,
  ]);

  const handleBulkMarkRead = useCallback(async (ids: string[], msgs: StoreMessageRow[]) => {
    const selected = new Set(ids);
    const rows = msgs.filter(message => selected.has(message.id));
    const markAsRead = rows.some(message => !message.is_read || Number(message.unread_count) > 0);
    setSelectedIds(new Set());
    setSelectionModeActive(false);
    // Resolve each selected conversation into its physical members using the same
    // intent fencing and per-item settlement as an explicit whole-thread action.
    await Promise.all(rows.map(message => setMessagesReadState(message, markAsRead)));
  }, [setMessagesReadState]);

  const autoMarkReadTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(autoMarkReadTimerRef.current), []);

  // Keep refs to bulk handlers so the shortcut effect (registered once) is never stale
  const bulkDeleteRef    = useRef(handleBulkDelete);
  const bulkArchiveRef   = useRef(handleBulkArchive);
  const scheduleDeleteRef = useRef(scheduleDelete);
  const handleContextActionRef = useRef<((action: string, message: StoreMessageRow, data?: string) => Promise<void>) | null>(null); // assigned below, once handleContextAction is defined
  useEffect(() => { bulkDeleteRef.current    = handleBulkDelete;  }, [handleBulkDelete]);
  useEffect(() => { bulkArchiveRef.current   = handleBulkArchive; }, [handleBulkArchive]);
  useEffect(() => { setMessagesReadStateRef.current = setMessagesReadState; }, [setMessagesReadState]);
  useEffect(() => { archiveVisibleMessageRef.current = archiveVisibleMessage; }, [archiveVisibleMessage]);
  useEffect(() => { scheduleDeleteRef.current = scheduleDelete;   }, [scheduleDelete]);

  // Subscribe to keyboard shortcut actions that belong to the message list.
  // Registered once ([] deps); all live state is read through scRef/bulkDeleteRef/bulkArchiveRef.
  useEffect(() => {
    const getState = () => useStore.getState();

    const markRead = (msg: StoreMessageRow) => {
      const cachedCopy = getState().threadMessages[msg.thread_id || msg.id]?.find(copy => copy.id === msg.id && copy.account_id === msg.account_id);
      const physicalRead = cachedCopy?.is_read ?? (typeof msg.physical_is_read === 'boolean' ? msg.physical_is_read : msg.is_read);
      if (physicalRead) return;
      const { markReadBehavior, markReadDelay } = getState();
      if (markReadBehavior === 'manual') return;
      clearTimeout(autoMarkReadTimerRef.current);
      autoMarkReadTimerRef.current = undefined;
      const isCurrentScope = captureThreadScope();
      const readVersion = currentReadStateMutationVersion(msg.id);
      const doMarkRead = () => {
        if (!isCurrentScope() || getState().selectedMessageId !== msg.id || pendingReadState(msg.id) !== undefined
          || currentReadStateMutationVersion(msg.id) !== readVersion) return;
        void setMessagesReadStateRef.current?.({ ...msg, is_read: Boolean(physicalRead), _normalizedSingleton: true }, true);
      };
      if (markReadBehavior === 'delay') {
        autoMarkReadTimerRef.current = setTimeout(doMarkRead, (markReadDelay || 1) * 1000);
      } else {
        doMarkRead();
      }
    };

    const onNext = () => {
      const { messages, searchResults, searchQuery, selectedMessageId, setSelectedMessage } = getState();
      const pool = searchQuery.trim() ? searchResults : messages;
      if (!pool.length) return;
      const idx = pool.findIndex(m => m.id === selectedMessageId);
      const next = pool[idx + 1] ?? pool[0];
      setSelectedMessage(next.id);
      markRead(next);
    };

    const onPrev = () => {
      const { messages, searchResults, searchQuery, selectedMessageId, setSelectedMessage } = getState();
      const pool = searchQuery.trim() ? searchResults : messages;
      if (!pool.length) return;
      const idx = pool.findIndex(m => m.id === selectedMessageId);
      const prev = idx <= 0 ? pool[pool.length - 1] : pool[idx - 1];
      setSelectedMessage(prev.id);
      markRead(prev);
    };

    const onOpen = () => {
      const { messages, selectedMessageId, setSelectedMessage } = getState();
      if (selectedMessageId || !messages.length) return;
      setSelectedMessage(messages[0].id);
    };

    const onSelect = () => {
      const { selectedMessageId } = getState();
      if (!selectedMessageId) return;
      scRef.current.setSelectedIds(prev => {
        const next = new Set(prev);
        if (next.has(selectedMessageId)) next.delete(selectedMessageId);
        else next.add(selectedMessageId);
        return next;
      });
    };

    const onArchive = () => {
      const { messages, searchResults, searchQuery, selectedMessageId, threadMessages } = getState();
      const pool = searchQuery.trim() ? searchResults : messages;
      const ids = [...scRef.current.selectedIds];
      if (ids.length > 0) {
        const msgs = pool.filter(m => ids.includes(m.id));
        bulkArchiveRef.current(ids, msgs);
      } else if (selectedMessageId) {
        const msg = findVisibleArchiveMessage(pool, selectedMessageId, threadMessages);
        if (!isStoreMessageRow(msg)) return;
        const archiveVisible = archiveVisibleMessageRef.current;
        if (!archiveVisible) return;
        archiveVisible(msg);
      }
    };

    const onDelete = () => {
      const { messages, searchResults, searchQuery, selectedMessageId } = getState();
      const pool = searchQuery.trim() ? searchResults : messages;
      const ids = [...scRef.current.selectedIds];
      if (ids.length > 0) {
        const msgs = pool.filter(m => ids.includes(m.id));
        bulkDeleteRef.current(ids, msgs);
      } else if (selectedMessageId) {
        const msg = pool.find(m => m.id === selectedMessageId);
        if (!msg) return;
        scheduleDeleteRef.current(msg);
      }
    };

    const onToggleRead = () => {
      const { messages, selectedMessageId } = getState();
      if (!selectedMessageId) return;
      const msg = messages.find(m => m.id === selectedMessageId);
      if (!msg) return;
      setMessagesReadStateRef.current?.(msg, !msg.is_read);
    };

    const onFocusSearch = () => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    };

    // (GTD classify keys t/w/d are handled by the GTD plugin's runtime, not here.)
    shortcutBus.on('nextMessage',   onNext);
    shortcutBus.on('prevMessage',   onPrev);
    shortcutBus.on('openMessage',   onOpen);
    shortcutBus.on('selectMessage', onSelect);
    shortcutBus.on('archive',       onArchive);
    shortcutBus.on('delete',        onDelete);
    shortcutBus.on('toggleRead',    onToggleRead);
    shortcutBus.on('focusSearch',   onFocusSearch);

    return () => {
      shortcutBus.off('nextMessage',   onNext);
      shortcutBus.off('prevMessage',   onPrev);
      shortcutBus.off('openMessage',   onOpen);
      shortcutBus.off('selectMessage', onSelect);
      shortcutBus.off('archive',       onArchive);
      shortcutBus.off('delete',        onDelete);
      shortcutBus.off('toggleRead',    onToggleRead);
      shortcutBus.off('focusSearch',   onFocusSearch);
    };
  }, [captureThreadScope]);

  const handleOpenFolderPicker = useCallback(async (selectedMsgs: StoreMessageRow[]) => {
    if (showFolderPicker) { setShowFolderPicker(false); return; }
    const accountIds = [...new Set(selectedMsgs.map(m => m.account_id))];
    const [targetAccountId] = accountIds;
    if (accountIds.length !== 1 || !targetAccountId) return;
    setShowFolderPicker(true);
    setPickerLoading(true);
    try {
      const data = await foldersResource(targetAccountId);
      setPickerFolders(Array.isArray(data) ? data : []);
    } catch (err) {
      console.error('Failed to load folders:', err);
    } finally {
      setPickerLoading(false);
    }
  }, [showFolderPicker]);
  // ─────────────────────────────────────────────────────────────

  const handleContextAction = async (action: string, message: StoreMessageRow, data: string | undefined = undefined) => {
    switch (action) {
      case 'open':
        handleSelect(message);
        break;
      case 'openWindow':
        handleOpenInWindow(message);
        break;
      case 'markRead': {
        const uc = parseInt(String(message.unread_count));
        const threadUnread = Number.isFinite(uc) && uc > 0;
        if (!message.is_read || threadUnread) {
          await setMessagesReadState(message, true);
        }
        break;
      }
      case 'markUnread': {
        const uc = parseInt(String(message.unread_count));
        const needsMarkUnread = message.is_read || (Number.isFinite(uc) && uc === 0);
        if (needsMarkUnread) {
          await setMessagesReadState(message, false);
        }
        break;
      }
      case 'toggleStar': {
        const newVal = !message.is_starred;
        await setMessagesStarredState(message, newVal);
        break;
      }
      case 'reply':
      case 'replyAll':
        await openReplyFromMessage(message, {
          accounts,
          openCompose,
          getMessageBody: api.getMessageBody,
          replyAll: action === 'replyAll',
        });
        break;
      case 'forward':
        await openForwardFromMessage(message, {
          openCompose,
          getMessageBody: api.getMessageBody,
        });
        break;
      case 'bulkSelect':
        setSelectedIds(new Set([message.id]));
        break;
      case 'archive': {
        const archived = message;
        const archiveMessage = archiveVisibleMessageRef.current;
        if (!archiveMessage) break;
        const threadRow = isThreadListRow(archived);
        const threadId = archived.thread_id || archived.id;
        const activeFolder = selectedAccountId ? selectedFolder : 'INBOX';
        const threadGuard = threadRow
          ? threadDeleteGuardKey(threadId, activeFolder, selectedAccountId)
          : null;
        const intentKey = destructiveMutationKey(archived);
        const intentVersion = beginMutation(intentKey);
        const guards = [archived.id, threadGuard].filter(Boolean);
        const viewKey = archiveViewKeyRef.current;

        refreshRequest.invalidate();
        guards.forEach(setPendingDelete);
        advanceSelectionAfterRemoval(archived.id);
        removeMessage(archived.id);
        if (threadRow && expandedThreadId === threadId) setExpandedThreadId(null);
        const aggregateUnread = Number.parseInt(String(archived.unread_count), 10);
        const optimisticUnread = threadRow && Number.isFinite(aggregateUnread)
          ? aggregateUnread
          : (archived.is_read ? 0 : 1);
        if (optimisticUnread > 0) decrementUnread(archived.account_id, optimisticUnread);
        let archiveResolutionVersion: string | number | undefined;
        const archiveAction = createUndoableCommit({
          delayMs: UNDO_COMMIT_DELAY_MS,
          allowUndoWhileCommitting: true,
          commit: async () => {
            guards.forEach(clearDeleteGuard);
            await archiveMessage(archived, {
              alreadyRemoved: true,
              viewKey,
              intentKey,
              intentVersion,
              onResolution: (version: string | number) => { archiveResolutionVersion = version; },
            });
          },
          undo: () => {
            if (archiveResolutionVersion !== undefined) {
              invalidatePerCopyMutation(archived.id, 'destructive', archiveResolutionVersion);
            }
            invalidateMutation(intentKey);
            guards.forEach(clearDeleteGuard);
            restoreMessagesIfViewCurrent(viewKey, archiveViewKeyRef, [archived]);
            if (optimisticUnread > 0) incrementUnread(archived.account_id, optimisticUnread);
          },
        });
        addNotification({
          title: t('message.archived.title'),
          body: archived.subject || t('common.noSubject'),
          undoDurationMs: 5000,
          onUndo: archiveAction.undo,
        });
        break;
      }
      case 'moveTo': {
        const folder = data;
        if (!folder) break;
        // If multiple messages are checked and the right-clicked message is among them,
        // delegate to handleBulkMove so all selected messages are moved together.
        if (selectedIds.size > 1 && selectedIds.has(message.id)) {
          const bulkMsgs = displayMessages.filter(m => selectedIds.has(m.id));
          handleBulkMove([...selectedIds], bulkMsgs, folder);
          // handleBulkMove already clears the selection internally.
          break;
        }
        const moved = message;
        const moveResolution = queuePerCopyMutation(moved.id, 'destructive', () => resolveMessagesForThreadAction(message));
        let moveMessages = [moved];
        const moveKey = `${moved.account_id || ''}:${moved.thread_id || moved.id}`;
        const moveVersion = beginMutation(moveKey);
        const viewKey = archiveViewKeyRef.current;
        const activeFolder = selectedAccountId ? selectedFolder : 'INBOX';
        const threadGuard = isThreadListRow(moved)
          ? threadDeleteGuardKey(moved.thread_id || moved.id, activeFolder, moved.account_id)
          : null;
        const guards = [moved.id, threadGuard].filter(Boolean);
        guards.forEach(setPendingDelete);
        advanceSelectionAfterRemoval(moved.id);
        removeMessage(moved.id);
        if (expandedThreadId === (moved.thread_id || moved.id)) setExpandedThreadId(null);
        const unreadCount = Number.parseInt(String(moved.unread_count), 10);
        const unreadDelta = Number.isFinite(unreadCount) ? unreadCount : (moved.is_read ? 0 : 1);
        if (unreadDelta > 0) decrementUnread(moved.account_id, unreadDelta);
        if (selectedIds.has(moved.id)) {
          const next = new Set(selectedIds);
          next.delete(moved.id);
          setSelectedIds(next);
          if (next.size === 0) setSelectionModeActive(false);
        }
        let moveUndone = false;
        const restoreMove = () => {
          if (moveUndone || !isLatestMutation(moveKey, moveVersion)) return;
          guards.forEach(clearDeleteGuard);
          restoreMessagesIfViewCurrent(viewKey, archiveViewKeyRef, [moved]);
          if (unreadDelta > 0) incrementUnread(moved.account_id, unreadDelta);
        };
        // A folder path is account-specific: a thread can span accounts (and
        // always includes Sent copies), and the server skips messages whose
        // account lacks the destination folder. Scope the move to the
        // right-clicked message's account so nothing is silently dropped.
        moveMessages = moveMessages.filter(msg => msg?.account_id === moved.account_id);
        const moveIds = [...new Set(moveMessages.map(msg => msg.id).filter(Boolean))];
        if (!moveIds.length) moveIds.push(moved.id);
        if (!isLatestMutation(moveKey, moveVersion)) break;
        moveIds.forEach(id => setPendingDelete(id));
        const moveTimer = setTimeout(async () => {
          if (moveUndone || !isLatestMutation(moveKey, moveVersion)) return;
          try {
            moveMessages = await moveResolution.promise;
            if (!isLatestPerCopyMutation(moved.id, moveResolution.version)) return;
            moveMessages = moveMessages.filter(msg => msg?.account_id === moved.account_id);
            moveIds.splice(0, moveIds.length, ...new Set(moveMessages.map(msg => msg.id).filter(Boolean)));
            if (!moveIds.length) moveIds.push(moved.id);
            const result = await api.bulkMove(moveIds, folder);
            if (!isLatestPerCopyMutation(moved.id, moveResolution.version)) return;
            // The server reports per-message success (200 even when some IMAP
            // moves fail or are skipped) — surface partial failures instead of
            // letting the thread silently reappear on the next sync.
            const movedSet = new Set(result.moved ?? []);
            const failedCount = moveIds.filter(id => !movedSet.has(id)).length;
            moveIds.forEach(id => (movedSet.has(id) ? setCompletedDelete(id) : clearDeleteGuard(id)));
            if (failedCount > 0) {
              if (!movedSet.has(moved.id)) restoreMove();
              addNotification({ type: 'error', title: t('message.moved.failTitle'), body: t('messageList.bulkMoved.failBody', { count: failedCount }) });
            } else {
              useStore.getState().recordRecentFolder({ accountId: moved.account_id, path: folder });
            }
          } catch (err) {
            if (!isLatestPerCopyMutation(moved.id, moveResolution.version)) return;
            console.error('Move failed:', toAppError(err).message);
            moveIds.forEach(clearDeleteGuard);
            restoreMove();
            addNotification({ title: t('message.moved.failTitle'), body: t('message.moved.failBody') });
          }
        }, 4500);
        addNotification({
          title: t('message.moved.title'),
          body: folder,
          undoDurationMs: 5000,
          onUndo: () => {
            moveUndone = true;
            invalidatePerCopyMutation(moved.id, moveResolution.version);
            clearTimeout(moveTimer);
            invalidateMutation(moveKey);
            guards.forEach(clearDeleteGuard);
            restoreMessagesIfViewCurrent(viewKey, archiveViewKeyRef, [moved]);
            if (unreadDelta > 0) incrementUnread(moved.account_id, unreadDelta);
          },
        });
        break;
      }
      case 'snooze': {
        const snoozedMsg = message;
        const untilIso = data;
        if (!untilIso) break;
        removeMessage(snoozedMsg.id);
        if (!snoozedMsg.is_read) decrementUnread(snoozedMsg.account_id);
        if (selectedIds.has(snoozedMsg.id)) {
          const next = new Set(selectedIds);
          next.delete(snoozedMsg.id);
          setSelectedIds(next);
          if (next.size === 0) setSelectionModeActive(false);
        }
        addNotification({ title: t('message.snoozed.title'), body: snoozedMsg.subject || t('common.noSubject') });
        api.snoozeMessage(snoozedMsg.id, untilIso).catch(err => {
          console.error('Snooze failed:', toAppError(err).message);
          useStore.getState().restoreMessages([snoozedMsg]);
          if (!snoozedMsg.is_read) incrementUnread(snoozedMsg.account_id);
          addNotification({ title: t('message.snoozed.failTitle'), body: t('message.snoozed.failBody') });
        });
        break;
      }
      case 'createRuleFromMessage': {
        const store = useStore.getState();
        store.setRulesPreFill({ fromEmail: message.from_email, fromName: message.from_name });
        store.setAdminTab('rules');
        store.setShowAdmin(true);
        break;
      }
      case 'addToBlockList': {
        const email = message.from_email;
        if (!email) break;
        api.addToBlockList(email).then(() => {
          addNotification({ title: t('blockList.blocked'), body: email });
        }).catch(() => {
          addNotification({ title: t('blockList.errorAdd'), body: email });
        });
        break;
      }
      case 'delete':
        if (selectedIds.size > 1 && selectedIds.has(message.id)) {
          const bulkMsgs = displayMessages.filter(m => selectedIds.has(m.id));
          handleBulkDelete([...selectedIds], bulkMsgs);
        } else {
          scheduleDelete(message);
        }
        break;
      case 'markSpam': {
        // Bulk when more than one message is selected and the right-clicked
        // message is among them; otherwise just the single message.
        const targets = (selectedIds.size > 1 && selectedIds.has(message.id))
          ? displayMessages.filter(m => selectedIds.has(m.id))
          : [message];
        performSpamLabel(targets, 'spam');
        // The action bar should not claim "X selected" for messages that have
        // just been queued for move-to-Junk. Clear the selection (handleBulk*
        // already does this; performSpamLabel doesn't, because it's shared
        // with the single-message toolbar path which never had a selection).
        if (selectedIds.has(message.id)) clearSelection();
        break;
      }
      case 'markHam': {
        const targets = (selectedIds.size > 1 && selectedIds.has(message.id))
          ? displayMessages.filter(m => selectedIds.has(m.id))
          : [message];
        performSpamLabel(targets, 'ham');
        if (selectedIds.has(message.id)) clearSelection();
        break;
      }
      case 'setCategory': {
        const newCategory = data || 'primary';
        const dbCategory = newCategory === 'primary' ? null : newCategory;
        try {
          await api.setMessageCategory(message.id, newCategory);
          const inFilteredView = categorizationActive && activeCategory && activeCategory !== (newCategory || 'primary');
          if (inFilteredView) {
            removeMessage(message.id);
          } else {
            updateMessage(message.id, { category: dbCategory });
          }
          // Refresh category counts badge
          const countParams = selectedAccountId ? { accountId: selectedAccountId } : {};
          api.getCategoryCounts(countParams).then(d => setCategoryCounts(d.counts || {})).catch(() => {});
        } catch (err) {
          const errMessage = typeof err === 'object' && err !== null && 'message' in err ? err.message : undefined;
          console.error('setCategory failed:', errMessage);
        }
        break;
      }
      default:
        break;
    }
  };
  // Expose the latest handleContextAction to the once-registered shortcut effect via
  // a post-commit effect (the sibling handler refs' pattern), rather than mutating the
  // ref during render. No dep array: handleContextAction isn't memoized, so it syncs
  // on every commit.
  useEffect(() => { handleContextActionRef.current = handleContextAction; });

  const handleThreadMarkRead = (e: React.MouseEvent, message: StoreMessageRow) => {
    e.stopPropagation();
    const uc = parseInt(String(message.unread_count));
    const hasUnreadInThread = Number.isFinite(uc) && uc > 0;
    handleContextAction(hasUnreadInThread ? 'markRead' : 'markUnread', message);
  };

  const isDraftsFolder = (() => {
    if (!selectedAccountId) return false;
    const account = accounts.find(a => a.id === selectedAccountId);
    if (!account) return false;
    if (account.folder_mappings?.drafts && account.folder_mappings.drafts === selectedFolder) return true;
    const folderList = folders[selectedAccountId] || [];
    const folderInfo = folderList.find(f => f.path === selectedFolder);
    return folderInfo?.special_use === '\\Drafts';
  })();

  const formatAddressArray = (arr: unknown) => {
    if (!Array.isArray(arr)) return [];
    return arr.map(a => {
      if (typeof a === 'string') return a;
      const addr = a.address || a.email || '';
      return (a.name && addr) ? `${a.name} <${addr}>` : (addr || a.name || '');
    }).filter(Boolean);
  };

  const draftUidValidity = (value: unknown): number | undefined => {
    if (typeof value === 'string' && !/^[1-9]\d*$/.test(value)) return undefined;
    const normalized = typeof value === 'string' ? Number(value) : value;
    return typeof normalized === 'number' && Number.isSafeInteger(normalized) && normalized > 0 ? normalized : undefined;
  };

  const handleSelect = async (message: StoreMessageRow) => {
    const guard = draftOpenGuardRef.current;
    if (!guard) return;
    const isCurrentDraftOpen = guard.begin();
    if (isDraftsFolder) {
      try {
        const bodyData = await api.getMessageBody(message.id);
        if (!isCurrentDraftOpen()) return;
        const composition = message.draft_composition;
        const authoredBody = typeof composition?.authoredBody === 'string' ? composition.authoredBody : (bodyData.html || bodyData.text || '');
        const isPlaintextComposition = composition?.bodyIsHtml === false;
        const hasCanonicalSignatureText = isPlaintextComposition && typeof composition?.signatureText === 'string';
        const reopenedSignature = isPlaintextComposition
          ? (hasCanonicalSignatureText ? composition!.signatureText! : composition?.signatureHtml ? legacySignatureHtmlToText(composition.signatureHtml) : null)
          : composition?.signatureHtml ?? composition?.signatureText ?? null;
        openCompose({
          accountId: message.account_id,
          aliasId: message.draft_alias_id || null,
          ...(typeof composition?.fromAddress === 'string' && composition.fromAddress ? { fromAddress: composition.fromAddress } : {}),
          draftUid: message.uid,
          draftUidValidity: draftUidValidity(message.draft_uid_validity),
          draftRowId: message.id,
          draftFolder: message.folder,
          to: formatAddressArray(message.to_addresses),
          cc: formatAddressArray(message.cc_addresses),
          bcc: formatAddressArray(message.draft_bcc_addresses),
          subject: message.subject || '',
          body: authoredBody,
          bodyIsHtml: composition?.bodyIsHtml === true ? true : composition?.bodyIsHtml === false ? false : !!bodyData.html,
          quotedBody: composition?.quotedBody || '',
          quotedBodyHtml: composition?.quotedBodyHtml || null,
          editedSignature: reopenedSignature,
          editedSignatureIsHtml: hasCanonicalSignatureText ? false : composition?.bodyIsHtml !== false,
          inReplyTo: message.draft_in_reply_to || null,
          references: message.draft_references || null,
          replyToMessageId: typeof composition?.replyToMessageId === 'string' ? composition.replyToMessageId : null,
          replyParentMessageId: typeof composition?.replyParentMessageId === 'string' ? composition.replyParentMessageId : null,
          replyParentAccountId: typeof composition?.replyParentAccountId === 'string' ? composition.replyParentAccountId : null,
          isReplyAll: composition?.replyKind === 'reply_all',
          isReply: composition?.replyKind === 'reply' || composition?.replyKind === 'reply_all' || Boolean(message.draft_in_reply_to),
        });
      } catch (err) {
        if (!isCurrentDraftOpen()) return;
        console.error('Failed to open draft:', toAppError(err).message);
        setSelectedMessage(message.id);
      }
      return;
    }
    recentMessageOpenUntilRef.current = Date.now() + 1500;
    api.getMessageBody(message.id).catch(() => {});
    setSelectedMessage(message.id);
    listRef.current?.focus({ preventScroll: true });
    // ConversationReader owns automatic read state when enabled. Calling the
    // legacy single-pane path here races the asynchronous CE resolution and sends
    // the same physical-copy bulk-read twice.
    if (!conversationReaderViewEnabled) markMessageReadOnOpen(message);
  };

  // Mark a message read when it is opened, honoring the manual/delay/instant setting.
  // Shared by the main-pane selection (handleSelect) and the detached-window open
  // path (#219) so both routes behave identically.
  const markMessageReadOnOpen = (message: StoreMessageRow) => {
    clearTimeout(autoMarkReadTimerRef.current);
    autoMarkReadTimerRef.current = undefined;
    const cachedCopy = useStore.getState().threadMessages[message.thread_id || message.id]?.find(copy => copy.id === message.id && copy.account_id === message.account_id);
    const physicalRead = cachedCopy?.is_read ?? (typeof message.physical_is_read === 'boolean' ? message.physical_is_read : message.is_read);
    if (physicalRead || markReadBehavior === 'manual') return;
    const isCurrentScope = captureThreadScope();
    const readVersion = currentReadStateMutationVersion(message.id);
    const doMarkRead = () => {
      if (!isCurrentScope() || pendingReadState(message.id) !== undefined
        || currentReadStateMutationVersion(message.id) !== readVersion) return;
      // Opening one physical copy never expands this into a whole-thread write.
      void setMessagesReadState({ ...message, is_read: Boolean(physicalRead), _normalizedSingleton: true }, true);
    };
    if (markReadBehavior === 'delay') {
      autoMarkReadTimerRef.current = setTimeout(doMarkRead, markReadDelay * 1000);
    } else {
      doMarkRead();
    }
  };

  // Open a message in a detached floating window (#219). Warms the body cache and marks
  // it read (like a normal open) without disturbing the main-pane selection.
  const handleOpenInWindow = (message: StoreMessageRow) => {
    if (!message || isMobile) return;
    openMessageWindow(message.id);
    api.getMessageBody(message.id).catch(() => {});
    markMessageReadOnOpen(message);
  };

  // Native thread children are normalized by the backend. Keep the same deterministic
  // newest ordering that supplies the parent direction: date DESC, then physical ID DESC.
  // This is identity-only; no subject/sender/snippet inference is involved.
  const newestThreadChild = (children: StoreMessageRow[] | null | undefined) => [...(children || [])].sort((left, right) => {
    const byDate = (Date.parse(String(right.date)) || 0) - (Date.parse(String(left.date)) || 0);
    return byDate || String(right.id).localeCompare(String(left.id));
  })[0] || null;

  const loadThreadChildren = useCallback(async (message: StoreMessageRow, { forceRefresh = false }: { forceRefresh?: boolean } = {}) => {
    const tid = message.thread_id || message.id;
    const cached = useStore.getState().threadMessages[tid];
    if (!forceRefresh && nativeThreadCacheMatchesRow(message, cached)) return normalizedNativeThreadMembers(cached);
    const threadKey = message.thread_key || message.thread_id || message.id;
    const isCurrentScope = captureThreadScope();
    reconciledThreadSnapshotRef.current = threadReconciliationKey(tid);
    const loadVersion = invalidateThreadLoad(threadLoadVersionsRef.current, tid);
    // Keep already-visible children while reconciling a stale expansion.
    if (!cached) setLoadingThread(tid);
    try {
      const effectiveFolder = selectedAccountId ? selectedFolder : 'INBOX';
      const data = await api.getThread(threadKey, effectiveFolder, false, message.account_id || selectedAccountId || null);
      const members = normalizedNativeThreadMembers(data.messages);
      if (!isCurrentScope() || !isCurrentThreadLoad(threadLoadVersionsRef.current, tid, loadVersion)) return [];
      setThreadMessages(tid, applyReadGuard(members));
      const displayCount = normalizedNativeThreadDisplayMembers(members).length;
      const countUpdates: Partial<StoreMessageRow> = {};
      if (Number(message.message_count) !== members.length) countUpdates.message_count = members.length;
      if (Number(message.display_message_count) !== displayCount) countUpdates.display_message_count = displayCount;
      if (Object.keys(countUpdates).length) updateMessage(message.id, countUpdates);
      return members;
    } catch (err) {
      console.error('Failed to load thread:', err);
      return [];
    } finally {
      if (isCurrentScope() && isCurrentThreadLoad(threadLoadVersionsRef.current, tid, loadVersion)) setLoadingThread(null);
    }
  }, [selectedAccountId, selectedFolder, setLoadingThread, setThreadMessages, updateMessage, applyReadGuard, captureThreadScope, threadReconciliationKey]);

  // A filter/list-only refresh can update the parent without a refreshThreads
  // hint. Reconcile only the expanded row; never fan out GETs for a mailbox.
  useEffect(() => {
    if (!expandedThreadId) return;
    const row = messages.find(message => (message.thread_id || message.id) === expandedThreadId);
    if (row && !nativeThreadCacheMatchesRow(row, threadMessages[expandedThreadId])
      && reconciledThreadSnapshotRef.current !== threadReconciliationKey(expandedThreadId)) {
      // Retry once per server list snapshot, not once per mutable row object.
      // Count corrections, optimistic flags and unrelated renders must never
      // start another GET for the same inconsistent/removed representative.
      void loadThreadChildren(row);
    }
  }, [messages, expandedThreadId, threadMessages, loadThreadChildren, threadReconciliationKey]);

  // Socket refreshes also invalidate same-sized membership changes. Invalidate
  // cached collapsed rows and their older refreshes. A cold user-initiated
  // expansion still completes; list metadata reconciles any newer arrivals.
  useEffect(() => {
    const refresh = (event: Event) => {
      if (!(event instanceof CustomEvent) || !event.detail?.refreshThreads) return;
      const state = useStore.getState();
      const tid = state.expandedThreadId;
      const row = state.messages.find(message => (message.thread_id || message.id) === tid);
      // A refresh names the accounts that changed when the dispatcher knows them;
      // threads from untouched accounts keep their still-valid cache.
      const accountIds: string[] | null = Array.isArray(event.detail.accountIds)
        ? event.detail.accountIds.map(String)
        : null;
      for (const key of Object.keys(state.threadMessages)) {
        if (key === tid || key.startsWith('__dl_')) continue;
        if (!threadRowsTouchAccounts(state.threadMessages[key], accountIds)) continue;
        invalidateThreadLoad(threadLoadVersionsRef.current, key);
      }
      // One store update instead of one set() per cached thread.
      state.clearThreadMessagesExcept(tid, accountIds);
      if (row) void loadThreadChildren(row, { forceRefresh: true });
    };
    window.addEventListener('inboxora:refresh', refresh);
    return () => window.removeEventListener('inboxora:refresh', refresh);
  }, [loadThreadChildren]);

  // Aggregate list metadata can count duplicate provider copies. Resolve exact native
  // membership only for a user action; rendering a mailbox must never fan out one
  // /thread request per grouped row.
  const handleThreadClick = async (message: StoreMessageRow) => {
    const tid = message.thread_id || message.id;
    const isCurrentScope = captureThreadScope();
    const members = message.thread_id ? await loadThreadChildren(message) : [message];
    if (!isCurrentScope() || members.length === 0) return;
    const displayMembers = normalizedNativeThreadDisplayMembers(members);
    if (displayMembers.length <= 1) {
      const target = singletonNativeThreadTarget(message, members);
      if (target) handleSelect(target);
      return;
    }
    if (expandedThreadId === tid) {
      setExpandedThreadId(null);
      return;
    }
    setExpandedThreadId(tid);
    if (!isMobile) {
      const newest = newestThreadChild(displayMembers);
      if (newest) handleSelect(newest);
    }
  };

  const handleThreadSwipeAction = async (action: string, message: StoreMessageRow) => {
    const isCurrentScope = captureThreadScope();
    const members = message.thread_id ? await loadThreadChildren(message) : [message];
    if (!isCurrentScope() || members.length === 0) return;
    if (isExpandableNativeThread(members)) {
      runSwipeAction(action, message);
      return;
    }
    const target = singletonNativeThreadTarget(message, members);
    if (!target || !target.id) return;
    runSwipeAction(action, { ...target, _normalizedSingleton: true });
  };

  const accountColor = selectedAccount?.color || 'currentColor';
  const showInboxIcon = !isUnified && selectedFolder === 'INBOX' && !searchQuery.trim();

  const label = searchQuery.trim()
    ? t('messageList.searchTitle', { query: searchQuery })
    : isUnified ? t('sidebar.allInboxes') : folderLabel((folders[selectedAccountId] || []).find(f => f.path === selectedFolder) || { path: selectedFolder }, t, selectedAccount?.folder_mappings);

  // Non-INBOX folders omitted: byAccount is account-total, not folder-specific, so it would mislead.
  const headerUnread = isUnified
    ? unreadCounts.total
    : (selectedFolder === 'INBOX' ? (unreadCounts.byAccount[selectedAccountId] ?? 0) : 0);

  // Derived bulk-selection values (computed fresh each render, no stale closure risk)
  const selectionMode = selectedIds.size > 0 || selectionModeActive;
  const selectedMsgs = useMemo(() => displayMessages.filter(m => selectedIds.has(m.id)), [displayMessages, selectedIds]);
  const selectedCount = selectedIds.size;
  const allSelected = displayMessages.length > 0 && selectedIds.size === displayMessages.length;
  const selectedAccountIds = useMemo(() => [...new Set(selectedMsgs.map(m => m.account_id))], [selectedMsgs]);
  const canMove = selectedAccountIds.length === 1;
  const pickerFolderMappings = accounts.find(account => account.id === selectedAccountIds[0])?.folder_mappings;
  const bulkMarkAsRead = selectedMsgs.some(m => !m.is_read);

  // ── Row virtualization ────────────────────────────────────────
  // Infinite scroll keeps appending pages (up to `pageSize` rows each), so the
  // list can hold thousands of rows. Only the rows around the viewport are
  // mounted; the sizer keeps the full scroll height. Each row reports its real
  // height back, because thread rows grow when a conversation is expanded.
  const displayMessagesRef = useRef(displayMessages);
  displayMessagesRef.current = displayMessages;
  // A row's identity: the thread in threaded view, the physical message in the
  // flat list/search results. Stable keys keep measured heights and DOM state
  // attached to the same row while pages are appended or rows are removed.
  const rowKey = useCallback((message: StoreMessageRow) => (
    threadedView && !searchQuery.trim() ? (message.thread_id || message.id) : message.id
  ), [threadedView, searchQuery]);
  const getRowKey = useCallback((index: number) => {
    const message = displayMessagesRef.current[index];
    return message ? rowKey(message) : index;
  }, [rowKey]);
  const getScrollElement = useCallback(() => listRef.current, []);
  const estimateRowSize = useCallback(() => MESSAGE_ROW_ESTIMATE_PX, []);
  const measureRow = useCallback((element: Element) => {
    // offsetHeight is 0 for a hidden row (and in jsdom); keep the estimate then
    // instead of collapsing the row to nothing.
    const height = (element as HTMLElement).offsetHeight;
    return height > 0 ? height : MESSAGE_ROW_ESTIMATE_PX;
  }, []);
  const virtualizer = useVirtualizer({
    count: showGtdTab ? 0 : displayMessages.length,
    getScrollElement,
    estimateSize: estimateRowSize,
    overscan: MESSAGE_ROW_OVERSCAN,
    getItemKey: getRowKey,
    scrollMargin: listScrollMargin,
    measureElement: measureRow,
    observeElementRect: observeListRect,
    initialRect: { width: 0, height: FALLBACK_LIST_VIEWPORT_PX },
  });

  // The rows do not start at the top of the scroll container: the pull
  // indicator, folder search hits and the sticky bulk toolbar sit above them.
  // The virtualizer works in scroll-container coordinates, so track that
  // offset. It only changes when one of those blocks changes.
  useLayoutEffect(() => {
    const scrollEl = listRef.current;
    const rowsEl = virtualRowsRef.current;
    if (!scrollEl || !rowsEl) return;
    const margin = Math.round(
      rowsEl.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top + scrollEl.scrollTop,
    );
    setListScrollMargin(previous => (previous === margin ? previous : margin));
  }, [pullDistance, folderSearchResults, selectionMode, displayMessages.length, loadingMessages, searchInProgress, isMobile, showGtdTab]);

  const findSelectedRow = useCallback((id: string) => (
    listRef.current?.querySelector<HTMLElement>(`[data-msgid="${id}"], [data-thread-row-child="${id}"]`) ?? null
  ), []);

  // Scroll the selected message row into view whenever selection changes.
  // block:'nearest' is a no-op when the row is already visible, so mouse clicks
  // don't cause jumps. A virtualized row may not be mounted yet: scroll the
  // virtualizer to its index first and let the post-render effect below focus
  // and fine-tune the now-mounted row (arrow keys can reach offscreen rows).
  useEffect(() => {
    if (!selectedMessageId) return;
    // Read the latest rows instead of subscribing to the array: a flag or
    // read-state update must not yank the list back to the selected row.
    const currentRows = displayMessagesRef.current;
    const currentThreadMessages = useStore.getState().threadMessages;
    const rowIndex = currentRows.findIndex(message => (
      message.id === selectedMessageId
      || (threadedView && !searchQuery.trim()
        && (currentThreadMessages[message.thread_id || message.id] || []).some(child => child.id === selectedMessageId))
    ));
    if (rowIndex < 0) return;
    if (virtualizer.getVirtualItems().some(item => item.index === rowIndex)) {
      findSelectedRow(selectedMessageId)?.scrollIntoView({ block: 'nearest' });
      return;
    }
    pendingRowFocusRef.current = selectedMessageId;
    virtualizer.scrollToIndex(rowIndex, { align: 'auto' });
  }, [selectedMessageId, threadedView, searchQuery, virtualizer, findSelectedRow]);

  // Runs after every render: once the scrolled-to row is mounted, reveal it
  // exactly and give keyboard navigation a focus target.
  useEffect(() => {
    const pending = pendingRowFocusRef.current;
    if (!pending) return;
    const row = findSelectedRow(pending);
    if (!row) return;
    pendingRowFocusRef.current = null;
    row.scrollIntoView({ block: 'nearest' });
    if (row.matches('[tabindex]')) row.focus({ preventScroll: true });
    else listRef.current?.focus({ preventScroll: true });
  });

  // Rows are memoized: the handlers below close over a lot of list state, so keep
  // the latest implementations in refs and hand the rows stable wrappers. A parent
  // render that does not change a row's data then cannot invalidate every row.
  const rowHandlersRef = useRef({
    handleSelect, handleMarkRead, handleStar, handleDelete,
    handleThreadMarkRead, handleOpenInWindow, handleThreadClick, handleThreadSwipeAction,
  });
  rowHandlersRef.current = {
    handleSelect, handleMarkRead, handleStar, handleDelete,
    handleThreadMarkRead, handleOpenInWindow, handleThreadClick, handleThreadSwipeAction,
  };
  const swipeActionsRef = useRef({ left: 'archive', right: 'markRead' });
  swipeActionsRef.current = {
    left: swipeActions?.left || 'archive',
    right: swipeActions?.right || 'markRead',
  };
  const onRowSelect = useCallback((message: StoreMessageRow) => { void rowHandlersRef.current.handleSelect(message); }, []);
  const onRowOpenWindow = useCallback((message: StoreMessageRow) => rowHandlersRef.current.handleOpenInWindow(message), []);
  const onRowMarkRead = useCallback((event: React.MouseEvent, message: StoreMessageRow) => rowHandlersRef.current.handleMarkRead(event, message), []);
  const onRowStar = useCallback((event: React.MouseEvent, message: StoreMessageRow) => rowHandlersRef.current.handleStar(event, message), []);
  const onRowDelete = useCallback((event: React.MouseEvent, message: StoreMessageRow) => rowHandlersRef.current.handleDelete(event, message), []);
  const onThreadMarkRead = useCallback((event: React.MouseEvent, message: StoreMessageRow) => rowHandlersRef.current.handleThreadMarkRead(event, message), []);
  const onRowContextMenu = useCallback((event: React.MouseEvent, message: StoreMessageRow) => {
    event.preventDefault();
    setContextMenu({ x: event.clientX, y: event.clientY, message });
  }, []);
  const onThreadRowClick = useCallback((message: StoreMessageRow) => { void rowHandlersRef.current.handleThreadClick(message); }, []);
  const onRowSwipeLeft = useCallback((message: StoreMessageRow) => { void rowHandlersRef.current.handleThreadSwipeAction(swipeActionsRef.current.left, message); }, []);
  const onRowSwipeRight = useCallback((message: StoreMessageRow) => { void rowHandlersRef.current.handleThreadSwipeAction(swipeActionsRef.current.right, message); }, []);
  const onRowLongPress = useCallback((id: string) => { setSelectionModeActive(true); toggleSelect(id); }, [toggleSelect]);
  const swipeLeftAction = swipeActions?.left || 'archive';
  const swipeRightAction = swipeActions?.right || 'markRead';


  // Grouping always uses the native threaded MessageList and ThreadRow below.
  // Conversation Engine changes server-side identity/data; it never replaces this shell.

  return (
    <div style={mailListSurfaceStyle(isMobile, isColumn)}>

      {isMobile && mailListActive && <MobileModuleHeader title={label} subtitle={[selectedAccount?.name, headerUnread > 0 ? `${headerUnread} · ${t('messageList.unread')}` : null].filter(Boolean).join(' · ')}>
        <HeaderAction icon="unread" label={unreadOnly ? t('messageList.showAll') : t('messageList.unreadOnly')} aria-pressed={unreadOnly} onClick={() => setUnreadOnly(value => !value)} />
        <HeaderAction icon="sync" label={t('messageList.sync')} disabled={syncing} aria-busy={syncing} onClick={handleSync} />
        <HeaderAction icon={selectionMode ? 'close' : 'select'} label={selectionMode ? t('common.cancel') : t('messageList.selectMessages')} aria-pressed={selectionMode} onClick={() => selectionMode ? clearSelection() : setSelectionModeActive(true)} />
        <HeaderAction icon="compose" label={t('sidebar.compose')} onClick={() => openCompose({ accountId: selectedAccountId || undefined })} />
      </MobileModuleHeader>}

      {/* ── Desktop header ──────────────────────────────────────────────── */}
      {!isMobile && <MailListHeader scrolled={listScrolled}>
        {/* Title row: label + count + sync (always fits) */}
        <div style={{ display: 'flex', alignItems: 'center', marginBottom: isNarrow ? 6 : 10 }}>
          <MailListTitle>
            {isUnified && !searchQuery ? (
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/>
                <path d="M5.45 5.11L2 12v6a2 2 0 002 2h16a2 2 0 002-2v-6l-3.45-6.89A2 2 0 0016.76 4H7.24a2 2 0 00-1.79 1.11z"/>
              </svg>
            ) : showInboxIcon ? (
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke={accountColor} strokeWidth="2">
                <polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/>
                <path d="M5.45 5.11L2 12v6a2 2 0 002 2h16a2 2 0 002-2v-6l-3.45-6.89A2 2 0 0016.76 4H7.24a2 2 0 00-1.79 1.11z"/>
              </svg>
            ) : label}
          </MailListTitle>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0, marginLeft: 6 }}>
            {messagesTotal > 0 && !searchQuery && (
              <span style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
                {messagesTotal}
              </span>
            )}
            {/* Sync button */}
            <button
              onClick={handleSync}
              disabled={syncing}
              title={selectedAccountId ? t('messageList.syncAccount') : t('messageList.syncAll')}
              style={{
                background: 'none', border: '1px solid transparent',
                borderRadius: 6, padding: '4px 6px',
                color: syncing ? 'var(--accent)' : 'var(--text-tertiary)',
                cursor: syncing ? 'not-allowed' : 'pointer',
                display: 'flex', alignItems: 'center',
                transition: 'color 0.15s, border-color 0.15s',
              }}
              onMouseEnter={e => { if (!syncing) { e.currentTarget.style.color = 'var(--accent)'; e.currentTarget.style.borderColor = 'var(--border)'; }}}
              onMouseLeave={e => { if (!syncing) { e.currentTarget.style.color = 'var(--text-tertiary)'; e.currentTarget.style.borderColor = 'transparent'; }}}
            >
              <svg
                width="14" height="14" viewBox="0 0 24 24"
                fill="none" stroke="currentColor" strokeWidth="2"
                style={{ animation: syncing ? 'spin 0.8s linear infinite' : 'none' }}
              >
                <polyline points="23 4 23 10 17 10"/>
                <polyline points="1 20 1 14 7 14"/>
                <path d="M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15"/>
              </svg>
            </button>

            {/* Layout picker — wide layouts only; narrow layouts render it in the controls row below */}
            {!isNarrow && (
              <div style={{ position: 'relative' }} ref={layoutPickerRef}>
                <button
                  onClick={() => {
                    if (!showLayoutPicker) {
                      const layoutPickerEl = layoutPickerRef.current;
                      if (layoutPickerEl) {
                        const rect = layoutPickerEl.getBoundingClientRect();
                        setLayoutPickerPos({ top: rect.bottom + 6, right: window.innerWidth - rect.right });
                      }
                    }
                    setShowLayoutPicker(v => !v);
                  }}
                  title={t('messageList.changeLayout', 'Change layout')}
                  style={{
                    background: showLayoutPicker ? 'var(--accent-dim)' : 'none',
                    border: `1px solid ${showLayoutPicker ? 'var(--accent)' : 'transparent'}`,
                    borderRadius: 6, padding: '4px 6px',
                    color: showLayoutPicker ? 'var(--accent)' : 'var(--text-tertiary)',
                    cursor: 'pointer', display: 'flex', alignItems: 'center',
                    transition: 'color 0.15s, border-color 0.15s, background 0.15s',
                  }}
                  onMouseEnter={e => { if (!showLayoutPicker) { e.currentTarget.style.color = 'var(--accent)'; e.currentTarget.style.borderColor = 'var(--border)'; }}}
                  onMouseLeave={e => { if (!showLayoutPicker) { e.currentTarget.style.color = 'var(--text-tertiary)'; e.currentTarget.style.borderColor = 'transparent'; }}}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <rect x="3" y="3" width="18" height="5" rx="1"/>
                    <rect x="3" y="11" width="8" height="10" rx="1"/>
                    <rect x="13" y="11" width="8" height="10" rx="1"/>
                  </svg>
                </button>

                {showLayoutPicker && layoutPickerPos && (
                  <div style={{
                    position: 'fixed', top: descale(layoutPickerPos.top, uiScale), right: descale(layoutPickerPos.right, uiScale),
                    background: 'var(--bg-elevated)',
                    border: '1px solid var(--border)',
                    borderRadius: 10,
                    boxShadow: 'var(--shadow-popover)',
                    minWidth: 200,
                    zIndex: 1000,
                    padding: '6px 0',
                  }}>
                    <div style={{ fontSize: 10, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text-tertiary)', padding: '4px 12px 6px' }}>
                      {t('messageList.layout', 'Layout')}
                    </div>
                    {Object.entries(LAYOUTS).map(([key]) => {
                      const isActive = layout === key;
                      return (
                        <div
                          key={key}
                          onClick={() => { setLayout(key); setShowLayoutPicker(false); }}
                          style={{
                            display: 'flex', alignItems: 'center', gap: 10,
                            padding: '7px 12px', cursor: 'pointer',
                            background: isActive ? 'var(--accent-dim)' : 'transparent',
                            transition: 'background 0.08s',
                          }}
                          onMouseEnter={e => { if (!isActive) e.currentTarget.style.background = 'var(--bg-hover)'; }}
                          onMouseLeave={e => { if (!isActive) e.currentTarget.style.background = 'transparent'; }}
                        >
                          <span style={{ fontSize: 13, color: isActive ? 'var(--accent)' : 'var(--text-primary)', fontWeight: isActive ? 500 : 400, flex: 1 }}>
                            {localizedLayout(key, t).label}
                          </span>
                          {isActive && (
                            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2.5">
                              <polyline points="20 6 9 17 4 12"/>
                            </svg>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* In wide layouts, keep filter + page size inline */}
            {!isNarrow && (
              <>
                {/* Filter unread */}
                <button
                  onClick={() => setUnreadOnly(!unreadOnly)}
                  title={unreadOnly ? t('messageList.showAll') : t('messageList.unreadOnly')}
                  style={{
                    background: unreadOnly ? 'var(--accent-dim)' : 'none',
                    border: `1px solid ${unreadOnly ? 'var(--accent)' : 'var(--border)'}`,
                    borderRadius: 6, padding: '4px 8px',
                    color: unreadOnly ? 'var(--accent)' : 'var(--text-tertiary)',
                    cursor: 'pointer', fontSize: 11, fontWeight: 500,
                  }}
                >
                  {t('messageList.unread')}
                </button>
                {/* Page size */}
                <select
                  value={pageSize}
                  onChange={e => setPageSize(parseInt(e.target.value))}
                  title={t('messageList.messagesPerPage')}
                  style={{
                    background: 'var(--bg-tertiary)', border: '1px solid var(--border)',
                    borderRadius: 6, padding: '4px 6px',
                    color: 'var(--text-tertiary)', cursor: 'pointer',
                    fontSize: 11, outline: 'none',
                  }}
                >
                  <option value={25}>25</option>
                  <option value={50}>50</option>
                  <option value={100}>100</option>
                  <option value={200}>200</option>
                </select>
              </>
            )}
            {/* Select / cancel selection */}
            <button
              onClick={() => selectionMode ? clearSelection() : setSelectionModeActive(true)}
              title={selectionMode ? t('common.cancel') : t('messageList.selectMessages')}
              style={{
                background: selectionMode ? 'var(--accent-dim)' : 'none',
                border: `1px solid ${selectionMode ? 'var(--accent)' : 'transparent'}`,
                borderRadius: 6, padding: '4px 6px',
                color: selectionMode ? 'var(--accent)' : 'var(--text-tertiary)',
                cursor: 'pointer', display: 'flex', alignItems: 'center',
                transition: 'color 0.15s, border-color 0.15s, background 0.15s',
              }}
              onMouseEnter={e => { if (!selectionMode) { e.currentTarget.style.color = 'var(--accent)'; e.currentTarget.style.borderColor = 'var(--border)'; }}}
              onMouseLeave={e => { if (!selectionMode) { e.currentTarget.style.color = 'var(--text-tertiary)'; e.currentTarget.style.borderColor = 'transparent'; }}}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <rect x="3" y="3" width="18" height="18" rx="2"/>
                <polyline points="9 11 12 14 22 4"/>
              </svg>
            </button>
          </div>
        </div>

        {/* Narrow layouts: filter + page size + layout picker on their own row */}
        {isNarrow && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginBottom: 6 }}>
            <button
              onClick={() => setUnreadOnly(!unreadOnly)}
              title={unreadOnly ? t('messageList.showAll') : t('messageList.unreadOnly')}
              style={{
                background: unreadOnly ? 'var(--accent-dim)' : 'none',
                border: `1px solid ${unreadOnly ? 'var(--accent)' : 'var(--border)'}`,
                borderRadius: 6, padding: '4px 8px',
                color: unreadOnly ? 'var(--accent)' : 'var(--text-tertiary)',
                cursor: 'pointer', fontSize: 11, fontWeight: 500,
              }}
            >
              {t('messageList.unread')}
            </button>
            <select
              value={pageSize}
              onChange={e => setPageSize(parseInt(e.target.value))}
              title={t('messageList.messagesPerPage')}
              style={{
                background: 'var(--bg-tertiary)', border: '1px solid var(--border)',
                borderRadius: 6, padding: '4px 6px',
                color: 'var(--text-tertiary)', cursor: 'pointer',
                fontSize: 11, outline: 'none',
              }}
            >
              <option value={25}>25</option>
              <option value={50}>50</option>
              <option value={100}>100</option>
              <option value={200}>200</option>
            </select>
            <div style={{ position: 'relative', marginLeft: 'auto' }} ref={layoutPickerRef}>
              <button
                onClick={() => {
                  if (!showLayoutPicker) {
                    const el = layoutPickerRef.current;
                    if (el) {
                      const rect = el.getBoundingClientRect();
                      setLayoutPickerPos({ top: rect.bottom + 6, right: window.innerWidth - rect.right });
                    }
                  }
                  setShowLayoutPicker(v => !v);
                }}
                title={t('messageList.changeLayout', 'Change layout')}
                style={{
                  background: showLayoutPicker ? 'var(--accent-dim)' : 'none',
                  border: `1px solid ${showLayoutPicker ? 'var(--accent)' : 'transparent'}`,
                  borderRadius: 6, padding: '4px 6px',
                  color: showLayoutPicker ? 'var(--accent)' : 'var(--text-tertiary)',
                  cursor: 'pointer', display: 'flex', alignItems: 'center',
                  transition: 'color 0.15s, border-color 0.15s, background 0.15s',
                }}
                onMouseEnter={e => { if (!showLayoutPicker) { e.currentTarget.style.color = 'var(--accent)'; e.currentTarget.style.borderColor = 'var(--border)'; }}}
                onMouseLeave={e => { if (!showLayoutPicker) { e.currentTarget.style.color = 'var(--text-tertiary)'; e.currentTarget.style.borderColor = 'transparent'; }}}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <rect x="3" y="3" width="18" height="5" rx="1"/>
                  <rect x="3" y="11" width="8" height="10" rx="1"/>
                  <rect x="13" y="11" width="8" height="10" rx="1"/>
                </svg>
              </button>
              {showLayoutPicker && layoutPickerPos && (
                <div style={{
                  position: 'fixed', top: descale(layoutPickerPos.top, uiScale), right: descale(layoutPickerPos.right, uiScale),
                  background: 'var(--bg-elevated)',
                  border: '1px solid var(--border)',
                  borderRadius: 10,
                  boxShadow: 'var(--shadow-popover)',
                  minWidth: 200,
                  zIndex: 1000,
                  padding: '6px 0',
                }}>
                  <div style={{ fontSize: 10, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text-tertiary)', padding: '4px 12px 6px' }}>
                    {t('messageList.layout', 'Layout')}
                  </div>
                  {Object.entries(LAYOUTS).map(([key]) => {
                    const isActive = layout === key;
                    return (
                      <div
                        key={key}
                        onClick={() => { setLayout(key); setShowLayoutPicker(false); }}
                        style={{
                          display: 'flex', alignItems: 'center', gap: 10,
                          padding: '7px 12px', cursor: 'pointer',
                          background: isActive ? 'var(--accent-dim)' : 'transparent',
                          transition: 'background 0.08s',
                        }}
                        onMouseEnter={e => { if (!isActive) e.currentTarget.style.background = 'var(--bg-hover)'; }}
                        onMouseLeave={e => { if (!isActive) e.currentTarget.style.background = 'transparent'; }}
                      >
                        <span style={{ fontSize: 13, color: isActive ? 'var(--accent)' : 'var(--text-primary)', fontWeight: isActive ? 500 : 400, flex: 1 }}>
                          {localizedLayout(key, t).label}
                        </span>
                        {isActive && (
                          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2.5">
                            <polyline points="20 6 9 17 4 12"/>
                          </svg>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}

        {/* Search. The Electron shell moves this field into DesktopTitleBar, so it
            is not rendered twice; the browser layout keeps it here. */}
        {!DESKTOP_TITLEBAR_SEARCH && <div style={{ position: 'relative' }}>
          <div style={{
            position: 'absolute', left: 10, top: '50%',
            transform: 'translateY(-50%)', color: 'var(--text-tertiary)',
            pointerEvents: 'none',
          }}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>
            </svg>
          </div>
          <input
            ref={searchInputRef}
            type="text"
            placeholder={t('messageList.search')}
            value={searchQuery}
            onChange={e => setSearchQuery(e.target.value)}
            style={{
              width: '100%', padding: '8px 10px 8px 32px',
              background: 'var(--bg-tertiary)', border: '1px solid var(--border)',
              borderRadius: 8, color: 'var(--text-primary)', fontSize: 13,
              outline: 'none', boxSizing: 'border-box',
            }}
            onFocus={e => { e.currentTarget.style.borderColor = 'var(--accent)'; setSearchFocused(true); }}
            onBlur={e => { e.currentTarget.style.borderColor = 'var(--border)'; setSearchFocused(false); }}
          />
          {searchQuery && (
            <button
              onClick={() => setSearchQuery('')}
              style={{
                position: 'absolute', right: 8, top: '50%', transform: 'translateY(-50%)',
                background: 'none', border: 'none', color: 'var(--text-tertiary)',
                cursor: 'pointer', padding: 2, display: 'flex',
              }}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
              </svg>
            </button>
          )}

          {/* Operator hints — shown when focused with an empty query */}
          {searchFocused && !searchQuery && (
            <div style={{
              position: 'absolute', top: 'calc(100% + 6px)', left: 0, right: 0, zIndex: 100,
              background: 'var(--bg-elevated, var(--bg-secondary))',
              border: '1px solid var(--border)',
              borderRadius: 8,
              boxShadow: '0 6px 20px rgba(0,0,0,0.25)',
              padding: '10px 12px',
            }}>
              <div style={{ fontSize: 10, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text-tertiary)', marginBottom: 8 }}>
                {t('messageList.searchHelp.title')}
              </div>
              {[
                { op: 'from:amazon',      desc: t('messageList.searchHelp.from') },
                { op: 'subject:invoice',  desc: t('messageList.searchHelp.subject') },
                { op: 'to:john',          desc: t('messageList.searchHelp.to') },
                { op: 'has:attachment',   desc: t('messageList.searchHelp.hasAttachment') },
                { op: 'is:unread',        desc: t('messageList.searchHelp.isUnread') },
                { op: 'is:starred',       desc: t('messageList.searchHelp.isStarred') },
                { op: 'after:2024-01-01', desc: t('messageList.searchHelp.after') },
                { op: 'before:2024-12-31',desc: t('messageList.searchHelp.before') },
                { op: 'in:all',           desc: t('messageList.searchHelp.inAll') },
                { op: '-from:amazon',     desc: t('messageList.searchHelp.negate') },
              ].map(({ op, desc }) => (
                <div
                  key={op}
                  onMouseDown={e => { e.preventDefault(); setSearchQuery(op.endsWith(':') ? op : op.split(':')[0] + ':'); searchInputRef.current?.focus(); }}
                  style={{
                    display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                    padding: '3px 0', cursor: 'pointer', borderRadius: 4,
                  }}
                >
                  <code style={{ fontSize: 12, color: 'var(--accent)', fontFamily: 'monospace' }}>{op}</code>
                  <span style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>{desc}</span>
                </div>
              ))}
              <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px solid var(--border-subtle)', fontSize: 10, color: 'var(--text-tertiary)' }}>
                {t('messageList.searchHelp.tip')} <code style={{ fontFamily: 'monospace' }}>{t('messageList.searchHelp.example')}</code>
              </div>
            </div>
          )}
        </div>}
      </MailListHeader>}

      {/* Mobile search bar (rendered outside the scrollable list so it stays pinned).
          Still suppressed inside the Electron shell, where DesktopTitleBar owns the
          only search field even for a narrow window. */}
      {isMobile && !DESKTOP_TITLEBAR_SEARCH && (
        <div style={{ padding: '8px 12px', borderBottom: '1px solid var(--border-subtle)', flexShrink: 0 }}>
          <div style={{ position: 'relative' }}>
            <div style={{
              position: 'absolute', left: 10, top: '50%',
              transform: 'translateY(-50%)', color: 'var(--text-tertiary)',
              pointerEvents: 'none',
            }}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>
              </svg>
            </div>
            <input
              ref={searchInputRef}
              type="text"
              placeholder={t('messageList.search')}
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              style={{
                width: '100%', padding: '8px 10px 8px 32px',
                background: 'var(--bg-tertiary)', border: '1px solid var(--border)',
                borderRadius: 8, color: 'var(--text-primary)', fontSize: 13,
                outline: 'none', boxSizing: 'border-box',
              }}
              onFocus={e => e.currentTarget.style.borderColor = 'var(--accent)'}
              onBlur={e => e.currentTarget.style.borderColor = 'var(--border)'}
            />
            {searchQuery && (
              <button
                onClick={() => setSearchQuery('')}
                style={{
                  position: 'absolute', right: 8, top: '50%', transform: 'translateY(-50%)',
                  background: 'none', border: 'none', color: 'var(--text-tertiary)',
                  cursor: 'pointer', padding: 2, display: 'flex',
                }}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
                </svg>
              </button>
            )}
          </div>
        </div>
      )}

      {searchQuery.trim() && searchStatus && <div role="status" style={{ padding: '10px 12px', background: 'var(--bg-tertiary)', borderBottom: '1px solid var(--border)', fontSize: 12, lineHeight: 1.5 }}>
        {t(searchStatus === 'failed' ? 'mcp.searchFailed' : searchStatus === 'retrying' ? 'mcp.searchRetrying' : 'mcp.searchPartial')}
        {searchStatus !== 'retrying' && <button type="button" className="ui-button" style={{ marginLeft: 8 }} onClick={() => setSearchReloadToken(value => value + 1)}>{t('mcp.refresh')}</button>}
      </div>}

      {/* Category + GTD tabs — shown in INBOX when categorization and/or GTD is active */}
      {(categorizationActive || gtdActive) && selectedFolder === 'INBOX' && !searchQuery.trim() && (
        <div style={{ position: 'relative', flexShrink: 0, borderBottom: '1px solid var(--border-subtle)' }}>
          {!isMobile && catScrollEdges.left && (
            <button
              onClick={() => { catScrollRef.current?.scrollBy({ left: -120, behavior: 'smooth' }); }}
              style={{
                position: 'absolute', left: 0, top: 0, bottom: 0, width: 32, zIndex: 1,
                background: 'linear-gradient(to right, var(--bg-secondary) 55%, transparent)',
                border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center',
                paddingLeft: 6, color: 'var(--text-tertiary)',
              }}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><polyline points="15 18 9 12 15 6"/></svg>
            </button>
          )}
          <div
            ref={catScrollRef}
            onScroll={updateCatScrollEdges}
            style={{
              display: 'flex', gap: 6, padding: '7px 10px',
              overflowX: 'auto', scrollbarWidth: 'none',
              background: 'var(--bg-secondary)',
            }}
          >
            {categorizationActive && ['primary', 'newsletter', 'promotion', 'automated', 'social'].map(cat => {
              const unread = categoryCounts[cat] || 0;
              const isActive = activeCategory === cat && !activeGtdTab;
              return (
                <button
                  key={cat}
                  onClick={() => { setActiveGtdTab(null); setActiveCategory(cat); }}
                  style={{
                    padding: '3px 11px', flexShrink: 0,
                    borderRadius: 100,
                    border: `1px solid ${isActive ? 'var(--accent)' : 'var(--border)'}`,
                    background: 'none',
                    color: isActive ? 'var(--accent)' : 'var(--text-secondary)',
                    cursor: 'pointer', fontSize: 11, fontWeight: isActive ? 500 : 400,
                    whiteSpace: 'nowrap',
                    transition: 'color 0.15s, border-color 0.15s',
                    display: 'flex', alignItems: 'center', gap: 5,
                  }}
                >
                  {t(`messageList.categories.${cat}`)}
                  {unread > 0 && (
                    <span style={{
                      fontSize: 10, fontWeight: 600, lineHeight: 1,
                      padding: '1px 5px', borderRadius: 100,
                      background: isActive ? 'var(--accent)' : 'var(--text-tertiary)',
                      color: 'var(--bg-primary)',
                      minWidth: 16, textAlign: 'center',
                    }}>
                      {unread > 99 ? '99+' : unread}
                    </span>
                  )}
                </button>
              );
            })}
            {/* GTD pills — Inbox | Todo | Waiting | Reference | Someday. Inbox is the
                whole-inbox default (activeGtdTab === null, no GTD tab selected); the
                rest switch the list to that state's section (from the shared sections
                store, not ?category=). Waiting merges watch+delegated. This order
                matches GTD_DISPLAY_SECTION_ORDER (todo → waiting → reference → someday) after
                the leading Inbox pill; the two arrays stay independent (do not fold
                into one constant). */}
            {gtdActive && (
              <button
                key="gtd-inbox"
                onClick={() => setActiveGtdTab(null)}
                style={{
                  padding: '3px 11px', flexShrink: 0, borderRadius: 100,
                  border: `1px solid ${activeGtdTab === null ? 'var(--accent)' : 'var(--border)'}`,
                  background: 'none',
                  color: activeGtdTab === null ? 'var(--accent)' : 'var(--text-secondary)',
                  cursor: 'pointer', fontSize: 11, fontWeight: activeGtdTab === null ? 600 : 400,
                  whiteSpace: 'nowrap', transition: 'color 0.15s, border-color 0.15s',
                  display: 'flex', alignItems: 'center', gap: 5,
                }}
              >
                {t('gtd.inbox')}
                {headerUnread > 0 && (
                  <span style={{
                    fontSize: 10, fontWeight: 600, lineHeight: 1,
                    padding: '1px 5px', borderRadius: 100,
                    background: activeGtdTab === null ? 'var(--accent)' : 'var(--text-tertiary)',
                    color: 'var(--bg-primary)',
                    minWidth: 16, textAlign: 'center',
                  }}>
                    {headerUnread > 99 ? '99+' : headerUnread}
                  </span>
                )}
              </button>
            )}
            {gtdActive && ([
              { key: 'todo', label: t('gtd.state.todo') },
              { key: 'waiting', label: t('gtd.waiting') },
              { key: 'reference', label: t('gtd.state.reference') },
              { key: 'someday', label: t('gtd.state.someday') },
            ] satisfies Array<{ key: keyof typeof GTD_COLORS | 'waiting'; label: string }>).map(({ key, label }) => {
              const isActive = activeGtdTab === key;
              const color = GTD_COLORS[key === 'waiting' ? 'watch' : key];
              const chipBg = GTD_CHIP_BG[key === 'waiting' ? 'watch' : key];
              const badge = sectionBadge(gtdTabUnread[key]);
              return (
                <button
                  key={`gtd-${key}`}
                  onClick={() => setActiveGtdTab(isActive ? null : key)}
                  style={{
                    padding: '3px 11px', flexShrink: 0, borderRadius: 100,
                    border: `1px solid ${isActive ? color : 'var(--border)'}`,
                    background: isActive ? chipBg : 'none',
                    color: isActive ? color : 'var(--text-secondary)',
                    cursor: 'pointer', fontSize: 11, fontWeight: isActive ? 600 : 400,
                    whiteSpace: 'nowrap', transition: 'color 0.15s, border-color 0.15s',
                    display: 'flex', alignItems: 'center', gap: 5,
                  }}
                >
                  {label}
                  {badge && (
                    <span style={{
                      fontSize: 10, fontWeight: 600, lineHeight: 1,
                      padding: '1px 5px', borderRadius: 100,
                      background: isActive ? color : 'var(--text-tertiary)',
                      color: 'var(--bg-primary)', minWidth: 16, textAlign: 'center',
                    }}>
                      {badge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          {!isMobile && catScrollEdges.right && (
            <button
              onClick={() => { catScrollRef.current?.scrollBy({ left: 120, behavior: 'smooth' }); }}
              style={{
                position: 'absolute', right: 0, top: 0, bottom: 0, width: 32, zIndex: 1,
                background: 'linear-gradient(to left, var(--bg-secondary) 55%, transparent)',
                border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center',
                justifyContent: 'flex-end', paddingRight: 6, color: 'var(--text-tertiary)',
              }}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><polyline points="9 18 15 12 9 6"/></svg>
            </button>
          )}
        </div>
      )}

      {/* Message list */}
      <div style={{ flex: 1, overflow: 'hidden', position: 'relative' }}>
        <div
          data-testid="message-list-scroll"
          ref={listRef}
          onScroll={handleScroll}
          onKeyDown={handleListKeyDown}
          tabIndex={0}
          style={{ height: '100%', overflowY: 'auto', overflowX: 'hidden', outline: 'none', overscrollBehavior: 'contain' }}
        >
          {showGtdTab ? <GtdTabList /> : (<>
          {/* Pull-to-refresh indicator */}
          {isMobile && (
            <div style={{
              height: pullDistance,
              display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'flex-end',
              paddingBottom: pullDistance > 8 ? 8 : 0,
              overflow: 'hidden',
              transition: pullDistance === 0 ? 'height 0.25s ease' : 'none',
              pointerEvents: 'none',
              gap: 4,
            }}>
              <div style={{
                opacity: Math.min(pullDistance / 32, 1),
                transform: syncing ? 'none' : `rotate(${pullDistance >= 64 ? 180 : 0}deg)`,
                transition: 'transform 0.2s ease',
                color: 'var(--accent)',
                display: 'flex',
              }}>
                {syncing ? (
                  <div style={{
                    width: 20, height: 20, borderRadius: '50%',
                    border: '2px solid var(--border)', borderTopColor: 'var(--accent)',
                    animation: 'spin 0.8s linear infinite',
                  }} />
                ) : (
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                    <polyline points="6 9 12 15 18 9"/>
                  </svg>
                )}
              </div>
              {pullDistance > 20 && !syncing && (
                <div style={{
                  fontSize: 11, color: 'var(--accent)', fontWeight: 500,
                  opacity: Math.min((pullDistance - 20) / 20, 1),
                  transition: 'opacity 0.1s',
                }}>
                  {pullDistance >= 64 ? t('messageList.releaseToSync') : t('messageList.pullToSync')}
                </div>
              )}
            </div>
          )}
        {/* ── Folder search results ─────────────────────────── */}
        {folderSearchResults.length > 0 && (
          <div style={{ borderBottom: '1px solid var(--border)' }}>
            <div style={{
              padding: '8px 14px 4px',
              fontSize: 11, fontWeight: 600, letterSpacing: '0.05em',
              color: 'var(--text-tertiary)', textTransform: 'uppercase',
            }}>
              {t('messageList.foldersHeading')}
            </div>
            {folderSearchResults.map(folder => {
              const isFav = favoriteFolders.some(f => f.accountId === folder.accountId && f.path === folder.path);
              return (
                <div
                  key={`${folder.accountId}/${folder.path}`}
                  data-folder-result={folder.path}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 8,
                    padding: '7px 14px', cursor: 'pointer',
                    borderBottom: '1px solid var(--border-subtle)',
                  }}
                  onClick={() => {
                    setSelectedAccount(folder.accountId, folder.path);
                    setSearchQuery('');
                    setMobileSidebarOpen(false);
                  }}
                  onMouseEnter={e => { e.currentTarget.style.background = 'var(--bg-tertiary)'; prefetchMailView(folder.accountId, folder.path); }}
                  onMouseLeave={e => e.currentTarget.style.background = ''}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.75" style={{ flexShrink: 0 }}>
                    <path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/>
                  </svg>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 13, color: 'var(--text-primary)', fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {folderLabel(folder, t, accounts.find(a => a.id === folder.accountId)?.folder_mappings)}
                    </div>
                    {folder.accountName && (
                      <div style={{ fontSize: 11, color: 'var(--text-tertiary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {folder.accountName}
                      </div>
                    )}
                  </div>
                  <button
                    title={isFav ? t('sidebar.folderMenu.unfavorite') : t('sidebar.folderMenu.favorite')}
                    onClick={e => {
                      e.stopPropagation();
                      if (isFav) {
                        removeFavoriteFolder({ accountId: folder.accountId, path: folder.path });
                      } else {
                        addFavoriteFolder({ accountId: folder.accountId, path: folder.path, name: folder.name || folder.path });
                      }
                    }}
                    style={{
                      background: 'none', border: 'none', cursor: 'pointer', flexShrink: 0,
                      padding: '2px 4px', color: isFav ? 'var(--amber)' : 'var(--text-tertiary)',
                      display: 'flex', alignItems: 'center',
                    }}
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill={isFav ? 'var(--amber)' : 'none'} stroke="currentColor" strokeWidth="1.75">
                      <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>
                    </svg>
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {(loadingMessages || (searchInProgress && !!searchQuery.trim())) && displayMessages.length === 0 && (
          <div>
            {Array.from({ length: 7 }).map((_, i) => (
              <div key={i} style={{
                display: 'flex', alignItems: 'center', gap: 12,
                padding: '12px 14px', borderBottom: '1px solid var(--border-subtle)',
                opacity: 1 - i * 0.1,
              }}>
                <div className="skeleton-line" style={{ width: 36, height: 36, borderRadius: '50%', flexShrink: 0 }} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="skeleton-line" style={{ height: 12, width: `${55 + (i % 3) * 15}%`, marginBottom: 8 }} />
                  <div className="skeleton-line" style={{ height: 11, width: `${70 + (i % 2) * 20}%` }} />
                </div>
                <div className="skeleton-line" style={{ width: 36, height: 11, flexShrink: 0, borderRadius: 4 }} />
              </div>
            ))}
          </div>
        )}

        {!loadingMessages && !(searchInProgress && !!searchQuery.trim()) && displayMessages.length === 0 && (
          <EmptyState
            folderSyncing={folderSyncing}
            searchQuery={searchQuery}
            unreadOnly={unreadOnly}
            selectedFolder={selectedFolder}
            accounts={accounts}
            onClearSearch={() => { setSearchQuery(''); }}
            onShowAll={() => setUnreadOnly(false)}
            onCompose={() => openCompose({ accountId: selectedAccountId || undefined })}
          />
        )}

        {/* ── Bulk-action toolbar ───────────────────────────── */}
        {selectionMode && (
          <div style={{
            position: 'sticky', top: 0, zIndex: 10,
            display: 'flex', alignItems: 'center', gap: 6,
            padding: '7px 10px',
            background: 'var(--bg-elevated)',
            borderBottom: '1px solid var(--border)',
            boxShadow: '0 2px 8px rgba(0,0,0,0.18)',
          }}>
            {/* Select-all checkbox */}
            <input
              type="checkbox"
              checked={allSelected}
              onChange={e => e.target.checked ? selectAll(displayMessages) : clearSelection()}
              title={allSelected ? t('messageList.deselectAll') : t('messageList.selectAll')}
              style={{ cursor: 'pointer', accentColor: 'var(--accent)', flexShrink: 0 }}
            />
            <span style={{ fontSize: 12, color: 'var(--text-secondary)', flex: 1, userSelect: 'none' }}>
              {t('messageList.selectedCount', { count: selectedCount })}
            </span>

            {/* Mark read / unread button */}
            <BulkBtn
              title={bulkMarkAsRead ? t('messageList.markReadSelected') : t('messageList.markUnreadSelected')}
              onClick={() => handleBulkMarkRead([...selectedIds], selectedMsgs)}
            >
              {bulkMarkAsRead ? (
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path strokeLinecap="round" d="M22,9v9c0,1.1-.9,2-2,2H4c-1.1,0-2-.9-2-2v-9"/>
                  <polyline points="22 9 12 16 2 9"/>
                  <polyline points="2 9 12 2 22 9"/>
                </svg>
              ) : (
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path strokeLinecap="round" d="M22,10.91v7.09c0,1.1-.9,2-2,2H4c-1.1,0-2-.9-2-2V6c0-1.1.9-2,2-2h11"/>
                  <polyline strokeLinecap="round" points="16.36 9.95 12 13 2 6"/>
                  <circle cx="19.96" cy="6" r="3" fill="var(--accent)" stroke="var(--accent)"/>
                </svg>
              )}
            </BulkBtn>

            {/* Archive button */}
            <BulkBtn
              title={t('messageList.archiveSelected')}
              onClick={() => handleBulkArchive([...selectedIds], selectedMsgs)}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <rect x="2" y="3" width="20" height="5" rx="1"/>
                <path d="M4 8v11a1 1 0 001 1h14a1 1 0 001-1V8"/>
                <polyline points="9 13 12 16 15 13"/>
                <line x1="12" y1="11" x2="12" y2="16"/>
              </svg>
            </BulkBtn>

            {/* Delete button */}
            <BulkBtn
              title={t('messageList.deleteSelected')}
              onClick={() => handleBulkDelete([...selectedIds], selectedMsgs)}
              danger
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <polyline points="3 6 5 6 21 6"/>
                <path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a1 1 0 011-1h4a1 1 0 011 1v2"/>
              </svg>
            </BulkBtn>

            {/* Move button + folder picker */}
            <div style={{ position: 'relative' }} ref={folderPickerRef}>
              <BulkBtn
                title={canMove ? t('messageList.moveToFolder') : t('messageList.moveToFolderDisabled')}
                onClick={() => handleOpenFolderPicker(selectedMsgs)}
                disabled={!canMove}
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/>
                </svg>
              </BulkBtn>

              {showFolderPicker && !isMobile && (<>
                <div onClick={() => setShowFolderPicker(false)} aria-hidden style={{ position: 'fixed', inset: 0, zIndex: 999 }} />
                <div ref={pickerMenuRef} style={{
                  position: 'fixed',
                  left: descale(pickerPos?.x ?? 0, uiScale), top: descale(pickerPos?.y ?? 0, uiScale),
                  visibility: pickerPos ? 'visible' : 'hidden',
                  background: 'var(--bg-elevated)',
                  border: '1px solid var(--border)',
                  borderRadius: 8,
                  boxShadow: 'var(--shadow-popover)',
                  minWidth: 200, maxWidth: 320,
                  zIndex: 1000,
                }}>
                  {pickerLoading ? (
                    <div style={{ padding: '20px 16px', textAlign: 'center', color: 'var(--text-tertiary)', fontSize: 12 }}>
                      {t('common.loading')}
                    </div>
                  ) : pickerFolders.length === 0 ? (
                    <div style={{ padding: '20px 16px', textAlign: 'center', color: 'var(--text-tertiary)', fontSize: 12 }}>
                      {t('contextMenu.folders.empty')}
                    </div>
                  ) : (
                    <>
                      <div style={{ padding: '6px 8px', borderBottom: '1px solid var(--border-subtle)' }}>
                        <input
                          autoFocus
                          value={pickerSearch}
                          onChange={e => setPickerSearch(e.target.value)}
                          placeholder={t('contextMenu.folders.search')}
                          style={{
                            width: '100%', boxSizing: 'border-box',
                            padding: '5px 8px', fontSize: 12,
                            background: 'var(--bg-tertiary)', border: '1px solid var(--border)',
                            borderRadius: 5, color: 'var(--text-primary)',
                            outline: 'none',
                          }}
                        />
                      </div>
                      <div style={{ maxHeight: 285, overflowY: 'auto' }}>
                      {(() => {
                        const q = pickerSearch.trim().toLowerCase();
                        const displayed = pickerFolders
                          .filter(f => f.path !== selectedFolder && (!q || `${folderLabel(f, t, pickerFolderMappings)} ${f.path}`.toLowerCase().includes(q)));
                        return displayed.length === 0 ? (
                          <div style={{ padding: '12px 12px', textAlign: 'center', color: 'var(--text-tertiary)', fontSize: 12 }}>
                            {t('contextMenu.folders.empty')}
                          </div>
                        ) : (
                          <>
                            {!q && (
                              <div style={{ padding: '8px 12px 4px', fontSize: 10, fontWeight: 600, color: 'var(--text-tertiary)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                                {t('messageList.moveToFolder')}
                              </div>
                            )}
                            {displayed.map(f => (
                              <button
                                key={f.path}
                                onClick={() => handleBulkMove([...selectedIds], selectedMsgs, f.path)}
                                style={{
                                  display: 'flex', alignItems: 'center', gap: 8,
                                  width: '100%', padding: '8px 12px',
                                  background: 'none', border: 'none',
                                  color: 'var(--text-primary)', fontSize: 13,
                                  cursor: 'pointer', textAlign: 'left',
                                  transition: 'background 0.1s',
                                }}
                                onMouseEnter={e => e.currentTarget.style.background = 'var(--bg-tertiary)'}
                                onMouseLeave={e => e.currentTarget.style.background = 'none'}
                              >
                                <span style={{ color: 'var(--text-tertiary)', flexShrink: 0 }}>
                                  <FolderIcon specialUse={f.special_use} />
                                </span>
                                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                  {folderLabel(f, t, pickerFolderMappings)}
                                </span>
                              </button>
                            ))}
                          </>
                        );
                      })()}
                      </div>
                    </>
                  )}
                </div>
              </>)}
              {/* Mobile folder picker — bottom sheet */}
              {showFolderPicker && isMobile && (
                <>
                  <div
                    onClick={() => setShowFolderPicker(false)}
                    style={{
                      position: 'fixed', inset: 0, zIndex: 3000,
                      background: 'var(--overlay-scrim)',
                      backdropFilter: 'blur(4px)', WebkitBackdropFilter: 'blur(4px)',
                    }}
                  />
                  <div style={{
                    position: 'fixed', left: 0, right: 0, bottom: 0,
                    zIndex: 3001,
                    background: 'var(--bg-secondary)',
                    borderRadius: '16px 16px 0 0',
                    boxShadow: '0 -4px 32px rgba(0,0,0,0.4), 0 0 0 1px rgba(255,255,255,0.04)',
                    paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 8px)',
                    animation: 'sheet-enter 0.2s cubic-bezier(0.34,1.56,0.64,1)',
                  }}>
                    {/* Drag handle */}
                    <div style={{ display: 'flex', justifyContent: 'center', padding: '12px 0 4px' }}>
                      <div style={{ width: 36, height: 4, borderRadius: 2, background: 'var(--border)' }} />
                    </div>
                    {/* Title */}
                    <div style={{ padding: '4px 20px 12px', fontSize: 15, fontWeight: 600, color: 'var(--text-primary)' }}>
                      {t('messageList.moveToFolder')}
                    </div>
                    <div style={{ padding: '0 20px 12px' }}>
                      <input
                        value={pickerSearch}
                        onChange={e => setPickerSearch(e.target.value)}
                        placeholder={t('contextMenu.folders.search')}
                        style={{
                          width: '100%', boxSizing: 'border-box',
                          padding: '8px 12px', fontSize: 14,
                          background: 'var(--bg-tertiary)', border: '1px solid var(--border)',
                          borderRadius: 8, color: 'var(--text-primary)',
                          outline: 'none',
                        }}
                      />
                    </div>
                    <div style={{ borderTop: '1px solid var(--border-subtle)', overflowY: 'auto', maxHeight: '60vh' }}>
                      {pickerLoading ? (
                        <div style={{ padding: '24px', textAlign: 'center', color: 'var(--text-tertiary)', fontSize: 13 }}>
                          {t('common.loading')}
                        </div>
                      ) : pickerFolders.length === 0 ? (
                        <div style={{ padding: '24px', textAlign: 'center', color: 'var(--text-tertiary)', fontSize: 13 }}>
                          {t('contextMenu.folders.empty')}
                        </div>
                      ) : (() => {
                        const q = pickerSearch.trim().toLowerCase();
                        const displayed = pickerFolders
                          .filter(f => f.path !== selectedFolder && (!q || `${folderLabel(f, t, pickerFolderMappings)} ${f.path}`.toLowerCase().includes(q)));
                        return displayed.length === 0 ? (
                          <div style={{ padding: '24px', textAlign: 'center', color: 'var(--text-tertiary)', fontSize: 13 }}>
                            {t('contextMenu.folders.empty')}
                          </div>
                        ) : displayed.map(f => (
                          <button
                            key={f.path}
                            onClick={() => { handleBulkMove([...selectedIds], selectedMsgs, f.path); setShowFolderPicker(false); }}
                            style={{
                              display: 'flex', alignItems: 'center', gap: 14,
                              width: '100%', minHeight: 48,
                              padding: '0 20px',
                              background: 'none', border: 'none',
                              borderBottom: '1px solid var(--border-subtle)',
                              color: 'var(--text-primary)', fontSize: 15,
                              cursor: 'pointer', textAlign: 'left',
                            }}
                          >
                            <span style={{ color: 'var(--text-tertiary)', flexShrink: 0 }}>
                              <FolderIcon specialUse={f.special_use} />
                            </span>
                            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {folderLabel(f, t, pickerFolderMappings)}
                            </span>
                          </button>
                        ));
                      })()}
                    </div>
                  </div>
                </>
              )}
            </div>

            {/* Clear selection */}
            <button
              onClick={clearSelection}
              title={t('messageList.clearSelection')}
              style={{
                background: 'none', border: 'none', cursor: 'pointer',
                color: 'var(--text-tertiary)', display: 'flex', alignItems: 'center',
                padding: 4, borderRadius: 4,
              }}
              onMouseEnter={e => e.currentTarget.style.color = 'var(--text-primary)'}
              onMouseLeave={e => e.currentTarget.style.color = 'var(--text-tertiary)'}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
              </svg>
            </button>
          </div>
        )}

        {/* Virtualized rows: only the rows around the viewport stay mounted.
            The wrapper keeps the full list height and every row reports its
            measured height, so expanded threads and previews stay exact. */}
        <div
          ref={virtualRowsRef}
          data-testid="message-list-virtual-rows"
          style={{ position: 'relative', height: virtualizer.getTotalSize() }}
        >
          {virtualizer.getVirtualItems().map(virtualRow => {
            const message = displayMessages[virtualRow.index];
            if (!message) return null;
            const tid = message.thread_id || message.id;
            return (
              <div
                key={virtualRow.key}
                data-index={virtualRow.index}
                ref={virtualizer.measureElement}
                style={{
                  position: 'absolute', top: 0, left: 0, width: '100%',
                  transform: `translateY(${virtualRow.start - listScrollMargin}px)`,
                }}
              >
                {threadedView && !searchQuery.trim() ? (
                  <ThreadRow
                    message={message}
                    isExpanded={expandedThreadId === tid}
                    threadMsgs={threadMessages[tid] || null}
                    isLoadingThread={loadingThread === tid}
                    selectedMessageId={selectedMessageId}
                    lastViewedMessageId={lastViewedMessageId}
                    showAccount={false} /* No per-account dot on unified rows: it added noise beside the unread indicator; the account is visible in the message pane header. */
                    isNarrow={isNarrow}
                    onThreadClick={onThreadRowClick}
                    showMobileAvatars={showMobileAvatars}
                    showMessagePreviews={showMessagePreviews}
                    onSelect={onRowSelect}
                    onOpenWindow={!isMobile ? onRowOpenWindow : undefined}
                    onMarkRead={onThreadMarkRead}
                    onStar={onRowStar}
                    onDelete={onRowDelete}
                    hoverQuickActions={hoverQuickActions}
                    onContextMenu={onRowContextMenu}
                    onMove={handleRowMove}
                    isMobile={isMobile}
                    swipeLeftAction={swipeLeftAction}
                    swipeRightAction={swipeRightAction}
                    onSwipeLeft={selectionMode || swipeLeftAction === 'disabled' ? undefined : onRowSwipeLeft}
                    onSwipeRight={selectionMode || swipeRightAction === 'disabled' ? undefined : onRowSwipeRight}
                    isChecked={selectedIds.has(message.id)}
                    selectionMode={selectionMode}
                    onToggleSelect={handleRowToggleSelect}
                    onRangeSelect={handleRangeSelect}
                    onLongPress={isMobile ? onRowLongPress : undefined}
                    accounts={accounts}
                  />
                ) : (
                  <MessageRow
                    message={message}
                    selected={message.id === selectedMessageId}
                    lastViewed={lastViewedMessageId === message.id && selectedMessageId !== message.id}
                    isChecked={selectedIds.has(message.id)}
                    selectionMode={selectionMode}
                    showAccount={false} /* No per-account dot on unified rows: it added noise beside the unread indicator; the account is visible in the message pane header. */
                    isNarrow={isNarrow}
                    onSelect={onRowSelect}
                    onOpenWindow={!isMobile ? onRowOpenWindow : undefined}
                    onToggleSelect={handleRowToggleSelect}
                    onRangeSelect={handleRangeSelect}
                    onAvatarClick={!isMobile ? handleAvatarClick : undefined}
                    showMobileAvatars={showMobileAvatars}
                    showMessagePreviews={showMessagePreviews}
                    onMarkRead={onRowMarkRead}
                    onStar={onRowStar}
                    onDelete={onRowDelete}
                    hoverQuickActions={hoverQuickActions}
                    onContextMenu={onRowContextMenu}
                    onMove={handleRowMove}
                    onDragStart={handleRowDragStart}
                    isMobile={isMobile}
                    swipeLeftAction={swipeLeftAction}
                    swipeRightAction={swipeRightAction}
                    onSwipeLeft={selectionMode || swipeLeftAction === 'disabled' ? undefined : onRowSwipeLeft}
                    onSwipeRight={selectionMode || swipeRightAction === 'disabled' ? undefined : onRowSwipeRight}
                    onLongPress={isMobile ? onRowLongPress : undefined}
                  />
                )}
              </div>
            );
          })}
        </div>

        {contextMenu && (
          <ContextMenu
            x={contextMenu.x}
            y={contextMenu.y}
            message={contextMenu.message}
            defaultMoveView={contextMenu.defaultMoveView}
            onClose={() => setContextMenu(null)}
            onAction={(action, data) => handleContextAction(action, contextMenu.message, typeof data === 'string' ? data : undefined)}
          />
        )}

        {/* Infinite scroll footer */}
        {scrollMode === 'infinite' && (<>
          {/* Search mode: load more search results */}
          {searchQuery.trim() ? (<>
            {searchLoadingMore && (
              <div style={{ padding: '16px', textAlign: 'center', color: 'var(--text-tertiary)', fontSize: 12 }}>
                <div style={{
                  width: 16, height: 16, margin: '0 auto 6px',
                  border: '2px solid var(--border)', borderTopColor: 'var(--accent)',
                  borderRadius: '50%', animation: 'spin 0.8s linear infinite', display: 'inline-block',
                }} />
                <div>{t('common.loading')}</div>
              </div>
            )}
            {!searchLoadingMore && searchHasMore && displayMessages.length > 0 && (
              <div style={{ padding: '12px 16px', textAlign: 'center' }}>
                <button
                  onClick={loadMoreSearch}
                  style={{
                    padding: '7px 20px', background: 'transparent',
                    border: '1px solid var(--border)', borderRadius: 7,
                    color: 'var(--text-secondary)', cursor: 'pointer', fontSize: 12,
                    transition: 'all 0.1s',
                  }}
                  onMouseEnter={e => { e.currentTarget.style.borderColor = 'var(--accent)'; e.currentTarget.style.color = 'var(--accent)'; }}
                  onMouseLeave={e => { e.currentTarget.style.borderColor = 'var(--border)'; e.currentTarget.style.color = 'var(--text-secondary)'; }}
                >
                  {t('messageList.loadMore')}
                </button>
              </div>
            )}
            {!searchLoadingMore && !searchHasMore && displayMessages.length > 0 && (
              <div style={{ padding: '16px', textAlign: 'center', color: 'var(--text-tertiary)', fontSize: 11 }}>
                {t('messageList.noMoreMessages')}
              </div>
            )}
          </>) : (<>
            {/* Regular message list: load more normal messages */}
            {loadingMessages && displayMessages.length > 0 && (
              <div style={{ padding: '16px', textAlign: 'center', color: 'var(--text-tertiary)', fontSize: 12 }}>
                <div style={{
                  width: 16, height: 16, margin: '0 auto 6px',
                  border: '2px solid var(--border)', borderTopColor: 'var(--accent)',
                  borderRadius: '50%', animation: 'spin 0.8s linear infinite', display: 'inline-block',
                }} />
                <div>{t('common.loading')}</div>
              </div>
            )}
            {!loadingMessages && hasMoreMessages && displayMessages.length > 0 && (
              <div style={{ padding: '12px 16px', textAlign: 'center' }}>
                <button
                  onClick={loadMore}
                  style={{
                    padding: '7px 20px', background: 'transparent',
                    border: '1px solid var(--border)', borderRadius: 7,
                    color: 'var(--text-secondary)', cursor: 'pointer', fontSize: 12,
                    transition: 'all 0.1s',
                  }}
                  onMouseEnter={e => { e.currentTarget.style.borderColor = 'var(--accent)'; e.currentTarget.style.color = 'var(--accent)'; }}
                  onMouseLeave={e => { e.currentTarget.style.borderColor = 'var(--border)'; e.currentTarget.style.color = 'var(--text-secondary)'; }}
                >
                  {t('messageList.loadMore')}
                </button>
              </div>
            )}
            {!loadingMessages && !hasMoreMessages && displayMessages.length > 0 && (
              <div style={{ padding: '16px', textAlign: 'center', color: 'var(--text-tertiary)', fontSize: 11 }}>
                {t('messageList.noMoreMessages')}
              </div>
            )}
          </>)}
        </>)}

        {/* Pagination footer */}
        {scrollMode === 'paginated' && !loadingMessages && messagesTotal > 0 && (() => {
          const totalPages = Math.ceil(messagesTotal / pageSize) || 1;
          // `total` is exact only for the page that reported it; a later page can
          // prove there is another one through hasMore even when the retained
          // total still says this is the last page.
          const canGoNext = currentPage < totalPages || hasMoreMessages;
          const btnStyle = (disabled: boolean) => ({
            padding: '5px 14px', fontSize: 12, borderRadius: 6, cursor: disabled ? 'default' : 'pointer',
            background: disabled ? 'transparent' : 'var(--bg-tertiary)',
            border: '1px solid var(--border)',
            color: disabled ? 'var(--text-tertiary)' : 'var(--text-secondary)',
            transition: 'all 0.1s',
          });
          return (
            <div style={{
              padding: '10px 16px', display: 'flex', alignItems: 'center',
              justifyContent: 'space-between', borderTop: '1px solid var(--border-subtle)',
              flexShrink: 0,
            }}>
              <button
                onClick={() => loadPage(currentPage - 1)}
                disabled={currentPage <= 1}
                style={btnStyle(currentPage <= 1)}
                onMouseEnter={e => { if (currentPage > 1) { e.currentTarget.style.borderColor = 'var(--accent)'; e.currentTarget.style.color = 'var(--accent)'; }}}
                onMouseLeave={e => { e.currentTarget.style.borderColor = 'var(--border)'; e.currentTarget.style.color = currentPage <= 1 ? 'var(--text-tertiary)' : 'var(--text-secondary)'; }}
              >← {t('messageList.prevPage')}</button>
              <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                {t('messageList.pageOf', { current: currentPage, total: totalPages })}
              </span>
              <button
                onClick={() => loadPage(currentPage + 1)}
                disabled={!canGoNext}
                style={btnStyle(!canGoNext)}
                onMouseEnter={e => { if (canGoNext) { e.currentTarget.style.borderColor = 'var(--accent)'; e.currentTarget.style.color = 'var(--accent)'; }}}
                onMouseLeave={e => { e.currentTarget.style.borderColor = 'var(--border)'; e.currentTarget.style.color = !canGoNext ? 'var(--text-tertiary)' : 'var(--text-secondary)'; }}
              >{t('messageList.nextPage')} →</button>
            </div>
          );
        })()}
        </>)}
        {isMobile && <div aria-hidden="true" style={{ height: 'calc(var(--mobile-nav-height) + var(--sab) + 84px)' }} />}
        </div>

        {/* Scroll-to-top button — desktop only (mobile handled in FAB container below) */}
        {!isMobile && showScrollTop && (
          <button
            onClick={() => { if (listRef.current) listRef.current.scrollTo({ top: 0, behavior: 'smooth' }); }}
            title={t('messageList.backToTop')}
            style={{
              position: 'absolute', bottom: 20, right: 16, zIndex: 20,
              width: 36, height: 36, borderRadius: '50%',
              background: 'var(--bg-elevated)', border: '1px solid var(--border)',
              color: 'var(--text-secondary)', cursor: 'pointer',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              boxShadow: 'var(--shadow-soft)',
              transition: 'color 0.15s, border-color 0.15s',
              animation: 'fade-in 0.15s ease',
            }}
            onMouseEnter={e => { e.currentTarget.style.color = 'var(--accent)'; e.currentTarget.style.borderColor = 'var(--accent)'; }}
            onMouseLeave={e => { e.currentTarget.style.color = 'var(--text-secondary)'; e.currentTarget.style.borderColor = 'var(--border)'; }}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
              <polyline points="18 15 12 9 6 15"/>
            </svg>
          </button>
        )}
      </div>

      {/* Undo bar — anchored to the bottom of the list panel on desktop */}
      {!isMobile && undoableNotifications.map((n, i) => (
        <UndoBar
          key={n.id}
          notification={n}
          onDismiss={() => removeNotification(n.id)}
          showTopBorder={i === 0}
        />
      ))}

      {/* Mobile actions — bottom navigation already provides the compose action */}
      {isMobile && (
        <div style={{
          position: 'fixed',
          bottom: mobileNavigationPosition === 'bottom' ? 'calc(var(--sab) + 72px)' : 'calc(var(--sab) + 20px)',
          right: 20,
          zIndex: 200,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: 12,
          pointerEvents: 'none',
        }}>
          {showScrollTop && (
            <button
              onClick={() => { if (listRef.current) listRef.current.scrollTo({ top: 0, behavior: 'smooth' }); }}
              title={t('messageList.backToTop')}
              style={{
                pointerEvents: 'auto',
                width: 44, height: 44, borderRadius: '50%',
                background: 'var(--bg-elevated)', border: '1px solid var(--border)',
                color: 'var(--text-secondary)', cursor: 'pointer',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                boxShadow: 'var(--shadow-soft)',
                animation: 'fade-in 0.15s ease',
              }}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                <polyline points="18 15 12 9 6 15"/>
              </svg>
            </button>
          )}
          <MobileFloatingAction inline visible={fabVisible} icon="compose" label={t('messageList.composeAriaLabel')} onClick={() => openCompose({ accountId: selectedAccountId || undefined })} />
        </div>
      )}
    </div>
  );
}

function UndoBar({ notification, onDismiss, showTopBorder }: UndoBarProps) {
  const { t } = useTranslation();
  const [exiting, setExiting] = useState(false);

  const onDismissRef = useRef(onDismiss);
  useEffect(() => {
    onDismissRef.current = onDismiss;
  }, [onDismiss]);

  const dismiss = useCallback(() => {
    setExiting(true);
    setTimeout(() => onDismissRef.current(), 190);
  }, []);

  const handleUndo = () => {
    notification.onUndo?.();
    dismiss();
  };

  useEffect(() => {
    const timer = setTimeout(dismiss, notification.undoDurationMs ?? UNDO_WINDOW_MS);
    return () => clearTimeout(timer);
  }, [dismiss, notification.undoDurationMs]);

  return (
    <div
      className={exiting ? 'action-bar-exit' : 'action-bar-enter'}
      style={{
        flexShrink: 0,
        position: 'relative',
        overflow: 'hidden',
        borderTop: showTopBorder ? '1px solid var(--border-subtle)' : 'none',
        padding: '9px 16px',
        display: 'flex', alignItems: 'center', gap: 10,
        background: 'var(--bg-primary)',
      }}
    >
      <div style={{
        position: 'absolute', bottom: 0, left: 0,
        height: 2, background: 'var(--accent)',
        animation: `action-bar-progress ${notification.undoDurationMs || UNDO_WINDOW_MS}ms linear forwards`,
      }} />
      <span style={{
        flex: 1, minWidth: 0,
        fontSize: 13, color: 'var(--text-secondary)',
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      }}>
        {notification.title}
      </span>
      <button
        onClick={handleUndo}
        style={{
          background: 'none', border: 'none',
          color: 'var(--accent)', fontSize: 13, fontWeight: 600,
          cursor: 'pointer', padding: '2px 4px', flexShrink: 0,
        }}
        onMouseEnter={e => { e.currentTarget.style.opacity = '0.75'; }}
        onMouseLeave={e => { e.currentTarget.style.opacity = '1'; }}
      >
        {t('common.undo')}
      </button>
      <button
        onClick={dismiss}
        aria-label={t('common.dismiss')}
        style={{
          background: 'none', border: 'none',
          color: 'var(--text-tertiary)', cursor: 'pointer',
          padding: 2, display: 'flex', flexShrink: 0,
          transition: 'color 0.15s',
        }}
        onMouseEnter={e => { e.currentTarget.style.color = 'var(--text-primary)'; }}
        onMouseLeave={e => { e.currentTarget.style.color = 'var(--text-tertiary)'; }}
      >
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
          <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
        </svg>
      </button>
    </div>
  );
}

/** The placeholder shown when the list has nothing to show. */
interface EmptyStateProps {
  folderSyncing: boolean;
  searchQuery: string;
  unreadOnly: boolean;
  selectedFolder: string | null | undefined;
  accounts: StoreState['accounts'];
  onClearSearch: () => void;
  onShowAll: () => void;
  onCompose: () => void;
}

function EmptyState({ folderSyncing, searchQuery, unreadOnly, selectedFolder, accounts, onClearSearch, onShowAll, onCompose }: EmptyStateProps) {
  const { t } = useTranslation();

  if (folderSyncing) {
    return (
      <div style={{ padding: '60px 40px', textAlign: 'center', color: 'var(--text-tertiary)' }}>
        <div style={{
          width: 24, height: 24, margin: '0 auto 12px',
          border: '2px solid var(--border)', borderTopColor: 'var(--accent)',
          borderRadius: '50%', animation: 'spin 0.8s linear infinite',
        }} />
        <div style={{ fontSize: 14 }}>{t('common.loading')}</div>
      </div>
    );
  }

  if (searchQuery) {
    return (
      <div style={{ padding: '60px 24px', textAlign: 'center' }}>
        <div style={{
          width: 48, height: 48, borderRadius: 14, margin: '0 auto 16px',
          background: 'var(--bg-secondary)', display: 'flex', alignItems: 'center', justifyContent: 'center',
          color: 'var(--text-tertiary)',
        }}>
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
            <circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>
          </svg>
        </div>
        <div style={{ fontSize: 15, fontWeight: 500, color: 'var(--text-primary)', marginBottom: 6 }}>{t('messageList.noSearchResults')}</div>
        <div style={{ fontSize: 13, color: 'var(--text-tertiary)', marginBottom: 20 }}>
          {t('messageList.noSearchResultsDesc', { query: searchQuery })}
        </div>
        <button onClick={onClearSearch} style={{
          padding: '7px 18px', borderRadius: 8, border: '1px solid var(--border)',
          background: 'transparent', color: 'var(--text-secondary)', cursor: 'pointer', fontSize: 13,
        }}>{t('messageList.clearSearch')}</button>
      </div>
    );
  }

  if (unreadOnly) {
    return (
      <div style={{ padding: '60px 24px', textAlign: 'center' }}>
        <div style={{
          width: 48, height: 48, borderRadius: 14, margin: '0 auto 16px',
          background: 'var(--bg-secondary)', display: 'flex', alignItems: 'center', justifyContent: 'center',
          color: 'var(--accent)',
        }}>
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
            <polyline points="20 6 9 17 4 12"/>
          </svg>
        </div>
        <div style={{ fontSize: 15, fontWeight: 500, color: 'var(--text-primary)', marginBottom: 6 }}>{t('messageList.emptyInbox')}</div>
        <div style={{ fontSize: 13, color: 'var(--text-tertiary)', marginBottom: 20 }}>{t('messageList.emptyInboxDesc')}</div>
        <button onClick={onShowAll} style={{
          padding: '7px 18px', borderRadius: 8, border: '1px solid var(--border)',
          background: 'transparent', color: 'var(--text-secondary)', cursor: 'pointer', fontSize: 13,
        }}>{t('messageList.showAll')}</button>
      </div>
    );
  }

  if (!accounts.length) {
    return (
      <div style={{ padding: '60px 24px', textAlign: 'center' }}>
        <div style={{
          width: 48, height: 48, borderRadius: 14, margin: '0 auto 16px',
          background: 'var(--bg-secondary)', display: 'flex', alignItems: 'center', justifyContent: 'center',
          color: 'var(--text-tertiary)',
        }}>
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
            <path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/>
            <polyline points="22,6 12,13 2,6"/>
          </svg>
        </div>
        <div style={{ fontSize: 15, fontWeight: 500, color: 'var(--text-primary)', marginBottom: 6 }}>{t('messageList.noAccounts')}</div>
        <div style={{ fontSize: 13, color: 'var(--text-tertiary)' }}>{t('messageList.noAccountsDesc')}</div>
      </div>
    );
  }

  const isInbox = !selectedFolder || selectedFolder === 'INBOX';
  return (
    <div style={{ padding: '60px 24px', textAlign: 'center' }}>
      <div style={{
        width: 48, height: 48, borderRadius: 14, margin: '0 auto 16px',
        background: 'var(--bg-secondary)', display: 'flex', alignItems: 'center', justifyContent: 'center',
        color: 'var(--text-tertiary)',
      }}>
        {isInbox ? (
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
            <polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/>
            <path d="M5.45 5.11L2 12v6a2 2 0 002 2h16a2 2 0 002-2v-6l-3.45-6.89A2 2 0 0016.76 4H7.24a2 2 0 00-1.79 1.11z"/>
          </svg>
        ) : (
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
            <path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/>
          </svg>
        )}
      </div>
      <div style={{ fontSize: 15, fontWeight: 500, color: 'var(--text-primary)', marginBottom: 6 }}>
        {isInbox ? t('messageList.emptyFolderInbox') : t('messageList.emptyFolder')}
      </div>
      <div style={{ fontSize: 13, color: 'var(--text-tertiary)', marginBottom: isInbox ? 20 : 0 }}>
        {isInbox ? t('messageList.emptyFolderInboxDesc') : t('messageList.emptyFolderDesc')}
      </div>
      {isInbox && (
        <button onClick={onCompose} style={{
          padding: '7px 18px', borderRadius: 8, border: 'none',
          background: 'var(--accent)', color: 'var(--accent-text)', cursor: 'pointer', fontSize: 13, fontWeight: 500,
        }}>{t('sidebar.compose')}</button>
      )}
    </div>
  );
}

interface ThreadRowProps {
  message: StoreMessageRow;
  isExpanded?: boolean;
  threadMsgs?: StoreMessageRow[] | null;
  isLoadingThread?: boolean;
  selectedMessageId?: string | null;
  lastViewedMessageId?: string | null;
  showAccount?: boolean;
  isNarrow?: boolean;
  onThreadClick?: (message: StoreMessageRow) => void;
  showMobileAvatars?: boolean;
  showMessagePreviews?: boolean;
  onSelect?: (message: StoreMessageRow) => void | Promise<void>;
  onOpenWindow?: (message: StoreMessageRow) => void;
  onMarkRead: (event: React.MouseEvent, message: StoreMessageRow) => void;
  onStar: (event: React.MouseEvent, message: StoreMessageRow) => void;
  onDelete: (event: React.MouseEvent, message: StoreMessageRow) => void;
  hoverQuickActions?: boolean;
  onContextMenu?: (event: React.MouseEvent, message: StoreMessageRow) => void;
  onMove: (event: React.MouseEvent, message: StoreMessageRow) => void;
  isMobile: boolean;
  swipeLeftAction?: string | null;
  swipeRightAction?: string | null;
  onSwipeLeft?: (message: StoreMessageRow) => void;
  onSwipeRight?: (message: StoreMessageRow) => void;
  isChecked?: boolean;
  selectionMode?: boolean;
  onToggleSelect?: (id: string) => void;
  onRangeSelect?: (id: string) => void;
  onLongPress?: (id: string) => void;
  accounts: Array<{ id: string; [key: string]: unknown }>;
}

interface MessageRowProps {
  message: StoreMessageRow;
  selected?: boolean;
  lastViewed?: boolean;
  isChecked?: boolean;
  selectionMode?: boolean;
  showAccount?: boolean;
  isNarrow?: boolean;
  onSelect?: (message: StoreMessageRow) => void | Promise<void>;
  onOpenWindow?: (message: StoreMessageRow) => void;
  onToggleSelect?: (id: string) => void;
  onRangeSelect?: (id: string) => void;
  onAvatarClick?: (id: string) => void;
  showMobileAvatars?: boolean;
  showMessagePreviews?: boolean;
  onMarkRead: (event: React.MouseEvent, message: StoreMessageRow) => void;
  onStar: (event: React.MouseEvent, message: StoreMessageRow) => void;
  onDelete: (event: React.MouseEvent, message: StoreMessageRow) => void;
  hoverQuickActions?: boolean;
  onContextMenu?: (event: React.MouseEvent, message: StoreMessageRow) => void;
  onMove: (event: React.MouseEvent, message: StoreMessageRow) => void;
  onDragStart: (event: React.DragEvent, message: StoreMessageRow) => void;
  isMobile: boolean;
  swipeLeftAction?: string | null;
  swipeRightAction?: string | null;
  onSwipeLeft?: (message: StoreMessageRow) => void;
  onSwipeRight?: (message: StoreMessageRow) => void;
  onLongPress?: (id: string) => void;
}


const ThreadRow = memo(function ThreadRow({ message, isExpanded, threadMsgs, isLoadingThread, selectedMessageId, lastViewedMessageId, showAccount, isNarrow, onThreadClick, showMobileAvatars, showMessagePreviews, onSelect, onOpenWindow, onMarkRead, onStar, onDelete, hoverQuickActions, onContextMenu, onMove, isMobile, swipeLeftAction, swipeRightAction, onSwipeLeft, onSwipeRight, isChecked, selectionMode, onToggleSelect, onRangeSelect, onLongPress, accounts }: ThreadRowProps) {
  const { t } = useTranslation();
  const [hovered, setHovered] = useState(false);
  // Cached membership is exact. Until interaction resolves it, retain aggregate
  // metadata only as a visual hint; never fetch or normalize from row render.
  const hasResolvedMembership = Array.isArray(threadMsgs);
  const normalizedChildren = hasResolvedMembership ? normalizedNativeThreadMembers(threadMsgs) : [];
  const displayChildren = hasResolvedMembership ? normalizedNativeThreadDisplayMembers(normalizedChildren) : [];
  const initialDisplayCount = Number(message.display_message_count ?? message.message_count ?? 1);
  const isExpandableThread = hasResolvedMembership
    ? displayChildren.length > 1
    : initialDisplayCount > 1;
  const messageCount = hasResolvedMembership ? displayChildren.length : initialDisplayCount;
  const unreadCount  = Number(message.unread_count) || 0;
  // The parent row shows the direction of the MOST RECENT unique child in the
  // account-local thread (not the first message, and not a thread-wide label).
  // latest_from_email is emitted by the backend (FIRST_VALUE ORDER BY date DESC);
  // fall back to the row's own from_email for older rows that predate the column.
  const parentAccount = accounts.find(account => account.id === message.account_id);
  const parentDirection = directionFromAddress(message.latest_from_email || message.from_email, accountOwnAddresses(parentAccount, message));
  const isOutgoing = parentDirection === 'outgoing';
  const showParentDirection = Boolean(parentDirection);

  const { contentRef, swipeBgLeftRef, swipeBgRightRef, tappedRef } = useSwipeRow({
    isMobile, message, onSwipeLeft, onSwipeRight, onLongPress,
    onTap: isMobile && !selectionMode ? onThreadClick : undefined,
  });

  const hasAvatar = !isNarrow && !isMobile;
  // Avatars render on desktop always, and on mobile when the user opts in (#213). Selection/
  // checkbox behaviour stays tied to hasAvatar (desktop only) — showAvatar only controls display,
  // so the mobile row keeps its own unread-dot/checkbox layout and the avatar is non-interactive.
  const showAvatar = hasAvatar || (isMobile && showMobileAvatars && !selectionMode);
  const avatarAsCheckbox = hasAvatar && selectionMode;
  // Selection follows the physical copy, including when RFC IDs are shared.
  const selectedHere = message.id === selectedMessageId
    || !!threadMsgs?.some(m => m.id === selectedMessageId);
  // The lingering "last viewed" glow is desktop-only (parity with the flat MessageRow, which
  // gates it with `lastViewed && !isMobile`). On mobile there is no persistent reading pane, so
  // a row staying highlighted after you swipe back from a message reads as a stuck selection.
  const isLastViewed = selectedHere
    || (!isMobile && (lastViewedMessageId === message.id
    || (lastViewedMessageId && threadMsgs?.some(m => m.id === lastViewedMessageId))));
  const bgDefault = isMobile ? 'var(--bg-primary)' : 'transparent';
  const rowBg = isChecked
    ? 'var(--accent-dim)'
    : (isExpanded ? 'var(--bg-secondary)' : (hovered ? 'var(--bg-tertiary)' : (isLastViewed ? 'var(--accent-glow)' : bgDefault)));
  const leftActionView = getSwipeActionView(swipeRightAction, message, t, unreadCount);
  const rightActionView = getSwipeActionView(swipeLeftAction, message, t, unreadCount);

  return (
    <div data-msgid={message.id} data-thread-parent-direction={parentDirection || undefined} style={{ borderBottom: '1px solid var(--border-subtle)' }}>
      {/* Swipe container wraps only the header row */}
      <div style={{ position: 'relative', overflow: 'hidden' }}>

      {isMobile && <SwipeBackground side="left" actionView={leftActionView} innerRef={swipeBgLeftRef} />}
      {isMobile && <SwipeBackground side="right" actionView={rightActionView} innerRef={swipeBgRightRef} />}

      {/* Thread header row */}
      <div
        ref={isMobile ? contentRef : undefined}
        className={isMobile ? 'no-callout' : undefined}
        onMouseEnter={() => !isMobile && setHovered(true)}
        onMouseLeave={() => !isMobile && setHovered(false)}
        data-thread-row-parent="true"
        data-unread={unreadCount > 0}
        tabIndex={selectionMode ? -1 : 0}
        role="button"
        aria-expanded={isExpandableThread ? isExpanded : undefined}
        onClick={selectionMode ? (e) => {
          if (e.shiftKey && onRangeSelect) { onRangeSelect(message.id); }
          else { onToggleSelect?.(message.id); }
        } : () => { if (tappedRef.current) { tappedRef.current = false; return; } onThreadClick?.(message); }}
        onKeyDown={selectionMode ? undefined : (e => {
          if (e.key !== 'Enter' && e.key !== ' ') return;
          e.preventDefault();
          onThreadClick?.(message);
        })}
        onContextMenu={!isMobile ? (e => onContextMenu?.(e, message)) : undefined}
        style={{
          display: 'flex', alignItems: 'flex-start', gap: 10,
          ...mailRowStyle(rowBg, true),
          willChange: isMobile ? 'transform' : undefined,
        }}
      >
        {/* Left indicator: checkbox in selection mode (narrow/mobile), unread dot otherwise */}
        {!hasAvatar ? (
          selectionMode ? (
            <div style={{
              position: 'absolute', left: 4, top: '50%', transform: 'translateY(-50%)',
              display: 'flex', alignItems: 'center',
            }}>
              <input
                type="checkbox"
                checked={isChecked}
                onChange={() => {}}
                onClick={e => { e.stopPropagation(); onToggleSelect?.(message.id); }}
                style={{ cursor: 'pointer', width: 14, height: 14, accentColor: 'var(--accent)' }}
              />
            </div>
          ) : (
            unreadCount > 0 && (
              <div className="unread-dot" style={{
                position: 'absolute', left: 3, top: '50%', transform: 'translateY(-50%)',
                width: 7, height: 7, borderRadius: '50%', background: 'var(--accent)',
              }} />
            )
          )
        ) : (
          !selectionMode && unreadCount > 0 && (
            <div className="unread-dot" style={{
              position: 'absolute', left: 3, top: '50%', transform: 'translateY(-50%)',
              width: 7, height: 7, borderRadius: '50%', background: 'var(--accent)',
            }} />
          )
        )}

        {/* Avatar — morphs into a checkbox when in selection mode (desktop); display-only on mobile.
            Display mode uses the tinted-avatar recipe from the mock-up: color+'22' fill,
            1.5px color+'55' ring, colored initial. */}
        {showAvatar && (
          <MailRowAvatar email={message.from_email} name={message.from_name} checked={isChecked} checkbox={avatarAsCheckbox} interactive={!!selectionMode}
            onClick={selectionMode ? e => { e.stopPropagation(); onToggleSelect?.(message.id); } : undefined}
          >
            {avatarAsCheckbox ? (
              isChecked ? (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" strokeWidth="3" style={{ stroke: 'var(--accent-text)' }}>
                  <polyline points="20 6 9 17 4 12"/>
                </svg>
              ) : (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="2.5">
                  <polyline points="20 6 9 17 4 12"/>
                </svg>
              )
            ) : (
              <>
                {(message.from_name || message.from_email || '?')[0].toUpperCase()}
                <SenderAvatarImage
                  email={message.from_email}
                  hasContactPhoto={message.has_contact_photo}
                />
              </>
            )}
          </MailRowAvatar>
        )}

        <div style={{ paddingLeft: (!hasAvatar && selectionMode) ? 22 : 0, flex: 1, minWidth: 0 }}>
          {/* Row 1: sender + badge + date */}
          <MailRowHeading sender={<div style={{ display: 'flex', alignItems: 'center', gap: 6, flex: 1, minWidth: 0 }}>
              {showAccount && (
                <div style={{ width: 6, height: 6, borderRadius: '50%', flexShrink: 0, background: message.account_color || '#6366f1' }} />
              )}
              <MailRowSender unread={unreadCount > 0}>
                {showParentDirection && <span style={{ marginRight: 4 }}><MessageDirection direction={parentDirection} label={isOutgoing ? t('conversation.outgoingMessage') : t('conversation.incomingMessage')} /></span>}{isOutgoing ? t('conversation.you') : (message.from_name || message.from_email || t('common.unknown', 'Unknown'))}
              </MailRowSender>
              {isExpandableThread && (
                <button
                  type="button"
                  aria-expanded={isExpanded}
                  aria-label={`${isExpanded ? t('message.aiCollapse') : t('messageList.showAll')} (${messageCount})`}
                  onClick={(e) => { e.stopPropagation(); onThreadClick?.(message); }}
                  style={{
                  display: 'inline-flex', alignItems: 'center', gap: isMobile ? 4 : 3,
                  fontFamily: 'var(--font-mono, ui-monospace, monospace)',
                  fontSize: isMobile ? 12 : 10, fontWeight: 400, color: 'var(--text-tertiary)',
                  background: 'transparent', border: '1px solid var(--border-subtle)',
                  borderRadius: 4, padding: isMobile ? '3px 9px' : '1px 6px', flexShrink: 0, cursor: 'pointer',
                }}
                >
                  <svg width={isMobile ? 11 : 8} height={isMobile ? 11 : 8} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                    {isExpanded
                      ? <polyline points="18 15 12 9 6 15" />
                      : <polyline points="6 9 12 15 18 9" />}
                  </svg>
                  {messageCount}
                </button>
              )}
            </div>}>
            <div style={{
              display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0, marginLeft: 8,
            }}>
              {message.has_attachments ? (
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="2">
                  <path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48"/>
                </svg>
              ) : null}
              {message.is_starred && (
                <button
                  data-thread-row-star="true"
                  onClick={e => { e.stopPropagation(); onStar?.(e, message); }}
                  style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', display: 'flex', alignItems: 'center' }}
                >
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="var(--amber)" stroke="var(--amber)" strokeWidth="2">
                    <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>
                  </svg>
                </button>
              )}
              <MailRowDate>{formatDate(message.date, i18n.resolvedLanguage || i18n.language)}</MailRowDate>
              {isMobile && !selectionMode && onContextMenu && (
                <RowMenuButton label={t('message.more')} onOpen={e => onContextMenu(e, message)} />
              )}
            </div>
          </MailRowHeading>
          {/* Row 2: subject */}
          <MailRowSubject unread={unreadCount > 0} thread>
            {message.subject || t('common.noSubject')}
          </MailRowSubject>
          {/* Row 3: snippet */}
          {showMessagePreviews && (
            <div style={{
              fontSize: 12, color: 'var(--text-tertiary)',
              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            }}>
              {message.snippet || ''}
            </div>
          )}
        </div>
        {hovered && hoverQuickActions && (
          <RowHoverActions
            message={message}
            isRead={unreadCount === 0}
            background="var(--bg-elevated)"
            deleteTitleKey="message.delete"
            onMarkRead={onMarkRead}
            onStar={onStar}
            onDelete={onDelete}
            onMove={onMove}
            rowActionCtx={{ message }}
          />
        )}
      </div>
      </div>{/* end swipe container */}

      {/* Expanded sub-rows */}
      {isExpanded && isExpandableThread && (
        <div style={{ background: 'var(--bg-secondary)', borderTop: '1px solid var(--border-subtle)' }}>
          {isLoadingThread ? (
            <div style={{ padding: '14px 16px', display: 'flex', justifyContent: 'center' }}>
              <div style={{
                width: 16, height: 16,
                border: '2px solid var(--border)', borderTopColor: 'var(--accent)',
                borderRadius: '50%', animation: 'spin 0.8s linear infinite',
              }} />
            </div>
          ) : displayChildren.map((msg, idx) => (
            <ThreadChildRow
              key={msg.id}
              msg={msg}
              idx={idx}
              isMobile={isMobile}
              selectedMessageId={selectedMessageId}
              lastViewedMessageId={lastViewedMessageId}
              selectionMode={selectionMode}
              showMessagePreviews={showMessagePreviews}
              accounts={accounts}
              onSelect={onSelect}
              onOpenWindow={onOpenWindow}
              onContextMenu={onContextMenu}
              swipeLeftAction={swipeLeftAction}
              swipeRightAction={swipeRightAction}
              onSwipeLeft={onSwipeLeft}
              onSwipeRight={onSwipeRight}
            />
          ))}
        </div>
      )}
    </div>
  );
});

/** A single message rendered under an expanded thread. */
interface ThreadChildRowProps {
  msg: StoreMessageRow;
  idx: number;
  isMobile: boolean;
  selectedMessageId?: string | null;
  lastViewedMessageId?: string | null;
  selectionMode?: boolean;
  showMessagePreviews?: boolean;
  accounts: Array<{ id: string; [key: string]: unknown }>;
  onSelect?: (message: StoreMessageRow) => void | Promise<void>;
  onOpenWindow?: (message: StoreMessageRow) => void;
  onContextMenu?: (event: React.MouseEvent, message: StoreMessageRow) => void;
  swipeLeftAction?: string | null;
  swipeRightAction?: string | null;
  onSwipeLeft?: (message: StoreMessageRow) => void;
  onSwipeRight?: (message: StoreMessageRow) => void;
}

const ThreadChildRow = memo(function ThreadChildRow({ msg, idx, isMobile, selectedMessageId, lastViewedMessageId, selectionMode, showMessagePreviews, accounts, onSelect, onOpenWindow, onContextMenu, swipeLeftAction, swipeRightAction, onSwipeLeft, onSwipeRight }: ThreadChildRowProps) {
  const { t } = useTranslation();
  const { contentRef, swipeBgLeftRef, swipeBgRightRef, tappedRef } = useSwipeRow({
    isMobile, message: msg, onSwipeLeft, onSwipeRight,
    // Child click already owns selection. Do not synthesize a tap here: it would
    // compete with that handler and could select twice after a gesture.
    onTap: undefined,
  });
  const leftActionView = getSwipeActionView(swipeRightAction, msg, t);
  const rightActionView = getSwipeActionView(swipeLeftAction, msg, t);
  const childAccount = accounts.find(account => account.id === msg.account_id);
  const childDirection = directionFromAddress(msg.from_email, accountOwnAddresses(childAccount, msg));
  const childOutgoing = childDirection === 'outgoing';
  return <div style={{ position: 'relative', overflow: 'hidden', borderTop: idx > 0 ? '1px solid var(--border-subtle)' : 'none' }}>
    {isMobile && <SwipeBackground side="left" actionView={leftActionView} innerRef={swipeBgLeftRef} />}
    {isMobile && <SwipeBackground side="right" actionView={rightActionView} innerRef={swipeBgRightRef} />}
    <div ref={isMobile ? contentRef : undefined} className={isMobile ? 'no-callout' : undefined} style={{ willChange: isMobile ? 'transform' : undefined }} onClickCapture={event => { if (tappedRef.current) { tappedRef.current = false; event.stopPropagation(); } }} onClick={event => { if (tappedRef.current) { tappedRef.current = false; event.stopPropagation(); } }}>
      <div
        data-thread-row-child={msg.id}
        data-unread={!msg.is_read}
        onClick={e => { e.stopPropagation(); if (!selectionMode) onSelect?.(msg); }}
        onDoubleClick={onOpenWindow ? (e => { e.stopPropagation(); onOpenWindow(msg); }) : undefined}
        onContextMenu={!isMobile ? (e => { e.preventDefault(); onContextMenu?.(e, msg); }) : undefined}
        style={{
          display: 'flex', alignItems: 'flex-start', gap: 8,
          padding: '9px 14px 9px 44px',
          cursor: 'pointer', position: 'relative',
          background: selectedMessageId === msg.id || lastViewedMessageId === msg.id ? 'var(--accent-glow)' : 'transparent',
          borderTop: idx > 0 ? '1px solid var(--border-subtle)' : 'none',
          transition: 'background 0.1s',
        }}
        onMouseEnter={e => { if (selectedMessageId !== msg.id) e.currentTarget.style.background = 'var(--bg-tertiary)'; }}
        onMouseLeave={e => { e.currentTarget.style.background = selectedMessageId === msg.id || lastViewedMessageId === msg.id ? 'var(--accent-glow)' : 'transparent'; }}
      >
        {!msg.is_read && (
          <div style={{
            position: 'absolute', left: 28, top: '50%', transform: 'translateY(-50%)',
            width: 6, height: 6, borderRadius: '50%', background: 'var(--accent)',
          }} />
        )}
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span style={{
              fontSize: 12, fontWeight: msg.is_read ? 400 : 600,
              color: msg.is_read ? 'var(--text-secondary)' : 'var(--text-primary)',
              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1,
            }}>
              <>
                {childDirection && <span style={{ marginRight: 5 }}><MessageDirection direction={childDirection} label={childOutgoing ? t('conversation.outgoingMessage') : t('conversation.incomingMessage')} /></span>}
                {childOutgoing ? t('conversation.you') : (msg.from_name || msg.from_email || t('common.unknown', 'Unknown'))}
              </>
            </span>
            <span style={{ fontSize: 11, color: 'var(--text-tertiary)', flexShrink: 0, marginLeft: 8 }}>
              {formatDate(msg.date, i18n.resolvedLanguage || i18n.language)}
            </span>
          </div>
          {showMessagePreviews && (
          <div style={{
            fontSize: 11, color: 'var(--text-tertiary)',
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginTop: 1,
          }}>
            {msg.snippet || ''}
          </div>)}
        </div>
      </div>
    </div>
  </div>;
});

const MessageRow = memo(function MessageRow({ message, selected, lastViewed, isChecked, selectionMode, showAccount, isNarrow, onSelect, onOpenWindow, onToggleSelect, onRangeSelect, onAvatarClick, showMobileAvatars, showMessagePreviews, onMarkRead, onStar, onDelete, hoverQuickActions, onContextMenu, onMove, onDragStart, isMobile, swipeLeftAction, swipeRightAction, onSwipeLeft, onSwipeRight, onLongPress }: MessageRowProps) {
  const { t } = useTranslation();
  const [hovered, setHovered] = useState(false);
  const [avatarHovered, setAvatarHovered] = useState(false);
  const { contentRef, swipeBgLeftRef, swipeBgRightRef, tappedRef } = useSwipeRow({
    isMobile, message, onSwipeLeft, onSwipeRight, onLongPress,
    onTap: isMobile && !selectionMode ? () => onSelect?.(message) : undefined,
  });

  // On mobile the row content must be opaque — swipe action panels sit behind it
  // and would show through a transparent background.
  const bgDefault = isMobile ? 'var(--bg-primary)' : 'transparent';
  const selectedColor = message.account_color || 'var(--accent)';
  const bg = (selected && !selectionMode)
    ? 'var(--accent-glow)'
    : (isChecked ? 'var(--accent-dim)' : (hovered ? 'var(--bg-tertiary)' : (lastViewed && !isMobile ? 'var(--accent-glow)' : bgDefault)));

  // Avatar is interactive (wide layouts, desktop only) — it handles selection entry
  const hasInteractiveAvatar = !isNarrow && !isMobile && !!onAvatarClick;
  // Display the avatar on desktop, and on mobile when opted in (#213). Interactivity
  // (click-to-select, hover-to-checkbox) stays tied to hasInteractiveAvatar — desktop only —
  // so on mobile the avatar is a plain, non-interactive sender avatar and the row keeps its
  // own unread-dot / checkbox layout.
  const showAvatar = (!isNarrow && !isMobile) || (isMobile && showMobileAvatars && !selectionMode);
  // Show avatar as checkbox when: in selection mode, or hovering over the avatar
  const avatarAsCheckbox = hasInteractiveAvatar && (selectionMode || avatarHovered);

  const leftActionView = getSwipeActionView(swipeRightAction, message, t);
  const rightActionView = getSwipeActionView(swipeLeftAction, message, t);

  const handleClick = (e: React.MouseEvent) => {
    if (selectionMode) {
      if (e.shiftKey && onRangeSelect) {
        onRangeSelect(message.id);
      } else {
        onToggleSelect?.(message.id);
      }
    } else {
      // onTap already fired this from touchend — skip the redundant synthesized click.
      if (tappedRef.current) { tappedRef.current = false; return; }
      onSelect?.(message);
    }
  };

  const handleAvatarAreaClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (selectionMode) {
      if (e.shiftKey && onRangeSelect) {
        onRangeSelect(message.id);
      } else {
        onToggleSelect?.(message.id);
      }
    } else if (onAvatarClick) {
      onAvatarClick(message.id);
    }
  };

  return (
    <div
      data-msgid={message.id}
      onMouseEnter={() => !isMobile && setHovered(true)}
      onMouseLeave={() => !isMobile && setHovered(false)}
      style={{
        position: 'relative',
        overflow: 'hidden',
        borderBottom: '1px solid var(--border-subtle)',
      }}
    >
      {isMobile && <SwipeBackground side="left" actionView={leftActionView} innerRef={swipeBgLeftRef} />}
      {isMobile && <SwipeBackground side="right" actionView={rightActionView} innerRef={swipeBgRightRef} />}

      {/* Foreground row content */}
      <div
        ref={isMobile ? contentRef : undefined}
        className={isMobile ? 'no-callout' : undefined}
        draggable={!isMobile}
        onDragStart={!isMobile ? (e) => onDragStart(e, message) : undefined}
        onClick={handleClick}
        onDoubleClick={onOpenWindow ? (() => onOpenWindow(message)) : undefined}
        onContextMenu={!isMobile ? (e => onContextMenu?.(e, message)) : undefined}
        style={{
          ...mailRowStyle(bg),
          willChange: isMobile ? 'transform' : undefined,
          boxShadow: (selected && !selectionMode && !isMobile)
            ? `inset 0 0 0 1px ${selectedColor}22`
            : undefined,
        }}
      >
      {/* Selected row left accent rail */}
      {selected && !selectionMode && (
        <MailRowSelection color={message.account_color} />
      )}
      {/* Left indicator: for narrow/mobile layouts show checkbox or unread dot.
          Wide layouts use the avatar area instead (see below). */}
      {(!hasInteractiveAvatar) && (
        selectionMode ? (
          <div style={{
            position: 'absolute', left: 4, top: '50%', transform: 'translateY(-50%)',
            display: 'flex', alignItems: 'center',
          }}>
            <input
              type="checkbox"
              checked={isChecked}
              onChange={() => {}}
              onClick={e => { e.stopPropagation(); onToggleSelect?.(message.id); }}
              style={{ cursor: 'pointer', width: 14, height: 14, accentColor: 'var(--accent)' }}
            />
          </div>
        ) : (
          !message.is_read && (
            <div className="unread-dot" style={{
              position: 'absolute', left: 3, top: '50%', transform: 'translateY(-50%)',
              width: 7, height: 7, borderRadius: '50%',
              background: 'var(--accent)',
            }} />
          )
        )
      )}
      {/* Unread dot for wide layouts — always shown (avatar is separate, doesn't conflict) */}
      {hasInteractiveAvatar && !selectionMode && !message.is_read && (
        <div className="unread-dot" style={{
          position: 'absolute', left: 3, top: '50%', transform: 'translateY(-50%)',
          width: 7, height: 7, borderRadius: '50%',
          background: 'var(--accent)',
        }} />
      )}

      <div style={{ paddingLeft: (!hasInteractiveAvatar && selectionMode) ? 22 : 0, display: 'flex', gap: 10, alignItems: 'flex-start' }}>
        {/* Sender avatar — desktop always, or opted-in on mobile (#213). Interactive (click-to-select,
            hover-to-checkbox) on desktop only; a plain display avatar on mobile. */}
        {showAvatar && (
          <MailRowAvatar email={message.from_email} name={message.from_name} checked={isChecked} checkbox={avatarAsCheckbox} interactive={hasInteractiveAvatar}
            onClick={hasInteractiveAvatar ? handleAvatarAreaClick : undefined}
            onMouseEnter={hasInteractiveAvatar ? () => setAvatarHovered(true) : undefined}
            onMouseLeave={hasInteractiveAvatar ? () => setAvatarHovered(false) : undefined}
          >
            {avatarAsCheckbox ? (
              isChecked ? (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" strokeWidth="3" style={{ stroke: 'var(--accent-text)' }}>
                  <polyline points="20 6 9 17 4 12"/>
                </svg>
              ) : (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="2.5">
                  <polyline points="20 6 9 17 4 12"/>
                </svg>
              )
            ) : (
              <>
                {(message.from_name || message.from_email || '?')[0].toUpperCase()}
                <SenderAvatarImage
                  email={message.from_email}
                  hasContactPhoto={message.has_contact_photo}
                />
              </>
            )}
          </MailRowAvatar>
        )}
        <div style={{ flex: 1, minWidth: 0 }}>
        {/* Row 1: From + date */}
        <MailRowHeading sender={<div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flex: 1 }}>
            {showAccount && (
              <div style={{
                width: 6, height: 6, borderRadius: '50%', flexShrink: 0,
                background: message.account_color || '#6366f1',
              }} />
            )}
            <MailRowSender unread={!message.is_read} style={{ minWidth: 0 }}>
              {message.from_name || message.from_email || t('common.unknown')}
            </MailRowSender>
          </div>}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0, marginLeft: 8 }}>
            {message.has_attachments ? (
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="2">
                <path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48"/>
              </svg>
            ) : null}
            {message.is_starred && (
              <button
                onClick={e => { e.stopPropagation(); onStar?.(e, message); }}
                style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', display: 'flex', alignItems: 'center' }}
              >
                <svg width="11" height="11" viewBox="0 0 24 24" fill="var(--amber)" stroke="var(--amber)" strokeWidth="2">
                  <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>
                </svg>
              </button>
            )}
            <MailRowDate>
              {formatDate(message.date, i18n.resolvedLanguage || i18n.language)}
            </MailRowDate>
            {isMobile && !selectionMode && onContextMenu && (
              <RowMenuButton label={t('message.more')} onOpen={e => onContextMenu(e, message)} />
            )}
          </div>
        </MailRowHeading>

        {/* Row 2: Subject */}
        <MailRowSubject unread={!message.is_read}>
          {message.subject || t('message.noSubject')}
        </MailRowSubject>

        {/* Row 3: Snippet */}
        {showMessagePreviews && (
          <div style={{ display: 'flex', alignItems: 'center' }}>
            <span style={{
              fontSize: 12, color: 'var(--text-tertiary)',
              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              flex: 1,
            }}>
              {message.snippet || '\u00a0'}
            </span>
          </div>
        )}
        </div>
      </div>

      {/* Hover actions — absolutely positioned so they never affect row height */}
      {hovered && hoverQuickActions && (
        <RowHoverActions
          message={message}
          isRead={!!message.is_read}
          background="var(--bg-elevated)"
          deleteTitleKey="common.delete"
          onMarkRead={onMarkRead}
          onStar={onStar}
          onDelete={onDelete}
          onMove={onMove}
          rowActionCtx={{ message }}
        />
      )}
      </div>
    </div>
  );
});

function BulkBtn({ children, onClick, title, disabled = false, danger = false }: BulkBtnProps) {
  const [hov, setHov] = useState(false);
  return (
    <button
      onClick={onClick}
      title={title}
      disabled={disabled}
      onMouseEnter={() => { if (!disabled) setHov(true); }}
      onMouseLeave={() => setHov(false)}
      style={{
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        padding: '5px 7px', borderRadius: 6,
        cursor: disabled ? 'not-allowed' : 'pointer',
        border: `1px solid ${hov && !disabled ? (danger ? 'var(--red, #ef4444)' : 'var(--accent)') : 'var(--border)'}`,
        background: hov && !disabled ? (danger ? 'rgba(239,68,68,0.1)' : 'var(--accent-dim)') : 'var(--bg-tertiary)',
        color: disabled ? 'var(--text-tertiary)' : (hov && danger ? 'var(--red, #ef4444)' : (hov ? 'var(--accent)' : 'var(--text-secondary)')),
        opacity: disabled ? 0.5 : 1,
        transition: 'all 0.15s',
        flexShrink: 0,
      }}
    >
      {children}
    </button>
  );
}

// Mobile-only per-message overflow ("⋯") button. Touch devices have no
// right-click, so this is how a list row reaches the full labeled context menu
// (Snooze, Reply, Move, Star, Select, etc.). Desktop keeps native right-click.
function RowMenuButton({ onOpen, label }: RowMenuButtonProps) {
  return (
    <button
      onClick={e => { e.stopPropagation(); onOpen(e); }}
      aria-label={label}
      style={{
        background: 'none', border: 'none', cursor: 'pointer',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        padding: 4, margin: '-6px -6px -6px -2px',
        color: 'var(--text-tertiary)',
      }}
    >
      <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
        <circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/>
      </svg>
    </button>
  );
}

export default memo(MessageList);
