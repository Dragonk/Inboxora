# Changelog

All notable changes to Inboxora are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

For user-facing changes, upgrade requirements and limitations, see
[Release notes 4.4.16](wiki/Release-notes-4.4.16.md). Older release notes are collected in
[Archive](wiki/Archive.md).

## How entries are kept

Release sections are kept under their intended version, with one heading per category in Keep a
Changelog order (**Added → Changed → Deprecated → Removed → Fixed → Security**). A change is recorded
in the same commit that makes it, not gathered afterwards from the commit log, which reliably loses the
"why" and keeps only the "what". `[Unreleased]` is for work whose version has not been chosen.

The matching `wiki/Release-notes-<x.y.z>.md` is the narrative — user and operator impact, migration and
configuration requirements, the **known safe limitations**, and what was verified.

## [4.4.16] - 2026-12-28

### Added
- Opt-in per-account catch-all sender addresses (#285). Each mail account can list allowed bare domains in **Settings → General → Accounts → Sender addresses** (disabled by default; `email_accounts.catch_all_domains`, migration `0197_account_catch_all_domains.sql` after `0196`). When enabled, replies prefer a configured alias/primary address first and otherwise use the first allowed delivery/To/Cc address on a catch-all domain; Reply All treats those addresses as own identities. The composer and MCP compose tools accept a custom `fromAddress` validated as a bare mailbox on an allowed domain, conflicting with an alias selection (`SENDER_IDENTITY_CONFLICT`), and surface disallowed or malformed senders as `CATCH_ALL_SENDER_NOT_ALLOWED`; configured aliases keep their priority and provider/SMTP send-as authorization still applies. Drafts, scheduled mail, MCP `get_draft` and approval review preserve the chosen `fromAddress`.

### Fixed
- Android: the remote saved-host page now receives the complete native compatibility bridge at document start, so notification taps open the target message, reading a message dismisses its native notification, and attachment downloads route through the native download handler instead of a silent `<a download>` click. The Java bridge handler was brought to method parity with the in-app bridge.
- Android: `MailApp` detects the native bridge reactively through the bridge-ready event rather than once at mount, so notification and lifecycle handlers attach even when the bridge is injected after the app boots.

### Security
- Updated backend mail and HTML parsing dependencies (`mailparser` 3.15.15, `htmlparser2` 12.0.0, `sanitize-html` 2.19.0, transitive `hono` 4.13.28 and `domutils` 4.1.2) and frontend CSV/diagram parsing dependencies (`papaparse` 5.7.2, transitive `es-toolkit` 1.54.0) to address production npm audit findings for deeply nested parsing and sanitization; both production dependency audits report no vulnerabilities.

## [4.4.15] - 2026-12-16

### Fixed
- Gmail over IMAP keeps one physical row per folder/label copy without violating the provider-identity index. The conversation projection wrote Gmail's mailbox-wide X-GM-MSGID into `messages.provider_message_id` (`UNIQUE (account_id, provider_message_id)`), so the second copy of a self-sent or labelled message failed its whole projection transaction with `23505` (`messages_provider_identity_key`) and stayed unattached. Provider identity is now written only for the native transports (`gmail_api`, `microsoft_graph`), which really have one row per message; IMAP keeps `(account_id, uid, folder)` as physical identity, X-GM-THRID in `provider_thread_id` and the RFC Message-ID as logical identity. Migration `0193_imap_provider_identity_normalization.sql` (after `0192`) clears values written by older builds.
- An automatic conversation merge or duplicate consolidation no longer fails on `fk_provider_mapping_conversation_account`. A provider thread mapping that referenced a conversation being deleted now follows the surviving conversation (or is dropped when none survives), only a genuinely empty conversation is retired, and on a partial move a provider key follows the moved subtree only when the source conversation no longer represents it and the mapping still points at that source. Migration `0194_provider_mapping_conversation_cascade.sql` (after `0193`) re-creates the constraint with `ON DELETE CASCADE` so every other deletion path is safe too.
- The conversation reconcile no longer plants or aborts on cross-conversation parent edges. A message is linked to its RFC parent only when that parent belongs to the same conversation; a pre-existing crossing edge is detached during reconcile instead of throwing `delayed parent reconcile left a cross-conversation parent edge` and discarding the ingest transaction. The override check that decides whether a subtree may move now also reads the message-level lock it was meant to read.
- A local UID watermark at or above the server's UIDNEXT no longer hides new mail and no longer triggers a destructive purge. The observation can be explained by a concurrent arrival (and a purge would cascade its pending flag intents), so the live sync re-scans the newest page by sequence and queues one coalesced background backfill that bypasses the marker and count shortcuts; a durable per-folder recheck requirement keeps completion blocked (through reconcile removing the stale rows, a restart or an already-running non-forced backfill) until a run has actually compared the server UID set. A pending recheck also overrides a completion marker at startup, every observation gets a fresh token so an older run's UID snapshot cannot clear a newer one, a forced recovery that loses the race with a running backfill waits for it and runs again (rescheduling while the running one outlasts the wait), a forced run that ends with a newer token retries with bounded, deduplicated backoff (one pending timer per folder, and the budget belongs to the token so an overlapping wrapper cannot restart it; a failed token read keeps the last known token and budget, and a delayed read cannot clear a newer retry), a poll-only account (finite per-host connection budget) schedules pending removal-recovery folders under the background connection budget on connect so folders other than INBOX are not left without a walker, and a searched UID omitted from a FETCH answer is re-checked (a failed SEARCH is not treated as an empty mailbox) and defers completion while the server still lists it. The backfill's own count/max-UID and completion-marker shortcuts fall back to the precise UID diff. IMAP guarantees every valid UID is below UIDNEXT (RFC 9051); rows the server no longer has are removed by reconcile.
- Backfill completion markers are written only when the fetched rows were also projected into conversations. A failed projection (recorded in `conversation_ingest_failures`) now makes the folder's backfill report failure instead of completing, and an older marker no longer hides a later unresolved failure.
- A conversation rebuild isolates a failing row in a savepoint, records it for the retry worker in the same transaction as its checkpoint (so a checkpoint can never skip an unrecorded row), resolves the row's older failure records when it repairs one, and continues with the rest of the batch instead of failing the whole rebuild. A retry of a rebuild-recorded row keeps the rebuild's repair mode and resolves only the claimed failure, so an ordinary retry cannot consume it first. The rebuild job accumulates rejected rows across batches and the settings dialog reports them as queued for retry instead of showing a clean result.
- Deleting a large account no longer runs one unbounded cascade against live sync. The mailbox is fenced (`enabled = false` plus a durable `deletion_requested_at` marker and a per-request `deletion_generation`) and disconnected first with a bounded LOGOUT, in-flight sync/backfill work is drained for up to 30 seconds, message rows are purged in bounded batches under the same per-account advisory lock as the conversation projection, mapping/alias/override rows are removed before the final cascade, and that remaining cascade is allowed enough time rather than the pool's 30-second statement timeout. Each purge batch locks the account row and compares the generation with the one the request started with, so re-enabling the account (or starting a newer deletion) cancels the running cleanup and the count of rows already removed is still reported; the recovery reason is written only for the same generation. Every maintained folder is also marked for a forced UID diff after the drain (a duplicate view the provider profile skips only when it already held mail or is still actively syncing, so recovery never populates an intentionally empty view such as Gmail All Mail), and re-enabling requests a reindex (clearing a previous request's `reindex_error` when the cancellation creates the new request, so diagnostics do not report a fresh recovery as failed), so a cancelled removal restores what the purge deleted on IMAP and native accounts instead of trusting an old cursor or completion marker.

## [4.4.14] - 2026-12-13

### Changed
- Reading a message or a whole thread in the interface now cancels the matching Android new-mail notification immediately (`cancelMessageNotifications`), instead of waiting for a readback from another device. Both the reader/deep-link read path and the list/thread read path dismiss every physical copy that was just marked read; marking unread does not touch the notification. No migration or configuration change.

### Fixed
- An Android notification tap is no longer discarded because of an optional field. The mail event forwarded from the running app carries its row in camelCase (`accountId`, `fromEmail`, ...), which failed the store-row validation in the native action parser and silently dropped the whole open-message action before any API lookup. The row is now normalized field by field (`account_id`, `from_email`, `from_name`, `message_id`, `reply_to`), a row that still cannot be used is ignored instead of invalidating the action, and a missing `messageId` falls back to the row id. No migration or configuration change.

## [4.4.13] - 2026-12-12

### Fixed
- Tapping a new-mail notification on Android now reliably reaches the announced message. The Android shell persists the tapped target in shared preferences before the in-memory action can be lost to a process death, a WebView reload or the lock screen, and the web app retries it on the next bridge mount until it acknowledges the open (the record expires after 30 minutes and a newer notification replaces it). An explicit notification open also wins over boot-time or incidental store navigation during its lookup, while a newer notification still wins through the shared serial and a changed session still cancels; the lookup is aborted when its workspace unmounts. A missing or no-longer-resolvable target reports the localized "target unavailable" notice instead of failing silently. No migration or configuration change.

## [4.4.12] - 2026-12-12

### Fixed
- Tapping a new-mail notification on Android opens that exact message instead of the mail list, and Back returns to the unified inbox. The native open-message action now resolves the message through the same durable lookup as other deep links (stable Message-ID first, row id as fallback), parks a copy in `threadMessages` where the mail-list reload cannot evict it, and selects it. On Android the combined inbox is placed under the reader before it opens, so leaving the message lands there rather than in the message's account folder. The action keeps the existing session, auth-generation and last-click-wins guards, and the lookup is cancelled when its workspace unmounts so a lock/unlock cycle cannot replay it. A target that can no longer be resolved shows the localized "target unavailable" notice. No migration or configuration change.

## [4.4.11] - 2026-12-11

### Changed
- Body-cache retention resumes from a durable scan cursor instead of re-scanning a protected prefix on every batch (performance audit I19). The `body-cache` task stores `{cursor_ts, cursor_id}` in its `storage_maintenance.progress` in the same transaction as the eviction, advances to the key of the last evicted row and wraps to `NULL` when a batch is short (end of sweep, with the existing one-hour backoff). Only this retention transaction raises `statement_timeout` to 2 minutes - the maintenance pass keeps 15 s - because a sweep after wraparound can walk a large protected prefix once. A failed batch keeps its cursor and records `last_error_code` (for example `57014` after a timeout) instead of deferring silently. Eviction eligibility and protection rules are unchanged.
- Nine unused or redundant indexes on `messages`, `message_labels` and `logical_messages` are dropped (`0192_drop_unused_indexes.sql`, after `0191`). The choice comes from the production `pg_stat_user_indexes` (zero scans in a window in which the `messages` primary key alone served 80M scans), not from a guess: the old threaded de-duplication/count shapes, the thread-id, provider-thread and category indexes have no runtime query left, the body GIN is superseded by the 0180 search indexes, `normalized_subject` is not queried, the Graph attachment partial index is covered by `(account_id, id)`, and the logical-message index is a prefix of its unique counterpart. The migration is `-- no-transaction` with `DROP INDEX CONCURRENTLY` only: no data is changed and no query capability is removed. Every index can be recreated concurrently if a rare path ever needs it.

## [4.4.10] - 2026-12-10

### Changed
- Attachment previews do bounded work (performance audit F20-F23). A thumbnail chip skips attachments above 8 MB (provider size before the request, real blob size after it) and resizes JPEG/PNG straight to 48 px through `createImageBitmap` with the existing canvas path as fallback, instead of decoding at full resolution; the PDF viewer mounts only the pages around the viewport (geometry placeholders keep scrolling exact), locates the current page by binary search, searches in batches that yield at least every five pages, and yields once per page while printing (rasterization stays main-thread because pdf.js draws through a canvas). DOCX cleaning yields between entries, skips the second archive entirely when nothing was removed, and re-zips in the attachment worker when something was. HTML attachments preview under a 1 MB cap, and network-blocked sanitisation parses each `<style>` block once and only runs postcss on inline styles that carry a resource function or escape. Media previews still play the verified blob: the preview route requires the `X-Requested-With` header and re-spools and re-scans the whole attachment for every Range request, so a media element cannot stream it safely.
- Gmail label snapshots apply by diff instead of five statements per label: unchanged labels write nothing, folders and collection links are upserted with `unnest` batches, and a deleted label's messages are re-homed in bounded set-based batches (`FOR UPDATE` per 500 rows) after the apply transaction commits instead of one row at a time inside it. A flag-only history change (`UNREAD`/`STARRED`) reads the changed message with `format=minimal` and updates only flags (keeping the local-wins window and pending-intent protection) instead of re-reading the whole thread; membership changes still read the thread.
- The provider-operation journal is pruned by storage maintenance (`0191_provider_operation_retention.sql`, after `0190`): only terminal rows (`committed`, `accepted_pending`, `failed`, `cancelled`) older than 90 days or past their `expires_at` are removed, never `pending`/`in_flight`/`outcome_unknown`/`conflict` rows or rows still referenced by an unresolved mail flag intent, a flag readback, a pending Graph removal or an unprojected calendar collection receipt. Completed sends replay from `send_idempotency`, not from this journal.
- Conversation detail, message body and diagnostics routes use pooled `query` calls instead of pinning one client across their sequential reads, and alias resolution follows the whole chain in one recursive statement (still capped at 20 hops, still rejecting cycles) instead of up to twenty queries per open.

## [4.4.9] - 2026-12-10

### Changed
- Long-tail render and query costs (performance audit J13, J17, J19, G17, G18, L13, L14): the 344 KB render-blocking font catalog is split into one stylesheet per family (64 files) that the pre-paint boot script loads only for the active font set, preloading that set's latin regular faces (chrome's JetBrains Mono stays always loaded); every stylesheet URL carries a content hash so the immutable `/fonts/` cache still sees catalog updates. Production builds alias `react-router`/`react-router/dom` to their production entries, dropping React Router's development warnings (measured entry chunk 143,813 -> 142,516 bytes). Calendar resource grouping parses a document's VTIMEZONE once and shares its jCal data across event groups, and ICS line folding is one pass with a running UTF-8 octet count instead of re-measuring every accumulated chunk. `GET /api/accounts` reads all GTD plugin configs in one query instead of one per account, and `GET /api/accounts/:id/folders` lists folders in one ownership-joined query (no ETag: `folders.updated_at` is not bumped by unread/total counter updates).
- MCP mail reads fetch only the body slice they return (performance audit E7). `GET /api/mail/messages/:id/body` accepts bounded `offset`/`maxCharacters` (validated; offset capped at 10,000,000, window at 200,000) and `textOnly=1`, which streams the HTML through the existing htmlparser2 machinery and stops once the window is full instead of sanitizing the whole document; without `textOnly` the sanitized HTML behavior is unchanged. The route projects the columns it reads instead of `SELECT m.*`, and `get_email`/`fetch` ask for `textOnly=1` with their own window and no longer run `plainMailText` over the full body or a second `requireMessage` round trip after hydration (the body route's owner check still applies, and grant restrictions are checked before any read).
- Microsoft Graph mail no longer does its first full sync inside the request that creates or migrates an account (performance audit CG4, CG8, CG10, CG15, CG18, CG20). `POST /api/accounts/native` and the Microsoft cutover answer `202` as soon as the account row exists; the scheduler then runs folder discovery and the baseline from a durable target (a native mailbox with no mail collection), publishing progress through the existing mail-state WebSocket events. A background failure keeps the account usable and is recorded in `sync_states`, so the next pass retries it. A push notification now syncs only INBOX (or the collection it names) instead of every folder of the connection, and hint drains are single-flight even when several webhooks arrive at once. Pending-removal verification converts a whole claim in one `translateExchangeIds` call and reads locations through `$batch` (up to 200 rows per run, from 10), retiring confirmed-gone candidates. Contacts pages read their links once and write contacts and links with set-based statements instead of an N+1 per contact, and their fields are projected from the Graph contact rather than through a vCard generate/parse round trip. Mail folder snapshots apply in lease-fenced chunks (100 folders each) with bounded message moves on a rename, and one message page publishes one mail-state event instead of two. No migration or configuration change.
- Attachment transfers stream with bounded memory (performance audit F6, F7, F17, F18). The attachment ZIP route now writes one part at a time into the archive and waits until archiver consumed it before opening the next, so peak retained provider bytes are one part plus backpressure instead of the whole 150 MB archive; the 150 MB cumulative, 50 MB per-file and 100-file limits, the filename deduplication and the provider identity checks are unchanged, already-compressed MIME types are stored instead of being deflated twice, at most two ZIPs run globally and one per user, and a client disconnect destroys the archive and stops the source. A single attachment is no longer buffered whole: IMAP parts stream from 8 MB partial FETCHes (previously 1 MB, up to fifty round trips for a 50 MB file), Graph/Gmail base64 payloads are decoded in bounded slices, a plain download streams with backpressure, and a `preview=1` request is spooled to a private temporary file, scanned there, and only then served - with `Range` support only for that verified file and the temporary file removed on completion or abort. Upload processing writes the multipart file into one buffer pre-sized from `Content-Length` and moves it to the worker through `transferList` instead of structured-cloning it, and the native preview processor fills one exact output buffer instead of retaining chunks and concatenating them; the two-active-request admission control is unchanged.
- Remaining database and realtime costs (performance audit I11, I13, I18): `0190_ce_supporting_indexes.sql` (after `0188`, additive and concurrent) adds the missing Conversation Engine indexes for the automated-series candidate lookup, unresolved-reference resolution and conversation-evidence writes/deletes by logical message, each also covering the referencing side of its foreign key. The WebSocket fan-out keeps a per-user socket index instead of scanning every client per event, coalesces repeated account refresh hints for 100 ms (the mail-flag batch already emits one `message_flags`/`sync_complete`/`folders_synced`/mail-state group per account), drops a client whose send buffer exceeds 1 MiB instead of buffering it, and shares one in-flight IMAP reconnect per user across tabs. The Redis rate limiter now increments, reads the TTL and re-arms an expiry-less key in one Lua round trip, and the in-memory fallback used during an outage is swept and capped at 4096 windows instead of growing with the key space.
- Frontend navigation no longer refetches what did not change (performance audit K6, L1-L5, L9, L10). One shared `foldersResource` per account serves the sidebar, folder pickers, context menus, conversation toolbar and admin from the store first, joins concurrent callers onto one in-flight request, revalidates after a 15 s TTL, aborts and discards responses from a previous auth generation, and backs off after a failure instead of retrying on every unrelated store update. The folder structure is re-listed only on `folders_synced` (or an explicit folder mutation); mail events reconcile unread counters and optimistic badge deltas instead. Clicking the already selected folder/account keeps the loaded pages, selection and scroll position (a separate navigation-intent counter still cancels a pending notification lookup), unread-count refreshes share one in-flight request, `setAccounts` invalidates only the mail-list snapshots of accounts whose row actually changed, and dragging the sidebar width paints a CSS variable during the gesture and commits to the store plus persistence once on release.
- Message-body serving no longer repeats the whole body pipeline on every open (performance audit F5, F13, F25, F26, F27). `GET /api/mail/messages/:id/body` now returns a versioned `ETag` with `Cache-Control: private, no-cache` and answers a matching `If-None-Match` with `304` before head-stripping, the cid/http checks, snippet regeneration or the default remote-image blocking pass. The blocked-image variant is memoized per body and image policy in a bounded in-process LRU, while the canonical cached HTML is still never modified. Concurrent opens of one message share a single provider fetch, sanitize and cache write. `body_last_opened_at` is written at most once per hour per message (the message read and the debounced write stay one statement), and the browser-memory touch endpoint uses the same debounce; the frontend also stops re-touching a copy on every data refresh. A body whose `cid:` references cannot be resolved records the new `messages.body_cid_unresolved_at` marker (migration `0189_message_body_cid_marker.sql`, after `0186`) and serves the cache for 24 hours instead of re-fetching the provider on every open. The attachment JSON is parsed once, and the plain-text alternative is omitted when HTML exists unless the client requests `includeText=1`. The sanitization policy and the remote-image opt-in are unchanged.
- Calendar backend reads and materialisation (performance audit G1, G2, G3, G6, G7): CalDAV `calendar-query` REPORTs decide their time-range matches through the bounded projection pool and its etag-keyed cache instead of expanding every candidate inline on the API event loop (in bounded chunks; a resource the pool cannot finish is decided inline under a deadline); a materialised series is written with one batched statement that upserts changed instances and deletes only removed ones instead of a full delete plus one `INSERT` per occurrence; the occurrence scheduler no longer stacks ticks while a drain runs and drains events with bounded concurrency; `GET /api/calendar/events` runs its independent reads (materialised occurrences, live fallback, contacts, colour preferences) concurrently and derives the default selection without rebuilding the presentation model the rail already fetches; and the contact-date read uses a maintained `has_dates` generated column with a partial index (`0187_contact_dates_flag.sql`, after 0186) instead of a jsonb predicate the GIN index cannot serve, hashing each label once.
- Mail actions and rule runs (performance audit D7, D9, D10, D15, D16, D18) no longer pay one provider round trip per message where a batch exists. A rule page coalesces its flag writes into one durable intent batch and its moves into one IMAP MOVE per destination, body fallback reads run four at a time, and `POST /api/rules/run` now answers `202` with a job id and streams `rules_run_progress` over the WebSocket instead of scanning the INBOX inside the request. A bulk spam/ham selection is one request (`/mail/messages/bulk-spam`, `/bulk-ham`) whose moves run three at a time and whose training rows commit in one per-user transaction. The 2 s flag-dispatch budget now aborts provider calls already in flight (a started write that is aborted is reported `outcome_unknown`, never retried), a native folder empty is a durable resumable job with an incremental local cleanup (`0186_mail_folder_empty_jobs.sql`, after 0185), repeated empty-folder opens are debounced per account/folder on both sides, the archive destination broadcast builds its account lookup once instead of a nested scan, and the post-send Sent APPEND runs after the response instead of holding the composer open.
- Frontend startup is route-split and no longer waits on preferences: the mail workspace and login form are lazy route chunks behind a neutral fallback, while the lock screen stays in the entry chunk so a locked session renders (and locks) synchronously even offline; the mail workspace is replaced by the lock screen, never kept mounted under it, and the lock transition is never deferred with `startTransition`. `App` renders the shell right after `/auth/me` and loads `/auth/preferences` in the background, so accounts, unread counts and scheduled mail fetch in parallel; a failed preference request no longer signs the user out. A generated pre-paint boot script applies the stored theme, font set and layout before the first stylesheet, removing the dark flash for light-theme users, and GTD's admin settings and headless runtime are lazy references loaded only when their slot or runtime renders. The JavaScript preloaded by `index.html` dropped from 1,231 KB raw / 364 KB gzip to 615 KB / 192 KB gzip (including the 5.6 KB gzip boot script), and a CI bundle-budget check fails above 210 KB gzip.
- Warm mail navigation now keeps a bounded per-view snapshot (first page of rows, total, `hasMore`, scroll offset) and repaints it synchronously on folder/account switches before the always-on revalidation, so switching back does not flash an empty list or skeleton. Hovering or focusing a folder/account in the sidebar, or a folder in the search results, prefetches that view once with low priority (debounced, abortable, skipped when cached or already loading). The LRU is capped by entries, rows and an estimated byte budget, is fenced by auth epoch and drops everything on lock, logout and identity change; a background revalidation that comes back empty without an explicit empty total never blanks the visible list, and scroll position is restored per view and never reset by a background refresh.
- Remaining frontend render costs are trimmed: conversation reader refresh hints are coalesced and scoped to the reader's account/conversation, cards are memoized with stable callbacks, address parsing and date formatting are cached, the thread cache is cleared in one store update (and only for affected accounts), the selected-message id lookup reuses a flattened thread index, and no-op unread-count writes no longer notify subscribers. `useMobile` shares one matchMedia listener/ResizeObserver/timer through a module-level store, the command palette builds its actions only while open, preference hydration applies one store update, and the custom notification sound is read from localStorage lazily instead of during store creation.
- Microsoft Graph calendar and folder sync (performance audit CG3/CG5/CG6/CG7/CG9): calendar delta expansions are sent as JSON `$batch` (up to 20 events per round trip) instead of one sequential GET per changed event, with a gone event becoming its tombstone and any other sub-request failure still stopping the cursor; one delta page of event groups is applied in one fenced transaction with a SAVEPOINT per group; calendar and contacts deltas persist a `{nextLink, fullSync, baselineStartedAt}` page checkpoint after every applied page so a restart resumes instead of restarting (the cursor never passes an unapplied page); and mail folder sync resolves the well-known folders in one `$batch` per connection, projects INBOX/Sent/Drafts first and uses `/me/mailFolders/delta` with a stored cursor, walking the full folder tree only on a structural change so deleted and renamed folders are still reconciled. No migration or configuration change.
- The mail list is virtualized: only the rows around the viewport (plus a small overscan) stay mounted instead of every loaded row, while infinite scroll keeps appending pages. Rows keep a stable identity key and report their measured height, so expanded threads and previews stay exact, and scroll-to-selected now scrolls the virtualizer to the row's index before querying it, so keyboard navigation still reaches offscreen rows. Selection, bulk actions, swipe, context menu, thread expansion, pull-to-refresh and search are unchanged; the store, API and backend are untouched.
- Message body rendering does the expensive work once per open. The div-render sanitization projection only runs when that renderer is enabled and is memoized per message and policy, nested scroll containers are expanded in a batched two-phase walk coalesced into one animation frame, the dark-canvas pass parses each inline style and each `<style>` block once, quote-marker detection scans only the visible text prefix, and the single-message and conversation body caches are byte-bounded LRUs (32 MiB) instead of unbounded/count-bounded stores. No visual or sanitization-policy change.
- Calendar frontend rendering is contained: the event editor owns its draft, so typing in the dialog no longer re-renders the month or time grid; both grids are memoized with stable day buckets, handlers and per-day event layouts, the visible-event filter is memoized, and the agenda groups days through the shared day resolver instead of rescanning every event per day. Date formatters and "today" are also computed once per render instead of per cell.
- DAV synchronization and calendar feeds (performance audit G8-G10): external calendar imports reuse the already parsed event components and upsert a whole snapshot with one set-based statement instead of one round trip (and three trigger firings) per event; CardDAV pulls compare each card's stored content hash and remote ETag before parsing it and write contacts and remote-object links with one set-based statement each; a secret calendar feed is bounded to a rolling window (one year back, two years forward, recurring series retained) and answers `If-None-Match` from a validator over the calendars' sync versions before selecting or serializing any event. Sync semantics are unchanged.
- The mail workspace subscribes to individual store fields instead of the whole Zustand store (`App`, `MailApp`, `Sidebar`, `MessageList`, `CommandPalette`, `NotificationToasts`, the WebSocket hook and `ConversationMessage`), so an unrelated state change no longer re-renders all of them. The mail-list rows are memoized with stable handlers, and the list's folder search, GTD tab badges, archive view key and bulk-selection sets are memoized instead of recomputed on every render.
- Contacts no longer mount every loaded row: the list is windowed to the rows around the viewport (measured row heights refine an estimate), each row is memoized so a search keystroke does not re-render it, book names come from a lookup map, and the address-book panel refreshes only what changed (the book list after a book mutation or change event, one provider's status after its sync) with bursts coalesced.
- Contacts backend queries are indexed and paginated without a repeated count: `GET /api/contacts` fetches one row beyond the page and returns `hasMore`, so the exact `total` is computed only for the first page (the web client keeps the last known value while scrolling); the address-book list counts each book through a covering index instead of aggregating every contact with a `LEFT JOIN`; and migration `0183_contact_list_and_lookup_indexes.sql` adds a composite index matching the contact list order, the per-book count index and an expression index for the `lower(primary_email)` duplicate lookup. The audit named 0182 for the list index, but that number is already used by `0182_worker_backlog_indexes.sql`.
- IMAP sync and backfill persist each FETCH page in one database transaction instead of one per message (a SAVEPOINT per message keeps a malformed row isolated instead of discarding the page). Thread ids and categories are resolved once per page, the shared upsert returns its row id directly instead of a follow-up `SELECT`, and conversation projection stays in its own transaction after the page commits. The new-mail phase fetches at most one bounded UID page per tick instead of `maxKnownUid+1:*`, and the 55-second sync deadline now closes the connection and waits for the abandoned FETCH to unwind before the mailbox lock is released. On a 20-message page this measured 148 statements / 40 transactions before and 93 / 21 after.
- Calendar projection is cheaper under load and stops when the client goes away: events are grouped per resource in one pass instead of re-filtering the whole aggregate for every row (quadratic with large calendars), the bounded worker queue dequeues in O(1) instead of copying the array on every job, and a disconnected event-range request settles its remaining queued projections without running them (their results are never cached).
- Mail flag worker throughput and fairness: one tick dispatches intents with bounded concurrency (6 globally, at most 2 per IMAP account and 4 per Graph/Gmail account) and selects due intents round-robin across accounts, so a large bulk action cannot occupy every slot and starve other accounts. Folder unread counters are now updated by a signed delta in the transaction that confirms the intent (star-only changes never touch them) instead of a full folder recount per intent, with a five-minute per-folder reconciliation from the message table and `mail_flag_unread_clamp` / `mail_flag_unread_reconciled` diagnostics for dropped or corrected counts. `message_flags`, `sync_complete`, `folders_synced` and plugin section invalidation are coalesced per account (250 ms), sibling readback obligations are inserted in one statement, and the Graph immutable-id preference is resolved once per connection per batch.
- Performance diagnostics now time the statements run inside transactions and the wait for a pooled connection, separately from query time. Transaction clients were previously invisible to the baseline, which hid most writes and all conversation ingest.
- Microsoft Graph mail page ingest now batches its per-message SQL: one location read for the whole page (the move-receipt projection included), the header hydration folded into the message upsert, one legacy-binding candidate join and one pending-removal delete instead of roughly seven statements per message, and compatibility UID collisions are resolved from one folder read before the insert instead of a SAVEPOINT retry. The conversation projection of a page now runs in one SERIALIZABLE transaction under the existing per-account serialize key, with a SAVEPOINT per row, instead of one serialized transaction and commit per message. Identity, threading and visibility rules are unchanged.
- Frontend startup bundle: only the English catalog stays in the initial bundle. The other eight locales (de, fr, es, it, ru, zhCN, pl, cs) are now separate chunks loaded on demand for the saved or selected language, removing ~1.5 MB of source JSON (~420 KB gzip) from first paint. The app waits for the saved language before rendering, so non-English users do not see an English flash while the catalog loads; if the catalog chunk cannot be downloaded, it renders with the English fallback instead. English remains bundled for the lock screen and offline use.
- Changing the language no longer reconnects the live mail socket. The WebSocket hook now reads notification strings from the i18n singleton instead of keeping a hook-bound `t` in the socket lifecycle dependencies, which used to tear the socket down and invalidate in-flight unread-count requests.
- Mail list paging now uses an ordered folder-membership predicate (the owning account's `folder` branch plus an `EXISTS` semi-join on labels) and two concurrent `messages (account_id, date DESC NULLS LAST, id DESC)` indexes, so a flat INBOX page stops at the requested rows instead of materializing the whole folder membership and sorting the account. On a seeded 300,000-message PostgreSQL 16 mailbox the INBOX page dropped from ~1.16 s to 0.2 ms and the Archive page from 16 ms to 0.23 ms. Counts, unread counts and threaded lists keep the previous set-based membership, which measured faster for whole-set aggregation. Migration 0181 is additive (`-- no-transaction`, `CREATE INDEX CONCURRENTLY`) and must run after 0180.
- Mail search now has a supporting GIN index for every arm of its per-term predicate (`0180_mail_search_predicate_indexes.sql`, after `0179`): trigram indexes on the recipient/cc text, snippet, full body text and the capped html-stripped body, plus a tsvector index on the capped body text. The query and its match semantics are unchanged; PostgreSQL can now use a BitmapOr instead of sequentially scanning every message of the account and running the regexp and `to_tsvector()` per row. On a 300k-message PostgreSQL 16 mailbox with realistic bodies, the selective search cases went from the 30 s `statement_timeout` to 96-1034 ms.
- Worker backlogs are now indexed by the predicates their claim queries actually use (`0182_worker_backlog_indexes.sql`, after `0181`): the deferred provider-rule claim, the global conversation-ingest retry, the snippet backlog, scheduled-mail receipt recovery and the DAV journal prune. Each index is partial and matches one worker query, so a tick no longer walks unrelated or terminal rows. Terminal deferred-rule rows (`completed`/`refused`) are also pruned by storage maintenance after 30 days; `outcome_unknown` rows and rows still holding a lease are never age-pruned, because they may describe a provider action whose outcome is unknown.
- The MCP pages are code-split out of the entry bundle and the composer is no longer preloaded right after sign-in. In the measured build the JavaScript preloaded by `index.html` dropped from 3.01 MB raw / 900 KB gzip to 1.86 MB / 585 KB gzip.
- The scheduled-mail list polls every 5 s only while the queue has active work (a row that can still change state) or its view is open; an idle or history-only queue falls back to one request per minute and a hidden tab never polls. Change events still refresh immediately.
- Returning to the tab no longer throws away the warm mail-list snapshot: the existing socket-revival refresh revalidates it without invalidating the cache.
- Add concurrent supporting indexes for provider-operation lookups (`resource_id`, provider message id in the payload) and for the composite tenant foreign keys on `messages`. The journal and the RI triggers previously scanned tables that only grow; no row or existing index is changed.
- The bundled nginx and Caddy edge configurations now compress text responses (JavaScript, CSS, JSON, XML, SVG) with gzip. nginx defaults to `gzip off`, so the frontend bundle and API JSON were previously transferred uncompressed; already-compressed binary formats (images, woff2) stay uncompressed. A regression test pins the directive on both the Docker and native nginx configurations and the Caddy profile.
- Microsoft Graph mail: a completed legacy message-binding repair is now skipped instead of rescanning the account on every sync (its state records the account transport generation; `0178_graph_legacy_repair_generation.sql` adds the column, after `0176`, and `0179_graph_legacy_repair_reopen.sql` re-opens the pass when a late legacy row is inserted), the immutable-id preference is resolved once per request/sync instead of per message or folder, and access tokens are reused in-process per connection, generation and expiry while a plain autocommit read replaces a transaction; a provider 401 drops the cached token.
- CI gives the Playwright browser shards a 25-minute budget. The suite has grown to the point where shards finish in 13–15 minutes, so the old 15-minute limit cancelled healthy shards and marked the whole run failed.
- Mail list paging no longer runs an exact `COUNT(*)` on every request. The list query fetches one row beyond the page to return `hasMore`, and the exact `total` (messages, or threads in threaded view) is computed only for the first page; later pages omit it. The web client keeps the last known total and prefers `hasMore` for infinite scroll and window refreshes, so the paginated footer and thread header stay correct.
- Gmail baselines skip threads that an earlier label page (or an earlier page of the same label) already applied in this baseline generation. Each listing page is checked against the durable `gmail_baseline_seen` set in one bounded query, and skipped threads no longer consume the run's 1,000-thread budget, so heavily multi-labelled mailboxes make more progress per run. A thread with any unseen message is still fetched.
- `GET /api/mail/conversations` resolves the requested page of conversation ids first (entry filters, alias exclusion, cursor and `LIMIT` in a materialized CTE) and only then aggregates those rows with the message and preview joins. Previously every matching conversation was aggregated with two lateral preview joins and `COUNT(*) OVER()` before `LIMIT`, which took tens of seconds on a large mailbox. The response no longer includes `total`; the frontend does not call this endpoint, and a consumer that needs a count should request it explicitly.
- Conversation-list cursors, the page boundary and `ORDER BY` now share one key, `COALESCE(last_message_at, created_at)` with the conversation id as tie-breaker. The cursor keeps microsecond precision and stays opaque. A conversation whose key changes between two requests can still be skipped or repeated; the cursor is a page marker, not a snapshot.
- Gmail history deltas resume instead of rebuilding the mailbox. The page position (`pageToken`, `startHistoryId`, `nextHistoryId` and the threads already applied on that page) is checkpointed with every applied page, while the sync cursor stays at the delta's start history id until the last page commits. A feed larger than one run's budget, a transient 429/5xx or a restart therefore continues where it stopped instead of discarding up to a thousand thread fetches and starting a full baseline. Threads are applied with a per-thread SAVEPOINT and Gmail reads are retried with exponential backoff and jitter (honouring `Retry-After`); a thread that keeps failing parks the delta with its id and error in the sync state and forces a reconciling baseline on the next run instead of being skipped. A page's deletion evidence and its checkpoint commit in the same transaction.
- MCP calendar reads are paged and searched in the database instead of in memory: `list_events` asks the events endpoint for one row beyond the page, and the endpoint applies `LIMIT`/`OFFSET` to the materialised occurrence read (`offset + limit` rows, so the merge with the live fallback stays exact); `search_events` sends its term as a SQL prefilter over the fields the tool matches, keeping the exact value-only filter in the MCP layer. The MCP response shape and the 366-day cap are unchanged.
- An MCP request resolves its live grant once and passes it to the tool invocation, instead of re-reading and re-parsing it in the protocol server and the read-tool registry. Deliberate re-checks at write-operation state transitions still read the grant fresh; no authorization check is removed.
- Bulk mail moves and Trash deletes resolve their shared provider metadata once per account request and run provider calls with at most four in flight. A Graph batch reads the immutable-id preference and the destination folder id once (previously once per message); a Gmail batch reads the path↔label catalog once (previously up to twice per moved message and once per archived message); `bulk-delete` hands the whole account batch to the shared move helper instead of wrapping one message at a time. Per-message journal claims, idempotency, `outcome_unknown` handling and local projections are unchanged, and a failed message no longer delays or cancels its siblings.
- Gmail baseline and history sync (performance audit C2, C3, C6–C8): thread reads run with bounded concurrency (6 per run) and a listing page applies in one fenced transaction with a SAVEPOINT per thread, so one bad thread no longer loses the page's other work. The per-message pre-read is folded into the upsert's conflict guard, headers are rewritten only when they differ, label membership is diffed in one statement instead of an unconditional delete+insert, and a page's conversation projection runs in one transaction instead of one per message. Folder counts run only after a run that changed rows (otherwise at most every 15 minutes), a label snapshot is skipped when `labels.list` matches the local projection, visibility reconciliation runs once per run after the delta with bounded candidate concurrency, and Gmail push hints are split into `mail_labels`/`mail_messages` and serialised per account (`0185_provider_sync_hint_mail_scopes.sql`, after 0183; additive, existing `mail` hints keep working). On a measured 4-thread/8-message baseline page the run made 315 instead of 359 SQL statements and 28 instead of 38 transactions, with the same 12 Gmail HTTP calls.
- Mail list and count read paths (performance audit A4-A8). Threaded paging is keyset over the full grouped key `(MAX(date), account_id, thread_key)` with explicit `NULLS LAST` and an explicit mixed-direction predicate, and its opaque cursor is built from the paged thread row (microsecond database text, never a JS Date), not from the re-sorted display row. One `MATERIALIZED` membership CTE feeds both the page and the thread count, and the count now rides the page query as a window instead of a second aggregate: on a seeded 300k-message PostgreSQL 16 mailbox the first threaded page went from 3.15 s to 1.32 s and a deep threaded page from 1.93 s to 1.25 s. The flat list accepts the same kind of opaque keyset cursor `(date, id)` while the offset contract (and its first-page total) stays for older clients; the web client still pages by offset. Unread and category counts are cached per user for a short TTL behind a generation that every mail-mutation broadcast, flag/read/category request and auth revocation advances (a repeated unread refresh measured 0 ms instead of ~1 s); the category query now filters `is_read = false` and uses a plain `COUNT(*)` (922 ms to 603 ms uncached), and both endpoints keep `messages` as the source of truth on a miss. Migration `0184_graph_binding_legacy_lookup.sql` adds the `(legacy_message_id, account_id) WHERE status = 'bound'` index for the canonical-copy anti-join, which the conversations list now evaluates once in a `MATERIALIZED` CTE instead of six times. A dedicated `thread_summary` table (triggers, reconciliation job, comparison against the raw aggregate) remains a follow-up project rather than part of this change.

- Mail actions and conversation rebuilds (performance audit I1, I7) no longer run provider I/O inside a retried SERIALIZABLE transaction or hold a pooled connection while an advisory lock is waited for. A conversation action commits a durable `provider_operations` claim (lease token + generation; one in-flight claim per message through the new partial unique index `provider_operations_mail_action_inflight_idx`, migration `0188_mail_action_claims.sql` after `0186`) before calling IMAP, performs the move outside every transaction, and applies the local projection in one short transaction that revalidates conversation ownership, row identity and claim generation under `FOR UPDATE`. A serialization failure retries only that final transaction, and an ambiguous provider answer is parked as `outcome_unknown` with a folder readback instead of being retried. `withTransaction` takes its per-account advisory lock with `pg_try_advisory_xact_lock` inside the transaction, bounds waits with `lock_timeout` and retries with jitter after releasing the client; the pool sets `idle_in_transaction_session_timeout`. Conversation rebuilds run one job per process with smaller, more frequently checkpointed batches, dry-run in a READ ONLY transaction (savepoint per row), and a running job is never evicted from the status map. Bulk conversation requests are capped at 100 items.
- Mail search keeps provider work off the keystroke path and bounds each query (performance audit E2, E3, E4, E6, E10, E11, E15, E16, E17). Provider searches run through one shared coordinator keyed by account and query (not by `maxResults`), so concurrent requests join the same run and pagination reuses the ordered hit list instead of restarting the provider search with a larger window. A live request waits at most a 300 ms typing budget before answering from the local model; the coordinator keeps hydrating afterwards and the client's existing retry reads the result, while an explicit search (`full=1`, and every MCP search) keeps up to the 8 s budget. Live search hydrates at most 100 provider hits instead of up to 1000. Gmail hydration lands one page in one transaction (a SAVEPOINT per hit) and one batched conversation projection instead of a transaction per message, and IMAP search walks the mailbox from the newest UID downwards until the page is filled instead of materializing and sorting every matching UID. The provider branch is skipped when a query has no free-text terms its hits could prove, so local-only filters no longer compile to a match-all provider request. The folder list is cached per account for 30 s, trash-like paths are resolved once per request and unnested by the predicate (instead of a correlated `folders` scan per row), and an integration's folder restriction is passed as parsed account/path arrays joined once with `unnest` instead of a JSON document expanded per row. Free-text terms are deduplicated case-insensitively, 1-character positives are dropped and positives are capped at 8; negated terms are never truncated. Live queries shorter than 2 characters answer an explicit empty `local_only` result, and the HTTP route caps `offset` at 5000 like MCP.
- IMAP maintenance no longer repeats whole-mailbox scans on every cycle (performance audit C15-C19). Remote-delete reconciliation is gated per folder on UIDVALIDITY/MESSAGES/HIGHESTMODSEQ instead of running `SEARCH ALL` for every folder every ~10 minutes (UIDNEXT does not move on expunge): CONDSTORE's modseq is preferred, a server without it falls back to the message count, and a deliberate full sweep still runs daily. A durable per-(account, folder, UIDVALIDITY) marker records a completed backfill only after a successful run, so a reconnect stops re-walking unchanged folders; the post-LIST STATUS calls run a few at a time and unchanged results write nothing; queued folder syncs drain at most three per tick. The post-relocate repair reuses its one `SEARCH ALL` result for verification instead of a second pass per folder, and when All Mail is already stored it repairs that single corpus plus Spam/Trash (which All Mail excludes) instead of every label. Visible-body prefetch runs at most three provider reads at a time, skips Gmail inline-image downloads, and pauses while the account's mail sync is running. The Gmail reader resolves inline images with bounded concurrency from the MIME tree it already fetched, so `gmail-part:` references no longer re-read the whole message per part.

### Security
- Email body sanitisation no longer has quadratic regex passes. Style-block `url()` stripping, dark-mode CSS stripping, MSO conditional stripping and cached anchor-href rewriting are now hand-written linear scanners that keep the exact output of the old patterns, so a crafted email can no longer freeze the render path with repeated `url(http://`, `@media`, `[data-og`, `<!--[if` or unterminated `<a` fragments. The remote-image blocking pass that runs on every mail open (the default when remote images are blocked) is linear too: its `url()`/`@import url()` rewrites and its `<img>` `src`/`srcset` placeholder rewrites are scanners with the old regex semantics, as are the cached-body plain-http `<img src>` check in the mail route and the serve-time eBay imageser URL rewrite. The total `<style>` text and `<head>` content processed per sanitisation are capped at 256 KiB (style CSS beyond the budget is truncated at a rule boundary), and the anchor prefilter in the message-body route is a linear test instead of a backtracking lookahead. Adversarial 1 MB inputs are covered by wall-clock regression tests and by differential tests against the old implementations.
### Fixed
- Android `versionName`/`versionCode` now follow the frontend version (4.4.9 / 4040900), so the native release source check accepts the tag instead of failing with "Android versionName does not match the release". A `packages/android/version.test.cjs` guard keeps both values derived from `frontend/package.json`.
- OIDC token exchange sends an explicit `Content-Length` for a string or buffer body instead of leaving Node to use chunked transfer encoding. Canaille (authlib/hypercorn) does not parse a chunked form body, so after the exchange moved from the global fetch to the internal HTTPS client SSO login failed with `unsupported_grant_type` and "Token exchange failed".

## [4.4.8] - 2026-12-08

### Fixed
- Auth rate limiting no longer keeps the shared address bucket consumed after a success: ten auth requests from one address (a NAT, an office, a test runner) locked every user behind it out for the window. A success clears the address bucket but never another account's bucket, so brute force on one account stays bounded by that account's own counter.
- Frontend identity reset: changing the user now clears the previous identity's privacy and folder preferences (remote-image blocking, image whitelist, gravatar choice, favourite, recent, hidden, expanded, collapsed and ordered folders) and their browser cache entries, instead of inheriting them.
- `main` test suite repair: the TOTP enrollment test requested the setup endpoint with GET after it became POST, and a local `node_modules` symlink that a merge had committed was removed.

### Changed
- Test coverage for the security modules (plugin mail/search access, redaction, auth limiter, trusted request identity, push lifecycle, logger, provider callback URLs) and for the CSRF/screen-lock guards, which are now extracted middleware.

## [4.4.7] - 2026-12-08

### Fixed
- The bundled Caddy HTTPS profile is back in `docker-compose.yml` and `docker-compose.ghcr.yml` (profile `https`); it had been removed together with the ntfy service even though the `Caddyfile`, `docker-compose.https.yml` and the installation docs still use it.

### Security
- Desktop update verification fails closed: a downloaded update with no published SHA-256 digest is rejected on Linux, where there is no code signature to verify, and an unsupported digest format is now an error on every platform instead of skipping the check. The Windows Authenticode publisher match and the macOS TeamIdentifier match remain mandatory, and a published digest is always verified when present.
- Android deep links (`inboxora://` and `mailto:`) are validated before use (exact scheme, known route host, no credentials/port/query/fragment/extra path, 8 KiB length limit) and are held by the shell until the web app reports an authenticated, unlocked session; they are then released once, and queued links are discarded when the server changes.
- Android: the app no longer allows cleartext HTTP to every host. `AndroidManifest.xml` dropped `android:usesCleartextTraffic="true"` in favour of `android:networkSecurityConfig="@xml/network_security_config"`, which denies cleartext by default and exempts only `localhost`, `127.0.0.1` and the Android emulator host `10.0.2.2`; HTTPS is unaffected. A self-hosted Inboxora server reached over plain HTTP at another private address (for example `192.168.x.x`) is therefore blocked by the platform and must be served over HTTPS (or tunnelled to localhost). The OIDC/SSO flow in the WebView needs no extra exception because it runs over HTTPS.
- Gmail Pub/Sub webhook tokens no longer reach logs. The endpoint accepts the shared token from `Authorization: Bearer <token>` (preferred), the existing `x-inboxora-pubsub-token` header, or the legacy `token` query parameter, which stays supported because Google Pub/Sub push cannot set custom headers; a query token is removed from the request URL as soon as it is read and logs one warning that never contains it. The shipped nginx configurations (`contrib/nginx.conf`, `frontend/nginx.conf`) log `/api/provider-webhooks/` by path only, without the query string.
- Caddy no longer skips TLS verification of the frontend: the HTTPS hop validates the nginx certificate against a trusted CA (`FRONTEND_TLS_CA_CERT`, by default the frontend certificate itself) and a server name (`FRONTEND_TLS_SERVER_NAME`, default `localhost`, which the auto-generated certificate covers). `FRONTEND_TLS_MODE=insecure` keeps the old `tls_insecure_skip_verify` behavior as an explicit opt-in.
- Android deep links (`inboxora://` and `mailto:`) are validated before use (exact scheme, known route host, no credentials/port/query/fragment/extra path, 8 KiB length limit) and are held by the shell until the web app reports an authenticated, unlocked session; they are then released once, and queued links are discarded when the server changes.
- SSRF host validation parses IPv6 numerically and matches it against blocked CIDR prefixes (`::ffff:0:0/96`, `::/96`, `64:ff9b::/96`, ULA, link-local, multicast, Teredo, 6to4 carrying a private IPv4) instead of comparing text prefixes; `resolveForConnection` fails closed when DNS returns no addresses (except for an explicit `allowPrivate`), and web-push endpoints are revalidated on every delivery.
- Frontend production dependencies patched for the advisories reported by `npm audit --omit=dev --audit-level=high` (3 high, 1 moderate, 2 low): `dompurify` 3.4.17 -> 3.5.1 (template-expression bypasses when sanitized output is reparsed), `i18next` 26.0.8 -> 26.7.2 (`deepExtend` recursing into inherited built-ins could corrupt shared built-in objects), `react-router-dom` 7.18.4 -> 7.18.7 (react-router denial of service during SSR route-manifest expansion and prototype pollution via the vendored turbo-stream deserializer), and `mermaid` 11.17.2 -> 12.2.0 (mermaid 11 pinned `katex ^0.16`, affected by a trust-restriction bypass through existing prototype pollution; mermaid 12.2.0 depends on `katex ^0.18`). `mermaid` is pinned exactly to 12.2.0 because 12.3.0 removed `[ ] ( ) { } |` from flowchart edge IDs, which would stop diagrams such as `A e[1]@--> B` from parsing; the API used by the app (`initialize`/`render`) is unchanged. `npm audit --omit=dev` reports no vulnerabilities after the patch.
- Backend production dependencies patched for the advisories reported by `npm audit --omit=dev --audit-level=high` (1 critical, 1 high, 10 moderate; `npm audit --omit=dev` reports no vulnerabilities after the patch): `ws` 8.21.0 -> 8.23.1 (memory exhaustion via unbounded automatic pong responses), `cross-spawn` 7.0.6 -> 7.1.2 (command injection on Windows when spawning batch files or arguments with backslashes), `@hono/node-server` 2.1.3 -> 2.1.11 and `hono` 4.13.12 -> 4.13.23 (reverse-proxy path bypass, WebSocket-upgrade crash, and mount/router, CSRF, form-validator and CSS-helper issues), `fast-xml-parser` 5.10.1 -> 5.12.1 (quadratic-time XML validation), `archiver` 7.0.1 -> 8.0.0 with its vulnerable `glob`/`minimatch` chain replaced by `readdir-glob` plus a `minimatch` `^11.0.8` override (glob cancellation/ignore bypass; minimatch globparts-amplification denial of service and escape mismatch; the lockfile marks `minimatch` as a production dependency so `npm ci --omit=dev` keeps it), and `mailparser` 3.9.32 -> 3.15.2 (bundles `nodemailer` 10.6.3, fixing addressparser advisories that could release comment or quoted text as recipients). `archiver` 8 exports archive classes by name instead of a callable default, so the attachment ZIP route loads it with a dynamic import (which also keeps Node 22.0-22.11 working, where `require()` of an ES module is not enabled by default) and constructs `new ZipArchive(...)`; `mailparser` 3.15.2 ships its own types, in which `AttachmentStream.release` is nullable after use, so it is called optionally. Behaviour is unchanged and the existing ZIP and EML attachment tests pass.
- OIDC `allow_insecure` no longer disables TLS certificate verification globally. The discovery document and the signing keys are read without verification only for the provider's own origins, and the token exchange (authorization code, PKCE verifier, client secret) always verifies the certificate. Self-signed providers keep working when their CA is trusted through `OIDC_CA_CERT` or `NODE_EXTRA_CA_CERTS`; without a trusted CA the login is refused at the token exchange instead of sending the client secret over an unverified connection.
- Docker Compose container hardening in `docker-compose.yml` and `docker-compose.ghcr.yml`: every service sets `no-new-privileges`; the frontend and backend run with a read-only root filesystem and `tmpfs` for the paths they write (`/var/cache/nginx`, `/var/run` and `/tmp` for nginx, `/tmp` for the backend); the backend drops all Linux capabilities. Default `user:` mappings, volumes and the writable data directories of PostgreSQL and Redis are unchanged. Existing containers must be recreated (`docker compose up -d`) to adopt the settings.
- Session cookies now roll with activity inside a bounded lifetime instead of keeping a fixed 7-day expiry from sign-in: the cookie is re-issued on every authenticated response and expires after an idle window (default 24 hours), and a session is destroyed after an absolute 7 days however active it is. Both windows are configurable with `SESSION_IDLE_TIMEOUT_MINUTES` and `SESSION_ABSOLUTE_TIMEOUT_DAYS`; the absolute deadline is stored on the session and a rolling refresh can never extend past it. In production, a request that arrives through the trusted HTTPS proxy (`req.secure` via `trust proxy`/`X-Forwarded-Proto`) upgrades the cookie to `Secure` and a `Secure` cookie is never downgraded; cleartext HTTP deployments keep working without `Secure`, so local/homelab access is not broken. The cookie name stays `connect.sid` so nobody is signed out; a `__Host-` prefix is deliberately deferred because renaming the cookie would invalidate every existing session at once.

## [4.4.6] - 2026-11-26

### Security
- **Security-only container and dependency patch release — no functional changes to the Inboxora application itself.**
- Frontend Docker image (`frontend/Dockerfile`): added `apk upgrade --no-cache` on `nginx:alpine` so base system packages are upgraded at build time, patching `brotli-libs` (`1.2.0-r1` -> `>= 1.2.1-r0`, critical `CVE-2026-111497`) and `libxslt` (`1.1.43-r3` -> `>= 1.1.43-r4`, high `CVE-2026-125350`).
- Backend Docker image (`backend/Dockerfile`, `backend/preview/requirements.txt`): upgraded Python preview dependency `certifi` from `2026.7.22` to `2026.11.20` (`>= 2026.10.18`, critical `GHSA-6q48-6c7w-9gw2`) and added `apk upgrade --no-cache` on `node:22-alpine` so runtime system packages (`libcrypto3`, `libssl3`, `zlib`, etc.) are upgraded at build time.

## [4.4.5] - 2026-11-02

### Fixed
- Draft "versions" still multiplying in the Drafts list on Gmail accounts: Gmail mints draft ids that exceed JavaScript's safe-integer range (63-bit integers, ~9.1e18), so the draft-identity check rejected the id of the very draft it was resuming and every autosave (the composer saves every 15-30 s) created a new provider draft instead of updating the existing one. Draft ids are now carried and compared as strings end-to-end, so an autosave resolves to the draft it is continuing.
- Drafts that could not be deleted: the draft delete route read the uid with `parseInt`, which silently rounds ids beyond the safe-integer range, so the identity of the draft being deleted could never be confirmed and the delete always failed with 409. The route now reads the uid without narrowing its precision.
- Drafts surviving a send composed in the app: the composer did not include the draft identity in the send request, so the server-side draft consumption shipped in 4.4.4 never ran for sends made from the compose dialog - only MCP sends carried the identity. The composer now includes the draft identity on send, scheduled send and merge, so the superseded draft is consumed after delivery.
- Ghost messages that could not be moved, trained as spam or deleted: a message that no longer exists at the provider (already removed server-side) made every Inboxora action on it fail with 409/502 and left the undeletable row in the list. Delete, spam-move and bulk moves now recognise "gone at the provider" as a success case: the provider call confirms the message is gone, the local row is removed, folder counts are adjusted and the client is notified, so the ghost disappears with the action instead of blocking it. A bulk move that meets ghosts reports them as moved rather than failed, so the client no longer restores them into the source list.
- Mover failures conflated with vanished messages: a folder or label that could not be resolved was reported as `RESOURCE_NOT_FOUND` - the same code a missing message returns - so a misconfigured destination could be mistaken for a message gone at the provider. Destination resolution failures now report `DESTINATION_NOT_FOUND`, distinct from the message-gone case the ghost cleanup keys on.

### Security
- Production dependencies patched for advisories published since 4.4.4: backend `body-parser` (DoS via trailing bytes after a compressed request body), `zod` (memory exhaustion while validating oversized constrained collections), `deepmerge` (prototype poisoning of objects returned by `mergeObject`) and `fast-uri` (URI scheme confusion), and frontend `dompurify` (DOMPurify template/hook bypass series, critical).

## [4.4.4] - 2026-10-21

### Fixed
- Draft "versions" multiplying in the Drafts list on Gmail accounts: Gmail mints a new provider message id for every save of a draft, and the local row mirroring the previous id was left in place, so every autosave (the composer saves every 15-30 s) added another visible "version" of the same single Gmail draft. The superseded local row is now removed with the save that replaces it.
- Duplicate drafts leaking at Gmail: the `drafts.list` read the save path uses to resolve a draft id is eventually consistent, so a draft saved moments earlier could be missing from the listing, the save then created a second provider draft while the first survived at Gmail. The lookup is retried before that conclusion is drawn, and a lookup that still missed is retried again after the save so the superseded provider draft is found and removed.
- Drafts surviving the message they became: removal was the client's fire-and-forget delete (a path MCP sends never had), and a draft delete that could not confirm the draft's identity dropped the local row anyway, letting the next sync resurrect the provider draft. A delivered send now consumes the superseded draft server-side (the provider object first, then the local rows); the MCP send tools (`send_email`, replies, forward) accept a `draftMessageId` naming the draft the send replaces and consume it after delivery; and an unconfirmable draft delete retains the local row for the sync to reconcile instead of dropping it.

## [4.4.3] - 2026-10-20

### Fixed
- Horizontal one-finger panning of the pinch-zoomed message view on Android: while zoomed in, a one-finger drag moved the view vertically only, because the mobile swipe surfaces reserve horizontal drags for their JavaScript gestures (inline `touch-action: pan-y pinch-zoom`) and the pane edge swipe-back consumed them with `preventDefault()`. While the visual viewport is zoomed the swipe surfaces now relax to `touch-action: auto !important` and the horizontal gestures (drawer, swipe rows, pane swipe-back, floating-window drag zones) stand down through a shared zoomed-viewport gate, so the compositor pans the zoomed view in both axes with one finger.

## [4.4.2] - 2026-10-20

### Changed
- Pinch zoom is now explicitly enabled in the Android WebView (`android.zoomEnabled` in the Capacitor config). Capacitor disables WebView zoom by default, so on most devices the APK had no pinch zoom at all; the config now makes the intended behaviour explicit on every device.
- New-mail notifications on Android now follow Gmail’s layout: the sender as the title, the subject plus a short preview of the body (a new `snippet` field on the notification API) as the text.

### Fixed
- One-finger panning of a pinch-zoomed message view on Android: the root-level `overscroll-behavior: none` lock (kept for pull-to-refresh and history-swipe protection) stopped WebView builds from handing a one-finger drag over to the zoomed visual viewport, so after pinching the view could only be panned with a two-finger drag. The lock is now released while `visualViewport.scale > 1` and the stylesheet value applies again at rest.
- New-mail notifications delivered by native push or the background reconciliation worker showed a generic hardcoded-English card ("New mail" / "You have new mail.") on phones set to any other language, and dropped the sender and subject the server actually sent: all three Android notification paths now share one text builder with localized (`native_new_mail*`) fallbacks, and the notification API no longer forces English placeholder fallbacks — it returns `null` when the sender or subject is unknown so the device localizes.

## [4.4.1] - 2026-10-20

### Fixed
- Pinch zoom in the message view on Android: the shrink-to-fit pass recomputed its scale whenever a pinch gesture reflowed the WebView layout, scaling the body right back down and silently cancelling the zoom. A viewport that shrank over unchanged content now keeps the fitted state, so the zoomed message pans inside the frame; zooming out, rotating the device or widening the pane re-derives the fit.
## [4.4.0] - 2026-10-19

### Fixed
- Reading light-designed emails in the dark appearance: a message authored for a light page is now re-themed to the dark canvas the way Gmail does - light backgrounds (inline styles, background shorthands, legacy bgcolor attributes and the message's own <style> rules) are mirrored into the dark band and the dark text that would vanish on the new canvas is lifted - instead of keeping glaring white cards. A message that already ships a dark design keeps it, and the light appearance adapts nothing.
- Reading wide fixed-layout emails on phone-sized screens: the message body first reflows (fluid widths, wrapping, narrow-viewport table normalisation) and whatever still overflows is scaled down to the frame width — the Gmail behaviour — instead of leaving a horizontal scrollbar inside the message. Applies to every message view (reading pane, conversation reader, calendar descriptions, HTML attachment previews); document-layout previews such as docx keep their natural width.

## [4.3.8] - 2026-10-19

### Added
- MCP calendar reminder tools: read and change the global reminder defaults, read and change per-calendar reminder defaults (update_calendar; list_calendars now exposes them), read, set and clear per-event reminder overrides, and preview the reminders a device would schedule (list_reminders).

### Fixed
- Reminder fallback for not-yet-materialised events: the on-the-fly projection keyed rows by a column the fallback query never selected, so reminders for freshly created or edited events were missed until the occurrence worker built them.
- Phone-width notification and reminder settings: the calendar reminder lead-time chips wrap instead of shrinking, the lead/mode pair stacks, upcoming reminder rows wrap with a compact date, and delivery-warning rows let their fix buttons flow to the next line.
- Android notification channels exist from boot: the boot receiver creates them before starting the live push service and the reminder sync, so notifications raised before the app is first opened after a reboot post to real channels instead of silently dropping.

## [4.3.7] - 2026-10-19

### Added
- An in-app action that opens the live-push notification channel settings, so the persistent foreground card Android requires can be hidden from the shade while the live socket keeps running.
- Actionable delivery warnings in the Android settings card - battery optimization, a missing exact-alarm permission, a dropped live socket - each with a one-tap fix.
- Delivery-mode overrides in the UI: the calendar resource editor and the per-event reminder field expose notification vs insistent alarm with an inherit default, as a sub-option of the reminder lead time; the instant-notifications settings card no longer references a distributor or a push server URL and reports the built-in live transport instead.

### Changed
- Native push without a distributor: device registrations now use the built-in `live` transport (no endpoint - the app authenticates with its push device token over the WebSocket it keeps open anyway), existing `unifiedpush` registrations are moved by `0172_live_push_transport.sql`, and FCM remains the optional provider transport. The dispatcher reports live deliveries as their own summary counter.
- Android registers with the built-in live transport by default; FCM stays only for builds compiled with their own `google-services.json`, and those builds no longer run the live socket (or its foreground notification) at all.
- Calendar reminder cascade: an explicit per-event override with `enabled = true` now rings even when its calendar - or the global default - is muted, and the delivery mode (notification vs alarm) inherits through the whole cascade (event override, new per-calendar `notify_mode`, global preference; `0173_calendar_notify_mode.sql`); `PATCH /api/calendar/calendars/:id` accepts `notifyMode`.

### Removed
- UnifiedPush support on the server: the `pushConfig` service (`PUSH_BASE_URL`, `PUSH_ALLOW_PRIVATE_ENDPOINTS`), the distributor-endpoint registration guard and its SSRF host validation on `/api/push/devices` are gone - the server never POSTs to a user-supplied push endpoint anymore.
- UnifiedPush on Android: the connector dependency, the distributor discovery/install/help actions and the `InboxoraPushService` receiver are gone - push is built into Inboxora, not installed next to it.
- The ntfy side of the deployment: the compose `ntfy` service and its volume, the nginx `/push`, `/up…` and `/v1/` routes, `PUSH_BASE_URL`, `PUSH_ALLOW_PRIVATE_ENDPOINTS`, `NTFY_*`, the `docker-compose.external-ntfy.yml` override and the push-stack CI workflow (planner contract updated accordingly).

### Fixed
- Live push behind the bundled nginx: the Android live push WebSocket (`/api/push/native/ws`) rode under the standard `/api/` proxy, which drops the upgrade headers and closes idle sockets after 60 s - the live push foreground service could never connect through the bundled reverse proxy. The bundled config and the native-install contrib template now route it as an exact-match location with WebSocket upgrade and a 24 h read timeout; a proxy in front of Inboxora must pass WebSocket upgrades for that path too.

See [Release notes 4.3.7](wiki/Release-notes-4.3.7.md) for user-facing details and upgrade guidance.

## [4.3.6] - 2026-10-19

### Added
- Native live push for the Android app: an always-on WebSocket foreground service (`specialUse`) that authenticates with the push device token, receives new-mail, flag and mail-state events directly, posts notifications with the existing reply/delete/star actions, and cancels a notification as soon as its message is read on any device; UnifiedPush and FCM remain fallback transports.
- Calendar reminders with a server-side lead-time cascade (global defaults, per-calendar enable/lead-time, per-event override; additive migration `0171_calendar_reminder_settings.sql`), a device `GET /api/push/native/reminders` schedule endpoint, and an Android AlarmManager scheduler that posts regular reminders or insistent full-screen alarms via `setAlarmClock`, with an exact-alarm permission deep-link when denied.
- Reminder settings in the UI: global defaults with a 48-hour upcoming preview in the notifications panel, per-calendar reminder switches in the calendar resource editor, and per-event overrides in the event dialog, translated in all nine languages.
- `POST /api/push/native/read-check` so the live service reconciles posted notifications against the server and cancels the ones no longer unread.

### Changed
- The WebSocket server accepts device-token authentication (`Authorization: Bearer mf_push_…`); device sockets bypass the WebView screen-lock rule because native notifications are safe on the lock screen.
- Reading a message on any device now also dismisses its native Android notification through the JS bridge.

### Fixed
- Complete the `UpcomingReminder` fixture in the push device route test so `npm run typecheck` verifies the reminder schedule response shape.

See [Release notes 4.3.6](wiki/Release-notes-4.3.6.md) for user-facing details and upgrade guidance.

## [4.3.5] - 2026-10-18

### Fixed
- Emit the canonical new-mail notification event for Microsoft Graph and Gmail API syncs (incremental INBOX deltas only), so Web Push for the PWA, the unread badge and native Android push now fire for native-transport accounts instead of IMAP accounts only.
- Enqueue a durable removal candidate when Microsoft Graph confirms a message is gone (404 on a flag write or a body read), so a ghost message no longer lingers unread and unflaggable in the message list; the existing reconciliation verifies and deletes the row.
- Fix the Android top bar rendering below the status bar: remove the redundant manual window-insets padding and the theme fitsSystemWindows handling added in 4.3.3 and let Capacitor's native system-bar handling own the insets edge-to-edge, matching the PWA.
- Fix attachment downloads in the Android app: server URLs (single files, the zip) go through the system DownloadManager with the session cookie and CSRF header, and blobs the app already holds (archive entries, exports) stream back in base64 chunks into Downloads/Inboxora; the previously silent download button now works.

See [Release notes 4.3.5](wiki/Release-notes-4.3.5.md) for user-facing details and upgrade guidance.

## [4.3.4] - 2026-10-14

### Added
- Add additive migration `0170_expose_external_collections_over_dav.sql` to expose existing external calendars, address books, and integration collection links over CalDAV and CardDAV by setting `dav_mode` from `off` to `read_write`.
- Expose external calendars and address books (including Google, Microsoft 365, and external CalDAV/CardDAV sources) over Inboxora CalDAV and CardDAV server endpoints.
- Allow updating CalDAV and CardDAV sharing mode (`dav_mode`: `off`, `read_only`, `read_write`) for external calendars and address books in settings.

### Changed
- Default newly synchronized external Google, Microsoft Graph, and remote CalDAV/CardDAV collections to `dav_mode = 'read_write'`, making them immediately discoverable and readable via personal CalDAV/CardDAV client setups.
- Sync `dav_mode` updates on external calendars and address books to their underlying `integration_collections` rows.

See [Release notes 4.3.4](wiki/Release-notes-4.3.4.md) for user-facing details and upgrade guidance.

## [4.3.3] - 2026-10-08

### Changed
- Fall back CSS safe-area variables `--sat`, `--sab`, `--sal`, and `--sar` to Capacitor-injected custom properties (`--safe-area-inset-*`) with native `env()` fallback for consistent safe-area handling across native and mobile web environments.
- Configure Capacitor `SystemBars.insetsHandling` to `native` to handle system bars and gesture navigation natively without zeroing out view padding.

### Fixed
- Restore status bar and display cutout spacing on Android 15+ by applying window insets padding to the application content view in `MainActivity`, preventing top bar controls from being obscured behind system clock and battery icons.
- Ensure `MobileTopBar` top padding and mobile content container respect safe-area top inset when navigation is at the top or bottom of the screen.

See [Release notes 4.3.3](wiki/Release-notes-4.3.3.md) for user-facing details and upgrade guidance.

## [4.3.2] - 2026-10-08

### Added
- Add additive migration `0169_deduplicate_conversation_ingest_failures.sql` to resolve historical active ingest failure records for messages already successfully ingested into conversations, deduplicate any redundant active unresolved entries, and create a partial index on unresolved ingest failure lookups.

### Changed
- Clarify storage maintenance delta reporting by exposing positive `database_delta_bytes` from baseline and `database_delta_since_sweep_bytes` from sweep completion alongside backward-compatible `database_change_bytes`, and add heap, index, TOAST and retry queue size breakdown in `--summary`.

### Fixed
- Deduplicate active conversation ingest failure records per user, message row, and operation with exponential backoff rather than inserting repeated unresolved failure rows upon every failed attempt (#16).
- Automatically resolve all active ingest failure records for a message upon successful conversation copy persistence and retry processing (#16).
- Prune exhausted conversation ingest failure records exceeding retry limits during operational maintenance sweeps (#16).

See [Release notes 4.3.2](wiki/Release-notes-4.3.2.md) for user-facing details and upgrade guidance.

## [4.3.1] - 2026-10-04

### Changed
- Pull-request CI now plans validation by changed area, so documentation-only and narrowly scoped changes skip unrelated browser, PostgreSQL and runtime suites while required final gates remain explicit.

### Fixed
- Expanded thread lists render one row per logical message instead of showing the same mail twice when a provider exposes multiple physical folder copies. Physical copies remain distinct for synchronization and mail actions.
- Treat Gmail `mail_label` discovery as mail capability when enabling native push connections, matching Graph `mail_folder` handling.
- Isolate native push fan-out per device so an unexpected dispatcher failure cannot stop delivery attempts for the remaining registered devices.
- Ignore XML attributes while deriving CardDAV privilege names, preserving correct read/write capability detection for servers that annotate privilege elements.
- Restore sender-created scroll-container styles when the div message renderer resizes content, avoiding sticky quote/layout state in the reading pane.
- Stop retro theme fonts from leaking into normal themes when the theme name collides with inherited object properties.

See [Release notes 4.3.1](wiki/Release-notes-4.3.1.md) for user-facing details and upgrade guidance.

## [4.3.0] - 2026-10-03

### Added
- **Per-alias default CC/BCC (#6).** Sender aliases can optionally override the account-level default CC and BCC lists. Aliases inherit the account settings until the override is enabled; an explicitly empty alias field disables that recipient type for the alias. Switching sender identities replaces only untouched automatic recipients and keeps manual recipient edits. Migration `0168_alias_default_recipients.sql` adds nullable, bounded alias overrides after `0167_mcp_authorization.sql`; update backend and frontend together.
- Native MCP endpoint with OAuth/PKCE, revocable personal tokens, per-client resource permissions and approval-bound operation receipts.
- Email, draft, attachment, calendar, availability and contact tools, with localized settings and approval screens for every user. Mail approvals now use a real Inboxora message preview and allow human edits to recipients, subject, body and signature before sending.
- Composer attachment previews and archive folder browsing with list/thumbnail views.
- PDF signature details and current-time integrity, certificate-chain and revocation checks, with distinct valid/invalid/unavailable indicators.
- Optional private ClamAV container and a fail-closed preview gate; warned downloads remain available without changing original bytes.
- Bounded 7z, RAR4/RAR5, TAR, GZIP, BZIP2, XZ and Zstandard readers alongside ZIP.
- Composer file drop, sender-size checks and a configurable large-attachment warning in Appearance.
- In-app attachment previews with a shared full-screen reader, separate downloads, lazy image thumbnails, an image gallery, and desktop floating windows.
- Interactive PDF reading with lazy pages, search, selection, page navigation, outline, thumbnails, zoom, rotation, complete-document printing, local password prompts and signature details.
- DOCX, XLSX/XLS/ODS, Markdown/Mermaid, JSON/JSONC, XML, CSV/TSV, text, ZIP, media, HTML/EML and selectable calendar/contact-card previews. Supported encrypted Office files unlock through a stateless server worker.

### Changed
- Replace several N+1 database paths with bounded bulk operations for scheduled-mail recipients, physical message moves, conversation evidence, archive updates, rich-contact backfill, unresolved references and IMAP thread matching.
- MCP mail approval now reuses the normal composer attachment chips/preview, rich-text toolbar, inline images and signature surface; users can add/remove/preview files before Approve or Deny, and either final action returns to the previous tab.
- Group AI settings under a new **AI Features** tab with horizontal **AI Assistant**, **AI Actions** and **External AI integrations (MCP)** subtabs; MCP uses the same settings hierarchy and spacing as the rest of Inboxora.
- Existing MCP connections expose their live scope/resource checkboxes for review and editing. Permission changes apply immediately and cancel pending approvals prepared under the previous permissions.
- MCP mail approval now reuses the composer recipient chips and signature surface, keeps the signature inline below the message body, and no longer requires a redundant “reviewed” checkbox before Approve/Reject.
- PDF opens at 100%; compact icon toolbars combine filename/download actions and adapt search to desktop and mobile.
- Floating previews can return to fullscreen, and PDF/images can open in a private native-browser viewer.

### Fixed
- Restore Google AI-provider compatibility by omitting the unsupported `think` field.
- Distinguish ordinary provider search pagination from genuine coverage failures so a normal next page does not trigger the incomplete-results banner.
- Use the RFC dynamic-client default (`client_secret_basic`) when an MCP client omits `token_endpoint_auth_method`.
- Skip IMAP `\Noselect` containers during server-side search and preserve quoted search tokens as literal phrases instead of parsing them as operators/exclusions.
- Reuse locally synchronized Gmail search hits and hydrate only missing provider messages, reducing default remote search work from roughly 200 hits to the requested page plus one.
- Keep the HTTP reverse-proxy listener private by default and refuse MCP/OAuth credentials on that hop unless a TLS proxy forwards `X-Forwarded-Proto: https`.
- Stabilize the shared compose signature ref so rerenders cannot replace in-progress signature edits.
- Support OAuth HTTP Basic client credentials as well as public and form-post clients, rejecting mixed credentials and mismatched registered methods.
- Search cached and provider-held email across Gmail, Microsoft Graph and IMAP; handle literal phrases, recipients, dates and Gmail label scopes, automatically continue retryable provider searches instead of showing a false empty state, and prioritize broad IMAP `\All` mailboxes where available.
- Preserve attachment bytes, priority and reply identity when creating or replacing drafts through MCP; freeze the sanitized sender signature and allow an AI-supplied per-message signature override or explicit suppression.
- Bound remote search waiting across all accounts to eight seconds and report partial coverage.
- Fix research fetch continuation offsets, event text matching, forwarded MIME parameters and MCP concurrency cleanup after initialization errors.
- Require positive move/unsubscribe confirmation, authorize mapped spam destinations, and return OAuth reauthorization errors for revoked grants.
- Route MCP through the restart-safe Nginx upstream and clean up expired MCP payloads without replaying uncertain writes. Browser approval now executes the exact frozen operation immediately and returns to the previous tab on successful completion; the client only reads the receipt afterwards.
- Return empty PDF signature fields without loading trust lists; retry failed trust-list refreshes with bounded backoff instead of waiting six hours after a cold-start outage.
- Validate PDF certificate paths against authenticated EU Trusted Lists instead of the TLS root store. Refresh signed lists automatically, show the verified path and distinguish missing revocation evidence from missing trust or an absent timestamp.
- Preserve signature metadata line breaks; keep PDF search text readable and allow typed zoom percentages.
- Correct preview-window action order and the mobile Send arrow. Repair content-menu copy, search, selection and conversation actions.
- Keep plain-text BZh/ustar content in its declared viewer instead of misclassifying it as an archive.
- Restore Mermaid node text, bidirectional image rotation and DOCX page sections/backgrounds; remove the mobile preview side gap.
- Separate Gmail's 35-MiB raw-message limit from its 25-MiB attachment budget, discover SMTP SIZE and pass the exact MIME size to SMTP.
- Keep attachment previews touch-first on landscape phones, preserve Back navigation through rotation and update download progress in every active preview.
- Reject malformed EML part indexes, bound MIME attachment counts and decoded bytes during streaming, and report worker memory exhaustion as a resource limit.

### Security
- Bound IMAP attachment reads before buffering, preserve original text encodings, and enforce actual-byte aggregate ZIP limits across providers.
- Update sanitization, routing, IP classification and request-parser dependencies to patched releases; React Router moves to 7.18.4.
- Verify attachment ownership before retrieval, preserve session/revision boundaries, share known scan warnings across download actions and keep native-browser blobs session-scoped.
- Isolate native archive parsing with a syscall allow-list and bounded subprocesses; restrict certificate lookups to public pinned addresses without redirects, cookies or inherited application secrets.
- Session- and queue-revision-scoped attachment caching; passive document frames, local workers, archive/image/workbook limits, bounded processing, rate-limited password attempts and unbuffered processing routes. Unsupported formats remain downloadable.

See [Release notes 4.3.0](wiki/Release-notes-4.3.0.md) for user-facing details, upgrade requirements, format limitations and proxy requirements.

## [4.2.0] - 2026-09-30

### Added
- Unified DAV accounts in General → Accounts, with read-only CalDAV/CardDAV discovery, independent service switches and lossless migration of existing sources.
- Account editor tabs for folder mappings, aliases and diagnostics; diagnostics show index progress, message/folder counts and the last successful folder synchronization.
- Desktop calendar agenda visibility control and a saved invitation sender choice covering SMTP, Gmail API, Microsoft Graph and owned aliases.

- Mail merge sends one independently queued message per unique To, Cc or Bcc recipient. Each delivery addresses only its recipient in To; the composer confirms the recipient count before dispatch.
- Mail merge freezes forwarded attachment bytes, signature and sender across recipient copies, and warning dialogs preserve the confirmed merge or schedule action during keyboard input.
- Send has an adjacent menu for Schedule send and Send mail merge on desktop and mobile, with a styled confirmation showing the unique recipient count. Short landscape windows keep a usable compose body without hiding Send.
- Undo Send with a per-user, server-saved delay of 0–60 seconds (disabled by default), a persistent countdown, and recovery of queued messages after a client reload.
- Schedule Send uses styled date/time controls and the browser’s time zone, without a manual IANA field. Reopening in another zone changes only the presentation until confirmed. Invalid or ambiguous daylight-saving local times are rejected rather than silently shifted.
- A durable PostgreSQL send queue shared by SMTP, Gmail API and Microsoft Graph. Frozen attachment bytes and signatures survive client closure; optimistic edits and idempotent receipts protect against duplicate submissions after lost responses. Paused edits autosave without sending or blocking typing; interrupted acknowledgements replay the exact saved snapshot before a new revision can be submitted. Explicit Save continues with the latest edits after reconciliation instead of only acknowledging the earlier autosave. Graceful shutdown resumes a claimed message only when the final delivery gate proves no transport submission occurred. Worker receipt keys cannot be supplied to the public Send endpoint. Unknown delivery outcomes are never retried automatically; confirmed partial deliveries retain only rejected recipients for deliberate editing/retry.


- **Default CC/BCC recipients (#6).** Account settings persist optional recipient lists shared by the primary sender and its aliases. Both fields appear directly below the signature editor in the same General tab. The composer shows removable recipients on new messages, replies and forwards, avoids automatic duplicates, and replaces only untouched defaults when switching accounts. Reopened drafts and same-account alias changes preserve recipient edits; recipients are never silently added at send time. Long recipient lists scroll without hiding the editor or Send controls, including landscape screens. Startup compose actions and mailto links wait for account preferences before opening. Recipient and sender editing is locked while sending so delayed responses cannot overwrite later recipient edits. After confirmed partial delivery, the retained editor treats rejected recipients as explicit retry targets; account, alias and reply-mode changes cannot replace them or add new automatic recipients. Apply `0151_account_default_recipients.sql` after `0150_account_default_sender.sql` before starting the updated backend. Existing accounts start with empty lists.

- **Account sender defaults (#9).** Sender addresses lists the protected primary mailbox identity alongside configured aliases and stores one default sender per account. New messages and forwards use that default; explicit choices and saved drafts retain their identity. Replies/Reply All prefer specific configured delivery aliases, then To/Cc identities, including the primary address. A final primary-mailbox delivery header cannot hide the originally contacted alias. Deleting the default alias restores the primary default; a removed explicit draft/sender alias still requires manual reselection instead of silently changing From. Provider send-as permissions remain required.
- **Mixed recipient metadata:** sender selection and Reply All self-exclusion now share normalized `email` → `address` fallback, so an empty or invalid `email` field cannot hide a valid alias or copy a catch-all recipient back to itself.
- **Upgrade order:** apply `0150_account_default_sender.sql` after `0149_body_cache_retention.sql` and before starting the updated backend. Existing accounts keep their primary default; the migration scopes the optional alias reference to its account and clears it on alias deletion. No new environment setting is required. See [4.2.0 release notes](wiki/Release-notes-4.2.0.md).

### Changed
- Avoid duplicate push/PR CI for the same dev revision and omit runtime/browser/database work for documentation-only changes while still validating documentation. Split the unchanged browser matrix into four isolated shards and PostgreSQL migration/regression/scale checks into three jobs; keep explicit final gates and reviewed visual thresholds.
- Build both release-image architectures on native runners, verify immutable versioned manifests before promoting `latest`, and keep app releases as drafts until their signed artifacts are checked. Release tags are created only from merged main with matching application versions.
- Publish 4.2.0 documentation with a shorter README and a Wiki Archive for all older release notes, preserving existing page addresses.
- Group Accounts, Calendars and Contacts under General. Move calendar appearance into Appearance, and edit calendars/address books inline with separate row-level delete actions.
- Align Rules and Antispam with shared, theme-aware settings controls; keep folder-mapping drafts when switching account tabs.
- Localize native server setup, menus, notification actions and Compose/Calendar/Contacts shortcuts in all nine languages, following the language selected in Inboxora.

- Scheduled now shares inbox list, reader and attachment components instead of a separate queue design. Shared message headers wrap correctly in narrow reading panes. Explicit cancellation removes the entry immediately while retaining its duplicate-prevention receipt.
- Editing keeps delivery paused beyond its original deadline, including autosaves and restarts; only Send or Schedule send resumes it. Future-time validation is enforced in the dialog and backend.
- Scheduled is a regular sidebar destination, with a list and safe read-only preview on desktop and list/detail steps on mobile. Previewing never pauses delivery; explicit Edit retains reply identity, sender, signature and attachments. Available reply context and Sent copies are resolved by owned message identifiers, not subjects.
- Sent results remain until their status is visible in the active queue. The server stores that acknowledgement separately from delivery state; the result stays for the current visit and disappears on the next. Background polling, hidden/offscreen rows and failed acknowledgements cannot silently discard results. Older unseen results remain paginated beyond seven days; Sent-folder mail and duplicate-prevention receipts are untouched.
- Undo Send settings use the same styled selection control as mail sync frequency, with 0, 15, 30 and 60 second choices. Previously saved whole-second values remain valid until changed.
- The queue requires migrations `0150`–`0155`; 4.2.0 requires the complete chain through `0166_native_account_stale_imap_error.sql` before the updated backend handles requests. After queue/dismissal migrations `0152`–`0153`, `0154` adds duplicate-safe merge receipts and `0155` adds viewed-status storage and small sent headers, not another message archive. Normal startup applies pending migrations; earlier migrations are unchanged. Update backend and frontend together. No new configuration or provider permissions are required.
- Scheduled delivery requires the backend, PostgreSQL, Redis and sending provider to be available at the due time. After downtime, pending messages resume when the backend returns. Confirmed sent/cancelled queue payloads are purged. Uncertain entries can be explicitly dismissed to purge their queued payload/provider result and free an active slot, without recalling or retrying mail. Pending, paused, failed and partial payloads remain available to their owner. See the 4.2.0 release notes for recovery and acceptance guidance.

### Fixed
- Preserve repository LF line endings on native build runners so Windows does not report unchanged generated translations as stale. A corrected build workflow can rebuild the immutable release tag without moving the tag or changing application source.
- **Native account status after migration.** Stop delayed IMAP connects/reconnects from resolving a removed host or recording errors after a Gmail API/Graph cutover. Recheck tenant and transport generation around connection setup and status writes, close obsolete handshakes, and clear the retired IMAP status on a successful switch. Migration `0166_native_account_stale_imap_error.sql` follows 0165 and removes only the known native-account “Host must be a string” artifact; provider authentication/sync diagnostics and data remain unchanged.
- **Large-account header repair (#16).** Scan bounded immutable account/UUID pages instead of searching all remaining header payloads; preserve existing UUID checkpoints and avoid daily rescans of completed accounts. Keep a 50-header/32 MiB repair budget per batch, report scan progress and failure stage, and add concurrent index migration `0165_header_repair_scan_index.sql` after 0164. No automatic full table rewrite or mail deletion.

- Preserve recent calendar agenda/sender choices during preference hydration, and keep manual navigation ahead of delayed notification lookups.
- Report failed or incomplete IMAP reindexing without a false completion timestamp; keep diagnostics usable after account/session changes and retain client errors for unavailable invitation aliases. Failed folder-count or synchronization-timestamp writes also prevent a success result.
- Isolate DAV startup migration failures per user; apply late native language/theme responses once, update Android shortcuts off the UI thread, and retain visible keyboard focus in inline settings editors.
- Save the default calendar invitation sender and alias instead of silently discarding the preference; route API-only invitations and reindex requests through their native provider transport.
- Open the exact incoming or scheduled message from its notification, including scheduled entries outside the loaded page. Use an application confirmation dialog for removing scheduled mail and an outlined Refresh button.
- Keep resource editors within the settings viewport, preserve DAV source pauses during metadata edits, and place mobile contact settings beside the address-book picker.


- Restore provider calendars and contact folders that reappear in a newer complete discovery, without resurrecting confirmed deletions or overriding disabled subscriptions. Migration `0161_collection_rediscovery.sql` follows 0160.
- Handle Gmail messages without labels and isolate failed visibility readbacks; batch ready read changes and bound collection capability checks.
- Keep physical-copy selection and unread evidence authoritative in the reader; preserve scroll position while message frames resize.
- Read/unread and star changes use one durable, generation-checked queue for IMAP, Gmail API and Microsoft Graph. Pre-dispatch token/connection failures remain retryable; uncertain writes are read back instead of replayed. Restart recovery works without a persistent IMAP connection.
- Bulk flag actions persist the entire batch before contacting providers and report confirmed, pending and failed items separately. Newer clicks are protected; Gmail flag labels, folder badges and physical copies are reconciled from provider evidence.
- Cursor-independent readback repairs flags skipped by local-change protection, including older IMAP UIDs and empty native deltas. Upgrade recovery observes existing discrepancies without reapplying historical read/star intentions.
- Thread lists, conversation previews/readers, unread filters and category counts retain distinct physical copies while excluding verified compatibility aliases. Real empty provider messages remain visible. Visibility recovery checks provider identity and concurrent deletion/move evidence.
- CardDAV merge/skip duplicate policies preserve surviving contacts when their former owning book disappears, without waiting for a second sync.
- Complete native-calendar and Microsoft/CardDAV address-book discovery retires vanished local projections. Partial responses, changed credentials, revoked access and late sync pages cannot authorize cleanup; CalDAV verifies the exact missing collection.
- Collection settings support provider-side removal of eligible secondary Microsoft address books, owned secondary calendars and writable DAV collections. Capability checks, typed confirmation and durable receipts protect primary/shared resources and prevent a repeated uncertain DELETE. Mobile calendar settings close the navigation overlay correctly.
- Preserve in-flight read and star state when the conversation-only reader refreshes, while allowing a later authoritative readback to settle unknown results.
- Speed up Gmail and unified inbox lists by replacing correlated label lookups with a scoped account/message membership set. Keep exact folder, thread, unread and category counts without changing PostgreSQL planner settings.
- Preserve Reply-To through both readers and accept provider `address` fields when building replies. Pass structured MIME addresses to the renderer so punctuation or address-like display names cannot redirect Gmail recipients.
- Keep Gmail history and initial imports moving when a referenced thread has already been deleted. Preserve local copies without deletion evidence, fence history deletions to the active worker, derive label badges from visible mail instead of missing count fields, and retain archived copies when their label disappears.
- Never widen an unavailable account request to other inboxes. Fence list/search responses, rollbacks and reader resolution to the current account/navigation so delayed replies cannot appear in another tab or trigger accidental reads.
- Show native mail diagnostics from one current provider snapshot, including its real last successful mail sync and current error, rather than legacy IMAP metadata or calendar/contact success.
- Prevent a failed Graph visibility candidate from blocking mailbox sync. Preserve confirmed calendar deletion fences after prior discovery retirement and validate DAV deletion response identity.
- Apply `0156_mail_flag_state.sql`, `0158_native_collection_retirement.sql`, `0159_dav_collection_lifecycle.sql`, `0160_mail_flag_upgrade_readback.sql` and `0161_collection_rediscovery.sql` in normal migration order after `0155`, before serving requests. Update backend and frontend together; no new environment variables.
- Opening a queued reply no longer steals focus from an already selected subject or recipient field when the rich-text editor finishes initializing.
- Mail merge now accepts the same transport-aware JSON request window as normal and scheduled sending instead of the global 1 MB cap. Per-account attachment and message limits still apply; a live API regression checks attachment parsing without dispatching mail.
- The PostgreSQL CardDAV contact-preservation fixture now mocks privilege discovery and rejects unexpected DNS/HTTP access, removing network-dependent CI timeouts without relaxing its data-safety assertions. Application behavior is unchanged.

### Security

- Update Nodemailer to 10.0.13 and the existing brace-expansion override to 5.0.12 after the dependency audit reported high-severity advisories. Use Nodemailer's explicit SMTP result/options types; Node 20+ is supported by the existing Node 22 build. Keep the high-severity audit gate and all TLS, endpoint-validation and send-idempotency policies unchanged.


- Update the backend HTTP client to `undici` 6.29.0, covering GHSA-rfgv-xxqx-mfg5 and related upstream fixes. Keep the existing high-severity dependency-audit gate enabled; no HTTP/provider policy changes.

## [4.1.2] - 2026-09-28

### Changed

- **Global data-retention controls.** Administration → Performance now exposes body-cache expiry (default 30 days, 0 means unlimited), DAV history age/count, authentication logs, conversation audit, resolved ingestion errors and completed internal-outbox payload age. Changes are validated atomically and apply to new background batches without restarting.
- **Idle mail body expiry, not mail deletion.** Cached text/HTML and embedded images can expire after the last opening/cache fill; message rows, snippets, headers, attachment metadata and remote mail remain. Reopening refetches content, including through native Gmail/Graph. Drafts, uncertain/local-only sources and pending work are protected. Existing caches get an upgrade grace period. Local body search cannot search an evicted body until it is fetched again. Unrelated durable send receipts do not block all of a user’s caches and remain untouched.

- **Bounded visible-body warming for IMAP, Gmail API and Microsoft Graph.** Administrators can set a 0–100-message visible prefetch window in Settings → Administration → Performance (default 25; 0 disables it), applied to new batches without restart. The first configured number of messages in a visible folder view can be warmed under a shared concurrency/cache-size/cooldown policy. Full historical IMAP body prefetch and historical snippet scanning are no longer defaults. Foreground reading, rules, drafts and existing cached bodies remain intact; IMAP body rules explicitly hydrate required uncached content rather than depending on speculative prefetch; provider throttling exceptions remain enforced. Graph reader completeness is tracked separately from rule-only text extraction.

### Fixed

- **Microsoft legacy-alias read consistency.** Mail lists, thread expansion, inbox/category unread counts and diagnostics now use the native physical message behind a verified current Graph compatibility binding. Stale legacy IMAP flags can no longer leave four phantom unread entries beside 17 read messages or make the unread filter and expansion choose different copies. Old rows/UUID links remain intact; unverified or stale bindings retain their recovery rows.


- **Single-message read state in expanded threads.** Opening or individually marking a child no longer sends a whole-thread aggregate override. Reading the last unread child updates its parent immediately, including with the unread filter active; singleton badges and partial expansions keep their correct unread totals.
- **Warm navigation under real refresh traffic.** Bulk-read socket notifications now carry their account scope, and offscreen flags, reader writes and reader count refreshes preserve unrelated account snapshots. Wake/online and periodic freshness checks revalidate without discarding bounded snapshots merely because a check was requested. Snapshots survive up to five minutes of reading, but navigation still revalidates immediately. Concrete mutations, unknown change scope, lock and session changes still invalidate normally.


- **Responsive account navigation.** Recently visited account and unified-inbox first pages render from bounded, session-only memory snapshots while fresh data loads in the background. Superseded list requests are aborted, and mutations, account changes, live invalidations, logout and lock invalidate snapshots. Cold views still wait for their own data; another account's rows are never used as a placeholder. Known-scope read and local mutations invalidate only affected accounts plus the unified view, retaining unrelated snapshots and in-flight revalidations. Scoped cache fences run both before a write and after it settles, preventing overlapping reads from preserving pre-write flags.
- **Bounded thread reconciliation.** Expanded membership is checked once per actual server list snapshot rather than per changed row object, avoiding redundant requests after count corrections. List responses racing a whole-thread read are fenced and reconciled without adding a fetch to steady-state actions. Explicit read intents survive account navigation without restoring the old expansion, and failed no-op reads retain their original state.

- **Final VACUUM re-arming.** Later header-repair batches now clear an earlier VACUUM completion marker and schedule the final reuse pass immediately, preventing a completed-but-still-needed maintenance task from holding the initial sweep open.
- **Thread membership and read-state consistency.** A refreshed mailbox row can no longer retain an obsolete expansion (for example, 14 cached children when the server lists 17). Explicit whole-thread read/unread actions resolve current membership, update a replacement representative, and discard superseded expansion responses. This fixes stale-cache omissions, not a 14/17-message display limit; no additional database migration is needed.

- **Automatic storage repair (#16).** A resumable, single-flight background worker repairs byte-expanded IMAP headers in small transactions and records measured before/current database sizes and logical header savings. It also releases retired DAV journal files without a full rewrite of message tables. Normal VACUUM makes repaired header space reusable; no automatic `VACUUM FULL` or mail/body deletion is performed.
- **Calendar and contact sync journal growth.** CalDAV/CardDAV journals store only the latest metadata/tombstone per resource, not full copies of every iCalendar/vCard. Unchanged ICS/CardDAV/Google/Graph projections skip row rewrites; stable provider timestamps and exact replay handling avoid artificial ETag changes. Retention keeps at most 30 days/10,000 latest change entries per collection between cleanup passes, with atomic token-floor advancement and snapshot-consistent DAV reports.
- **Operational history retention.** Background cleanup bounds each deletion batch; expired authentication/rebuild audit and resolved conversation failures are retired. Completed domain-outbox payloads are cleared while durable deduplication identities, pending/uncertain writes, provider receipts and spam-training examples remain protected. Both standard Compose distributions rotate container logs.
- **Desktop overlay sizing.** The drag strip and scaled mail viewport follow live window-controls-overlay height changes without a window resize.
- **Repair isolation and scale gates.** Locked/slow accounts and retired journals back off independently; privacy-log retention remains active while data maintenance is paused. DAV full sync returns separate resource rows rather than one oversized aggregate. VACUUM uses a maintenance timeout and hourly failure backoff. Native AMD64/ARM64 builds must both pass before shared `dev` image tags change.
- **Upgrade order:** apply `0146_bounded_dav_sync_storage.sql`, `0147_mail_prefetch_backoff.sql`, then `0148_graph_reader_body_completeness.sql` and `0149_body_cache_retention.sql` through normal startup. Replace all old backend workers together; pre-upgrade DAV tokens require one full resync. Back up first. The 4.1.2 release was accepted on the development image before publication.

## [4.1.1] - 2026-09-25

### Fixed

- **Live mail updates without page reload.** Native Graph and Gmail synchronization now emits owner-scoped, coalesced post-commit invalidations; open clients reconcile lists, label membership and counters without F5. Import/replay updates do not replay new-mail alerts.
- **Freshness recovery with a healthy WebSocket.** Visible clients also reconcile local API data when mail events are missed, and serialize bursts without resetting the current view. This does not reset provider cursors or increase provider polling.
- **Consistent unread indicators.** Browser titles and supported PWA badges follow the unread inbox scope, including Gmail label membership and archive exclusion. Lock/logout clear indicators; badge failures do not block mail updates. Delayed Web Push payload counts no longer overwrite current server counts.
- **Legacy CardDAV, CalDAV and ICS sources can be removed locally.** Orphaned source projections left by older connection models can now be forgotten from Contacts and Calendar settings without contacting the unavailable remote server. Current DAV sources, native Google/Microsoft projections and local Inboxora resources remain protected and continue using their existing lifecycle paths. CardDAV cleanup preserves books owned directly or through collection links by a current integration, and removes orphaned books and their legacy connection in one transaction.
- **Graph bulk moves report unprojected items.** The response includes failed message IDs when a provider move cannot be projected locally, while confirmed items remain in `moved`.
- **Graph accepts hydrated items with empty display metadata.** Blank subject, preview or RFC Message-ID values no longer block a sync page; physical-identity and folder checks remain enforced.
- **Graph delta updates preserve omitted envelope fields.** Read/star changes do not erase the subject, RFC Message-ID, recipients, dates or preview, and do not rerun arrival rules.
- **Graph moves preserve physical identity.** Provider-confirmed moves are projected atomically and replayed source pages are checked; spam/ham updates the canonical row and refreshes both folders. RFC Message-ID equality is not used to merge provider copies.
- **Required migration order:** apply the complete chain through `0145_graph_consistency.sql` before starting this build. `0141` adds list indexes, `0142` adds removal candidates, `0143` repairs index state, `0144` normalizes historical identities and `0145` aligns Unicode whitespace, repairs snooze references and records confirmed Graph moves. Previously applied migrations are unchanged.

- **Microsoft Graph rebuilt baselines no longer delete mail by omission.** Inboxora now removes a provider-backed message only when Graph delta explicitly reports an `@removed` event. Rebuilding an expired or reset delta cursor can no longer make a newly delivered or otherwise valid message disappear from the local mailbox.
- **Microsoft Graph push is bootstrapped for existing native mailboxes.** Enabling `PROVIDER_PUSH_ENABLED` no longer leaves accounts connected before that setting was enabled on polling only; the renewal sweep creates the missing mail subscription and polling remains the fallback.
- **Microsoft Graph attachment metadata no longer fails on `contentId`.** Attachment listing no longer selects the derived `fileAttachment.contentId` field from the base `attachment` type, avoiding Graph's OData select error while retaining inline-CID metadata from the normal attachment response.
- **Threaded mail lists preserve unthreaded messages.** Rows without a non-empty `thread_key` now fall back to `thread_id`, then to a physical-message identity, so independent messages are not grouped together or hidden. Thread pagination, totals, deduplication and expansion use the same identity.
- **Microsoft Graph mail reads and mutations preserve immutable IDs.** Body, headers, attachment metadata/downloads, inline images, ZIP downloads, read/star, move, delete, spam/ham, snooze and bulk operations use `Prefer: IdType="ImmutableId"` whenever the connection has immutable IDs enabled.
- **Microsoft Graph historical mail delta synchronization.** Reconnecting a previously disconnected Microsoft integration resets mail delta cursors and checkpoints to guarantee a full historical baseline, while ordinary token/consent refresh on an active connection keeps incremental state. Delta requests specify page sizes via `Prefer: odata.maxpagesize=200` without passing `$top` query limits, and opaque next and delta links are strictly preserved.

## [4.1.0] - 2026-09-25

### Added
- **Account/settings presentation correction.** Calendar and contact account details replace their overview; grouped display selection, scoped navigation and calendar color preview use the v2/v3 layouts. Contact display preferences are user-scoped and durable, including an empty selection. Calendar overrides are applied to calendar lists, projected/materialized events and contact-date events. System labels use the selected UI language, with new strings in all nine catalogs. This correction reuses migration `0138_calendar_color_overrides.sql` after `0137`; it introduces no new migration or provider permission. Full application quality gates and visual acceptance must be rerun after integration; the supplied component/helper tests do not replace them.
- **Settings and calendar/contact panels now follow the v2/v3 production flow.** Account cards transition to scoped details, Contacts supports grouped multi-book selection with an explicit empty set, and Calendar supports grouped visibility plus per-user color presentation overrides. Migration `0138_calendar_color_overrides.sql` adds the additive override column and must run after `0137_calendar_collection_projection_receipts.sql` before enabling the palette. Provider-backed contact imports are rejected unless the target is a local book.
- **Native inbox rules now defer safely when a newly ingested Gmail or Microsoft message lacks body or header data.**
  Migration `0121_provider_rule_deferred_queue.sql` adds a lease-owned durable read queue. The worker fetches only
  the missing data through the provider read API before applying a rule; failed, absent or ambiguous reads back off
  without treating them as empty values or replaying provider actions with an uncertain outcome.
- **An operator can prepare an existing Microsoft mailbox for immutable message ids without switching the sync on.**
  `planGraphMessageIdTranslation` asks Graph for the immutable id of each stored message in bounded batches and
  writes nothing; `applyGraphMessageIdTranslation` applies only the confirmed mapping, skips collisions, and refuses
  to mark the connection ready if Graph did not answer for any stored row. Only after that marker exists does the
  Graph mail client add `Prefer: IdType="ImmutableId"` to its requests. The synchronisation still defaults to the
  old id form, and the tool is not wired to a route or automatic job yet: the translation must be run deliberately
  and validated against a real mailbox first.
- **A provider message's labels are now recorded as membership, not only as its one folder.** A Gmail message can
  carry several labels at once, and Inboxora presents it in the folder of its primary label alone — so a message
  that is both in the inbox and labelled *Work* is missing from the other view. The synchronisation now writes one
  row per (message, label) into a new `message_labels` table, with the local folder each label projects into, in the
  same transaction as the message itself. **Nothing reads it yet**, deliberately: the reads (folder listings,
  counts, search) change together with the model, and recording the membership first is what makes that change
  verifiable. The migration is additive — it creates a table and rewrites nothing — and is named for the upgrade
  order below. A mailbox's membership can be checked before anything depends on it: Inboxora can compare each
  message's own label set against the rows recorded for it and report the accounts where the two disagree
  (`labelMembershipReport`), which is how an account synchronised before migration `0116` is seen rather than
  silently empty. The flat message listing now follows membership too: a Gmail message appears in each projected
  label it carries, with the returned folder set to the label being viewed so an action addresses that membership,
  not the primary folder left on the legacy row. Threaded expansion and the remaining archive/member actions still
  need the same treatment before MAIL-02 is complete.
- **A controlled way to move a Microsoft mailbox onto immutable message ids.** Graph has two kinds of message id:
  the default one, which can change when a message moves between folders, and the immutable one, which is stable and
  is what a local store should record. Asking for immutable ids is a per-request preference, and turning it on for a
  mailbox whose rows already hold default ids would make every stored id unrecognisable — each message would look
  new (and be duplicated) while the existing rows, with their annotations, were orphaned. The translation is
  therefore its own step: it asks Graph for each stored message's immutable id and records the mapping, in batches,
  and it can be planned without writing anything first. A message Graph no longer holds is reported rather than
  removed, and a row whose new id another row already holds is skipped instead of breaking that identity. The
  synchronisation does **not** use the preference yet, so nothing changes for a mailbox until the translation has
  been run and validated against a real one.
- **A legacy Gmail or Outlook account can now actually migrate.** The recommendation and the cutover were
  answering the same question with different rules: the Google recommendation recognised a Gmail mailbox by
  its IMAP host, while the Gmail cutover accepted only `oauth_provider = 'google'`. A real 4.0.4 account —
  added over IMAP with an app password, so `oauth_provider` is NULL — was therefore offered "Migrate to the
  Google API" and then answered `ACCOUNT_MIGRATION_NOT_APPLICABLE`. The same gap hid the Microsoft migration
  entirely for an Outlook account with `imap_host = outlook.office365.com` and no recorded provider. One
  shared classifier now answers the question for the recommendation, both cutovers, the migrate route and the
  interface, using the stored provider, the IMAP hosts Inboxora's own presets shipped, and an existing active
  provider connection whose verified identity is that mailbox (which is what recognises a Google Workspace
  address on a custom domain). A classification only says "this account is a candidate": the switch still
  requires an active connection of that provider, owned by the user, with a matching verified identity and the
  scopes the transport needs, so no host name can move a mailbox on its own.
- **Integrations no longer starts an authorization.** The Graph connector, its device-code variant, the
  Google calendar/contacts connects, the per-user "connected accounts" list with its disconnect action and the
  per-connection push switch are gone from Settings → Integrations. Each of them belongs to one mailbox and is
  now on that account's card, next to the transport, the migration and the push state it affects. What remains
  in Integrations is the installation: client id, tenant, secret, redirect URI, the readiness of each method,
  the scopes and capabilities, the global webhook/Pub-Sub configuration, the configuration test and the
  aggregate diagnostics.
- **The account card is the account's provider centre.** Each mailbox now shows its own provider services:
  the mail transport it uses (Microsoft Graph, Gmail API or IMAP/SMTP) and the migration action when one
  applies, whether its calendar and contacts are connected with the number of pulled collections, and the
  instant-synchronisation state of mail, calendar and contacts. `GET /api/accounts/:id/provider-features`
  answers it, resolving a connection by the verified identity (`provider_user_id` = the account's address)
  rather than by creation order. Connecting a calendar or contacts grant starts the provider's flow with the
  purpose that matches the service, so a user may keep mail on IMAP and connect only the calendar, or only
  contacts.
- **Google Calendar, Google Contacts, Microsoft Calendar and Microsoft Contacts keep their independent
  grants**, unchanged: `mail_migration`, `calendar_enable` and `contacts_enable` stay separate purposes, and
  nothing about one implies another.

- **Settings → Integrations configures provider applications; Settings → Accounts connects mailboxes.** The
  provider cards were starting a mailbox authorization ("Connect Microsoft account", the Microsoft API
  device-code connect), which mixed an administrator's infrastructure job with a user's own account. Those
  actions are gone from Integrations, which keeps what belongs to it — client id, tenant, secret, redirect
  URI, browser/device-code readiness, scopes and capabilities, push/webhook/Pub-Sub configuration and the
  configuration test — and now points to Accounts for mailboxes.
- **"Add account" starts with the kind of mailbox.** The account screen offers **Microsoft**
  (Outlook.com / Hotmail / Microsoft 365), **Google** (Gmail / Google Workspace) and **IMAP/SMTP** (another
  provider or a manual setup); only the last opens the existing connection form, where the Gmail preset is
  labelled as the app-password path. A provider that is not configured says so, with a link to Integrations for
  an administrator, instead of failing after a sign-in attempt; client ids, secrets, tenants and redirect URIs
  are never shown to a user.
- **A mailbox added through its provider becomes a native account.** Signing in with Microsoft or Google
  creates the account directly on **Microsoft Graph** or the **Gmail API** — `mail_transport` and `protocol`
  set, the provider connection bound, the address and mailbox id taken from the provider rather than a typed
  field, no IMAP/SMTP configuration, and folder/label discovery started. Adding an account no longer means
  "create an IMAP account and migrate it afterwards"; the cutover stays the tool for accounts that already
  exist.
- **An existing mailbox is never duplicated.** Adding a mailbox that is already present over IMAP/SMTP answers
  with the account that exists and the migration for that provider (Microsoft Graph, or the Gmail API) instead
  of creating a second row for the same address.

- **Push-assisted synchronisation for the native providers.** A mailbox no longer waits for the next
  scheduled pass to notice a change: Microsoft Graph change notifications (messages, events and personal
  contacts), the Gmail API `watch` over Cloud Pub/Sub, and Google Calendar push channels deliver a signal, and
  Inboxora turns it into **the sync it already had** — the same delta, history and sync-token cursors, the
  same conversation engine, rules and notification pipeline. Push shortens the delay; it is never a second
  source of truth and never a second synchronisation path.
- **One push subscription model for all three mechanisms**, with the validation secret stored only as a hash,
  per-scope uniqueness so a recreate cannot double the notification volume, expiry tracking, and a renewal
  sweep that renews well before a subscription lapses (with jitter and backoff, and no renewal at all for a
  provider that was switched off).
- **Instant synchronization in the provider cards.** Each connection shows whether push is active (with its
  expiry and last event), whether the installation is falling back to polling, whether a public HTTPS URL is
  missing, or whether the last renewal failed — and can be turned on or off per connection. Turning it on
  registers exactly the resources that connection pulled.

- **An existing Google mailbox can move to the Gmail API in place.** A Google account that has been reading
  its mail over IMAP/SMTP with an app password now has a one-click migration to the native Gmail transport:
  the account keeps its id and **all** of its local data (messages, folders, conversations, aliases,
  signatures, rules, drafts, plugins and preferences), exactly one account remains for that mailbox, the
  provider connection and grant are recorded on it, and a retry after a failure is idempotent. The switch is
  committed in a single transaction, so an interruption leaves either the whole switch or none of it — never a
  half-migrated account. This is the same guarantee the Microsoft Graph cutover gives, applied to Gmail.
- **The recommendation card can perform the migration it recommends.** "Migrate to the Google API"
  authorizes Gmail when the mailbox has no Gmail-scoped grant yet, waits for that authorization, then
  migrates the account; on success the account state is refreshed and the recommendation disappears, and on
  failure the account stays on IMAP/SMTP and the recommendation stays visible. "Ignore" hides it for the
  session and "Do not show again" stores the preference — a suppression is never a side effect of a failed or
  successful migration.

- **One occurrence, this-and-following, or the whole series — in every writable calendar.** A recurring
  event can now be changed or cancelled for **just the occurrence you picked**, for **that occurrence and
  every later one**, or for the entire series, in a local calendar, a Google calendar, a Microsoft Graph
  calendar and a write-enabled external CalDAV collection. Google and Microsoft previously answered `501` for
  anything but the whole series: a series' unmodified occurrences have no id of their own in an ordinary
  listing, so the occurrence is resolved against the provider's own **instance listing** (Google's
  `instances`, Graph's `/instances`, matched on the occurrence's original start) before anything is written.
  "This and following" is implemented the way the providers do it — the series is truncated before the
  occurrence (`UNTIL` for Google, `endDate` for Graph, the stored rule for CalDAV) and, for an edit, the
  remainder becomes a new series carrying the same attendees and the client's values. The whole series keeps
  working as before.
- **The event editor offers the same three scopes.** Editing a recurring event now asks whether the change
  applies to *this occurrence*, *this and every following one*, or the *whole series* — the delete dialog
  already asked, and the edit dialog previously offered only the first and the last, so the middle one the
  server supports could not be requested from the interface.
- **Invited series can be changed per occurrence.** Editing or cancelling one occurrence of a series you
  organised, or the rest of it, now sends the matching iTIP message — a `REQUEST` or `CANCEL` carrying
  `RECURRENCE-ID` for a single occurrence, and an updated rule for "this and following" — with the sequence
  advanced, instead of refusing the change. Previously such a mutation was refused outright. A delivery
  failure is reported without undoing the change, and no duplicate invitation is sent when the operation was
  performed at Google or Microsoft, which notify attendees themselves.
- **A write-enabled external CalDAV or CardDAV collection is editable from Inboxora's own interface.**
  Creating, editing and deleting a calendar event or a contact in such a collection now goes to the source
  server through the same write-back client a DAV client's request uses, including recurring series and the
  three occurrence scopes. Before this, only a request arriving over DAV reached the source: the web editor
  offered an edit that the server then refused. The entity-tag you loaded is forwarded as the precondition, so
  an object changed at the source answers `409`/`412` instead of being overwritten.


- **Native Microsoft Graph mail.** A Microsoft account can run its whole mailbox over Graph instead of
  IMAP/SMTP: folder discovery with canonical paths for Outlook's well-known folders, message metadata with a
  per-folder delta cursor and a `410` rebuild that reconciles rather than losing rows, read/star flags through
  the shared mutation journal, message bodies and attachments read on demand (inline images included), delete,
  move and archive, spam/ham marking, snooze in both directions, bulk delete, mark-all-read, source headers,
  the attachment ZIP, drafts (save, reopen, replace in place, delete at the provider), and sending — with
  provider-side search that asks Graph's own index for anything the local projection has not pulled. The
  conversation engine is fed from Graph, and the IMAP loops, health checks and the automated rule forwarder
  all follow the account's own transport, so a native account never opens an IMAP or SMTP connection.
- **An existing Microsoft account moves to Graph in place.** `POST /api/accounts/:id/migrate` switches the
  transport on the **same** `email_accounts.id`: no second account, no duplicate mail, and every local message,
  folder, draft, alias, signature, rule and conversation is left exactly as it was. The switch is one atomic
  update under a row lock, is idempotent on retry, records `authorization_required` or
  `admin_configuration_required` instead of failing when the grant or configuration is missing, refuses an
  account/connection mismatch by name, and has **no fallback** to Microsoft IMAP/SMTP afterwards.
- **Microsoft Graph calendars and contacts.** Calendar discovery and delta sync with structured recurrence
  rendered to `RRULE` and a generated `VTIMEZONE`, plus creating, editing and deleting calendar events and
  contacts through the provider journal — the provider is written first, the local copy changes only on
  confirmation, and the provider's own attendee notifications are not duplicated by Inboxora.
- **Microsoft authorization by device code.** For tenants and deployments where a client secret or a redirect
  URI is not wanted: the device-code flow authorizes a Graph connection as a public client, holding the device
  code encrypted on the flow row together with the provider's polling interval, so a restart does not strand a
  pending authorization.
- **The Gmail API as an optional mail transport.** Label discovery and projection onto the local folder model,
  message and thread ingest on a resumable mailbox history cursor, bodies and attachments read on demand,
  message mutations (flags, move, archive, trash, spam/ham, snooze, permanent delete, mark-all-read) through
  the journal, drafts, and sending — each dispatched on the account's transport, so a Gmail message is never
  read over IMAP. **Google mail keeps working over IMAP/SMTP with an app password**; the API is recommended,
  never forced.
- **Google Calendar and Google Contacts.** Discovery, per-collection switches, delta sync with a rebuild that
  reconciles, and creating, editing and deleting events and contacts through the same provider journal, with
  the provider's identity linked so the next sync updates rather than duplicates.
- **A migration recommendation for Google mailboxes.** `GET /api/integrations/notices` lists the
  recommendation for the caller's own Google mailboxes still on IMAP/SMTP — only while the provider layer, the
  method and an OAuth client are configured — and the accounts settings show it per mailbox with *Ignore*
  (this session) and *do not show again* (durable, per user and per mailbox). The Microsoft requirement notice
  cannot be suppressed.
- **Write-back for external CalDAV and CardDAV sources.** A `PUT` or `DELETE` on a calendar or address book
  imported from an external DAV server is forwarded to that server through the provider journal, keeping the
  client's `If-Match`/`If-None-Match` precondition, answering `412` on a changed object, parking an ambiguous
  source answer instead of retrying it, and updating the local copy only after the source confirms. Every
  imported collection gets the link the write-back switch needs — including collections imported before this
  release, on their next sync.
- **Provider data can be written back per collection.** An imported collection is read-only until write-back
  is enabled for it, and the switch is offered only for a collection the source itself allows to change:
  Microsoft Graph and Google collections over the web interface, external CalDAV/CardDAV collections over DAV,
  and never an ICS subscription.
- **Send and attachment limits that follow the transport.** The composer, the API and the transports share one
  model: the effective limit is `min(installation, provider, operation)`, and each refusal names the dimension
  it hit — one attachment, their total, the inline images the composer creates, the composed RFC-822 message,
  Gmail's raw message, a Graph upload-session file, or the HTTP request body — with the real byte count and
  the limit. A Microsoft Graph account carries a single file up to its own upload-session ceiling through a
  resumable upload (above 3 MB the file stops travelling inline), Gmail is bounded by the raw message it
  accepts, and an SMTP account by the installation's ceiling. `GET /api/mail/send-limits` publishes the
  effective numbers, and the composer refuses a file it already knows cannot be sent without closing or
  clearing the draft.
- **The menu-follows-your-finger mobile drawer gesture**, with a switch beside the navigation-position setting
  and arbitration against scrolling, long-press and row actions.
- **A hardened CalDAV/CardDAV server.** Discovery, strong entity-tags for `If-Match`, per-collection visibility
  and access mode, a per-password ceiling that can only narrow what a collection allows, WebDAV `If`
  handling, `403 DAV:valid-sync-token` on an expired sync token, report dispatch on the XML root element, and
  `DAV:error` bodies on refusals.
- **A database CI job and the browser matrix on the `dev` gate.** The database job applies the whole migration
  chain to an empty database with the application's own runner and then runs the provider, DAV and send
  integration suites; every piping workflow fails on a real pipeline error.

**Migrations `0101`–`0112`, in order and before rollout.** They are additive and no existing row is
rewritten: `0101` provider layer (connections, grants, remote links, collections, journal, notice
preferences), `0102` operation journal and outbox, `0103` authorization flows, `0104` grant refresh lease,
`0105` collection DAV mode, `0106` DAV credential ceiling, `0107` mail-folder collection link, `0108` message
provider identity, `0109` provider-operation payload, `0110` device authorization, `0111` Gmail API
(`messages.provider_labels`), `0112` collection write-back. Apply them **before** rolling out a build that
reads the new columns; a mixed old/new deployment must not run with the new code before the migrations.

### Changed
- **Account, calendar, contact and integration settings now follow the prepared sub-tab navigation.** Opening a concrete mail account exposes provider-appropriate General, Services/Servers and Diagnostics views; Calendar and Contacts expose account, collection and import views; Integrations uses the same accessible provider/application tab pattern. Existing synchronization, provider authorization and DAV safety boundaries are unchanged.
- **Account settings now use the same compact account-card hierarchy across mail, calendars and contacts.** Calendar sources render as responsive service cards with connection, synchronization and collection-count context before their safe management controls; the mail-account overview has matching explanatory hierarchy with one primary management action and a compact secondary-actions menu. Contact-book management adopts the same source-oriented presentation. A completed manual Calendar or Contacts synchronization now refreshes only its matching account status, and retired, disabled, unlinked or tombstoned provider collections no longer leave their historical error on an otherwise healthy account. Integration provider cards remain collapsed by default and continue to keep installation OAuth configuration separate from connecting a user account. Existing provider collection protections and local-only deletion semantics are unchanged.
- **Which contract the Microsoft calendar delta is read from is now an explicit choice.** Microsoft documents the
  per-calendar event delta (`events/delta`) as **beta-only**, while the stable version offers `calendarView/delta`,
  which returns occurrences and exceptions instead of the series master this projection stores. Neither is free and
  the documentation cannot settle which behaves as the other claims for a real mailbox, so the version is selected
  by `GRAPH_CALENDAR_DELTA_VERSION` (`v1.0` by default, `beta` opt-in) rather than inferred. When the beta form is
  selected, each changed event is read back in full — that form answers only the identity and the bounds — which is
  one extra request per changed event. Write paths stay on the stable version either way, because mixing a preview
  read with stable writes for one resource is what the audit's GRAPH-04 warns about. **Not validated against a live
  tenant**: both paths are pinned by tests over the request each builds and the shape each expects, but which one a
  real mailbox answers as documented has not been observed here.
- **A user can now hold more than one source of the same provider.** `user_integrations` shipped with
  `UNIQUE (user_id, provider)`, so a second CardDAV or CalDAV server could not be represented at all — the audit's
  DAV-01. The constraint is replaced by two partial unique indexes: one keeps the unlabelled row per provider
  unique, which is exactly the guarantee the old constraint gave, so every reader that expects a single integration
  for a provider keeps behaving as it does; the other makes a label unique per user and provider, so additional
  sources are addressed by their own name. Nothing is rewritten and no row is touched — this is the model step that
  makes a multi-source UI and sync possible, and the readers do not use it yet, so behaviour is unchanged. The
  remaining part of DAV-01 is teaching the connect flow, the sync and the interface to work with several sources.
- **A two-write provider change now records how far it got.** Splitting a repeating event is two provider writes —
  truncate the series, then create the remainder — and a process that died between them left the journal saying only
  that the operation had started; a reclaimed claim could then only report an unknown outcome, with nothing to say
  about which half had happened. Each completed stage is now appended to the operation's own record, under the same
  claim fence as the final write, and the whole intent (the series, the split point and the remainder's payload) is
  recorded **before** the first write, so a run that stops mid-way leaves everything the remainder would need to be
  reconciled. A recovered operation now **uses** them: an adapter that declares itself resumable is run against its
  own record instead of being parked as an unknown outcome, skipping the writes the record shows as completed — the
  series is not truncated twice, the remainder is created from the snapshot the operation recorded, and an operation
  whose record already shows the remainder returns that result without touching the provider at all. An adapter that
  records nothing keeps the conservative park, so nothing is re-run on a guess. Still open: a create whose outcome
  was never recorded used to be left alone, which kept a lost response from becoming a second series but left the
  failure unexplained. It is now **reconciled**: the calendar is asked whether the remainder is already there, and
  an exact, single match means it is — the operation records that result and creates nothing. Nothing found means
  the create did not land, so it is dispatched; more than one match means two identical events exist, which is
  possible legitimately, and that is reported as unknown rather than guessed at. The lookup uses an ordinary listing
  on both providers (Google's `events.list`, Microsoft's `/events`) rather than a delta, because a recovery must not
  consume a synchronisation's cursor. **Not validated against a live provider**: the comparison is pinned by unit
  tests over the payload a create sends and the resource a provider answers with — which is how a real difference
  was found: Microsoft pads fractional seconds, so the comparison is of instants and not of strings. That case is now **named** rather than generic: the dispatch of the create is recorded as its own
  stage, and an operation parked as an unknown outcome reports the stages it had recorded, so "the remainder was
  dispatched and the answer was lost" can be told apart from "the operation merely started". Reconciling it
  automatically — for Google, looking the series up before deciding — is the remaining part of CAL-01.
- **The message-action seam now has a provider implementation.** `MailActionPort` (above) is implemented for Gmail
  and Microsoft Graph: the port resolves the local message from the `uid`/folder the rules engine passes and then
  acts by the provider's own id, through the move, delete and flag services that already run on the mutation
  journal — a move, the block list's expunge (`\Deleted` is that provider's delete, not a flag) and a
  read/starred flag. Two provider-specific facts are handled here rather than in the engine: Graph reassigns a
  message's id when it moves, so the local row is updated to the new id (otherwise the next synchronisation would
  insert a second copy), and a provider flag write is never queued on the IMAP reconciler, which writes over
  IMAP. No provider synchronisation calls the port yet, so native accounts behave exactly as before in this
  release.
- **The provider flag write moved out of the mail route into a service, with the IMAP side injected.** Setting
  read/starred on a provider message lived as private helpers inside `routes/mail.ts` because the IMAP branch
  needed the `imapManager` singleton imported from the application root, and a service importing the root would
  close an import cycle. The three methods it actually needs are now a port, so the dispatcher and the Gmail and
  Graph adapters live in `providerMailFlagWrite.ts` where the ingest rules can reach them — which is what the
  transport seam above needs to run rules and the block list on a native account. Behaviour is unchanged: the
  route tests for flag writes, bulk read, provider move and delete all pass on the extracted service.
- **The inbox rules and block list now act through a message-action seam.** Both were written against
  `ImapManager` — moving and flagging a message by its IMAP `uid` and folder path — so they could only ever run
  for an IMAP account. What they actually do (move, flag, delete, read a message's bytes, keep two concurrent
  moves of one message apart) is now an interface, `MailActionPort`, which the manager satisfies structurally:
  wiring it in changed no IMAP call site and no behaviour, and the same engine can now be handed a port that
  speaks to a provider. This is the prerequisite for running rules and the block list on native accounts; no
  provider port and no provider wiring are shipped yet, so nothing about native accounts' behaviour differs in
  this release. Pinned by a case that runs the block list against a plain object that is not an `ImapManager`.
- **The per-account diagnostics say how each feature is refreshed.** Every feature now reports the
  `syncStateCoverage` its fields were read from (`history`/`messages`, `events`, `personal`) and whether it is a
  `schedulerTarget` — an enabled collection of the right kind linked to a local folder, calendar or address
  book, which is the question the scheduler's own query asks. A feature that is authorized but not a target is
  refreshed by a manual run alone, and saying so turns "last synchronised: never" into an answer. Pinned on
  PostgreSQL, together with the guarantee that the coverage reported is the pipeline's rather than the discovery
  row's.

- **The two provider configuration cards are laid out the same way.** They hold the same two actions, so they
  now sit in the same order in one action row — save, then the configuration test — with the same padding,
  radius, font size and weight, and the result block below the row in both. The Google card had been labelled
  with the Microsoft save key, and the Microsoft card kept its test action outside the row and a guidance line
  inside it; both are corrected, and a contract test keeps the two cards from drifting apart again.

- **A CardDAV contacts source is added from Contacts, where the books it pulls live.** A calendar's sources are
  managed on the calendar screen, and a contacts source belongs in the same place for the same reason: it is a
  source of the feature the user is looking at, not an installation setting. The address-book manager now has a
  **Sources** section that shows the CardDAV connection, lets a server, user and password be entered, and offers
  synchronise and disconnect — with the same strings the settings screen used, so the concept is named
  identically. The pull stays one-way and read-only, and the stored password is never rendered back.

- **Polling remains the safety net.** The provider schedule is unchanged and still refreshes every pulled
  collection; push only makes the common case fast. A missing public URL, a provider outage or a failed
  renewal leaves synchronisation working, and an account is never reported as broken merely because push is
  unavailable.
- **`PROVIDER_SYNC_INTERVAL_MINUTES` stays the fallback cadence.** Push does not lengthen it: the schedule is
  what guarantees self-healing when a notification is missed, so shortening the delay by push never widens
  the window in which a missed change could hide.

- **Microsoft Contacts records what the connection's grant actually permits.** The Graph contacts sync
  recorded every address book as read-only at its source, which made the per-collection write-back switch
  refuse to enable any of them — so the Graph create/update/delete adapters existed and could never be used.
  The sync now reads the grant: `Contacts.ReadWrite` (or a `.Shared`/`.All` variant) records `read_write`, a
  read-only grant records `read_only`, and an existing collection is corrected on the next sync. The user's
  own opt-in stays a separate decision.
- **Recurring → non-recurring reaches the provider, and no longer leaves a stale rule.** A whole-series edit
  that removes the repetition now sends an explicit clear (Graph `recurrence: null`, Google's empty
  `recurrence` list) instead of omitting the field, which had left Google's or Graph's old series running
  while the local copy became a one-off. The web editor's "repeat: none" therefore means the same thing at the
  provider as it does locally.
- **An external collection's write path is one path.** The web interface, the REST API and the DAV server now
  answer whether a collection accepts a write from the same capability model and forward it through the same
  client, so a collection cannot look editable in one place and be refused in another.


- **A collection's write permission now needs both the origin's consent and the user's.** Every REST and DAV
  write guard, the DAV advertised privileges and the interface's editability read one capability model that
  combines the origin adapter, the collection's own access, the user's opt-in and the DAV password's ceiling.
  The interface reads the server's `read_only` instead of re-deriving editability from a calendar's origin.
- **The send path composes the message once.** The route builds the canonical message model, renders it for
  the transport that needs a wire format (SMTP) or hands the model over (Graph, Gmail), and measures the
  artefact it will actually send. The envelope (`to`, `cc`, `bcc`) is explicit rather than derived.
- **`MAIL_MAX_MESSAGE_BYTES` is a fallback, not a universal cap.** It applies to a transport that declares no
  message ceiling of its own (SMTP) and never shrinks a provider that declares a larger one.
  **`MAIL_MAX_ATTACHMENT_BYTES`** is new: the hard installation ceiling on one attachment and on their total,
  applied to every transport, defaulting to the largest file a supported provider carries.
- **Mail flag changes go through the shared provider-mutation journal**, so a native account's flag write is
  claimed durably, retried by the next sync when a transient failure is recoverable, and undone locally when
  the provider permanently refuses it.
- **Provider synchronisation is licensed per collection**, so two workers cannot sync the same collection at
  the same time, and `PROVIDER_INTEGRATIONS_ENABLED=0` disables the whole provider layer at the authorization
  flows and the sync routes.

### Deprecated

None.

### Removed

- **The single global attachment ceiling.** A 25 MB total no longer refuses a Microsoft Graph message that
  Graph carries through its upload session; the limit applied is the sending transport's own.
- **IMAP/SMTP as a fallback for a native account.** Once an account is moved to Graph or the Gmail API, the
  IMAP loops, health checks, rule forwarder and send path no longer open IMAP or SMTP for it.

### Fixed
- **Recovered collection failures no longer pollute provider diagnostics.** Calendar and Contacts now ignore a historical per-collection error once that same collection has completed a newer clean synchronization, while a genuine current partial failure remains visible.
- **Google Calendar API configuration is actionable from account diagnostics.** A disabled-Google-API failure for Calendar or Contacts shows the Google API setup link and retries only the affected service; it no longer leaves a calendar failure without remediation.
- **Calendar collection intents are journaled before provider calls.** Confirmed results replay without another remote mutation; uncertain creates are not automatically repeated. Proven rate-limit retries honour `Retry-After` and consume their one safe re-dispatch token before calling upstream. Explicit account-scoped Google management consent requests the extra collection scope without widening ordinary reconnect or read-only consent.
- **Confirmed calendar deletions fence stale discovery.** Additive migrations `0136_calendar_collection_lifecycle.sql` and `0137_calendar_collection_projection_receipts.sql` retain deletion tombstones and projection receipts; shared projection locks prevent concurrent discovery from creating orphan calendars. Canonical Settings now supports guarded account-native create/delete with replay-safe recovery, while newly created provider calendars start read-only rather than enabling event write-back.
- **Provider HTTP clients preserve caller cancellation.** Google and Graph requests share one deadline across token lookup and the controlled 401 retry; a cancelled mutation cannot be dispatched after a late token refresh.
- **Calendar lifecycle permissions are distinct from event editing.** Account diagnostics expose calendar-management authorization separately. Native Calendar Settings uses guarded account-scoped endpoints; provider identity and fresh metadata protect default/shared calendars.
- **Graph contacts preserve distinct remote identities.** Additive migration `0135_contact_provider_email_uniqueness.sql` removes the remaining legacy e-mail uniqueness index without changing local learning keys. Default `/me/contacts` synchronization no longer guesses that a discovered folder is the default by name or order; other folder failures remain isolated.
- **Translation coverage is enforced before publishing.** CI and container/native release workflows run `test:i18n`, checking referenced keys across all nine languages, rendered literals with TypeScript AST, interpolation variables and plural rendering without English fallback. Missing settings/contacts keys, untranslated editor/native notifications and broken provider-status placeholders are corrected; blanket conversation-copy exemptions are removed.
- **Forward/print metadata is localized and escaped.** Translated labels and message metadata cannot become HTML markup in generated forward headers; displayed dates follow the application language.
- **Calendar and contact management now lives in Settings.** View-level management buttons navigate to the canonical account/source sections instead of opening parallel managers. Calendar settings exposes Accounts and Appearance; hiding a calendar changes only its sidebar presence, not event selection.
- **Settings controls share a consistent layout.** Gesture, conversation grouping and reader preferences use described choices; provider configuration starts collapsed, account cards summarize Calendar/Contacts state, and DAV addresses have compact responsive copy controls.
- **Contacts manager uses durable account/source identities.** Identical mailbox labels do not merge unrelated connections. Per-book provider sync cannot fall back to all accounts, ambiguous account links disable the action rather than choosing a mailbox, and HTTP 200 partial outcomes remain visible as incomplete. New-contact saves revalidate the exact writable destination.
- **CardDAV source controls are no longer presented as a book property.** Contacts manager exposes the connection-level source section independently of the selected local, Google or Microsoft address book.
- **New contacts have an explicit, durable destination.** The form selects a writable address book (with provider mailbox where applicable) and saves to that captured target even if the surrounding list filter changes.
- **Provider-backed contact books now identify their owning account.** The address-book presentation includes the provider connection and mailbox identity, allowing clients to group similarly named books and make sync actions account-scoped rather than guessing from a provider.
- **Resource deletion confirmation names the resource being deleted.** Calendar and contact deletion dialogs now interpolate the actual resource name in the confirmation prompt for every supported language.
- **Microsoft Graph legacy folder targets are recovered during message sync.** A legacy `mail_folder` collection with a NULL account owner now resolves through its local folder owner, and unresolved enabled collections fail visibly instead of reporting a successful no-op.
- **Native account deletion retires local provider artifacts safely.** Exclusive Google/Microsoft connections and their local calendar/contact projections are removed atomically; shared connections, standalone DAV sources, local resources and remote provider data are preserved. Orphaned native provider cards are suppressed defensively.
- **Gmail replies retain the provider conversation.** Reply and Reply All sends now pass the stored Gmail `provider_thread_id` (with the `gmail:` identity fallback) alongside RFC reply headers; Gmail reply drafts carry the same `message.threadId`. New mail never invents a Gmail thread ID, and Microsoft Graph keeps its provider-native reply flow.
- **Legacy native-provider mail rows are recoverable without guessed identities.** Gmail body, headers and attachment reads resolve an exact provider message or refuse ambiguous matches; legacy Gmail labels and Microsoft folders recover ownership from their local folder while discovery backfills only NULL account links. CalDAV `this and following` writes create the remainder before truncating the master and compensate only definite refusals.
- **DAV clients support Basic and Digest challenge authentication.** CardDAV and CalDAV discovery, reads, privilege checks and write-back share one guarded path, including Baikal-style MD5 challenges without weakening SSRF or private-host policy.
- **Conversation Engine contention and duplicate storage are reduced.** Per-account serialization coordinates live ingest, retry and rebuild; migration `0139_conversation_raw_header_dedup.sql` removes redundant logical raw-header copies while retaining physical message headers.
- **Legacy Gmail API text is decoded without losing Central-European characters.** Bounded fallback decoding handles malformed legacy charset declarations, while migration `0140_gmail_legacy_charset_cache_refresh.sql` triggers one-time on-demand refreshes for cached Gmail reader bodies without deleting messages.
- **Provider service controls now match Settings switches.** Calendar and Contacts use accessible on/off switches on the account card, and a deliberately disabled service is visually neutral instead of green.
- **Disabled providers stop scheduled, push-hint and manual syncs.** Existing authorized connections now require both the provider and API switches before their contacts or calendars adapters can call an upstream API.
- **Calendar rail has a stable category hierarchy.** Sources are ordered and headed as My calendars, External, Google, Microsoft and System; individual source/account IDs remain intact for collapse, sync and lifecycle actions.
- **External calendar sources can be paused safely.** Pause stops scheduled upstream requests but keeps the source and imported local calendars for a later Resume; it is distinct from removal and available from both Settings and the calendar source manager.
- **Calendar settings separate preferences from calendar connections.** The connection section now creates local Inboxora calendars without an account or URL alongside external feeds, CalDAV and holiday subscriptions; appearance preferences stay separate. Removing an external source now requires confirmation and explicitly preserves the upstream provider calendar.
- **Provider calendar collections no longer expose unsafe local lifecycle actions.** Rename, color and delete are now local-calendar-only; provider-backed calendars retain visibility and write-back controls until provider-native, journalled collection operations are available.
- **Threaded message-list representatives are deterministic at equal timestamps.** Window and final-page ordering now use message-row IDs as tie-breakers, preventing a thread card’s selected copy from oscillating across requests.
- **Infinite scrolling cannot append a stale page after navigation.** Offset-page responses now share the list refresh generation guard, so a completed request from an old account or folder is ignored.
- **Reply and forward intent is idempotent and provider-native.** Send idempotency now includes the physical parent, durable RFC/account fallback and requested reply/reply-all/forward action; forwarding preserves the same parent identity so Microsoft Graph can use `createForward` after a move, including forwards without attachments.
- **Reply parent resolution is authoritative.** `POST /send` resolves the selected physical parent for every reply, rebuilds RFC threading metadata from it, and rejects missing/cross-account/identity-less Graph parents instead of silently sending a new message. Verified legacy Graph bindings are used for `createReply`; saved reply drafts also retain their reply/reply-all intent and durable RFC parent fallback after a MOVE. Sanitized diagnostics record resolution and post-ingest thread-match outcomes without content, addresses or provider IDs. SMTP tests cover a rendered, de-duplicated multi-hop RFC References chain.
- **Reply entry points share one intent builder.** Single reader, list, swipe and Conversation Reader now carry the same selected physical parent into compose/send instead of maintaining separate header and recipient logic.
- **Operator tooling has a bounded orphaned-reply repair job.** It only considers rows missing a Conversation v2 projection, follows one same-account RFC parent edge, skips ambiguous/missing/manual-override candidates, supports dry-run, and reports scanned/repaired/ambiguous/missing/protected counters; it never groups by subject.
- **Conversation-native reader copies retain reply headers.** Native thread fallback now preserves `In-Reply-To` and the full `References` chain through its reader adapter.
- **Diagnostics now identify the running UI/API pair and migration ledger.** The sanitized report records backend/frontend build SHA, loaded hashed UI entry path, route and applied migration names without tokens, message content or account identifiers.
- **CalDAV connection is configured in Settings → Calendar.** Credential entry no longer appears in the source manager; that manager adds ICS/webcal sources and manages already-connected sources and their collections.
- **Provider account cards are compact again.** Google and Microsoft service switches, reconnect, retry and diagnostics now appear only after opening that specific account for editing; their intent is staged until the form’s Save action, so Cancel does not toggle a service. Native accounts no longer fail validation because their deliberately hidden IMAP fields are empty.
- **External contacts can now share an e-mail address without losing provider identity.** Migration `0134_contact_local_email_keys.sql` removes the address-book-wide unique e-mail index and gives Inboxora-owned recipient learning its own durable local key. Google, Microsoft and DAV projections continue to update by their stable UID/remote link; apply `0134` before this application code.
- **Google People full baselines preserve their sync-token request on every page.** A completed baseline that does not return the requested final cursor is retained as partial and is not reconciled or advanced.
- **Message listings no longer multiply rows for duplicate photographed contacts.** The photo hint uses an existence check rather than joining every matching contact, and threaded listings no longer perform an unused physical-message count before their thread total.
- **A Google OAuth callback now rechecks administrator provider switches before token exchange.** A service disabled while consent is open consumes the flow as failed without persisting a grant.
- **CardDAV synchronization and write-back are source-scoped.** Multiple CardDAV integrations now retain independent credentials, pruning, schedules and disconnect operations; a collection write cannot fall back to another source's credentials. The Contacts panel can select the source for sync and disconnect. Migration `0118_carddav_source_identity.sql` must run before deploying this source-aware application code.
- **CardDAV projections now have durable source ownership and a fenced sync lease.** The same remote URL exposed by two credentials creates two independent local books; an ambiguous legacy URL-only book is never adopted. A source-specific single-flight and PostgreSQL lease prevent overlapping workers, while a disconnected or expired source cannot commit a late projection. Apply `0122_carddav_source_ownership_and_leases.sql` before this code.
- **Gmail baseline resumes within a page instead of restarting it.** A durable set of processed thread IDs lets a bounded run advance through pages larger than its per-run budget.
- **A resumed Gmail baseline now reconciles a complete durable snapshot, including All Mail.** `0123_gmail_baseline_generations.sql` keeps seen provider identities across runs; first-seen archived mail is imported idempotently and remains outside Inbox without inventing a provider Archive folder.
- **Native inbox rules receive normalized provider metadata and fail closed on unknown content.** Missing lazy bodies, headers or sender metadata no longer satisfy negative conditions that could move or delete mail.
- **Native rule hydration distinguishes partial headers and a complete empty body.** `0124_message_header_completeness.sql` prevents metadata-only Gmail/Graph reads from satisfying arbitrary header rules, preserves a full header cache, processes ready rows in a mixed batch, and decodes HTML entities before rule evaluation.
- **Deferred native rule actions retain a durable dispatch boundary.** `0125_provider_rule_deferred_dispatch.sql` keeps a hydrated job through the hand-off to the provider action journal, rechecks message/account/connection eligibility immediately before it, and records an expired post-dispatch lease as `outcome_unknown` instead of replaying an uncertain action.
- **Legacy mail rows can be bound safely to their Graph counterpart.** `0126_graph_legacy_message_bindings.sql` stores an explicit alias from a confirmed IMAP-era local row to the canonical Graph row; ambiguous evidence is retained for review rather than guessing a Graph ID or deleting cache. Body, headers, attachments and mutations resolve this binding before a provider request.
- **Existing Graph caches receive a bounded, durable alias-repair pass.** `0133_graph_legacy_message_binding_repair_state.sql` records an account-and-connection-scoped checkpoint and counts for local legacy/native matching after normal Graph mail sync. The repair never calls Graph, advances a delta cursor, deletes cache, or overwrites a confirmed alias; conflicts remain `needs_review`.
- **Graph contacts no longer assume a default folder is top-level or named in English.** The default `/me/contacts` collection and discovered contact folders are handled as distinct provider targets; a valid `parentFolderId` is retained rather than reported as a local upstream outage.
- **Google 403 responses retain their provider meaning.** API-disabled, missing-scope, access-denied, quota and otherwise-forbidden outcomes are classified separately, so an unknown 403 is not presented as a promise that reconnecting will help.
- **Optional calendars and contacts are enabled per account, not inferred from broad OAuth scopes.** `0128_account_provider_feature_settings.sql` records the owner’s intent and preserves previously active linked collections during upgrade. Scheduler, OAuth finalization and manual sync refuse disabled services, while an enabled service without collections remains discoverable on later runs.
- **Provider account status is rendered from one coherent snapshot.** The account card distinguishes enabled intent, authorization, synchronization freshness/error and push/polling mode instead of combining independently fetched status labels.
- **Calendar sources have stable presentation state.** `0129_calendar_presentation_preferences.sql` stores source collapse and per-calendar sidebar hiding per user; grouping identifies local/system, subscription/DAV, Google and Microsoft sources by durable source/account identity. Hiding or collapsing does not delete provider data or change synchronization.
- **Manual calendar synchronization is account-scoped for Google and Microsoft.** Source management uses the same service state for both providers and rejects disabled features rather than silently enabling or synchronizing another account.
- **Account service preparation and diagnostics now preserve uncertainty and collection outcomes.** Enabling a service returns `queued`, `verification_required` or `authorization_required` rather than claiming a checkbox completed sync; manual Contacts sync uses the same reducer as OAuth finalization, so incomplete pages cannot report success. Structured safe errors retain a top-level code/message and frontend errors no longer render as `[object Object]`.
- **Account-owned native writes respect the service switch.** Google and Microsoft calendar writes, and Google People contact writes, refuse a disabled/missing account feature setting before provider I/O; local, ICS and external DAV sources retain their distinct source-owned access policy.
- **OAuth capabilities now follow the current token generation.** `0127_oauth_grant_current_scopes.sql` preserves historical consent separately from scopes confirmed for the currently stored access token, so an old broad grant cannot make a newer narrow token appear authorized.
- **Legacy Graph cache can be repaired explicitly and safely.** The bounded, resumable binding repair records confirmed aliases, leaves ambiguous candidates in `needs_review`, and never overwrites an established binding. Shared Graph read paths preserve a retrieved body when attachment metadata fails independently.
- **Gmail reader cache distinguishes rule hydration from a complete MIME projection.** `0130_gmail_message_completeness.sql` records MIME completeness; a body read can fetch missing HTML and attachment metadata after a rule worker stored text, without a metadata sync downgrading richer cache. MIME handling accepts inline bytes, attachment-backed text and explicit attachment disposition.
- **Newsletter unsubscribe data and outcomes are explicit.** Native Gmail synchronization records List-Unsubscribe evidence, while `0131_message_unsubscribe_attempts.sql` stores a user-requested attempt and its outcome. Opening a URL or preparing a `mailto:` draft is no longer recorded as a completed unsubscribe; uncertain one-click outcomes are not replayed automatically.
- **Provider bulk mail operations choose the native transport first.** Mixed IMAP/Gmail/Graph trash batches preserve native local UUIDs and metadata, and Gmail API archive does not fall back to IMAP merely because legacy archive mapping exists.
- **Graph default contacts use a typed default target.** Default-contact reads/writes no longer interpolate the local `default_contacts` sentinel as a Graph contact-folder ID; failure of optional folder discovery does not by itself discard a completed default-contact result.
- **Calendar presentation preferences validate actual source/calendar ownership.** The API applies source collapse and calendar sidebar-hidden preferences only to the requesting user’s current presentation; the main sidebar renders durable account/source groups on first load, keeps collapsed headings, restores hidden calendars and uses account-scoped provider sync. Selection/event filtering remains separate from collapse.
- **Gmail archive preserves the local message object.** Removing INBOX now records an explicit archived state and updates label membership instead of deleting the message, preserving its ID, annotations and thread history. Apply migration `0119_gmail_archive_state.sql` before rollout.
- **Microsoft Graph calendar delta now uses only the documented beta contract.** Reduced events are read back in full; `GRAPH_CALENDAR_DELTA_VERSION=v1.0` is rejected before an unsupported request is sent, pending live-tenant validation.
- **Microsoft Graph event expansion no longer turns read failures into deletions.** Rate limits, authorization failures, timeouts and provider errors leave synchronization incomplete instead of creating false tombstones.
- **Graph `Prefer` headers are merged, and Google occurrence edits preserve explicit recurrence null.** Paging/time-zone preferences no longer suppress immutable-id mode, and clearing recurrence is not treated as continuation of the old series.
- **Calendar occurrence retries consult the mutation journal before live occurrence lookup.** A retry after a master split can use the stored occurrence identity instead of incorrectly returning `OCCURRENCE_NOT_FOUND`.
- **Calendar split recovery no longer creates on an empty bounded search.** An accepted create with a lost response remains `outcome_unknown`; Graph remainder creates also carry a stable journal operation transaction ID.

- **A DAV collection's write permission is discovered from the collection itself.** The source's permission was
  asserted as writable for every CalDAV and CardDAV collection, so the interface offered edits the origin then
  refused. Both pulls now ask the collection (`PROPFIND` with `current-user-privilege-set`) and record what it
  answers: a set that grants `write`, `write-content`, `write-properties` or `bind`/`unbind` is writable, a set that
  names only read privileges is read-only, and a server that does not answer leaves the assumption in place rather
  than being guessed at — assuming read-only there would refuse writes that work. The refusal path remains as the
  second line of defence: a `403` (or a `501`/`505`) from a write records the collection as read-only. **Not yet
  validated against a live DAV server**: the interpretation is pinned by unit tests over server documents and the
  wiring by the CardDAV pull's own test, but the shape a real Nextcloud/Radicale owner answers with has not been
  observed here.
- **A provider message's identity is no longer rounded when the ingest rules address it.** A provider row's
  derived `uid` can exceed what a JavaScript number holds exactly — the Gmail sync writes 19-digit values, and the
  value seen in the case that exposed this was `3724290043493249425`. The ingest path coerced it with `Number(...)`
  before handing it back to the action port, so the port resolved a row that does not exist: the action failed,
  the mail stayed where it was, and nothing was logged. The engine now carries the transport's own coordinate
  unchanged (a string where the row stores one) and the port compares it as the column does.
- **Inbox rules on native accounts are opt-in, and why.** The block list runs there (blocking a sender is an
  explicit instruction, and the defect was that it did nothing), but the rule engine is off unless
  `PROVIDER_NATIVE_RULES=1`. A rule can be global and can delete mail, so enabling it by default would change what
  an existing Gmail or Microsoft account does the moment this release is installed — applying rules it never ran
  before, including a delete the user wrote while only IMAP accounts existed. That is a destructive change nobody
  chose, so it is a switch an operator sets deliberately. When it is on, a rule's move, archive, label, read/star,
  delete and forward all travel through the provider port, and the run's result says `rulesSkipped` when the switch
  is off so the reason is visible rather than guessed.
- **Inbox rules and the block list now run for Gmail and Microsoft accounts.** They only ran for IMAP accounts,
  because the engine acted through the IMAP manager; a native account stored its mail and applied nothing, so a
  blocked address kept arriving and a user's rules never fired. Both now run on the INBOX rows a native
  synchronisation has just stored, in the order the IMAP path uses — block list first, then rules — handed a port
  that speaks to that provider. A blocked sender's message is moved to the account's trash (or deleted when the
  account has no trash), and a rule's move, archive, label, read/star and delete reach the provider through the
  same port; a rule that forwards uses the forwarder, which already reads a native message's body through its own
  provider reader. A failure is logged and never fails the synchronisation that stored the mail. Not yet validated
  against a live Gmail or Microsoft mailbox: the rule actions are exercised by unit tests and by the provider
  services the routes already use, so the first real-account run should be watched (the diagnostics report each
  account's last error per feature). The end-to-end case that first reported a blocked message disappearing was
  the *fake* being unfaithful, not the synchronisation: it kept listing the message under INBOX after the move, so
  the run's own reconcile correctly treated the locally re-filed row as one the provider no longer holds. With a
  fake that reflects the move — INBOX before, TRASH after — the message is moved, survives the run and is filed in
  Trash, and the run deletes nothing. The case is committed, so that behaviour is now pinned rather than assumed.
- **Every Microsoft contact folder is now synchronised, each into its own address book.** Only the default folder
  was pulled, so a contact kept in a second (or nested) folder never appeared. The folders — including one level
  of children, which is how contact folders nest — are discovered and each becomes its own local book with its own
  delta cursor and its own enabled/write-back choices. The default folder runs first and its failure is still
  reported, while a failure in an additional folder is recorded in the run's `errors` and the remaining folders
  still synchronise, so one broken folder cannot hide the others.
- **A CardDAV contact's address and version at its source are recorded while pulling it.** The write-back resolves
  a contact through `remote_object_links`, and the pull never wrote those rows: it fell back to scanning the whole
  address book for the UID and had no ETag to present as a precondition. Each card's own href and the ETag it was
  read at are now stored with it, in the same transaction as the contact, and the links of cards that leave the
  snapshot are retired, so a write cannot address a resource the book no longer holds. Together with the earlier
  transaction fix, that closes DAV-04.
- **Microsoft contacts are pulled from the mailbox's real contact folder.** The synchronisation addressed the
  folder as the literal `contacts` — `/me/contactFolders/contacts/contacts/delta` — which asked Graph for a folder
  whose id is the string "contacts" and which the service cannot resolve: unlike a mail folder, a contact folder
  has **no well-known-name property** (the same assumption that had to be removed from the mail-folder request
  under GRAPH-01). The folder is now discovered from `/me/contactFolders`, its real id is used for the delta and
  for every contact write, and the existing collection is re-pointed to that id rather than duplicated, so its
  local book, delta cursor, enabled flag and write-back choice all survive. The literal is gone from the code
  paths entirely: a folder id is required, and a caller without one is refused rather than sent a guessed path.
  Still open: contacts in additional (non-default) folders are not yet pulled into their own address books.
- **"This and following" no longer restarts the repeat count when the editor sends the rule.** The composer
  copies the series' own recurrence into the editor for a "this and following" change, so the rule that arrives
  with an edit carries the **series'** count, not the remainder's. It was applied verbatim, which restarted the
  series from the split: editing a series of twelve occurrences at the fourth left the remainder repeating twelve
  more times instead of the eight that were left. A supplied count now loses the occurrences the earlier part
  keeps, matching the behaviour when no rule is sent, and a count that cannot be derived is refused before
  anything is written rather than producing a series that disagrees with itself.
- **A connected account whose first synchronisation failed is picked up again instead of staying empty.** The
  schedule selected connections through the collections they already held, so discovery was reachable only from a
  collection that already existed: a connection whose initial run failed — or a process that restarted before it
  finished — had nothing to be found by and was skipped forever, leaving the mailbox, calendar or address book
  empty until the user acted. The target query now also selects active connections that hold **no collection at
  all**, and the run refreshes them through the same mail adapter that discovers before it pulls (labels for
  Gmail, folders for Microsoft), so there is still one discovery path. Holding nothing is the durable retry
  signal — it survives a restart with no extra bookkeeping — and each attempt's outcome is recorded where every
  other run's is, in `sync_states`, so a persistent failure is visible in diagnostics rather than silent. A
  connection whose collections are all disabled or unlinked is still out of the schedule: the user's own choice
  is what made them unusable, and re-running discovery must not overrule it. Calendar and address-book discovery
  stay what they were — started by the user connecting those services — so this does not create collections
  nobody asked for.
- **The Microsoft calendar delta request no longer sends parameters the delta function rejects.** The page request
  combined `events/delta` with `$select` and `$top`. Microsoft documents `$select`, `$expand`, `$filter`,
  `$orderby` and `$search` as unsupported for the delta function (on events and on a calendar view), and pages a
  delta round with `Prefer: odata.maxpagesize` rather than `$top`; the request was one the contract cannot
  answer. It now sends only the documented preference, together with the UTC time-zone preference the instances
  call already uses so an occurrence's identity is compared in one frame. This does **not** yet resolve the
  remaining part of the finding: the item-delta form this projection needs (it returns series masters, where a
  calendar view returns occurrences) is documented as beta-only on the pinned `v1.0` contract, and choosing
  between a beta read and a windowed redesign needs validation against a live tenant rather than a blind switch.
- **A CardDAV pull no longer overwrites contacts that belong to Google or Microsoft.** With duplicate handling set
  to "merge", a card whose email matched a contact in another book was written onto that contact with no check of
  who owned it. A Google or Microsoft contact is synchronized with its provider and this pull has no write-through
  to it, so the change existed only locally and the provider's next sync reverted it — whichever edit came second
  was lost silently. A merge now applies only to a book this pull may write (another DAV book of the same source,
  or one of the user's own local books); a provider-owned duplicate is left untouched and the incoming card is
  created as its own contact, so both copies survive.
- **The address books appear as soon as a CardDAV source is connected.** Connecting pulls the server's address
  books, but the panel that did the connecting never told the screen, so the books the user had just connected
  did not appear until the page was reloaded by hand — which is what made DAV look like an import rather than a
  source. The source now reports connect, synchronise and disconnect, and the contacts screen reloads its books
  and its list in response.
- **A CardDAV pull is applied as one transaction, so a failure can no longer leave a book half-written.** The
  delete of the rows a snapshot no longer lists, the upserts, the merges and the new sync token ran as separate
  statements. The delete has to come first — a uid or email freed this round must not collide with an incoming
  card — but without a transaction it became visible on its own, so a failure halfway through left the address
  book missing contacts until the next successful pass. All four now commit together or not at all.
- **A CardDAV address book no longer reads "never synchronised" and now has a sync action.** The books manager
  knew only about Google and Microsoft: for a book whose source is CardDAV it computed no state and offered no
  action, so a source that had just run still showed "never", and the only way to synchronise it was the separate
  DAV section. The manager now names its sync target from the book's own source, and the contacts page reads the
  DAV source's status so a DAV book reports its real last sync (or the failure code) and can start a sync from
  its own panel. Which source owns a book decides the action, never the provider a book resembles.
- **A Microsoft reply is now created as a reply, not as a new message carrying headers Graph ignores.** Replies
  were staged the same way as any new message, with `In-Reply-To` and `References` put into
  `internetMessageHeaders` — but Graph's JSON contract accepts only custom headers whose name starts with `x-`,
  so those two were never honoured and the message had no threading relationship the provider recognised. A send
  now carries a semantic kind (new/reply/reply-all/forward, derived when the client omits it) and the answered
  message's provider id when it belongs to the same mailbox; the transport stages those with the provider's own
  `createReply`/`createReplyAll`/`createForward` and then patches the draft with the composed content. A reply to
  a message that lives in another mailbox is deliberately not modelled as a provider reply rather than borrowing
  an id from a different mailbox, and it no longer sends headers that would be dropped.
- **A disabled address book is no longer pulled, on a manual run as well as on the schedule.** The calendar half
  of this was fixed earlier; contacts were still synchronised whenever the connection was, so a book the user
  had switched off was written to from a manual "sync contacts" and could be re-created locally. Both contacts
  adapters now check the collection's own `enabled` flag and report `disabled: true` instead of pulling, leaving
  the book and its contents untouched.
- **A calendar-series change validates and builds both writes before the first one.** Splitting a series is two
  remote writes — truncate the master, then create the remainder — and the master used to be truncated before
  the request was even checked for the values it needs, or before the remainder payload was built. A request
  that could never succeed therefore still ended the earlier part of the series. Everything is now validated and
  built first, so a refusal writes nothing. Making the two writes resumable (a durable multi-stage operation
  with per-step results) is still open.
- **"Push: available" no longer stands in for a channel that is not delivering.** The push model collapsed a
  subscription's real state — `renewing`, `failed`, `removed` all became `missing` — and the mail schedule was
  labelled `scheduled_and_push` for every native transport, whether or not a subscription existed. A mailbox
  that only polled therefore read as if instant sync were on. The model now reports each subscription status as
  itself, with a `degradedReason`, the subscription's expiry and last notification, and the schedule label is
  derived from the schedule's own setting and the subscription state: `disabled` when the schedule is off,
  `scheduled_and_push` only when a subscription is actually active, `scheduled` otherwise. The account card reads
  that model instead of the shorthand text, so the line says "not enabled — polling", "renewal error" or
  "polling fallback" as the case is.
- **A calendar link records the provider's version instead of a local hash.** `remote_object_links.remote_version`
  was filled with the SHA-256 of the locally merged iCalendar — a *local* fingerprint that also changes when
  local formatting or local components change — and the only reader that treats that column as a remote ETag is
  the CalDAV write-back, which could therefore send a precondition the provider never issued. Calendar links now
  store the provider's own version (Google's `etag`, Graph's `changeKey`) and nothing when the provider exposes
  none; the local hash stays where it belongs, on the local `calendar_events.etag`.
- **Editing an occurrence that a provider moved far from its original date no longer fails.** Finding the
  provider's id for an occurrence listed a one-day window around the original start, so an exception moved by a
  week was never in the answer and the edit was refused as "occurrence not found". The narrow window is still
  tried first, and a wider (bounded) one only when it found nothing. Two related comparisons were also wrong: a
  date-only match was accepted for *timed* occurrences, so any instance on the same day counted, and a Microsoft
  `originalStart`, which carries no time-zone offset, was parsed in the server's local zone rather than as UTC,
  which made the comparison depend on where Inboxora runs.
- **Splitting a calendar series no longer restarts it or shifts it by a day.** Three defects met in the same
  path. A continued series copied the original rule verbatim, so splitting a series of ten occurrences at the
  fourth created a remainder with ten more instead of the seven that were left. The all-day case wrote the
  series end as a UTC date-time even though an all-day series has a DATE start, which RFC 5545 forbids and which
  named the wrong day. And a Microsoft series ended the earlier part on the previous *UTC* day, which is off by
  one whenever the series' zone is ahead of UTC — a 00:30 Europe/Warsaw occurrence already sits on the previous
  UTC date. The remainder now keeps only the occurrences the earlier part does not (counted by expanding the
  rule), the end value follows the start's type, and the Microsoft end date is the previous calendar day in the
  series' own time zone. A split at the first occurrence, or one whose remainder cannot be represented, is
  refused **before** anything is written rather than leaving a truncated series behind.
- **A deleted Microsoft folder no longer stays a sync target or blocks the whole mailbox.** Folder discovery
  updated the folders the provider listed and did nothing about the ones it no longer had, so a folder deleted
  at the provider stayed a target, kept being synchronised and answered 404 — and because the account's folder
  loop had no error boundary, that single 404 ended the run for every other folder too. A complete folder
  snapshot now retracts the links it does not list (they stop being targets and the next discovery drops them),
  and one folder that cannot be synchronised no longer aborts the others: the failure is counted and logged.
  A lost lease or an unusable connection still stops the run, since those are not one folder's problem. The
  folder walk also reports whether a guard cut it short, so a truncated list is never treated as authoritative.
- **A synchronisation that lost its lease can no longer overwrite a newer one.** Every adapter writes provider
  data in page-sized transactions, but only Gmail renewed its lease and none of them re-checked the generation
  before writing. A run that was superseded — its lease expired while it waited on the network, and another
  worker took over — could still commit its page over the newer projection, and the generations only mattered
  for the cursor. Each page application now runs through a fence: the same statement renews the lease and takes
  the sync-state row lock, and the generation is re-checked inside the writing transaction, so a superseded
  worker is refused and stops applying data. The network request stays outside the transaction, so no lock is
  ever held across a provider call, and a lost lease is reported as `SYNC_LEASE_LOST` rather than as a provider
  failure.
- **An uncertain send can no longer become a silent duplicate.** Two gaps made the same mistake. The server's
  idempotency fingerprint did not cover the message being answered, so two different replies with identical text
  shared it and the second replayed the first delivery instead of being sent (or refused); the answered message
  is part of the request now, and the older fingerprints stay compatible only for a send with no reply context,
  where they are unambiguous. The composer, on its side, cleared its idempotency key as soon as the server
  answered `SEND_OUTCOME_UNKNOWN`, which turned the user's next ordinary click into a fresh send; the key is kept
  so that click lands on the same durable intent and is refused. Sending a second copy is now a separate,
  explicit action that names the duplicate risk and only then mints a new key.
- **One throttled mailbox no longer pauses every other synchronisation.** The schedule kept a single
  installation-wide "next allowed" timestamp: any rate-limited collection pushed the whole pass out for every
  user, provider and collection, and because every adapter reported its own lease conflict as `RATE_LIMITED`,
  even two workers refreshing the *same* collection triggered it. The backoff is now per connection and
  collection kind, honours the provider's own `Retry-After` (bounded and jittered), and clears when that
  collection succeeds. A lease conflict is reported as its own `SYNC_ALREADY_RUNNING` code and is not treated as
  throttling at all: another worker is already refreshing that collection, so the pass leaves it alone and
  nothing else waits.
- **Google contacts deleted while the sync token was invalid are removed again.** The People API reports an
  out-of-date token in the structured error details as `EXPIRED_SYNC_TOKEN`, which the client did not read — it
  recognised only HTTP 410, so a rebuild could be missed — and the rebuild itself only upserted whatever it read,
  so a contact deleted during the gap stayed locally for ever. The structured signal now triggers the rebuild
  whatever status carries it, and a complete rebuild reconciles: contacts it no longer lists are removed and
  their links kept as tombstones, scoped to that address book so another source is untouched.
- **Moving a message between folders no longer deletes its local copy.** A Microsoft folder delta reports
  `@removed` both for a real deletion and for a message that moved out of that folder. The sync deleted by
  account and provider id alone, so when the destination folder's delta had already re-homed the message, the
  source folder's removal deleted it — a correctly moved message disappeared. The deletion is now scoped to the
  folder the delta was read from, so a move converges on one message in the destination whichever delta is
  applied first.
- **The Graph contact request no longer asks for a property the API does not have.** The v1.0 `contact`
  resource has no `anniversary`, and the beta resource names it differently, so it was wrong in both versions
  and can fail the whole `$select` — the same class of mistake that stopped Microsoft mail folder discovery.
  Nothing is requested or sent for it now, and the local column is left untouched: a sync must not clear an
  anniversary the user or another source stored. Graph contacts therefore carry their birthday and every other
  supported field, without the anniversary.
- **A message priority chosen in the composer now reaches Microsoft.** The shared model carries `priority` and
  the SMTP renderer mapped it, but the Graph renderer dropped it, so a high or low priority message arrived as
  normal on a Microsoft mailbox. It is mapped to Graph's own `importance`.
- **A calendar the user disabled is no longer synchronised, and discovery no longer switches it back on.** Both
  calendar syncs selected the connection's calendars without an `enabled` filter — mail already had one — so a
  collection the user turned off kept being pulled and written to, and the "link repair" branch re-asserted
  `enabled = true` and `user_access = 'source'` on a half-finished link, undoing a user's choice. Discovery now
  touches only the provider's own facts (`source_access`, the provider's permission), and Graph refreshes that
  permission on an already-linked calendar too: Google did, Graph returned early, so a share whose write
  permission had been revoked stayed described locally as writable.
- **A listing that stopped at a page limit is no longer treated as the end of the list.** Every provider adapter
  caps how many pages one run reads, and several of them then went on as if the collection had been read
  completely: Graph mail and the Graph and Google calendar rebuilds reconciled deletions against a partial
  snapshot — so a message, contact or event that simply sat on an unread page was deleted locally — and the
  Google and Graph contact syncs reported a successful run whose sync token only ever arrives with the last
  page. Each adapter now returns an `incomplete` flag, skips the destructive reconcile and neither advances the
  cursor nor claims a successful synchronisation when the cap was reached; the next run re-reads from the stored
  token and finishes. The page cap is injectable, like the existing thread budget, so the path is provable.
- **An interrupted Gmail baseline re-reads the page it stopped on instead of skipping it.** The checkpoint stored
  `listing.nextPageToken` — the *following* page — so every thread of the current page that had not been read yet
  was skipped and never stored. It now re-reads the whole label from its first page, which is idempotent and lets
  the label reconcile against a complete snapshot. A budget that happens to end exactly on the last thread of the
  last page is also recognised as a finished label rather than a pause, which previously restarted that label on
  every run and never completed it.
- **Gmail history no longer advances the cursor past pages it did not read.** The history loop is capped, and
  leaving the cap with a page token still set meant the feed had not been read to its end; returning the last
  page's history id then skipped every change on the remaining pages for ever. Completion is now decided by the
  page token alone — many pages can describe the same few threads, so the distinct-thread guard cannot detect it
  — and an unread feed rebuilds from a baseline, which reconciles and captures a fresh history id.
- **A name collision no longer loses the whole discovery.** Several "the local name is taken, try the next
  suffix" loops caught PostgreSQL's `23505` and retried the INSERT on the same client inside the same
  transaction. PostgreSQL aborts a transaction after any SQL error, so the retry could only fail with `25P02`
  and the operation was lost — most reachably when a second provider calendar, address book or mailbox folder
  carries a name a local one already uses. Each attempt now runs under its own `SAVEPOINT`, so the failed
  statement is undone, the transaction stays usable and the suffixed retry actually runs.
- **A partially failed first calendar synchronisation is reported as a failure.** The calendar synchronizers
  resolve successfully while listing the collections they could not read in `errors` — one shared calendar that
  refuses access must not fail the whole consent — but the post-authorization finalizer looked only at
  exceptions, so the opener was told the connection was synchronised while a calendar had not been pulled. The
  errors are now treated as a partial failure: the result says `synchronized: false` with the provider's code,
  and each failed feature records its own state so the card names the part that failed.
- **A current synchronisation failure is no longer hidden behind an older success.** The service row decided
  "connected" before it checked the error, so a failure that arrived after a good run kept showing the green
  state. The failure now takes precedence — authorization, then the current error, then a completed run, then
  "pending" — while the genuine last-success time is still kept in the diagnostics.
- **A partial checkpoint is no longer recorded as a successful synchronisation, and a cleared cursor is actually
  cleared.** Two meanings were collapsed into one statement: `commitSyncCheckpoint` both stored progress and
  stamped `last_success_at`, and it wrote the cursor with `COALESCE($3, cursor)`, which cannot express "clear
  it". An interrupted first synchronisation that had stored one page therefore looked complete, and the baseline
  transition that means to drop a cursor the provider has invalidated silently kept the dead cursor and re-read
  it on the next run. Checkpoint fields now use explicit patch semantics (absent leaves the value, `null`
  clears, a string sets) and a separate `finishSyncRun` records completion; every provider pipeline calls it
  only after the whole declared scope was applied. `completed_watermark` and the page checkpoint follow the same
  rule.
- **The account card no longer reports "never" for a calendar or address book that did synchronise.** The
  diagnostics read `sync_states` by `account_id` and by the raw feature name, but mail state is the only state
  stored that way: the calendar synchronizers record the feature as `calendars` and store it per collection with
  no account id, and the contact state likewise. The query therefore matched mail alone, so a mailbox whose
  calendar and contacts had pulled data still showed "last synchronisation: never". The state is now read where
  it is written (mail by account, calendar and contacts by the verified connection) and the feature name is
  normalised.
- **"Calendars" and "address books" are counted as calendars and address books.** The calendar count was every
  collection of the connection — folders included, which is where "6 collections" came from — and the address
  book count compared `kind` to `contacts`, a value the schema does not allow, so it was always zero. Each group
  now carries only collections of its own kind (`calendar`, `address_book`), and a linked calendar or
  address-book collection counts as a scheduler target even though those collections carry no account id.
- **The reported sync pipeline follows the provider.** A single shared coverage string reported Gmail's
  `history` for a Graph mailbox, whose pipeline is `messages`; the name now comes from the provider that owns
  the feature.
- **Microsoft mail folder discovery asked v1.0 for a field only beta has.** The folder listing selected
  `wellKnownName`, which the `mailFolder` resource exposes in the beta endpoint but not in v1.0 — the endpoint
  this adapter is pinned to. That is a contract violation a strict service answers with `400`, and even when it
  is tolerated the property is absent, so the Inbox/Sent/Trash/Spam/Drafts roles were never recognised and
  Microsoft mail could not be mapped onto the local folders the rest of the application reads. The listing now
  selects only v1.0 properties and resolves each role through `GET /me/mailFolders/{well-known-name}` — the
  documented v1.0 way to address those folders — matching a role by the returned id, never by a display name
  that changes with the mailbox language. A well-known folder the mailbox does not have is skipped; any other
  failure still fails the discovery rather than silently producing a mailbox with no Inbox.
- **"Reconnect" on an account card finishes instead of waiting forever.** The card's connect action asks for one
  consent covering the whole mailbox (`account_enable`), but both OAuth start routes kept a narrower allow-list
  of purposes that did not contain it, so the value was silently rewritten to a plain "new account" flow. That
  flow only stores the authorization, never runs the mailbox's first synchronisation, and its result carried no
  account id — so the card that started it could not recognise the completion and stayed on its waiting state.
  The purpose list is now one shared source of truth used by both providers, by the browser and the device flow;
  an explicitly unknown purpose is rejected with `400` instead of being reinterpreted; and migration
  `0115_oauth_account_enable_purpose` widens the database `CHECK` that rejected the value as well.
- **Reconnecting a mailbox can no longer attach a different provider account.** The callback wrote
  `email_accounts.provider_connection_id` without comparing the identity the provider had just returned with the
  one the mailbox was already bound to, so choosing another account in the provider's own window silently bound
  this mailbox's local data to that account's token. The write now happens in the same transaction as a check of
  the stored issuer, subject and Microsoft tenant; a different identity is refused with its own message and the
  mailbox is left untouched. A re-authorization of the *same* identity — a renamed or aliased address, the case
  the relocation exists for — still works.
- **A duplicated OAuth callback no longer reports success while the first is still working.** The callback reuses
  the flow row when its one-time state has already been consumed, and treated both `completed` and `exchanging`
  as success. A reload or a provider retry could therefore announce a finished connection while the first
  callback was still exchanging the code, and a later failure had no way back to that message. Only a terminal
  `completed` flow now reports success (naming the account), and an in-progress one reports a distinct
  non-terminal state so the card keeps waiting instead of being told the wrong thing.
- **The contacts CardDAV section shows words, not key names.** Six of the fourteen labels that section reads —
  server address, user name, password, synchronise now, connecting, disconnecting — were never added to the locale
  files, so the interface rendered `admin.integrations.carddav.serverUrl` and its siblings. All nine languages now
  carry them.
- **Provider mail is polled every two minutes, not every fifteen.** With no active push subscription the polling
  interval *is* the delivery latency, and fifteen minutes replaced an IMAP fetch that ran every few seconds: a new
  message took "kilkanaście minut" to appear unless the user refreshed by hand. The default is now two minutes;
  `PROVIDER_SYNC_INTERVAL_MINUTES` overrides it and `0` still disables the schedule.

- **A failed first synchronisation is recorded where the card reads it.** The live report was "authorized,
  last synchronisation: never" with no error anywhere: the first run of a calendar or contacts consent threw
  before the sync's own failure recorder was reached, or recorded its error under a coverage the diagnostics do
  not read, so the card showed nothing and the cause had to be guessed. The post-authorization finalizer now
  writes the failure into the feature's own pipeline state (`events`, `personal`, `history`/`messages`), which is
  what the account diagnostics read, and the provider's code is what appears there.
- **CardDAV is managed only from Contacts.** The address-book manager has a Sources section that adds, syncs and
  removes a CardDAV server, so the settings screen no longer carries a second, user-level copy of the same
  connection — the same rule that puts a calendar's sources on the calendar screen. Its now-unused locale keys are
  removed from all nine files.

- **A native account keeps no IMAP or SMTP endpoint.** Both cutovers moved the transport but left `imap_host`,
  `imap_port`, `smtp_host`, `smtp_port`, `auth_user` and `auth_pass` on the row, so the settings showed
  "IMAP imap.gmail.com:993 / SMTP smtp.gmail.com:587" for an account that reads and sends through the provider
  API — fields the transport no longer uses and cannot be edited to any effect. The cutover now clears them, which
  also removes a stored app password from a mailbox that authorizes through OAuth. The account details bar renders
  `Transport: Gmail API` / `Transport: Microsoft Graph` instead of a host and port for those accounts.

- **A reply always carries its threading edge, even when the client's payload does not.** The live case was every
  reply sent from the conversation view arriving with neither `In-Reply-To` nor `References`, so the Sent copy
  orphaned in a conversation of its own while the message it answered stayed alone: the query on the live database
  showed every Inboxora-written `Sent` row with a `Message-ID` and an empty `in_reply_to`, and the raw headers
  confirmed it. The composer now names the message it answers (`replyToMessageId`, the stored row), and the send
  route reads that row's own `Message-ID` (and the References chain, parent's references plus the parent, per RFC
  5322 §3.6.4) when the payload carries no edge — scoped to the caller's own account. The header no longer depends
  on any single client path carrying the value through.

- **The canonical Microsoft callback is served by the Graph flow again.** The legacy mailbox sign-in in
  `oauth.ts` still owned `GET /oauth/microsoft` and `GET /oauth/microsoft/callback`, and that router is mounted
  **before** the provider router — so it served the Graph flow's canonical callback. The Graph flow's own state
  was therefore never found, and every Microsoft calendar or contacts consent ended with "Invalid OAuth state —
  please try again" regardless of what was fixed in the Graph handler: the code that stores the grant, runs the
  first synchronisation and reports the outcome never ran. The two obsolete browser routes are removed (Microsoft
  mail is Graph-native and the account card starts `/oauth/provider/microsoft`); the device-code routes remain for
  the legacy IMAP path, with the token helper they use kept in place. A regression case pins that the path is free
  and that the legacy state error cannot return.

- **A consent says which way it failed, and a repeated callback is no longer reported as one.** Every state that
  was not accepted produced the same "Invalid or expired authorization state", which cannot distinguish a state
  that was never issued from one that expired and from one that a **second** callback presented after the first
  had already stored the grant. Browsers do hit a callback twice (a reload, back/forward, a provider retry), so a
  consent that had succeeded showed an error the user could do nothing about. The callback now reports the
  flow's own state: a repeated callback for a completed or in-flight authorization answers as the success it is,
  an expired one says the authorization took too long, a declined one says so, and only a genuinely unknown state
  asks the user to start again from the account card.

- **A native mailbox is found through the connection that holds its collections, so mail is fetched again.**
  The mail syncs resolved their mailboxes with `email_accounts.provider_connection_id = <the connection being
  synced>`. An identity can have more than one connection row — the one its cutover created and the one a consent
  stored scopes on — and the scheduler walks the connection holding the collections while the account records the
  consent's. When those differed, the sync found **no mailbox at all**: it logged nothing a user could see, wrote
  no error and fetched no mail, which is the reported "total silence" for Gmail and Microsoft. The lookup now
  matches the account by its link **or** by the connection's verified identity, so a mailbox is synchronised
  whichever of its identity's connections the scheduler is walking. Pinned on PostgreSQL: an account linked to a
  different connection of the same identity is still listed for the connection that holds its collections.

- **A consent that fails now says so on the account card.** The popup posted `oauth_error` and only the settings
  screen listened for it, while the account card listened for success alone — so a consent that Microsoft or
  Google refused (a redirect URI that is not registered for that client, a denied consent) closed the tab, left
  the "finish in the new tab" notice up and changed nothing else. It read as "I clicked Connect and nothing
  happened". The card now clears that notice and shows the provider's own reason, and a successful consent
  clears an earlier failure.

- **A calendar or contacts consent now points the mailbox at the connection its grant was stored on.** The
  reported symptom was mail working while a calendar or contacts consent appeared to grant nothing: the card kept
  saying `Calendars.ReadWrite` was missing. A mailbox records the connection it was moved with, and the consent
  stored its scopes on the connection that identity resolves to; when those are two rows for one identity, the
  features were read from the wrong one. All three completion sites (Google, and Microsoft's browser sign-in and
  device code) now re-link the target mailbox to the connection they stored the grant on, inside the same
  transaction, so the authorization and the features can no longer diverge. Pinned on PostgreSQL: an account
  pointing at a stale connection reports the feature as unauthorized with the scope missing, and once it points
  at the identity's connection the accumulated grant authorizes calendar and contacts with nothing missing.

- **Published `:dev` revision.** Frozen code SHA `f0eba45c`, built for `linux/amd64` and `linux/arm64`: backend
  `sha256:8314505d…`, frontend `sha256:911b65fd…`. Verified on the published pair: fresh smoke (health, version,
  UI root, register, login, `/api/auth/me`, accounts, calendars, address books, 117 migrations, 0 restarts) and an
  upgrade smoke from a 4.0.4-state database (110 → 117 migrations, healthy, 0 restarts).

- **A failed mail sync says why, instead of `INTERNAL_ERROR`.** Both mail syncs classified only their own
  provider's API error, and an authorization failure — a missing scope, a revoked grant, a refresh that the
  provider refused — arrives as a `ProviderAuthError`, which is neither. Every such failure was recorded as
  `INTERNAL_ERROR`, which is the one code that tells a user nothing; the calendar and contacts syncs already
  reported it correctly. Both mail syncs now classify `ProviderAuthError` by its own code at both failure sites
  (folder discovery and the message page), so the diagnostics show `PROVIDER_AUTH_REQUIRED`,
  `INSUFFICIENT_SCOPES` or `REAUTH_REQUIRED` and the action that follows from it. `INTERNAL_ERROR` is left for an
  exception that is genuinely unexpected.

- **The automated-series mode cannot merge ordinary human mail.** `automated_series_mode = 'strict'` is the one
  path that can place two messages in the same conversation without an RFC edge, because the ingest adopts the
  previous series' conversation. Pinned on PostgreSQL, through the real ingest, for a generic IMAP account with
  the mode enabled: two ordinary messages that share a subject and carry no authenticated sender evidence stay
  two conversations. The decision itself already requires authenticated sender evidence on both sides, matching
  sender and recipient signatures and a matching references anchor, so subject alone is never enough.

- **One Microsoft identity keeps one connection across its consents.** Pinned on PostgreSQL: a mail consent, then
  a calendar consent, then a contacts consent all resolve to the same `provider_connection` (the subject and
  issuer identify it, and signing in with another alias of the same account does not fork it), the account's
  `provider_connection_id` still points at it, one Graph grant holds `Mail.ReadWrite`, `Mail.Send`,
  `Calendars.ReadWrite` and `Contacts.ReadWrite` together, a later consent that returns no refresh token does
  not clear the first one, and the account card then reports mail, calendar and contacts as authorized with no
  missing scopes.

- **The account card updates itself when its authorization finishes.** The OAuth popup now hands the opener the
  provider, the purpose, the account and whether the first synchronisation ran (never a token or a connection
  id), and `AccountProviderServices` reacts only when the message comes from its own origin and names **its own**
  account: it clears the "finish in the new tab" notice and refetches the features, the diagnostics and the
  account list, so a calendar or contacts row changes without a page reload — and an authorization for another
  mailbox cannot make this card claim a result it does not have.

- **A consent now runs the synchronisation it implies, immediately.** Connecting a calendar or contacts left the
  feature authorized and empty until a scheduler tick: the live report was a Google calendar with six
  collections and "last synchronisation: never", and contacts authorized with no address book. Both provider
  callbacks (Google, and Microsoft's browser sign-in and device code) now call one finalizer after storing the
  grant, which runs the first calendar, contacts or mail-baseline synchronisation for the purpose the flow
  carried. The grant is never rolled back because that run failed: the outcome is reported as `authorized` with
  `synchronized`/`syncErrorCode`, and the callback hands the opener the provider, the purpose, the account and
  those three facts — never a token — so the account card can update without a page reload.

- **Published `:dev` revision.** The image now contains the fixes for the alias send, the contacts manager's
  close and compact trigger, Gmail mail polling (`mail_label`), the diagnostics reading the message pipeline,
  the account-to-connection resolution, and the per-feature `authorized`/`synchronized`/`syncPending`/
  `syncErrorCode` state.

- **The scheduler's target query is confirmed against the collections the providers actually create.** A native
  Gmail connection whose mail collection is a `mail_label` linked through `local_folder_id` reaches
  `listProviderSyncTargets()` and runs the Gmail message sync, a Graph `mail_folder` collection does the same,
  and a collection with no local link stays out of the list. Pinned on PostgreSQL, so the polling fallback
  cannot silently lose a mailbox again.

- **Mail diagnostics report the message pipeline, not the discovery step.** A feature writes more than one kind
  of run: Gmail's label discovery records `labels` and its message/history pipeline records `history`, Graph's
  folder discovery records `folders` and its messages record `messages`. The per-account diagnostics read the
  newest row for the feature, so a discovery run was reported as a completed mail synchronisation — the live
  symptom `lastSuccessfulSync` set with `cursorPresent = false`, which is a label run with no history cursor
  behind it. The diagnostics now read each feature's own pipeline coverage (`history`/`messages`, `events`,
  `personal`), so discovery can never stand in for synchronisation and `cursorPresent` answers the question it
  claims to.

- **Gmail mail is polled again.** Google's label discovery records its collection as `mail_label`, while the
  scheduler's dispatcher only recognised Graph's `mail_folder`. A native Gmail connection therefore had no
  scheduled message sync at all: new mail appeared only after a manual synchronisation or a push notification,
  which is the "mail does not arrive by itself" a live round reported. Both collection kinds now run the Gmail
  label and message sync, so the polling fallback works with or without push.

- **Authorization and synchronization are reported as the two separate facts they are.** A service row knew
  only whether a grant existed, so a mailbox whose provider authorization had succeeded but whose first
  synchronization had failed was shown as "not connected" — which sends the user to reconnect an account that
  is already authorized. Each feature now carries `synchronized`, `syncPending` and `syncErrorCode` beside
  `authorized`, and the account card renders four states: not connected, connected, connected with a
  synchronization in progress, and connected with a synchronization failure (which names the code).

- **An account resolves the connection it was actually moved with.** The account's provider features were
  matched to a connection by comparing the mailbox address with the connection's `provider_user_id`. Microsoft
  reports the mailbox's primary address there, so a consent granted while signed in with an alias — or for a
  mailbox whose primary address differs from the one the account stores — resolved to no connection, or to a
  second connection holding only that feature's scopes. The card then read "missing Calendars.ReadWrite" while
  the grant existed. The connection the account records (`provider_connection_id`) is now authoritative and the
  verified address is the fallback, so mail, calendar and contacts of one identity are read from one
  connection.

- **A message sent from an alias leaves as that alias, or fails visibly.** The Graph payload carried no `from`
  at all, so Graph sent as the mailbox's primary address: the composer showed `kamil.maciag@outlook.com` and the
  recipient saw the primary identity, with nothing in the interface to say the choice had been ignored. The
  selected sender is now the payload's `from.emailAddress.address`, and a mailbox that may not send as it gets
  Graph's own refusal reported as `SEND_AS_DENIED` instead of being flattened into "insufficient scopes" (which
  sent users to re-authorize an account that was already authorized) and instead of a silent fall back to the
  primary address.
- **The contacts manager can be closed.** The panel was rendered unconditionally, so closing it changed the
  state and left the dialog on screen — it opened and could not be dismissed. It now exists only while it is
  open, which makes the X, Escape, the backdrop and the mobile Back action all work. Its trigger is a compact
  icon button (34 px desktop, a 44 px touch target on mobile) with an accessible name and tooltip, instead of a
  full-width labelled button competing with the address-book strip.

- **The contacts manager is a panel, not an ellipsis menu.** The `⋯` control held a dozen unrelated actions
  with no way to tell which address book each applied to. It is replaced by a manager that lists the books with
  their source, visibility and read/write state, and shows the selected book's settings in sections: general,
  synchronisation, write-back, DAV, import/export formats (Google CSV, Outlook CSV, vCard) and a danger zone.
  A provider collection no longer offers what only a local book can do — it cannot be renamed, imported into or
  deleted here, and it says so — and the last local book cannot be deleted. Connecting Google or Microsoft
  contacts is still done on the mailbox card in Settings → Accounts, never from this panel.
- **A failed calendar or contacts synchronisation says what failed.** "1 failure" is replaced by the first
  concrete reason: a missing scope names the scope and the service to reconnect, an authorization the provider
  refused shows its code, a rate limit says to wait, and a provider error shows its status. When a run had more
  than one failure, the count of further failures follows. The synchronisation is also refused before the
  request when the grant cannot authorize it, so a certain 403 is not spent on a round trip.
- **Each account shows its own provider diagnostics.** A collapsed section on the account card reports the
  connection (provider, identity, status), and per feature — mail, calendar, contacts — whether it is
  authorized, which scopes are missing, when it last succeeded, its last error code, whether a synchronisation
  cursor exists, and its push and schedule state. It is read from the server for that account alone, and no
  token, secret or provider payload is part of it.

- **A sender's name is decoded with the charset its header declares.** Every RFC 2047 encoded word was decoded
  as UTF-8, so a message whose client used a legacy Polish charset — ISO-8859-2, or Windows-1250 as Outlook
  emits — produced replacement characters: `Kamil Maciąg` arrived as `Kamil Maci?g` in the message list, in the
  reading pane and in a reply that reused the name. UTF-8 mail was unaffected, which is why the fault looked
  intermittent. The declared charset is now honoured through the same decoder the body path already used, a
  language tag on the label is ignored (`=?utf-8*en?Q?...?=`), and an unknown label falls back byte-for-byte
  instead of decoding twice as UTF-8.

- **Authorizing one Google (or Microsoft) feature no longer revokes another.** A provider connection keeps one
  grant per audience, and Gmail, Calendar and People share the Google audience (as Graph's mail, calendar and
  contacts share Microsoft's). Storing the newly granted scopes verbatim therefore replaced the whole list: a
  mailbox authorized for Gmail stopped being authorized for its calendar the moment the calendar consent
  landed, which is exactly the shape a live acceptance round reported as "0 calendars, failures: 1". The
  stored scopes are now the union of what the connection already held and what the authorization returned,
  with an explicit `dropScopes` input for the case where the provider itself reports a revocation.

- **A database from an earlier `:dev` could still hold legacy provider ids behind the unique index.**
  Correcting migration 0108 fixes an upgrade from 4.0.4, but a database that had already applied the *first*
  revision of 0108 (recorded under its old checksum, so the corrected file is not re-run) kept the legacy
  X-GM-MSGID values on its Gmail IMAP accounts while the index existed. A later IMAP COPY or a new label can
  insert a second physical row for a message whose provider id is already present, which failed with `23505`.
  New migration `0114` applies the same normalisation unconditionally, so the state no longer depends on which
  revision of 0108 a database ran: it is a no-op on a clean 4.0.4 upgrade, clears the leftovers on an earlier
  `:dev`, and never touches a native account. An `UPDATE … SET NULL` cannot violate the index, and no row,
  `uid`, `folder`, `thread_key`, `provider_thread_id` or Conversation Engine value is changed.
- **Upgrading an existing 4.0.4 database could stop at migration 0108.** The migration created a unique
  index on `messages (account_id, provider_message_id)` as if that column had always been a native provider
  identity. It had not: it arrived with Conversation Engine v2 as *threading evidence*, and on a Gmail IMAP
  mailbox it holds X-GM-MSGID, which is mailbox-wide — so the same message legitimately carried the same id
  once per folder/label copy (INBOX, `[Gmail]/Important`, `[Gmail]/All Mail`, custom labels) because the
  relocate/COPY path preserves it. A real mailbox with 19231 such rows and 7445 distinct ids failed the index
  with `23505`, and the backend stopped there on every start. The migration now clears that column for the
  accounts whose own transport is the legacy one (`mail_transport` NULL or `imap_smtp`) before creating the
  index, leaves it untouched for accounts already on a native transport, and touches nothing else: no row is
  deleted and `provider_thread_id` (X-GM-THRID), `thread_key`, `uid`, `folder`, `message_id` and every
  Conversation Engine column keep their values. Gmail threading is unaffected. Covered by a 4.0.4 → 4.1.0
  upgrade integration test that builds the historical schema with the production migration runner and
  upgrades it the way the backend does at start-up.

- **Google mail was not in the scheduled refresh.** The Microsoft side refreshed mail on the schedule and
  the Google side did not, so a Gmail mailbox was only synchronised when someone asked for it or when it had
  push. Both are refreshed now, which is also what makes polling a real fallback for Gmail.
- **"Sync this folder" opened an IMAP session for a native account.** The on-demand folder sync addressed its
  account by id without asking which transport owned it; it now dispatches through the provider, and the IMAP
  path refuses a native account as a second line of defence.

- **An inbox rule can forward mail from a native Gmail account.** Forwarding a message from a
  Gmail-API account was refused ("Forwarding from a gmail_api source is not supported yet"), which made rule
  forwarding — one of the account's core features — regress on the transport the migration recommends. The
  forwarder now reads the body through the same Gmail reader the message view uses, reads attachments through
  the shared source dispatcher, and sends through the account's own transport seam: no IMAP session is opened
  and no SMTP fallback exists for a native account. Microsoft Graph and IMAP/SMTP keep their behaviour.
- **"Sync this folder" on a native account no longer tries IMAP.** The on-demand folder sync addressed its
  account by id without asking which transport owned it, so a Graph or Gmail account would have been read over
  IMAP. It now dispatches through the same provider target the manual sync uses, and the IMAP path refuses
  loudly as a second line of defence.

- **A truncated series could carry both `UNTIL` and `COUNT`.** Ending a series before an occurrence set the
  boundary but left the original occurrence count on the rule, and RFC 5545 forbids the pair; a client that
  validates the rule rejects it. The count is now dropped when the boundary is set, leaving one end.
- **A provider collection write could not be journalled for contacts or calendar events** (the provider's
  identifier was written into the journal's local-resource column); the local id is recorded and the provider
  id travels in the payload and the remote-object link.
- **A Google collection could never actually be opted in for write-back.** The Calendar and People syncs
  recorded the collection as read-only at the source, which made the write-back switch refuse every Google
  collection. They now record what the provider reports (a calendar's `accessRole`, the People API's answer
  for the user's own contacts) and refresh that fact without touching the user's choice.


- **A provider contact or calendar-event write could not be journalled at all.** The provider-operations
  journal stores Inboxora's local resource id, but the Microsoft write paths wrote the *provider's* id into
  it, so every contact and calendar-event update or delete failed at the database before reaching Microsoft.
  The journal now records the local id and the provider id travels in the payload and the remote-object link.
- **A Google collection could never actually be opted in for write-back.** The Calendar and People syncs
  recorded the collection as read-only at the source, which made the write-back switch refuse every Google
  collection. They now record what the provider reports (a calendar's `accessRole`, the People API's answer
  for the user's own contacts) and refresh that fact without touching the user's choice.
- **Contacts had no write-back switch.** The per-collection opt-in existed on the calendar surface only: the
  address-book list did not return the collection a book belongs to, and the address-book menu had no control,
  so writing a pulled Google, Microsoft or external CardDAV book back to its source was reachable only through
  the API. The list now reports each book's collection and the capability model's read-only verdict, and the
  menu offers the same switch the calendar sidebar does.
- **An external CalDAV/CardDAV collection had no link for the write-back switch**, so the write-back could not
  be enabled for any real collection even though the client was implemented. The external syncs now create
  the source connection and collection link for every collection they import, and a real-PostgreSQL suite
  proves the link, its idempotency and the writable/read-only decision per source kind.
- **A provider collection was advertised as DAV-writable when the DAV handlers cannot write it.** The DAV
  access mode was computed from the adapter's write-through flag, so an opted-in Graph or Google collection
  could be written over DAV and applied locally, where the next provider sync discards it. The DAV mode now
  requires the DAV channel to be able to forward the write, so a provider collection is DAV read-only while
  remaining writable over the web interface.
- **A Microsoft account could be silently switched by a cutover that named another mailbox's connection.** A
  migration whose explicit connection does not belong to the account's own address is now refused by name
  unless the operator deliberately overrides it.
- **An inbox rule that forwards mail opened IMAP for a native account** and then hit the transport's
  deliberate refusal, so the forward could not work. It now reads the source message over the account's own
  transport and dispatches through the send seam; an accepted forward is recorded as sent, a definite refusal
  releases the reservation for a deliberate retry, and an unknown outcome stays pending so a later run
  reconciles instead of sending twice.
- **Bulk read/unread opened an IMAP connection for a native account** and reported success regardless of the
  outcome; every message-mutating route now dispatches on the account's transport.
- **The message list opened an IMAP session for a Microsoft Graph account** on every listing; body prefetch
  now follows the account's transport.
- **A provider calendar rebuild did not reconcile.** When the provider rejects the sync cursor, the rebuild
  now removes what the provider no longer reports instead of leaving stale events behind.
- **An oversized message rejected by the forwarded-attachment backstop answered without a domain code**, so a
  client had to match English text; every size refusal now carries its code, dimension and byte figures.
- **A blind recipient could have been dropped from the delivered copy.** The composed artefact no longer
  carries a `Bcc:` header, so the accounting counts what is actually sent and blind recipients live in the
  delivery envelope only.
- **A draft whose identity is a large numeric id could not be reopened.** The draft identity parser now
  accepts the numeric-string form the database returns.

### Security

- **Blind recipients never travel in a composed artefact.** The `Bcc:` header is stripped where the message is
  composed and measured, so a buffer handed to a transport cannot disclose the blind recipient list. The
  Gmail API is the documented exception in the other direction: its message resource has no envelope field and
  its send delivers to the addresses in the headers, so that arm keeps `Bcc:` and relies on Gmail to keep it
  off delivered copies; a test asserts a blind address appears in no visible field.
- **DAV application passwords can only narrow access.** A password's ceiling is combined with the collection's
  own mode so it can never widen what a collection or its source allows, and a provider-sourced collection
  refuses writes whatever the password permits.
- **External DAV and ICS sources are validated and their credentials encrypted.** Server URLs are checked
  against the connection policy (public hosts require HTTPS; plaintext is allowed only for a private address
  when the administrator enables it), and stored credentials remain encrypted at rest.
- **Provider routes are ownership-scoped.** Collection lookups, notice suppression and migration all filter by
  the signed-in user, and a foreign account or collection is answered as not found.

## [4.0.4] - 2026-09-18

### Changed

- The desktop (Electron) build now draws an integrated title bar instead of the OS window
  frame, so Inboxora's own bar reaches the top edge: Back, Forward, Search (the existing
  Inboxora search, also on `Ctrl+E` / `Cmd+E`) and Settings. Window controls stay native
  through Electron's Window Controls Overlay, so minimize / maximize / close and
  close-to-tray are unchanged, and the bar's colours follow the active Inboxora theme
  (light or dark) without a restart. The web/PWA build and the Android build render no
  desktop title bar.
- Back / Forward in the desktop title bar walk Inboxora's own view history (mail → message →
  Calendar → Contacts → Settings, including the selected account, folder and open message)
  instead of the browser's navigation history, which only ever contained login/OIDC pages
  because Inboxora swaps application state rather than loading documents. A restored message is
  re-resolved by its exact row id first and, only when that row is gone, by its durable reference
  — the RFC `Message-ID` header when it is known, scoped to its account, else the row id — then
  parked where the reading pane can find it. So "Back" returns to the exact copy the user was
  reading (the same Message-ID can exist in INBOX and Archive, and the durable lookup prefers the
  INBOX one), and still finds the message after a move or re-sync gave it a new physical row id.
  Settings opens as an overlay *below* the bar, so the arrows and search stay usable while it is
  open.
- The visible `File / Edit / View / Window / Help` menu bar is removed on Windows and Linux.
  Its accelerators are re-registered on the window — `Ctrl+R` reload, `F11` full screen,
  `Ctrl+W` close (still hide-to-tray), `Ctrl+M` minimize and `Ctrl+,` Change Inboxora Host —
  and native clipboard shortcuts are unaffected; Change Host and Quit remain in the tray, and
  macOS keeps its system application menu.
- Desktop native notifications are now controlled by Inboxora instead of being unconditional.
  The preference lives in Settings → Notifications → *System notifications* and is stored
  locally per installation (`desktopNotifications.enabled`, default on) in the Electron config
  under `app.getPath('userData')` — never synced as an account setting and independent of
  VAPID. The Electron main process reads it before showing anything, so turning notifications
  off blocks them on every path, not just in the React layer.
- Inside the desktop shell the Web Push / VAPID settings section is replaced by the
  system-notification settings, the app no longer registers its service worker there (it
  existed only for Web Push), and an existing Web Push subscription left by an earlier desktop
  build is unsubscribed and unregistered on first run. Electron shows native notifications only
  from the Inboxora WebSocket, so a single message can no longer produce two operating-system
  notifications. Browser and PWA Web Push are unchanged.
- The desktop notification status line no longer claims more than it knows. `Notification`
  support, the Inboxora switch and the operating-system state are reported separately; on
  Windows the OS state is read from the notification registry instead of being assumed from
  support alone, and the wording is "enabled in Inboxora" until a test notification is actually
  confirmed. The state is re-read whenever the window regains focus — which is exactly what
  happens after using the "open system notification settings" shortcut — and a confirmed test
  outranks a stale reading, so the card cannot keep reporting a state the user already fixed.

### Added

- Desktop notifications settings section (Electron only): enable/disable, an honest status line,
  and a *Send test notification* button that goes renderer → preload → IPC → Electron
  `Notification`. The result is what the operating system reported — `confirmed` only after
  Electron's `show` event, a distinct "sent but not confirmed" state when no event arrives, and
  the failure reason otherwise — so a silently blocked Windows toast is visible instead of
  reported as success. A shortcut to the operating system's notification settings is always
  available where the platform provides one (Windows and macOS), not only after a failure.
- The Windows desktop build can now be chosen as the default email app and `mailto:` handler
  from Inboxora itself. Settings → Notifications → *Default email app* reports whether Inboxora
  is the current handler, offers *Set as default*, and opens the Windows default-apps page —
  the per-app page on Windows 11, the general list on Windows 10 — where the user confirms the
  choice. Windows 10/11 do not let an application make itself the default, and the card says so
  instead of implying otherwise. The status requires a *complete* registration (the `mailto`
  association, the `RegisteredApplications` entry and the launch command), so a partially
  written one is not reported as registered — not even when Windows still points at Inboxora,
  which would otherwise claim a default that cannot work and hide the repair. On Windows the app
  no longer writes Electron's legacy `HKCU\Software\Classes\mailto` handler: it registers only
  its own ProgID, so launching Inboxora offers it as a *choice* instead of claiming the generic
  key, and the installer removes a legacy handler left by an earlier build (only while it is
  still Inboxora's own command). The installer and the app both register the
  email-client capabilities (now including `ApplicationIcon`) and the `Inboxora.mailto` ProgID,
  and the shell is told the associations changed (`SHChangeNotify(SHCNE_ASSOCCHANGED)` with
  `SHCNF_FLUSH`) after installing and after re-registering; the in-app re-registration waits for
  that notification (bounded, best-effort) so the Default apps page opened right after it
  already shows the new state.
- Scoped Electron IPC for the desktop features — notification settings/test, mail-handler
  settings/registration and title-bar theming — exposed through the sandboxed preload, with
  sender *and* sender-frame-origin validation in the main process (the same webContents also
  hosts the setup page and, during an OIDC login, the identity provider's document) plus strict
  validation of every accepted value.
- Regression tests: `frontend/packages/electron/desktop-settings.test.cjs` (notification
  preference, overlay-theme validation, menu/overlay platform policy, Windows registry state
  parsing), `frontend/src/utils/desktopShell.test.ts` (shell detection, title-bar height
  contract, theme-colour parsing), `frontend/src/utils/viewHistory.test.ts` (the Back/Forward
  history rules), `frontend/src/components/desktop/useAppViewHistory.test.ts` (Back/Forward
  restore driven through the real store actions, including a message whose folder page was
  replaced and the session/navigation guards around an in-flight lookup) and
  `frontend/src/utils/desktopWebPushCleanup.test.ts` (the Web Push migration).
- The canonical repository is now a standalone GitHub repository,
  [`Dragonk/Inboxora`](https://github.com/Dragonk/Inboxora), which is no longer a fork of MailFlow
  and is no longer part of its fork network. Git history, branches, tags, release assets, labels
  and repository settings were carried over 1:1; the previous repository is archived read-only as
  [`Dragonk/Inboxora-archive`](https://github.com/Dragonk/Inboxora-archive). No application code,
  database schema, migration or deployment configuration changed.
- Operator action after the move: the repository Actions secrets were re-created in the new
  repository — `MAILFLOW_ANDROID_KEYSTORE_BASE64`, `MAILFLOW_ANDROID_KEY_ALIAS`,
  `MAILFLOW_ANDROID_KEY_PASSWORD`, `MAILFLOW_ANDROID_STORE_PASSWORD`, `ANDROID_DEV_KEYSTORE_BASE64`,
  `MAILFLOW_WINDOWS_CSC_LINK`, `MAILFLOW_WINDOWS_CSC_KEY_PASSWORD`, `INBOXORA_GPG_PRIVATE_KEY` and
  `INBOXORA_GPG_PASSPHRASE`. Secret values are not readable through the GitHub API, so the Android
  and Windows material was re-created from the local signing archive in `.toolchain/release-signing/`
  (gitignored) and the GPG key was generated for this purpose.


- Signed release artifacts: every publish run attaches a GPG-signed `SHA256SUMS` manifest covering
  the Linux `.deb`/`.rpm`, Windows `.exe` and Android `.apk`/`.aab` files, together with the public
  key as `inboxora-signing-key.asc`. Verify a download with
  `gpg --verify SHA256SUMS.asc SHA256SUMS && sha256sum --check --strict SHA256SUMS`. The signing key
  is committed at [`docs/keys/inboxora-release-signing.asc`](keys/inboxora-release-signing.asc)
  (RSA 4096, `Kamil Maciąg (Inboxora) <kamil.maciag@outlook.com>`, fingerprint
  `B26C 6D74 C04C E0B8 3648 16D9 2C96 71F8 1ED3 2471`, expires 2029-09-17).
  The step fails the release if the manifest is empty or does not match the artifacts.
- Windows installers are Authenticode-signed using `MAILFLOW_WINDOWS_CSC_LINK` (base64 PKCS#12) and
  `MAILFLOW_WINDOWS_CSC_KEY_PASSWORD`; the certificate subject is
  `O=Inboxora, CN=Kamil Maciąg, emailAddress=kamil.maciag@outlook.com`. Known safe limitation: that
  certificate is currently self-signed, so SmartScreen still reports an unknown publisher — replace
  it with a CA-issued code-signing certificate (or Azure Trusted Signing) before relying on it for
  public trust.
- Linux package integrity: the `.deb`/`.rpm` files are covered by the signed `SHA256SUMS` manifest;
  they carry no embedded `debsigs`/`rpmsign` signature yet.
- The `Release` workflow can now be dispatched for an existing tag (`workflow_dispatch` with a `tag`
  input) to (re-)publish the versioned container images (`vX.Y.Z`, `X.Y.Z`, `latest`) from this
  repository without moving or re-pushing the tag. The run asserts that the tag exists and that the
  checked-out revision is exactly the tagged commit before building.
- Pull requests are reviewed by CodeRabbit before merging. `.coderabbit.yaml` turns on automatic
  reviews for PRs targeting `dev`, keeps the legacy `CodeRabbit` commit status as the required-check
  surface, and adds path filters plus project-specific review instructions (migration discipline,
  privacy/idempotency boundaries, no swallowed errors). The `Inboxora PR gate` ruleset on `dev` and
  `main` requires that status, the core CI checks, one approving review and resolved review
  conversations. The ruleset starts in `evaluate` mode and is switched to `active` once the
  CodeRabbit GitHub App is installed, so the gate cannot block merges in the meantime.

### Fixed

- Android workflows no longer fail on `android-actions/setup-android@v3`: the action's default
  package list still contains the legacy `tools` SDK package, which Google removed from the SDK
  repository, so `sdkmanager` aborted with `Failed to find package 'tools'`. Both
  `publish-apps.yml` and `android-dev-build.yml` now request only `platform-tools`.
- Android release builds no longer ship a lower `versionCode` than the previously published APKs.
  The code came from `github.run_number`, which restarts whenever a repository is re-created: after
  the move to the standalone repository, 4.0.3 was built with `versionCode 2` and Android rejected
  the package as a downgrade over the installed 4.0.2 (`versionCode 9`). The code is now derived
  from the version itself (`major * 1e6 + minor * 1e4 + patch * 1e2`, minus 50 for pre-releases),
  so it is stable across repositories and strictly increasing along the release line; 4.0.3 is
  rebuilt with `versionCode 4000300`. Covered by `set-app-version.test.cjs`.

## [4.0.3] - 2026-09-18

### Fixed

- Remove automatic physical-message relocation based solely on Message-ID. Two distinct copies that
  share an RFC Message-ID (self-sent Gmail, mailing-list mirrors) now persist as separate physical
  rows keyed by `(account, uid, folder)`; Conversation Engine logical dedup handles the grouping.
- Start IMAP IDLE explicitly on persistent sync connections instead of relying on ImapFlow's delayed
  auto-IDLE, which never fired at the supported 15-second sync interval. Adds observability for
  accounts that support IDLE but never entered it.
- Refresh each non-INBOX folder's STATUS watermark after LIST and skip on-demand sync when the server
  UIDNEXT, message count, and unseen count match the cache. New `folders.uid_next` column; folders
  with advanced UIDNEXT are queued for a metadata sync even though only INBOX is IDLE-monitored.
- Fix STATUS gate self-cancellation: `uid_next` is now the watermark of the last completed sync, not
  the last observed STATUS, so detecting a change no longer writes the new value before the fetch runs.
- Harden explicit IDLE: track `idleAttemptedAt` separately from `idleEnteredAt` (health check uses the
  latter), and guard concurrent `_enterExplicitIdle` calls with a per-account single-flight promise.
- Add a one-time post-relocate repair: per account, a SEARCH-ALL/UID-diff pass over every
  selectable folder re-fetches only the missing UIDs (including old holes a bounded recent-window
  scan would never revisit). Completion is recorded in the new `account_maintenance_state` table
  (migration `0096`) — never as a pseudo-folder row, which `syncFolders()` would prune and
  `backfillAllFolders()` would try to SELECT on IMAP. The in-process guard covers only runs in
  flight, so failed runs retry on the next tick instead of waiting for a restart; each folder is
  re-diffed after repair and the marker is written only when every folder verifies clean, so a
  parse failure that leaves a UID missing does not mark the account repaired.
- Fix a double IMAP MOVE in `moveSpamCopy()`: the old body fired `moveMessage()` once inside an
  eagerly-started promise and a second time for the first caller. The method now issues exactly
  one MOVE per physical copy, coalescing concurrent callers onto the same promise (the pipeline
  keeps its own single-flight; the manager map guards direct callers), with regression tests for
  single-caller, concurrent-callers and reject paths.
- Harden antispam auto-move: automatic MOVE is INBOX-only (classification/tagging still runs
  everywhere; Sent, Archive and custom folders are never auto-moved), and the physical row is
  re-read immediately before the MOVE — a copy relocated by Inbox Rules / the Block List, deleted,
  or given a user override in the meantime is skipped, so the override always wins including
  under races.
- Project `m.spam_verdict` / `m.spam_score_ml` in the flat and threaded list queries,
  `GET /mail/thread/:threadId`, `GET /mail/messages/:id` and `GET /mail/resolve-message` so the
  mounted `SpamBadge` actually receives data end-to-end (including the threaded final projection
  from `ranked`, not just the `deduped` CTE).
- `POST /api/spam/retrain-now` retrains only the caller (available to every user, matching the
  per-user SpamSettings UI); fleet-wide rebuilds move to admin-only `POST /api/spam/retrain-all`.
- Concurrent auto-move callers share the first caller's outcome verbatim instead of reporting
  `moved=true` for a revalidation-skipped move; the post-relocate repair no longer marks an empty
  local folder list as complete and runs under the per-host background-connection budget.
- Gate ML maturity on distinct usable samples: `retrainFromRecords` counts unique messages (by
  Message-ID, else account/uid/folder) with real features per class into new `spam_models`
  `usable_spam` / `usable_ham` columns (migration `0097`); ML activates only at `>= minRecords`
  usable samples with a minimum of each class (default 10), so one mail confirmed 50x or 50 spams
  with zero hams stays rules-only, and legacy featureless rows no longer mature the model.
  Manual feedback is persisted through `recordManualFeedback`, which runs the training_log INSERT
  (now carrying a stable `training_identity`, migration `0098`) and the incremental model update
  inside one per-user serializer hold — concurrent mark-spam clicks on the same mail cannot both
  mint a distinct sample, and a repeat confirmation is logged without changing the vocabulary or
  the usable counters.
  Full retrain groups rows by `training_identity` with latest-decision-wins: a Spam→Ham correction
  moves the sample and retrains the vocabulary on the newest label only, independent of row order.
- Make the training identity stable for messages without a Message-ID: the normalized content hash
  now takes precedence over the `(account, folder, uid)` triple, so a Spam→Ham correction keeps ONE
  identity instead of splitting the same mail into two samples after the server re-keys folder+UID.
  SQL normalization is unified with the TypeScript rule (migration `0099` re-derives identities on
  databases that applied the first `0098` revision; the replaced unreleased `0098` checksum is
  accepted so those databases keep booting).
- Give manual feedback latest-decision-wins semantics in the incremental model too, not only after a
  full retrain: `recordManualFeedback` reads the latest prior decision for the identity (regardless
  of label), then either adds a new sample, logs a repeat confirmation without touching the
  vocabulary or usable counters, or rebuilds the model from the log when the label flips. The whole
  sequence now runs in one database transaction (`withTransaction`), so the training row and the
  model row commit together — the incrementally maintained model equals the post-retrain model, and
  ML can no longer mature prematurely between a correction and the next retrain.
- Add `messages.spam_score_blended` (migration `0100`), written by the classifier and projected
  through the flat/threaded list, thread, message and resolve-message queries. `SpamBadge` now shows
  the score the verdict was actually decided on; rows classified before the column existed show the
  chip without a percentage instead of the misleading ML-only number.
- Report antispam maturity in `SpamSettings` from distinct usable samples (with a per-class
  breakdown and the raw feedback-event count as context) instead of the raw row count.
  `GET /api/spam/status` derives maturity from the configured thresholds and the usable split;
  `PATCH /api/spam/thresholds` validates `minRecords`/`softRecords`, enforces
  `softRecords >= minRecords`, and drops the dead `hardRecords` key; `spamModelStore` per-user
  lock map entries are released after each run.
- Keep the other accounts' antispam training effective after a per-account reset:
  `POST /api/accounts/:id/spam/reset-training` now deletes that account's feedback rows and
  immediately rebuilds the per-user model from the remaining records (falling back to rules-only
  when nothing is left to learn from or the rebuild fails) instead of deleting `spam_models`
  outright, which left every other account untrained until the next scheduled retrain.
- Add a hybrid antispam classifier (deterministic 14-rule engine + per-user multinomial Naive Bayes):
  rules always on, ML joins at the configured `minRecords` (>= 50 default), verdict at the configured
  `spamThreshold` (>= 0.85 default), auto-move at the configured `autoMoveThreshold` (>= 0.95 default)
  with ML backing only; manual /spam and /ham write one atomic training row with mark-time features
  (also on the already-in-folder path) and train incrementally through a per-user serializer; a
  staggered hourly single-flight scheduler rebuilds models with exponential time decay and awaits slow
  users instead of overlapping; ingest tagging is fire-and-forget and backfill defers auto-move to
  avoid IMAP connection storms; auto-moves resolve the full account row, share one in-flight MOVE per
  physical copy, and keep folder badges in step; `GET /api/spam/explain` answers from stored
  `spam_details`; `users.preferences.spamEnabled` (default on) plus per-account `antispam_enabled`
  (default off, opt-in, settable via `PUT /api/accounts/:id` and the account form alongside
  `trusted_authserv_id`) gate automatic classification; only `contacts.is_auto = false` plus own
  addresses feed the contacts ham signal.
- Add a React Error Boundary at the entrypoint so a render-time exception shows a translated
  recovery screen with a reload action instead of a blank page.
- Add a `pageshow` persisted handler to the WebSocket wake effect so returning from BFCache reuses
  the existing refresh-and-reconnect path instead of staying silent.
- Warn before downloading attachments classified as potentially dangerous (executable, script, shortcut
  extensions and matching media types); the download still proceeds after explicit confirmation and the
  Download-all ZIP path cannot bypass the prompt.
- Mount the `SpamSettings` status/master-switch/retrain panel as a third sub-tab (Antyspam) under
  Settings → Rules, next to Rules and Block List, with a settings-search index entry and locale keys
  in all 9 locales.

### Notes

- Includes database migrations `0094_folder_uidnext_status.sql`, `0095_spam_classifier_v2.sql`,
  `0096_account_maintenance_state.sql`, `0097_spam_model_usable_counts.sql`,
  `0098_spam_training_identity.sql`, `0099_spam_identity_rederivation.sql` and
  `0100_message_spam_score_blended.sql`, applied in order;
  apply before running workers or accepting outbound mail. The antispam auto-move is opt-in per
  account (`email_accounts.antispam_enabled`, default off) behind the per-user master switch
  (`users.preferences.spamEnabled`, default on). No other configuration is required.

## [4.0.2] - 2026-09-17

### Fixed

- Apply the public calendar-feed request budget before database lookup, preventing a flood of syntactically valid unknown tokens from exhausting PostgreSQL.
- Preserve partial SMTP recipient results through post-send failures and keep a partial-send composer open
  with only rejected recipients for a safe retry.
- Prevent stale account and deep-link callbacks from writing into a later SPA session; preserve navigation only
  for the user who stored it.
- Release IMAP connection markers after every setup failure, including DNS resolution failures.
- Retire failed, timed-out and terminating calendar projection workers before draining queued work.
- Atomically claim calendar invitation outbox entries, persist partial recipient failures for targeted retry, and
  prevent overlapping drains from issuing duplicate invitations.
- Reject incomplete AI chat-completions SSE streams instead of converting upstream EOF into a synthetic success.
- Apply Microsoft integration settings exactly as saved, including clearing omitted fields at runtime.
- Detect lost idempotency-lease ownership and prevent same-process automatic duplicate sends while the SMTP
  outcome is uncertain.
- Preserve recipient header roles on partial-send retry, including BCC-only delivery; scope delayed compose and
  API-auth callbacks to their originating session.
- Store idempotent send intents durably with request fingerprints, retain ambiguous SMTP outcomes for manual
  reconciliation, and reject changed requests that reuse a key.
- Make calendar invitation delivery durable across deletes, partial failures and recovery: checkpoint accepted
  actions, retain missing-sender work, and use an atomic completion marker. Invitation requests without a client
  key now receive a server operation key and follow the outbox path.
- Fail closed for edits or cancellations of invited recurring occurrences, where a correct attendee notification
  cannot be generated.
- Keep an invitation outbox action uncertain after ambiguous SMTP or post-SMTP database loss; it is no longer
  automatically resent. Explicit SMTP rejections, including temporary 4xx failures, remain retryable.
- Snapshot autosave input so edits made while a draft request is in flight remain dirty and are saved by the next
  autosave rather than being silently treated as persisted.
- Mark calendar invitation delivery uncertain only after SMTP transport preparation succeeds; DNS, credential,
  TLS-policy and MIME preparation failures remain retryable without issuing SMTP.
- Return the persisted calendar invitation status when an idempotent retry cannot acquire its claim, preserving
  uncertain delivery warnings instead of falsely reporting active processing.
- Prevent draft-save acknowledgements from restoring newer To/CC/BCC edits or closing a composer with changes
  made while a save-and-close request was in flight.
- Keep the previous draft's account and mailbox identity through a sender-account change, preventing a UID
  collision from deleting an unrelated draft in the destination account.
- Preserve durable invitation-cancellation statuses in calendar responses and retry the same cancellation outbox
  operation instead of falsely reporting uncertain or processing delivery as sent.
- Keep calendar cancellation delivery checks separate from event edits, so reopening an event shows the durable
  status without discarding a later title, time or description change.
- Bind every destructively handled draft to its persisted UIDVALIDITY epoch, retaining the draft rather than
  deleting a reused UID after a mailbox reset.
- Preserve BCC recipients and the historical draft identity when reopening a saved draft, while discarding late
  draft-open responses after an authentication-session change.
- Clear only the completed cancellation operation's prior failure message after a successful retry.
- Preserve the selected alias, reply headers, editable body format, signature and quoted reply material when reopening drafts; reject an unavailable alias rather than silently falling back to the primary address.
- Replace every cached draft field from an authoritative APPEND snapshot, preventing UID reuse after a mailbox epoch reset from inheriting prior recipients.
- Apply the same fail-closed selected-alias validation to sending and draft saving.
- Keep each reopened draft in its saved text/HTML format through SMTP MIME generation, including HTML quotes and inline images, while preserving literal legacy API text when the format flag is absent.
- Preserve canonical plaintext signature text through draft reopen and send, including line breaks, and structurally convert legacy HTML-only signatures with block and line-break boundaries during upgrade.

### Notes

- Includes database migrations `0085_calendar_invitation_outbox_claim.sql`,
  `0086_calendar_invitation_outbox_deleted_event.sql`, `0087_send_idempotency.sql` and
  `0088_calendar_invitation_outbox_completion_checkpoint.sql`,
  `0089_calendar_invitation_outbox_uncertain_dispatch.sql`,
  `0090_calendar_cancellation_outbox_reference.sql`,
  `0091_draft_uidvalidity_identity.sql`, `0092_draft_bcc_addresses.sql` and
  `0093_draft_composition_metadata.sql`; apply migrations before running workers or
  accepting outbound mail. No new configuration is required.

## [4.0.1] - 2026-09-13

A patch release with **no new functionality**. The whole application — backend and frontend — was
migrated from JavaScript to TypeScript, and every defect the migration surfaced was fixed in the
code instead of being silenced with type-checking suppressions.

### Why this release exists

The codebase was plain JavaScript with no compiler in the loop, so a wrong property name, a missing
import, a callback the caller never passes, or a comparison that can never be true only failed at
runtime — usually only on the code path a user happened to hit, and often in a rare state.

The migration was therefore done the strict way: **no `@ts-nocheck`, no blanket `as any`, no
`@ts-ignore`**. The compiler had to be satisfied with real types and real fixes, which turned the
migration itself into an audit: the same work removed latent defects rather than hiding them.

### Changed

- **Backend and frontend sources are 100% TypeScript** — `backend/src` 312 `.ts` files and
  `frontend/src` 239 `.ts`/`.tsx` files, with **0 `.js`/`.jsx`** implementation files; Playwright
  specs and configuration are `.ts` as well.
- Both projects type-check cleanly in default strict mode (`tsc --noEmit` → 0 errors) and lint
  cleanly with `--max-warnings 0`.
- **No type-safety escape hatches remain**: 0 TypeScript suppression pragmas, 0 ESLint-disable
  pragmas and 0 explicit unsafe `any` escapes. `DbRow` is `Record<string, unknown>`, so dynamic
  SQL consumers declare or narrow every column they read.
- The backend is built with `tsc -p tsconfig.build.json` into `dist/`; `npm start` runs
  `node dist/index.js`, `npm run dev` runs `tsx watch src/index.ts`, and the Docker image
  builds and runs from `dist/`. The frontend entry is `frontend/src/main.tsx`; the Vite build
  is otherwise unchanged.
- Shared type infrastructure added: Express and session augmentations, typed `req.query` helpers,
  JSON response shapes for route tests, and the native-bridge globals.

### Fixed

Real defects found while typing the code — each is something JavaScript could not have caught:

- **An AI result component referenced `renderMarkdown` without importing it.** Every AI summary
  or custom action output would have thrown `ReferenceError: renderMarkdown is not defined`.
- **`onContextMenu` read `e.pointerType`**, which does not exist on `MouseEvent`. The guard
  meant to restrict the folder context menu to a desktop right-click was always true.
- **A test double returned an array where the production code expects a `Set`**
  (`resolveAllTrashPaths`); the caller uses `.has()`, so the wrong shape would have thrown.
- **`providerConversationMetadata` read a `references` field that `parseProviderMetadata`
  never returns** — a dead fallback that the type checker exposed.
- **`intervalMilliseconds` and `normalizeHref` returned `null`** while their contracts said
  `number`/`string`.
- **`listMessages` accepted both a quoted true string and a boolean** for `unreadOnly`
  and `threaded`; typing pinned the contract and fixed callers that passed the wrong one.
- **`computeThreadId` was called with an extra `subject` argument** its four-parameter
  signature ignored, hiding a mismatch.
- **`Date` objects were subtracted directly** in sorting and range code (for example
  `new Date(a) - new Date(b)`), which is only accidentally correct; replaced with `.getTime()`.
- **The draft and send paths passed the stream-transport message straight to `.on(...)`**, where
  the type is a union with `Buffer`; the message stream is now narrowed with a hard error.
- **Outbound-mail responses returned an `ok: true`-only shape** while the client read
  `sentCopySaved`/`sentFolder`.
- **Frontend style objects were untyped**, so `boxSizing` widened to `string` and cascaded into
  dozens of `CSSProperties` errors; the same pattern hid a missing `inert` attribute in the
  React 18 type definitions.
- Test doubles and fixtures that silently disagreed with the code they stand in for (a missing
  `verify()` on the SMTP transport double, `parseMessage` results without their required
  fields, mock return values without `rows`).
- **HTTP query parameters were treated as strings without validation.** Express can provide a
  string, an array or nested query data; shared `queryString`/`queryInt` guards now reject invalid
  shapes before they reach mail, auth and calendar services.
- **OAuth/OIDC, CardDAV, Todoist and AI provider payloads crossed the application boundary as
  unchecked values.** Each now has an explicit response/request contract and narrows external
  data before it is consumed.
- **Calendar projection and IMAP timeout promises inferred `unknown` or mixed result shapes.**
  The projection queue, provider profiles, mail append flow and sync planning now use declared
  result and option types, preventing invalid field reads and wrong callback contracts.
- **Conversation and message-action contracts disagreed across callers.** Optional copy/logical
  message identifiers, body snippets, mail options and read-state action inputs now match the
  behavior that production code implements.

- **Tailwind and the PostgreSQL workflow now follow the TypeScript migration.** Tailwind scans
  `.ts`/`.tsx` sources, while the PostgreSQL workflow invokes TypeScript scripts and test files
  through the project loader instead of deleted JavaScript paths.
- **SMTP and OAuth account handling is fail-safe.** Missing SMTP credentials return a controlled
  error; STARTTLS requires encryption; connecting Microsoft OAuth converts an existing password
  account to the correct OAuth provider.
- **Mail and calendar isolation/reliability defects are fixed.** The IMAP pool reserves slots before
  asynchronous connection work; custom-port IMAP accounts retain an explicit TLS choice; calendar
  workers retain per-request budgets and never reuse a shorter in-flight projection for a wider
  request.
- **Session and account security are preserved.** A user switch clears private mail, drafts, search,
  thread and notification state; active TOTP cannot be overwritten; directional control characters
  are removed from attachment names; explicitly cleared Microsoft settings clear the live runtime.
- **Delivery and AI policy behavior is explicit.** Partial SMTP recipient acceptance is returned to
  the caller, long sends renew ownership-checked idempotency leases, and every API-key AI request
  uses the current connection policy with a pinned, redirect-aware transport.
- **Conversation AI output is safe and usable.** It collapses with its message and renders sanitized
  Markdown, including sanitized Mermaid diagrams.

These fixes are documented here as the release record; no standalone migration report is kept at
repository root.

### Notes

- **No new features, no database migrations and no configuration changes.** Upgrading from 4.0.0 is
  a drop-in image update; no data, settings or DAV contracts are touched.
- **The dynamic SQL boundary is gone.** `backend/src/services/db.ts` no longer exports
  `type DbRow = any`; it is `Record<string, unknown>`, and the ~350 call sites that read dynamic
  rows now declare the columns they actually use. This was the single largest source of hidden
  type errors, and removing it surfaced **79 real backend findings** that `any` had been hiding.
- **Strict TypeScript is enforced by default.** The primary `tsconfig.json` in both projects
  enables `strict` and `noImplicitAny`; `npm run typecheck` and the compatibility
  `npm run typecheck:strict` command both report **0 errors** in backend and frontend. CI runs
  the strict typecheck before lint, tests and builds.
- **No type-safety escape hatches remain.** Source contains 0 TypeScript suppression pragmas,
  0 ESLint-disable pragmas and 0 explicit `any`/`as any` boundary escapes. Dynamic data is
  represented as `unknown` and narrowed at its boundary.


## [4.0.0] - 2026-09-11
This is the first release of Inboxora as a suite rather than a mail client. Inboxora began as an
independently developed fork of [MailFlow](https://github.com/maathimself/mailflow); 4.0.0 is the
point where it gained its own conversation engine, its own calendar and contacts, and DAV
endpoints.

> The exhaustive, change-by-change list against upstream MailFlow is published together with the
> release tag. This entry summarises the release by area; see
> [Release notes 4.0.0](wiki/Release-notes-4.0.0.md) for the rationale behind the major version.

### Added

- **Conversation engine** — server-side conversations, logical messages and physical copies;
  `Message-ID` identity with a fingerprint fallback; `In-Reply-To`/`References` parenting;
  provider thread mapping for Gmail (`X-GM-THRID`), Outlook (`Thread-Index`) and generic IMAP;
  manual merge, split, move, lock, include and exclude overrides; threading diagnostics; per
  account rebuild with dry-run mode.
- **Threaded list and conversation reader** — two independent preferences, inline thread
  expansion, lazy body loading, quote folding, per-copy actions with scope selection and
  per-copy read state.
- **Calendar** — local writable calendars; month, week, work-week and agenda views; day agenda;
  server-side recurrence expansion with exceptions and time zones; rich event descriptions;
  invitations sent by email with sequences, cancellations, idempotency and retry; invitations
  received by mail added to a calendar without an RSVP; generated Contact dates calendar;
  anonymous read-only `.ics` feed links.
- **External calendars** — read-only CalDAV and ICS/webcal sources with encrypted credentials,
  independent sync schedules and per-source status.
- **Contacts** — multiple address books, rich vCard fields, Google CSV import, Google CSV /
  Outlook CSV / vCard 3.0 export, contact dates without a year, search and pagination.
- **DAV** — CardDAV and CalDAV servers with `.well-known` discovery, ETag/If-Match conflict
  handling, sync tokens with tombstones and stable resource filenames; a remote CardDAV client;
  revocable DAV **application passwords** for devices.
- **Interface** — the Ink-based shell with resizable panels shared across Mail, Contacts and
  Calendar, compact mode, a phone layout with drawer navigation, floating actions, safe-area
  handling and prioritised system Back behaviour.
- **Platform** — installable PWA with an unread badge and Web Push; a Windows Electron desktop
  application; a native Android/Capacitor application with instant notifications through a bundled
  **ntfy** (UnifiedPush) server in the same Docker stack, with a WorkManager reconciliation
  fallback and local notification actions (Open, Reply, Delete, Star).
- **Settings** — a rebuilt settings surface with a DAV access tab, calendar defaults, nine
  interface languages, more themes, font pairings and a font-size scale.

### Changed

- Mail accounts support aliases, per-alias signatures, folder-role mappings with auto-detect and
  per-account unified-inbox inclusion.
- Sending is idempotent, distinguishes a failed Sent copy from a failed send, and reports
  actionable SMTP errors.
- Remote images are blocked by default with an explicit address/domain allow-list.
- Search, unread counts, rules and notifications were reworked around the unified inbox.

### Fixed

- Gmail thread alignment and live unread/push delivery.
- Calendar invitation delivery and retry, including cancelled and superseded invitations.
- DAV field mapping, resource filenames, sync tokens and conflict handling.
- Mobile Back handling, panel widths and calendar responsiveness.
- Mail reliability under sync failures and interrupted responses.

### Security

- DAV endpoints authenticate with dedicated, revocable application passwords only.
- Mail, DAV and calendar credentials are encrypted at rest with `ENCRYPTION_KEY`.
- Server connection policy gates private hosts, insecure TLS and non-standard ports.
- Message HTML renders without scripts in a sandboxed frame, with double sanitisation.

### Migration notes

- Database migrations run automatically on backend start.
- Existing preferences and legacy storage identifiers are preserved; the retained identifiers are
  documented in [`docs/technical-identifier-audit.md`](technical-identifier-audit.md).
- Threading is disabled by default, so an upgrade does not change how existing mail is displayed.
- **MailFlow 3.3.0 deployments can migrate in place without losing data.** The 50 schema
  migrations MailFlow 3.3.0 ships are byte-for-byte identical here, and this release only adds
  migrations on top. Only MailFlow 3.3.0 is a supported migration source; newer versions have not
  been tested. Keep `ENCRYPTION_KEY`, `DB_NAME` and `DB_USER`, note that `MAILFLOW_VERSION` became
  `INBOXORA_VERSION`, and follow
  [Migrating from MailFlow](wiki/Migrating-from-MailFlow.md).

### Additional 4.0.0 changes

#### Added

- **Separate light and dark theme defaults** — choose the theme used in the light appearance and
  the theme used in the dark appearance independently, and select a theme mode that follows the
  system colour scheme or forces light/dark. **Ink** is the default light theme and the new
  **Dark ink** is the default dark theme, so a fresh profile follows the system out of the box.
  A single theme chosen before this change is preserved as an explicit choice for its appearance.

- **Calendar subscriptions from Settings** — the Calendar settings tab now has a **Calendar
  subscriptions** section where an ICS/webcal feed is added by URL, next to a **Public holidays**
  picker that subscribes to the matching Thunderbird holiday calendar for a country. Inboxora still
  keeps no holiday data of its own: the country only selects the URL of the maintained read-only
  feed, which the normal external-calendar sync then pulls. See
  [External calendars](wiki/External-calendars.md).

#### Fixed

- **All-day and multi-day events stretch across the day in the week grids.** They were drawn as
  small chips in a thin row above the time grid; they now fill the full height of every day they
  cover, side by side when several overlap, and a multi-day event joins across the day columns
  instead of restarting in each one.

- **Message bodies no longer render black on dark.** An HTML mail is displayed in its own
  sandboxed document, which cannot inherit the app's colour tokens; its default text colour
  followed the operating system, so a message that declared no colours of its own was painted
  black on the dark appearance. The frame now declares the theme's colour scheme and, in a dark
  appearance, the surface and text colour it actually uses.
- **A message is adapted to the dark appearance instead of being repainted.** Deciding the
  reading canvas from "does this message declare any colours of its own?" was far too blunt:
  virtually every real message contains at least one dark colour (a footer, a legal line), so a
  dark theme rendered every message on a white page. The canvas now always follows the theme, and
  only the declarations that would be unreadable are adjusted — dark text on the dark surface is
  lifted to a readable light colour, and content inside a card the message painted itself gains a
  dark text colour so the theme's light default cannot land on it. Hue and saturation are
  preserved, so a muted footer stays muted. A message's own light panels are kept, because that
  is what its author intended.
- **A retracted invitation can be withdrawn from the calendar.** Cancelling an event in the mail
  reader previously only reported the cancellation. The panel now offers to remove the copy the
  message created, and refuses to remove an event the user has since taken ownership of or a
  cancellation older than the copy on file.

#### Changed

- **The mail-invitation panel is a compact action row.** It carries the date, the calendar and
  the action only; the title, location and description are no longer duplicated inside it, since
  the message already shows them above and below. Invitations already added report that state
  instead of offering to add them a second time.
- **External calendar sync cadence is editable per calendar.** The interval was already stored
  per source and defaulted to 60 minutes, but was neither surfaced nor changeable after creation;
  it can now be set from the source list (15 minutes to 24 hours).
- **The phone week grid opens on today and pans smoothly.** Week and work-week views are wider
  than a phone screen and previously opened on the first day of the week, hiding today behind a
  sideways swipe. They now open with today centred (or the selected day when today is not in
  view), and the grid scrolls in both directions from a single container — the nested pair of
  scrollers it used before made every horizontal swipe hand off between two elements and stutter.
- **Address books can be renamed.** The API already accepted a rename, but nothing in the
  interface reached it, so a book was stuck with the name it was created or imported under. The
  book menu now offers **Rename**, and creating a book uses the app's own dialog instead of a
  native browser prompt.
- **Standalone dropdowns match the interface.** A `select` placed outside a form — the calendar
  picker on a mail invitation, the external-calendar sync interval — rendered as raw platform
  chrome. They now share one themed control with the app's own arrow and focus ring.

#### Performance

- **Recurring events are now expanded ahead of time instead of while you wait.** A series has to
  be walked from its own start date — re-seeding the rule iterator at the requested window is not
  equivalent, and that was verified against the library rather than assumed. Measured at ~10-20 µs
  per occurrence, a daily series running since 2018 takes ~50-90 ms *every* time it is expanded, so
  a work calendar with twenty such series spent ~750 ms of CPU per cold view and forty spent
  ~1.4 s. Caching could remove the repetition but never the walk, which is why the first view of
  each month stayed slow. Occurrences are now materialised into a table in the background and a
  read is an indexed range scan: the same week went from ~745 ms of expansion to **3.5 ms**, with
  the query plan confirming a `Bitmap Index Scan` on the range index (0.14 ms execution). An event
  that has not been rebuilt yet is expanded on the fly exactly as before, so a lagging or failing
  worker makes the calendar slower — never missing an event. Any write marks its series for rebuild
  through a database trigger, which covers all eleven write paths including CalDAV and the external
  sync without depending on each one remembering to. See migration `0083`. The expansion runs
  on the projection worker pool, not the background thread: the first version expanded inline and
  froze the API, holding the event loop for the whole 429 ms of a four-series batch with zero
  timer samples recorded, against 5-7 ms through the pool.
- **The calendar no longer scans every event to find recurring ones.** The read paths selected
  "events in this window, plus every recurring series" and expressed the second half as a regular
  expression over the iCalendar body. No index can satisfy a regex over an unindexed column, so
  the database scanned every event the user owned and decompressed each body: measured on 20,000
  events this was a sequential scan that discarded all 20,000 rows and cost ~131 ms, before any
  recurrence was expanded, growing with mailbox age. Recurrence is now a stored, trigger-maintained
  column with partial indexes; the planner uses a BitmapOr of the range and recurrence indexes and
  the same query costs ~3 ms.
- **Expanded occurrences are cached for 30 minutes instead of 5.** Because the cache key carries
  the event's version, an edit invalidates its own entry immediately — the TTL only bounds memory.
  At five minutes, opening the calendar after any pause was a cold cache and re-expanded every
  series from its original start.
- **A failed expansion is cached briefly** (30 seconds) rather than not at all. A series that
  overran its iteration budget was previously re-expanded on every single request.
- **Expanded occurrences are now cached per calendar month, not per requested window.** A
  recurring series must be walked from its original start — re-seeding the rule iterator at the
  window start silently changes the occurrences for most rules, and that was verified against the
  library rather than assumed. Costing ~10-20 µs per occurrence, a daily series running since
  2015 takes ~50 ms to expand, so a calendar whose series are old paid that walk again for every
  window: opening the month grid, stepping a week, switching to the agenda and coming back each
  cost a fresh walk. Measured over a realistic session with 25 such series, the total fell from
  **2093 ms to 435 ms** — every view of a month after the first is now free — while the *first*
  open is unchanged (429 ms → 434 ms). A wider cache (a whole year, or a quarter) was tried and
  rejected: it made the first open slower by emitting months of occurrences the view never
  displayed.
- The contact-calendar and appearance reads now run concurrently instead of one after the other,
  on a path that is active by default.

#### Added

- **Deleting an event that belongs to a series now asks which part of it you mean**, because the
  three answers produce three genuinely different calendars: only that occurrence, that occurrence
  and every following one, or the entire series. Before this the interface could only ever remove a
  single occurrence — there was no way to delete a whole series at all, and none to stop one from a
  given date onward.
- "This and every following occurrence" is written by **ending the series' rule** (`UNTIL` set just
  before the chosen occurrence, with any later exceptions dropped). Cancelling from a series' first
  occurrence removes the event rather than leaving a series that produces nothing. Truncating the
  rule is what other calendars write for this operation, so the result stays portable between
  clients.
  - The obvious alternative was measured and rejected: an exception carrying
    `RECURRENCE-ID;RANGE=THISANDFUTURE` with `STATUS:CANCELLED` **left the series completely
    unchanged**. `RANGE=THISANDFUTURE` in this library exists to *reschedule* the remainder of a
    series — moving one occurrence to 14:00 moved every later one, which is correct — but a
    cancelled range exception is not a deletion. An earlier revision of this changelog claimed the
    library honoured that semantics; that claim was wrong.

#### Known limitations

- **Browsing outside the materialised range falls back to expanding on the fly.** Occurrences are
  materialised from three months back to eighteen months ahead. Outside that, and for the few
  seconds between saving an event and the background rebuild, events are still expanded from their
  series start, which is slower for series that began years ago. The range is configurable with
  `CALENDAR_OCCURRENCE_HORIZON_*`; widening it costs database rows (a daily series is ~365 rows per
  year of range), so it is a deliberate trade rather than a fixed constant.
- **Cancelling part of an invited series does not notify attendees.** Removing a single occurrence
  or ending a series from a date changes only the local copy; the iTIP `CANCEL` message is sent for
  a whole-event delete only. Attendees keep the occurrence until the organiser's calendar says
  otherwise.

## [3.4.0]

The upstream-era release line that 4.0.0 supersedes. See the git history for changes before this
changelog existed.
