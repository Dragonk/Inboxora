import i18n from '../i18n.ts';
import { openNotificationMessage } from '../utils/notificationNavigation.ts';
import { useEffect, useRef, useCallback } from 'react';
import { useStore } from '../store/index.ts';
import { api } from '../utils/api.ts';
import { installCapacitorNativeBridge } from '../utils/capacitorNativeBridge.ts';
import { playNotificationSound } from '../utils/notificationSounds.ts';
import { requestMailRefresh, cancelMailRefresh } from '../utils/mailRefresh.ts';
import { restorePushSubscription } from '../utils/pushSubscription.ts';
import { ensureNativePushRegistered } from '../utils/nativePush.ts';
import { dispatchPluginWsMessage, dispatchPluginReconnect } from '../plugins/events.ts';
import { accountAffectsUnifiedInbox } from '../utils/unifiedInbox.ts';
import { recordDiagEvent } from '../utils/diagEvents.ts';


async function _forwardNativeNewMailNotification(notification: { title?: string; body?: string; [key: string]: unknown }) {
  await installCapacitorNativeBridge();
  window.inboxoraNative?.notifications?.showNewMail?.({
    title: notification.title,
    body: notification.body,
    count: notification.count,
    accountId: notification.accountId,
    folder: notification.folder,
    messageId: notification.messageId,
    message: notification.message,
  }).catch(() => {});
}

// Auth-related close codes that should not trigger reconnect
const NO_RECONNECT_CODES = new Set([1008, 4001, 4003]);

// Module-level timer for debouncing backfill_progress refreshes
let backfillRefreshTimer: ReturnType<typeof setTimeout> | undefined = undefined;
const BACKOFF_BASE = 1000;
const BACKOFF_MAX = 30000;

/** The socket this hook uses, plus the heartbeat fields it attaches. */
interface HeartbeatWebSocket extends WebSocket {
  _lastActivity?: number;
  _pingInterval?: ReturnType<typeof setInterval>;
}

/** A message row as carried by a `new_messages` WebSocket payload (camelCase, unlike StoreMessageRow). */
interface WsMessageRow {
  id: string;
  fromName?: string | null;
  fromEmail?: string | null;
  subject?: string | null;
  snippet?: string | null;
  [key: string]: unknown;
}

/** One entry of a `message_flags` payload's `changes` array. */
interface WsMessageFlagChange {
  id?: string;
  is_read?: boolean;
  is_starred?: boolean;
}

/** Every core WebSocket message shape, discriminated on `type`. */
type WsIncomingMessage =
  | { type: 'mail_state_changed'; accountId: string; folders: string[] | null }
  | { type: 'new_messages'; accountId: string; folder: string; messages?: WsMessageRow[]; count: number; alertMessages?: WsMessageRow[]; alertCount?: number }
  | { type: 'exists_hint'; accountId: string; delta: number }
  | { type: 'account_connected'; accountId: string }
  | { type: 'folders_synced'; accountId: string }
  | { type: 'account_error'; accountId: string; error?: string }
  | { type: 'backfill_all_start'; accountId: string }
  | { type: 'backfill_progress'; accountId: string; synced: number; total: number | null }
  | { type: 'backfill_complete'; accountId: string }
  | { type: 'backfill_all_complete'; accountId: string }
  | { type: 'folder_updated'; accountId: string; folder: string }
  | { type: 'sync_complete'; accountId: string | null }
  | { type: 'folder_emptied'; accountId: string; folder: string; ok: boolean }
  | { type: 'rules_run_progress'; jobId: string; processed: number; matched: number; state: 'running' | 'completed' | 'failed'; error?: string }
  | { type: 'snooze_wakeup'; accountId: string }
  | { type: 'flags_synced'; accountId: string }
  | { type: 'message_flags'; accountId?: string; changes?: WsMessageFlagChange[] };

type PluginWsMessage = { type: string; accountId?: string; [key: string]: unknown };
type DecodedWsMessage = WsIncomingMessage | PluginWsMessage;
type CoreMessageType = WsIncomingMessage['type'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

function isOptionalNumber(value: unknown): value is number | undefined {
  return value === undefined || typeof value === 'number';
}

function isWsMessageRow(value: unknown): value is WsMessageRow {
  return isRecord(value)
    && typeof value.id === 'string'
    && (value.fromName === undefined || value.fromName === null || typeof value.fromName === 'string')
    && (value.fromEmail === undefined || value.fromEmail === null || typeof value.fromEmail === 'string')
    && (value.subject === undefined || value.subject === null || typeof value.subject === 'string')
    && (value.snippet === undefined || value.snippet === null || typeof value.snippet === 'string');
}

function isWsMessageFlagChange(value: unknown): value is WsMessageFlagChange {
  return isRecord(value)
    && isOptionalString(value.id)
    && (value.is_read === undefined || typeof value.is_read === 'boolean')
    && (value.is_starred === undefined || typeof value.is_starred === 'boolean');
}

function isCoreMessageType(value: string): value is CoreMessageType {
  return value === 'mail_state_changed' || value === 'new_messages' || value === 'exists_hint' || value === 'account_connected'
    || value === 'folders_synced' || value === 'account_error' || value === 'backfill_all_start'
    || value === 'backfill_progress' || value === 'backfill_complete' || value === 'backfill_all_complete'
    || value === 'folder_updated' || value === 'sync_complete' || value === 'folder_emptied'
    || value === 'rules_run_progress'
    || value === 'snooze_wakeup' || value === 'flags_synced' || value === 'message_flags';
}

function isWsIncomingMessage(value: unknown): value is WsIncomingMessage {
  if (!isRecord(value) || typeof value.type !== 'string') return false;
  switch (value.type) {
    case 'mail_state_changed':
      return typeof value.accountId === 'string' && (value.folders === null
        || (Array.isArray(value.folders) && value.folders.length <= 32 && value.folders.every(folder => typeof folder === 'string')));
    case 'new_messages':
      return typeof value.accountId === 'string' && typeof value.folder === 'string' && typeof value.count === 'number'
        && (value.messages === undefined || (Array.isArray(value.messages) && value.messages.every(isWsMessageRow)))
        && (value.alertMessages === undefined || (Array.isArray(value.alertMessages) && value.alertMessages.every(isWsMessageRow)))
        && isOptionalNumber(value.alertCount);
    case 'exists_hint': return typeof value.accountId === 'string' && typeof value.delta === 'number';
    case 'account_connected': case 'folders_synced': case 'backfill_all_start': case 'backfill_complete':
    case 'backfill_all_complete': case 'snooze_wakeup': case 'flags_synced': return typeof value.accountId === 'string';
    case 'account_error': return typeof value.accountId === 'string' && isOptionalString(value.error);
    case 'backfill_progress': return typeof value.accountId === 'string' && typeof value.synced === 'number' && (typeof value.total === 'number' || value.total === null);
    case 'folder_updated': return typeof value.accountId === 'string' && typeof value.folder === 'string';
    case 'sync_complete': return typeof value.accountId === 'string' || value.accountId === null;
    case 'folder_emptied': return typeof value.accountId === 'string' && typeof value.folder === 'string' && typeof value.ok === 'boolean';
    case 'rules_run_progress': return typeof value.jobId === 'string' && typeof value.processed === 'number' && typeof value.matched === 'number'
      && (value.state === 'running' || value.state === 'completed' || value.state === 'failed') && isOptionalString(value.error);
    case 'message_flags': return isOptionalString(value.accountId) && (value.changes === undefined || (Array.isArray(value.changes) && value.changes.every(isWsMessageFlagChange)));
    default: return false;
  }
}

function isPluginWsMessage(value: unknown): value is PluginWsMessage {
  return isRecord(value) && typeof value.type === 'string' && isOptionalString(value.accountId);
}

function parseWsMessage(raw: string): DecodedWsMessage | null {
  const parsed: unknown = JSON.parse(raw);
  if (!isPluginWsMessage(parsed)) return null;
  if (isCoreMessageType(parsed.type)) return isWsIncomingMessage(parsed) ? parsed : null;
  return parsed;
}

export function useWebSocket() {
  const wsRef = useRef<HeartbeatWebSocket | null>(null);
  const reconnectTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mountedRef = useRef(true);
  const reconnectAttempt = useRef(0);
  // True once the socket has connected at least once. Distinguishes the initial
  // page-load connect (message list is freshly fetched anyway) from any later
  // reconnect — backoff OR a wake/visibility revive — which must run the catch-up
  // so mail that arrived while the socket was down shows without a manual refresh.
  // reconnectAttempt can't be used for this: revive() resets it to 0 before
  // reconnecting, which made a wake-triggered reconnect look like a first connect.
  const hasConnectedBefore = useRef(false);
  const addNotification = useStore((s) => s.addNotification);
  const updateAccount = useStore((s) => s.updateAccount);
  const setBackfillProgress = useStore((s) => s.setBackfillProgress);
  // A language change gives `t` a new identity. Keep it in a ref so it never
  // re-creates handleMessage/connect and tears down a healthy socket (the
  // cleanup cancels mail refresh and invalidates in-flight unread requests).
  const handleMessage = useCallback((data: DecodedWsMessage) => {
    if (!isWsIncomingMessage(data)) {
      dispatchPluginWsMessage(data);
      return;
    }

    switch (data.type) {
      case 'mail_state_changed': {
        recordDiagEvent({ category: 'event', type: 'mail_state_changed', accountId: data.accountId });
        requestMailRefresh(data.accountId);
        break;
      }
      case 'new_messages': {
        // Blip the sync icon — a real change just synced in, so show background activity
        // even though we no longer broadcast sync_complete on every (mostly-idle) tick.
        window.dispatchEvent(new CustomEvent('inboxora:sync_done'));
        const { messages, count, accountId, folder } = data;
        // Invalidation does not require an alert payload, sound or permission.
        requestMailRefresh(accountId);
        // alertMessages/alertCount are provided by the server when inbox rules ran;
        // they exclude messages silenced by a mark_read rule. Fall back to the full
        // messages/count for servers or code paths that don't send the alert fields.
        const alertCount = data.alertCount ?? count;
        const isInbox = !folder || folder === 'INBOX';

        // Note: no raw folder name here — a custom folder name would be identifying,
        // and the scrub net only catches emails/IPs/tokens. isInbox is the safe signal.
        recordDiagEvent({ category: 'event', type: 'new_messages', accountId, isInbox, count, alertCount });

        if (messages && messages.length > 0) {
          const alertMessages = data.alertMessages ?? messages;
          // In-app notifications and sounds are inbox-only — non-inbox folder syncs
          // (Archive, Spam, on-demand syncs) should not trigger alerts for old mail.
          // Also skipped when all messages were silenced by a mark_read rule (alertCount === 0).
          if (isInbox && alertCount > 0) {
            const latest = alertMessages[0];
            const notificationEpoch = useStore.getState().authEpoch;
            const notification = {
              type: 'new_mail',
              actionLabel: i18n.t('common.view'),
              onAction: () => { void openNotificationMessage(latest.id, accountId, notificationEpoch).catch(() => {
                const state = useStore.getState();
                if (state.authEpoch === notificationEpoch && state.user && !state.isLocked) {
                  addNotification({ type: 'error', title: i18n.t('accountUi.targetUnavailable') });
                }
              }); },
              accountId,
              folder: folder || 'INBOX',
              messageId: latest.id,
              message: latest,
              title: latest.fromName || latest.fromEmail || i18n.t('notifications.newMessage'),
              body: [latest.subject, latest.snippet].filter(Boolean).join('\n') || i18n.t('common.noSubject'),
              count: alertCount,
            };

            if (document.visibilityState === 'visible') {
              addNotification(notification);
              const state = useStore.getState();
              // The custom sound is read from localStorage lazily, only when it is played.
              const customSound = state.ensureCustomSoundLoaded();
              playNotificationSound(state.notificationSound, customSound);
            }

            _forwardNativeNewMailNotification(notification);
          }

        }

        // Refresh unread counts from the server. Messages are fully inserted in the
        // DB by the time new_messages fires, so this returns the authoritative count
        // and corrects any optimistic delta that exists_hint applied earlier.
        // Also handles periodic syncs that have no preceding exists_hint.
        break;
      }

      case 'exists_hint': {
        // Optimistic unread increment: fired immediately when the IMAP server
        // signals new mail, before the full fetch+insert cycle completes.
        // The subsequent new_messages event will correct the count to the
        // authoritative server value.
        const { accountId, delta } = data;
        const counts = useStore.getState().unreadCounts;
        const byAccount = { ...counts.byAccount };
        byAccount[accountId] = (byAccount[accountId] || 0) + delta;
        const total = accountAffectsUnifiedInbox(useStore.getState().accounts, accountId)
          ? counts.total + delta
          : counts.total;
        const newCounts = { total, byAccount };
        useStore.setState({ unreadCounts: newCounts });
        recordDiagEvent({ category: 'unread', cause: 'exists_hint', accountId, delta, beforeTotal: counts.total, afterTotal: total });
        break;
      }

      case 'account_connected': {
        updateAccount(data.accountId, { sync_error: null });
        break;
      }

      case 'folders_synced': {
        // The folder structure was re-listed (periodic folder sync or a manual
        // "Sync folders now") — refetch so new/renamed folders appear in the sidebar.
        const epoch = useStore.getState().authEpoch;
        api.getFolders(data.accountId)
          .then(f => {
            const current = useStore.getState();
            if (mountedRef.current && current.authEpoch === epoch && current.user && !current.isLocked) current.setFolders(data.accountId, f);
          })
          .catch(() => {});
        break;
      }

      case 'account_error': {
        updateAccount(data.accountId, { sync_error: data.error });
        break;
      }

      case 'backfill_all_start': {
        setBackfillProgress(data.accountId, { synced: 0, total: null });
        break;
      }

      case 'backfill_progress': {
        // Update progress state for the settings UI
        setBackfillProgress(data.accountId, { synced: data.synced, total: data.total });
        // Trigger a silent message list refresh so newly synced messages appear
        // Debounce to avoid hammering the API on every batch
        clearTimeout(backfillRefreshTimer);
        backfillRefreshTimer = setTimeout(() => {
          requestMailRefresh();
        }, 2000);
        break;
      }

      case 'backfill_complete': {
        clearTimeout(backfillRefreshTimer);
        requestMailRefresh();
        break;
      }

      case 'backfill_all_complete': {
        clearTimeout(backfillRefreshTimer);
        requestMailRefresh();
        const { backfillProgress } = useStore.getState();
        const completedBackfillProgress = { ...backfillProgress };
        delete completedBackfillProgress[data.accountId];
        useStore.setState({ backfillProgress: completedBackfillProgress });
        break;
      }

      case 'folder_updated': {
        requestMailRefresh(data.accountId);
        break;
      }

      case 'sync_complete': {
        requestMailRefresh(data.accountId ?? undefined);
        break;
      }

      case 'folder_emptied': {
        addNotification({ title: data.ok ? i18n.t('sidebar.emptied') : i18n.t('sidebar.emptyFailed') });
        requestMailRefresh(data.accountId);
        break;
      }
      case 'rules_run_progress': {
        // The rule run is a background job now; the admin panel listens for the
        // counters and the message list refreshes once when it ends.
        window.dispatchEvent(new CustomEvent('inboxora:rules-run-progress', { detail: data }));
        if (data.state !== 'running') window.dispatchEvent(new Event('inboxora:rules-ran'));
        break;
      }
      case 'snooze_wakeup':
      case 'flags_synced': {
        requestMailRefresh(data.accountId);
        break;
      }

      case 'message_flags': {
        // A read/star flag changed on ANOTHER of this user's devices. Apply it to the matching
        // rows in place immediately. Debounced background reconciliation also covers
        // collapsed threads whose changed physical copies are not in the local cache.
        const { changes } = data;
        if (Array.isArray(changes) && changes.length) {
          const { updateMessage } = useStore.getState();
          const readIds: string[] = [];
          for (const c of changes) {
            if (!c || !c.id) continue;
            const patch: { is_read?: boolean; is_starred?: boolean } = {};
            if (typeof c.is_read === 'boolean') patch.is_read = c.is_read;
            if (typeof c.is_starred === 'boolean') patch.is_starred = c.is_starred;
            if (Object.keys(patch).length) updateMessage(c.id, patch, data.accountId);
            // Dismiss the native Android notification once the message is read on ANY
            // device. The native layer cancels by message id and forgets ids it never
            // posted, so a fire-and-forget call is safe here.
            if (c.is_read === true) readIds.push(c.id);
          }
          if (readIds.length) {
            void window.inboxoraNative?.notifications?.cancelMessageNotifications?.(readIds);
          }
          requestMailRefresh(data.accountId);
        }
        break;
      }

    }
  }, [addNotification, updateAccount, setBackfillProgress]);

  const connect = useCallback(() => {
    // Clean up any existing socket before opening a new one — prevents duplicate
    // connections if connect() is called while a previous socket is still open.
    if (wsRef.current && wsRef.current.readyState !== WebSocket.CLOSED) {
      wsRef.current.onclose = null;  // prevent old socket's close from scheduling another reconnect
      clearInterval(wsRef.current._pingInterval);
      wsRef.current.close();
    }
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws: HeartbeatWebSocket = new WebSocket(`${protocol}//${window.location.host}/ws`);

    const socketAuthEpoch = useStore.getState().authEpoch;
    ws.onopen = () => {
      const auth = useStore.getState();
      if (!mountedRef.current || auth.authEpoch !== socketAuthEpoch || !auth.user || auth.isLocked) { ws.close(); return; }
      requestMailRefresh();
      const wasReconnect = hasConnectedBefore.current;
      hasConnectedBefore.current = true;
      reconnectAttempt.current = 0;
      ws._lastActivity = Date.now();
      // Ping every 30s. If no message (including the server's pong) has arrived in ~2.5 intervals,
      // the socket is half-open — common after sleep/network blips, where onclose never fires and
      // the tab silently stops receiving updates. Force-close it so onclose schedules a reconnect.
      const pingInterval = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (Date.now() - (ws._lastActivity || 0) > 75000) {
          try { ws.close(); } catch { /* onclose reconnects */ }
          return;
        }
        ws.send(JSON.stringify({ type: 'ping' }));
      }, 30000);
      ws._pingInterval = pingInterval;
      // On reconnect, catch up on any messages that arrived during the outage
      if (wasReconnect) {
        recordDiagEvent({ category: 'ws', type: 'reconnect' });
        requestMailRefresh();
        // A plugin's rail/derived data can drift during the outage — events fired while the socket
        // was down are lost, not buffered. Let each activated plugin resync (GTD refetches its
        // sections). Core stays plugin-agnostic.
        dispatchPluginReconnect();
      }
    };

    ws.onmessage = (event) => {
      const auth = useStore.getState();
      if (auth.authEpoch !== socketAuthEpoch || !auth.user || auth.isLocked) return;
      ws._lastActivity = Date.now(); // any inbound frame (incl. pong) proves the socket is alive
      try {
        if (typeof event.data !== 'string') return;
        const data = parseWsMessage(event.data);
        if (data) handleMessage(data);
      } catch (err) { console.error('WS message error:', err); }
    };

    ws.onclose = (event) => {
      clearInterval(ws._pingInterval);
      if (!mountedRef.current || NO_RECONNECT_CODES.has(event.code)) return;
      const attempt = reconnectAttempt.current;
      const delay = Math.min(BACKOFF_BASE * 2 ** attempt, BACKOFF_MAX);
      const jitter = Math.random() * 0.3 * delay;
      reconnectAttempt.current = attempt + 1;
      reconnectTimer.current = setTimeout(connect, delay + jitter);
    };

    ws.onerror = () => ws.close();
    wsRef.current = ws;
  }, [handleMessage]);

  useEffect(() => {
    mountedRef.current = true;
    connect();
    return () => {
      mountedRef.current = false;
      cancelMailRefresh();
      clearTimeout(backfillRefreshTimer);
      clearTimeout(reconnectTimer.current);
      if (wsRef.current) wsRef.current.close();
    };
  }, [connect]);

  // Revive a dropped socket the moment the user returns to the tab or the network comes back,
  // instead of waiting out the reconnect backoff. (Half-open sockets are handled by the heartbeat.)
  useEffect(() => {
    const revive = () => {
      if (document.visibilityState !== 'visible') return;
      requestMailRefresh(undefined, { invalidateCache: false });
      restorePushSubscription();
      const ws = wsRef.current;
      if (ws?.readyState === WebSocket.OPEN && Date.now() - (ws._lastActivity || 0) > 30000) {
        connect();
        return;
      }
      if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
        clearTimeout(reconnectTimer.current);
        reconnectAttempt.current = 0;
        connect();
      }
    };
    const pushed = (event: MessageEvent) => {
      if (event.data?.type !== 'inboxora_mail_changed') return;
      requestMailRefresh(); // counts also reconcile for a live background window
      revive();
    };
    const onPageShow = (event: PageTransitionEvent) => { if (event.persisted) revive(); };
    const countsChanged = (event: Event) => {
      const accountId: unknown = event instanceof CustomEvent ? event.detail?.accountId : undefined;
      requestMailRefresh(typeof accountId === 'string' && accountId.trim() === accountId && accountId.length > 0 ? accountId : undefined);
    };
    navigator.serviceWorker?.addEventListener('message', pushed);
    window.addEventListener('inboxora:unread_changed', countsChanged);
    restorePushSubscription();
    // Android: make sure the native push registration exists for the signed-in
    // user. Runs once per mount; the native side reconciles it on the WorkManager
    // cadence afterwards.
    ensureNativePushRegistered();
    document.addEventListener('visibilitychange', revive);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('online', revive);
    return () => {
      navigator.serviceWorker?.removeEventListener('message', pushed);
      window.removeEventListener('inboxora:unread_changed', countsChanged);
      document.removeEventListener('visibilitychange', revive);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('online', revive);
    };
  }, [connect]);

  return wsRef;
}
