# Release notes 4.4.14

Released 2026-12-13. A corrective release for Android notification taps and for notifications that
stayed in the shade after their mail was read in the interface.

[Downloads](https://github.com/Dragonk/Inboxora/releases) -
[Changelog](https://github.com/Dragonk/Inboxora/blob/main/docs/CHANGELOG.md) -
[Upgrading](Upgrading.md)

## Notification taps keep their target

The native open-message action carries the notification's message id, account, folder and,
when the notification was forwarded by the running app, the mail row itself. That optional row
comes from the live WebSocket event, which uses camelCase field names (`accountId`, `fromEmail`)
instead of the store's snake_case. The action parser validated the row as a complete store row
(requiring `account_id`) and rejected the **whole action** when that check failed - silently,
before any API lookup. Nothing opened and no error appeared.

The parser now:

- validates each field independently, so an unusable optional row can never discard the action,
- normalizes the camelCase row (`accountId` → `account_id`, `fromEmail` → `from_email`,
  `fromName` → `from_name`, `messageId` → `message_id`, `replyTo` → `reply_to`),
- falls back to the row id when `messageId` is missing.

The open-message path itself is unchanged: it still resolves the target on the server, keeps the
row where the mail-list reload cannot evict it, opens it over the unified inbox on Android and
lets Back return to the combined inbox.

## Read mail clears its notification

The Android notification for a new message is now cancelled as soon as that message is read in
the interface - in the reader, through a deep link, or by reading a row or a whole thread in the
list. The frontend calls the existing native `cancelMessageNotifications` with the physical ids
that were just marked read; the native layer cancels the matching notification and forgets ids it
never posted. Previously only a readback from another device dismissed it, so a message read on
the same phone left its notification behind. Marking a message unread does not bring the
notification back.

### Known safe limitations

- Cancellation is optimistic: if the read write later fails, the notification stays dismissed.
- Notifications are cancelled per physical message id. A notification posted for a different
  copy of the same mail (for example a thread aggregate) is not matched.
- Android notifications carry the row UUID, not the RFC Message-ID. After an IMAP move that
  re-creates the row, an old notification may no longer resolve and shows the unavailable notice.
- No migration or configuration change is required.

### Validation

- `ElectronNotificationBridge.test.tsx`: a native action whose optional row uses camelCase
  fields still resolves and opens the message.
- `physicalMailActions.test.ts`: reading dismisses the native notification, marking unread does
  not.
- `MailFlagActions.test.ts`: a whole-thread read dismisses every physical copy that was read.
- `nativeNotificationDismiss.test.ts`: ids are deduplicated, empty input and a missing native
  bridge are no-ops.
- Full frontend suite (4200 tests), frontend type checking, ESLint and the production build.
