import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { conversationApi } from '../utils/conversationApi.ts';
import { api } from '../utils/api.ts';
import ConversationMessage from './ConversationMessage.tsx';
import { initialConversationExpansion, initialConversationTarget, toggleConversationExpansion } from './conversationExpansion.ts';
import { alignReaderHeader } from './readerScrollAlignment.ts';
import { nativeThreadToReaderMessages, mergeThreadWithConversation, conversationTargetId } from '../utils/conversationThreadAdapter.ts';
import { removePhysicalCopy } from '../utils/conversationMutations.ts';
import { queueReadStateMutation, isLatestReadStateMutation, pendingReadState } from '../utils/readStateMutation.ts';
import { setCompletedDelete, applyDeleteGuard } from '../utils/pendingDeletes.ts';
import { setPending, pendingMarkReadMap } from '../utils/pendingReads.ts';
import { useStore } from '../store/index.ts';
import type { StoreState } from '../store/index.ts';
import { queueStarStateMutation, isLatestStarStateMutation, pendingStarState } from '../utils/starStateMutation.ts';
import { requestMailRefresh } from '../utils/mailRefresh.ts';
import { isInboxPhysicalMessage } from '../utils/mailFlagIntents.ts';
import { mailMutationStatus, mailMutationFailure, mutationNotice } from '../utils/mailMutationOutcome.ts';
import { toAppError } from '../utils/errors.ts';
import { ByteLruCache, MESSAGE_BODY_CACHE_BUDGET_BYTES, estimateMessageBodyBytes } from '../utils/byteLruCache.ts';
import { conversationRefreshConcerns, type ReaderRefreshDetail } from '../utils/conversationRefreshScope.ts';

// Data-only CE adapter. It owns logical/physical identity and expansion policy;
// MessagePane owns the pane geometry and ConversationMessage uses MessagePane visuals.
//
// P1-B: When nativeThreadId is available, the reader loads the complete account-local
// native thread (/mail/thread/:threadId) as the PRIMARY source of thread membership.
// CE detail enriches this data (logical identity, manual overrides) but incomplete CE
// state MUST NOT silently reduce 3 native thread messages to 1 reader card. Each unique
// real message gets one reader card; CE metadata is attached when it exists.
/** A physical copy of a logical message. */
interface ConversationCopyRef { id?: string; accountId?: string; account_id?: string; folder?: string; [key: string]: unknown }

/** A logical message with its copies, as the reader API returns it. */
export interface ConversationLogicalMessage { id: string; logicalMessageId?: string; copies?: ConversationCopyRef[]; [key: string]: unknown }

/**
 * The reply/forward payload ConversationMessage builds from the selected physical
 * copy. The reader echoes it back through onReply, so it is declared alongside the
 * logical message it is derived from.
 */
export interface ConversationReplyPayload {
  id?: string | null;
  selectedCopyId?: string | null;
  accountId?: string | null;
  logicalMessageId?: string;
  conversationId?: string;
  messageId?: string | null;
  canonicalMessageId?: string | null;
  canonical_message_id?: string | null;
  subject?: string | null;
  fromEmail?: string | null;
  fromName?: string | null;
  to?: unknown;
  cc?: unknown;
  replyTo?: unknown;
  inReplyTo?: unknown;
  references?: unknown;
  threadId?: string | null;
  threadKey?: string | null;
  attachments?: unknown[] | null;
  deliveryAddresses?: string | Array<{ email?: string | null; address?: string | null } | string> | null;
  date?: string | number | Date | null;
  forward?: boolean;
  replyAll?: boolean;
  [key: string]: unknown;
}

/** The reader payload. */
interface ConversationReaderData { logicalMessages: ConversationLogicalMessage[]; [key: string]: unknown }

/** Per-navigation scroll-alignment sampling state. */
interface NavigationAlignmentState {
  preliminary: boolean;
  bodyReady: boolean;
  final: boolean;
  userInteracted: boolean;
  finalFrame: number | null;
}

interface ConversationReaderProps {
  conversationId: string;
  targetLogicalMessageId?: string | null;
  selectedCopyId?: string | null;
  selectedAccountId?: string | null;
  accounts?: StoreState['accounts'];
  onReply?: (message: ConversationReplyPayload, all?: boolean) => void;
  nativeThreadId?: string | null;
  nativeFolder?: string | null;
  onNativeThreadUnavailable?: (copyId: string | null) => void;
}


/** A fetched message body as the reader caches it. */
export interface MessageBody { html?: string | null; text?: string | null; body_html?: string | null; body_text?: string | null; attachments?: unknown[]; remoteImages?: boolean; remote_images?: boolean; [key: string]: unknown }

/** Whether a body is loading or unavailable. */
export interface MessageBodyStatus { loading?: boolean; unavailable?: boolean; [key: string]: unknown }

// Stable identities for props that rarely change: a default `[]` literal would defeat
// ConversationMessage's memo on every reader render.
const EMPTY_ACCOUNTS: StoreState['accounts'] = [];
const UNAVAILABLE_STATUS: MessageBodyStatus = { unavailable: true };
const REFRESH_COALESCE_MS = 250;
// A data refresh re-creates loadBody and re-runs the expanded effect, but it is
// not a new opening. Record browser-memory access at most once per copy per
// window; the backend debounces the write as well.
const BODY_ACCESS_TOUCH_DEBOUNCE_MS = 60_000;

/** Keep a callback's identity stable while always invoking the latest closure. */
function useLatestCallback<Args extends unknown[], Result>(callback: (...args: Args) => Result): (...args: Args) => Result {
  const latest = useRef(callback);
  latest.current = callback;
  return useCallback((...args: Args) => latest.current(...args), []);
}

export default function ConversationReader({ conversationId, targetLogicalMessageId = null, selectedCopyId = null, selectedAccountId = null, accounts = EMPTY_ACCOUNTS, onReply, nativeThreadId = null, nativeFolder = null, onNativeThreadUnavailable }: ConversationReaderProps) {
  const { t } = useTranslation();
  const [data, setData] = useState<ConversationReaderData | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  // Body/cache/request identity is the physical copy ID. A logical message can
  // resolve to a different copy when the selected account/target changes.
  const [bodiesByCopy, setBodiesByCopy] = useState<Record<string, MessageBody>>({});
  const [bodyStatusByCopy, setBodyStatusByCopy] = useState<Record<string, MessageBodyStatus>>({});
  // Byte-bounded LRU: the reader used to keep every fetched body for the
  // lifetime of the conversation, so a long thread of large newsletters grew
  // without limit.
  const bodiesRef = useRef(new ByteLruCache<MessageBody>(MESSAGE_BODY_CACHE_BUDGET_BYTES));
  const statusRef = useRef<Record<string, MessageBodyStatus>>({});
  const aborters = useRef<Map<string, AbortController>>(new Map());
  const lastTouchedAt = useRef<Map<string, number>>(new Map());
  const readerRef = useRef<HTMLDivElement | null>(null);
  const autoReadStarted = useRef<Set<string>>(new Set());
  const completedNavigationRef = useRef<Set<string>>(new Set());
  const navigationStateRef = useRef<Map<string, NavigationAlignmentState>>(new Map());
  const automaticScrollRef = useRef(false);
  const [activeTargetLogicalId, setActiveTargetLogicalId] = useState<string | null>(null);
  const updateMessage = useStore((state: StoreState) => state.updateMessage);
  const refreshEpoch = useRef(0);
  const refreshTimer = useRef<number | null>(null);
  const authEpoch = useStore(state => state.authEpoch);
  const readerScope = JSON.stringify([authEpoch, conversationId, nativeThreadId, nativeFolder, selectedAccountId, selectedCopyId]);
  const readerScopeRef = useRef(readerScope);
  readerScopeRef.current = readerScope;
  const readerLifetime = useRef(0);
  useEffect(() => () => { readerLifetime.current += 1; }, []);
  const captureReaderScope = useCallback(() => {
    const scope = readerScopeRef.current;
    const epoch = useStore.getState().authEpoch;
    const lifetime = readerLifetime.current;
    return () => scope === readerScopeRef.current && epoch === useStore.getState().authEpoch
      && lifetime === readerLifetime.current && !useStore.getState().isLocked;
  }, []);

  useEffect(() => {
    let active = true;
    const isCurrentScope = captureReaderScope();
    bodiesRef.current.clear(); statusRef.current = {}; autoReadStarted.current = new Set(); completedNavigationRef.current = new Set(); navigationStateRef.current = new Map(); lastTouchedAt.current = new Map();
    setActiveTargetLogicalId(null);
    setData(null); setError(null); setBodiesByCopy({}); setBodyStatusByCopy({}); setExpanded(new Set());
    // P1-B: Load the native thread (primary) and CE detail (enrichment) in parallel.
    // Native thread membership is the proven UI threading source; CE metadata enriches
    // but incomplete CE state must not reduce the reader below the native thread size.
    const cePromise = conversationId
      ? conversationApi.detail(conversationId).catch(() => null)
      : Promise.resolve(null);
    const nativePromise = nativeThreadId && selectedAccountId
      ? api.getThread(nativeThreadId, nativeFolder || 'INBOX', false, selectedAccountId)
          .then(result => ({ messages: result?.messages || [], failed: false }))
          .catch(() => ({ messages: [], failed: true }))
      : Promise.resolve({ messages: [], failed: false });
    Promise.all([cePromise, nativePromise]).then(([ceResult, nativeResult]) => {
      if (!active || !isCurrentScope()) return;
      const ceLogicalMessages = ceResult?.logicalMessages || [];
      const nativeReaderMessages = nativeThreadToReaderMessages(nativeResult.messages, selectedAccountId);
      if (!ceResult && nativeThreadId && !nativeReaderMessages.length) {
        onNativeThreadUnavailable?.(selectedCopyId);
        return;
      }
      // Native children are primary; CE enriches. If native is empty (no thread_key or
      // flat single message), fall back to CE-only so the reader still works.
      const messages = nativeReaderMessages.length
        ? mergeThreadWithConversation(ceLogicalMessages, nativeReaderMessages)
        : ceLogicalMessages;
      const result = { ...ceResult, logicalMessages: messages };
      const requestedTargetId = conversationTargetId(messages, targetLogicalMessageId, selectedCopyId);
      setExpanded(initialConversationExpansion(messages, requestedTargetId));
      setData(result);
    }).catch(reason => { if (active && isCurrentScope()) setError(reason.message || t('conversation.loadFailed')); });
    const controllers = aborters.current;
    return () => { active = false; refreshEpoch.current += 1; for (const controller of controllers.values()) controller.abort(); controllers.clear(); };
  }, [conversationId, targetLogicalMessageId, nativeThreadId, nativeFolder, selectedAccountId, selectedCopyId, t, onNativeThreadUnavailable, authEpoch, captureReaderScope]);

  const messages = useMemo(() => data?.logicalMessages || [], [data]);
  const selectedAccountAvailable = accounts.some(account => String(account.id) === String(selectedAccountId));
  const refresh = useCallback(async () => {
    // Keep the reader, expansion and physical body cache mounted during live updates.
    if (!data) return;
    const epoch = ++refreshEpoch.current;
    const isCurrentScope = captureReaderScope();
    const [ce, native] = await Promise.all([
      conversationId ? conversationApi.detail(conversationId).catch(() => null) : null,
      nativeThreadId && selectedAccountId ? api.getThread(nativeThreadId, nativeFolder || 'INBOX', false, selectedAccountId).catch(() => null) : null,
    ]);
    if (epoch !== refreshEpoch.current || !isCurrentScope()) return;
    if (nativeThreadId && selectedAccountId && !native) return;
    if (!ce && !native) return;
    const physical = applyDeleteGuard(native?.messages || []).map((copy: ConversationCopyRef) => {
      const read = typeof copy.id === 'string' ? pendingReadState(copy.id) : undefined;
      const starred = typeof copy.id === 'string' ? pendingStarState(copy.id) : undefined;
      return { ...copy, ...(read === undefined ? {} : { is_read: read, isRead: read }),
        ...(starred === undefined ? {} : { is_starred: starred, isStarred: starred }) };
    });
    const nativeMessages = nativeThreadToReaderMessages(physical, selectedAccountId);
    setData(previous => !previous ? previous : { ...previous, ...ce, logicalMessages: native
      ? mergeThreadWithConversation(ce?.logicalMessages || [], nativeMessages)
      : ce.logicalMessages || previous.logicalMessages });
  }, [conversationId, nativeThreadId, nativeFolder, selectedAccountId, data, captureReaderScope]);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const handleActionComplete = useCallback(async (mutation: { logicalMessageId?: string; copyId?: string; [key: string]: unknown }) => {
    const { action, copyId, logicalMessageId, isRead, isStarred } = mutation || {};
    if (typeof action === 'string' && ['delete', 'archive', 'move'].includes(action) && copyId) {
      setData(previous => !previous ? previous : {
        ...previous,
        logicalMessages: removePhysicalCopy(previous.logicalMessages, logicalMessageId, copyId),
      });
      // A refresh may arrive before IMAP has reflected the mutation. Keep the
      // just-removed physical copy out of that stale response during reconciliation.
      // MessageList consumes this guard during its refresh; deliberately do not clear
      // the global selection here because the reader can still contain another copy.
      setCompletedDelete(copyId);
    } else if (action === 'read' && copyId) {
      updateMessage(copyId, { is_read: isRead, isRead }, selectedAccountId ?? undefined);
    } else if (action === 'star' && copyId) {
      updateMessage(copyId, { is_starred: isStarred, isStarred }, selectedAccountId ?? undefined);
    }
    window.dispatchEvent(new CustomEvent('inboxora:refresh'));
  }, [updateMessage, selectedAccountId]);
  useEffect(() => {
    const handleConversationRefresh = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const detail = (event.detail || {}) as ReaderRefreshDetail;
      if (!conversationRefreshConcerns(event.type, detail, conversationId, selectedAccountId)) return;
      // Coalesce bursts (socket sync + optimistic action + list refresh) into one
      // CE/native GET pair instead of refetching twice per event.
      if (refreshTimer.current !== null) return;
      refreshTimer.current = window.setTimeout(() => {
        refreshTimer.current = null;
        void refreshRef.current().catch(reason => console.error('Conversation refresh failed:', toAppError(reason).message));
      }, REFRESH_COALESCE_MS);
    };
    window.addEventListener('inboxora:conversation-refresh', handleConversationRefresh);
    window.addEventListener('inboxora:refresh', handleConversationRefresh);
    return () => {
      window.removeEventListener('inboxora:conversation-refresh', handleConversationRefresh);
      window.removeEventListener('inboxora:refresh', handleConversationRefresh);
      if (refreshTimer.current !== null) {
        window.clearTimeout(refreshTimer.current);
        refreshTimer.current = null;
      }
    };
  }, [conversationId, selectedAccountId]);
  const selectedCopyFor = useCallback((logicalId: string) => {
    const logical = messages.find(item => item.id === logicalId);
    const sameAccountCopies = (logical?.copies || []).filter(copy => String(copy.accountId ?? copy.account_id) === String(selectedAccountId));
    return sameAccountCopies.find(item => String(item.id) === String(selectedCopyId))
      || [...sameAccountCopies].sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))[0]
      || null;
  }, [messages, selectedAccountId, selectedCopyId]);

  const setLocalReadState = useCallback((copyId: string, read: boolean) => {
    refreshEpoch.current += 1;
    setData(previous => !previous ? previous : {
      ...previous,
      logicalMessages: previous.logicalMessages.map(message => {
        const copies = (message.copies || []).map(copy => String(copy.id) === String(copyId)
          ? { ...copy, is_read: read, isRead: read } : copy);
        const ownCopy = copies.find(copy => String(copy.id) === String(copyId));
        return ownCopy ? { ...message, copies, unread: copies.some(copy => !(copy.isRead ?? copy.is_read)) } : message;
      }),
    });
    updateMessage(copyId, { is_read: read, isRead: read }, selectedAccountId ?? undefined);
  }, [updateMessage, selectedAccountId]);

  // Every read write (automatic and explicit) shares this per-copy serialized lane.
  // That keeps a late automatic read from overwriting a newer explicit unread intent.
  const setCopyReadState = useCallback(async (copyId: string, read: boolean) => {
    const copy = messages.flatMap(message => message.copies || []).find(copy => String(copy.id) === String(copyId));
    const accountId = copy?.accountId ?? copy?.account_id;
    if (!copy || !copyId || !accountId || accountId !== selectedAccountId) return;
    const isCurrentScope = captureReaderScope();
    const sessionEpoch = useStore.getState().authEpoch;
    const before = pendingReadState(copyId) ?? Boolean(copy?.isRead ?? copy?.is_read);
    const affectsInbox = isInboxPhysicalMessage(copy) && before !== read;
    const adjustCount = (value: boolean) => {
      const state = useStore.getState();
      if (affectsInbox) {
        (value ? state.decrementUnread : state.incrementUnread)(accountId);
        state.adjustFolderUnread(accountId, 'INBOX', value ? -1 : 1);
        if (isCurrentScope()) state.adjustCategoryCount(typeof copy?.category === 'string' ? copy.category : undefined, value ? -1 : 1);
      }
    };
    adjustCount(read);
    if (read && affectsInbox) setPending(copyId, accountId);
    else if (!read) pendingMarkReadMap.delete(copyId);
    const mutation = queueReadStateMutation(copyId, read, targetRead => {
      return api.bulkRead([copyId], targetRead, [accountId]);
    });
    setLocalReadState(copyId, read);
    let status;
    try { status = mailMutationStatus(await mutation.promise, copyId); }
    catch (error) { status = mailMutationFailure(error); }
    const state = useStore.getState();
    if (state.authEpoch !== sessionEpoch || state.isLocked || !isLatestReadStateMutation(copyId, mutation.version)) return;
    if (isCurrentScope()) refreshEpoch.current += 1;
    if (status === 'failed') {
      if (isCurrentScope()) setLocalReadState(copyId, before);
      else updateMessage(copyId, { is_read: before, isRead: before }, accountId);
      adjustCount(!read);
    }
    if (status !== 'pending') pendingMarkReadMap.delete(copyId);
    if (status !== 'confirmed') useStore.getState().addNotification(mutationNotice(status));
    if (!isCurrentScope() || status === 'pending') requestMailRefresh(accountId);
    window.dispatchEvent(new CustomEvent('inboxora:unread_changed', { detail: { accountId } }));
  }, [messages, setLocalReadState, selectedAccountId, captureReaderScope, updateMessage]);

  const setCopyStarredState = useCallback(async (copyId: string, starred: boolean) => {
    const copy = messages.flatMap(message => message.copies || []).find(copy => String(copy.id) === copyId);
    const accountId = copy?.accountId ?? copy?.account_id;
    if (!copy || !accountId || accountId !== selectedAccountId) return;
    const isCurrentScope = captureReaderScope();
    const sessionEpoch = useStore.getState().authEpoch;
    const before = pendingStarState(copyId) ?? Boolean(copy.isStarred ?? copy.is_starred);
    const setLocal = (value: boolean) => {
      if (isCurrentScope()) {
        refreshEpoch.current += 1;
        setData(previous => !previous ? previous : { ...previous, logicalMessages: previous.logicalMessages.map(message => ({
          ...message, copies: (message.copies || []).map(item => item.id === copyId ? { ...item, is_starred: value, isStarred: value } : item),
        })) });
      }
      updateMessage(copyId, { is_starred: value, isStarred: value }, accountId);
    };
    const mutation = queueStarStateMutation(copyId, starred, value => {
      return api.markStarred(copyId, value);
    });
    setLocal(starred);
    let status;
    try { status = mailMutationStatus(await mutation.promise, copyId); }
    catch (error) { status = mailMutationFailure(error); }
    const state = useStore.getState();
    if (state.authEpoch !== sessionEpoch || state.isLocked || !isLatestStarStateMutation(copyId, mutation.version)) return;
    if (status === 'failed') setLocal(before);
    if (status !== 'confirmed') state.addNotification(mutationNotice(status));
    if (!isCurrentScope() || status === 'pending') requestMailRefresh(accountId);
  }, [messages, selectedAccountId, captureReaderScope, updateMessage]);

  // CE resolves a logical target asynchronously, while native selection already
  // has the exact physical ID. Use that physical identity as the interim target so
  // a child click expands and scrolls its own native card without waiting for CE.
  const requestedTargetId = conversationTargetId(messages, targetLogicalMessageId, selectedCopyId);
  const initialTargetId = initialConversationTarget(messages, requestedTargetId);
  // Opening a conversation is a navigation to one physical target, never a reason to
  // bulk-mark the native thread. The set also prevents redundant reselect writes.
  useEffect(() => {
    const target = messages.find(message => message.id === initialTargetId);
    const copy = target && selectedCopyFor(target.id);
    if (!copy?.id || (copy.isRead ?? copy.is_read)) return;
    const key = String(copy.id);
    if (autoReadStarted.current.has(key) || pendingReadState(key) !== undefined) return;
    autoReadStarted.current.add(key);
    void setCopyReadState(copy.id, true);
  }, [initialTargetId, messages, selectedCopyFor, setCopyReadState]);

  useEffect(() => {
    const sync = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const detail: { id?: string; read: boolean } = event.detail;
      const { id, read } = detail || {};
      if (id != null) setLocalReadState(id, read);
    };
    window.addEventListener('inboxora:read-state', sync);
    return () => window.removeEventListener('inboxora:read-state', sync);
  }, [setLocalReadState]);

  const loadBody = useCallback((logicalId: string, force = false, remoteImages = false) => {
    if (!selectedAccountAvailable) return Promise.resolve();
    const isCurrentScope = captureReaderScope();
    const copy = selectedCopyFor(logicalId);
    const physicalCopyId = copy?.id;
    if (!physicalCopyId) return Promise.resolve();
    const currentStatus = statusRef.current[physicalCopyId];
    if (!force && bodiesRef.current.get(physicalCopyId)) {
      // Re-expanding or a live refresh is not a new opening: one touch per copy
      // per window is enough for cache retention.
      const now = Date.now();
      if (now - (lastTouchedAt.current.get(physicalCopyId) ?? 0) < BODY_ACCESS_TOUCH_DEBOUNCE_MS) return Promise.resolve();
      lastTouchedAt.current.set(physicalCopyId, now);
      return api.touchMessageBody(physicalCopyId).then(() => undefined)
        .catch(() => { lastTouchedAt.current.delete(physicalCopyId); console.warn('Could not record conversation cache access'); });
    }
    if (!force && (currentStatus?.loading || currentStatus?.error)) return Promise.resolve();
    aborters.current.get(physicalCopyId)?.abort();
    const controller = new AbortController();
    aborters.current.set(physicalCopyId, controller);
    statusRef.current = { ...statusRef.current, [physicalCopyId]: { loading: true } };
    setBodyStatusByCopy(statusRef.current);
    return api.getMessageBody(physicalCopyId, remoteImages)
      .then((body: MessageBody) => {
        if (controller.signal.aborted || !isCurrentScope()) return;
        const normalized = { ...body, remoteImages: Boolean(remoteImages || body.remoteImages || body.remote_images) };
        const hasContent = Boolean(normalized.html ?? normalized.body_html ?? normalized.text ?? normalized.body_text)
          || (Array.isArray(normalized.attachments) && normalized.attachments.length > 0);
        if (hasContent) bodiesRef.current.set(physicalCopyId, normalized, estimateMessageBodyBytes(normalized));
        statusRef.current = { ...statusRef.current, [physicalCopyId]: hasContent ? { loading: false } : { loading: false, unavailable: true } };
        setBodiesByCopy(Object.fromEntries(bodiesRef.current.entries()));
        setBodyStatusByCopy(statusRef.current);
      })
      .catch((reason: { name?: string; message?: string }) => {
        if (reason.name === 'AbortError' || controller.signal.aborted || !isCurrentScope()) return;
        statusRef.current = { ...statusRef.current, [physicalCopyId]: { loading: false, error: reason.message || t('conversation.loadBodyFailed') } };
        setBodyStatusByCopy(statusRef.current);
      })
      .finally(() => {
        if (aborters.current.get(physicalCopyId) === controller) aborters.current.delete(physicalCopyId);
      });
  }, [selectedCopyFor, t, captureReaderScope, selectedAccountAvailable]);
  useEffect(() => { for (const id of expanded) loadBody(id); }, [expanded, loadBody]);
  const navigationTargetId = activeTargetLogicalId || initialTargetId;
  // Align once when the target header mounts, then once more after that exact
  // body's iframe has applied its first measured height. The second pass uses the
  // final scroll range; later image/quote/resize changes deliberately do not resnap.
  const navigationKeyFor = useCallback((logicalId: string) => {
    const copy = selectedCopyFor(logicalId);
    return `${conversationId || nativeThreadId || ''}:${copy?.id || logicalId}`;
  }, [conversationId, nativeThreadId, selectedCopyFor]);
  const alignNavigation = useCallback((navigationKey: string, reader: HTMLDivElement, anchor: Element, phase: 'preliminary' | 'final') => {
    const state = navigationStateRef.current.get(navigationKey);
    if (!state || state.userInteracted || (phase === 'final' && state.final)) return;
    automaticScrollRef.current = true;
    alignReaderHeader(reader, anchor);
    automaticScrollRef.current = false;
    if (phase === 'final') {
      state.final = true;
      completedNavigationRef.current.add(navigationKey);
    } else {
      state.preliminary = true;
      if (state.bodyReady) state.finalFrame = requestAnimationFrame(() => alignNavigation(navigationKey, reader, anchor, 'final'));
    }
  }, []);
  const handleInitialTargetBodyLayout = useCallback((copyId: string) => {
    const logicalId = navigationTargetId;
    if (!logicalId || String(selectedCopyFor(logicalId)?.id || '') !== String(copyId || '')) return;
    const navigationKey = navigationKeyFor(logicalId);
    const state = navigationStateRef.current.get(navigationKey);
    if (!state || state.final || state.userInteracted) return;
    state.bodyReady = true;
    if (!state.preliminary || state.finalFrame) return;
    const reader = readerRef.current;
    const anchor = reader && [...reader.querySelectorAll<HTMLElement>('[data-conversation-message-scroll-anchor]')]
      .find((element: HTMLElement) => element.dataset.conversationMessageScrollAnchor === String(copyId));
    if (reader && anchor) state.finalFrame = requestAnimationFrame(() => {
      // The iframe's measured height becomes part of the reader range after its
      // parent card commits. One final frame samples that post-body geometry.
      state.finalFrame = requestAnimationFrame(() => alignNavigation(navigationKey, reader, anchor, 'final'));
    });
  }, [alignNavigation, navigationKeyFor, navigationTargetId, selectedCopyFor]);
  useEffect(() => {
    const reader = readerRef.current;
    if (!reader || !navigationTargetId) return;
    const cancelFinal = () => {
      if (automaticScrollRef.current) return;
      const state = navigationStateRef.current.get(navigationKeyFor(navigationTargetId));
      if (!state || state.final) return;
      state.userInteracted = true;
      if (state.finalFrame) cancelAnimationFrame(state.finalFrame);
    };
    reader.addEventListener('wheel', cancelFinal, { passive: true });
    reader.addEventListener('touchstart', cancelFinal, { passive: true });
    reader.addEventListener('pointerdown', cancelFinal, { passive: true });
    return () => {
      reader.removeEventListener('wheel', cancelFinal);
      reader.removeEventListener('touchstart', cancelFinal);
      reader.removeEventListener('pointerdown', cancelFinal);
    };
  }, [navigationKeyFor, navigationTargetId]);
  useLayoutEffect(() => {
    if (!navigationTargetId || !readerRef.current || !expanded.has(navigationTargetId)) return;
    const navigationKey = navigationKeyFor(navigationTargetId);
    if (completedNavigationRef.current.has(navigationKey)) return;
    const reader = readerRef.current;
    const anchor = [...reader.querySelectorAll<HTMLElement>('[data-conversation-message-scroll-anchor]')]
      .find((element: HTMLElement) => element.dataset.conversationMessageScrollAnchor === String(selectedCopyFor(navigationTargetId)?.id || ''));
    if (!anchor) return;
    const state = navigationStateRef.current.get(navigationKey) || { preliminary: false, bodyReady: false, final: false, userInteracted: false, finalFrame: null };
    navigationStateRef.current.set(navigationKey, state);
    if (state.preliminary) return;
    const frame = requestAnimationFrame(() => alignNavigation(navigationKey, reader, anchor, 'preliminary'));
    return () => cancelAnimationFrame(frame);
  }, [alignNavigation, navigationKeyFor, navigationTargetId, expanded, messages, selectedCopyFor]);


  const activateMessage = useCallback((id: string) => {
    // A new explicit target supersedes any pending automatic alignment for the
    // previously selected target. Without this handoff, a late body-layout frame
    // can write the old scroll position into the new navigation's sample window.
    for (const state of navigationStateRef.current.values()) {
      state.userInteracted = true;
      if (state.finalFrame) cancelAnimationFrame(state.finalFrame);
      state.finalFrame = null;
    }
    setActiveTargetLogicalId(id);
    const copy = selectedCopyFor(id);
    if (copy?.id && !(copy.isRead ?? copy.is_read)) {
      const key = String(copy.id);
      if (!autoReadStarted.current.has(key)) {
        autoReadStarted.current.add(key);
        void setCopyReadState(copy.id, true);
      }
    }
  }, [selectedCopyFor, setCopyReadState]);
  const toggle = useCallback((id: string) => {
    setExpanded(previous => {
      if (!previous.has(id)) activateMessage(id);
      return toggleConversationExpansion(previous, id);
    });
  }, [activateMessage]);
  // ConversationMessage declares onReply as required; the reader keeps it optional
  // for callers and always forwards an explicit handler.
  const handleReply = useCallback((message: ConversationReplyPayload, all?: boolean) => { onReply?.(message, all); }, [onReply]);
  // The card is memoized; ref-backed wrappers keep its callback props identical across
  // reader renders (body/expansion changes) while still calling the latest closures.
  const stableToggle = useLatestCallback(toggle);
  const stableLoadBody = useLatestCallback(loadBody);
  const stableRemoteImages = useLatestCallback((id: string) => { void loadBody(id, true, true); });
  const stableReply = useLatestCallback(handleReply);
  const stableActionComplete = useLatestCallback(handleActionComplete);
  const stableSetRead = useLatestCallback(setCopyReadState);
  const stableSetStarred = useLatestCallback(setCopyStarredState);
  const stableInitialBodyLayout = useLatestCallback(handleInitialTargetBodyLayout);
  if (!data && !error) return <div role="status" style={{ padding: 24, textAlign: 'center', color: 'var(--text-tertiary)' }}>{t('conversation.loading')}</div>;
  if (error) return <div role="alert" style={{ padding: 16, color: 'var(--text-danger)' }}>{error instanceof Error ? toAppError(error).message : String(error)}</div>;
  return <section ref={readerRef} aria-label={t('conversation.label')} data-conversation-id={conversationId} data-reader-source={nativeThreadId ? 'native-thread' : 'conversation'} data-selected-copy-id={selectedCopyId || ''} data-selected-account-id={selectedAccountId || ''} style={{ flex: 1, overflowY: 'auto', overflowX: 'hidden', padding: 0, minWidth: 0 }}>
    {messages.map(message => {
      const physicalCopyId = selectedCopyFor(message.id)?.id;
      return <ConversationMessage key={message.id} conversationId={conversationId} message={message} selectedCopyId={selectedCopyId} selectedAccountId={selectedAccountId} accounts={accounts} expanded={expanded.has(message.id)} onToggle={stableToggle} body={physicalCopyId ? bodiesByCopy[physicalCopyId] : null} status={selectedAccountAvailable && physicalCopyId ? bodyStatusByCopy[physicalCopyId] : UNAVAILABLE_STATUS} onLoadBody={stableLoadBody} onRemoteImages={stableRemoteImages} onReply={stableReply} onActionComplete={stableActionComplete} onSetRead={stableSetRead} onSetStarred={stableSetStarred} onInitialBodyLayout={stableInitialBodyLayout} />;
    })}
  </section>;
}
