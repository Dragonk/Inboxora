import { api } from './api.ts';
import { useStore, sameUnreadCounts } from '../store/index.ts';
import { pendingMarkReadMap } from './pendingReads.ts';
import { accountAffectsUnifiedInbox } from './unifiedInbox.ts';
import { recordDiagEvent } from './diagEvents.ts';

// Apply a fresh server count, guarding against double-adjustment of in-flight
// mark-read operations.
//
// Since /unread-counts now queries messages directly, the DB reflects a
// mark-read as soon as the PATCH's UPDATE commits — which happens well before
// IMAP flag work finishes and before the HTTP response returns. This means
// pendingMarkReadMap can lag the DB by hundreds of milliseconds, and naively
// subtracting it from the server count would undercount by one per in-flight read.
//
// Guard: only subtract pending reads when the server count is still at least
// (current optimistic + pending size). If the server count is already lower,
// the DB has applied those reads and subtracting again would double-count.
function _applyServerCounts(counts: ReturnType<typeof useStore.getState>['unreadCounts']) {
  const state = useStore.getState();
  const _before = state.unreadCounts.total;
  let next = counts;
  if (pendingMarkReadMap.size > 0) {
    const current = state.unreadCounts;
    const pendingUnifiedCount = [...pendingMarkReadMap.values()]
      .filter(accountId => accountAffectsUnifiedInbox(state.accounts, accountId))
      .length;
    if (counts.total >= current.total + pendingUnifiedCount) {
      // Server hasn't incorporated in-flight reads yet — subtract them.
      const byAccount = { ...counts.byAccount };
      for (const accountId of pendingMarkReadMap.values()) {
        if (byAccount[accountId] > 0) byAccount[accountId]--;
      }
      const total = Math.max(0, counts.total - pendingUnifiedCount);
      next = { total, byAccount };
    }
  }
  // Identical counts are not a state change; a setState here would notify every subscriber.
  if (!sameUnreadCounts(state.unreadCounts, next)) useStore.setState({ unreadCounts: next });
  recordDiagEvent({ category: 'unread', cause: 'server_counts', beforeTotal: _before, afterTotal: next.total });
}


let requestVersion = 0;
// One request at a time per auth generation: startup, focus, socket open and
// every mail event all ask for the same counters, and used to fire a request
// each. Callers share the in-flight promise; a new generation (or an explicit
// invalidation) drops it.
let inFlight: { epoch: number; promise: Promise<void> } | null = null;
export function refreshUnreadCounts(): Promise<void> {
  const authEpoch = useStore.getState().authEpoch;
  if (inFlight && inFlight.epoch === authEpoch) return inFlight.promise;
  const version = ++requestVersion;
  const before = useStore.getState().unreadCounts;
  const promise = (async () => {
    try {
      const counts = await api.getUnreadCounts();
      // A newer request or optimistic mutation owns the UI now.
      const current = useStore.getState();
      if (version !== requestVersion || current.authEpoch !== authEpoch || !current.user || current.isLocked
          || before !== current.unreadCounts) return;
      _applyServerCounts(counts);
    } catch { /* Reconnect, next arrival or explicit refresh retries. */ }
  })().finally(() => {
    if (inFlight?.promise === promise) inFlight = null;
  });
  inFlight = { epoch: authEpoch, promise };
  return promise;
}

/** Invalidate in-flight reads on lock/unmount even if the user logs back into the same session. */
export function invalidateUnreadCountRequests(): void { requestVersion += 1; inFlight = null; }
