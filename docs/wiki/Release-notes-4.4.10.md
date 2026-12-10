# Release notes 4.4.10

Released 2026-12-10. A follow-up to the 4.4.9 performance release with the fixes that landed
after it: bounded attachment previews, cheaper Gmail label and flag sync, guarded retention of the
provider journal, and lighter conversation reads.

[Downloads](https://github.com/Dragonk/Inboxora/releases) -
[Changelog](https://github.com/Dragonk/Inboxora/blob/main/docs/CHANGELOG.md) -
[Upgrading](Upgrading.md)

## Attachment previews do bounded work

Opening a message with many attachments used to pay for each preview even when only a
small chip was shown. A thumbnail chip now skips any attachment larger than 8 MB - the
provider-reported size is checked before the request, and the real blob size again after it,
because metadata can be missing or stale - so a 50 MB image no longer fills the attachment
cache just to paint 48 px. JPEG/PNG thumbnails are decoded straight to chip size with
`createImageBitmap(blob, { resizeWidth, resizeHeight })` where the browser supports it; the
previous full-resolution canvas path remains the fallback for SVG/TIFF and older engines.

The PDF viewer used to mount one `PdfPage` (with its observer, canvas and text layer) for
every page, up to the 2,000-page cap. Only the pages around the viewport are mounted now;
the rest are geometry placeholders that keep the scrollbar and page jumps exact. Locating
the current page is a binary search over the ordered page elements instead of measuring
every page on each scroll event. Search yields to the main thread at least every five
pages (sooner after 64 KiB of text) while keeping its 20 MB text and 10,000-match budgets,
and printing yields once per page so the progress indicator and Cancel button stay
responsive.

DOCX cleaning still has to run on the main thread because `DOMParser` is a Window API, but
it yields between entries, keeps the original package when no entry needed a change
(no second archive or memory copy), and hands the re-zip to the existing attachment
worker when an entry did change.

HTML attachments preview under a 1 MB cap (plain text keeps 2 MB). In network-blocked
mode each `<style>` block is parsed once for sanitizing, dark-canvas adaptation and resource
stripping, and inline styles are only parsed with postcss when they actually contain a
resource function or a CSS escape; the sanitization policy and its output are unchanged.

Media previews still play from the verified in-memory blob. Serving them from the
authenticated URL with Range is not safe in the current backend: a `preview=1` response
requires the `X-Requested-With: MailFlow` header, which `<video>`/`<audio>` cannot send, and
the route re-spools and re-scans the complete attachment before every Range request because
there is no verified-file cache. A future tokenised, range-capable media URL would unlock
`preload="metadata"` streaming.

### Known safe limitations

- PDF page placeholders use the first page's dimensions; a document with pages of very
  different sizes can shift slightly when a placeholder becomes a rendered page.
- PDF print rasterization remains main-thread work (pdf.js renders into a canvas). The
  200-page and 100 MB caps are unchanged; the per-page yield only keeps the UI responsive.
- DOCX rendering is still one `docx-preview` pass after cleaning, not incremental
  page-by-page output; the cleaning stage itself now yields.
- Inline HTML styles that contain `url()` still take one postcss pass each (that is the
  pass that removes the resource); plain declarations skip it.
- Media playback still waits for the whole attachment download, bounded by the 50 MB
  preview limit.

### Validation

- `frontend/src/components/attachments/AttachmentThumbnail.test.tsx`: an attachment above
  the thumbnail limit performs no request and paints no image; a small thumbnail calls
  `createImageBitmap` with 48×27 resize options (aspect ratio kept) and renders the result.
- `frontend/src/utils/attachments/pdfPerf.test.ts`: the page window keeps five pages around
  the current one (clamped at both ends), search yields at least once per five pages, stops
  after the preview is replaced, and keeps its character budget.
- `frontend/src/components/messageBodySecurity.test.ts`: a style block is parsed once with
  `blockAllNetwork` even with 40 inline-styled elements, and resource declarations are still
  removed from inline styles and style blocks.
- `frontend/src/utils/attachments/htmlPreview.test.ts`: the HTML cap rejects an oversized
  blob and a small document still decodes.
- `frontend/src/components/attachments/previews/DocxPreview.test.ts` and
  `frontend/src/utils/attachments/attachments.test.ts`: a clean XML part reports no change,
  external relationships/alt chunks/active attributes are removed, and cleaned entries
  round-trip through the worker re-zip.
- Full frontend suite (`npm test`, 4,189 tests) and `npm run build` pass.
## Gmail sync and provider journal stay bounded

Gmail label discovery used to run about five statements per label inside one transaction and
re-homed the messages of a deleted label one row at a time under `FOR UPDATE`, which could hold the
ingest path for minutes on a large label. The snapshot is now diffed against the stored projection:
an unchanged label writes nothing, folders and collection links are written with batched `unnest`
statements, a rename still moves its messages and label memberships in one statement each, and a
deleted label re-homes its messages in bounded, committed batches of 500 rows before its folder and
link are retired. A crash between the re-home and the retirement repeats the (idempotent) re-home on
the next run instead of losing it.

Flag-only Gmail history entries (`UNREAD`/`STARRED` added or removed) now read the single changed
message with `format=minimal` and update only the flags and their label membership. The local-wins
window and a pending mail-flag intent still protect a just-changed flag, and a protected row records
a readback. Entries that touch a mailbox label, an unknown label, a message not stored yet, or a
deleted message still read the whole thread, so folder membership is never derived from a partial
read.

The provider-operation journal is now pruned by storage maintenance. Only terminal rows
(`committed`, `accepted_pending`, `failed`, `cancelled`) older than 90 days, or past their own
`expires_at`, are removed. `pending`, `in_flight`, `outcome_unknown` and `conflict` rows are never
age-pruned, and neither is a terminal row still named by an unresolved mail flag intent, a pending
flag readback, a pending Graph message removal or an unprojected calendar collection receipt.
Completed sends replay from the durable `send_idempotency` receipt, so pruning the journal cannot
authorize a second provider call for the same client idempotency key.

Conversation detail, message body and diagnostics reads no longer pin one pooled connection across
their sequential queries, and alias resolution follows the chain with one recursive statement
(capped at 20 hops, cycles still rejected) instead of up to twenty round trips.

## Migration and upgrade notes

- `0191_provider_operation_retention.sql` must run **after** `0190_ce_supporting_indexes.sql` and
  before the application build that prunes. It only adds two partial indexes
  (`provider_operations` by `updated_at` for terminal statuses and by `expires_at`) with
  `CREATE INDEX CONCURRENTLY`; it rewrites no row and drops nothing. The application works without
  it, but the prune would scan the journal.

## Validation

- Focused unit and integration suites for the Gmail label/history sync, storage maintenance, send
  ledger, conversation routes and migration integrity, plus the full backend suite.
- The migration chain was applied to a fresh PostgreSQL 16 database; the retention suite proves
  that every non-terminal row and every referenced terminal row survives, and that a completed send
  replays from its receipt without another provider call.
