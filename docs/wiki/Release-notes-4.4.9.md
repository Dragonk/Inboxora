# Release notes 4.4.9

Released 2026-12-10. This release is a performance pass across the whole application,
driven by a full audit of the mail, calendar, contacts, search, MCP, sync and worker paths.
Every change was validated by the repository test suites (unit, integration, PostgreSQL
regression/scale/upgrade, Playwright) and the migration chain was applied to a fresh database.

[Downloads](https://github.com/Dragonk/Inboxora/releases) -
[Changelog](https://github.com/Dragonk/Inboxora/blob/main/docs/CHANGELOG.md) -
[Upgrading](Upgrading.md)

## MCP mail reads request only the body slice they return

`get_email` and `fetch` used to pull the whole message body through the internal
bridge, sanitize all of it into plain text, and only then keep the requested
window. `GET /api/mail/messages/:id/body` now accepts `offset`, `maxCharacters`
and `textOnly=1`: a text-only read streams the HTML through the existing
htmlparser2 machinery and stops as soon as `offset + maxCharacters` visible
characters were collected, so a multi-megabyte message costs a bounded prefix
scan. The route also selects only the columns it reads instead of `SELECT m.*`,
and the MCP reader asks for exactly the window it returns and checks permissions
once; the body route still verifies that the message belongs to the requesting
user.

Without `textOnly=1` the route keeps its existing sanitized HTML response and
its ETag/cache behavior. Range parameters are validated: `offset` is capped at
10,000,000, `maxCharacters` at 200,000, and malformed values answer `400`. A
text-only response carries `text`, `textOffset`, `maxCharacters`,
`totalCharacters` (null when the scan stopped before the end),
`nextTextOffset` and `truncated`, plus the attachment metadata.

### Known safe limitations

- `totalCharacters` is exact only when the scan reached the end of the
  document; a truncated window reports `null` and callers page with
  `nextTextOffset`.
- A text-only read of an uncached body still fetches it from the provider once
  to populate the cache; the bounded scan applies to the served window.
- The extractor decodes HTML entities (the previous `sanitize-html` text output
  left `&amp;` sequences escaped); the visible text is otherwise unchanged.

### Validation

- `backend/src/routes/mail.graphBody.test.ts` covers an exact small window, a
  5 MB body with `maxCharacters=100` that feeds at most one 64 KiB chunk to the
  parser (no sanitizer or provider call), an offset beyond the end, malformed
  and oversized parameters, the owner check, and the projected SQL.
- `backend/src/mcp/mailReadTools.test.ts` covers the bounded body request
  (`textOnly=1`), the single ownership check, permission refusal before any
  read, and an unknown total.
## Microsoft Graph mail: bounded, background first sync

Adding a Microsoft mailbox or migrating an IMAP account to Graph used to wait for the whole first folder discovery and mailbox baseline inside the HTTP request. The request now answers `202` as soon as the account row is committed. The scheduler picks the mailbox up on its own pass (a native mailbox without a mail collection is a durable target), discovers the folders and runs the baseline, and the interface follows it through the existing mail-state WebSocket events rather than a blocking request. If the provider fails, the account stays added and usable, the error is kept in `sync_states` (shown in the account's provider diagnostics) and the next pass retries it. The Add-account dialog polls the account's provider status for a bounded time to show progress.

A Graph push notification no longer re-syncs every folder of the connection: it pulls folder discovery and then INBOX first (or the collection the hint names), leaving the rest to the periodic pass. Drains are single-flight, so a burst of notifications runs one drain with one follow-up pass instead of overlapping drains.

Delayed removal verification now converts the whole claimed set in one `translateExchangeIds` call and reads the message locations in Graph `$batch` envelopes, up to 200 candidates per run (previously 10, with 3-4 sequential calls each). A candidate the provider confirms gone is retired in the same run.

Contacts ingest projects fields directly from the Graph contact, reads the page's remote links in one query and writes contacts and links with set-based upserts instead of one SELECT/UPDATE/INSERT chain per contact. Mail folder snapshots are applied in lease-fenced chunks of 100 folders, and a folder rename re-homes its messages in bounded statements; a failed later chunk keeps the chunks already committed and does not advance the cursor. A message page publishes one mail-state event instead of two.

### Known safe limitations

- The first mailbox sync still takes as long as the mailbox is large; it is simply no longer tied to the request or to the browser tab. With `PROVIDER_SYNC_INTERVAL_MINUTES=0` the scheduler is disabled, so the immediate pass triggered after account creation is the only one and a restart would not retry it.
- A push hint covers INBOX first by design. Changes in other folders are picked up by the next scheduled pass (default every two minutes) or by a hint that names their collection.
- Removal candidates whose destination folder is unknown locally are deferred and retried with a widening delay rather than deleted; that is deliberate, since an unknown mapping is not proof of deletion.
- Folder chunks commit independently. A run interrupted between chunks leaves the earlier chunks applied; the next run repeats them idempotently because the cursor only advances after the last chunk.
- Contacts page writes are set-based per page; a page that fails rolls back as one transaction, so a single bad contact defers the whole page rather than a row.

### Validation

- `backend/src/services/providerSyncScheduler.test.ts`: a native mailbox with no mail collection is scheduled even beside a calendar collection, and a hint passes its collection/bounded folder scope.
- `backend/src/services/providerSyncHintWorker.test.ts`: concurrent triggers run one drain plus at most one queued pass.
- `backend/src/services/providers/microsoft/graphStableLocation.test.ts`: a whole batch converts once per direction and reads through one `$batch`.
- `backend/src/services/providers/microsoft/graphContactsSync.test.ts`: a 50-contact page is four statements and a deletion is two.
- `backend/src/services/providers/microsoft/graphMailSync.integration.test.ts`: 25 pending removals are verified with one conversion and two batches; a large folder snapshot commits chunk by chunk under an injected failure, keeps a rename correct, and the cursor does not advance.
- `backend/src/services/nativeAccountService.integration.test.ts` and `providerMailCutover.integration.test.ts`: creation/cutover returns before any provider call, queues the scheduler pass, and a failed background discovery stays recorded without un-migrating the account.

## Attachment transfers stream with bounded memory

The attachment ZIP and single-attachment downloads used to retain everything they
might send before writing anything: the ZIP kept every fetched part (up to 150 MB)
in a map and fetched all of them before the first archive byte, and a single
attachment was buffered whole (up to 50 MB, with Graph/Gmail base64 decoding
adding another full copy).

The ZIP is now written part by part. Each part is appended to archiver as a
stream, and the next part is not fetched until archiver has consumed the previous
one, so the provider bytes alive at once are one part plus the stream's
backpressure window, not the whole archive. The cumulative 150 MB budget is still
enforced on the bytes that actually flow, together with the 50 MB per-file and
100-file limits and the existing filename deduplication and provider identity
checks. Already-compressed MIME types (images, archives, audio, video, PDF) are
stored rather than deflated again. At most two archives run globally and one per
user; a client that disconnects destroys the archive and returns the source
stream (releasing its IMAP mailbox lock).

A single attachment is no longer buffered whole. IMAP parts are read in 8 MB
partial FETCH windows (previously 1 MB, i.e. up to fifty round trips for a 50 MB
file) under the same aggregate limit and the same identity checks. Graph and
Gmail base64 payloads are decoded in bounded slices. A plain download (an inert
`Content-Disposition: attachment` response) streams the decoded chunks with
backpressure; a `preview=1` request is spooled to a private temporary file, the
file is scanned, and only after a verdict is it served - `Range` requests are
answered only for that verified file, and the temporary file is removed when the
response finishes or the request aborts. The same per-user/global transfer
admission applies.

Attachment processing also copies less: the multipart upload is written into one
buffer pre-sized from `Content-Length` instead of a chunk array plus
`Buffer.concat`, and that buffer is moved to the worker through `transferList`
(a pooled or shared view is still cloned). The native preview processor parses
the declared header first and fills one exact output buffer instead of keeping
chunks and concatenating them at the end. The two-active-request admission
control is unchanged.

### Known safe limitations

- Streaming means a part whose real size exceeds the limits after the response
  has started cannot be answered with a `413`: the connection is destroyed. The
  metadata size checks still reject known-oversized attachments before any byte.
- The transfer admission is per backend process: two instances allow two of each.
  A second concurrent transfer of the same user gets `429` with `Retry-After`.
- Preview temporary files live under the system temporary directory until the
  response ends; an operator with a `tmpfs` `/tmp` bounds them by that mount.
- The already-compressed list is a MIME-type heuristic. A mislabelled file is
  still stored correctly, just without further compression.

### Validation

- `backend/src/routes/mail.graphBody.test.ts` covers a ZIP that opens parts one
  at a time (peak live provider bytes = one part, ordered open/close events), an
  archive destroyed when the client aborts (no later part opened), stored vs
  deflated central-directory methods, a preview that emits no response before
  the scan verdict, and a `Range` answered only after the scan.
- `backend/src/services/attachments/zipStream.test.ts` pins the metered chunk
  budget (in-flight bytes return to the budget after each chunk; the cumulative
  budget does not), entry completion ordering and abort-driven source return;
  `transferGate.test.ts` covers the global/per-user limits and idempotent
  release; `byteStream.test.ts` covers standard and base64url slice decoding.
- `backend/src/services/attachments/pool.test.ts` asserts the input
  `ArrayBuffer` is in `transferList` and that a possibly-shared view is not
  transferred; `attachments.test.ts` asserts the upload is one buffer sized from
  `Content-Length`; `nativeProcessor.test.ts` covers split headers, a payload in
  many chunks, error/truncated/overlong output and cancellation.
- `backend/src/services/attachmentRead.test.ts` pins the 8 MB default FETCH
  window and the existing partial-FETCH safety cases; `scan.test.ts` covers
  scanning a spooled file and its digest cache.
- Backend `tsc --noEmit` and ESLint on the touched files pass. The full backend
  suite passes (399 files, 4,972 passed / 863 skipped).
## Frontend navigation and network hygiene

Folder lists were fetched independently by every surface that needed them. Expanding an account in the sidebar fired two identical requests, a failed fetch was retried by every unrelated store update, and a response from an earlier login could still be applied. A mail event also re-listed the folders of every loaded account even though the folder structure had not changed.

All folder reads now go through one shared resource per account (`frontend/src/utils/foldersResource.ts`). It answers from the store first and revalidates in the background, joins concurrent callers onto one in-flight request, reuses a result for 15 seconds, aborts and discards a response when the auth generation changed or the list was explicitly invalidated, and backs off exponentially (5 s doubling to 60 s) after a failure. The sidebar, message-list and message-pane folder pickers, context menu, conversation toolbar and the admin folder-mapping/rule forms all use it. The WebSocket `folders_synced` event is the only automatic event that re-lists folders; mail events reconcile unread counters, and badge changes stay optimistic until the next folder sync.

Clicking the already selected folder or account is no longer treated as a reload: the loaded pages, open message and scroll position stay, while a separate navigation-intent counter still lets a pending notification lookup know the user chose a view. Unread-count refreshes share one in-flight request per auth generation. A refreshed account list invalidates only the cached mail views of accounts that were added, removed or actually changed.

The resize handle of the navigation sidebar now follows the same pattern as the list and right-sidebar handles: while dragging it only paints the `--sidebar-width` CSS variable, and on release it commits the width to the store once and persists it.

### Known safe limitations

- A cached folder list can be up to 15 seconds old; the background revalidation replaces it as soon as it returns.
- Folder badges update from unread counts and optimistic deltas between `folders_synced` events; a structural rename that the server does not announce stays invisible until the next folder sync or explicit mutation.
- Email CSS scoping in the div renderer is already a dynamic import, and PostCSS is not part of the preloaded entry bundle. The sanitizer's PostCSS pass stays synchronous on purpose: `sanitizeMessageHtml` runs before every message render (iframe and div paths) and enforces the style-block allowlist and network-blocking policy, so making it asynchronous would change when an unsanitized body could reach the DOM. The remaining PostCSS code lives in the message-view chunk, not in startup.

### Validation

- `frontend/src/utils/foldersResource.test.ts`: two concurrent callers produce one request; the store answer is immediate with a background revalidation; a failure backs off; a previous auth generation is aborted and never written; invalidation aborts the request.
- `frontend/src/utils/mailRefresh.test.ts`: a mail event never re-lists folders, a burst coalesces to one counter refresh, and lock/session change fences queued work.
- `frontend/src/store/frontendPerfBatch.test.ts`: one in-flight unread request is shared, cache invalidation is scoped to a changed account, and clicking the selected folder keeps the view.
- `frontend/src/utils/panelWidth.test.ts`: a sidebar drag paints on every move and commits once on release.
- `frontend/src/components/Sidebar.folders.test.ts`: the sidebar has no direct folder API call.

## Message body serving: one pass per open, revalidated

Opening a message used to run the whole body pipeline again: several cid/http
regex passes, head stripping, snippet regeneration, remote-image detection, the
default remote-image blocking pass and an unconditional `body_last_opened_at`
write. The body route now serves a versioned response with an `ETag` and
`Cache-Control: private, no-cache`: a client that revalidates with
`If-None-Match` gets `304` before any of those passes run. The blocked-image
variant (the default when remote images are blocked) is memoized per body and
image policy in a bounded in-process LRU of 128 entries / 32 MiB; the canonical
cached HTML is still never modified, and the sanitization policy and the
`remoteImages=1` opt-in are unchanged. Two concurrent opens of the same message
now share one provider fetch, sanitize and cache write.

Access tracking is debounced: `body_last_opened_at` is written at most once per
hour per message, both from the body read and from the browser-memory touch
endpoint, and the frontend touches a copy at most once a minute. This keeps the
retention decision accurate without a row update per open.

A cached body that still contains `cid:` references no longer forces a provider
fetch on every open. After one failed or incomplete resolution the backend
records `messages.body_cid_unresolved_at` and serves the cache; the marker
suppresses retries for 24 hours, after which one attempt is made again. The
plain-text alternative is no longer returned alongside HTML unless the client
asks with `includeText=1`, and the attachment JSON is parsed once per request.

### Upgrade and migration

`0189_message_body_cid_marker.sql` (after `0186`) adds the nullable
`messages.body_cid_unresolved_at` column and replaces the existing body-cache
trigger function so a new body never inherits an old marker. It is additive and
rewrites no rows. Apply migrations before rolling out this backend: the read path
treats a missing marker as "not marked", but the marker write needs the column.

### Known safe limitations

- The blocked-variant memo and the single flight are per backend process; two
  instances still compute a variant once each, and the LRU eviction just means a
  later open recomputes it.
- The unresolved-cid marker is a degradation signal, not a proof: for up to 24
  hours a message with unresolved inline images is served with those references
  intact instead of retrying the provider. A later body write clears it.
- ETags are per response variant (image policy and text inclusion included), so
  changing the policy or requesting `includeText=1` correctly misses the 304.
- The access debounce means `body_last_opened_at` can be up to an hour behind a
  real opening; retention windows are measured in days, so eviction decisions are
  unaffected.

### Validation

- `backend/src/routes/mail.graphBody.test.ts` covers the 304 (no second blocking
  pass), the memoized blocked variant across three opens, one shared provider
  fetch and cache write for two concurrent opens, the cid marker serving the
  cache, the marker persisted when a cid retry fails, and the text alternative
  being omitted unless requested.
- `backend/src/routes/mail.cacheAccess.integration.test.ts` on PostgreSQL 16
  asserts that opens and browser-memory touches inside the window leave
  `body_last_opened_at` unchanged and that a stale timestamp advances.
- `backend/src/services/migrationIntegrity.test.ts` pins migration `0187` after
  `0186`, and `mail.relocate.test.ts` guards the marker in the relocate column
  list. The full backend suite passes (4,909 passed / 860 skipped), as do
  `tsc --noEmit` and ESLint on the touched files; frontend typecheck and ESLint
  pass for `ConversationReader.tsx`.
## Transactions no longer wrap provider I/O or lock waits

A mail action (archive or move through IMAP) used to run its provider round trip
inside a SERIALIZABLE transaction. `withTransaction` retries that whole
transaction on a serialization failure or deadlock, so a retry could dispatch
the same non-idempotent provider move again. `withTransaction` also took a
session advisory lock while holding a pooled connection, so a busy account
could pin pool clients just by waiting.

Conversation actions now claim each message durably first, in the existing
`provider_operations` journal: the claim carries a lease token and a generation,
and the new partial unique index `provider_operations_mail_action_inflight_idx`
allows one in-flight mail-action claim per message, so two actions on one
message (of any action class) serialize. The claim is committed before the
provider call; the IMAP move runs outside every transaction; the local
projection then runs in one short transaction that re-reads the claim
`FOR UPDATE`, checks its token and generation, revalidates the conversation
ownership and the message row identity, and only then writes. Only that final
transaction is retried on a serialization failure, so the provider is called
once. If the provider answer or the final commit is uncertain, the claim is
parked as `outcome_unknown` and a folder readback is requested; it is never
retried automatically. A second action on a claimed message waits briefly for
the claim and otherwise answers `409` instead of overlapping it.

`withTransaction` now opens the transaction first, tries the per-account
advisory lock with `pg_try_advisory_xact_lock`, bounds every lock wait with
`lock_timeout`, and retries with jitter only after the pooled client has been
released. The pool sets `idle_in_transaction_session_timeout` above the
maximum legal provider I/O time, so an abandoned transaction cannot hold a
connection forever.

Conversation rebuilds run one job per process with smaller batches that
checkpoint more often. A dry run is now a real READ ONLY transaction: the exact
decision path is simulated under a savepoint per row and the would-change
verdict is computed from the would-be snapshot, so PostgreSQL makes a
persistent write impossible. A running rebuild job is never evicted from the
status map, however many later jobs are started. Bulk conversation requests are
capped at 100 items.

### Upgrade and migration

`0188_mail_action_claims.sql` (after `0186_mail_folder_empty_jobs.sql`) adds the
partial unique index with `CREATE INDEX CONCURRENTLY` under `-- no-transaction`.
It is additive: no row is rewritten and no existing index is dropped. Apply the
migration before rolling out this backend; an interrupted concurrent build can
leave an INVALID index that `IF NOT EXISTS` will not replace, so repair it with
a forward migration (the `0175` precedent).

### Known safe limitations

- The in-flight guard is one claim per message, not a queue: a conflicting
  action waits up to a few seconds and then gets `409`; the first action's
  result is still applied and broadcast.
- A claim whose owner died stays until its lease expires; a later action parks
  it as `outcome_unknown` and asks for a readback rather than guessing whether
  the provider applied it.
- The dry-run verdict needs the read-only simulation to reach the attachment
  UPDATE. Rows rejected earlier are counted as changed, which is what a real
  rebuild would do for them.
- `idle_in_transaction_session_timeout` only reaps a connection that is idle in
  a transaction; a statement still running is bounded by `statement_timeout`.

### Validation

- `backend/src/services/db.test.ts`: no session advisory lock is taken, the
  client is released before a contended lock is retried, serialization failures
  and `lock_timeout` retry the whole transaction, a non-retryable error does
  not, and the pool startup options carry the idle-in-transaction timeout above
  the maximum provider I/O time.
- `backend/src/services/conversationActions.test.ts`: provider I/O runs between
  the claim and final transactions, a serialization failure of the final
  transaction calls the provider once, an ambiguous provider answer is parked
  as `outcome_unknown` with a readback, two actions on one message serialize,
  bulk is capped, and the bulk response shape is unchanged.
- `backend/src/services/conversationRebuild.test.ts` and
  `conversationRebuildJobs.test.ts`: dry-run is READ ONLY and writes no
  checkpoint, a busy rebuild lock is a retryable `55P03`, the batch limit is
  capped, one job runs per process and a running job is neither evicted nor
  treated as expired.
- Full backend suite on this checkout: 395 test files and 4,917 tests passed
  (858 skipped). Against a throwaway `postgres:16-alpine`: the full migration
  chain (including 0187), `conversationStorage.integration.test.ts` (17),
  `conversationPgRegression.integration.test.ts` (10),
  `conversationRebuildIdempotencyReal.integration.ts` (3, dry-run checksum
  unchanged), `conversationCopyScopesReal.integration.ts` (4),
  `conversationConcurrencyReal.integration.ts` (3) and
  `conversationPostgresIntegration.ts` (dry-run would-change matches the write
  pass, second pass is idempotent).

## Gmail synchronization: bounded fetches and fewer redundant writes

A Gmail baseline or history page used to read its threads one at a time and
apply each thread in its own fenced transaction, and every message paid for a
pre-read, an unconditional header update and a delete+insert of its label
membership. The conversation projection then opened one transaction per
message, and every message run (plus every label snapshot) recomputed the full
folder-count aggregate and reconciled visibility twice.

Thread reads now run with bounded concurrency (6 at a time), and one listing
page is applied in a single fenced transaction with a SAVEPOINT per thread: a
thread that fails is rolled back alone, the rest of the page commits, and its id
stays in the page checkpoint so the next run retries only it. The message
upsert no longer pre-reads the row; its conflict target already locks it, and
the "a stale thread must not unhide locally archived/deleted mail" guard is a
`WHERE` on the update. Headers are rewritten only when they differ, label
membership is diffed in one statement, and a page's conversation projection
runs in one SERIALIZABLE transaction with a SAVEPOINT per row.

Folder counts now run only when a run actually inserted, moved or deleted rows,
and otherwise at most every 15 minutes. A label snapshot whose `labels.list`
matches the local projection is skipped entirely. Visibility reconciliation runs
once per run, after the delta, and reads its candidates concurrently. Gmail
push hints are queued as separate `mail_labels` and `mail_messages` hints, and
label and message work for one account is serialized in-process, so the two
different leases can no longer overlap.

### Upgrade and migration

`0185_provider_sync_hint_mail_scopes.sql` (after `0183`) widens the
`provider_sync_hints.resource_type` check to the two new values. It is
additive: existing `mail` hints remain valid and are still dispatched as both
scopes. Apply migrations before rolling out this backend.

### Known safe limitations

- The per-account serialization is in-process. Two backend instances can still
  run a label snapshot and a history delta for one mailbox at the same time;
  their leases still prevent two runs of the same kind.
- The 15-minute maintenance gate is per process and resets on restart, so a
  restart may run one extra count aggregate or visibility reconciliation.
- A thread that fails in a baseline is retried on the next run from the same
  page; the run reports `incomplete` and records its error code in the sync
  state rather than advancing the cursor.
## Faster startup: route-split first load and pre-paint appearance

The first screen no longer downloads the whole mail workspace. `MailApp` and
`LoginPage` are lazy routes with a neutral fallback, so the signed-out screen
loads only what it renders. The lock screen is deliberately kept in the entry
chunk: it must render synchronously even offline or after a failed chunk fetch,
and the workspace is replaced by it (never kept mounted underneath), with the
lock transition staying a plain render rather than a `startTransition`.

Startup also stops waiting on `/auth/preferences`: after `/auth/me` the shell
renders and the preference request continues in the background, while accounts,
unread counts and the scheduled queue fetch in parallel. Locally stored
preferences are still applied immediately and the server response reconciles
them; a failed preference request no longer signs the user out.

A generated boot script (`public/appearance-boot.js`) applies the stored theme,
font set and layout before the first stylesheet, so light-theme users no longer
see the dark default flash. It is generated from the theme/font/layout modules by
`npm run appearance:boot`, and a test fails when the committed file drifts.
`App` still re-applies the settings once the server preferences arrive.

GTD's admin settings and its headless runtime are now lazy references, so they
leave the entry chunk; the runtime is requested only when the user has GTD
activated.

### Known safe limitations

- The boot script is one small blocking request (about 5.6 KB gzip). It only
  applies locally stored appearance; server preferences still reconcile after
  the first request, as before.
- The bundle budget covers the JavaScript preloaded by `index.html` (entry,
  modulepreloads and the boot script), not CSS or fonts. It is a regression
  guard, not a performance target.

### Validation

- `frontend`: `npx tsc --noEmit`, ESLint on the touched files, focused
  `node --import tsx --test` runs, the full `npm test` suite and `npm run build`.
- `node scripts/check-bundle-budget.mjs` passes on the measured build: 15
  preloaded scripts, 615.3 KB raw, 191.5 KB gzip against a 210 KB budget
  (27 scripts, 1,231 KB raw / 364.3 KB gzip before the change).

## Gmail history deltas resume in bounded pages

A Gmail incremental sync used to read the whole history feed before applying
anything. If the feed had more pages than one run reads, or named more than
1,000 threads, the cursor was discarded and the next run rebuilt the mailbox
from a full baseline; one transient 429/5xx on a thread (or on a fenced page
apply) aborted the run and lost every thread fetched so far. Both are normal
after a vacation, an outage or a bulk import, and the rebuild is the expensive
path.

The delta now keeps its own page checkpoint (`pageToken`, `startHistoryId`,
`nextHistoryId` and the thread ids already applied on that page) in the sync
state, and applies it in bounded chunks across runs. The sync cursor stays at
the delta's start history id until every page has been applied; only the final
page transaction writes the new cursor. Each page applies its threads, its
deletion evidence and the checkpoint in one fenced transaction, with a
SAVEPOINT per thread, and the conversation projection still runs after the
commit. Gmail reads are retried with exponential backoff and jitter, honouring
`Retry-After` when Gmail sends one.

If a thread keeps failing after its retries, the delta is parked: the
checkpoint records the thread id, the sync state records the error, and the
next run rebuilds from a reconciling baseline instead of silently skipping the
thread. An expired history id or page token (404/410, or a rejected page
token) still falls back to the baseline in the same run, and the final
reconciliation still runs only after a complete baseline generation.

### Known safe limitations

- A page is the checkpoint granularity. A run that stops in the middle of a
  page re-reads that page and skips the threads recorded as applied, so only
  the unfinished threads are repeated.
- A parked thread is not retried directly; the baseline reconciles the mailbox
  and captures a fresh history id.

### Validation

- `gmailMailSync.historyResume.test.ts` covers the checkpoint shape, the retry
  policy (exponential delay, jitter, `Retry-After`, give-up, no retry for a
  404) and the page apply order (threads, then deletions, then checkpoint; a
  failing thread recorded without discarding the others; deletions held until
  the page is settled).
- `gmailMailSync.integration.test.ts` on PostgreSQL 16 proves that a two-page
  delta resumes from page 2 without re-fetching page 1 and without advancing
  the cursor early, that a 429 on one thread is retried while the page still
  applies, that a permanently failing thread stops the cursor and records the
  parked state (forcing a baseline on the next run), and that a page's
  deletion is applied only with the checkpoint that completes the page.

## Mail list paging without a per-page count

The message list no longer runs an exact `COUNT(*)` over the mailbox on every
request. The list query fetches one row beyond the page (`LIMIT n+1`) and
returns `hasMore`; the exact `total` is computed only for the first page. In
the threaded view the page query fetches one extra thread and the thread count
runs only for the first page. Later pages omit `total` from
`GET /api/mail/messages`, and the web client keeps the last known value, so the
message/thread header and the paginated footer do not reset. Infinite scroll
and background window refreshes follow `hasMore` instead of a possibly stale
total. No migration or configuration change is involved.

### Known safe limitations

- `total` is absent on pages after the first; a consumer must keep the previous
  value rather than treating the absence as zero.
- Threaded `hasMore` comes from the extra paged thread and trimming uses that
  thread's paged rank, so a page stays exact when several threads share the same
  newest date; the representative rows keep their existing `(date, id)` order.

### Validation

- Backend: `messageService.test.ts` covers first-page totals, later pages
  without the COUNT and the fewer / exactly-limit / limit+1 boundaries in flat
  and threaded modes; `mail.messages.test.ts` covers the route JSON. Focused
  Vitest files, `tsc --noEmit` and ESLint pass.
- Frontend: `mailWindow.test.ts`, `mailListCache.test.ts`,
  `mailListCacheApi.test.ts` and `MessageList.loadMore.test.ts` pass;
  `tsc --noEmit` and ESLint pass.
## Worker backlog indexes and deferred-rule retention

Five background workers had queries that no index matched, so each tick could
walk a growing table: deferred provider-rule hydration, the global
conversation-ingest retry, the snippet indexer, scheduled-mail receipt
recovery and the DAV journal prune. Migration
`0182_worker_backlog_indexes.sql` adds one partial index per query (after
`0181`, additive only, `-- no-transaction`, every index
`CREATE INDEX CONCURRENTLY IF NOT EXISTS`). No query or worker behaviour
changes; the planner can now start each claim at the rows the worker actually
wants.

Storage maintenance also prunes `provider_rule_deferred_messages` rows that
reached a terminal state (`completed` or `refused`) more than 30 days ago.
Rows in `outcome_unknown` state are never age-pruned, and neither are rows
whose lease has not expired: they can still describe a provider action whose
outcome is unknown, and erasing them would erase the evidence an operator
needs. The 30-day terminal retention is fixed, not a setting.

### Upgrade and rollout

Apply the migration before restarting the backend workers (the app works
without the indexes, but the point of the change is lost until they exist).
Each `CONCURRENTLY` build scans its table twice without blocking writes, so on
a large mailbox expect minutes of background I/O and temporary disk for the
index files rather than downtime. If a build is interrupted it can leave an
`INVALID` index that `IF NOT EXISTS` will not replace; repair it with a
follow-up migration that drops and rebuilds the index (the `0175` precedent).

### Validation

The migration-integrity suite pins every index statement and the
`-- no-transaction` marker. Unit tests prove the claim predicate and the
partial index predicate agree, and that the retention prune only targets
terminal, unleased rows. The storage-maintenance PostgreSQL integration test
inserts terminal, `outcome_unknown`, leased and pending rows and asserts that
only the old terminal ones are removed. The full chain was applied to a fresh
PostgreSQL 16 database and every new index was verified valid.
## Contact list paging, address-book counts and contact lookup indexes

`GET /api/contacts` no longer runs an exact `COUNT(*)` over the filtered set on
every page. The list query fetches one row beyond the page and returns
`hasMore`; the exact `total` is computed only for the first page. The web client
keeps the last known total and follows `hasMore` for infinite scroll, so later
pages omit `total` from the response. A consumer must keep the previous value
rather than treating the absence as zero.

The address-book list (`GET /api/contacts/address-books`) counts each book with
a covering index instead of aggregating every contact of every book through a
`LEFT JOIN`. Counts remain exact after contact creation, deletion and moves
between books because the count is still read from the contacts table.

Migration `0183_contact_list_and_lookup_indexes.sql` adds three indexes
(additive only, `-- no-transaction`, every index
`CREATE INDEX CONCURRENTLY IF NOT EXISTS`): a composite index matching the
contact list order (`user_id`, `is_auto`, `send_count DESC`, normalized name,
`id`), a covering index for the per-book counts, and an expression index for
the provider-write duplicate lookup that compares `lower(primary_email)` inside
one address book.

### Upgrade and rollout

Migration order: `0183` must run after `0182_worker_backlog_indexes.sql`. The
audit named `0182` for the contact list index, but that number was already used
on `main`. Apply the migration before restarting the backend (the API works
without the indexes, but the list keeps sorting without them). Each
`CONCURRENTLY` build scans its table twice without blocking contact sync,
imports or writes, so expect background I/O and temporary disk for the index
files rather than downtime. An interrupted build can leave an `INVALID` index
that `IF NOT EXISTS` will not replace; repair it with a follow-up migration that
drops and rebuilds the index (the `0175` precedent). No row is rewritten and no
existing index is dropped, so there is nothing to backfill or roll back beyond
dropping the new indexes.

### Known safe limitations

- `total` is absent on contact pages after the first; the web client retains it.
  A client that needs an exact count can request the first page again.
- The per-book count still visits one index entry per contact in that book. It
  avoids the heap and the cross-book aggregate, but it is not a constant-time
  maintained counter.

### Validation

The migration-integrity suite pins the `-- no-transaction` marker and every
index statement. Route tests cover the limit+1 boundary, `hasMore` and the
absence of the `COUNT(*)` on later pages. The address-book presentation
PostgreSQL test covers counts after insert, delete and move between books, and
an index integration test applies the real migration DDL and asserts the
planner chooses the list-order index (without a sort), the index-only per-book
count and the expression index for the `lower(primary_email)` lookup. On a
200,000-contact PostgreSQL 16 dataset the ordered first page dropped from
~45 ms to ~0.1 ms, the duplicate lookup from ~19 ms to ~0.06 ms and the
address-book count from ~52 ms to ~12 ms.
## Gmail baseline dedupe

A Gmail baseline re-fetched the same thread once for every folder-bearing label
it carries and once more in the All Mail pass, and every duplicate consumed the
run's thread budget. A baseline listing page now checks its message ids against
the durable `gmail_baseline_seen` set of the current baseline generation in one
bounded query, and a thread whose listed messages were all already applied is
skipped: no Gmail thread fetch and no budget. A thread with any unseen message
is still fetched. The All Mail pass, the final reconciliation, the per-folder
INBOX ingest behaviour and the resume checkpoint are unchanged.

### Known safe limitations

- The decision uses the message ids the listing page names for a thread. If a
  thread gains a message between two pages, the new message is listed in All
  Mail (the last pass), so it is fetched there; a label page that ran earlier
  cannot skip it permanently.
- A thread stays re-fetchable when the provider lists a message without an id,
  when a message cannot be projected locally, or when the checkpoint predates
  baseline generations (the run restarts).

### Validation

`backend/src/services/providers/google/gmailMailSync.baselineDedupe.test.ts`
covers a thread listed under two labels and All Mail (fetched once), a budget
that duplicates used to exhaust (three unique threads now fit), a partially
seen thread (still fetched), a fully seen thread at zero budget and a page that
omits a message id. The same two-label/All-Mail case is added to
`gmailMailSync.integration.test.ts` against real PostgreSQL. Backend
`tsc --noEmit`, ESLint on the changed files and the Gmail sync integration suite
(34 tests) pass.
## Conversation list paging

`GET /api/mail/conversations` now selects the requested page of conversation ids first and builds
the message aggregates and logical-message previews only for those rows. The entry filters are
unchanged: a conversation still qualifies through its messages (folder, unread, category, search),
the account scope, the unified-inbox account list and the alias exclusion, and the cursor predicate
is applied in the same page query. This removes the previous work of aggregating every matching
conversation, including two lateral preview joins and `COUNT(*) OVER()`, before `LIMIT`.

The cursor, the page boundary and `ORDER BY` now use one key:
`COALESCE(last_message_at, created_at)` with the conversation id as tie-breaker. The cursor is
opaque and keeps microsecond precision, so a conversation with no `last_message_at` pages by its
`created_at` consistently. A row whose key changes between two requests (for example a new message
arrives) can still be skipped or duplicated; the cursor is a page marker, not a snapshot.

The response no longer carries `total`. The frontend does not call this endpoint today; a client
that needs a total should request it explicitly rather than making every page pay for a full count.

### Validation

`conversations.listScope.test.ts` checks that the page CTE contains the `LIMIT`, that
`COUNT(*) OVER()` is gone, that every entry filter is still present and that a cursor with
microseconds round-trips (including the `created_at` fallback for a NULL `last_message_at`). The
query was also exercised against a migrated PostgreSQL 16 database through
`conversations.visibility.integration.test.ts`; backend typecheck and ESLint pass.

## Android deep-link and intent gating

An `inboxora://` or `mailto:` intent can be sent by any installed app, so it is treated as
untrusted input. The Android shell now accepts only the published routes (`compose`, `calendar`,
`contacts`, `sync`) in the exact `inboxora://<route>` shape, rejects credentials, ports, queries,
fragments and extra path segments, and drops links longer than 8 KiB. Queued intents are handed to
the WebView only after the web app reports a signed-in, unlocked session; the queue is released once
and cleared when the configured server changes. The web layer re-checks the session before running
an action, so an intent that outlives a logout or lock does not act in a later session.

### Validation

`InboxoraDeepLinkTest` covers the accepted routes, rejected schemes/authorities, oversized URLs and
the mailto limit; the frontend session gate is covered by `nativeActionSecurity.test.ts`. Frontend
typecheck and ESLint pass. The Android sources were syntax-checked only: this checkout has no
Capacitor/AndroidX artifacts, so the Gradle Android build was not run.

## Frontend dependency security patch

The frontend production dependencies are patched for the advisories that made the
`npm audit --omit=dev --audit-level=high` CI gate fail. There are no application changes and no
version bump in this patch.

## Backend dependency security patch

The backend production dependencies are patched for the advisories that made the
`npm audit --omit=dev --audit-level=high` CI gate fail. `npm audit --omit=dev` reports no
vulnerabilities after the patch. The only code changes are the call sites the dependency upgrades
required; there is no application version bump.

AD
AD
## OIDC provider TLS scoping

`allow_insecure` on an SSO provider no longer turns off TLS certificate verification for
every OIDC request. Certificate and hostname checks are skipped only for the provider's
discovery document and signing keys, and only on the origins of those configured
endpoints. The authorization-code exchange always verifies the certificate, so the client
secret and the PKCE verifier are never sent to a peer that was not authenticated.

A provider with a self-signed certificate therefore keeps working when its CA is trusted,
through `OIDC_CA_CERT` (the PEM itself or a path to a PEM file) or the Node-wide
`NODE_EXTRA_CA_CERTS`. Without a trusted CA, login stops at the token exchange with
"Token exchange failed" instead of silently accepting any certificate. A plain-HTTP token
endpoint is refused as well.
## Android cleartext traffic restricted

The Android app no longer permits unencrypted HTTP to any host. The manifest dropped
`android:usesCleartextTraffic="true"` and now points at `res/xml/network_security_config.xml`:
cleartext is denied by default and allowed only for `localhost`, `127.0.0.1` and `10.0.2.2` (the
Android emulator's alias for the development machine). HTTPS is not affected. The OIDC/SSO redirect
flow in the WebView runs over HTTPS and needs no additional exception.

### Self-hosted servers reached over HTTP

The setup screen already accepted plain HTTP only for loopback and private (RFC 1918) addresses,
behind an explicit "unencrypted connection" warning. With the platform policy in place, only
`localhost`, `127.0.0.1` and `10.0.2.2` remain reachable over cleartext: `http://192.168.x.x`,
`http://172.16-31.x.x` and `http://10.x.x.x` (except `10.0.2.2`) no longer connect - WebView pages,
API requests and the native live-push WebSocket all follow the same policy. Serve that server over
HTTPS with a certificate the device trusts, or reach it at localhost through a tunnel or `adb
reverse`. This is a conscious restriction of this change, not something to work around by
re-enabling global cleartext.
n
## SSRF host validation

Outbound fetches that resolve through `resolveForConnection` (mail unsubscribe links, calendar
subscriptions, CardDAV discovery, web-push delivery) now parse IPv6 numerically before deciding
whether a host is private. The whole `::ffff:0:0/96` mapped range, the `::/96` compatible range, the
NAT64 prefix `64:ff9b::/96`, ULA, link-local, multicast, the complete Teredo prefix and 6to4
addresses embedding a private IPv4 are refused.

Because those ranges are rejected as a whole, a **public** IPv4 embedded in them (for example
`64:ff9b::808:808` or a mapped public address) is refused too. An operator whose service is
reachable only through such a form must address it by its ordinary hostname or a direct IPv4/IPv6
address instead.

`resolveForConnection` also fails closed: a DNS answer with no address is refused instead of
falling through to the platform resolver, except where an operator explicitly allows private
hosts. That is specific to its callers: `validateHost` (used when a calendar source is registered)
still accepts an empty answer, and the ICS fetch uses `safeFetch` with the system resolver, so a
public host resolved only through `/etc/hosts` keeps working.

A stored web-push endpoint is revalidated on every delivery, not only when it was registered. When
that lookup fails, the subscription is skipped for this notification - logged as
`Skipping push subscription <id>: endpoint host is not allowed` - and stays stored, so the next
notification tries again; the skipped notification itself is not retried.

### Validation

`backend/src/services/hostValidation.test.ts` covers the numeric IPv6 forms (`::ffff:7f00:1`,
`::ffff:a9fe:a9fe`, `::`, NAT64), the fail-closed empty DNS answer and the `allowPrivate` exception;
`pushNotifications.test.ts` covers the pre-delivery endpoint check. The full backend suite and
`tsc --noEmit` pass.
n

AD
## Desktop update verification

A downloaded desktop update is now rejected when it cannot be verified, instead of being
accepted silently.

- **Linux (AppImage, deb, rpm):** the only check Inboxora can perform is the SHA-256 digest
  published with the release asset. A release without a published digest is now refused with a
  clear error; previously the digest check was skipped and the file was opened. An unsupported
  digest format is an error on every platform, never a reason to skip the check.
- **Windows and macOS:** the Authenticode publisher match (Windows) and the Apple TeamIdentifier
  match (macOS) remain mandatory, so a missing digest does not by itself block the update there.
  When a digest is published it is now always verified, in addition to the signature.
- The update is verified again immediately before it is launched, so a file replaced between the
  download and the install is still caught.

### Known safe limitations

- The digest comes from the same GitHub release metadata as the download URL. It protects against
  a corrupted, truncated or swapped artifact, but not against a compromised release account; the
  Windows/macOS code signatures are the check that covers that. Linux packages have no signature
  that Inboxora can verify, so a compromised release account is not detectable there.
- On Android the APK digest pre-check remains optional: the system package installer enforces that
  an update is signed by the same key as the installed app.

### Validation

`frontend/packages/electron/update-security.test.cjs` covers a missing digest on Linux, a matching
and a mismatching digest, an unsupported digest, a mandatory signature on Windows/macOS with or
without a digest, and a digest mismatch rejecting before the signature check. `node --test
frontend/packages/electron/*.test.cjs` passes (48 tests).
## Caddy frontend TLS verification

The bundled Caddy profile no longer disables TLS verification on its hop to the frontend
container (`tls_insecure_skip_verify` in `Caddyfile` and in the inline Caddyfile of
`docker-compose.ghcr.yml`). Caddy validates the certificate nginx serves on port 443 against a
trusted CA and checks the name in that certificate:

| Variable | Default | Meaning |
| --- | --- | --- |
| `FRONTEND_TLS_MODE` | `verify` | `verify` validates the certificate; `insecure` restores the old unverified hop and is an explicit opt-in. |
| `FRONTEND_TLS_CA_CERT` | `/etc/caddy/certs/cert.pem` | CA certificate used for validation, inside the Caddy container. The default is the frontend certificate itself, which is self-signed unless you supply your own. |
| `FRONTEND_TLS_SERVER_NAME` | `localhost` | DNS name expected in the frontend certificate. The certificate that the frontend generates on first start covers `localhost`. |

The Caddy service mounts `./certs` read-only, so the same `cert.pem`/`key.pem` that nginx uses
(and, optionally, a `ca.crt`) are available to Caddy. If you replace the generated certificate
with a CA-signed one, put the CA in `./certs` and set `FRONTEND_TLS_CA_CERT=/etc/caddy/certs/ca.crt`
plus `FRONTEND_TLS_SERVER_NAME` to the DNS name in that certificate. If the CA or certificate is
missing or does not match, Caddy refuses to start or logs the proxy TLS error instead of silently
accepting the connection.

The `caddy` service is also back in both compose files (profile `https`). It had been removed
together with the ntfy service although `docker-compose.https.yml`, the `Caddyfile` and the
installation docs still referenced it.

### Known safe limitations

- Caddy reads the CA certificate and the frontend certificate once at startup. Restart the Caddy
  container after regenerating the frontend certificate.
- `FRONTEND_TLS_MODE=insecure` disables verification for the internal hop by design; it is the
  only way to get the previous behavior and should be temporary.
- The Caddy profile still requires `DOMAIN`, `ACME_EMAIL` and `APP_URL`, and ports 80/443 on the
  host. With `docker-compose.ghcr.yml` the frontend also publishes 80/443 by default, so change
  `APP_PORT`/`APP_HTTP_PORT` or use an overlay before enabling the profile.

### Validation

- `caddy validate` (caddy:2-alpine, v2.11.9) accepts the repository `Caddyfile` in both
  `FRONTEND_TLS_MODE=verify` and `insecure`, and rejects an unknown mode.
- The inline Caddyfile rendered from `docker-compose.ghcr.yml` validates the same way.
- `docker compose config` accepts `docker-compose.yml`, `docker-compose.ghcr.yml` and the
  `docker-compose.https.yml` overlay.
- An end-to-end check with nginx serving the generated self-signed certificate confirmed that
  Caddy completes the verified hop (the certificate trusted as its own CA, server name
  `localhost`) and rejects it when the CA is not trusted.
n

## Security

- Gmail Pub/Sub webhook token: the endpoint accepted the shared token only from
  `x-inboxora-pubsub-token` or a `token` query parameter, and the query string is
  part of the request line every reverse proxy writes to its access log. The
  token is now also accepted as `Authorization: Bearer <token>` (preferred where
  the sender can set headers), a query token is stripped from the request URL as
  soon as it is read and logs a single warning that does not contain it, and the
  shipped nginx configurations log `/api/provider-webhooks/` by path only. The
  query form remains supported because Google Pub/Sub push cannot set custom
  headers; existing subscriptions keep working unchanged.
- `dompurify` 3.4.17 -> 3.5.1: template-expression bypasses when sanitized output is reparsed
  (nested `<form>` and orphaned end tags).
- `i18next` 26.0.8 -> 26.7.2: `deepExtend` recursed into inherited built-ins, allowing shared
  built-in objects to be corrupted (denial of service).
- `react-router-dom` 7.18.4 -> 7.18.7: `react-router` advisories for a denial of service during
  SSR route-manifest path expansion and prototype pollution through the vendored turbo-stream
  deserializer.
- `mermaid` 11.17.2 -> 12.2.0: mermaid 11 pinned `katex ^0.16`, which is affected by a
  trust-restriction bypass through existing prototype pollution; mermaid 12.2.0 depends on
  `katex ^0.18`. The package is pinned exactly (no caret) because mermaid 12.3.0 removed
  `[ ] ( ) { } |` from flowchart edge IDs, so diagrams such as `A e[1]@--> B` would no longer
  parse.
- `ws` 8.21.0 -> 8.23.1: memory exhaustion through unbounded automatic pong responses.
- `cross-spawn` 7.0.6 -> 7.1.2: command injection on Windows when spawning batch files or
  arguments containing backslashes before a quote.
- `@hono/node-server` 2.1.3 -> 2.1.11 and `hono` 4.13.12 -> 4.13.23: a backslash in the request
  path bypassing path-based access control at a reverse proxy, a process crash on an unhandled
  `ECONNRESET` during WebSocket upgrade, and mount/router middleware, CSRF, form-validator and
  CSS-helper issues.
- `fast-xml-parser` 5.10.1 -> 5.12.1: quadratic-time (ReDoS-class) denial of service while
  validating XML.
- `archiver` 7.0.1 -> 8.0.0: archiver 7 pulled the vulnerable `glob`/`minimatch` chain through
  `archiver-utils`; archiver 8 uses `readdir-glob`, whose `minimatch ^10` dependency is overridden
  to `^11.0.8` to clear the remaining minimatch advisories (globparts amplification and
  `minimatch.escape()` mismatch). The lockfile marks `minimatch` as a production dependency so
  `npm ci --omit=dev` keeps it for `readdir-glob`. The attachment ZIP route now loads the named
  `ZipArchive` export with a dynamic import (archiver 8 no longer provides the callable default
  export) and constructs it; the dynamic import also keeps the backend starting on the whole
  declared Node range (`>=22 <23`), including 22.0-22.11 where `require()` of an ES module is not
  enabled by default. The ZIP output is unchanged.
- `mailparser` 3.9.32 -> 3.15.2: it now bundles `nodemailer` 10.6.3 instead of 10.0.13, fixing
  addressparser advisories where a nested comment, a semicolon in a quoted string or a `>` in a
  quoted local part could turn display text into a recipient. The package now ships its own types,
  in which `AttachmentStream.release` is nullable after use, so Inboxora calls it optionally.

## Container hardening (Docker Compose)

`docker-compose.yml` and `docker-compose.ghcr.yml` now apply conservative container hardening.
No environment variable, port, volume or default `user:` mapping changed, so existing installations
keep working; recreate the containers (`docker compose up -d`) to adopt the settings.

- `security_opt: no-new-privileges` on the frontend, backend, PostgreSQL and Redis services
  (ClamAV already had it).
- Frontend (nginx) and backend: read-only root filesystem with writable `tmpfs` mounts for the
  paths they actually write - `/var/cache/nginx`, `/var/run` and `/tmp` for nginx, `/tmp` for the
  backend (PDF trust-list cache and preview trust-list refresh). The frontend certificate
  directory stays a bind-mounted volume, so the self-signed certificate is still generated.
- Backend: `cap_drop: ALL`. It runs as the unprivileged `node` user and binds port 3000, so it
  needs no Linux capabilities.
- Deliberately unchanged: PostgreSQL and Redis keep their existing `user:` configuration (the
  `${PUID:-0}:${PGID:-0}` mapping in `docker-compose.yml`, none in the GHCR file), volumes and
  writable data directories; they are stateful and a read-only root filesystem or dropped
  capabilities would break their entrypoints. The frontend keeps its capabilities because
  nginx binds ports 80/443 and starts workers as the `nginx` user.
## Session cookie lifetime and rolling refresh

The session cookie no longer keeps one fixed 7-day expiry from sign-in. It is now
rolling: every authenticated response re-issues it, so normal use keeps a session
alive, while an abandoned browser, a shared computer or a stolen cookie stops
working after an idle window. The idle window defaults to **24 hours**, and a
session is destroyed after an absolute **7 days** however active it is. Both are
configurable:

| Variable | Default | Meaning |
| --- | --- | --- |
| `SESSION_IDLE_TIMEOUT_MINUTES` | `1440` (24 h) | Inactivity after which the session expires. |
| `SESSION_ABSOLUTE_TIMEOUT_DAYS` | `7` | Hard cap on a session's total lifetime. |

Invalid or non-positive values keep the default, and the idle window never
exceeds the absolute lifetime. The absolute deadline is stored on the session, so
a rolling refresh cannot extend a session past it; a session found past the
deadline is destroyed and its cookie cleared.

In production, a request that arrives through the trusted HTTPS proxy
(`req.secure`, derived from `X-Forwarded-Proto` with `trust proxy`) upgrades the
cookie to `Secure`, even when the stored session was created over cleartext, and a
`Secure` cookie is never downgraded. Cleartext HTTP deployments keep working
without `Secure`, so local/homelab access over plain HTTP is not broken - but it
should stay on a trusted network.

The cookie name is unchanged (`connect.sid`), so the upgrade signs nobody out.
A `__Host-` prefixed cookie is deliberately not used yet: renaming the cookie
would invalidate every existing session at once and needs a coordinated release.

Existing sessions adopt the absolute deadline on their first request after the
upgrade (so they last at most 7 more days) and the idle window on the same
request.

### Validation

`backend/src/middleware/sessionSecurity.test.ts` covers the environment parsing
(defaults, invalid values, idle capped by absolute), the cookie attributes
(`HttpOnly`, `SameSite=Lax`, `Secure` only over HTTPS), rolling re-issue, the
upgrade to `Secure` on HTTPS in production without a downgrade over cleartext, and
that a session past its absolute deadline is destroyed and its cookie cleared.
Backend `tsc --noEmit` and ESLint pass.

## On-demand language catalogs

The frontend no longer ships all nine interface catalogs in its first-paint bundle. English, the
fallback, stays bundled; German, French, Spanish, Italian, Russian, Simplified Chinese, Polish and
Czech are downloaded as separate chunks when the saved or selected language needs them. The store
chunk that carried every catalog dropped from about 463 kB gzip to about 93 kB gzip, and each
catalog is now a 44-54 kB gzip chunk fetched only by users of that language.

The app waits for the saved language before the first render, so a non-English user does not see
an English flash while the catalog loads. If the catalog chunk cannot be downloaded, the app
renders with the bundled English fallback instead of staying blank. Returning to a language whose
chunk was already downloaded costs no additional request, and a language whose download failed is
retried the next time it is selected.

### Offline limitation

A language whose catalog has not been downloaded yet needs the frontend assets (or their HTTP
cache) to be reachable. Offline, the lock screen, login and every already-downloaded language keep
working, and anything not available falls back to English; a newly selected language that is not
cached stays in English until it can be fetched. English is always available.

### Validation

`frontend/src/locales/i18n-source.test.ts` covers loading a catalog on demand, English staying
bundled, a newer language pick superseding a pending switch, retrying a failed download, and
rejecting inherited object properties (`constructor`) as language codes. Frontend typecheck,
ESLint, the i18n suite and the full unit suite pass, and the production build emits the eight
catalogs as separate lazy chunks that are not preloaded in `index.html`.

## Language change keeps the live mail socket connected

Changing the interface language used to re-run the WebSocket effect: the hook's notification
strings came from the `t` function returned by `useTranslation`, whose identity changes with the
language, and it was part of the socket lifecycle dependencies. The cleanup cancelled the pending
mail refresh and invalidated in-flight unread-count requests, so a language switch could interrupt
live mail updates and unread counts. The hook now reads those strings from the stable i18n
singleton, so the interface updates without reconnecting a healthy socket.

### Validation

`frontend/src/hooks/useWebSocket.notification.test.ts` asserts that the socket lifecycle
dependencies no longer include a hook-bound translation function. Frontend typecheck, ESLint and
the full unit suite pass.

## Known safe limitations

- Android cleartext is limited to `localhost`, `127.0.0.1` and `10.0.2.2`; IPv6 loopback `::1` and
  other private addresses are not exempt. Use `localhost` or `127.0.0.1` for local development.
- `mermaid` stays at 12.2.0 until the bracketed edge-ID syntax is restored upstream or the
  diagrams are migrated; the mermaid API used by Inboxora (`initialize`/`render`) is unchanged.
- `minimatch` is forced to `^11.0.8` for `readdir-glob` through an npm override even though
  `readdir-glob` declares `^10.2.2`; the archiver directory-walk path was exercised separately and
  works with minimatch 11.
AD
- No database migration, configuration change or application version change is part of this
  patch.
- OIDC discovery and signing keys are still read without certificate verification when
  `allow_insecure` is on and no CA is trusted. A man-in-the-middle can block or confuse the
  login, but cannot obtain the client secret: the token endpoint is contacted with a verified
  certificate.
- When the OIDC discovery document was not verified, the token endpoint must stay on the
  issuer's own origin (the configured, pinned host). A provider that serves tokens from a
  different origin needs its CA trusted so the document itself is verified.
- No database migration or application version change is part of this patch; the Compose
  hardening is a container configuration change only.
- An operator who extends the frontend or backend images with writes outside the paths covered by
  the new `tmpfs` mounts (`/tmp`, plus nginx's `/var/cache/nginx` and `/var/run`) must add a matching
  `tmpfs` mount or volume.
n

## Validation

- Frontend and backend `npm audit --omit=dev --audit-level=high` report no vulnerabilities.
- Frontend typecheck, lint, the full unit suite (3969 passed), the i18n suite (2699 passed) and the
  production build passed.
- The Mermaid attachment e2e test passed against the built app, and `mermaid.parse` accepts
  `flowchart TD\nA e[1]@--> B` on mermaid 12.2.0.
- Backend typecheck, lint, the full unit suite (4366 passed, 819 skipped) and the production build
  passed; the attachment ZIP test (`mail.graphBody.test.ts`) passes with archiver 8.
- In a scratch directory, `npm ci --omit=dev` with npm 10.9.4 (the npm shipped with Node 22)
  installed the production tree and `import('archiver')` resolved.
AD
AD
- OIDC TLS scoping: backend typecheck and ESLint are clean; the OIDC route suites pass (33
  tests, including origin scoping, foreign-origin refusal, token-endpoint verification and
  `OIDC_CA_CERT` trust). The full backend suite reports 4374 passed / 819 skipped and only the
  known local `mail.graphBody` failure caused by the old `archiver` install in this checkout
  (it passes in CI). The frontend i18n suite passes (2699 tests).
- Android cleartext policy: the edited manifest and `network_security_config.xml` parse as XML,
  `aapt2 compile` accepts the full Android resource tree, and the new
  `NetworkSecurityConfigTest` passes (2 tests). A full Gradle Android build was not run in the fix
  worktree because the generated Capacitor plugin project and `node_modules` are not present
  there; the Android CI job runs `:app:testDebugUnitTest`, `:app:lintDebug` and
  `:app:assembleDebug`.
n
- `docker compose config` succeeds for `docker-compose.yml`, `docker-compose.ghcr.yml` and the
  ClamAV/HTTPS overlays. A local `nginx:alpine` container with the hardened settings (read-only root
  filesystem, `no-new-privileges`, `tmpfs` on `/var/cache/nginx`, `/var/run`, `/tmp`) starts and serves
  with worker processes as `nginx`, and a Node process with `cap_drop: ALL` writes to the `/tmp`
  `tmpfs`. The full stack was not started as part of the change.
n

## Hot-path support indexes (migration 0177)

`0177_mail_hot_path_support_indexes.sql` runs after `0176` and adds four indexes
built with `CREATE INDEX CONCURRENTLY`:

- `provider_operations (resource_id, user_id, account_id) WHERE resource_id IS NOT NULL`
  and `provider_operations (user_id, account_id, (payload->>'providerMessageId'))`
  - the visibility reconciliation and the body-cache retention probe filter on
  these columns, and the journal had no index for them;
- `messages (conversation_id, conversation_user_id, account_id)` and
  `messages (logical_message_id, conversation_user_id, account_id)` - the
  composite tenant foreign keys are checked by RI triggers on every parent
  delete, and the existing supporting indexes are partial (`is_deleted = false`),
  which RI cannot use.

### Operator impact

- Apply the migration before deploying the application version that expects it.
  It is additive: no row is rewritten and no existing index is dropped.
- `CONCURRENTLY` does not block mail writes, but it is slower than a plain build,
  uses disk roughly equal to the final index size and produces WAL. On a large
  mailbox plan for minutes and for temporary I/O; run it in a low-traffic window.
- If a build is interrupted, `IF NOT EXISTS` keeps the resulting INVALID index.
  A repair migration (the `0175` precedent) must drop and rebuild it; the runner
  will not re-run the same migration.

### Known limitations

- The indexes accelerate lookups; they do not reduce the number of rows scanned
  by the mailbox list, which is addressed separately.

### Validation

- `migrationIntegrity.test.ts` pins the complete statements (including the
  absence of a partial `is_deleted` predicate on the FK indexes).
- The full migration chain was applied to a throwaway PostgreSQL 16 database and
  all four indexes report `indisvalid = true`.
## Edge compression for text responses

The bundled edge configurations now compress text responses with gzip. nginx
defaults to `gzip off`, so the frontend bundle (about 3 MB of JavaScript before
minification-aware measurement, roughly 900 KB gzip) and API JSON were sent
uncompressed on every cold load. The Docker nginx configuration, the native
`contrib/nginx.conf` template and the Caddy HTTPS profile all enable it for
JavaScript, CSS, JSON, XML, the web manifest and SVG; already-compressed binary
formats (images, fonts) are deliberately excluded.

### Operator impact

- No configuration change is required: the settings ship in the bundled
  configurations. Operators who maintain their own nginx/Caddy config can copy
  the directives.
- `gzip_proxied any` keeps compression working behind another reverse proxy.
- In the native nginx template the directives live inside the server blocks, so
  an inherited `gzip` setting from the parent `http` block is overridden instead
  of duplicated (a duplicate directive in the same context is a fatal nginx
  error).

### Known limitations

- Pre-compressed static files (`gzip_static`) are not generated by the build;
  nginx compresses on the fly. Caddy uses gzip (not zstd) in the bundled
  profile.
- Already-compressed formats are not compressed again.

### Validation

- New regression cases in `frontend/nginx.dav.test.ts` assert the directives in
  both nginx configurations and the Caddy profile, that binary types stay out of
  `gzip_types`, that comment text cannot satisfy the assertions, and that the
  native template does not declare gzip in the shared context.
- `nginx -t` passes for `frontend/nginx.conf` and `contrib/nginx.conf` in
  `nginx:alpine` (nginx 1.31.10).
- Frontend typecheck and the focused test file pass.

## Mail list paging

The flat mail list now matches a folder through an ordered predicate: the owning account's
`folder` is checked directly, and Gmail labels are matched with an `EXISTS` semi-join. Two
additive concurrent indexes on `messages (account_id, date DESC NULLS LAST, id DESC)` back it:
one partial for `is_deleted = false AND is_archived = false`, and one `is_deleted`-only for the
Archive view, whose `(folder = 'Archive' OR is_archived = true)` filter does not imply the partial
predicate. On a seeded 300,000-message PostgreSQL 16 mailbox the specific-account INBOX page went
from ~1.16 s to 0.2 ms and the Archive page from 16 ms to 0.23 ms.

### Operator impact

- Migration `0181_mail_list_order_index.sql` is additive and runs outside a transaction with
  `CREATE INDEX CONCURRENTLY`; it rewrites no rows. It follows 0180, so apply the earlier chain first. As with
  every concurrent index build, an interrupted run can leave an INVALID index that
  `IF NOT EXISTS` keeps; rebuild it with a forward-repair migration (the 0175 precedent) before
  relying on the plan.
- No configuration change is required.

### Known limitations

- Counts, unread counts, category counts and threaded lists deliberately keep the set-based
  membership: the ordered form measured slower for whole-set aggregation (INBOX count
  ~1.18 s -> ~1.33 s) and it loses the label-driven plan for rare labels.
- A rare label page can cost ~120 ms on the 300k mailbox because the ordered scan walks dates
  until it finds matches (the set plan was ~1 ms). The INBOX page remains sub-millisecond.
- The unified inbox across several accounts does not benefit: `account_id = ANY(...)` cannot
  produce a global date order from the account-leading index, so it stays at the previous
  ~1.2-1.4 s.

### Validation

- Differential PostgreSQL test: the new predicate and the frozen legacy tuple-union predicate
  return the same rows for INBOX, Sent, Trash, Archive, a custom label and a missing folder across
  account, account-set and user scopes, covering folder+label, label-only, folder-only, duplicate
  labels, NULL `folder_path`, archived INBOX rows, malformed cross-account labels, disabled
  accounts and unified scope.
- `npx tsc --noEmit`, ESLint on the touched files and the focused vitest suites pass; the
  integration suite ran against `postgres:16-alpine`.
## OIDC token exchange Content-Length

The token exchange that completes an SSO login now sends an explicit
`Content-Length` header for the form body. It previously wrote the body without
one, so Node fell back to chunked transfer encoding, and Canaille
(authlib with hypercorn/h11) does not fill `request.form` for a chunked request:
the token endpoint answered `400 {"error":"unsupported_grant_type"}` and the
callback showed "Token exchange failed". The header is the UTF-8 byte length of
a string body (or the byte length of a buffer), so multi-byte form values are
sent intact; requests without a body are unchanged.

### Operator impact

- No configuration or migration is required. Deploying the fixed backend image
  restores SSO login through providers that reject chunked form bodies.
- The server-side behavior is the only change: client secrets, PKCE and TLS
  verification of the token endpoint are unaffected.

### Validation

- `oidc.insecurefetch.test.ts` posts a multi-byte form body to a local HTTP
  server and asserts the received `Content-Length` equals its UTF-8 byte length
  and that the body arrives complete, covers a `Uint8Array` body, and checks
  that a request without a body carries neither `Content-Length` nor
  `Transfer-Encoding`.
- The backend unit suite (379 files), backend typecheck and backend lint pass.

## Message body rendering performance

Opening, collapsing, re-expanding and re-selecting a message no longer repeats the expensive
steps of the body pipeline:

- The div-render sanitization projection runs only when the div renderer is enabled (`VITE_EMAIL_DIV_RENDER`), and its output is memoized per message id and policy (remote images, canvas tone) in a byte-bounded cache. The iframe renderer no longer pays for a second DOMPurify + PostCSS pass over the same HTML.
- Nested sender-created scroll containers are expanded by one shared helper that reads a whole document level before writing it, deepest level first, so the result is identical to the old reverse-document walk while a level costs one forced layout instead of one per element. Image loads, quote toggles and resize notifications are coalesced into one animation frame, the `ResizeObserver` watches the layout root instead of `body`, and it is disconnected while a measurement runs.
- The dark-canvas adaptation walks the message once in document order with a stack of the painted background, so every inline style attribute is parsed once instead of once per descendant, and each `<style>` block is parsed once for both sanitizing and re-theming.
- The single-message body cache and the conversation reader's body cache are LRUs bounded by an estimated 32 MiB instead of an entry count (single message) or nothing (conversation). Entries larger than the budget are not cached.
- Quote-marker detection stops after the visible lines it needs instead of materializing `textContent` for every nested ancestor.

There is no visual change and no sanitization-policy change: the DOMPurify policy, CSP,
PostCSS rules and the scroll-container expansion result are unchanged. No configuration,
migration or version change is part of this.

### Validation

- Equivalence tests compare the new dark-canvas walk and the folding groups against the old
  implementations on nested fixtures, and the batched scroll expansion against the old
  reverse walk (including a later growth pass).
- Frontend typecheck, ESLint on the touched files, the full unit suite (4061 tests) and the
  production build pass.
## Calendar rendering containment

The calendar's month and time grids no longer re-render while an event is edited. The editor keeps its own draft, so each keystroke re-renders the dialog only, and the grids are memoized against stable day buckets, handlers and per-day layouts. The month agenda builds its per-day groups through the same shared day resolver as the grid instead of filtering and sorting every event once per day, and date formatters plus "today" are computed once per render instead of once per cell.

### Operator impact

- No configuration, migration or API change: this only changes how much work the frontend repeats while rendering the calendar.

### Validation

- Frontend `tsc --noEmit`, ESLint on the touched files, the focused calendar suites (117 tests), the full frontend unit suite (4031 passed) and the production build pass.
## Batched IMAP ingest and bounded new-mail fetch

IMAP sync and backfill now write each FETCH page in **one database transaction**
instead of one transaction per message. Every message still runs under its own
`SAVEPOINT`, so a malformed row is rolled back alone and the rest of the page is
kept. Within the page, thread-id resolution and categorization are computed once
(the same lookups were previously repeated per message, and the thread id twice),
the upsert returns its row id through `RETURNING` instead of a follow-up `SELECT`,
and the conversation projection still runs in its own transaction after the page
commits.

The new-mail phase also fetches a **bounded UID page** (100 UIDs) per tick
instead of `maxKnownUid+1:*`; if the page falls entirely inside a UID hole, the
newest page is fetched instead so a hole cannot stall the sync. Remaining mail is
caught up on later ticks or by backfill. The 55-second sync deadline now closes
the connection and waits for the abandoned sync to unwind before the mailbox lock
is released, so a half-open connection's late FETCH responses can no longer be
attributed to a later command.

### Operator impact

- No configuration change and no migration.
- On a measured 20-message page the ingest path issued 148 statements in 40
  transactions before and 93 statements in 21 transactions after. The remaining
  per-message transactions are the conversation projections, which stay
  independent by design.

### Known safe limitations

- If more than one page of new UIDs arrives between ticks, UIDs older than the
  page are left to backfill / the bounded full scan, exactly like the existing
  bounded full scan. UID holes are normal IMAP and are not treated as mail.
- A message whose ingest fails is not persisted (its UID stays a hole, as
  before) and is recovered by a later backfill or reindex.
- After a deadline hit the IMAP connection is closed and re-established on the
  next tick.

### Validation

- Unit tests with a fake IMAP client prove one transaction per FETCH page,
  SAVEPOINT isolation of a failing row, conversation projection after the page
  transaction, the bounded UID range with the hole jump, and that a failed
  message never raises the UID watermark.
- `imapManager.flags.integration.test.ts` (real PostgreSQL) proves a multi-row
  upsert applies each row's own flags and that a row-level failure rolls back
  only that row.
- Backend `tsc --noEmit`, ESLint, the full backend suite, and the IMAP
  integration suites against a throwaway PostgreSQL 16 pass.
## Mail search predicate indexes (migration 0180)

`0180_mail_search_predicate_indexes.sql` runs after `0179` and adds six GIN
indexes built with `CREATE INDEX CONCURRENTLY`, so that every arm of the
per-term mail-search OR is index-supported:

- trigram (`pg_trgm`) on `to_addresses::text`, `cc_addresses::text`, `snippet`,
  `body_text` and on the capped html-stripped body
  `regexp_replace(LEFT(coalesce(body_html,''), 600000), '<[^>]*>', ' ', 'g')`;
- `to_tsvector('english', LEFT(coalesce(body_text,''), 600000))`.

Existing trigram indexes already covered `from_name`, `from_email` and
`subject`, and a GIN index covered the stored `search_vector`. The search query
itself is unchanged: the indexes mirror its expressions byte for byte, so
matching semantics stay exactly the same (substring `ILIKE`, not FTS-only).

### Why this approach

Two directions were measured on a throwaway PostgreSQL 16 with 300k messages
and 1.65 GB of realistic body text:

- **Indexes for every arm (chosen).** All six selective benchmark cases
  (`invoice` in a folder, all folders, two terms, a Polish inflected term, a
  negated term and `in:Archive`) went from the 30 s `statement_timeout` to
  96-1034 ms, and the plans use `BitmapOr` over all ten arms with no
  `Seq Scan` on `messages`.
- **Normalized stored columns plus a restructured query.** Simulating its
  cheaper recheck (stored stripped text and stored tsvector) still took 10.5 s
  for a common term, which remains over the timeout, while requiring a schema
  change, a trigger, a batched backfill, retention integration and a guard for
  the 1 MB tsvector limit. It was rejected.

The new indexes add about 570 MB on a 1.85 GB mailbox and GIN write
amplification on `messages`; the build took about 9 minutes for 300k messages.

### Operator impact

- Apply the migration before deploying the application version that expects
  it. It is additive: no row is rewritten and no existing index is dropped.
- `CONCURRENTLY` does not block mail writes, but it is slower than a plain
  build, uses disk roughly equal to the final index size and produces WAL. On a
  large mailbox run it in a low-traffic window; plan for minutes and for
  temporary I/O.
- If a build is interrupted, `IF NOT EXISTS` keeps the resulting INVALID
  index. A repair migration (the `0175` precedent: `DROP INDEX`, then rebuild)
  must handle it; the runner will not re-run the same migration.

### Known limitations

- Very common terms can still exceed `statement_timeout`: the bitmap recheck
  has to evaluate the exact predicate on many candidate rows. This was already
  the case before the change and is not made worse by it; early-terminating
  ranked search is a separate improvement.
- Terms shorter than three characters have no trigrams and cannot use the
  trigram indexes; they fall back to a scan, as before.
- The FTS arm keeps the 600k-character cap on the body text (the existing
  1 MB tsvector guard). The `ILIKE` body arm reads the full column, so a match
  beyond the cap is still found.

### Validation

- Measured with the real `searchMail()` on PostgreSQL 16: p50 of five warm runs
  per case, before (all cases timed out at 30 s) and after (96-1034 ms for the
  selective cases). The captured plans show `BitmapOr` over the ten arms.
- `mailSearch.test.ts` cross-checks every positive-term arm against the index
  definitions in the migration chain, pins the exact arm expressions, and
  asserts the account/soft-delete/folder/trash/access scope and the unchanged
  negation rule.
- `mailSearch.integration.test.ts` adds Polish inflected bodies, an html-only
  body, a mid-word substring and a body longer than the FTS cap.
- `migrationIntegrity.test.ts` pins `0180` after `0179`, the `-- no-transaction`
  marker and the concurrent index statements.

## DAV sync and calendar feed performance

Three hot paths from the performance audit are now bounded or set-based. No sync
semantics change: the same rows, conflicts, skipped events and ownership checks apply.

- **Secret calendar feeds** expose a rolling window instead of every event ever
  imported: one year in the past and two years in the future, plus every recurring
  series (a series that started before the window can still have occurrences inside
  it). A conditional request is answered from a validator built from the calendars'
  sync versions and the window, so a `304` costs one aggregate read and never
  selects or serializes an event. For a cache miss, the ICS body is unchanged for
  events inside the window.
- **External calendar sync** reuses the components already parsed for UID grouping
  instead of serializing and parsing each event again, and writes the snapshot with
  one `INSERT ... SELECT FROM unnest(...)` instead of one upsert per event (each of
  which fired three triggers). The conflict clause and the "only write changed
  values" predicate are the same; unsupported events are still skipped
  individually and reported with the same warning.
- **CardDAV sync** compares each card's stored content hash and remote ETag before
  parsing it, so an unchanged card costs no vCard parse and no contact or link
  write. Contacts and `remote_object_links` are written with one set-based
  statement each, and the local ids are read back in one query. Source ownership,
  the per-source lease and the projection fence still guard the same single
  transaction.

### Known safe limitations

- The feed validator includes the window, so it changes at UTC midnight and a
  client may re-download a feed once per day even when no calendar changed.
- An unchanged CardDAV card is trusted from its stored hash and ETag; it is not
  re-parsed on every pass. A card that duplicates another book's email is still
  parsed when a merge would rewrite that other book's contact.
- Events outside the feed window are no longer served by the subscription; a
  client that needs older history should use the calendar UI.

### Validation

- The exact set-based SQL statements were run against a freshly migrated
  PostgreSQL 16 database: repeated runs are no-ops, changed rows update, and the
  feed window keeps recurring series while dropping old one-off events.
- `carddavSync.test.ts`, `externalCalendarSync.test.ts` and `calendarFeed.test.ts`
  were extended for the unchanged-card skip, the multi-row batch payloads and the
  serialization-free `304`.
- Full backend suite: 4725 passed, 827 skipped. `tsc --noEmit` and ESLint
  (`--max-warnings 0`) pass.
## Performance diagnostics include transactions and pool waits

The in-memory performance baseline used by the diagnostics report previously
timed only statements issued through the pool-level query helper. Statements run
inside a transaction - most writes and all conversation ingest - were invisible,
and there was no metric for time spent waiting for a pooled connection.

Transaction clients are now wrapped in a timing proxy, and the wait for
`pool.connect()` is recorded in a separate histogram (`db.poolWait` in the
snapshot), including the wait that ends in a connection timeout. All metrics
remain bounded histograms with route patterns only, no ids or message content,
and are reset on restart.

### Operator impact

- No configuration change. The diagnostics report gains `poolWait` (count, mean,
  p50, p95, max) next to query latency, and query latency now covers writes and
  ingest it previously omitted.
- Slightly more per-query overhead (one `process.hrtime` pair per statement and
  one per pool acquisition); it is measurement only and does not change queries.

### Known limitations

- Percentiles are estimated from histogram buckets (upper bound of the bucket).
- Metrics are per process and lost on restart; with several backend replicas each
  has its own view.
- `pool.connect()` timeouts are recorded, but the request still fails with the
  original error.

### Validation

- Unit tests cover transaction-client timing (elapsed milliseconds recorded only
  after settlement) and full pool-wait aggregation/reset.
- `tsc --noEmit` and ESLint on the touched files pass; the backend suite passes.

## Mail flag worker throughput and counter maintenance

The durable worker that confirms read/star changes used to process one global
FIFO: 25 intents every 15 seconds, one at a time, and every confirmed intent
recounted the whole folder and emitted three WebSocket broadcasts per message.
A 500-message bulk action therefore left 475 intents queued and starved every
other account, while connected clients received hundreds of redundant events.

Dispatch is now bounded but parallel: 6 intents at once globally, with at most
2 per IMAP account (the account's two pooled connections) and 4 per Graph/Gmail
account, and due intents are picked round-robin across accounts so one bulk
action cannot take every slot. The per-account advisory-lock ordering and the
journal-before-network rule are unchanged: an intent is still persisted and
claimed before any provider call, and the provider call still happens outside
the final transaction.

Folder unread counters are updated by a signed delta inside the transaction
that confirms the intent rather than by a full recount afterwards. Star-only
changes do not touch unread counts at all. To keep the cached counter honest, a
touched folder is recounted from the `messages` table at most once per five
minutes (immediately when a delta had to be clamped at zero), and any corrected
drift is reported as `mail_flag_unread_reconciled`; a clamp is reported as
`mail_flag_unread_clamp` with the dropped amount. Both appear in the existing
diagnostics sync signals.

Notifications are coalesced per account over 250 ms: one `message_flags` event
carrying every changed message, one `sync_complete`, one `folders_synced` and
one plugin section invalidation per batch. Sibling readback obligations are
inserted with one set-based statement instead of one round trip per copy, and
the Graph immutable-id preference is read once per connection per batch.

### Operator impact

- No configuration change and no migration. The worker keeps its 15-second
  cadence and 25-intent tick; the work inside a tick is what is parallel now.
- Provider load stays bounded by the same per-account limits as before (the
  IMAP pool of two connections is not exceeded), while other accounts get their
  turn in every tick.
- Connected clients receive far fewer WebSocket events for bulk actions. The
  payload of `message_flags` is unchanged (an array of changes).

### Known limitations

- The folder unread count is a cache. A delta can still be clamped if the cache
  was already below the true value; the clamp is reported and triggers a
  recount, but the count is repaired on that path rather than instantly for
  every folder.
- The periodic reconciliation only covers folders touched by a flag change.
  Drift introduced by other code paths remains the responsibility of their own
  sync/recount logic.

### Validation

- `mailFlagState.integration.test.ts` covers star-only changes not touching
  unread counts, a 12-message bulk read producing one broadcast batch per
  account with an exact final count, a delta clamped at zero with its
  diagnostic, and reconciliation restoring a drifted count.
- `mailFlagState.test.ts` covers the per-account caps (2 IMAP, 4 HTTP), the
  global bound, stop handling and error propagation.
- `tsc --noEmit` and ESLint on the touched files pass; the focused PostgreSQL
  suites (`mailFlagState`, `imapManager.flags`, Graph and Gmail sync) pass.
## Microsoft Graph page ingest batching

A Microsoft Graph mail delta page used to do its bookkeeping one message at a
time: a location read, a SAVEPOINT, the upsert, the header update, a legacy
binding lookup and a pending-removal delete for every message (roughly seven
statements each, about 1400 for a 200-message page). The page now reads each of
those once: one location read for every identity on the page (including the
move-receipt projection), one read of the compatibility UIDs of the folder, one
upsert per message with the header hydration folded in, one legacy-binding
candidate join and one pending-removal delete. UID collisions are resolved from
the folder read before the insert, so the ordinary insert needs no SAVEPOINT.
The projection of a page into the conversation engine also runs in one
SERIALIZABLE transaction under the existing per-account serialize key, with a
SAVEPOINT per row, instead of one serialized transaction and commit per message;
a row that fails is rolled back alone and recorded by the same failure
bookkeeping, and if the page transaction itself cannot commit the single-row
path runs instead.

### Impact

- No identity, threading or visibility rule changed: the same rows are written
  with the same provider identity, flags, UID selection, legacy bindings and
  tombstone ordering as before.
- No migration or configuration change. Existing Graph accounts pick the
  batching up on their next sync.

### Validation

- `graphMailSync.pageBatching.test.ts` counts the statements of a 200-message
  page with a fake client (205, against roughly 1400 before) and pins one
  location read, one UID read, one binding join, one pending-removal delete and
  no SAVEPOINT on the ordinary path.
- `conversationRowIngest.batch.test.ts` proves one transaction per page under
  the per-account key, a SAVEPOINT per row with the failed row rolled back
  alone, and the single-row fallback when the page transaction cannot commit.
- `graphMailSync.integration.test.ts` compares the final messages, logical
  messages and conversation copies of the batched page against the old per-row
  loop on a real PostgreSQL 16 database; the Graph integration suites (46
  tests) pass.

## Frontend store subscriptions and mail-list render boundaries

The mail workspace used to subscribe to the **whole** Zustand store in
`App`, `MailApp`, `Sidebar`, `MessageList`, `CommandPalette`,
`NotificationToasts`, the WebSocket hook and `ConversationMessage`. Every
`set()` - a toast, a sync counter, a sidebar width - therefore re-rendered all
of them, and because the component tree had no memo boundaries that cascaded
into every visible list row and open message. Each of those sites now selects
only the fields it reads, so a change re-renders the components that use that
field and nothing else.

`MailApp`, `MessageList`, `Sidebar`, `CommandPalette` and the mail-list row
components (`ThreadRow`, `ThreadChildRow`, `MessageRow`) are wrapped in
`React.memo`. Row handlers are passed as stable callbacks backed by refs that
always hold the latest implementation, so a parent render that does not change
a row's data no longer invalidates every row. In `MessageList`, the folder
search results, the GTD tab unread badges, the archive view key and the bulk
selection sets are memoized instead of being recomputed on every render.

### Impact

- No behaviour change: the same values are read and the same handlers run.
- Typing in the search box, opening a message or receiving a notification no
  longer re-renders unaffected rows or sibling panels.
- Known safe limitation: the list still renders every message of the loaded
  page; this change only removes wasted re-renders. Windowing/virtualization of
  the mail list is a separate follow-up.

### Validation

- New render-count tests in `MessageList.performance.test.tsx`: an unrelated
  store field (`rightSidebarWidth`) produces no `MessageList` commit and no row
  render; a field the shell reads (`notifications`) re-renders the shell but not
  the memoized rows; toggling a row prop still re-renders rows (positive
  control).
- `npx tsc --noEmit`, ESLint on the touched files and the full frontend suite
  (4064 tests) pass; the production build succeeds.

## MCP calendar paging and grant reuse

`list_events` used to fetch every occurrence in the requested range (up to 366
days) through `GET /api/calendar/events`, then discard all but 50 in the MCP
process; `search_events` filtered the same fully materialised array in memory.
The tool now asks the events endpoint for one row beyond the page, and the
endpoint applies `LIMIT`/`OFFSET` to the indexed materialised-occurrence read.
It reads `offset + limit` rows rather than only the page, because the live
fallback and contact dates are merged before the page is cut: the first
`offset + limit` merged rows can contain at most that many materialised rows,
so the merge stays exact. `search_events` sends its term as a SQL prefilter
over the same fields the tool matches (summary, description, location,
organizer and attendee values); the exact value-only filter stays in the MCP
layer. The MCP response shape and the 366-day cap are unchanged.

Each MCP POST also resolved its live grant twice (once in the HTTP handler and
again inside the protocol server or the read-tool registry), re-running the
`mcp_grants` query and the restrictions parse for every tool call. The grant
resolved for the request is now passed into the tool invocation and reused for
the tool list and the entry authorization check; every later re-check of a
write operation (after preparation, before dispatch and on the receipt) still
reads the grant fresh, so revocation and scope changes keep their semantics.

### Known safe limitations

- The search push-down runs only for ASCII terms. PostgreSQL `lower()` follows
  the database locale, so a non-ASCII term stays an in-memory filter to keep
  the JavaScript case-folding behaviour exactly.
- A searched read is still not paged in SQL: the SQL predicate is a prefilter,
  not the exact match, so the page is cut after the exact filter. Broad terms
  therefore still read every prefiltered occurrence in the range.
- Reusing the grant removes only the duplicate read at request entry. A write
  that enters an approval or dispatch state still re-reads the grant at each
  deliberate authorization boundary.

### Validation

- `calendarTools.test.ts`: a page request sends `limit = limit + 1` and its
  offset and returns `nextOffset` from the extra row; the search term is sent
  as `q` while a non-matching prefiltered event is still dropped; availability
  stays unpaged; the 366-day cap rejects before any domain read.
- `calendar.test.ts`: the materialised read carries
  `ORDER BY ... LIMIT $n OFFSET $m` with `offset + limit` rows, an ASCII search
  adds the value-only SQL predicate, a non-ASCII term stays in memory, and an
  invalid page is rejected before querying.
- `server.test.ts`: listing and calling a tool make no `mcp_grants` query when
  the request grant is supplied, the grant reaches read and write invocations,
  and a tool invoked without one still re-reads it.
- `mcp.integration.test.ts` on PostgreSQL 16: `list_events` paging and
  `search_events` over the real SQL pass, as do the existing calendar CRUD
  flows.
## Bulk provider moves resolve once and stay bounded

Moving or trashing many messages on a Microsoft Graph or Gmail account used to
repeat the same metadata lookups for every message and call the provider one
message at a time. A 500-id request could issue 500 sequential provider calls
plus thousands of SQL statements just for the per-message resolution.

The shared move helpers now resolve the per-account data once:
`immutableIdsEnabled` and `graphFolderIdForPath` for a Graph batch, and the
Gmail path↔label catalog for a Gmail batch (moves and archives). Provider calls
run with bounded concurrency (four in flight) instead of sequentially, and
`bulk-delete` passes the account's whole Trash batch to the helper instead of
wrapping each message separately.

### Impact

- Per-message behaviour is unchanged: each message still gets its own journal
  claim, idempotency key, `outcome_unknown` handling and local projection
  (Graph re-identification and UID-collision retry, Gmail label membership).
- A failure for one message is reported for that message and does not cancel
  already-started or later messages.
- The HTTP response shape and which messages are reported as moved/deleted are
  unchanged.
- No migration or configuration change.

### Known safe limitations

- Concurrency is capped at four; the provider `$batch` endpoints are not used,
  so a large batch still performs one provider call per message, just in
  parallel.
- Permanent removals already in Trash/Drafts remain per-message calls.

### Validation

- `mail.graphMove.test.ts` counts one Graph folder/immutable-id resolution and
  one Gmail label-map resolution per request, measures a peak of four in-flight
  provider calls (never more), proves one failing message does not cancel its
  siblings, and checks every moved row is still projected exactly once.
- `gmailMailMove.test.ts` proves a pre-resolved label map produces the same
  `message_labels` writes as the sequential lookup, and that a concurrent batch
  matches the sequential projection.
- `graphMailMove.test.ts` proves a caller-resolved destination folder id is used
  without another query, including the not-found refusal.
- Full backend suite, the PostgreSQL 16 mail integration suites
  (`mail.mixedBulkTrash`, `mail.graphLegacyIdentity`, `mail.cacheAccess`,
  `graphMailContinuity`, `gmailMailMutations`, `providerMutationService`) and
  typecheck/lint pass.
## Virtualized mail list

The mail list rendered every loaded row. Infinite scroll keeps appending
pages, so a long session could hold thousands of rows and more than a hundred
thousand DOM nodes, and each new page made rendering and scrolling slower. The
list now virtualizes its rows over the existing single scroll container: only
the rows around the viewport (plus a small overscan) are mounted, and the
wrapper keeps the full scroll height. The dependency is `@tanstack/react-virtual`.

Thread rows, expanded thread children and flat message rows are all rendered
inside one virtual item per thread or message, so their shapes are unchanged.
Rows keep a stable identity key (the thread id in threaded view, the physical
message id in the flat list and search results) and report their measured
height, so expanded conversations and optional snippets do not overlap or
leave gaps. Selection and shift-range, selection mode and the bulk toolbar,
swipe actions, long-press, context menu, hover quick actions, thread
expand/collapse, infinite-scroll loading, pull-to-refresh, the FAB and
scroll-top state, search results and the empty/loading states are unchanged.
Scroll-to-selected now asks the virtualizer for the row's index first and
queries/focuses the row after it is mounted, so arrow-key navigation to an
offscreen row still works.

### Impact

- No store, API or backend change. The rows are the same rows with the same
  props and handlers; only the mounted subset changes.
- Known safe limitations: a row that scrolls out of the window is unmounted.
  An in-progress desktop drag or a swipe that leaves the window can therefore
  lose its DOM target; both gestures start on a visible row and stay within
  one row height, so this needs a deliberate scroll during the gesture.
  Expanded-thread heights are measured after mount, so the scrollbar can
  settle by a few pixels on the first expansion.

### Validation

- `MessageList.virtualization.test.tsx` renders 1,000 loaded messages and
  asserts fewer than 60 `[data-msgid]` rows are mounted, then scrolls to the
  end and asserts later rows mount while early ones unmount; a second test
  selects an offscreen message id and asserts the virtualizer scrolls to it
  and mounts it.
- `MessageList.loadMore.test.ts` and `MessageList.performance.test.tsx` pass
  unchanged, as do the full frontend suite, TypeScript, ESLint, the production
  build and the mail Playwright specs (`e2e/mail-*.spec.ts`) on
  chromium-desktop.

## Conversation reader and store render costs

The remaining frontend findings of the performance audit remove repeated work
without changing what is displayed:

- A conversation reader now coalesces refresh hints (socket sync, optimistic
  action, list refresh) into one CE/native fetch pair, and ignores hints that
  name another account or conversation. Previously every `inboxora:refresh`
  refetched both the conversation detail and the native thread.
- Conversation cards are memoized and receive stable callbacks, so expanding
  one card or loading one body no longer re-renders every sibling. Address
  strings are parsed once per raw value, and the reader date formatter is
  cached per locale instead of being rebuilt on every render.
- A socket refresh clears the thread cache with one store update instead of one
  update per cached thread, and only threads that can belong to the refreshed
  accounts are dropped (deep-link stashes and the expanded thread are kept).
- The selected-message id selector reuses a flattened thread index until the
  thread cache actually changes, instead of flattening every cached thread on
  every store notification.
- Unread-count increment/decrement and server-count application compare first
  and skip the store write when nothing changed, so no-op updates no longer
  notify subscribers. Message restore sorts by precomputed timestamps.
- `useMobile` is backed by one module-level viewport store: all consumers share
  a single matchMedia listener, ResizeObserver and post-layout timer instead of
  creating a set per component.
- The command palette mounts its dialog only while open, so its action list and
  icons are not rebuilt during closed-palette renders.
- Preference hydration accumulates independent fields into one store update
  after login, and the (up to 2 MB) custom notification sound is read from
  localStorage lazily on first playback or when the notification settings open,
  not during store creation.

### Known safe limitations

- Refresh hints without account information (generic `inboxora:refresh`
  events) still refresh the open reader; only hints that carry an account are
  scoped.
- Cached threads whose messages have no account id are cleared conservatively.

### Validation

- `store/frontendPerfBatch.test.ts` asserts one notification for a bulk thread
  clear, account-scoped retention, no notification for kept threads, a single
  thread flatten across repeated selector calls, no notification for no-op
  unread writes, and newest-first restore order.
- `store/preferenceHydration.test.ts` asserts a large preference response
  produces exactly one store notification; `store/customSoundLazy.test.ts`
  asserts the custom sound is read once, lazily.
- `hooks/useMobile.test.tsx` mounts two consumers and asserts one shared
  matchMedia listener, ResizeObserver and timer, plus cleanup on unmount;
  `components/CommandPalette.closed.test.tsx` asserts zero translation/action
  work while closed and a built list when open.
- `utils/formatDateCache.test.ts` counts Intl formatter construction;
  `components/ConversationMessage.reply.test.ts` counts address-property reads;
  `utils/conversationRefreshScope.test.ts` covers account/conversation scoping.
- Full frontend suite (4,118 tests), `tsc --noEmit`, ESLint and the production
  build pass.
## Microsoft Graph calendar and folder sync batching

The 2026-12 Microsoft Graph performance audit's remaining findings are fixed
without changing what a sync stores or which cursor it trusts.

- **Calendar expansion (`CG3`).** The beta event delta answers a reduced
  resource, so every changed event used to be read back with its own sequential
  HTTP GET. The expansion now uses Graph JSON `$batch` (at most 20 sub-requests
  per call): a 100-event page costs 5 round trips instead of 100. Sub-responses
  are matched back by id, so event identity and page order are preserved. A
  sub-request that answers `404`/`410` becomes the deletion tombstone the
  projection already handles (a sub-request's `410` is never mistaken for an
  expired delta cursor); throttling, auth or server failures still raise a typed
  provider error, so the cursor cannot advance past an event that was not read.
- **Calendar page transaction (`CG5`).** One delta page of event groups is now
  applied in **one** fenced transaction with a `SAVEPOINT` per group, instead of
  one transaction (collection lock, lease fence and projection statements) per
  group. A bad event rolls back only to its savepoint; the page's other groups
  are kept, and the run fails before the cursor moves.
- **Durable page checkpoints (`CG9`).** Calendar and contacts deltas persist
  `{nextLink, fullSync, baselineStartedAt}` in `sync_states.page_checkpoint`
  after every applied page, exactly like Graph mail. A restart follows the
  stored continuation instead of re-reading the delta from the start, and the
  sync cursor is still committed only after the last page. An expired
  continuation is cleared durably before a baseline, so a restart cannot restore
  it for ever.
- **Folder sync (`CG6`/`CG7`).** The eight well-known folder aliases are
  resolved in one `$batch` per connection instead of eight GETs per account;
  folder discovery reads `/me/mailFolders/delta` from a stored cursor and walks
  the whole tree only when the delta shows a structural change (new, renamed,
  moved or deleted folder), while counts-only changes update the counters in
  place. INBOX, Sent and Drafts are projected (and their messages synced) first
  instead of following an opaque provider-id order.

### Operator impact

- No migration and no configuration change. Existing connections pick the new
  behaviour up on their next scheduled or manual sync; the stored folder delta
  cursor starts from a baseline on the first run after the upgrade.

### Known safe limitations

- A baseline that is resumed from a page checkpoint is not reconciled at the
  end: the ids of the pages read before the restart are not in memory, so
  absence from the resumed part is not deletion evidence. A later complete
  rebuild reconciles them; nothing is deleted on a guess.
- The folder delta fast path trusts Graph's `@removed` entries for deletions. A
  mailbox whose delta never reports a removal keeps the folder until a
  structural change triggers the authoritative tree snapshot.
- Page size and batch size are fixed caps (100 and 20); a very large calendar
  page is still split into several batch calls.

### Validation

- `graphCalendar.test.ts` proves a >20-event page is expanded in order in two
  batches (20 + 5) with every id and subject preserved, that a 404 sub-request
  becomes a tombstone while a 429 keeps its typed retryable error, and that a
  failed expansion is not a deletion.
- `graphCalendarSync.integration.test.ts` (PostgreSQL 16) proves a 25-event
  page is stored completely, a failed sub-request stores nothing and leaves the
  cursor and checkpoint empty, a capped run resumes from its checkpoint without
  re-reading page 1, and a savepoint failure keeps the page's earlier and later
  groups in one transaction.
- `graphContactsSync.integration.test.ts` proves a capped contacts delta
  resumes from its checkpoint, does not re-request page 1 and commits the delta
  cursor only at the end.
- `graphMail.test.ts` and `graphMailSync.integration.test.ts` prove the role map
  is one batch request, a counts-only folder delta does not walk the tree, the
  role map is resolved once for a connection with several accounts, INBOX sorts
  first, and a deleted folder is still reconciled by the snapshot.
- Backend `tsc --noEmit`, ESLint on the touched files and the full backend suite
  (451 files, 5,605 tests passed, 61 skipped) against PostgreSQL 16 pass.

## Mail list keyset paging and cached list counters

The threaded message list no longer re-runs the whole-folder aggregate for every
page position or for a second count query. The page is selected by a keyset over
the full thread key `(MAX(date), account_id, thread_key)` - explicit
`NULLS LAST`, explicit mixed-direction predicate, and a cursor built from the
paged thread row with the database's microsecond date text. One materialized
membership CTE feeds both the page and the thread count, and the count rides the
same statement as a window, so the first page groups the folder once instead of
three times. On a seeded 300,000-message PostgreSQL 16 mailbox the first threaded
page dropped from 3.15 s to 1.32 s and a deep threaded page from 1.93 s to
1.25 s. A dedicated `thread_summary` table remains a follow-up project: the
first page still has to aggregate the folder, and keyset only removes the
repeated work for later pages.

The flat list accepts an optional opaque keyset cursor `(date, id)` with the same
microsecond/NULL handling while the existing `offset` contract keeps working.
The web client still pages with offsets; the backend cursor is documented and
tested so the frontend can migrate without another API change.

`GET /api/mail/unread-counts` and `GET /api/mail/category-counts` are cached per
user for a short TTL (10 s) behind a generation that every mail-mutation
broadcast, read/star/category request and credential revocation advances.
`messages` remains the source of truth: a miss or an invalidation runs the exact
query. The category query now filters `is_read = false` and uses a plain
`COUNT(*)` per category (922 ms -> 603 ms uncached on the seeded mailbox), so a
category with no unread mail is absent from the response instead of present as
zero; the web client already defaults missing tabs to zero. A repeated unread
refresh is served in 0 ms instead of ~1 s.

Migration `0184_graph_binding_legacy_lookup.sql` adds the
`(legacy_message_id, account_id) WHERE status = 'bound'` index used by the
canonical-copy anti-join. The conversations list now evaluates that projection
once in a materialized CTE instead of six times.

### Upgrade and rollout

Apply migration 0184 after 0183 and before restarting the backend with this
release. It is additive and `CREATE INDEX CONCURRENTLY` (the file is
`-- no-transaction`), so mail keeps flowing while it builds; on a large mailbox
expect background I/O and temporary disk for the index. An interrupted build can
leave an `INVALID` index that `IF NOT EXISTS` will not replace; repair it with a
follow-up migration that drops and rebuilds it (the 0175 precedent). No
configuration change is required.

### Known safe limitations

- The count cache is in-process. With several backend replicas, a mutation
  handled by one replica invalidates only that replica immediately; the others
  can serve a stale count for at most the 10 s TTL. It is keyed by authenticated
  user id and generation, so it can never cross users, and a miss always reads
  `messages`.
- Threaded pages are selected by `(MAX(date), account_id, thread_key)` but each
  page is displayed by its representative `(date, id)`; threads with equal dates
  can therefore swap order between a single large page and concatenated pages.
  No thread is skipped or duplicated.
- The flat keyset is backend-only for now; the frontend still uses offsets.
- Exact per-thread counters (`thread_summary`) are not introduced here.

### Validation

- `messageService.test.ts` covers the cursor codec (microsecond text, mode
  mismatch, malformed/truncated dates), the flat and threaded keyset SQL, NULL
  boundaries, boundary-cursor source and page trimming.
- `messageService.integration.test.ts` (PostgreSQL 16) seeds equal dates, NULL
  dates, microsecond-only differences and two accounts sharing a `thread_key`,
  then proves that concatenated keyset pages equal the full result with no gap
  and no duplicate for limits 1, 2 and 3 in both list modes.
- `mailCountCache.test.ts` and `unreadInboxCounts.test.ts` cover per-user
  isolation, invalidation, single-flight, TTL expiry, failed-load eviction and
  the late-load-after-invalidation guard; `mail.unifiedInbox.test.ts` proves
  category counts are reused per account scope and never across accounts.
- `conversations.listScope.test.ts` pins the single materialized visibility CTE,
  `migrationIntegrity.test.ts` pins 0184 after 0183, and the conversations
  visibility suite runs against PostgreSQL 16.
- Backend `tsc --noEmit`, ESLint on the touched files, the full backend Vitest
  suite and the touched PostgreSQL-backed suites pass.

## Warm mail navigation restores views from a bounded snapshot

Switching between folders, accounts and the unified inbox used to clear the
message list first and read the cached first page back in a passive effect, so
the empty state (and its skeleton) could paint for a frame before the rows came
back, and the scroll position was lost. The list now keeps a per-view snapshot
of the first page, total, `hasMore` and scroll offset, and restores it in the
same commit as the navigation, before the browser paints and before the
revalidation request starts. The request still always runs: a snapshot is warm
pixels, never a freshness claim.

Hovering or focusing a folder or account in the sidebar (or a folder in the
in-list search results) prefetches that view's first page with low priority:
one request at a time, debounced so moving the mouse across the tree does not
fire one per folder, aborted by a newer intent, and skipped when the view is
already cached or loading.

### Impact

- No backend, API or store-shape change. The snapshot key is the same query
  parameter set the list already sends (`accountId`/unified, folder, unread,
  category, threaded, page size).
- The cache stays bounded by entry count (24), retained rows (2,000) and an
  estimated byte budget (2 MB), with the existing five-minute TTL. It is
  fenced by auth epoch and cleared on lock, logout and identity change; a
  restored page is also rejected if any row belongs to another account.
- Known safe limitations: only the first page is cached, so a remembered
  offset deeper than that page clamps to the restored content. Expanded
  thread state is not restored (its thread data is not cached). A background
  revalidation that returns an empty page without an explicit empty total is
  ignored in favour of the visible rows until the next response reconciles
  them. Prefetch uses the current unread/threaded filters and the INBOX
  `primary` category; another category is simply a cache miss.

### Validation

- `mailListCache.test.ts` covers the byte-budget LRU, the conservative size
  estimate, remembered scroll offsets surviving a revalidation without
  extending the TTL, auth-epoch discarding, and in-flight reporting.
- `mailViewPrefetch.test.ts` proves repeated intents coalesce into one
  request, a cached view and an in-flight request are skipped, a newer intent
  aborts the old one, and cancel/disallowed contexts stop queued work.
- `MessageList.viewCache.test.ts` (jsdom) proves that a navigation inside
  `flushSync` already has the cached rows in the store and DOM with the fetch
  still pending (a passive effect could not), that an auth-epoch change
  discards the snapshot, that an empty background refresh keeps the rows and
  scroll position, that leaving a view remembers its offset, and that repeated
  hovers prefetch once.
- The full frontend suite (4,132 tests), `tsc --noEmit`, ESLint with zero
  warnings, the production build and the mail navigation Playwright spec
  (`e2e/mail-navigation-performance.spec.ts`, 10 tests on chromium-desktop)
  pass.


## Mail actions and rule runs: batching, bounded dispatch and durable cleanup

This is the remaining mail-action/rule group of the 2026-12 performance audit
(D7, D9, D10, D15, D16, D18).

- **Rule execution (D7).** A rule page used to execute each message's actions
  one by one and await every provider call. The engine now walks each message
  as a step generator and runs one step per message per round, so equal
  operations are coalesced: one durable flag-intent batch for the page and one
  IMAP `MOVE` per destination group. Ordering inside a message is unchanged
  (a later rule still sees the moved message's new folder/uid and read state);
  only independent messages interleave. Body fallback reads for IMAP rules run
  with four in flight instead of one at a time.
- **Rule runs are background jobs (D7).** `POST /api/rules/run` validates
  ownership, starts one run per user and answers `202 {jobId}`. Counters are
  streamed as `rules_run_progress` over the WebSocket and the job remains
  readable at `GET /api/rules/run/:jobId` for ten minutes. A second request
  while a run is active joins it instead of scanning the INBOX twice.
- **Bulk spam/ham (D9).** The selection is sent to
  `POST /api/mail/messages/bulk-spam` or `/bulk-ham` (max 500 ids) instead of
  one HTTP request per message. Moves run with three in flight and all
  training rows are applied in one per-user transaction. The response reports
  `moved`, `providerGone`, `failed[{id,error}]` and `trained`, so a per-message
  failure is still visible; the client restores only failed rows.
- **Dispatch deadline (D10).** The 2 s budget of a bulk flag request now
  aborts the provider call already running, not just the next loop turn. An
  aborted started write is reported `outcome_unknown` (code
  `MUTATION_OUTCOME_UNKNOWN`) and its durable intent goes to readback; it is
  never retried as a write. An abort before dispatch releases the claim as
  pending, which is safe because no provider call was made.
- **Emptying a native folder (D15).** Emptying a Graph/Gmail folder is now a
  durable job (`mail_folder_empty_jobs`): the cursor is committed after each
  50-message page, provider deletes run four at a time, local rows are deleted
  as deletions are confirmed, and a restarted server resumes unfinished jobs
  from their cursor. A provider `404` is treated as already gone (the local row
  is a ghost); refused messages stay local and are reported in
  `folder_emptied` (`ok:false`, `removed`, `refused`).
- **On-demand folder sync (D16).** Repeated opens of an empty folder are
  debounced per `(account, folder)` for 60 s on the client and on the server,
  and only one sweep per account runs at a time; a repeat is answered
  `{ok:true, skipped:'recent'|'in_flight'}`.
- **Smaller fixes (D18).** The bulk-archive destination notification builds
  its message→account map once instead of a nested scan per folder, and the
  Sent `APPEND` after an SMTP send runs in the background instead of holding
  the send response for up to 20 s.

### Upgrade and migration

`0186_mail_folder_empty_jobs.sql` (after `0185_provider_sync_hint_mail_scopes.sql`)
creates the job table and its resume index. It is additive and touches no mail
row. Apply migrations before rolling out this backend; jobs created afterwards
resume automatically after a restart.

### Known safe limitations

- The rule batch interleaves messages; actions of different messages can reach
  the provider in a different relative order than before. No rule's decision
  depends on another message, and folder-count adjustments are still applied
  per message.
- `rules_run_progress` is best effort: a client that misses an event can read
  the job with `GET /api/rules/run/:jobId`. The job registry is in-process, so
  after a restart the status endpoint no longer knows the old job (its rule
  effects are already durable).
- A bulk spam/ham move is not rolled back when the single training transaction
  fails; the response then reports `trainingFailed:true`, and retrying the same
  selection finds the messages already in the destination and trains them.
- Bulk spam/ham still moves one message at a time (three in flight), not in a
  provider `$batch`: each move keeps its own mutation-journal claim and local
  projection. The batching that this change adds is the training transaction.
- The native folder sweep deletes four messages at a time rather than through
  Graph's JSON `$batch` for the same reason: every delete keeps its own journal
  claim and `outcome_unknown` handling. It also does not use the provider's
  batch endpoint, so a large folder is still one provider call per message.
- Emptying a native folder is not a provider transaction: a crash between a
  confirmed provider delete and the local delete is repaired by the resume
  (the provider answers `404` and the local row is removed). A refused message
  stays until the next provider delta or a new run.
- The empty-folder job resumes `pending`/`running` rows only; a job that ended
  `failed` needs a new request. The 60 s folder-sync debounce is per process
  and per account: another backend replica may still sweep once.

### Validation

- Backend: `inboxRules.test.ts` (one MOVE for a page per destination, per-uid
  failure isolation, one flag batch for a page, bounded body hydration),
  `rules.test.ts` (`/rules/run` answers `202` and broadcasts the completed
  progress), `mail.spam.test.ts` (a two-message bulk trains in one
  transaction), `providerMailFlagWrite.test.ts` (an aborted started write is
  `outcome_unknown` without a retry), `folderEmptyJobs.test.ts` (a job resumes
  from its cursor and keeps refused rows), `mail.syncFolder.test.ts` (repeated
  opens and a concurrent open sweep once), `migrationIntegrity.test.ts`, and
  the existing mail/rules/flag/send suites pass. `tsc --noEmit` and ESLint
  (`--max-warnings 0`) pass on the touched files.
- Frontend: `MessageList.folderSync.test.ts` proves a second open of the same
  empty folder makes no second sync request; `tsc --noEmit` and ESLint pass.

## Calendar backend: projection off the event loop, batched materialisation

A CalDAV `calendar-query` REPORT used to expand every candidate series inline on
the API event loop: each row was parsed and walked synchronously, with no cache
and no deadline, so one large calendar could freeze mail, contacts and auth for
the duration of the request. The time-range decision now goes through the
bounded projection worker pool and its etag-keyed cache, in bounded chunks so a
huge collection cannot overflow the pool queue. A resource the pool cannot
finish (its timeout, iteration budget or a worker failure) is decided by the old
inline path under a deadline instead of being silently dropped; past that
deadline the resource is included, because an extra candidate is recoverable by
the client while a missing one is not.

Materialising a series wrote one `INSERT` per occurrence inside a transaction
after deleting all of them: a daily series over the ~22-month horizon is about
670 round trips, each waiting for the previous one. The whole projection is now
one statement: the new instances are upserted, only instances whose values
changed are rewritten, and only instances that no longer exist are deleted. The
dirty flag, the etag guard and the lease/claim protocol are unchanged.

The occurrence scheduler no longer stacks ticks: a slow drain (several
pathological series can take minutes) is not joined by the next timer tick, and
a drain rebuilds events with bounded concurrency instead of strictly one at a
time.

`GET /api/calendar/events` ran five or six query waves in sequence even where
nothing depended on the previous one. The materialised occurrence read, the live
fallback, the contact read and the colour preference read now run together, and
the default calendar selection is derived from a focused query instead of
rebuilding the whole presentation model that the rail already fetches through
`/presentation` and `/calendars`.

Finally, the contact-date read selected every contact with
`jsonb_typeof`/`jsonb_array_length`, which the `contact_dates` GIN index cannot
serve, so the default view scanned and detoasted all of a user's contacts. A
stored generated `has_dates` column with a partial index answers it, and the
label hash used in occurrence ids is computed once per label instead of once per
date/year instance.

### Upgrade and migration

`0187_contact_dates_flag.sql` (after `0186`) adds the generated `contacts.has_dates`
column and builds `contacts_user_has_dates_idx` concurrently. It is additive: no
column, index or row is dropped and no value changes semantically. The `ALTER
TABLE` rewrites `contacts` once under an `ACCESS EXCLUSIVE` lock, so apply it in a
maintenance window on a very large contacts table; the index build afterwards
does not block writes. Apply migrations before rolling out this backend.

### Known safe limitations

- The CalDAV inline fallback has a one-second shared deadline for resources the
  pool could not finish. A resource included because the deadline was reached
  may match nothing, but no matching resource is ever omitted.
- The projection cache and the scheduler's re-entrancy guard are per process.
  Another replica may re-expand a window once, and each replica drains its own
  tick; the existing occurrence claim (`FOR UPDATE SKIP LOCKED`) still prevents
  duplicate rebuilds.
- The `has_dates` column stays if the backend is rolled back; it is a generated
  column, so it cannot drift from the rows, and the previous predicate keeps
  working.

### Validation

- Backend: `calendarOccurrences.test.ts` (one batched occurrence write, no
  overlapping scheduler ticks, bounded-concurrency drain), `caldav.test.ts`
  (REPORT candidates go through the projection pool; the time-range filter is
  unchanged), `calendar.test.ts` / `calendar.events.test.ts` (independent reads
  issued concurrently, selection without the full presentation model,
  `has_dates` contact read), `migrationIntegrity.test.ts` and the full backend
  vitest suite pass; `tsc --noEmit` and ESLint (`--max-warnings 0`) pass on the
  touched files.
- PostgreSQL 16: `calendarOccurrences.integration.test.ts` (stored occurrences
  equal a live expansion; a rebuild keeps row identity and row versions and
  removes only stale instances; an empty window clears the set) and
  `contactIndexes.integration.test.ts` (the flag matches the old predicate and
  the partial index serves the read) pass, together with the existing calendar
  integration suites.
## Mail search: provider work off the keystroke path

Search used to wait for every provider before running the local query (up to
eight seconds), and a provider search both ingested hits into the local model
and restarted whenever a page asked for a larger window. Each keystroke could
therefore pay for a full MIME hydration of up to a thousand messages, one
transaction per message, and pagination repeated the provider search with a
bigger `maxResults`.

Provider searches now run through one shared coordinator keyed by account and
query, not by `maxResults`: concurrent requests join the same run, and a later
page reads more of the same ordered hit list. A live request waits at most
300 ms for the provider and then answers from the local model; the coordinator
keeps working in the background and the client's existing retry (it already
retries a retryable partial response) picks up the completed result. An
explicit search with `full=1`, and every MCP search, keeps the old 8-second
budget. Live search hydrates at most 100 provider hits instead of up to 1000.

Gmail search hydration lands one page in one transaction (a SAVEPOINT per hit
keeps one bad message from discarding the page) with one batched conversation
projection. IMAP search walks the mailbox from its newest UID downwards in
windows and stops when the page is filled, instead of materializing and sorting
every matching UID in the folder.

The provider branch is skipped when a query has no free-text terms whose hits
it could prove, so `from:`, `is:` and date-only searches stay local. The folder
list is cached per account for 30 seconds, trash-like folder paths are resolved
once per request and unnested by the predicate instead of re-scanning
`folders` for every message row, and an integration's folder restriction is
passed as already-parsed account/path arrays joined with `unnest` instead of a
JSON document expanded per row.

Free-text terms are deduplicated case-insensitively, one-character positive
terms are dropped and positives are capped at eight. Negated terms are never
truncated. Live queries shorter than two characters answer an explicit empty
`local_only` result, and the HTTP route caps `offset` at 5000 like MCP.

### Upgrade and migration

No migration or configuration change. `full=1` is an optional query parameter;
clients that do not send it get the bounded live behaviour.

### Known safe limitations

- Provider hits arrive on the client's retry (up to four attempts, 750 ms
  apart) rather than in the first response. A provider slower than that shows
  a partial result with the local matches and a retryable marker.
- The coordinator and folder caches are in-process. A second backend instance
  runs its own, and a folder rename is visible after at most 30 seconds.
- Terms beyond the eighth positive term are not searched, and one-character
  positive terms are ignored. Use a quoted phrase or an operator to narrow
  instead; exclusions (`-term`) are always kept.
- Live search asks the provider for at most 100 hits; a deeper page or an
  explicit full search grows the shared job.
- Deep pagination beyond offset 5000 is rejected; narrow the query instead.

### Validation

- `mailSearchQuery.test.ts` covers the term cap, dedupe and the rule that
  negated terms survive.
- `mailSearchRemote.test.ts` covers hit-list reuse across `maxResults`,
  concurrent coalescing, a background job surviving a request deadline, a
  wider run after a truncated answer, and one folder read per account.
- `mailSearch.test.ts`, `mailSearchAccess.test.ts`, `search.test.ts`,
  `search.provider.test.ts`, `search.unifiedInbox.test.ts`,
  `gmailMailSearch.test.ts` and `imapManager.test.ts` cover the SQL predicates,
  skipped provider work, the 1-character live response, the offset cap and
  newest-UID paging.
- The PostgreSQL-backed `mailSearch.integration.test.ts`,
  `graphMailSearch.integration.test.ts` and `mcp.integration.test.ts` pass
  against a throwaway PostgreSQL 16 database with the full migration chain.

## Conversation Engine indexes, bounded realtime fan-out and one-trip rate limiting

The remaining database and realtime findings of the 2026-12 performance audit
(I11, I13, I18) are addressed without changing mail semantics.

`0190_ce_supporting_indexes.sql` (after `0188_mail_action_claims.sql`, additive,
`-- no-transaction`, `CREATE INDEX CONCURRENTLY IF NOT EXISTS`) adds four
supporting indexes, each pinned to the exact query it serves by the
migration-integrity suite:

- `logical_messages_series_lookup_idx` on
  `(user_id, account_id, canonical_subject, message_date DESC)` serves the
  bounded seven-day candidate lookup used by automated-series threading.
- `unresolved_message_references_pending_idx` on
  `(user_id, account_id, referenced_message_id) WHERE resolved_at IS NULL`
  serves the reference-resolution update that only ever matches waiting rows.
- `unresolved_message_references_resolved_idx` on
  `(user_id, account_id, resolved_logical_message_id)` serves the merge remap
  and force-exclude reset, and is the referencing side of the
  `ON DELETE SET NULL` foreign key.
- `conversation_evidence_logical_message_idx` on
  `(user_id, account_id, logical_message_id)` serves the evidence merge and
  deletes and the `ON DELETE CASCADE` foreign key; the existing unique index
  leads with `conversation_id` and cannot serve them.

The WebSocket fan-out keeps a per-user socket index (registered on
authentication, removed on close or drop) instead of iterating every connected
client for every event. Refresh-hint events for one account
(`sync_complete`, `folders_synced`, `flags_synced`, `folder_unchanged`,
`folder_updated`, `gtd_sections_updated`, `snooze_wakeup`) are coalesced for
100 ms with the newest payload winning; events carrying data are never
coalesced. The mail-flag batch already emits one `message_flags`,
`sync_complete`, `folders_synced` and mail-state group per account (250 ms), so
no further change was needed there. A socket whose `bufferedAmount` exceeds
1 MiB is dropped (terminated and untracked) instead of accumulating an
unbounded buffer. Concurrent tabs now share one in-flight
`connectAllForUser` run per user.

The Redis rate limiter performs one Lua round trip per request
(INCR + PTTL + conditional PEXPIRE) instead of three commands, with identical
fixed-window semantics. The in-memory fallback used during a Redis outage is
swept every 256 writes (and once a minute) and capped at 4096 live windows, so a
long outage with many distinct keys cannot grow it without bound; an evicted
key restarts its window, which is the fallback's existing fail-open behaviour.

### Upgrade and migration

Apply `0190_ce_supporting_indexes.sql` before rolling out this backend. The
indexes are additive and built concurrently; an interrupted concurrent build
can leave an INVALID index that `IF NOT EXISTS` will not replace, so repair it
with a forward migration that drops and rebuilds it (the `0175` precedent).

### Known safe limitations

- Coalescing delays a refresh hint by at most 100 ms; the client refetches
  current state, so no data is lost. Error, connection and data-carrying events
  are delivered immediately.
- A dropped slow socket reconnects with its own backoff; the server does not
  replay missed events, and the client's bounded read fallback covers them.
- Evicting an in-memory rate-limit window during an outage resets that key's
  counter; this only affects the fallback while Redis is unavailable.

### Validation

- `migrationIntegrity.test.ts` pins every complete index statement and asserts
  each index's columns exist in the predicate of its query in
  `conversationPersistence.ts`.
- `imapManager.test.ts` covers owner-scoped fan-out (tracked and fallback), the
  slow-socket drop (no send, terminated, untracked), per-account coalescing and
  the rule that data-carrying events are never coalesced.
- `websocket.test.ts` covers one reconnect for two tabs, a fresh run after it
  settles, and socket tracking/untracking on connect/close.
- `rateLimiter.test.ts` covers one Redis round trip per request, limit
  enforcement through the script, the in-memory fallback and its cap.

## Long-tail render and query costs

The remaining findings of the 2026-12 performance audit (J13, J17, J19, G17, G18, L13, L14)
are fixed without changing behaviour.

**Fonts (J13, J19).** `public/fonts/fonts.css` was one 344 KB (13.3 KB gzip) render-blocking
stylesheet declaring all 864 faces of the 64 bundled families, while one font set renders
with three or four of them. It is now one stylesheet per family under
`public/fonts/families/`, and `scripts/selfhost-fonts.py` also generates
`src/fonts.generated.ts` with the family manifest. The pre-paint boot script loads only the
active set's stylesheets (plus JetBrains Mono, which chrome renders directly), preloads their
latin regular faces, and leaves the other sets to `loadFontSet()` when the picker opens or the
set is selected. `font-display: swap` and every `unicode-range` are unchanged. Each stylesheet
URL carries a `?v=` content hash, so the immutable `/fonts/` cache rule stays correct: a
catalog update changes the URL instead of staying invisible for a year. The default set is
19.5 KB raw / 2.2 KB gzip of CSS instead of 344 KB / 13.3 KB.

**React Router (J17).** react-router 7's exports map resolves every condition to
`dist/development/*`, so the production bundle kept its development warnings. The Vite build
now aliases `react-router` and `react-router/dom` to the production entries; `vite dev` still
uses the development build. Measured entry chunk: 143,813 -> 142,516 bytes, with the
dev-gated warning strings absent from the build.

**Calendar (G17, G18).** Grouping a calendar document into one resource per UID deep-cloned
every VTIMEZONE for every group. The document's zones are now parsed once and each group gets
a thin component over the shared jCal data (read-only; a consumer that mutates still clones).
Measured on 20 zones x 200 event groups: 64.9 ms -> 3.1 ms per grouping. ICS folding
re-measured the accumulated chunk for every character; it is now one pass with a running
UTF-8 octet count, byte-identical for ASCII and multi-byte text (the invitation writer reuses
it with its 75/74-octet limits). On a 1.6 MB mixed UTF-8 line: 136.6 ms -> 60.9 ms.

**Accounts (L13, L14).** `GET /api/accounts` ran one plugin-config query per account through
GTD's `enrichAccount`; a batched `enrichAccounts` hook now reads them all with one
`account_id = ANY(...)` query. `GET /api/accounts/:id/folders` ran an ownership query and then
a folder query; it is now one ownership-joined `LEFT JOIN` query that still distinguishes an
owned account with no folders from a missing one. No ETag was added: `folders.updated_at`
exists, but unread/total counter updates and other mutations do not bump it, so it cannot
validate the body.

### Known safe limitations

- Font stylesheets are inserted by the boot script instead of a parser-blocking link, so the
  first paint may use fallback faces until the small active set arrives; `font-display: swap`
  already allowed that swap.
- The boot script carries the family/stylesheet/preload manifest and grows to about 9.7 KB
  gzip (from about 5.6 KB); it replaces the 13.3 KB gzip render-blocking catalog.
- A set's stylesheets stay loaded after switching away from it (they are not unloaded), which
  is deliberate: removing a stylesheet would reflow text.
- The react-router production alias applies to builds only; development keeps the warnings.
- The shared VTIMEZONE jCal is read-only by contract: `parseCalendarEvent` clones before
  mutating a multi-event root. A future consumer that mutates a group's zone in place would
  affect the other groups of that document.
- The folders list has no ETag/304 until the table tracks a version for every mutation.

### Validation

- `frontend/src/fonts.test.ts`: every family stylesheet's `?v=` matches its content, every
  bundled family is referenced by a set, the default set resolves to three families and a
  system-font set to none, every family has a latin preload face, and `index.html` no longer
  links the monolith.
- `frontend/src/boot/appearanceBoot.test.ts`: the boot script loads only the active set's
  stylesheets (another set's families are not requested), preloads them as fonts, and loads
  only the chrome family for a system-font set.
- `frontend/vite.config.test.ts`: build aliases both react-router entries to production and
  the dev server does not.
- `backend/src/utils/icalText.test.ts`: folding is byte-identical to the previous
  implementation across ASCII, 2-byte, 4-byte and mixed UTF-8, round-trips through unfolding,
  every physical line is at most 75 octets, and a ~1.1M-character line folds in one pass.
- `backend/src/utils/calendarRecurrence.test.ts`: two event groups share the same parsed
  VTIMEZONE jCal array and both still serialize it.
- `backend/src/services/calendarInvitation.test.ts`: a long UTF-8 summary unfolds intact.
- `backend/src/plugins/gtd/hooks.test.ts`: `enrichAccounts` makes one config read for several
  accounts and keeps the per-account defaults.
- `backend/src/routes/accounts.list.test.ts`: the list route calls one batched hook (two SQL
  reads total) and the folders route answers from one query, with 404 for a missing account
  and [] for an owned account without folders.
- Full suites: frontend 4,171 tests pass, `npm run build` and the bundle budget pass
  (197.5 KB gzip against 210 KB); backend 397 files / 4,962 tests pass (77 files / 863 tests
  skipped), `tsc --noEmit` and ESLint with zero warnings pass on the touched files.
## IMAP maintenance: gated reconciles, durable backfill markers, cached MIME parts

Long-lived IMAP accounts used to repeat whole-mailbox work on every cycle. The
remote-delete reconciliation issued `UID SEARCH ALL` for every cached folder
every ~10 minutes, the reconnect path re-walked every folder for backfill, and
the post-relocate repair searched each folder twice. On a mailbox with many
folders that is a steady stream of full-folder scans for mailboxes that did not
change.

Reconciliation is now gated on each folder's mailbox metadata instead of
running unconditionally. UIDNEXT is deliberately not used: it does not move
when a message is expunged. With CONDSTORE the server's HIGHESTMODSEQ decides
(arrivals, flag changes and expunges all move it); without it the message count
and UIDVALIDITY are the fallback, and a deliberate full sweep still runs once a
day so a delete plus an arrival that kept the count equal cannot hide forever.
A backfill that completes now records a durable marker per account, folder and
UIDVALIDITY, so a reconnect in the same mailbox epoch has nothing historical to
walk; a server-side rebuild (new UIDVALIDITY) forces a fresh walk. The STATUS
calls after LIST run a few at a time and write nothing when the answer matches
the cache, and queued folder syncs drain at most three per tick.

The one-time physical-copy repair now reuses the single `SEARCH ALL` result it
already fetched to verify its own work instead of a second pass per folder.
When All Mail is part of the stored corpus it repairs that one mailbox plus
Spam and Trash (All Mail excludes them) rather than every label view.

Visible-body prefetch runs at most three provider reads at a time, no longer
downloads Gmail inline images speculatively, and pauses while the account's
mail sync is running. The Gmail reader fetches inline images with the same
bounded concurrency and resolves `gmail-part:` references from the MIME tree it
already read, instead of re-reading the whole message for every part.

### Upgrade and migration

- No migration or configuration change. Markers are ordinary
  `account_maintenance_state` rows and are written only as backfills complete.

### Known safe limitations

- Reconcile baselines are held in memory: after a restart each folder is
  reconciled once, then gated again.
- Without CONDSTORE a delete and an arrival between two checks keep the message
  count equal; the daily full sweep reconciles it.
- An unpopulated All Mail is never "repaired": Inboxora deliberately does not
  store mail under All Mail, so repairing it would duplicate the mailbox. Its
  contents are covered through the folders that are stored, plus Spam/Trash.

### Validation

- `imapManager.test.ts` covers the reconcile gate (skip on unchanged modseq,
  search on modseq/UIDVALIDITY/count changes, daily sweep, NOMODSEQ fallback,
  no baseline after a failed search), capped folder-sync drain, backfill marker
  keying by folder and UIDVALIDITY, repair planning for All Mail/Spam/Trash,
  and reuse of one UID set for repair verification.
- `gmailMailBody.test.ts` covers part references resolved from an already
  fetched MIME tree (one message fetch) and bounded inline-image concurrency.
- `mailBodyPrefetch.test.ts` and `mailBodyPrefetch.integration.test.ts` cover
  the bounded prefetch concurrency, the pause while the account sync runs, and
  the Gmail prefetch that does not download inline images.
