import { mailListPanelStyle, mailReaderPanelStyle } from './MailListPresentation.tsx';
import ScheduledMail, { ScheduledDialogs, ScheduledUndo } from './ScheduledMail.tsx';
import { useScheduledMail } from '../hooks/useScheduledMail.ts';
import { requestMailRefresh, mailListNeedsRefresh } from '../utils/mailRefresh.ts';
import { syncMailIndicators, clearMailIndicators } from '../utils/mailIndicators.ts';
import { refreshUnreadCounts } from '../utils/unreadRefresh.ts';
import type { TFunction } from 'i18next';
import { lazy, memo, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore } from '../store/index.ts';
import { api } from '../utils/api.ts';
import { conversationApi } from '../utils/conversationApi.ts';
import { useWebSocket } from '../hooks/useWebSocket.ts';
import { useBackLayer, useBackNavigation } from '../hooks/useBackNavigation.ts';
import { useMobile } from '../hooks/useMobile.ts';
import { useMobileDrawerGesture } from '../hooks/useMobileDrawerGesture.ts';
import { useZoomedViewportPan } from '../hooks/useZoomedViewportPan.ts';
import { useCompactLayout } from '../hooks/useCompactLayout.ts';
import { Button, PanelResizeHandle } from './ui.tsx';
import { MobileHeaderHost } from './MobileModuleHeader.tsx';
import { LAYOUTS } from '../layouts.ts';
import { beginPanelResize, beginSidebarResize } from '../utils/panelWidth.ts';
import { shortcutBus } from '../utils/shortcutBus.ts';
import { createPhysicalMailActions } from '../utils/physicalMailActions.ts';
import { currentReadStateMutationVersion } from '../utils/readStateMutation.ts';
import { openReplyFromMessage, openForwardFromMessage } from '../utils/composeFromMessage.ts';
import { buildKeyMap, buildModKeyMap, getEffectiveShortcuts, getGroupedActions, parseModKey, modLabel, SPECIAL_KEYS, SPECIAL_KEY_LABELS } from '../utils/defaultShortcuts.ts';
import Sidebar from './Sidebar.tsx';
import MessageList from './MessageList.tsx';
import MessagePane from './MessagePane.tsx';
import type { ConversationReplyPayload } from './ConversationReader.tsx';
import NotificationToasts from './NotificationToasts.tsx';
import ProfileModal from './ProfileModal.tsx';
// CE v2 uses the native MessageList/MessagePane shells with grouped/conversation modes.
// on the native MessageList/MessagePane — no separate import needed.
import CommandPalette from './CommandPalette.tsx';
import DesktopTitleBar from './desktop/DesktopTitleBar.tsx';
import { AppViewHistoryRecorder } from './desktop/useAppViewHistory.tsx';
import {
  desktopTitlebarHeight,
  desktopWindowControlsOverlay,
  isDesktopTitlebarShell,
  isElectronShell,
} from '../utils/desktopShell.ts';
import { usePluginSlot, PluginRuntime } from '../plugins/PluginSlot.tsx';
import type { StoreState } from '../store/index.ts';
import { toAppError } from '../utils/errors.ts';
import { providerFailureKey } from '../utils/providerFailure.ts';

const physicalMailActions = createPhysicalMailActions({ getState: useStore.getState, refresh: requestMailRefresh });

const ContactsPage = lazy(() => import('./ContactsPage.tsx'));
const CalendarPage = lazy(() => import('./CalendarPage.tsx'));
const AttachmentPreviewModal = lazy(() => import('./attachments/AttachmentPreviewModal.tsx'));
const WindowLayer  = lazy(() => import('./WindowLayer.tsx'));

const ComposeModal = lazy(() => import('./ComposeModal.tsx'));
const AdminPanel   = lazy(() => import('./AdminPanel.tsx'));
const ElectronNotificationBridge = lazy(() => import('./ElectronNotificationBridge.tsx'));

type LayoutSpec = typeof LAYOUTS[keyof typeof LAYOUTS];
// Look presets up by an arbitrary persisted key: an unknown/stale key resolves to
// undefined, so the `|| LAYOUTS.comfortable` fallback below still applies.
const LAYOUT_BY_NAME: Record<string, LayoutSpec> = LAYOUTS;

// Read + atomically clear the deep-link the service worker persisted on a
// notification tap (shared IndexedDB store 'mailflow-nav'). Fully guarded so any
// storage error resolves to null instead of throwing.
function takePendingDeepLink(): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    let settled = false;
    const done = (v: string | null) => { if (!settled) { settled = true; resolve(v); } };
    try {
      const open = indexedDB.open('mailflow-nav', 1);
      open.onupgradeneeded = () => { try { open.result.createObjectStore('kv'); } catch { /* store already exists */ } };
      open.onerror = () => done(null);
      open.onblocked = () => done(null);
      open.onsuccess = () => {
        try {
          const db = open.result;
          const tx = db.transaction('kv', 'readwrite');
          const store = tx.objectStore('kv');
          const getReq = store.get('pending_deeplink');
          getReq.onsuccess = () => { if (getReq.result != null) store.delete('pending_deeplink'); };
          tx.oncomplete = () => { const v = getReq.result ?? null; db.close(); done(v); };
          tx.onerror = () => { db.close(); done(null); };
          tx.onabort = () => { db.close(); done(null); };
        } catch { done(null); }
      };
    } catch { done(null); }
  });
}

const lazyFallback = (
  <div style={{ position: 'fixed', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 }}>
    <div style={{ width: 24, height: 24, border: '2px solid var(--border)', borderTopColor: 'var(--accent)', borderRadius: '50%', animation: 'spin 0.8s linear infinite' }} />
  </div>
);

// The selected physical copy handed to the reader pane. Derived from the pane's own
// prop declaration so the two shapes never drift apart.
type SelectedConversationCopy = NonNullable<NonNullable<Parameters<typeof MessagePane>[0]>['selectedConversationCopy']>;

/** Render the authenticated mail workspace and defer queued composers until accounts are ready. */
function MailApp() {
  const { t } = useTranslation();
  const [mobileHeaderHost, setMobileHeaderHost] = useState<HTMLElement | null>(null);
  const setAccounts = useStore((s) => s.setAccounts);
  const setUnreadCounts = useStore((s) => s.setUnreadCounts);
  const showAdmin = useStore((s) => s.showAdmin);
  const setShowAdmin = useStore((s) => s.setShowAdmin);
  const setAdminTab = useStore((s) => s.setAdminTab);
  const composing = useStore((s) => s.composing);
  const composeSessionId = useStore((s) => s.composeSessionId);
  const sidebarCollapsed = useStore((s) => s.sidebarCollapsed);
  const layout = useStore((s) => s.layout);
  const unreadCounts = useStore((s) => s.unreadCounts);
  const selectedAccountId = useStore((s) => s.selectedAccountId);
  const openCompose = useStore((s) => s.openCompose);
  const setSelectedAccount = useStore((s) => s.setSelectedAccount);
  const accountsReady = useStore((s) => s.accountsReady);
  const shortcuts = useStore((s) => s.shortcuts);
  const selectedMessageId = useStore((s) => s.selectedMessageId);
  const setSelectedMessage = useStore((s) => s.setSelectedMessage);
  const mobileSidebarOpen = useStore((s) => s.mobileSidebarOpen);
  const setMobileSidebarOpen = useStore((s) => s.setMobileSidebarOpen);
  const mobileNavigationPosition = useStore((s) => s.mobileNavigationPosition);
  const mobileSidebarSwipeEnabled = useStore((s) => s.mobileSidebarSwipeEnabled);
  const addNotification = useStore((s) => s.addNotification);
  const fontSize = useStore((s) => s.fontSize);
  const showAppBadge = useStore((s) => s.showAppBadge);
  const sidebarWidth = useStore((s) => s.sidebarWidth);
  const setSidebarWidth = useStore((s) => s.setSidebarWidth);
  const setIsSidebarResizing = useStore((s) => s.setIsSidebarResizing);
  const showContacts = useStore((s) => s.showContacts);
  const showCalendar = useStore((s) => s.showCalendar);
  const showScheduled = useStore((s) => s.showScheduled);
  const setShowScheduled = useStore((s) => s.setShowScheduled);
  const setShowContacts = useStore((s) => s.setShowContacts);
  const setShowCalendar = useStore((s) => s.setShowCalendar);
  const setTodoistConnected = useStore((s) => s.setTodoistConnected);
  const accounts = useStore((s) => s.accounts);
  const rightSidebarWidth = useStore((s) => s.rightSidebarWidth);
  const setRightSidebarWidth = useStore((s) => s.setRightSidebarWidth);
  const isRightSidebarResizing = useStore((s) => s.isRightSidebarResizing);
  const setIsRightSidebarResizing = useStore((s) => s.setIsRightSidebarResizing);
  const rightSidebarHidden = useStore((s) => s.rightSidebarHidden);
  const toggleRightSidebarHidden = useStore((s) => s.toggleRightSidebarHidden);
  const conversationReaderViewEnabled = useStore((s) => s.conversationReaderViewEnabled);
  const authEpoch = useStore((s) => s.authEpoch);

  const scheduled = useScheduledMail();
  const syncInterval = useStore((s: StoreState) => s.syncInterval);
  const autoLockMinutes = useStore((s: StoreState) => s.autoLockMinutes);
  const lockScreen = useStore((s: StoreState) => s.lockScreen);
  const isMobile = useMobile();
  const compactLayout = useCompactLayout();
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [mobileProfileOpen, setMobileProfileOpen] = useState(false);
  const openMobileProfile = useCallback(() => setMobileProfileOpen(true), []);
  const closeMobileProfile = useCallback(() => setMobileProfileOpen(false), []);
  const [targetLogicalMessageId, setTargetLogicalMessageId] = useState<string | null>(null);
  const [selectedConversationCopy, setSelectedConversationCopy] = useState<SelectedConversationCopy | null>(null);
  const [conversationResolutionError, setConversationResolutionError] = useState<string | null>(null);
  // P1-B: Native thread identity for the reader fallback. When the selected physical
  // message has a thread_key, the reader loads /mail/thread/:threadId so incomplete CE
  // state never silently drops messages the native list shows.
  const [nativeThreadId, setNativeThreadId] = useState<string | null>(null);
  const [nativeFolder, setNativeFolder] = useState<string | null>(null);
  const [nativeThreadUnavailable, setNativeThreadUnavailable] = useState(false);
  const [hasNativeBridge, setHasNativeBridge] = useState(() => Boolean(window.inboxoraNative || window.Capacitor?.isNativePlatform?.()));

  useEffect(() => {
    const refreshNativeBridge = () => {
      setHasNativeBridge(Boolean(window.inboxoraNative || window.Capacitor?.isNativePlatform?.()));
    };
    refreshNativeBridge();
    window.addEventListener('inboxora:native-bridge-ready', refreshNativeBridge);
    return () => window.removeEventListener('inboxora:native-bridge-ready', refreshNativeBridge);
  }, []);
  const fallbackMarkReadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const selectedMessageIdRef = useRef(selectedMessageId);
  useEffect(() => { selectedMessageIdRef.current = selectedMessageId; }, [selectedMessageId]);
  useEffect(() => { setNativeThreadUnavailable(false); }, [selectedMessageId]);
  const handleNativeThreadUnavailable = useCallback(() => {
    setNativeThreadId(null);
    setNativeThreadUnavailable(true);
  }, []);

  const replyFromConversation = useCallback((copy: ConversationReplyPayload) => {
    if (!copy) return;
    const selectedCopyId = copy.selectedCopyId || copy.id || null;
    const physical = {
      ...copy,
      id: selectedCopyId,
      selectedCopyId,
      account_id: copy.accountId,
      message_id: copy.messageId || copy.canonicalMessageId,
      // One physical source of truth: selectedCopyId is the actual messages.id
      // behind this Conversation Reader card, never the logical-message wrapper.
      replyToMessageId: selectedCopyId,
      subject: copy.subject,
      from_email: copy.fromEmail,
      from_name: copy.fromName,
      to_addresses: copy.to || [],
      cc_addresses: copy.cc || [],
      reply_to: copy.replyTo || [],
      in_reply_to: copy.inReplyTo || null,
      thread_references: copy.references || null,
      references: copy.references || null,
      thread_id: copy.threadId || null,
      thread_key: copy.threadKey || copy.threadId || null,
      attachments: copy.attachments || [],
      delivery_addresses: copy.deliveryAddresses || [],
      date: copy.date,
    };
    const account = accounts.find(item => item.id === physical.account_id);
    if (copy.forward) return openForwardFromMessage(physical, { openCompose, getMessageBody: api.getMessageBody });
    return openReplyFromMessage(physical, { accounts: account ? [account] : accounts, openCompose, getMessageBody: api.getMessageBody, replyAll: Boolean(copy.replyAll) });
  }, [accounts, openCompose]);

  useEffect(() => {
    if (!conversationReaderViewEnabled || !selectedMessageId) {
      setConversationId(null);
      setTargetLogicalMessageId(null);
      setSelectedConversationCopy(null);
      setNativeThreadId(null);
      setNativeFolder(null);
      return undefined;
    }
    let cancelled = false;
    const resolutionAuthEpoch = useStore.getState().authEpoch;
    const resolutionReadVersion = currentReadStateMutationVersion(selectedMessageId);
    // The selected physical copy is the canonical selection. Resolve its CE identity
    // independently of which list path produced the click (flat, ThreadRow parent or child).
    setConversationId(null);
    setTargetLogicalMessageId(null);
    setSelectedConversationCopy(null);
    setConversationResolutionError(null);
    const selected = useStore.getState().messages.find(item => item.id === selectedMessageId)
      || Object.values(useStore.getState().threadMessages || {}).flat().find(item => item.id === selectedMessageId);
    // Preserve the exact physical selection before CE resolution. Expanded native
    // children are not in the flat list, and CE may lag native threading; neither
    // may turn a Reader-on selection into the classic pane or replace its target.
    setSelectedConversationCopy({
      id: selected?.id || selectedMessageId,
      accountId: selected?.account_id || null,
    });
    setTargetLogicalMessageId(selected?.message_id || selectedMessageId);
    setNativeThreadId(null);
    setNativeFolder(null);
    // P1-B: Capture the native thread_key from the selected message. The reader uses
    // /mail/thread/:threadId as the primary thread membership source so CE incompleteness
    // never reduces the reader below the native thread size.
    const threadKey = selected?.thread_key || selected?.thread_id || null;
    const threadAccount = selected?.account_id || null;
    if (threadKey && threadAccount && !nativeThreadUnavailable) {
      setNativeThreadId(threadKey);
      setNativeFolder(selected?.folder || 'INBOX');
    }
    conversationApi.resolveMessage(selectedMessageId, selected?.account_id || null)
      .then(resolved => {
        if (!cancelled && useStore.getState().authEpoch === resolutionAuthEpoch
          && useStore.getState().selectedMessageId === selectedMessageId && resolved?.conversation_id) {
          setSelectedConversationCopy({
            id: resolved.physical_copy_id || resolved.id || selected?.id || selectedMessageId,
            accountId: resolved.account_id || resolved.accountId || selected?.account_id || null,
          });
          setTargetLogicalMessageId(resolved.logical_message_id || resolved.logicalMessageId || null);
          // Publish the conversation last so the reader never mounts without the
          // resolver's exact physical-copy/account context.
          setConversationId(resolved.conversation_id);
        }
      }).catch(error => {
        if (!cancelled && useStore.getState().authEpoch === resolutionAuthEpoch) {
          // Never retain a previous conversation for a newly selected copy. This is
          // diagnostic only: the single-message pane remains a safe fallback when
          // a message has not yet been ingested by the CE model.
          setConversationResolutionError(toAppError(error).message || 'Conversation resolution failed');
          // A resolver failure makes the CE identity untrustworthy. Do not retain a
          // concurrent native-reader attempt: the selected physical message remains
          // available through the deterministic single-pane fallback.
          setNativeThreadId(null);
          setNativeFolder(null);
          console.warn('Conversation reader resolution failed', toAppError(error).message);
          // MessageList deliberately defers automatic read ownership to the reader
          // while CE resolution is pending. If neither CE nor a native thread can
          // supply that reader, preserve the normal single-pane read behavior.
          if (threadKey && !nativeThreadUnavailable) return;
          const markFallbackRead = () => {
            const state = useStore.getState();
            if (cancelled || state.authEpoch !== resolutionAuthEpoch || state.isLocked
              || selectedMessageIdRef.current !== selectedMessageId || state.selectedMessageId !== selectedMessageId
              || currentReadStateMutationVersion(selectedMessageId) !== resolutionReadVersion) return;
            const current = state.messages.find(item => item.id === selectedMessageId)
              || Object.values(state.threadMessages || {}).flat().find(item => item.id === selectedMessageId);
            if (!current || (typeof current.physical_is_read === 'boolean' ? current.physical_is_read : current.is_read)
              || state.markReadBehavior === 'manual') return;
            void physicalMailActions.read(current, true);
          };
          if (useStore.getState().markReadBehavior === 'delay') {
            if (fallbackMarkReadTimerRef.current !== null) clearTimeout(fallbackMarkReadTimerRef.current);
            fallbackMarkReadTimerRef.current = setTimeout(markFallbackRead, useStore.getState().markReadDelay * 1000);
          } else {
            markFallbackRead();
          }
        }
      });
    return () => {
      cancelled = true;
      if (fallbackMarkReadTimerRef.current !== null) clearTimeout(fallbackMarkReadTimerRef.current);
      fallbackMarkReadTimerRef.current = null;
    };
  }, [conversationReaderViewEnabled, nativeThreadUnavailable, selectedMessageId]);

  // Auto-lock after inactivity (#235). MailApp only mounts while unlocked, so this
  // timer runs only when unlocked; hitting the timeout locks and unmounts this tree.
  useEffect(() => {
    if (!autoLockMinutes) return undefined;
    const ms = autoLockMinutes * 60 * 1000;
    let last = Date.now();
    const bump = () => { last = Date.now(); };
    const maybeLock = () => { if (Date.now() - last >= ms) lockScreen(); };
    const events = ['mousemove', 'mousedown', 'keydown', 'touchstart', 'scroll', 'wheel'];
    events.forEach(e => window.addEventListener(e, bump, { passive: true }));
    // Poll + check on refocus rather than a single setTimeout: a lone timeout gets
    // throttled/frozen in a backgrounded tab, so an idle session might never fire.
    // Comparing timestamps every 15s (and on visibilitychange) locks reliably and
    // catches up when the tab is brought back to the foreground.
    document.addEventListener('visibilitychange', maybeLock);
    const iv = setInterval(maybeLock, 15000);
    return () => {
      clearInterval(iv);
      document.removeEventListener('visibilitychange', maybeLock);
      events.forEach(e => window.removeEventListener(e, bump));
    };
  }, [autoLockMinutes, lockScreen]);

  const scale = fontSize / 100;
  // Electron and a WCO PWA share the same Inboxora title bar. The reserved
  // height follows the browser's live overlay geometry so content never ends up
  // underneath the native caption buttons.
  const [desktopTitlebar, setDesktopTitlebar] = useState(() => ({
    enabled: isDesktopTitlebarShell(),
    height: isDesktopTitlebarShell() ? desktopTitlebarHeight() : 0,
  }));

  useEffect(() => {
    if (isElectronShell()) return undefined;

    const overlay = desktopWindowControlsOverlay();
    if (!overlay) return undefined;

    const update = () => {
      const enabled = isDesktopTitlebarShell();
      setDesktopTitlebar({
        enabled,
        height: enabled ? desktopTitlebarHeight() : 0,
      });
    };

    update();
    overlay.addEventListener('geometrychange', update);
    return () => overlay.removeEventListener('geometrychange', update);
  }, []);

  const desktopShell = desktopTitlebar.enabled;
  const titlebarHeight = desktopTitlebar.height;

  const [vpSize, setVpSize] = useState(() => ({
    w: window.innerWidth,
    h: Math.max(0, window.innerHeight - titlebarHeight),
  }));
  useEffect(() => {
    const update = () => setVpSize({
      w: window.innerWidth,
      h: Math.max(0, window.innerHeight - titlebarHeight),
    });
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [titlebarHeight]);

  const [showShortcutHelp, setShowShortcutHelp] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const closePalette = useCallback(() => setPaletteOpen(false), []);
  type PanelDragHandlers = { onMouseMove: (mv: MouseEvent) => void; onMouseUp: () => void };
  const sidebarResizeRef = useRef<(() => void) | null>(null);
  const listResizeRef = useRef<(() => void) | null>(null);
  const rightSidebarResizeRef = useRef<PanelDragHandlers | null>(null);

  // Mobile drawer gesture: the coordinator owns the pointer sequence and writes
  // the drawer position directly, so the message list is never re-rendered per
  // pointermove. Rows consult the same arbiter (see useSwipeRow).
  const mobileContentRef = useRef<HTMLDivElement | null>(null);
  const mobileDrawerRef = useRef<HTMLDivElement | null>(null);
  const mobileBackdropRef = useRef<HTMLDivElement | null>(null);
  useMobileDrawerGesture({
    isMobile,
    enabled: mobileSidebarSwipeEnabled,
    open: mobileSidebarOpen,
    surfaceRef: mobileContentRef,
    drawerRef: mobileDrawerRef,
    backdropRef: mobileBackdropRef,
    onOpen: () => setMobileSidebarOpen(true),
    onClose: () => setMobileSidebarOpen(false),
    // Changing account or module invalidates an in-flight sequence.
    resetKey: `${selectedAccountId ?? ''}:${showContacts}:${showCalendar}:${showScheduled}`,
  });

  // While the visual viewport is pinch-zoomed in, release the root-level
  // `overscroll-behavior: none` lock (src/index.css) so a one-finger drag can pan
  // the zoomed view instead of being swallowed by the root scroller. At scale 1
  // the stylesheet value - and its pull-to-refresh protection - applies again.
  // The gate is touch capability, not the mobile layout: a phone in landscape
  // leaves the mobile layout but the WebView can still be pinched.
  useZoomedViewportPan(isMobile || navigator.maxTouchPoints > 0);

  // Keep the right sidebar's width CSS var in sync with the persisted preference.
  useEffect(() => {
    document.documentElement.style.setProperty('--right-sidebar-width', rightSidebarWidth + 'px');
  }, [rightSidebarWidth]);

  // The navigation sidebar paints from the same variable during a drag; the
  // store stays the committed source of truth between gestures.
  useEffect(() => {
    document.documentElement.style.setProperty('--sidebar-width', sidebarWidth + 'px');
  }, [sidebarWidth]);

  const handleSidebarResizeMouseDown = (e: React.MouseEvent) => {
    // One commit per gesture: the channel paints --sidebar-width on every move
    // and only the release persists it and writes the store.
    sidebarResizeRef.current?.();
    setIsSidebarResizing(true);
    sidebarResizeRef.current = beginSidebarResize(e, {
      edge: 'right',
      onEnd: (width) => {
        sidebarResizeRef.current = null;
        setIsSidebarResizing(false);
        setSidebarWidth(width);
      },
    });
  };

  useEffect(() => {
    return () => {
      if (sidebarResizeRef.current) {
        sidebarResizeRef.current();
        sidebarResizeRef.current = null;
      }
      if (listResizeRef.current) {
        listResizeRef.current();
        listResizeRef.current = null;
      }
      if (rightSidebarResizeRef.current) {
        document.removeEventListener('mousemove', rightSidebarResizeRef.current.onMouseMove);
        document.removeEventListener('mouseup', rightSidebarResizeRef.current.onMouseUp);
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
      }
    };
  }, []);

  const currentLayout = LAYOUT_BY_NAME[layout] || LAYOUTS.comfortable;
  // Every preset is row or column; the presets object widens `direction` to
  // string, so derive the literal union React's flexDirection requires.
  const currentLayoutDirection: 'row' | 'column' = currentLayout.direction === 'column' ? 'column' : 'row';
  const compactMail = compactLayout && currentLayoutDirection === 'row';
  const readerOpen = Boolean(selectedMessageId || (conversationReaderViewEnabled && conversationId));

  // Shortcut hint (e.g. "⌘/") for the collapse/expand tooltips, derived from the
  // live shortcut map via the existing helpers — no new plumbing. '' when unbound.
  const rightSidebarToggleParsed = parseModKey(getEffectiveShortcuts(shortcuts).toggleRightSidebar || '');
  const rightSidebarToggleHint = rightSidebarToggleParsed ? `${modLabel(rightSidebarToggleParsed.mod)}${rightSidebarToggleParsed.bare}` : '';
  // The right sidebar renders when a plugin supplies content for the 'right-sidebar' slot. Core is
  // plugin-agnostic here — it places the seam; a plugin (currently GTD) fills it. The layout/shortcut
  // infrastructure below keys off whether any content exists, not off any specific feature.
  const rightSidebarCtx = { accounts, selectedAccountId, onCollapse: toggleRightSidebarHidden, toggleHint: rightSidebarToggleHint };
  const rightSidebarProviders = usePluginSlot('right-sidebar', rightSidebarCtx);
  const rightSidebarContent = rightSidebarProviders.length ? rightSidebarProviders[0].render(rightSidebarCtx) : null;
  const rightSidebarApplicable = !isMobile && currentLayoutDirection === 'row' && rightSidebarContent != null;

  const handleListResizeMouseDown = (e: React.MouseEvent) => {
    // The mail list is the canonical left panel: the width it sets here is the
    // same shared width the contact list, calendar rail and day agenda use.
    listResizeRef.current?.();
    listResizeRef.current = beginPanelResize(e, { edge: 'right' });
  };

  // Right-sidebar resize — its own width var + handle, independent of --list-width.
  // The handle sits to its left, so dragging left widens the sidebar.
  const handleRightSidebarResizeMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--right-sidebar-width')) || rightSidebarWidth || 296;
    setIsRightSidebarResizing(true);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const onMouseMove = (mv: MouseEvent) => {
      const dx = mv.clientX - startX;
      const clamped = Math.max(200, Math.min(600, startWidth - dx));
      document.documentElement.style.setProperty('--right-sidebar-width', clamped + 'px');
    };

    const onMouseUp = () => {
      setIsRightSidebarResizing(false);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', onMouseUp);
      rightSidebarResizeRef.current = null;
      const finalWidth = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--right-sidebar-width'));
      if (finalWidth) setRightSidebarWidth(finalWidth);
    };

    rightSidebarResizeRef.current = { onMouseMove, onMouseUp };
    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
  };

  const closeReader = useCallback(() => {
    // Clear the canonical physical selection AND every derived reader identity.
    // Clearing only CE identity leaves the native reader visible after Back.
    setSelectedMessage(null);
    setConversationId(null);
    setTargetLogicalMessageId(null);
    setSelectedConversationCopy(null);
    setNativeThreadId(null);
    setNativeFolder(null);
  }, [setSelectedMessage]);
  useBackNavigation(isMobile);
  useBackLayer(readerOpen && !showContacts && !showCalendar && !showScheduled, closeReader, 10);
  useBackLayer(showContacts, () => setShowContacts(false), 20);
  useBackLayer(showScheduled, () => setShowScheduled(false), 20);
  useBackLayer(showCalendar, () => setShowCalendar(false), 20);
  useBackLayer(mobileSidebarOpen, () => setMobileSidebarOpen(false), 1300);
  useBackLayer(showAdmin, () => setShowAdmin(false), 2000);

  useWebSocket();

  // Open a specific message by id (fetch → cache → select). Shared by the on-load
  // deep-link path and the service-worker notification-tap path so both behave
  // identically.
  const openDeepLinkMessage = useCallback((id: string) => {
    const requestAuthEpoch = useStore.getState().authEpoch;
    // resolveMessage matches the stable Message-ID header first, then the UUID — so a link
    // still opens after the email was moved to another folder (#270). Legacy/notification
    // links carry the UUID and resolve via the fallback.
    return api.resolveMessage(id)
      .then(msg => {
        // A message resolved for an old auth session must never populate a new one.
        if (useStore.getState().authEpoch !== requestAuthEpoch) return;
        // threadMessages is not cleared by setMessages(), so storing the message
        // here keeps it available to MessagePane even after the message list loads
        // a different folder's page (which would evict it from the main array).
        useStore.getState().setThreadMessages(`__dl_${msg.id}`, [msg]);
        setSelectedMessage(msg.id);
        // The deep-link opens the message directly, bypassing the list/pane
        // selectAndMarkRead — so mark it read here too. Mirrors that logic exactly,
        // including the pending-read guard that stops a concurrent sync from
        // reverting the optimistic flag. Respects the user's manual-mark preference.
        const st = useStore.getState();
        if (msg.is_read || st.markReadBehavior === 'manual') return;
        const version = currentReadStateMutationVersion(msg.id);
        const markRead = () => {
          const current = useStore.getState();
          if (current.authEpoch !== requestAuthEpoch || current.isLocked || current.selectedMessageId !== msg.id
            || current.markReadBehavior === 'manual' || currentReadStateMutationVersion(msg.id) !== version) return;
          void physicalMailActions.read(msg, true);
        };
        if (st.markReadBehavior === 'delay') {
          if (fallbackMarkReadTimerRef.current !== null) clearTimeout(fallbackMarkReadTimerRef.current);
          fallbackMarkReadTimerRef.current = setTimeout(markRead, st.markReadDelay * 1000);
        } else markRead();
      })
      .catch(err => console.warn('Deep link message not found:', toAppError(err).message));
  }, [setSelectedMessage]);

  // Consume the deep-link the SW persisted on a notification tap: read+clear it,
  // then open the message. IndexedDB is the reliable channel on iOS (postMessage can
  // be missed on a focus-with-reload, openWindow's URL is ignored on cold launch).
  const consumePendingDeepLink = useCallback(() => {
    takePendingDeepLink().then((url) => {
      if (!url) return;
      try {
        const id = new URL(url, window.location.origin).searchParams.get('m');
        if (id) openDeepLinkMessage(id);
      } catch { /* ignore a malformed persisted deep-link */ }
    });
  }, [openDeepLinkMessage]);

  // On load: open a deep-linked message from ?m= (Chromium honors openWindow) or a
  // stored id, plus any target the SW persisted for a notification tap.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const deepLinkId = params.get('m') || sessionStorage.getItem('mailflow_deep_link_id');
    if (deepLinkId) {
      sessionStorage.removeItem('mailflow_deep_link_id');
      history.replaceState(null, '', window.location.pathname);
      openDeepLinkMessage(deepLinkId);
    }
    consumePendingDeepLink();
  }, [openDeepLinkMessage, consumePendingDeepLink]);

  // A notification tap that returns to a backgrounded app (the achievable iOS case)
  // fires visibilitychange; the SW also nudges via postMessage. Both just consume the
  // persisted target — read+clear is atomic, so whichever runs first wins.
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === 'visible') consumePendingDeepLink(); };
    document.addEventListener('visibilitychange', onVisible);
    let onSwMessage: ((event: MessageEvent) => void);
    if ('serviceWorker' in navigator) {
      onSwMessage = (event) => {
        if (event.data && event.data.type === 'mailflow_deeplink') consumePendingDeepLink();
      };
      navigator.serviceWorker.addEventListener('message', onSwMessage);
    }
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      if (onSwMessage) navigator.serviceWorker.removeEventListener('message', onSwMessage);
    };
  }, [consumePendingDeepLink]);

  // PWA mailto: handler (manifest protocol_handlers → /?mailto=<encoded mailto: URL>).
  // Parse the mailto and open a pre-filled compose window. Runs once on mount; a no-op
  // for a normal launch since the param is absent.
  useEffect(() => {
    const raw = new URLSearchParams(window.location.search).get('mailto');
    if (!raw) return;
    // Strip only the mailto param first so a refresh doesn't reopen compose.
    const loc = new URL(window.location.href);
    loc.searchParams.delete('mailto');
    history.replaceState(null, '', loc.pathname + loc.search);
    try {
      const mt = new URL(raw);
      if (mt.protocol !== 'mailto:') return;
      const safeDecode = (x: string) => { try { return decodeURIComponent(x); } catch { return x; } };
      // pathname addresses are raw-encoded; searchParams values are already decoded.
      const splitAddrs = (s: string | null, decode: boolean) => !s ? [] : s.split(',').map((a: string) => decode ? safeDecode(a.trim()) : a.trim()).filter(Boolean);
      const esc = (x: string) => x.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      // A mailto body is plain text (RFC 6068); escape it so it renders literally in
      // the HTML editor and can't inject markup.
      const bodyText = mt.searchParams.get('body') || '';
      openCompose({
        accountId: useStore.getState().selectedAccountId || undefined,
        to: [...splitAddrs(mt.pathname, true), ...splitAddrs(mt.searchParams.get('to'), false)],
        cc: splitAddrs(mt.searchParams.get('cc'), false),
        bcc: splitAddrs(mt.searchParams.get('bcc'), false),
        subject: mt.searchParams.get('subject') || '',
        body: bodyText ? esc(bodyText).replace(/\r?\n/g, '<br>') : '',
      });
    } catch (err) {
      console.warn('Invalid mailto link:', toAppError(err).message);
    }
  }, [openCompose]);

  useEffect(() => {
    // Every completion checks the auth generation captured at start. React cleanup
    // suppresses unmounted work; the generation also covers A → logout → B races.
    const requestAuthEpoch = authEpoch;
    let active = true;
    const isCurrentSession = () => active && useStore.getState().authEpoch === requestAuthEpoch;

    // Load accounts
    api.getAccounts()
      .then(accounts => {
        if (isCurrentSession()) setAccounts(accounts); // also sets accountsReady:true in the store
      })
      .catch(err => {
        if (!isCurrentSession()) return;
        console.error(err);
        // Even on error, mark accounts as ready so MessageList doesn't hang
        useStore.setState({ accountsReady: true });
      });

    // Sync Todoist connection state — localStorage alone isn't enough across devices/sessions
    api.todoist.status().then(({ connected }) => {
      if (isCurrentSession()) setTodoistConnected(connected);
    }).catch(() => {});

    // Load unread counts
    const refreshCounts = () => {
      refreshUnreadCounts();
    };
    refreshCounts();
    // One freshness loop below owns background list/count reconciliation.
    return () => { active = false; };
  }, [authEpoch, setAccounts, setUnreadCounts, setTodoistConnected]);

  // Socket OPEN proves transport liveness, not delivery of every mail event.
  // Reconcile LOCAL API data within 60s of its last accepted read, even when
  // ping/pong is healthy. This never triggers a provider sync or resets cursors.
  useEffect(() => {
    const maxAge = Math.min(50_000, Math.max(15_000, (syncInterval || 60) * 1000));
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible' && mailListNeedsRefresh(maxAge)) requestMailRefresh(undefined, { invalidateCache: false });
    }, 10_000);
    return () => clearInterval(timer);
  }, [syncInterval]);

  useEffect(() => {
    syncMailIndicators(unreadCounts.total, showAppBadge);
  }, [unreadCounts.total, showAppBadge]);
  useEffect(() => () => clearMailIndicators(), [authEpoch]);

  // ── Global keyboard shortcut listener ──────────────────────────────────────
  // Uses refs for composing/showAdmin so the listener doesn't need to
  // re-register every time those values change — only re-registers when the
  // user's custom shortcut map changes.
  const composingRef  = useRef(composing);
  const showAdminRef  = useRef(showAdmin);
  useEffect(() => { composingRef.current  = composing;  }, [composing]);
  useEffect(() => { showAdminRef.current  = showAdmin;  }, [showAdmin]);

  const mobileSidebarOpenRef = useRef(mobileSidebarOpen);
  useEffect(() => {
    if (mobileSidebarOpenRef.current && !mobileSidebarOpen) document.querySelector<HTMLElement>('[data-testid="mobile-topbar-menu"]')?.focus();
    mobileSidebarOpenRef.current = mobileSidebarOpen;
  }, [mobileSidebarOpen]);
  useBackLayer(showShortcutHelp, () => setShowShortcutHelp(false), 6000);
  useBackLayer(paletteOpen, () => setPaletteOpen(false), 9500);

  useEffect(() => {
    if (isMobile) return;
    const keyMap    = buildKeyMap(shortcuts);
    const modKeyMap = buildModKeyMap(shortcuts);
    // Keys that are prefixes of two-key sequences (e.g. 'g' for 'gi').
    // Special keys like 'Delete' have length > 1 but are single keypresses — exclude them.
    const prefixKeys = new Set(
      Object.keys(keyMap).filter(k => k.length > 1 && !SPECIAL_KEYS.has(k)).map(k => k[0])
    );

    let pendingKey: string | null = null;
    let pendingTimer: ReturnType<typeof setTimeout> | null = null;

    const clearPending = () => {
      pendingKey = null;
      if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
    };

    const handler = (e: KeyboardEvent) => {
      // Never intercept when the compose modal or admin panel is open, or an input is focused
      if (composingRef.current || showAdminRef.current) return;
      const target = e.target;
      if (target instanceof HTMLElement) {
        const tag = target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) return;
      }
      // Modifier combos: emit registered actions, pass everything else through
      if (e.ctrlKey || e.metaKey) {
        const action = modKeyMap[e.key.toLowerCase()];
        if (action) { e.preventDefault(); shortcutBus.emit(action); }
        return;
      }
      if (e.altKey) return;

      const key = e.key;

      // Pure modifier keys — never intercept
      if (['CapsLock', 'Control', 'Meta', 'Alt', 'Shift'].includes(key)) return;

      // Escape cancels any pending prefix sequence
      if (key === 'Escape') { clearPending(); return; }

      // Resolve two-key sequences
      let resolved = key;
      if (pendingKey !== null) {
        resolved = pendingKey + key;
        clearPending();
      }

      // Check the keymap first — bound actions take priority, including special
      // keys like Delete that would otherwise be skipped below.
      const action = keyMap[resolved];
      if (action) {
        e.preventDefault();
        shortcutBus.emit(action);
        return;
      }

      // Skip non-character keys that aren't bound (arrow keys, F-keys, etc.)
      if (['Tab', 'Enter', 'Backspace', 'Delete',
           'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
           'Home', 'End', 'PageUp', 'PageDown', 'Insert',
           'F1', 'F2', 'F3', 'F4', 'F5', 'F6',
           'F7', 'F8', 'F9', 'F10', 'F11', 'F12'].includes(key)) {
        return;
      }

      // Check if this single key could start a two-key sequence
      if (prefixKeys.has(resolved) && resolved.length === 1) {
        e.preventDefault();
        pendingKey   = resolved;
        pendingTimer = setTimeout(clearPending, 1000);
        return;
      }

      // Typed key didn't match anything — clear any stale pending state
      if (pendingKey !== null) clearPending();
    };

    document.addEventListener('keydown', handler);
    return () => {
      document.removeEventListener('keydown', handler);
      clearPending();
    };
  }, [shortcuts, isMobile]); // Re-build key map only when shortcuts or device type changes

  // Subscribe to global actions that MailApp owns
  useEffect(() => {
    const onCompose   = () => openCompose({ accountId: useStore.getState().selectedAccountId || undefined });
    const onGoInbox   = () => setSelectedAccount(null, 'INBOX');
    const onShowHelp  = () => { if (!isMobile) setShowShortcutHelp(v => !v); };

    shortcutBus.on('compose',   onCompose);
    shortcutBus.on('goInbox',   onGoInbox);
    shortcutBus.on('showHelp',  onShowHelp);
    return () => {
      shortcutBus.off('compose',   onCompose);
      shortcutBus.off('goInbox',   onGoInbox);
      shortcutBus.off('showHelp',  onShowHelp);
    };
  }, [isMobile, openCompose, setSelectedAccount]);

  // Whole right-sidebar collapse toggle (cmd+/). Re-subscribed when applicability
  // flips so the handler never toggles a sidebar that is not rendered.
  useEffect(() => {
    const onToggleRightSidebar = () => { if (rightSidebarApplicable) toggleRightSidebarHidden(); };
    shortcutBus.on('toggleRightSidebar', onToggleRightSidebar);
    return () => shortcutBus.off('toggleRightSidebar', onToggleRightSidebar);
  }, [rightSidebarApplicable, toggleRightSidebarHidden]);

  // Close help overlay on Escape
  useEffect(() => {
    if (!showShortcutHelp) return;
    const handler = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); setShowShortcutHelp(false); } };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [showShortcutHelp]);

  // Cmd+K / Ctrl+K opens command palette
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault();
        setPaletteOpen(v => !v);
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, []);

  // Handle same-tab OAuth callback redirects (e.g. /?oauth_success=microsoft).
  // The popup case (window.opener present) is handled earlier in App.jsx before
  // auth is checked, so MailApp never mounts in that context.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const provider = params.get('oauth_success');
    const oauthError = params.get('oauth_error');
    const oidcSuccess = params.get('oidc_success');
    const oidcError = params.get('oidc_error');

    if (provider) {
      window.history.replaceState({}, '', '/');
      api.getAccounts()
        .then(accounts => { setAccounts(accounts); })
        .catch(console.error);
      if (provider === 'google') {
        // Google API authorization stores a provider connection; it does not create
        // or migrate a mailbox, so this must not open the Accounts screen.
        addNotification({ type: 'info', title: t('contacts.googleConnected.title'), body: t('contacts.googleConnected.body') });
      } else if (provider === 'microsoft_graph') {
        // Same rule for the Graph provider flow: a connection, not a mailbox.
        addNotification({ type: 'info', title: t('providers.microsoftGraphConnected.title'), body: t('providers.microsoftGraphConnected.body') });
      } else {
        setAdminTab('accounts');
        setShowAdmin(true);
      }
    } else if (oauthError) {
      // A failed authorization used to clear the URL and say nothing, so the only sign of it was
      // that nothing happened. The code is reported the way the connector's failures are.
      window.history.replaceState({}, '', '/');
      const key = providerFailureKey(oauthError);
      addNotification({
        type: 'error',
        title: t('providers.connectFailedTitle'),
        body: key ? t(key) : oauthError,
      });
    } else if (oidcSuccess) {
      window.history.replaceState({}, '', '/');
      if (oidcSuccess === 'linked') {
        addNotification({ type: 'info', title: t('admin.ssoLinked.title'), body: t('admin.ssoLinked.body') });
      }
    } else if (oidcError) {
      window.history.replaceState({}, '', '/');
      addNotification({ type: 'error', title: t('admin.ssoError.title'), body: oidcError });
    }
  }, [addNotification, setAccounts, setAdminTab, setShowAdmin, t]);

  return (
    <div style={{
      width: '100vw', height: 'var(--app-height, 100svh)',
      overflow: 'hidden', background: 'var(--bg-primary)',
      ...(desktopShell ? {
        display: 'flex',
        flexDirection: 'column',
        // Overlays that render as `position: fixed` (Settings) are viewport-relative
        // even though they live in this tree, so they read this to start below the
        // title bar instead of covering it.
        '--desktop-titlebar-offset': `${titlebarHeight}px`,
      } : {}),
    }}>
    {desktopShell && <DesktopTitleBar />}
    <div style={{
      display: 'flex',
      // Without the Electron title bar the page keeps its original block layout,
      // so the web and Capacitor shells are untouched. With it, the strip takes
      // its height and the content fills the rest (or keeps its own scaled size).
      ...(desktopShell ? { flex: scale !== 1 ? '0 0 auto' : 1, minHeight: 0 } : {}),
      width: scale !== 1 ? `${(vpSize.w / scale).toFixed(2)}px` : '100%',
      height: scale !== 1 ? `${(vpSize.h / scale).toFixed(2)}px` : '100%',
      '--mobile-nav-height': '0px',
      ...(scale !== 1 && {
        transform: `scale(${scale})`,
        transformOrigin: 'top left',
        '--app-height': `${(vpSize.h / scale).toFixed(2)}px`,
      }),
      overflow: 'hidden',
      background: 'var(--bg-primary)',
    }}>
      {isMobile ? (
        <MobileHeaderHost.Provider value={mobileHeaderHost}><div style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', minHeight: 0 }}>
          {/* The mobile bar always hosts the active surface's header: Contacts, Calendar,
              the message list, or the reader. The bare "Inboxora" fallback used to render
              only while the reader was open, stacking a second header under this bar — so
              the reader (like the list) must count as active. */}
          <MobileTopBar position={mobileNavigationPosition} moduleActive actionsRef={setMobileHeaderHost} onMenu={() => setMobileSidebarOpen(true)} onCompose={() => openCompose({ accountId: selectedAccountId || undefined })} t={t} />
          <div ref={mobileContentRef} style={{
            display: 'flex',
            flex: 1,
            minHeight: 0,
            width: '100%',
            position: 'relative',
            ...(mobileNavigationPosition === 'bottom' && { paddingTop: 'var(--sat)' }),
          }}>
          {/* Backdrop — covers full screen including status bar area */}
          {mobileSidebarOpen && (
            <div
              ref={mobileBackdropRef}
              data-testid="mobile-sidebar-backdrop"
              onClick={() => setMobileSidebarOpen(false)}
              style={{
                position: 'fixed', inset: 0, zIndex: 1299,
                background: 'var(--overlay-scrim)',
                backdropFilter: 'blur(6px)',
                WebkitBackdropFilter: 'blur(6px)',
              }}
            />
          )}
          {/* Slide-in sidebar drawer. Dragging it left to close is arbitrated by
              useMobileDrawerGesture, so no local touch handlers live here. */}
          <div
            ref={mobileDrawerRef}
            data-testid="mobile-sidebar"
            inert={mobileSidebarOpen ? undefined : true}
            style={{
              position: 'fixed', left: 0, top: 0, bottom: 0,
              zIndex: 1300, display: 'flex',
              transform: mobileSidebarOpen ? 'translateX(0)' : 'translateX(-100%)',
              transition: 'transform 0.25s cubic-bezier(0.25,0.46,0.45,0.94)',
              boxShadow: mobileSidebarOpen ? 'var(--shadow-drawer)' : 'none',
            }}
          >
            <Sidebar onEditProfile={openMobileProfile} />
          </div>
          {showScheduled && <ScheduledMail controller={scheduled} direction={currentLayoutDirection} compact={compactMail} onListResize={handleListResizeMouseDown} />}
          {showContacts && <div data-testid="mobile-contacts-page" style={{ display: 'flex', flex: 1, minWidth: 0, overflow: 'hidden', height: '100%' }}>
            <Suspense fallback={lazyFallback}><ContactsPage isActive={showContacts} /></Suspense>
          </div>}
          {showCalendar && <div data-testid="mobile-calendar-page" style={{ display: 'flex', flex: 1, minWidth: 0, overflow: 'hidden', height: '100%' }}>
            <Suspense fallback={lazyFallback}><CalendarPage isActive={showCalendar} /></Suspense>
          </div>}
          <div data-ce-reader-enabled={conversationReaderViewEnabled ? 'true' : 'false'} data-ce-reader-state={conversationReaderViewEnabled ? 'enabled' : 'disabled'} data-ce-conversation-id={conversationId || ''} data-ce-selected-message-id={selectedMessageId || ''} data-ce-resolution-error={conversationResolutionError ? 'true' : 'false'} style={{ flex: 1, display: !showContacts && !showCalendar && !showScheduled && !selectedMessageId && !(conversationReaderViewEnabled && conversationId) ? 'flex' : 'none', overflow: 'hidden', height: '100%' }}>
            <MessageList />
          </div>
          {/* The reader keeps native text selection: the drawer does not claim a
              gesture that starts here (the menu button and Back still work). */}
          <div data-ce-reader-pane="true" data-mobile-gesture-ignore="true" style={{ flex: 1, display: !showContacts && !showCalendar && !showScheduled && (selectedMessageId || (conversationReaderViewEnabled && conversationId)) ? 'flex' : 'none', overflow: 'hidden', height: '100%', minWidth: 0 }}>
            <MessagePane mode={conversationReaderViewEnabled && (conversationId || nativeThreadId) ? 'conversation' : 'single'} conversationId={conversationId} targetLogicalMessageId={targetLogicalMessageId} selectedConversationCopy={selectedConversationCopy} nativeThreadId={nativeThreadId} nativeFolder={nativeFolder} onReply={replyFromConversation} onNativeThreadUnavailable={handleNativeThreadUnavailable} onMobileBack={closeReader} />
          </div>
          {mobileProfileOpen && <ProfileModal onClose={closeMobileProfile} />}
          </div>
        </div></MobileHeaderHost.Provider>
      ) : (
        <>
          <Sidebar />
          {!sidebarCollapsed && (
            <div
              className="ui-resize-handle"
              onMouseDown={handleSidebarResizeMouseDown}
              style={{
                width: 1, flexShrink: 0, cursor: 'col-resize',
                background: 'var(--border-subtle)',
                transition: 'background 0.15s',
                zIndex: 10,
              }}
              onMouseEnter={ (e: React.MouseEvent<HTMLElement>) => { e.currentTarget.style.background = 'var(--accent)'; }}
              onMouseLeave={ (e: React.MouseEvent<HTMLElement>) => { e.currentTarget.style.background = 'var(--border-subtle)'; }}
            />
          )}
          <div style={{
            flex: 1, display: 'flex', overflow: 'hidden',
            minWidth: 0, flexDirection: currentLayoutDirection,
            height: '100%',
          }}>
            {showScheduled && <ScheduledMail controller={scheduled} direction={currentLayoutDirection} compact={compactMail} onListResize={handleListResizeMouseDown} />}
            {showContacts && <div style={{ display: 'flex', flex: 1, minWidth: 0, overflow: 'hidden', height: '100%' }}>
              <Suspense fallback={lazyFallback}><ContactsPage isActive={showContacts} /></Suspense>
            </div>}
            {showCalendar && <div data-testid="desktop-calendar-page" style={{ display: 'flex', flex: 1, minWidth: 0, overflow: 'hidden', height: '100%' }}>
              <Suspense fallback={lazyFallback}><CalendarPage /></Suspense>
            </div>}
            <div style={{ position: 'relative', display: showContacts || showCalendar || showScheduled ? 'none' : 'flex', flex: 1, minWidth: 0, overflow: 'hidden', height: '100%', flexDirection: currentLayoutDirection }}>
              <div data-ce-reader-enabled={conversationReaderViewEnabled ? 'true' : 'false'} data-ce-reader-state={conversationReaderViewEnabled ? 'enabled' : 'disabled'} data-ce-conversation-id={conversationId || ''} data-ce-selected-message-id={selectedMessageId || ''} data-ce-resolution-error={conversationResolutionError ? 'true' : 'false'} style={{
                ...mailListPanelStyle(currentLayoutDirection, compactMail), display: compactMail && readerOpen ? 'none' : 'flex',
              }}>
                <MessageList />
              </div>
              {!compactMail && currentLayoutDirection === 'row' && (
                <PanelResizeHandle testId="mail-list-resize" onMouseDown={handleListResizeMouseDown} />
              )}
              <div data-ce-reader-pane="true" style={{ ...mailReaderPanelStyle, display: compactMail && !readerOpen ? 'none' : 'flex' }}>
                {compactMail && <div className="tablet-reader-back"><Button variant="ghost" onClick={closeReader} aria-label={t('common.back')}>‹ {t('common.back')}</Button></div>}
                <MessagePane mode={conversationReaderViewEnabled && (conversationId || nativeThreadId) ? 'conversation' : 'single'} conversationId={conversationId} targetLogicalMessageId={targetLogicalMessageId} selectedConversationCopy={selectedConversationCopy} nativeThreadId={nativeThreadId} nativeFolder={nativeFolder} onReply={replyFromConversation} onNativeThreadUnavailable={handleNativeThreadUnavailable} onMobileBack={closeReader} />
              </div>
              {/* Generic right-sidebar column, populated from the content seam above. */}
              {currentLayoutDirection === 'row' && rightSidebarContent != null && (
                <>
                  {/* Resize handle is omitted while the sidebar is hidden. */}
                  {!rightSidebarHidden && (
                    <div
                      onMouseDown={handleRightSidebarResizeMouseDown}
                      style={{
                        width: 4, flexShrink: 0, cursor: 'col-resize',
                        background: 'var(--border-subtle)',
                        transition: 'background 0.15s',
                      }}
                      onMouseEnter={ (e: React.MouseEvent<HTMLElement>) => { e.currentTarget.style.background = 'var(--accent)'; }}
                      onMouseLeave={ (e: React.MouseEvent<HTMLElement>) => { e.currentTarget.style.background = 'var(--border-subtle)'; }}
                    />
                  )}
                  {/* Column wrapper collapses its width when hidden (message list reflows);
                      the inner block keeps its full width and slides off the right edge.
                      overflow:hidden clips the sidebar as it slides, kept mounted so both
                      directions animate. */}
                  <div style={{
                    position: 'relative', flexShrink: 0, overflow: 'hidden', height: '100%',
                    width: rightSidebarHidden ? 0 : 'var(--right-sidebar-width, 296px)',
                    ...(compactMail && !rightSidebarHidden ? { position: 'absolute', right: 0, top: 0, bottom: 0, zIndex: 25, background: 'var(--bg-primary)', boxShadow: 'var(--shadow-drawer)' } : {}),
                    // Disabled while dragging (mirrors Sidebar's isSidebarResizing guard):
                    // otherwise every mousemove's CSS-var write would animate toward the new
                    // width instead of tracking the cursor.
                    transition: isRightSidebarResizing ? 'none' : 'width 0.2s ease',
                  }}>
                    <div style={{
                      width: 'var(--right-sidebar-width, 296px)', height: '100%',
                      transform: rightSidebarHidden ? 'translateX(100%)' : 'translateX(0)',
                      transition: 'transform 0.2s ease',
                    }}>
                      {rightSidebarContent}
                    </div>
                  </div>
                  {/* Slim always-visible reopen affordance pinned to the right edge. */}
                  {rightSidebarHidden && (
                    <button
                      onClick={toggleRightSidebarHidden}
                      aria-label={t('rightSidebar.show')}
                      title={rightSidebarToggleHint ? `${t('rightSidebar.show')} (${rightSidebarToggleHint})` : t('rightSidebar.show')}
                      style={{
                        width: 18, flexShrink: 0, cursor: 'pointer', padding: 0,
                        border: 'none', borderLeft: '1px solid var(--border)',
                        background: 'var(--bg-secondary)', color: 'var(--text-tertiary)',
                        display: 'flex', alignItems: 'center', justifyContent: 'center',
                      }}
                      onMouseEnter={ (e: React.MouseEvent<HTMLElement>) => { e.currentTarget.style.color = 'var(--text-secondary)'; e.currentTarget.style.background = 'var(--bg-hover)'; }}
                      onMouseLeave={ (e: React.MouseEvent<HTMLElement>) => { e.currentTarget.style.color = 'var(--text-tertiary)'; e.currentTarget.style.background = 'var(--bg-secondary)'; }}
                    >
                      <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                        <polyline points="15 18 9 12 15 6" />
                      </svg>
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        </>
      )}

      <Suspense fallback={lazyFallback}>
        {composing && (accountsReady ? <ComposeModal key={composeSessionId} /> : (
          <div data-testid="compose-accounts-loading" aria-busy="true">{lazyFallback}</div>
        ))}
      </Suspense>
      <Suspense fallback={lazyFallback}>{showAdmin && <AdminPanel />}</Suspense>
      <Suspense fallback={null}><AttachmentPreviewModal /></Suspense>
      {/* Detached message windows (#219) — desktop only. */}
      {!isMobile && <Suspense fallback={null}><WindowLayer /></Suspense>}
      <Suspense fallback={null}>{hasNativeBridge && <ElectronNotificationBridge />}</Suspense>
      {/* Records every Inboxora view change so the desktop title bar's Back and
          Forward walk app views instead of browser documents. */}
      {desktopShell && <AppViewHistoryRecorder />}
      <ScheduledUndo controller={scheduled} />
      <ScheduledDialogs controller={scheduled} />
      <NotificationToasts />
      <PluginRuntime />
      <CommandPalette open={paletteOpen} onClose={closePalette} />

      {/* Keyboard shortcut help overlay — toggled by the '?' key */}
      {showShortcutHelp && (
        <ShortcutHelpOverlay
          shortcuts={shortcuts}
          onClose={() => setShowShortcutHelp(false)}
        />
      )}
    </div>
    </div>
  );
}

function MobileTopBar({ position, moduleActive, actionsRef, onMenu, onCompose, t }: {
  position: string;
  moduleActive: boolean;
  actionsRef: React.Ref<HTMLDivElement>;
  onMenu: () => void;
  onCompose: () => void;
  t: TFunction;
}) {
  return (
    <div data-testid="mobile-topbar" data-position={position} style={{
      order: position === 'bottom' ? 2 : 0,
      ...(position === 'bottom' && { borderTop: '1px solid var(--border-subtle)' }),
      display: 'flex', alignItems: 'center', gap: 4,
      padding: position === 'bottom' ? '4px 8px calc(4px + var(--sab))' : 'calc(4px + var(--sat)) 8px 4px',
      borderBottom: '1px solid var(--border-subtle)', background: 'var(--bg-secondary)',
      flexShrink: 0,
    }}>
      <button type="button" data-testid="mobile-topbar-menu" onClick={onMenu} aria-label={t('messageList.menu', 'Menu')} style={{
        background: 'none', border: 'none', color: 'var(--text-secondary)',
        cursor: 'pointer', padding: 0, borderRadius: 7,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        minWidth: 44, minHeight: 44,
      }}>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/></svg>
      </button>
      <div ref={actionsRef} className="mobile-header-content" style={{ display: moduleActive ? 'flex' : 'none' }} />
      {!moduleActive && <><span style={{ fontFamily: 'var(--font-display)', fontSize: 16, fontWeight: 600, flex: 1, minWidth: 0 }}>Inboxora</span>
      <button type="button" onClick={onCompose} aria-label={t('sidebar.compose')} style={{
        background: 'none', border: 'none', color: 'var(--accent)',
        cursor: 'pointer', padding: 0, borderRadius: 7,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        minWidth: 44, minHeight: 44,
      }}>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true"><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
      </button></>}
    </div>
  );
}

const SPECIAL_KEY_LABEL_BY_NAME: Record<string, string | undefined> = SPECIAL_KEY_LABELS;

function ShortcutHelpOverlay({ shortcuts, onClose }: { shortcuts: NonNullable<Parameters<typeof getEffectiveShortcuts>[0]>; onClose: () => void }) {
  const { t } = useTranslation();
  const effective = getEffectiveShortcuts(shortcuts);
  const groups    = getGroupedActions();

  const keyBadge = (key: string | null | undefined) => {
    if (!key) return <span style={{ color: 'var(--text-tertiary)', fontSize: 11 }}>—</span>;
    // Modifier combos like 'ctrl+p'
    const mod = parseModKey(key);
    if (mod) {
      return (
        <span style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
          <kbd style={kbdStyle}>{modLabel(mod.mod)}</kbd>
          <span style={{ color: 'var(--text-tertiary)', margin: '0 2px', fontSize: 10 }}>+</span>
          <kbd style={kbdStyle}>{mod.bare.toUpperCase()}</kbd>
        </span>
      );
    }
    // Special key names like 'Delete', 'ArrowUp' — single keypress, render as one badge
    const specialLabel = SPECIAL_KEY_LABEL_BY_NAME[key];
    if (specialLabel) {
      return <kbd style={kbdStyle}>{specialLabel}</kbd>;
    }
    // For two-key sequences like 'gi', render each key separately
    const parts = key.length > 1
      ? [...key].map((c, i) => (
          <span key={i}>
            <kbd style={kbdStyle}>{c}</kbd>
            {i < key.length - 1 && <span style={{ color: 'var(--text-tertiary)', margin: '0 2px', fontSize: 10 }}>{t('shortcuts.then')}</span>}
          </span>
        ))
      : [<kbd key={0} style={kbdStyle}>{key}</kbd>];
    return <span style={{ display: 'flex', alignItems: 'center', gap: 2 }}>{parts}</span>;
  };

  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed', inset: 0, zIndex: 6000,
        background: 'rgba(0,0,0,0.6)',
        backdropFilter: 'blur(8px)',
        WebkitBackdropFilter: 'blur(8px)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        padding: 24,
        animation: 'backdrop-enter var(--motion-fast) var(--ease-standard) both',
      }}
    >
      <div
        onClick={ (e: React.MouseEvent<HTMLElement>) => e.stopPropagation()}
        style={{
          background: 'var(--bg-secondary)',
          border: '1px solid var(--border)',
          borderRadius: 14,
          boxShadow: 'var(--shadow-modal)',
          width: '100%', maxWidth: 680,
          maxHeight: '80vh', overflow: 'auto',
          padding: '24px 28px',
          animation: 'modal-enter var(--motion-normal) var(--ease-emphasized) both',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 20 }}>
          <div style={{ fontSize: 16, fontWeight: 700, color: 'var(--text-primary)' }}>{t('shortcuts.title')}</div>
          <button
            onClick={onClose}
            style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-tertiary)', padding: 4, display: 'flex' }}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
              <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
            </svg>
          </button>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0 32px' }}>
          {Object.entries(groups).map(([groupName, actions]) => (
            <div key={groupName} style={{ marginBottom: 20 }}>
              <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-tertiary)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 8 }}>
                {t(groupName)}
              </div>
              {actions.map(({ action, descriptionKey }) => (
                <div key={action} style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                  padding: '5px 0', borderBottom: '1px solid var(--border-subtle)',
                }}>
                  <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{t(descriptionKey)}</span>
                  {keyBadge(effective[action])}
                </div>
              ))}
            </div>
          ))}
        </div>

        <div style={{ marginTop: 8, fontSize: 11, color: 'var(--text-tertiary)', textAlign: 'center' }}>
          {t('shortcuts.customizeHint')} &nbsp;·&nbsp; {t('shortcuts.closeHint')}
        </div>
      </div>
    </div>
  );
}

const kbdStyle = {
  display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
  minWidth: 22, height: 20, padding: '0 5px',
  background: 'var(--bg-tertiary)', border: '1px solid var(--border)',
  borderBottomWidth: 2, borderRadius: 4,
  fontSize: 11, fontFamily: 'monospace', fontWeight: 600,
  color: 'var(--text-primary)',
};

export default memo(MailApp);
