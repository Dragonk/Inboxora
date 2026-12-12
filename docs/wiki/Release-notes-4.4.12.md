# Release notes 4.4.12

Released 2026-12-12. A corrective release: tapping a mail notification on Android now opens the
message it announced, and Back returns to the unified inbox instead of the message's account
folder.

[Downloads](https://github.com/Dragonk/Inboxora/releases) -
[Changelog](https://github.com/Dragonk/Inboxora/blob/main/docs/CHANGELOG.md) -
[Upgrading](Upgrading.md)

## Notification taps open the announced message

The Android notification already carried the message id, its account and its folder, and tapping
it ran the native open-message action. That action selected the message's account and folder and
only then set the selected message id. Selecting a mailbox clears the loaded rows and the current
selection, so the id was set while the list was reloading; the message was usually not in the
reloaded page, the reader had no row to render, and the app stayed on the mail list. The account
folder also remained underneath, so Back did not lead to the combined inbox.

The open-message action now goes through the same navigation used for in-app notifications and
deep links:

- The message is resolved on the server by the reference the notification carries: the stable
  RFC Message-ID when present, otherwise the row id (Android notifications carry the row UUID).
  A link that carries the Message-ID survives a folder move; a row UUID may stop resolving once
  an IMAP move deletes and re-inserts the row under a new id.
- The resolved row is parked in the reader's thread cache, which the mail-list reload does not
  evict, and only then selected. The list can load a different page without closing the reader.
- On Android the unified inbox is placed underneath the reader first. Leaving the message with
  Back lands in the combined inbox, not in the message's own account folder.
- The lookup keeps the existing session and auth-generation checks and the last-click-wins rule:
  a notification that resolves after the user navigated somewhere else does not pull the view
  back. A target that no longer exists shows the localized "target unavailable" notice instead of
  failing silently.

The desktop shells keep their previous context underneath the reader; the unified-inbox reset is
Android-specific.

### Known safe limitations

- The message must still exist on the server. A notification for a deleted message shows the
  unavailable notice and leaves the current view intact.
- Android notifications carry the row UUID, not the RFC Message-ID. After an IMAP move that
  re-creates the row with a new id, the old notification may no longer resolve and shows the
  unavailable notice. The move-survival guarantee applies only to links that carry the stable
  Message-ID.
- The reader can show a message from an account that is excluded from the unified inbox; the list
  underneath simply does not contain that row.
- No migration or configuration change is required.

### Validation

- `notificationNavigation.test.ts`: an Android-style open puts the unified inbox underneath,
  the parked row survives a mail-list reload (`setMessages([])`) and the selection stays, a
  payload without an account id still resolves by its reference, and a caller-cancelled lookup
  cannot navigate after the workspace unlocks.
- `ElectronNotificationBridge.test.tsx`: the native action queue event that the Android shell
  injects opens the target message with `selectedAccountId === null` and the row parked in
  `threadMessages`; unmounting the bridge cancels an in-flight lookup.
- Frontend type checking and ESLint pass on the changed files.
