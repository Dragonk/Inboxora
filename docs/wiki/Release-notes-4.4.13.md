# Release notes 4.4.13

Released 2026-12-12. A follow-up release for Android notification taps that still did not open
the announced message on 4.4.12.

[Downloads](https://github.com/Dragonk/Inboxora/releases) -
[Changelog](https://github.com/Dragonk/Inboxora/blob/main/docs/CHANGELOG.md) -
[Upgrading](Upgrading.md)

## Notification taps reach the message

The Android notification already carried the message id, account and folder, but the handoff to
the web app was a single in-memory event. If that event was lost - the process died while the
WebView was loading, the page reloaded, or the action arrived around a lock screen - nothing was
left to retry: the notification had already auto-cancelled and the app simply stayed on its
current view.

The tap is now a durable handoff:

- The Android shell writes the target (message id, account, folder and, when present, the message
  row) to its own storage before dispatching the action, and keeps it until the web app
  acknowledges that the message was opened.
- On every bridge mount the web app reads that record, opens the target if it was not already
  handled in this page, and acknowledges it on success or when the message is permanently gone.
  A newer notification replaces the record, and a record older than 30 minutes is discarded, so
  old mail is not reopened later.
- The in-memory action and the persisted record are deduplicated by message id: one tap opens one
  message.

An explicit notification tap also now wins over navigation that happened while its lookup was in
flight (for example a boot-time view restore or a list refresh). A newer notification still wins
through the shared serial, a changed auth session or lock still cancels the lookup, and the lookup
is aborted when its workspace unmounts. If the notification carries no message id or the message
no longer exists, the app shows the localized "target unavailable" notice instead of doing
nothing.

Back navigation is unchanged: on Android the unified inbox stays underneath the reader.

### Known safe limitations

- Android notifications carry the row UUID, not the RFC Message-ID. After an IMAP move that
  re-creates the row with a new id, the old notification may no longer resolve and shows the
  unavailable notice.
- A persisted target is discarded after 30 minutes or when a newer notification replaces it.
- The message must still exist on the server and the reader may show an account excluded from
  the unified inbox; the list underneath simply does not contain that row.
- No migration or configuration change is required.

### Validation

- `notificationNavigation.test.ts`: an explicit open ignores an intervening navigation, a
  caller-cancelled lookup cannot navigate after the workspace unlocks, and the unified-inbox
  target survives a mail-list reload.
- `ElectronNotificationBridge.test.tsx`: a persisted target is consumed once and acknowledged,
  the Android action opens the message over the unified inbox, and unmounting cancels the
  in-flight lookup.
- `InboxoraPendingOpenTest.java` (Android unit tests): the persisted record keeps the target and
  reader row, omits missing extras, expires after its window and rejects a future timestamp.
- Full frontend suite, frontend type checking, ESLint and the production build; Android Java
  compilation and unit tests.
