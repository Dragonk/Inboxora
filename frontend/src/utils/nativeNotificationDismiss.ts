/**
 * Dismiss the Android "new mail" notification for messages the user has just
 * read in the interface, without tapping the notification itself.
 *
 * The native layer cancels by message id and silently forgets ids it never
 * posted, so a fire-and-forget call is safe. Ids are deduplicated because one
 * thread action can report the same physical copy more than once.
 */
export function dismissMessageNotifications(ids: Array<string | null | undefined>): void {
  if (typeof window === 'undefined') return;
  const unique = [...new Set(ids.filter((id): id is string => typeof id === 'string' && id.length > 0))];
  if (!unique.length) return;
  void window.inboxoraNative?.notifications?.cancelMessageNotifications?.(unique)?.catch?.(() => {});
}
