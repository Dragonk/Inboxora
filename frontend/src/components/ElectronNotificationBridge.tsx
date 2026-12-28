import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore } from '../store/index.ts';
import { api } from '../utils/api.ts';
import { queueStarStateMutation, isLatestStarStateMutation } from '../utils/starStateMutation.ts';
import { mailMutationStatus, mailMutationFailure, mutationNotice } from '../utils/mailMutationOutcome.ts';
import { requestMailRefresh } from '../utils/mailRefresh.ts';
import { installCapacitorNativeBridge } from '../utils/capacitorNativeBridge.ts';
import { createBoundedActionIdTracker, isNativeActionSessionActive, isTrustedNativeMessage } from '../utils/nativeActionSecurity.ts';
import { openNotificationMessage } from '../utils/notificationNavigation.ts';
import type { StoreMessageRow, StoreState } from '../store/index.ts';
import { toAppError } from '../utils/errors.ts';

function linuxInstructionPath(filePath: string | null | undefined) {
  const normalized = String(filePath || '').replace(/\\/g, '/');
  if (!normalized) return null;
  return normalized.replace(/^\/home\/[^/]+(?=\/)/, '$HOME');
}

function getLinuxInstallCommandFromPath(filePath: string | null | undefined) {
  const normalized = linuxInstructionPath(filePath);
  if (!normalized) return null;

  const escaped = normalized.startsWith('$HOME/')
    ? normalized.replace(/(["\\`])/g, '\\$1')
    : normalized.replace(/(["\\$`])/g, '\\$1');
  const quotedPath = `"${escaped}"`;

  if (/\.deb$/i.test(normalized)) return `sudo apt install ${quotedPath}`;
  if (/\.rpm$/i.test(normalized)) return `sudo dnf install ${quotedPath}`;
  return null;
}

function isLinuxPackagePath(filePath: string | null | undefined) {
  return /\.(deb|rpm)$/i.test(String(filePath || ''));
}

type NativeAction = 'new-mail' | 'open-message' | 'reply-message' | 'delete-message' | 'star-message' | 'sync' | 'open-calendar' | 'open-contacts';

interface NativeComposeData {
  to?: string | string[];
  cc?: string | string[];
  bcc?: string | string[];
  subject?: string;
  body?: string;
  [key: string]: unknown;
}

interface NativeActionPayload {
  action: NativeAction;
  id?: string;
  messageId?: string;
  accountId?: string;
  folder?: string;
  message?: StoreMessageRow;
  composeData?: NativeComposeData;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isNativeComposeData(value: unknown): value is NativeComposeData {
  if (!isRecord(value)) return false;
  const recipientFields = ['to', 'cc', 'bcc'];
  const textFields = ['subject', 'body'];
  return recipientFields.every((field) => {
    const recipient = value[field];
    return recipient === undefined || typeof recipient === 'string' || isStringList(recipient);
  }) && textFields.every((field) => value[field] === undefined || typeof value[field] === 'string');
}

function isStoreMessageRow(value: unknown): value is StoreMessageRow {
  return isRecord(value) && typeof value.id === 'string' && typeof value.account_id === 'string';
}

/**
 * The native mail event can carry the row the WebSocket broadcasts, which uses
 * camelCase field names (`accountId`, `fromEmail`, ...) instead of the store's
 * snake_case. Missing extras must never invalidate the whole action: the
 * message id alone is enough to open the message.
 */
function normalizeNativeMessage(value: Record<string, unknown>, payloadAccountId?: string): StoreMessageRow | null {
  const id = typeof value.id === 'string' ? value.id : null;
  if (!id) return null;
  const accountId = typeof value.account_id === 'string' ? value.account_id
    : typeof value.accountId === 'string' ? value.accountId
      : payloadAccountId;
  if (typeof accountId !== 'string' || !accountId) return null;

  const text = (snake: string, camel: string) => {
    const raw = value[snake] ?? value[camel];
    return typeof raw === 'string' ? raw : undefined;
  };
  return {
    ...value,
    id,
    account_id: accountId,
    from_email: text('from_email', 'fromEmail'),
    from_name: text('from_name', 'fromName'),
    message_id: text('message_id', 'messageId'),
    reply_to: value.reply_to ?? value.replyTo,
    subject: typeof value.subject === 'string' ? value.subject : undefined,
  } as StoreMessageRow;
}

function nativeActionFrom(value: unknown): NativeAction | null {
  switch (value) {
    case 'new-mail':
    case 'open-message':
    case 'reply-message':
    case 'delete-message':
    case 'star-message':
    case 'open-calendar':
    case 'open-contacts':
    case 'sync':
      return value;
    default:
      return null;
  }
}

function parseNativeActionPayload(value: unknown): NativeActionPayload | null {
  const action = nativeActionFrom(typeof value === 'string' ? value : isRecord(value) ? value.action : undefined);
  if (!action || !isRecord(value)) return action ? { action } : null;
  if (
    (value.id !== undefined && typeof value.id !== 'string')
    || (value.messageId !== undefined && typeof value.messageId !== 'string')
    || (value.accountId !== undefined && typeof value.accountId !== 'string')
    || (value.folder !== undefined && typeof value.folder !== 'string')
    || (value.composeData !== undefined && !isNativeComposeData(value.composeData))
  ) return null;

  const payload: NativeActionPayload = { action };
  if (typeof value.id === 'string') payload.id = value.id;
  if (typeof value.messageId === 'string') payload.messageId = value.messageId;
  if (typeof value.accountId === 'string') payload.accountId = value.accountId;
  if (typeof value.folder === 'string') payload.folder = value.folder;
  if (isStoreMessageRow(value.message)) payload.message = value.message;
  else if (isRecord(value.message)) {
    const message = normalizeNativeMessage(value.message, payload.accountId);
    if (message) payload.message = message;
  }
  if (!payload.messageId && payload.message) payload.messageId = payload.message.id;
  if (isNativeComposeData(value.composeData)) payload.composeData = value.composeData;
  return payload;
}

export default function ElectronNotificationBridge() {
  const { t, i18n } = useTranslation();
  const addNotification = useStore((state: StoreState) => state.addNotification);
  const openCompose = useStore((state: StoreState) => state.openCompose);
  const totalUnread = useStore((state: StoreState) => state.unreadCounts.total);
  const lastActionRef = useRef<{ action: NativeAction | null; time: number }>({ action: null, time: 0 });
  const processedActionIdsRef = useRef(createBoundedActionIdTracker());
  // One notification tap can arrive both as an in-memory action and from the
  // persisted handoff; open it once.
  const claimedOpenIdsRef = useRef(createBoundedActionIdTracker());
  const [nativeBridgeReady, setNativeBridgeReady] = useState(() => Boolean(window.inboxoraNative));

  useEffect(() => {
    let cancelled = false;
    const refreshNativeBridge = () => {
      void installCapacitorNativeBridge().then(() => {
        if (!cancelled) setNativeBridgeReady(Boolean(window.inboxoraNative));
      });
    };
    refreshNativeBridge();
    window.addEventListener('inboxora:native-bridge-ready', refreshNativeBridge);
    return () => {
      cancelled = true;
      window.removeEventListener('inboxora:native-bridge-ready', refreshNativeBridge);
    };
  }, []);

  useEffect(() => {
    if (!nativeBridgeReady) return;
    void window.inboxoraNative?.setLanguage?.(i18n.resolvedLanguage || i18n.language)?.catch(() => {});
  }, [nativeBridgeReady, i18n, i18n.language, i18n.resolvedLanguage]);

  useEffect(() => {
    if (!nativeBridgeReady) return undefined;
    window.__inboxoraNativeBridgeReady = true;

    return () => {
      window.__inboxoraNativeBridgeReady = false;
    };
  }, [nativeBridgeReady]);

  useEffect(() => {
    if (!nativeBridgeReady) return;
    window.inboxoraNative?.badges?.setUnreadCount?.(totalUnread || 0);
  }, [nativeBridgeReady, totalUnread]);

  useEffect(() => {
    if (!nativeBridgeReady) return undefined;
    const unsubscribe = window.inboxoraNative?.notifications?.onPush?.((notification) => {
      addNotification({
        type: notification.type === 'negative' ? 'error' : notification.type,
        title: notification.title,
        body: notification.body || notification.message,
      });
    });

    return () => {
      if (typeof unsubscribe === 'function') unsubscribe();
    };
  }, [addNotification, nativeBridgeReady]);

  useEffect(() => {
    if (!nativeBridgeReady) return undefined;
    const unsubscribe = window.inboxoraNative?.updates?.onStatus?.((status) => {
      if (status?.type !== 'downloaded') return;

      const platform = window.inboxoraNative?.platform;
      const filePath = status?.data?.filePath || status?.data?.updatePath || '';
      const installCommand = status?.data?.installCommand
        || (platform === 'linux' ? getLinuxInstallCommandFromPath(filePath) : null);
      const manualInstall = Boolean(
        status?.data?.manualInstall
        || installCommand
        || (platform === 'linux' && (isLinuxPackagePath(filePath) || status?.data?.manual))
      );
      addNotification({
        type: 'success',
        title: t('nativeUpdates.ready'),
        body: manualInstall
          ? (installCommand ? t('nativeUpdates.manualInstall', { command: installCommand }) : t('nativeUpdates.verified'))
          : t('nativeUpdates.downloaded'),
        allowWrap: true,
        persistent: true,
        actionLabel: manualInstall ? t('nativeUpdates.copyAndQuit') : t('nativeUpdates.install'),
        onAction: async () => {
          if (manualInstall) {
            const result = await window.inboxoraNative?.updates?.copyInstallCommandAndQuit?.({
              installCommand,
              filePath,
            });
            if (!result?.copied) {
              addNotification({
                type: 'error',
                title: t('nativeUpdates.copyFailed'),
                body: t('nativeUpdates.copyFailedBody'),
              });
            }
            return;
          }

          const result = await window.inboxoraNative?.updates?.installDownloaded?.();
          if (result?.reason === 'manual-install-required' && result.installCommand) {
            addNotification({
              type: 'success',
              title: t('nativeUpdates.ready'),
              body: t('nativeUpdates.manualInstall', { command: result.installCommand }),
              allowWrap: true,
              persistent: true,
              actionLabel: t('nativeUpdates.copyAndQuit'),
              onAction: async () => {
                await window.inboxoraNative?.updates?.copyInstallCommandAndQuit?.({
                  installCommand: result.installCommand,
                  filePath,
                });
              },
            });
            return;
          }

          if (result && result.installed === false) {
            addNotification({
              type: 'error',
              title: t('nativeUpdates.installFailed'),
              body: t('nativeUpdates.installFailedBody'),
            });
          }
        },
      });
    });

    return () => {
      if (typeof unsubscribe === 'function') unsubscribe();
    };
  }, [addNotification, nativeBridgeReady, t]);

  useEffect(() => {
    if (!nativeBridgeReady) return;
    if (window.inboxoraNative?.platform !== 'android') return;
    window.inboxoraNative?.updates?.check?.(false)?.catch?.(() => {});
  }, [nativeBridgeReady]);

  // The bridge only mounts for a signed-in, unlocked session. Tell the Android
  // shell so it releases intents that arrived on the login or lock screen, and
  // withdraw the permission before the session goes away.
  useEffect(() => {
    if (!nativeBridgeReady) return undefined;
    window.inboxoraNative?.session?.setReady?.(true)?.catch?.(() => {});
    return () => {
      window.inboxoraNative?.session?.setReady?.(false)?.catch?.(() => {});
    };
  }, [nativeBridgeReady]);

  useEffect(() => {
    if (!nativeBridgeReady) return undefined;
    // Locking unmounts this bridge but keeps the auth epoch and the navigation
    // keys unchanged; the controller makes an in-flight lookup from the old
    // workspace permanently cancelled, even after the next unlock.
    const lookup = new AbortController();
    const getPayloadMessage = (payload: NativeActionPayload) => {
      if (payload.message) return payload.message;
      if (!payload.messageId) return null;
      return useStore.getState().messages.find((item) => item.id === payload.messageId) || null;
    };

    const ackPendingOpen = (messageId: string) => {
      window.inboxoraNative?.actions?.ackPendingOpenMessage?.(messageId)?.catch?.(() => {});
    };

    const openMessageFromPayload = async (payload: NativeActionPayload) => {
      const { messageId } = payload;
      if (!messageId) {
        addNotification({ type: 'error', title: t('accountUi.targetUnavailable') });
        return;
      }
      if (!claimedOpenIdsRef.current.remember(messageId)) return;

      const authEpoch = useStore.getState().authEpoch;
      // On Android the notification tap should open the message with the
      // unified inbox underneath it, so Back returns to the combined inbox
      // instead of the message's own account folder.
      const returnToUnifiedInbox = window.inboxoraNative?.platform === 'android';
      try {
        const opened = await openNotificationMessage(messageId, payload.accountId, authEpoch, {
          returnToUnifiedInbox,
          signal: lookup.signal,
          ignoreInterveningNavigation: true,
        });
        // A cancelled or stale-session lookup stays pending for the next mount.
        if (opened) ackPendingOpen(messageId);
      } catch {
        // The target no longer exists: retrying it on every launch would only
        // repeat the same failure.
        ackPendingOpen(messageId);
        if (lookup.signal.aborted) return;
        const state = useStore.getState();
        if (state.authEpoch !== authEpoch || !state.user || state.isLocked) return;
        addNotification({ type: 'error', title: t('accountUi.targetUnavailable') });
      }
    };

    const isRecipient = (value: unknown): value is { email: string; name?: string | null } => {
      return isRecord(value)
        && typeof value.email === 'string'
        && (value.name === undefined || value.name === null || typeof value.name === 'string');
    };

    const normalizeAddressList = (value: unknown): Array<{ email: string; name?: string | null }> => {
      const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : value;
      return Array.isArray(parsed) ? parsed.filter(isRecipient) : [];
    };

    const openReplyFromPayload = (payload: NativeActionPayload) => {
      const message = getPayloadMessage(payload);
      if (!message) return;

      let replyTarget: { email: string; name?: string | null } | null;
      try {
        const replyTo = normalizeAddressList(message.reply_to);
        replyTarget = replyTo[0] || null;
      } catch {
        replyTarget = null;
      }
      if (!replyTarget && message.from_email) {
        replyTarget = { name: message.from_name, email: message.from_email };
      }
      const sender = replyTarget ? [replyTarget] : [];
      const rawSubject = message.subject?.trim() || '';
      const subject = rawSubject.startsWith('Re:') ? rawSubject : rawSubject ? `Re: ${rawSubject}` : 'Re:';
      const originalMessageId = message.message_id || null;

      openCompose({
        to: sender,
        cc: [],
        subject,
        body: '',
        inReplyTo: originalMessageId,
        references: originalMessageId,
        accountId: message.account_id,
        isReply: true,
        originalFrom: sender,
        allRecipients: [],
      });
    };

    const runNativeAction = async (value: unknown) => {
      const payload = parseNativeActionPayload(value);
      if (!payload) return;

      const { action, id } = payload;
      if (id && !processedActionIdsRef.current.remember(id)) return;

      // An intent may outlive a logout or lock: never act on it in a session it
      // was not meant for. The native shell also holds intents until unlocked.
      if (!isNativeActionSessionActive(useStore.getState())) return;

      const now = Date.now();
      const last = lastActionRef.current;

      if (!id && last.action === action && now - last.time < 500) return;
      lastActionRef.current = { action, time: now };

      try {
        if (action === 'open-calendar' || action === 'open-contacts') {
          const state = useStore.getState();
          state.setShowAdmin(false);
          if (action === 'open-calendar') state.setShowCalendar(true);
          else state.setShowContacts(true);
          return;
        }
        if (action === 'new-mail') {
          openCompose(payload.composeData);
          return;
        }

        if (action === 'open-message') {
          await openMessageFromPayload(payload);
          return;
        }

        if (action === 'reply-message') {
          openReplyFromPayload(payload);
          return;
        }

        if (action === 'delete-message') {
          const { messageId } = payload;
          if (!messageId) return;

          await api.deleteMessage(messageId);
          useStore.getState().removeMessage(messageId);
          window.dispatchEvent(new CustomEvent('inboxora:refresh'));
          return;
        }

        if (action === 'star-message') {
          const { messageId } = payload;
          if (!messageId) return;

          const epoch = useStore.getState().authEpoch;
          const mutation = queueStarStateMutation(messageId, true, value => api.markStarred(messageId, value));
          let status;
          try { status = mailMutationStatus(await mutation.promise, messageId); }
          catch (error) { status = mailMutationFailure(error); }
          const current = useStore.getState();
          if (current.authEpoch !== epoch || current.isLocked || !isLatestStarStateMutation(messageId, mutation.version)) return;
          if (status === 'confirmed') current.updateMessage(messageId, { is_starred: true });
          else current.addNotification(mutationNotice(status));
          requestMailRefresh(payload.accountId);
          return;
        }

        if (action === 'sync') {
          try {
            addNotification({
              type: 'info',
              title: t('nativeUpdates.syncStarted'),
              body: t('nativeUpdates.syncStartedBody'),
            });
            await api.syncNow();
          } catch (error) {
            addNotification({
              type: 'error',
              title: t('nativeUpdates.syncFailed'),
              body: toAppError(error).message || t('nativeUpdates.syncFailedBody'),
            });
          }
        }
      } finally {
        if (id) {
          window.inboxoraNative?.actions?.ack?.(id);
        }
      }
    };

    const handleNativeAction = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      runNativeAction(event.detail);
    };

    const handleNativeMessage = (event: Event) => {
      if (!(event instanceof MessageEvent)) return;
      if (!isTrustedNativeMessage(event) || !isRecord(event.data)) return;
      if (event.data.type === 'inboxora:native-action') {
        runNativeAction(event.data.payload);
      } else if (event.data.type === 'inboxora:native-actions-ready') {
        drainInjectedActions();
      }
    };

    const drainInjectedActions = () => {
      // The Android shell injects into __inboxoraPendingNativeActions; the
      // Electron shell has historically used __mailflowPendingNativeActions.
      // Read (and clear) whichever is present so a notification action is never
      // dropped on a cold start.
      const queue = [window.__inboxoraPendingNativeActions, window.__mailflowPendingNativeActions]
        .find(candidate => Array.isArray(candidate));
      const actions = queue ? queue.splice(0) : [];
      actions.forEach(runNativeAction);
      consumePendingOpen();
    };

    // Android keeps the tapped target in shared preferences until the app
    // acknowledges it. This is the retry path for a tap whose in-memory action
    // was lost to a process death, a WebView reload or a lock screen.
    const consumePendingOpen = () => {
      window.inboxoraNative?.actions?.getPendingOpenMessage?.()
        .then((pending) => {
          if (!pending || typeof pending.messageId !== 'string' || !pending.messageId) return;
          runNativeAction({ ...pending, action: 'open-message', id: `pending:${pending.messageId}` });
        })
        .catch(() => {});
    };

    const unsubscribe = window.inboxoraNative?.actions?.onAction?.((payload) => {
      runNativeAction(payload);
    });

    window.inboxoraNative?.actions?.getPending?.()
      .then((actions) => {
        actions.forEach(runNativeAction);
      })
      .catch(() => {});

    drainInjectedActions();
    window.addEventListener('inboxora:native-action', handleNativeAction);
    window.addEventListener('inboxora:native-actions-ready', drainInjectedActions);
    window.addEventListener('message', handleNativeMessage);
    return () => {
      lookup.abort();
      window.removeEventListener('inboxora:native-action', handleNativeAction);
      window.removeEventListener('inboxora:native-actions-ready', drainInjectedActions);
      window.removeEventListener('message', handleNativeMessage);
      if (typeof unsubscribe === 'function') unsubscribe();
    };
  }, [addNotification, nativeBridgeReady, openCompose, t]);

  return null;
}
