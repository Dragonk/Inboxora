import { api } from './api.ts';
import { useStore } from '../store/index.ts';

export interface OpenNotificationMessageOptions {
  /**
   * Put the unified inbox under the reader before opening the message, so Back
   * returns to the combined inbox instead of the message's own account folder.
   * Used by the Android notification tap.
   */
  returnToUnifiedInbox?: boolean;
  /**
   * Cancels the lookup and its navigation when the caller's effect goes away.
   * A lock/unlock keeps the auth epoch and every watched navigation key
   * unchanged, so the signal is what stops a request from the old workspace
   * from acting in the new one.
   */
  signal?: AbortSignal;
  /**
   * Keeps opening the target when the store changed while it was being looked
   * up. A notification tap is an explicit request: boot-time restores or an
   * incidental list refresh must not cancel it. A newer notification still
   * wins through the shared serial, and a changed session still cancels.
   */
  ignoreInterveningNavigation?: boolean;
}

let navigation = 0;

export async function openNotificationMessage(
  messageId: string,
  accountId: string | null | undefined,
  authEpoch: number,
  options: OpenNotificationMessageOptions = {},
): Promise<boolean> {
  const serial = ++navigation;
  const initial = useStore.getState();
  if (initial.authEpoch !== authEpoch || !initial.user || initial.isLocked) return false;

  // The refresh token also records a repeated click on the same mailbox. Other
  // module/message/search choices must likewise win over a pending lookup.
  const navigationKeys = ['selectedAccountId', 'selectedFolder', 'selectedMessageId',
    'messagesRefreshToken', 'navigationIntent', 'showAdmin', 'adminTab', 'showContacts', 'showCalendar',
    'showScheduled', 'searchQuery'] as const;
  let navigated = false;
  const unsubscribe = useStore.subscribe(state => {
    if (navigationKeys.some(key => state[key] !== initial[key])) navigated = true;
  });
  const current = () => (options.ignoreInterveningNavigation || !navigated)
    && options.signal?.aborted !== true
    && serial === navigation && useStore.getState().authEpoch === authEpoch
    && Boolean(useStore.getState().user) && !useStore.getState().isLocked;
  let message: Awaited<ReturnType<typeof api.resolveMessage>>;
  try {
    if (!current()) return false;
    message = await api.resolveMessage(messageId, accountId || undefined);
  } catch (error) {
    if (current()) throw error;
    return false;
  } finally {
    unsubscribe();
  }
  if (!current() || !message || typeof message.id !== 'string') return false;
  if (accountId && message.account_id !== accountId) return false;

  const state = useStore.getState();
  state.setShowAdmin(false);
  state.setShowContacts(false);
  state.setShowCalendar(false);
  state.setShowScheduled(false);
  state.setSearchQuery('');
  if (options.returnToUnifiedInbox) state.setSelectedAccount(null, 'INBOX');
  else state.setSelectedAccount(message.account_id, typeof message.folder === 'string' ? message.folder : 'INBOX');
  // The list reload triggered by setSelectedAccount() replaces `messages`; the
  // reader must still find the target afterwards. `threadMessages` survives that
  // reload (and is kept by the account-scoped eviction), so park a copy there.
  state.setThreadMessages(`__dl_${message.id}`, [message]);
  useStore.setState(currentState => ({ messages: [message, ...currentState.messages.filter(item => item.id !== message.id)] }));
  state.setSelectedMessage(message.id);
  window.dispatchEvent(new Event('inboxora:refresh'));
  return true;
}
