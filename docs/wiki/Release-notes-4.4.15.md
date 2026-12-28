# Release notes 4.4.15

Released 2026-12-16. A reliability release for Gmail over IMAP (duplicate message identities,
conversation persistence failures, missing mail behind a stale UID watermark, misleading backfill
completion and long account removals), plus opt-in catch-all sender addresses and Android shell
fixes.

[Downloads](https://github.com/Dragonk/Inboxora/releases) -
[Changelog](https://github.com/Dragonk/Inboxora/blob/main/docs/CHANGELOG.md) -
[Upgrading](Upgrading.md)

## Catch-all sender addresses

Accounts on a catch-all domain can now reply and compose from ad-hoc addresses without creating an
alias row for every address (#285). The feature is opt-in per mail account and disabled by default:
in **Settings → General → Accounts → Sender addresses** enable the switch and list one or more bare
domains (for example `example.com`). Nothing changes for accounts that leave it off.

When domains are configured:

- Replies still prefer a configured alias or the primary mailbox address. If neither matches, the
  first allowed address from the message's delivery, To or Cc headers is used as the From address
  (the From header itself is not trusted for this choice). Reply All also treats addresses on an
  allowed domain as the account's own addresses and does not copy them back into the recipient list.
- The composer shows a custom From field for the account. The address must be a bare mailbox whose
  domain exactly matches one of the configured domains; wildcards, schemes, paths, display names
  and header control characters are rejected. The same validation applies to drafts, scheduled
  mail and the MCP `send_email`, `reply_email`, `create_draft` and `update_draft` tools through a
  `fromAddress` field, and `get_draft` plus the approval review return the saved value.
- Selecting both a configured alias and a custom From address is refused (`SENDER_IDENTITY_CONFLICT`);
  a malformed or disallowed address is refused (`CATCH_ALL_SENDER_NOT_ALLOWED`). Configured aliases
  keep their own display name, Reply-To, signature and default recipients.
- The provider or SMTP server must still authorize the chosen From address (send-as). Inboxora
  does not bypass that permission; a rejection is surfaced like an existing alias send failure.

## Android shell fixes

The Android app can load a remote saved host instead of the bundled local page. On that path the
native compatibility bridge was missing or incomplete at boot, which caused three user-visible
problems fixed here:

- Tapping a new-mail notification now opens the target message instead of the last used tab. The
  complete `window.inboxoraNative` compatibility API is injected at document start for the
  configured host, and the app refreshes its native-bridge detection when the bridge becomes ready,
  so the notification and lifecycle handlers attach even when the page was already running.
- Reading a message now dismisses its native notification; the read path had no working native
  bridge to call `cancelMessageNotifications`.
- Attachment Download buttons now do something on Android. A plain `<a download>` click is ignored by
  the WebView, so attachment links are handed to the native download handler with the saved server
  origin and validated attachment path, falling back to the existing in-memory blob download only
  when the native call cannot be queued.
- The Java bridge handler now exposes the same methods as the in-app bridge (host and session
  state, unread counts and updates, notifications, push, reminders, actions and attachments), and a
  missing method no longer aborts the whole bridge request.

## One Gmail message, several folders, one identity

Gmail is a label store: a message you send to yourself, or a reply you both sent and received,
exists in `INBOX`, `[Gmail]/Sent Mail`, `All Mail` and every label at once. Over IMAP each of those
is a separate physical copy, and ImapFlow returns the same Gmail message id (`X-GM-MSGID`,
surfaced as `emailId`) for all of them.

The conversation projection stored that id in `messages.provider_message_id`, which is
`UNIQUE (account_id, provider_message_id)`. The first copy won; every later copy failed its whole
projection transaction with `duplicate key value violates unique constraint
"messages_provider_identity_key"` and stayed without a conversation. The same id could also break
an IMAP COPY that wrote the destination sibling row.

Provider identity is now written only for the native transports, where it really is one id per
mailbox: Microsoft Graph's immutable message id and Gmail API's message id (labels are membership,
one row per message). For every IMAP account - Gmail included - physical identity stays
`(account_id, uid, folder)`, `provider_thread_id` keeps X-GM-THRID for threading, and the RFC
Message-ID carries the logical identity.

## Conversations that no longer abort on their own cleanup

Two failures came from the bookkeeping around conversation deletion:

- `provider_thread_mappings` references a conversation without an `ON DELETE` action. When an
  automatic merge or duplicate consolidation emptied a conversation and deleted it, a mapping
  still pointing at it aborted the transaction with `fk_provider_mapping_conversation_account`.
  Mappings now follow the surviving conversation (or are removed when none survives), and the
  constraint itself cascades in the new schema.
- The parent-reconcile pass linked a message to its RFC parent even when that parent lived in a
  different conversation, planting a cross-conversation edge. The next reconcile then threw
  `delayed parent reconcile left a cross-conversation parent edge` and lost its ingest
  transaction - once such an edge existed, the account could keep failing. A parent edge is now
  written only inside one conversation, and an existing crossing edge is detached during
  reconcile instead of aborting it. The decision whether a subtree may move also reads the
  message-level lock override, as intended.

## Missing mail behind a stale UID watermark

A UID is always below the mailbox's UIDNEXT (RFC 9051). If a local row carries a UID at or above
it, that row may belong to an older UIDVALIDITY epoch - typically because the epoch changed while
`folders.uid_validity` was still unknown, so the normal purge had nothing to compare. The
new-mail phase and the staleness probe both trust the highest local UID, so every new message
below it was invisible forever, and a manual sync could not help.

Neither path deletes rows on that observation - a concurrent arrival can legitimately
explain it, and a folder-wide purge would also cascade its pending flag intents.
The live sync stops trusting the watermark (it re-scans the newest page by sequence)
and queues one background backfill for the history, while the backfill's
count/max-UID and completion-marker shortcuts refuse to treat such a folder as complete
and fall back to the precise UID diff. A durable per-folder recheck requirement keeps
completion blocked until a run has really compared the server UID set - even if the
ordinary reconcile removes the stale rows first, the process restarts, or a non-forced
backfill is already running. A pending recheck overrides a completion marker at startup,
every observation gets a fresh token so an older run cannot clear a newer one, a forced
recovery that loses the race with a running backfill waits for it and runs again, and a
forced run that ends with a newer token retries with bounded backoff (one pending retry
per folder, and the budget belongs to the token so an overlapping wrapper cannot restart
it; a failed token read is unknown and keeps the last budget, and a delayed read
cannot clear a newer retry). A poll-only account (finite per-host connection budget) schedules
pending removal-recovery folders under the background connection budget when it connects, so
folders other than INBOX are not left without a walker while poll-only sync remains INBOX-only.
A searched UID omitted from a FETCH answer is re-checked (a failed SEARCH is not an empty
mailbox) and defers completion while the server still lists it. Rows the server no longer has
are removed by the ordinary reconcile.

## Backfill completion means persisted, not just retrieved

The backfill completion marker used to be written after the IMAP walk even when a message's
conversation projection had failed - the projection records its failure and returns, so the walk
saw no error. A folder then stayed "complete" for its UIDVALIDITY and was never revisited.

The marker is now written only when the fetched rows were projected successfully and no
unresolved `conversation_ingest_failures` remain for that folder. A failed projection makes the
backfill report failure; the retry worker resolves it and a later run records completion. The
conversation rebuild also isolates a failing row in a savepoint, records it for the retry worker
in the same transaction as its checkpoint (so a checkpoint can never skip an unrecorded row),
resolves the row's older failure records when it repairs one, and continues with the remaining
rows instead of failing the batch. A retry of such a row keeps the rebuild's repair mode, and
the settings dialog now reports rows that were queued for retry instead of a clean result.

## Removing a large account

Account removal used to be a single `DELETE FROM email_accounts` transaction whose cascades walked
every message and child row under the pool's 30-second statement timeout, while the mailbox was
still connected and syncing. On a large mailbox that timed out or deadlocked.

The mailbox is now fenced and disconnected first (`enabled = false` plus a durable
`deletion_requested_at` marker), waits up to 30 seconds for
an in-flight sync/backfill to drain (a warning is logged and the purge continues if work remains),
and bounds LOGOUT so an unresponsive server cannot hold the request.
The message rows are then removed in bounded batches (each a short transaction under the same
per-account advisory lock the conversation projection uses), the mapping/alias/override rows
are removed before the final cascade, and that remaining Conversation Engine cascade runs with
a longer statement timeout. Every purge batch locks the account row and checks
that the request's deletion generation (a UUID, not the timestamp) is still the
current one, so re-enabling the account - or starting a newer deletion - really
cancels the cleanup, and the rows already removed are still reported. Re-enabling
also requests a reindex and, after the drain, marks every maintained folder for a
forced UID diff (a duplicate view only when it already held mail or was still actively
syncing), so native accounts rebuild from a baseline and IMAP accounts restore the
history the purge removed without populating a deliberately empty view. Creating that
new recovery request clears the previous request's `reindex_error`, so diagnostics do
not report the fresh recovery as failed before its worker reports.

### Upgrade requirements

- Migrations `0193_imap_provider_identity_normalization.sql`,
  `0194_provider_mapping_conversation_cascade.sql`,
  `0195_account_deletion_fence.sql`,
  `0196_account_deletion_generation.sql` and
  `0197_account_catch_all_domains.sql` run on startup, in that order after `0192`.
  Apply all five before rolling out the application. They change no column
  destructively, delete no row and are safe to run on an existing database;
  `0193` only clears an id column for IMAP accounts, `0194` re-creates one
  foreign key on a small table, `0195`/`0196` add nullable columns, and `0197`
  adds `email_accounts.catch_all_domains` as `TEXT[] NOT NULL DEFAULT '{}'`
  (catch-all stays disabled for every existing account).
- No configuration change is required. Catch-all sending must be enabled and
  given domains per account in settings before it takes effect, and the SMTP
  provider must allow sending from those addresses.
- The Android fixes ship in the app shell; install the updated Android build to
  receive them. The server and WebView remote host need no extra configuration.
- Rows left unprojected by an older build are picked up by the existing retry worker after the
  upgrade; running a conversation rebuild (Settings → Accounts → Diagnostics) also re-projects
  them.

### Known safe limitations

- `[Gmail]/All Mail` is still deliberately excluded from automatic sync and backfill. A message
  that exists only there (archived with no remaining label) is not indexed automatically:
  opening a nonempty folder does not request an on-demand sync, and even a triggered first scan
  covers only the newest messages. The new epoch and identity checks apply to it like any folder.
- Per-account sync controls requested alongside this report - initial sync period, selective
  folder sync, a backfill toggle, a maximum indexed messages cap - are a feature request, not part
  of this patch release. Server-side search for messages outside the local index already exists
  and runs automatically for text queries.
- If account removal fails after the message purge (for example because a calendar invitation
  appeared concurrently), the account stays fenced and empty and shows the reason. Cancel or
  transfer that invitation first; deleting the account again then completes the removal.
- The recovery backfill re-downloads the folder metadata from the server, so a large
  affected folder costs one backfill pass.
- Catch-all domains are exact, case-insensitive bare domains only: no wildcard matches
  subdomains implicitly and every subdomain must be listed explicitly. Catch-all sending
  only chooses a custom From address from the account's allowed domains; it does not
  grant SMTP/Graph send-as permission, so a server that rejects the address still
  rejects the send with a visible error. Catch-all replies use the account's sender name
  and signature and have no Reply-To override.
- The Android attachment download handoff requires a saved `http`/`https` host; if no
  native bridge or valid host is available, the app falls back to the existing in-memory
  download path.

### Validation

- Full backend suite: 5079 passed, 876 skipped (PostgreSQL integration suites skip without a test
  database), plus backend type checking and ESLint.
- Full frontend suite (4201 tests), frontend type checking, ESLint, the translation completeness
  gate and a production build.
- New unit coverage: transport-specific provider identity, advisory-lock key normalization,
  provider thread mapping reassignment only for retired conversations and only from the source
  conversation, a rebuild row error staying inside its savepoint, quiescence waiting for
  backfill, a bounded LOGOUT, unresolved projection failures blocking backfill completion, and
  live sync neither purging rows on a stale UID observation nor skipping the recent scan.
- New PostgreSQL integration coverage (runs with `DB_HOST`/`DB_NAME`): two Gmail IMAP copies
  sharing X-GM-MSGID project into one conversation without a unique violation and keep
  `provider_message_id` NULL; a native Gmail API account still stores its provider id; a reply
  whose RFC parent is in another conversation gets no parent edge; a partial subtree move keeps
  the provider key of the surviving conversation and follows the moved one only when it is
  exclusive; the account purge removes message rows in batches while leaving the account and its
  thread mapping for the final delete, a cleared fence stops it, and a two-session case observes
  the cancellation waiting on a batch's account row lock before asserting that the purge stops.
  A populated Gmail All Mail is partially purged, cancelled and then recovered: the connect gate
  honours its marker and the backfill pass visits the normally skipped view.
- Catch-all sender coverage: domain/address validation, sender resolution (alias priority,
  conflict and disallowed errors), draft and scheduled mail preservation, Reply-To/Reply All own
  identity handling, migration integrity for `0197`, account route persistence including disabled
  defaults, and MCP compose/draft/approval `fromAddress` behavior. Focused backend suites passed
  (405 tests across the catch-all, identity, send, draft, scheduled, ingest and migration files,
  plus 19 MCP compose/approval tests), with backend type checking and ESLint.
- Frontend: full suite 4235 passed, type checking, ESLint, `npm run test:i18n` (2732 tests across
  all ten locales) and a production build.
- Android: `:app:testDebugUnitTest --offline` passed, including the new compatibility-asset test
  (asset API markers, plugin asset loading and document-start injection wiring). The native
  download routing helper and bridge installation/retry behavior have unit coverage in the
  frontend suite.
