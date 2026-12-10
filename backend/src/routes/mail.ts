import { AttachmentReadLimitError, AttachmentByteBudget } from '../services/attachmentRead.js';
import { approveAttachmentFilePreview } from '../services/attachments/scan.js';
import { TransferGate } from '../services/attachments/transferGate.js';
import { appendArchiveEntry, meteredChunks, ZIP_MAX_FILES, ZIP_MAX_TOTAL_BYTES, ZIP_MAX_FILE_BYTES, ZIP_MAX_RETAINED_BYTES } from '../services/attachments/zipStream.js';
import { isAlreadyCompressedType } from '../services/attachments/byteStream.js';
import { messageFolderMembershipSetSql } from '../services/messageFolderMembership.js';
import { listThreadMessages, ThreadAccountNotFoundError } from '../services/mailThreadService.js';
import { populatedMessageSql, visiblePhysicalMessageSql } from '../services/messageVisibility.js';
import { readUnreadInboxCounts } from '../services/unreadInboxCounts.js';
import { cachedMailCount, invalidateMailCounts } from '../services/mailCountCache.js';
import { startEmptyFolderJob } from '../services/folderEmptyJobs.js';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import { Router } from 'express';
import type { UnifiedInboxAccount } from '../services/unifiedInbox.js';
import type { Archiver, ArchiverOptions } from 'archiver';
import { query } from '../services/db.js';
import { requireAuth } from '../middleware/auth.js';
import { imapManager } from '../index.js';
import { runProviderMutation } from '../services/providerMutationService.js';
import { mailFlagResponse, pushProviderMessageFlag, pushProviderMessageFlags } from '../services/providerMailFlagWrite.js';
import { googleConfigFromEnv, microsoftConfigFromEnv } from '../services/providerAuthService.js';
import { resolveMailTransportForSync } from '../services/mailTransportTarget.js';
import { syncGraphMailFoldersForAccount, syncGraphMailMessagesForAccount } from '../services/providers/microsoft/graphMailSync.js';
import type { EmailAccountRow } from '../services/imapManager.js';
import { GraphApiError } from '../services/providers/microsoft/graphApiClient.js';
import { GoogleApiError } from '../services/providers/google/googleApiClient.js';
import { resolveGmailMessageIdentity } from '../services/providers/google/gmailLegacyMessageIdentity.js';
import { gmailFolderPathByLabelId, gmailLabelIdForPath, gmailLabelIdsByPath, syncGmailMailLabelsForAccount, syncGmailMailMessagesForAccount } from '../services/providers/google/gmailMailSync.js';
import {
  collectGmailInlineImages,
  embedGmailInlineImages,
  streamGmailAttachmentBytes,
  fetchGmailMessageContent,
  fetchGmailMessageHeaders,
  localAttachmentsForGmail,
} from '../services/providers/google/gmailMailBody.js';
import {
  deleteGmailMessagePermanently,
  gmailLabelCreateAdapter,
  gmailLabelCreateIntent,
  gmailLabelDeleteAdapter,
  gmailLabelDeleteIntent,
  gmailLabelRenameAdapter,
  gmailLabelRenameIntent,
} from '../services/providers/google/gmailMailMutations.js';
import { archiveGmailMessage, moveGmailMessageToLabel } from '../services/providers/google/gmailMailMove.js';
import { graphCreateMailFolder, graphDeleteMailFolder, graphRenameMailFolder } from '../services/providers/microsoft/graphMailMutations.js';
import { graphFolderIdForPath } from '../services/providers/microsoft/graphMailSync.js';
import { deleteGraphMessagePermanently, moveGraphMessageToFolder } from '../services/providers/microsoft/graphMailMove.js';
import type { MoveGraphMessageResult } from '../services/providers/microsoft/graphMailMove.js';
import {
  fetchGraphMessageHeaders,
  collectGraphInlineImages,
  embedGraphInlineImages,
  fetchGraphAttachments,
  streamGraphAttachmentBytes,
  fetchGraphMessageBody,
  localAttachmentsForGraph,
} from '../services/providers/microsoft/graphMailBody.js';
import { resolveGraphMessageIdentity } from '../services/providers/microsoft/graphLegacyMessageBindings.js';
import { scheduleGraphGhostRemoval } from '../services/providers/microsoft/graphPendingMessageRemovals.js';
import { immutableIdsEnabled } from '../services/providers/microsoft/graphMessageIdType.js';
import type { Request as ExpressRequest, Response as ExpressResponse } from 'express';
/** Attachment metadata as stored in messages.attachments (JSON) and fetched from IMAP. */
interface AttachmentMeta {
  part: string;
  filename?: string;
  type?: string;
  encoding?: string;
  size?: number;
  [key: string]: unknown;
}

/** The message row the read routes select, with its account's user and calendar link. */
interface ReadMessageRow {
  id: string;
  account_id: string;
  folder: string;
  subject?: string | null;
  from_name?: string | null;
  from_email?: string | null;
  to_addresses?: string | null;
  cc_addresses?: string | null;
  body_html?: string | null;
  body_text?: string | null;
  attachments?: AttachmentMeta[] | string | null;
  is_read?: boolean;
  is_starred?: boolean;
  is_deleted?: boolean;
  date?: string | number | Date | null;
  uid: number;
  message_id: string | null;
  /** The provider's immutable id, on a natively-ingested message (migration 0108). */
  provider_message_id?: string | null;
  mail_transport?: string | null;
  gmail_reader_body_complete?: boolean;
  graph_reader_body_complete?: boolean;
  gmail_attachment_metadata_complete?: boolean;
  graph_attachment_metadata_complete?: boolean;
  snippet?: string | null;
  reply_to?: string | null;
  user_id?: string | null;
  preferences?: RemoteImagePreferences;
  calendar_invitation_id?: string | null;
  folder_mappings?: FolderMappings | null;
  [key: string]: unknown;
}

import { sanitizeEmail, stripEmailHead, hasRemoteImages, blockRemoteImages, rewriteEbayImageserUrls, rewriteAnchorHrefs, shouldBlockRemoteImages, type RemoteImagePreferences } from '../services/emailSanitizer.js';
import { snippetFromBody, decodeMimeWords, parseRawHeaders, buildHeadersFromMessage, buildSnippetFromHtml, extractHtmlTextRange } from '../services/messageParser.js';
import { resolveTrashFolder, resolveAllTrashPaths, resolveAllDraftsPaths, resolveArchiveFolder, isAllMailFolder, resolveSpamFolder, resolveAllSpamPaths, getDeleteStrategy, adjustFolderCounts } from '../utils/mailUtils.js';
import { pluginRegistry } from '../plugins/registry.js';
import { decodeMailListCursor, listMessages } from '../services/messageService.js';
import { recordSyncSignal } from '../services/diagnosticsRing.js';
import { resolveAccountScope } from '../services/unifiedInbox.js';
import { validateHost } from '../services/hostValidation.js';
import { safeFetch } from '../services/safeFetch.js';
import { safeFilename, attachmentDisposition } from '../utils/contentDisposition.js';
import { toAppError } from '../utils/errors.js';
import { mapConcurrent } from '../utils/mapConcurrent.js';
import { tokenize, extractFlagFeatures } from '../services/spamTokenizer.js';
import { recordManualFeedback, recordManualFeedbackBatch } from '../services/spamModelStore.js';

const router = Router();
router.use(requireAuth);

// Validate a folder name / path component: no control chars, max 255 chars.
function isValidFolderName(name: string) {
  return name.length > 0
    && name.length <= 255
    && [...name].every(character => {
      const codePoint = character.codePointAt(0);
      return codePoint !== undefined && codePoint > 31 && codePoint !== 127;
    });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function areValidUUIDs(ids: unknown[]): boolean {
  return ids.every(id => typeof id === 'string' && UUID_RE.test(id));
}

// Strip NUL bytes from strings before DB writes. PostgreSQL UTF-8 text columns
// reject 0x00, and malformed MIME bodies can contain embedded NUL characters.
function sanitizeDbText(value: unknown): string {
  if (typeof value !== 'string') return String(value ?? '');
  return value.replace(/\0/g, '');
}

import { RELOCATE_INSERT_COLS, RELOCATE_SELECT_COLS } from '../utils/relocateColumns.js';
import { queryInt, queryString, sessionUserId } from '../utils/query.js';
import type { FolderMappings } from '../utils/mailUtils.js';

interface MailMessageRow {
  id: string;
  uid: number;
  folder: string;
  account_id: string;
  /** The provider's immutable id, on a natively-ingested message (migration 0108). */
  provider_message_id?: string | null;
  is_read?: boolean;
  folder_mappings?: FolderMappings | null;
  subject?: string | null;
}


// Returns true if a snippet contains content that should never appear in plain-text
// preview, indicating it was generated from unclean HTML and needs regeneration:
//   - &entity; — undecoded HTML entities from before the entity-stripping fix
//   - ##marker## — unexpanded template placeholders (UPS, Epsilon marketing mail)
//   - --> — dangling HTML comment end leaked by comment-stripping gap
function snippetIsGarbled(s: unknown): boolean {
  const text = String(s ?? '');
  return text !== '' && (
    /&[a-z][a-z0-9]*;/i.test(text) ||   // undecoded HTML entity
    /##[^#]*##/.test(text) ||             // unexpanded template placeholder
    /-->/.test(text) ||                   // dangling HTML comment fragment
    /\{[^}]*[:;][^}]*\}/.test(text) ||   // stored CSS rule block
    /<[a-z][^>]*>/i.test(text) ||         // raw HTML tag
    /<\/[a-z][a-z0-9:-]*\s*>/i.test(text) || // stray closing HTML tag
    /([=_*#~-])\1{3,}/.test(text) ||      // decorative divider run
    /\[[^\]]+\]\(https?:\/\//.test(text)  // Markdown link syntax from ESP text/plain generators
  );
}

// Fire-and-forget notification to label plugins after an ordinary mail mutation. Groups the
// acted rows by account and dispatches the generic `onMailMutation` hook per account; a label
// plugin (GTD) decides whether the mutation touched one of its labelled threads and broadcasts
// its own scoped refresh — either a live sibling post-mutation, or one of the acted rows sitting
// in a label folder pre-mutation (covers removing the last label copy of a thread, which leaves
// no post-mutation sibling to find). Rows are the pre-mutation message rows so their message_id
// and folder are captured before a move/delete can drop them; the hook swallows per-plugin
// errors, so a completed mutation is never turned into a 500.
function notifyMailMutation(rows: Array<{ id: string; account_id?: string; folder?: string; [key: string]: unknown }>, userId: string): void {
  const byAccount = new Map();
  for (const m of rows) {
    if (!m.message_id) continue;
    if (!byAccount.has(m.account_id)) byAccount.set(m.account_id, { mids: new Set(), folders: new Set() });
    const entry = byAccount.get(m.account_id);
    entry.mids.add(m.message_id);
    if (m.folder) entry.folders.add(m.folder);
  }
  for (const [accountId, { mids, folders }] of byAccount) {
    pluginRegistry.runHook('onMailMutation', {
      imapManager: imapManager.pluginFacade, accountId, userId, messageIds: [...mids], actedFolders: [...folders],
    }).catch(err => console.warn('onMailMutation hook failed:', err.message));
  }
}

// Get messages (unified or per-account/folder)
router.get('/messages', async (req, res) => {
  const accountId = queryString(req.query.accountId);
  const folder = queryString(req.query.folder) ?? 'INBOX';
  const limit = queryInt(req.query.limit, 50);
  const offset = queryInt(req.query.offset, 0);
  const unreadOnly = queryString(req.query.unreadOnly);
  const threaded = queryString(req.query.threaded);
  const category = queryString(req.query.category);
  const cursorRaw = queryString(req.query.cursor);
  const __t0 = Date.now();

  if (!isValidFolderName(folder)) return res.status(400).json({ error: 'Invalid folder name' });

  // Keyset paging is opt-in: a request without a cursor keeps the offset
  // contract (and its first-page total). A cursor is opaque and mode-specific;
  // an unreadable or mismatched one is a client error, not a silent restart.
  const isThreadedRequest = threaded === 'true';
  const cursor = cursorRaw ? decodeMailListCursor(cursorRaw, isThreadedRequest ? 'thread' : 'flat') : null;
  if (cursorRaw && !cursor) return res.status(400).json({ error: 'Invalid cursor' });

  // Validate category param — only allow known values to prevent SQL injection via the
  // WHERE clause in listMessages (even though it uses parameterised queries, belt-and-suspenders).
  const VALID_CATEGORIES = new Set(['primary', 'newsletter', 'promotion', 'automated', 'social']);
  const safeCategory = category !== undefined && VALID_CATEGORIES.has(category) ? category : undefined;

  const { messages, total, hasMore, nextCursor, threaded: isThreaded, resolvedAccountId } = await listMessages({
    userId: sessionUserId(req),
    accountId,
    folder,
    limit,
    offset,
    cursor,
    unreadOnly: unreadOnly === 'true',
    threaded: threaded === 'true',
    category: safeCategory,
  });

  // resolveAccountScope's inferred return narrows resolvedAccountId to `null`, which makes
  // the correlated destructured bindings look unreachable; carry the real runtime type forward.
  const activeAccountId: string | null | undefined = resolvedAccountId;
  console.info(`[perf] GET /api/mail/messages scope=${accountId || 'unified'} folder=${folder} ${Date.now() - __t0}ms total=${total ?? '-'} hasMore=${hasMore}`);
  if (activeAccountId && messages.length) {
    imapManager.prefetchFolderBodies(activeAccountId, messages.map(r => String(r.id)))
      .catch(err => console.warn('Folder body prefetch error:', err.message));
  }

  // Phase 1 reliability instrumentation: count "ghost" rows served — a UID is known but
  // its envelope hasn't been fetched, so the row renders as Unknown / (no subject). This is
  // the visible #407 symptom; measuring it turns "sometimes there are ghost rows" into a rate.
  if (activeAccountId && messages.length) {
    const ghosts = messages.filter(m =>
      !m.message_id && (!m.subject || m.subject === '(no subject)') && !m.snippet).length;
    if (ghosts > 0) recordSyncSignal('ghost_rows_served', { accountId: activeAccountId, magnitude: ghosts });
  }

  res.json({ messages, total, hasMore, ...(nextCursor ? { nextCursor } : {}), ...(isThreaded ? { threaded: true } : {}) });
});

router.get('/messages/:id', async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) return res.status(400).json({ error: 'Invalid message ID' });
  try {
    const result = await query(`
      SELECT m.id, m.uid, m.folder, m.message_id, m.subject,
             m.from_name, m.from_email, m.to_addresses, m.cc_addresses,
             m.reply_to, m.in_reply_to, m.thread_references,
             m.date, m.snippet, m.is_read, m.is_starred,
             m.has_attachments, m.account_id, m.category,
             m.spam_verdict, m.spam_score_ml, m.spam_score_blended,
             m.list_unsubscribe, m.list_unsubscribe_post, m.unsubscribed_at, m.delivery_addresses,
             a.name AS account_name, a.email_address AS account_email,
             a.color AS account_color
      FROM messages m
      JOIN email_accounts a ON m.account_id = a.id
      WHERE m.id = $1
        AND a.user_id = $2
        AND m.is_deleted = false
    `, [id, sessionUserId(req)]);
    if (!result.rows.length) return res.status(404).json({ error: 'Message not found' });
    res.json(result.rows[0]);
  } catch (caught) {
    const err = toAppError(caught);
    console.error('GET /messages/:id error:', err.message);
    res.status(500).json({ error: 'Failed to load message' });
  }
});

// Resolve a message by a DURABLE reference, for deep links (#270). The row's UUID PK is
// regenerated when an email is moved/resynced (rows are purged + re-inserted), so a deep
// link keyed on the UUID dies once the email changes folder. We instead match the stable
// RFC Message-ID header first, then fall back to the UUID for legacy links and push
// notifications (which still embed the UUID and are short-lived anyway). Columns and the
// user-scoping (a.user_id, is_deleted) mirror GET /messages/:id. Distinct path so it never
// collides with the greedy /messages/:id route.
router.get('/resolve-message', async (req, res) => {
  const ref = typeof req.query.ref === 'string' ? req.query.ref : '';
  if (!ref) return res.status(400).json({ error: 'Missing ref' });
  const rawAccountId = typeof req.query.accountId === 'string' ? req.query.accountId : '';
  if (rawAccountId && !UUID_RE.test(rawAccountId)) {
    return res.status(400).json({ error: 'Invalid accountId' });
  }
  const accountId = rawAccountId || null;
  const COLS = `m.id, m.uid, m.folder, m.message_id, m.subject,
             m.from_name, m.from_email, m.to_addresses, m.cc_addresses,
             m.reply_to, m.in_reply_to, m.thread_references,
             m.date, m.snippet, m.is_read, m.is_starred,
             m.has_attachments, m.account_id, m.category,
             m.spam_verdict, m.spam_score_ml, m.spam_score_blended,
             m.list_unsubscribe, m.list_unsubscribe_post, m.unsubscribed_at, m.delivery_addresses,
             a.name AS account_name, a.email_address AS account_email,
             a.color AS account_color`;
  try {
    // Durable match on the stable Message-ID header. When the same email exists in more
    // than one folder (e.g. INBOX + Archive), prefer the INBOX copy, then the most recent.
    let result = await query(`
      SELECT ${COLS}
      FROM messages m
      JOIN email_accounts a ON m.account_id = a.id
      WHERE m.message_id = $1
        AND a.user_id = $2
        AND m.is_deleted = false
        AND ($3::uuid IS NULL OR m.account_id = $3)
      ORDER BY (m.folder = 'INBOX') DESC, m.date DESC NULLS LAST
      LIMIT 1
    `, [ref, sessionUserId(req), accountId]);
    // Legacy links / push notifications carry the UUID primary key.
    if (result.rows.length === 0 && UUID_RE.test(ref)) {
      result = await query(`
        SELECT ${COLS}
        FROM messages m
        JOIN email_accounts a ON m.account_id = a.id
        WHERE m.id = $1
          AND a.user_id = $2
          AND m.is_deleted = false
          AND ($3::uuid IS NULL OR m.account_id = $3)
      `, [ref, sessionUserId(req), accountId]);
    }
    if (result.rows.length === 0) return res.status(404).json({ error: 'Message not found' });
    res.json(result.rows[0]);
  } catch (caught) {
    const err = toAppError(caught);
    console.error('GET /resolve-message error:', err.message);
    res.status(500).json({ error: 'Failed to resolve message' });
  }
});


// Get every visible physical message in the owned native thread.
router.get('/thread/:threadId', async (req, res) => {
  const { threadId } = req.params;
  if (!threadId) return res.status(400).json({ error: 'threadId required' });
  try {
    const messages = await listThreadMessages({
      userId: sessionUserId(req),
      threadId,
      accountId: queryString(req.query.accountId) || null,
      unified: req.query.unified === 'true',
    });
    res.json(messages);
  } catch (err) {
    if (err instanceof ThreadAccountNotFoundError) return res.status(404).json({ error: 'Account not found' });
    console.error('Thread fetch error:', err);
    res.status(500).json({ error: 'Failed to load thread' });
  }
});

// Unread counts
// Reads directly from the messages table (source of truth) rather than the
// folders.unread_count cache. The cache is updated at the START of each sync
// cycle, before new messages are inserted, so it lags by one full sync interval
// (~60 s) after new mail arrives. Querying messages directly means the count
// returned immediately after the new_messages WS event is always authoritative.
router.get('/unread-counts', async (req, res) => {
  const userId = sessionUserId(req);
  if (!userId) return res.status(401).json({ error: 'Not authenticated' });
  const counts = await readUnreadInboxCounts(userId);
  res.set('Cache-Control', 'no-store');
  res.json(counts);
});

// Hard cap on a live IMAP body fetch. Connection acquisition is already bounded at 30s
// inside imapManager, but the FETCH itself is not — on a half-open/stalled connection
// (e.g. an account mid-reconnect, as happens on large flaky mailboxes) it can hang
// indefinitely, and with no response the client's body spinner spins forever. 40s sits
// above the 30s connect bound so a legitimately slow connect still completes.
const BODY_FETCH_TIMEOUT_MS = 40000;

// Reject with a tagged error if `promise` doesn't settle within `ms`. The underlying
// fetch keeps running and releases its pooled client via withFreshClient's own cleanup;
// we just stop making the HTTP request wait on it. clearTimeout avoids keeping the
// event loop alive after the race settles.
function fetchWithTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('BODY_FETCH_TIMEOUT')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// ── Body serve path ───────────────────────────────────────────────────────
// Every body open used to run a dozen full passes over the HTML (five cid/http
// regexes, head stripping, snippet regeneration, remote-image detection and the
// default blocking pass) and write body_last_opened_at unconditionally. The
// served format is now versioned and memoized: the blocked-image variant is
// computed once per body and image policy, conditional requests are answered
// from an ETag before any transformation, and access is recorded at most once
// per debounce window. Neither the sanitization policy nor the cached canonical
// body changes; the blocked variant is still a response-time projection that is
// never written back.
const BODY_SERVE_VERSION = 'body-serve-v2';
const BODY_ACCESS_DEBOUNCE_SQL = "(m.body_last_opened_at IS NULL OR m.body_last_opened_at < clock_timestamp() - INTERVAL '1 hour')";
// An unresolved-cid marker suppresses provider retries only for this long: a
// body that could not resolve once still gets another attempt eventually.
const CID_UNRESOLVED_RETRY_MS = 24 * 60 * 60 * 1000;

interface BodyLoadOutcome {
  status: number;
  payload: Record<string, unknown>;
}

interface ServedBodyVariant {
  /** The blocked HTML, or null when the body has no remote images. */
  blockedHtml: string | null;
}

// Versioned fingerprint of everything that determines a served response. It is
// the ETag and the memo key, so a change to the body, the attachments, the
// sender or the image policy can never reuse an older variant.
function servedBodyEtag(parts: readonly unknown[]): string {
  const hash = createHash('sha1').update(BODY_SERVE_VERSION);
  for (const part of parts) {
    hash.update('\u0000');
    hash.update(typeof part === 'string' ? part : JSON.stringify(part ?? null));
  }
  return `"${hash.digest('base64url')}"`;
}

function cidMarkerBlocksRefetch(value: unknown): boolean {
  if (!value) return false;
  const at = value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(at) && Date.now() - at < CID_UNRESOLVED_RETRY_MS;
}

function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  return header.split(',').some(candidate => {
    const value = candidate.trim();
    return value === '*' || value === etag || value === `W/${etag}`;
  });
}

const SERVED_BODY_VARIANTS_MAX_ENTRIES = 128;
const SERVED_BODY_VARIANTS_MAX_CHARS = 32 * 1024 * 1024;
const servedBodyVariants = new Map<string, ServedBodyVariant>();
let servedBodyVariantChars = 0;

function readServedBodyVariant(key: string): ServedBodyVariant | undefined {
  const hit = servedBodyVariants.get(key);
  if (!hit) return undefined;
  // Map iteration order is the LRU order: refresh the entry on every hit.
  servedBodyVariants.delete(key);
  servedBodyVariants.set(key, hit);
  return hit;
}

function rememberServedBodyVariant(key: string, variant: ServedBodyVariant): void {
  const size = variant.blockedHtml?.length ?? 0;
  if (size > SERVED_BODY_VARIANTS_MAX_CHARS) return; // one huge body never fills the budget
  const previous = servedBodyVariants.get(key);
  if (previous) {
    servedBodyVariantChars -= previous.blockedHtml?.length ?? 0;
    servedBodyVariants.delete(key);
  }
  servedBodyVariants.set(key, variant);
  servedBodyVariantChars += size;
  while (servedBodyVariants.size > SERVED_BODY_VARIANTS_MAX_ENTRIES || servedBodyVariantChars > SERVED_BODY_VARIANTS_MAX_CHARS) {
    const oldest = servedBodyVariants.keys().next();
    if (oldest.done) break;
    const evicted = servedBodyVariants.get(oldest.value);
    servedBodyVariants.delete(oldest.value);
    servedBodyVariantChars -= evicted?.blockedHtml?.length ?? 0;
  }
}

// Per-process single flight: two tabs (or a prefetch plus an open) that miss at
// the same time share one provider fetch, sanitize and cache write.
const bodyLoadFlights = new Map<string, { promise: Promise<BodyLoadOutcome> }>();

function loadMessageBodyOnce(id: string, load: () => Promise<BodyLoadOutcome>): Promise<BodyLoadOutcome> {
  const existing = bodyLoadFlights.get(id);
  if (existing) return existing.promise;
  const entry = { promise: Promise.resolve<BodyLoadOutcome>({ status: 500, payload: {} }) };
  entry.promise = load().finally(() => {
    if (bodyLoadFlights.get(id) === entry) bodyLoadFlights.delete(id);
  });
  bodyLoadFlights.set(id, entry);
  return entry.promise;
}

/** Test helper: forget memoized serve variants and in-flight body loads. */
export function resetBodyServeCachesForTests(): void {
  servedBodyVariants.clear();
  servedBodyVariantChars = 0;
  bodyLoadFlights.clear();
}

interface BodyServePolicy {
  skipBlocking: boolean;
  blocks: boolean;
  /** The client explicitly asked for the plain-text alternative as well. */
  includeText: boolean;
}

// Bounded body reads (used by the MCP bridge). A caller that needs a small text
// window must not make this route serialise, sanitise or parse the whole body.
// Absent range parameters keep the historical full-body behavior.
const BODY_TEXT_MAX_CHARACTERS = 200_000;
const BODY_TEXT_MAX_OFFSET = 10_000_000;
interface BodyReadRange {
  textOnly: boolean;
  offset: number;
  /** null means "no upper bound" (the parameter was absent). */
  maxCharacters: number | null;
}

function nonNegativeIntegerQuery(value: unknown): number | null | undefined {
  const raw = queryString(value);
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function parseBodyReadRange(req: ExpressRequest): BodyReadRange | { error: string } {
  const rawOffset = nonNegativeIntegerQuery(req.query.offset);
  if (rawOffset === null) return { error: 'offset must be a non-negative integer' };
  const rawMax = nonNegativeIntegerQuery(req.query.maxCharacters);
  if (rawMax === null || rawMax === 0) return { error: 'maxCharacters must be a positive integer' };
  return {
    textOnly: queryString(req.query.textOnly) === '1',
    offset: Math.min(rawOffset ?? 0, BODY_TEXT_MAX_OFFSET),
    maxCharacters: rawMax === undefined ? null : Math.min(rawMax, BODY_TEXT_MAX_CHARACTERS),
  };
}

interface BodyTextWindow {
  text: string;
  textOffset: number;
  maxCharacters: number | null;
  totalCharacters: number | null;
  nextTextOffset: number | null;
  truncated: boolean;
}

/** One bounded window of a body's plain text. The stored text part is sliced
 * directly; HTML is scanned with a streaming parser that stops once the window
 * is full, so a huge body is never sanitized or parsed end to end. */
function bodyTextWindow(source: { text?: unknown; html?: unknown }, range: BodyReadRange): BodyTextWindow {
  const stored = typeof source.text === 'string' ? source.text : '';
  if (stored.length) {
    const from = Math.min(range.offset, stored.length);
    const end = range.maxCharacters === null ? stored.length : Math.min(stored.length, range.offset + range.maxCharacters);
    return { text: stored.slice(from, end), textOffset: range.offset, maxCharacters: range.maxCharacters,
      totalCharacters: stored.length, nextTextOffset: end < stored.length ? end : null, truncated: end < stored.length };
  }
  const html = typeof source.html === 'string' ? source.html : '';
  const scan = extractHtmlTextRange(html, range.offset, range.maxCharacters ?? Number.POSITIVE_INFINITY);
  return { text: scan.text, textOffset: range.offset, maxCharacters: range.maxCharacters, totalCharacters: scan.totalCharacters,
    nextTextOffset: scan.truncated ? range.offset + scan.text.length : null, truncated: scan.truncated };
}

function sendTextOnlyPayload(res: ExpressResponse, window: BodyTextWindow, extra: Record<string, unknown> = {}): void {
  // A range response is not a cacheable representation of the whole body.
  res.set('Cache-Control', 'private, no-store');
  res.json({ ...window, ...extra });
}

function bodyServePolicy(req: ExpressRequest, message: ReadMessageRow): BodyServePolicy {
  // Exactly the legacy opt-in of this route: a bare `remoteImages=1` loosens
  // blocking. The stored preference/whitelist decides the default policy.
  const skipBlocking = req.query.remoteImages === '1';
  return {
    skipBlocking,
    blocks: !skipBlocking && shouldBlockRemoteImages(message.preferences, message),
    includeText: req.query.includeText === '1',
  };
}

// Every response variant input: the image policy AND whether the text
// alternative is part of the payload. A 304 may only answer the exact variant.
function bodyPolicyKey(policy: BodyServePolicy): string {
  const images = policy.skipBlocking ? 'raw' : policy.blocks ? 'blocked' : 'allowed';
  return `${images}:${policy.includeText ? 'text' : 'html'}`;
}

function payloadEtag(payload: Record<string, unknown>, policy: BodyServePolicy): string {
  return servedBodyEtag([
    payload.html, payload.text, payload.attachments, payload.attachmentsIncomplete,
    payload.attachmentError ?? null, payload.senderEmail, payload.senderName,
    payload.calendarInvitation === true, bodyPolicyKey(policy),
  ]);
}

function sendBodyPayload(
  req: ExpressRequest,
  res: ExpressResponse,
  policy: BodyServePolicy,
  etag: string,
  payload: Record<string, unknown>,
  status = 200,
): void {
  if (status === 200) {
    res.set('ETag', etag);
    res.set('Cache-Control', 'private, no-cache');
  }
  const html = typeof payload.html === 'string' ? payload.html : null;
  let responseHtml = html;
  if (policy.blocks && html) {
    const key = `${etag}\u0000${bodyPolicyKey(policy)}`;
    let variant = readServedBodyVariant(key);
    if (!variant) {
      variant = { blockedHtml: hasRemoteImages(html) ? blockRemoteImages(html) : null };
      rememberServedBodyVariant(key, variant);
    }
    if (variant.blockedHtml !== null) responseHtml = variant.blockedHtml;
  }
  const body: Record<string, unknown> = { ...payload };
  if (status === 200 || 'html' in payload) {
    body.html = responseHtml;
    body.hasBlockedRemoteImages = responseHtml !== html;
  }
  // The plain-text alternative doubles the payload of HTML mail. Keep it for
  // text-only bodies and for clients that explicitly ask (search, MCP readers).
  if (responseHtml && !policy.includeText) delete body.text;
  res.status(status).json(body);
}

async function markCidUnresolved(id: string): Promise<void> {
  try {
    await query('UPDATE messages SET body_cid_unresolved_at = clock_timestamp() WHERE id = $1', [id]);
  } catch (caught) {
    console.warn('Could not record unresolved cid marker:', toAppError(caught).message);
  }
}

// A UI cache hit is still an opening; Seen and sync timestamps are independent.
// The write is debounced in the same statement, so a burst of opens (or a
// browser-memory touch) costs one row update per window, not one per request.
router.post('/messages/:id/body-access', async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) return res.status(400).json({ error: 'Invalid message id' });
  const result = await query<{ found: number; touched: number }>(`
    WITH target AS (
      SELECT m.id FROM messages m
      JOIN email_accounts a ON a.id = m.account_id
      WHERE m.id = $1 AND a.user_id = $2
    ), touched AS (
      UPDATE messages m SET body_last_opened_at = clock_timestamp()
      WHERE m.id = (SELECT id FROM target)
        AND ${BODY_ACCESS_DEBOUNCE_SQL}
      RETURNING m.id
    )
    SELECT (SELECT count(*) FROM target)::int AS found, (SELECT count(*) FROM touched)::int AS touched
  `, [id, sessionUserId(req)]);
  if (!result.rows[0]?.found) return res.status(404).json({ error: 'Message not found' });
  res.json({ ok: true });
});

// Linear equivalent of /<img[^>]+src=["']http:\/\//i, used to decide whether a
// cached body still contains plain-http image references.  The old pattern was
// quadratic on hostile HTML (`<img` repeated without `>`): `[^>]+` re-scanned to
// the end of the document from every occurrence.  Here the `<img` and
// `src=["']http://` positions are walked once (all cursors move forward), and
// the '>' lookup is reused until the next `<img` passes it.
export function hasHttpImgSources(html: string): boolean {
  if (!html) return false;
  const imgRe = /<img/gi;
  const srcRe = /src=["']http:\/\//gi;
  let candidate = -1;
  const nextSrc = (from: number): number => {
    if (candidate !== -1 && candidate >= from) return candidate;
    srcRe.lastIndex = from;
    const m = srcRe.exec(html);
    candidate = m ? m.index : -1;
    return candidate;
  };
  let gt = -2; // -2: not searched yet; -1: no '>' anywhere later
  let m: RegExpExecArray | null;
  while ((m = imgRe.exec(html)) !== null) {
    const start = m.index;
    const src = nextSrc(start + 5); // [^>]+ needs at least one character before src=
    if (src === -1) return false;
    if (gt === -2 || (gt !== -1 && gt < start + 4)) gt = html.indexOf('>', start + 4);
    if (gt === -1 || src < gt) return true;
  }
  return false;
}

// Serve one message body from the local cache when it is complete enough.
// Returns false when the provider must be consulted. The ETag covers the
// canonical body and every policy input, so a conditional request is answered
// before the strip/rewrite/block passes run.
async function serveCachedMessageBody(
  req: ExpressRequest,
  res: ExpressResponse,
  message: ReadMessageRow,
  options: { ignoreCidUnresolved?: boolean; range?: BodyReadRange } = {},
): Promise<boolean> {
  const range = options.range ?? { textOnly: false, offset: 0, maxCharacters: null };
  // Re-fetch when the cached HTML still contains unresolved cid: references
  // (unless a recent failed resolution was recorded), or http:// image URLs
  // cached before the http→https upgrade (they would be blocked as mixed content).
  // A text-only read returns no HTML, so neither image condition can affect it.
  const hasCidRefs = !range.textOnly && Boolean(message.body_html && /\bcid:/i.test(message.body_html)
    && !cidMarkerBlocksRefetch(message.body_cid_unresolved_at) && !options.ignoreCidUnresolved);
  const hasHttpImgs = !range.textOnly && message.body_html && (
    // <img src="http://"> cached before the http→https upgrade
    hasHttpImgSources(message.body_html) ||
    // background="http://" on table/td/tr elements (marketing email table layouts)
    /background=["']http:\/\//i.test(message.body_html) ||
    // CSS url(http://) in inline style attributes or <style> blocks
    /url\(\s*['"]?http:\/\//i.test(message.body_html)
  );
  // A rule worker may hydrate only plain text. Gmail reader cache is reusable only
  // after a full MIME projection also confirmed attachment metadata.
  const gmailReaderComplete = message.mail_transport !== 'gmail_api'
    || (message.gmail_reader_body_complete === true && message.gmail_attachment_metadata_complete === true);
  const graphReaderComplete = message.mail_transport !== 'microsoft_graph'
    || message.graph_attachment_metadata_complete === true;
  // Parsed once: the same value decides completeness and is sent to the client.
  const attachmentList = typeof message.attachments === 'string' ? JSON.parse(message.attachments) : message.attachments;
  const attachmentMetadataMissing = message.has_attachments && (!Array.isArray(attachmentList) || attachmentList.length === 0);
  if (!(message.body_html || message.body_text) || hasCidRefs || hasHttpImgs || attachmentMetadataMissing || !gmailReaderComplete || !graphReaderComplete) {
    return false;
  }

  if (range.textOnly) {
    sendTextOnlyPayload(res, bodyTextWindow({ text: message.body_text, html: message.body_html }, range), {
      attachments: attachmentList ?? [],
    });
    return true;
  }

  const policy = bodyServePolicy(req, message);
  const etag = servedBodyEtag([
    message.id, message.body_html, message.body_text, JSON.stringify(attachmentList ?? []),
    message.sender_email, message.sender_name, message.calendar_invitation_id ?? null, bodyPolicyKey(policy),
  ]);
  res.set('ETag', etag);
  res.set('Cache-Control', 'private, no-cache');
  if (etagMatches(req.get('If-None-Match'), etag)) {
    res.status(304).end();
    return true;
  }

  // Apply head-stripping to already-cached HTML so emails stored before this
  // fix was deployed are cleaned up immediately on first view.
  let html = message.body_html ? stripEmailHead(message.body_html) : null;
  if (html !== message.body_html) {
    // Update cache so subsequent views don't need to re-strip
    query('UPDATE messages SET body_html = $1 WHERE id = $2', [sanitizeDbText(html), message.id]).catch(() => {});
  }
  // Rewrite eBay imageser URLs to direct image URLs for emails cached before this fix.
  // imageser requires eBay session cookies (never sent cross-site) and returns 1 byte
  // without them; the real image is always in the `imageUrl` query parameter.
  if (html && html.includes('svcs.ebay.com/imageser')) {
    const rewritten = rewriteEbayImageserUrls(html);
    if (rewritten !== html) {
      html = rewritten;
      query('UPDATE messages SET body_html = $1 WHERE id = $2', [sanitizeDbText(html), message.id]).catch(() => {});
    }
  }
  // Normalise bare-domain hrefs (e.g. href="benchmade.com") cached before href
  // normalisation was added to sanitizeEmail().  Without this, clicking such links
  // in the sandboxed iframe resolves them against the mailflow origin and opens a
  // new mailflow tab instead of the sender's website.
  // The prefilter is deliberately coarse (a superset of the old lookahead): it is
  // linear on hostile HTML, and rewriteAnchorHrefs is now linear too and returns
  // the input unchanged when no href needs rewriting.
  if (html && /<a\b/i.test(html) && /href=/i.test(html)) {
    const rewritten = rewriteAnchorHrefs(html);
    if (rewritten !== html) {
      html = rewritten;
      query('UPDATE messages SET body_html = $1 WHERE id = $2', [sanitizeDbText(html), message.id]).catch(() => {});
    }
  }
  // Backfill snippet when absent, or regenerate if garbled (undecoded HTML entities
  // from before the entity-stripping fix — e.g. "&zwnj;" in preview text).
  if (!message.snippet || snippetIsGarbled(message.snippet)) {
    const snip = message.body_text === null || message.body_text === undefined
      ? (html === null ? '' : buildSnippetFromHtml(html))
      : snippetFromBody(message.body_text, html);
    if (snip) {
      query('UPDATE messages SET snippet = $1 WHERE id = $2', [sanitizeDbText(snip), message.id]).catch(() => {});
    }
  }

  sendBodyPayload(req, res, policy, etag, {
    html,
    text: message.body_text,
    attachments: attachmentList ?? [],
    senderEmail: message.sender_email,
    senderName: message.sender_name,
    ...(message.calendar_invitation_id ? { calendarInvitation: true } : {}),
  });
  return true;
}

// Fetch and cache one body from the account's transport. Shared by every
// concurrent open of the same message through loadMessageBodyOnce().
async function loadProviderBody(message: ReadMessageRow): Promise<BodyLoadOutcome> {
  const accountResult = await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id = $1', [message.account_id]);
  const account = accountResult.rows[0];
  if (account?.mail_transport === 'microsoft_graph') return loadGraphBody(message, account);
  if (account?.mail_transport === 'gmail_api') return loadGmailBody(message, account);
  return loadImapBody(message, account);
}

async function loadImapBody(message: ReadMessageRow, account: EmailAccountRow): Promise<BodyLoadOutcome> {
  try {
    // Signal user activity so background jobs back off during this request.
    imapManager.noteUserActivity(account.id);

    const { html, text, attachments } = await fetchWithTimeout(
      imapManager.fetchMessageBody(account, message.uid, message.folder),
      BODY_FETCH_TIMEOUT_MS
    );

    const safeHtml = html ? sanitizeDbText(sanitizeEmail(html)) : null;
    const safeText = sanitizeDbText(text);
    const snip = sanitizeDbText(snippetFromBody(safeText, safeHtml || html));

    // Only cache when we actually got body content — don't overwrite a prior
    // successful cache with null if a transient IMAP fetch returns nothing.
    if (safeHtml || text || (attachments && attachments.length > 0)) {
      await query(
        `UPDATE messages
         SET body_html = $1, body_text = $2, attachments = $3,
             snippet = CASE WHEN $5 != '' THEN $5 ELSE snippet END
         WHERE id = $4`,
        [safeHtml, safeText, JSON.stringify(attachments || []), message.id, snip]
      );
      if (safeHtml && /\bcid:/i.test(safeHtml)) await markCidUnresolved(message.id);
    }

    return {
      status: 200,
      payload: {
        html: safeHtml,
        text: safeText,
        attachments: attachments || [],
        senderEmail: message.sender_email,
        senderName: message.sender_name,
        ...(message.calendar_invitation_id ? { calendarInvitation: true } : {}),
      },
    };
  } catch (caught) {
    const err = toAppError(caught);
    const msg = err.message || 'Unknown error';
    console.error('Body fetch error:', msg);
    // Detect Gmail/IMAP throttling and surface a helpful message
    if (/THROTTL/i.test(msg)) {
      return {
        status: 503,
        payload: { error: 'The mail server is temporarily throttling access. Please wait a few minutes and try again.', throttled: true },
      };
    }
    if (msg === 'BODY_FETCH_TIMEOUT') {
      return {
        status: 504,
        payload: { error: 'This message is taking too long to load — the mail server may be temporarily unreachable. Please try again.', timeout: true },
      };
    }
    return { status: 500, payload: { error: msg } };
  }
}

// Only the columns the body route and the provider loaders it can call read.
// `SELECT m.*` used to pull the full body plus every unrelated column on each open.
const BODY_MESSAGE_COLUMNS = `m.id,m.account_id,m.uid,m.folder,m.message_id,m.provider_message_id,m.subject,m.from_email,m.date,
  m.body_html,m.body_text,m.body_cid_unresolved_at,m.attachments,m.has_attachments,m.snippet,m.sender_email,m.sender_name,
  m.gmail_reader_body_complete,m.gmail_attachment_metadata_complete,m.graph_reader_body_complete,m.graph_attachment_metadata_complete,
  a.mail_transport,u.preferences,ci.message_id AS calendar_invitation_id`;

// Get full message body + attachments list
router.get('/messages/:id/body', async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) return res.status(400).json({ error: 'Invalid message id' });
  const range = parseBodyReadRange(req);
  if ('error' in range) return res.status(400).json({ error: range.error });

  // Record this opening only when the last one is outside the debounce window.
  // The data-modifying CTE still runs when the outer SELECT doesn't read it, so
  // the access timestamp and the message read stay one round trip.
  const result = await query<ReadMessageRow>(`
    WITH touched AS (
      UPDATE messages m SET body_last_opened_at=clock_timestamp()
      FROM email_accounts owner
      WHERE m.id=$1 AND m.account_id=owner.id AND owner.user_id=$2
        AND ${BODY_ACCESS_DEBOUNCE_SQL}
      RETURNING m.id
    )
    SELECT ${BODY_MESSAGE_COLUMNS} FROM messages m
    JOIN email_accounts a ON m.account_id = a.id
    JOIN users u ON u.id = a.user_id
    LEFT JOIN inbound_calendar_invitations ci ON ci.message_id = m.id
    WHERE m.id = $1 AND a.user_id = $2
  `, [id, sessionUserId(req)]);

  if (!result.rows.length) return res.status(404).json({ error: 'Message not found' });
  const message = result.rows[0];

  if (await serveCachedMessageBody(req, res, message, { range })) return;

  // A cached body that still has cid: references is the only reason to retry
  // the provider on every open. After one failed attempt the marker is
  // persisted and the cache is served from then on.
  const cidForcedFetch = Boolean(message.body_html && /\bcid:/i.test(message.body_html) && !message.body_cid_unresolved_at);

  let outcome: BodyLoadOutcome;
  try {
    outcome = await loadMessageBodyOnce(id, () => loadProviderBody(message));
  } catch (caught) {
    const err = toAppError(caught);
    console.error('Body fetch error:', err.message || 'Unknown error');
    return res.status(500).json({ error: err.message || 'Unknown error' });
  }
  // A failed cid resolution must not turn a readable cached body into an error
  // page on every open: record the failure and serve the cache from now on.
  if (cidForcedFetch && outcome.status >= 500 && (message.body_html || message.body_text)) {
    await markCidUnresolved(id);
    if (await serveCachedMessageBody(req, res, message, { ignoreCidUnresolved: true, range })) return;
  }
  if (range.textOnly) {
    if (outcome.status !== 200) return void res.status(outcome.status).json(outcome.payload);
    const attachments = Array.isArray(outcome.payload.attachments) ? outcome.payload.attachments : [];
    sendTextOnlyPayload(res, bodyTextWindow({ text: outcome.payload.text, html: outcome.payload.html }, range), {
      attachments,
      attachmentsIncomplete: outcome.payload.attachmentsIncomplete === true,
      ...(outcome.payload.attachmentError ? { attachmentError: outcome.payload.attachmentError } : {}),
    });
    return;
  }
  const policy = bodyServePolicy(req, message);
  sendBodyPayload(req, res, policy, payloadEtag(outcome.payload, policy), outcome.payload, outcome.status);
});

// Get full raw headers
router.get('/messages/:id/headers', async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) return res.status(400).json({ error: 'Invalid message id' });

  const result = await query<MessageHeadersRow>(`
    SELECT m.*, a.user_id FROM messages m
    JOIN email_accounts a ON m.account_id = a.id
    WHERE m.id = $1 AND a.user_id = $2
  `, [id, sessionUserId(req)]);

  if (!result.rows.length) return res.status(404).json({ error: 'Message not found' });
  interface MessageHeadersRow {
    id: string;
    account_id: string;
    uid: number;
    folder: string;
    subject?: string | null;
    from_email?: string | null;
    from_name?: string | null;
    date?: string | Date | null;
    /** The provider's immutable id, on a natively-ingested message (migration 0108). */
    provider_message_id?: string | null;
    message_id?: string | null;
  }
  const message: MessageHeadersRow = result.rows[0];

  try {
    const accountResult = await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id = $1', [message.account_id]);
    const account = accountResult.rows[0];

    let headers = '';
    if (account.mail_transport === 'microsoft_graph') {
      // A native message has no IMAP headers to read. Resolve the same durable
      // alias used by body/attachment reads instead of treating an old UUID as a
      // provider id or silently falling back to another transport.
      const identity = await resolveGraphMessageIdentity({ query }, {
        messageId: message.id, accountId: account.id,
        connectionId: account.provider_connection_id, directProviderMessageId: message.provider_message_id,
      });
      if (identity.kind !== 'resolved') {
        const code = identity.kind === 'account_connection_missing' ? 'ACCOUNT_PROVIDER_CONNECTION_MISSING'
          : identity.kind === 'binding_ambiguous' ? 'MESSAGE_BINDING_AMBIGUOUS' : 'MESSAGE_PROVIDER_IDENTITY_MISSING';
        return res.status(409).json({ error: 'This message has no resolvable Microsoft Graph identity', code });
      }
      try {
        headers = await fetchGraphMessageHeaders(
          { userId: account.user_id, connectionId: account.provider_connection_id!, config: microsoftConfigFromEnv(), immutableIds: await immutableIdsEnabled(account.provider_connection_id!) },
          identity.providerMessageId,
        );
      } catch (caught) {
        console.warn('Headers Graph fetch failed:', caught instanceof Error ? caught.message : caught);
      }
    } else if (account.mail_transport === 'gmail_api') {
      // Resolve legacy IMAP-era rows by exact evidence before asking Gmail for headers.
      if (account.provider_connection_id) {
        const identity = await resolveGmailMessageIdentity({ query }, {
          userId: account.user_id, connectionId: account.provider_connection_id, config: googleConfigFromEnv(),
        }, {
          messageId: message.id, accountId: message.account_id, directProviderMessageId: message.provider_message_id,
          rfcMessageId: message.message_id, fromEmail: message.from_email, subject: message.subject, date: message.date,
        });
        if (identity.kind !== 'resolved') {
          const code = identity.kind === 'ambiguous' ? 'MESSAGE_BINDING_AMBIGUOUS' : 'MESSAGE_PROVIDER_IDENTITY_MISSING';
          return res.status(409).json({ error: 'This legacy Gmail message could not be matched safely to a Gmail API message', code });
        }
        try {
          headers = await fetchGmailMessageHeaders(
            { userId: account.user_id, connectionId: account.provider_connection_id, config: googleConfigFromEnv() },
            identity.providerMessageId,
          );
        } catch (caught) {
          console.warn('Headers Gmail fetch failed:', caught instanceof Error ? caught.message : caught);
        }
      }
    } else {
      try {
        headers = await imapManager.fetchHeaders(account, message.uid, message.folder);
      } catch (caught) {
        const fetchErr = toAppError(caught);
        console.warn('Headers IMAP fetch failed:', fetchErr.message);
      }
    }

    if (!headers?.trim()) {
      headers = buildHeadersFromMessage(message);
    }

    let resolvedSubject = message.subject;
    if (headers?.trim()) {
      const parsed = parseRawHeaders(headers);
      const imapSubject = decodeMimeWords(parsed.subject || '').trim();
      if (imapSubject && imapSubject !== '(no subject)') {
        resolvedSubject = imapSubject;
        if (!message.subject || message.subject === '(no subject)') {
          await query('UPDATE messages SET subject = $1 WHERE id = $2', [imapSubject, id]);
        }
      }
    }

    res.json({ headers, subject: resolvedSubject });
  } catch (err) {
    console.error('Headers fetch error:', err);
    res.status(500).json({ error: 'Failed to fetch message headers' });
  }
});

const ATTACHMENT_SIZE_LIMIT = 50 * 1024 * 1024; // 50 MB

/** Bound attachment transfers: two globally, one per user. */
const attachmentTransfers = new TransferGate(2, 1);

/** A provider identity refusal the route answers with its existing status/code. */
class AttachmentSourceError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
/** The client went away; there is nothing left to answer. */
class TransferCancelled extends Error {
  constructor() { super('Transfer cancelled'); }
}

type PartConsumer = (chunks: AsyncIterable<Buffer>) => Promise<void>;

/** Open one attachment part from its transport and hand bounded chunks to
 * `consume`. Provider identity is resolved once per opener, so a ZIP with many
 * parts does not repeat the lookup, and nothing retains a whole part. */
async function attachmentPartOpener(message: ReadMessageRow, account: EmailAccountRow) {
  if (account.mail_transport === 'microsoft_graph') {
    const identity = await resolveGraphMessageIdentity({ query }, {
      messageId: message.id, accountId: account.id,
      connectionId: account.provider_connection_id, directProviderMessageId: message.provider_message_id,
    });
    if (identity.kind !== 'resolved') {
      const code = identity.kind === 'account_connection_missing' ? 'ACCOUNT_PROVIDER_CONNECTION_MISSING'
        : identity.kind === 'binding_ambiguous' ? 'MESSAGE_BINDING_AMBIGUOUS' : 'MESSAGE_PROVIDER_IDENTITY_MISSING';
      throw new AttachmentSourceError(409, code, 'This message has no resolvable Microsoft Graph identity');
    }
    const api = { userId: account.user_id, connectionId: account.provider_connection_id!, config: microsoftConfigFromEnv(), immutableIds: await immutableIdsEnabled(account.provider_connection_id!) };
    return (part: string, maxBytes: number, consume: PartConsumer) =>
      consume(streamGraphAttachmentBytes(api, identity.providerMessageId, part, maxBytes));
  }
  if (account.mail_transport === 'gmail_api') {
    if (!account.provider_connection_id) throw new AttachmentSourceError(409, 'ACCOUNT_PROVIDER_CONNECTION_MISSING', 'This Gmail account has no provider connection');
    const api = { userId: account.user_id, connectionId: account.provider_connection_id, config: googleConfigFromEnv() };
    const identity = await resolveGmailMessageIdentity({ query }, api, {
      messageId: message.id, accountId: message.account_id, directProviderMessageId: message.provider_message_id,
      rfcMessageId: message.message_id, fromEmail: message.from_email, subject: message.subject, date: message.date,
    });
    if (identity.kind !== 'resolved') {
      const code = identity.kind === 'ambiguous' ? 'MESSAGE_BINDING_AMBIGUOUS' : 'MESSAGE_PROVIDER_IDENTITY_MISSING';
      throw new AttachmentSourceError(409, code, 'This legacy Gmail message could not be matched safely to a Gmail API message');
    }
    return (part: string, maxBytes: number, consume: PartConsumer) =>
      consume(streamGmailAttachmentBytes(api, identity.providerMessageId, part, maxBytes));
  }
  return (part: string, maxBytes: number, consume: PartConsumer) =>
    imapManager.consumeAttachment(account, message.uid, message.folder, part, maxBytes, consume);
}

/** Wait until the response accepts more bytes; reject if the client left. */
function waitForDrain(res: ExpressResponse): Promise<void> {
  return new Promise((resolve, reject) => {
    const drained = () => { res.off('close', closed); resolve(); };
    const closed = () => { res.off('drain', drained); reject(new TransferCancelled()); };
    res.once('drain', drained); res.once('close', closed);
  });
}

/** Forward chunks with backpressure and stop at the first sign of a closed response. */
async function writeChunksToResponse(res: ExpressResponse, chunks: AsyncIterable<Buffer>, signal: AbortSignal): Promise<void> {
  for await (const chunk of chunks) {
    if (signal.aborted || res.destroyed || res.writableEnded) throw new TransferCancelled();
    if (!res.write(chunk)) await waitForDrain(res);
  }
}

/** Send a verified file; `send` handles a single Range and sets the length. */
function sendFile(res: ExpressResponse, path: string): Promise<void> {
  return new Promise((resolve, reject) => res.sendFile(path, error => error ? reject(error) : resolve()));
}

async function spoolToFile(path: string, chunks: AsyncIterable<Buffer>, signal: AbortSignal): Promise<void> {
  await pipeline(Readable.from(chunks), createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal });
}

/** Deduplicate filenames in encounter order: invoice.pdf → invoice (2).pdf */
function uniqueName(used: Map<string, number>, filename: string | undefined): string {
  let name = safeFilename(filename);
  if (used.has(name)) {
    const n = used.get(name)! + 1;
    used.set(name, n);
    const dot = name.lastIndexOf('.');
    name = dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`;
  } else used.set(name, 1);
  return name;
}

/** The first chunk already read, followed by the rest of the source. Returning
 * early propagates to the source so its lock/buffer is released. */
async function* withFirst<T>(first: T, rest: AsyncIterator<T>): AsyncGenerator<T> {
  try {
    yield first;
    for (;;) { const next = await rest.next(); if (next.done) return; yield next.value; }
  } finally { await rest.return?.(); }
}

// Download all attachments as a ZIP archive
router.get('/messages/:id/attachments.zip', async (req, res) => {
  res.set('Cache-Control', 'private, no-store'); res.set('X-Content-Type-Options', 'nosniff');
  const { id } = req.params;
  if (!UUID_RE.test(id)) return res.status(400).json({ error: 'Invalid message id' });

  const result = await query<ReadMessageRow>(`
    SELECT m.*, a.user_id FROM messages m
    JOIN email_accounts a ON m.account_id = a.id
    WHERE m.id = $1 AND a.user_id = $2
  `, [id, sessionUserId(req)]);

  if (!result.rows.length) return res.status(404).json({ error: 'Message not found' });
  const message = result.rows[0];

  const attachments: AttachmentMeta[] = typeof message.attachments === 'string'
    ? JSON.parse(message.attachments || '[]')
    : (message.attachments || []);

  if (attachments.length === 0) return res.status(404).json({ error: 'No attachments' });
  if (attachments.length > ZIP_MAX_FILES) return res.status(400).json({ error: `Too many attachments (max ${ZIP_MAX_FILES})` });

  const knownTotal = attachments.reduce((sum, a) => sum + (a.size || 0), 0);
  if (knownTotal > ZIP_MAX_TOTAL_BYTES) {
    return res.status(413).json({ error: 'Total attachment size exceeds the 150 MB ZIP limit.' });
  }

  // Exclude per-file oversize items; unknown-size (0) are allowed through.
  const eligible = attachments.filter(a => !a.size || a.size <= ZIP_MAX_FILE_BYTES);
  if (eligible.length === 0) return res.status(413).json({ error: 'All attachments exceed the 50 MB per-file limit.' });

  const userId = sessionUserId(req);
  const release = attachmentTransfers.tryAcquire(userId);
  if (!release) { res.set('Retry-After', '60'); return res.status(429).json({ code: 'RATE_LIMIT' }); }

  const controller = new AbortController();
  const abort = () => controller.abort();
  req.once('aborted', abort);
  // Free the slot as soon as the response is flushed, not only when the handler
  // unwinds: a client that already has the body must not race the next request.
  res.once('finish', release);
  res.once('close', release);
  let archive: Archiver | undefined;
  const close = () => {
    controller.abort();
    // A client that left must stop the archive and its source, not just the response.
    if (!res.writableFinished) archive?.abort();
  };
  res.once('close', close);
  // Cumulative bytes are never given back (the real 150 MB cap); the small
  // retained budget is released chunk by chunk and only provides backpressure.
  const totalBudget = new AttachmentByteBudget(ZIP_MAX_TOTAL_BYTES);
  const retainedBudget = new AttachmentByteBudget(ZIP_MAX_RETAINED_BYTES);
  const usedNames = new Map<string, number>();

  try {
    const accountResult = await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id = $1', [message.account_id]);
    if (!accountResult.rows.length) return void res.status(404).json({ error: 'Account not found' });
    const account = accountResult.rows[0];
    const openPart = await attachmentPartOpener(message, account);

    for (const att of eligible) {
      if (controller.signal.aborted) throw new TransferCancelled();
      try {
        await openPart(String(att.part), ZIP_MAX_FILE_BYTES, async chunks => {
          const source = meteredChunks(chunks, totalBudget, retainedBudget)[Symbol.asyncIterator]();
          const first = await source.next();
          // An empty or unreadable part is skipped exactly like the buffered path did.
          if (first.done || first.value.length === 0) return;
          if (!archive) {
            // archiver 8 is ESM-only; a dynamic import also works on Node 22.0-22.11, where require(esm) is not enabled by default.
            // @types/archiver still describes archiver 7's CommonJS default export, so the module shape is narrowed here.
            const { ZipArchive } = await import('archiver') as unknown as {
              ZipArchive: new (options?: ArchiverOptions) => Archiver;
            };
            archive = new ZipArchive({ zlib: { level: 6 } });
            archive.on('error', (error: Error) => console.error('ZIP archive error:', error.message));
            res.setHeader('Content-Type', 'application/zip');
            res.setHeader('Content-Disposition', attachmentDisposition((message.subject || 'attachments').substring(0, 100) + '-attachments.zip'));
            archive.pipe(res);
          }
          await appendArchiveEntry(archive, Readable.from(withFirst(first.value, source)), {
            name: uniqueName(usedNames, att.filename),
            // Already-compressed payloads are stored, not deflated a second time.
            store: isAlreadyCompressedType(att.type),
          }, controller.signal);
        });
      } catch (caught) {
        if (caught instanceof AttachmentReadLimitError) throw caught;
        if (controller.signal.aborted) throw new TransferCancelled();
        // One unreadable or oversized attachment must not fail the whole archive.
        console.warn(`Attachment zip: skipped ${att.part}:`, caught instanceof Error ? caught.message : caught);
      }
    }
    if (!archive) return void res.status(404).json({ error: 'Could not fetch attachments' });
    await archive.finalize();
    await finished(res);
  } catch (error) {
    archive?.abort();
    if (error instanceof AttachmentSourceError) {
      if (!res.headersSent) return void res.status(error.status).json({ error: error.message, code: error.code });
      res.destroy(); return;
    }
    if (error instanceof AttachmentReadLimitError) {
      if (!res.headersSent) return void res.status(413).json({ code: 'LIMIT', error: 'Attachment size limit exceeded' });
      res.destroy(); return;
    }
    if (error instanceof TransferCancelled || controller.signal.aborted || res.destroyed) return;
    console.error('ZIP fetch error:', error);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to create ZIP' }); else res.destroy();
  } finally {
    req.off('aborted', abort);
    res.off('close', close);
    release();
  }
});

// Download attachment
router.get('/messages/:id/attachments/:part', async (req, res) => {
  const { id, part } = req.params;
  if (!UUID_RE.test(id)) return res.status(400).json({ error: 'Invalid message id' });
  let partNum;
  try {
    partNum = decodeURIComponent(part);
  } catch {
    return res.status(400).json({ error: 'Invalid attachment part identifier' });
  }

  const result = await query<ReadMessageRow>(`
    SELECT m.*, a.user_id FROM messages m
    JOIN email_accounts a ON m.account_id = a.id
    WHERE m.id = $1 AND a.user_id = $2
  `, [id, sessionUserId(req)]);

  if (!result.rows.length) return res.status(404).json({ error: 'Message not found' });
  const message = result.rows[0];

  // Find attachment metadata
  const attachments: AttachmentMeta[] = typeof message.attachments === 'string'
    ? JSON.parse(message.attachments || '[]')
    : (message.attachments || []);
  const att = attachments.find(a => String(a.part) === String(partNum));
  if (!att) return res.status(404).json({ error: 'Attachment not found' });

  // Reject oversized attachments before opening a connection.
  // att.size comes from the IMAP BODYSTRUCTURE response and is generally accurate.
  // A size of 0 means unknown — allow the fetch to proceed in that case.
  if (att.size !== undefined && att.size > ATTACHMENT_SIZE_LIMIT) {
    return res.status(413).json({ error: 'Attachment exceeds the 50 MB download limit.' });
  }

  const release = attachmentTransfers.tryAcquire(sessionUserId(req));
  if (!release) { res.set('Retry-After', '60'); return res.status(429).json({ code: 'RATE_LIMIT' }); }

  const controller = new AbortController();
  const abort = () => controller.abort();
  req.once('aborted', abort); res.once('close', abort);
  // The slot is freed when the response is flushed, not a tick later.
  res.once('finish', release); res.once('close', release);
  let tempDir: string | undefined;
  const cleanup = () => { if (tempDir) void rm(tempDir, { recursive: true, force: true }); };
  res.once('close', cleanup);
  try {
    const accountResult = await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id = $1', [message.account_id]);
    if (!accountResult.rows.length) return void res.status(404).json({ error: 'Account not found' });
    const openPart = await attachmentPartOpener(message, accountResult.rows[0]);
    if (req.query.preview !== undefined) {
      // The scan must precede every byte: spool to a private temp file, scan it,
      // and only then serve the verified file (Range included).
      tempDir = await mkdtemp(join(tmpdir(), 'inboxora-attachment-'));
      const spool = join(tempDir, 'attachment');
      await openPart(partNum, ATTACHMENT_SIZE_LIMIT, chunks => spoolToFile(spool, chunks, controller.signal));
      if (controller.signal.aborted) return;
      const size = (await stat(spool)).size;
      if (!await approveAttachmentFilePreview(req, res, spool, size)) return;
      res.setHeader('Content-Type', att.type || 'application/octet-stream');
      res.setHeader('Content-Disposition', attachmentDisposition(att.filename || 'attachment'));
      await sendFile(res, spool);
    } else {
      // A plain download is inert: stream decoded chunks with backpressure.
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Type', att.type || 'application/octet-stream');
      res.setHeader('Content-Disposition', attachmentDisposition(att.filename || 'attachment'));
      await openPart(partNum, ATTACHMENT_SIZE_LIMIT, chunks => writeChunksToResponse(res, chunks, controller.signal));
      res.end();
    }
  } catch (error) {
    if (controller.signal.aborted || res.destroyed) return;
    if (error instanceof AttachmentSourceError) return void res.status(error.status).json({ error: error.message, code: error.code });
    if (error instanceof AttachmentReadLimitError) return void res.status(413).json({ code: 'LIMIT', error: 'Attachment size limit exceeded' });
    if (error instanceof TransferCancelled) return;
    console.error('Attachment fetch error:', error);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to fetch attachment' }); else res.destroy();
  } finally {
    req.off('aborted', abort); res.off('close', abort); res.off('close', cleanup);
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
    release();
  }
});









/** Delete a folder on the provider, then remove Inboxora's copy of it. */
async function deleteGraphFolder(
  userId: string,
  account: EmailAccountRow,
  path: string,
): Promise<{ ok: true; remoteId: string } | { ok: false; status: number; error: string; code: string }> {
  if (!account.provider_connection_id) return { ok: false, status: 409, error: 'This account is not linked to a Microsoft connection', code: 'PROVIDER_AUTH_REQUIRED' };
  const folderId = await graphFolderIdForPath({ connectionId: account.provider_connection_id, accountId: account.id, path });
  if (!folderId) return { ok: false, status: 404, error: `The folder "${path}" is not a folder this Microsoft account discovered`, code: 'RESOURCE_NOT_FOUND' };
  try {
    await graphDeleteMailFolder({ userId, connectionId: account.provider_connection_id, config: microsoftConfigFromEnv() }, folderId);
  } catch (caught) {
    // A well-known folder Graph refuses to remove lands here, and the provider's own
    // code is what the user is told.
    const problem = caught instanceof GraphApiError ? caught : null;
    return { ok: false, status: problem?.code === 'RATE_LIMITED' ? 503 : 502, error: 'Microsoft Graph did not delete this folder', code: problem?.code ?? 'INTERNAL_ERROR' };
  }
  return { ok: true, remoteId: folderId };
}

/** Create a folder on the provider, then discover it. */
async function createGraphFolder(
  userId: string,
  account: EmailAccountRow,
  displayName: string,
): Promise<{ ok: true; path: string } | { ok: false; status: number; error: string; code: string }> {
  if (!account.provider_connection_id) return { ok: false, status: 409, error: 'This account is not linked to a Microsoft connection', code: 'PROVIDER_AUTH_REQUIRED' };
  const config = microsoftConfigFromEnv();
  try {
    await graphCreateMailFolder({ userId, connectionId: account.provider_connection_id, config }, displayName);
  } catch (caught) {
    const problem = caught instanceof GraphApiError ? caught : null;
    return {
      ok: false,
      status: problem?.code === 'RATE_LIMITED' ? 503 : 502,
      error: 'Microsoft Graph did not create this folder',
      code: problem?.code ?? 'INTERNAL_ERROR',
    };
  }
  await syncGraphMailFoldersForAccount({ userId, connectionId: account.provider_connection_id, accountId: account.id, config });
  const resolved = await graphFolderIdForPath({ connectionId: account.provider_connection_id, accountId: account.id, path: displayName });
  if (!resolved) return { ok: false, status: 502, error: 'The folder was created but not discovered; sync folders and try again', code: 'RESOURCE_NOT_FOUND' };
  return { ok: true, path: displayName };
}

/** Rename a folder on the provider, then discover so the local path follows. */
async function renameGraphFolder(
  userId: string,
  account: EmailAccountRow,
  oldPath: string,
  newName: string,
): Promise<{ ok: true } | { ok: false; status: number; error: string; code: string }> {
  if (!account.provider_connection_id) return { ok: false, status: 409, error: 'This account is not linked to a Microsoft connection', code: 'PROVIDER_AUTH_REQUIRED' };
  const folderId = await graphFolderIdForPath({ connectionId: account.provider_connection_id, accountId: account.id, path: oldPath });
  if (!folderId) return { ok: false, status: 404, error: `The folder "${oldPath}" is not a folder this Microsoft account discovered`, code: 'RESOURCE_NOT_FOUND' };
  const config = microsoftConfigFromEnv();
  try {
    await graphRenameMailFolder({ userId, connectionId: account.provider_connection_id, config }, folderId, newName);
  } catch (caught) {
    const problem = caught instanceof GraphApiError ? caught : null;
    return { ok: false, status: problem?.code === 'RATE_LIMITED' ? 503 : 502, error: 'Microsoft Graph did not rename this folder', code: problem?.code ?? 'INTERNAL_ERROR' };
  }
  // Discovery does the local work: the folder sync sees the new path and relocates
  // the folder's messages, so nothing here touches `messages` itself.
  await syncGraphMailFoldersForAccount({ userId, connectionId: account.provider_connection_id, accountId: account.id, config });
  return { ok: true };
}

/**
 * Create a Gmail label, then discover it.
 *
 * Gmail nests a label by naming it `Parent/Child`, so a nested create is a label
 * with a slash in its name rather than a parent id — the caller joins the path the
 * local model carries and this posts the provider's own representation.
 *
 * The label is created **through the mutation layer**, so a recovered claim that may
 * already have created it is parked rather than re-run: Gmail answers a duplicate
 * name with `409`, which cannot be told apart from a label that already existed.
 */
async function createGmailLabelFolder(
  userId: string,
  account: EmailAccountRow,
  labelName: string,
): Promise<{ ok: true; path: string } | { ok: false; status: number; error: string; code: string }> {
  if (!account.provider_connection_id) return { ok: false, status: 409, error: 'This account is not linked to a Google connection', code: 'PROVIDER_AUTH_REQUIRED' };
  const api = { userId, connectionId: account.provider_connection_id, config: googleConfigFromEnv() };
  const payload = { name: labelName, intentAt: new Date().toISOString() };
  const created = await runProviderMutation(
    {
      userId, channel: 'web', operation: 'create', accountId: account.id,
      ...gmailLabelCreateIntent(payload), payload,
      retry: { delaySeconds: 300 },
    },
    gmailLabelCreateAdapter({ api }),
  );
  if (created.status !== 'confirmed' || !created.value?.id) {
    return {
      ok: false,
      status: created.status === 'permanent' ? 409 : 502,
      error: 'Gmail did not create this label',
      code: created.code ?? 'INTERNAL_ERROR',
    };
  }
  await syncGmailMailLabelsForAccount({ userId, connectionId: account.provider_connection_id, accountId: account.id, config: api.config });
  const resolved = await gmailLabelIdForPath({ connectionId: account.provider_connection_id, accountId: account.id, path: labelName });
  if (!resolved) return { ok: false, status: 502, error: 'The label was created but not discovered; sync folders and try again', code: 'RESOURCE_NOT_FOUND' };
  return { ok: true, path: labelName };
}

/**
 * Rename a Gmail label, then discover so the local path follows.
 *
 * Gmail identifies the label immutably and the display name is what changes, so the
 * label sync sees the resulting path change and relocates the folder's messages —
 * nothing here touches `messages`.
 */
async function renameGmailLabelFolder(
  userId: string,
  account: EmailAccountRow,
  oldPath: string,
  newName: string,
): Promise<{ ok: true } | { ok: false; status: number; error: string; code: string }> {
  if (!account.provider_connection_id) return { ok: false, status: 409, error: 'This account is not linked to a Google connection', code: 'PROVIDER_AUTH_REQUIRED' };
  const labelId = await gmailLabelIdForPath({ connectionId: account.provider_connection_id, accountId: account.id, path: oldPath });
  if (!labelId) return { ok: false, status: 404, error: `The label "${oldPath}" is not a label this Gmail account discovered`, code: 'RESOURCE_NOT_FOUND' };
  const api = { userId, connectionId: account.provider_connection_id, config: googleConfigFromEnv() };
  const payload = { labelId, name: newName, intentAt: new Date().toISOString() };
  const renamed = await runProviderMutation(
    {
      userId, channel: 'web', operation: 'update', accountId: account.id, resourceId: labelId,
      ...gmailLabelRenameIntent(payload), payload,
      retry: { delaySeconds: 300 },
    },
    gmailLabelRenameAdapter({ api }),
  );
  if (renamed.status !== 'confirmed') {
    return { ok: false, status: renamed.status === 'permanent' ? 409 : 502, error: 'Gmail did not rename this label', code: renamed.code ?? 'INTERNAL_ERROR' };
  }
  await syncGmailMailLabelsForAccount({ userId, connectionId: account.provider_connection_id, accountId: account.id, config: api.config });
  return { ok: true };
}

/**
 * Delete a Gmail label on the provider and let discovery reconcile the local copy.
 *
 * The label sync owns the local consequence: the label disappears from the next
 * snapshot, its collection and folder go, and the messages it held are re-homed to
 * another mailbox they still carry — or removed from the local view when the
 * message is archived. Doing that here as well would be a second, weaker copy of
 * the same rule.
 */
async function deleteGmailLabelFolder(
  userId: string,
  account: EmailAccountRow,
  path: string,
): Promise<{ ok: true } | { ok: false; status: number; error: string; code: string }> {
  if (!account.provider_connection_id) return { ok: false, status: 409, error: 'This account is not linked to a Google connection', code: 'PROVIDER_AUTH_REQUIRED' };
  const labelId = await gmailLabelIdForPath({ connectionId: account.provider_connection_id, accountId: account.id, path });
  if (!labelId) return { ok: false, status: 404, error: `The label "${path}" is not a label this Gmail account discovered`, code: 'RESOURCE_NOT_FOUND' };
  const api = { userId, connectionId: account.provider_connection_id, config: googleConfigFromEnv() };
  const payload = { labelId, intentAt: new Date().toISOString() };
  const removed = await runProviderMutation(
    {
      userId, channel: 'web', operation: 'delete', accountId: account.id, resourceId: labelId,
      ...gmailLabelDeleteIntent(payload), payload,
      retry: { delaySeconds: 300 },
    },
    gmailLabelDeleteAdapter({ api }),
  );
  if (removed.status !== 'confirmed') {
    return { ok: false, status: removed.status === 'permanent' ? 409 : 502, error: 'Gmail did not delete this label', code: removed.code ?? 'INTERNAL_ERROR' };
  }
  await syncGmailMailLabelsForAccount({ userId, connectionId: account.provider_connection_id, accountId: account.id, config: api.config });
  return { ok: true };
}

/**
 * The refusal for any transport whose folder management is not implemented.
 *
 * Every folder route has its own branch for a Microsoft Graph account and for a
 * Gmail API account, so neither reaches this. It stays as the guarantee that a
 * transport without a branch is **refused rather than handed to IMAP** — the
 * failure mode this whole set of slices existed to remove.
 */
function folderManagementRefusal(account: EmailAccountRow): { error: string; code: string } | null {
  const transport = account.mail_transport ?? 'imap_smtp';
  if (transport === 'imap_smtp') return null;
  return {
    error: `Managing folders is not supported on a ${transport} account yet. Change it in the provider and use "Sync folders" to bring it here.`,
    code: 'OPERATION_FORBIDDEN',
  };
}

/**
 * Make sure the account has the folder snooze needs, on whichever transport it uses.
 *
 * A Microsoft account only has the folders it has discovered, so `Snoozed` has to be
 * created on the provider **and** discovered before a move can address it — creating
 * it alone would leave no local path and no `mail_folder` collection. A create that
 * fails is not fatal: the folder may already exist, and the discovery run that
 * follows is the authority on whether it does.
 */
async function ensureSnoozedFolder(
  userId: string,
  account: EmailAccountRow,
  folderPath: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (account.mail_transport !== 'microsoft_graph' && account.mail_transport !== 'gmail_api') {
    await imapManager.ensureFolder(account, folderPath);
    return { ok: true };
  }
  if (account.mail_transport === 'gmail_api') {
    if (!account.provider_connection_id) return { ok: false, error: 'This account is not linked to a Google connection' };
    const connectionId = account.provider_connection_id;
    const resolve = () => gmailLabelIdForPath({ connectionId, accountId: account.id, path: folderPath });
    if (await resolve()) return { ok: true };
    const config = googleConfigFromEnv();
    // The label is created through the mutation layer, like every other label write:
    // a recovered claim that may already have created it is parked rather than
    // re-run, because a duplicate name is a `409` Gmail cannot tell apart from one
    // that already existed.
    try {
      const created = await createGmailLabelFolder(userId, account, folderPath);
      if (!created.ok) console.warn(`Snooze: creating "${folderPath}" on Gmail failed: ${created.error}`);
    } catch (caught) {
      console.warn(`Snooze: creating "${folderPath}" on Gmail failed:`, toAppError(caught).message);
    }
    await syncGmailMailLabelsForAccount({ userId, connectionId, accountId: account.id, config });
    if (!(await resolve())) {
      return { ok: false, error: `The "${folderPath}" label could not be created on the Gmail account` };
    }
    return { ok: true };
  }
  if (!account.provider_connection_id) return { ok: false, error: 'This account is not linked to a Microsoft connection' };
  const connectionId = account.provider_connection_id;
  const resolve = () => graphFolderIdForPath({ connectionId, accountId: account.id, path: folderPath });
  if (await resolve()) return { ok: true };

  const config = microsoftConfigFromEnv();
  try {
    await graphCreateMailFolder({ userId, connectionId, config }, folderPath);
  } catch (caught) {
    console.warn(`Snooze: creating "${folderPath}" on Microsoft Graph failed:`, toAppError(caught).message);
  }
  await syncGraphMailFoldersForAccount({ userId, connectionId, accountId: account.id, config });
  if (!(await resolve())) {
    return { ok: false, error: `The "${folderPath}" folder could not be created on the Microsoft account` };
  }
  return { ok: true };
}

/**
 * Delete (or move to Trash) a Microsoft Graph message.
 *
 * The provider call runs **before** the local row changes, exactly as the IMAP
 * path does: a row that claims a message is in Trash when the provider never moved
 * it is worse than a slower delete. `destinationPath` of `null` means a permanent
 * delete, which is what a draft and an already-trashed message get.
 *
 * A Graph move re-identifies the message, so the new id is returned for the caller
 * to adopt; a concurrent sync that removed the source row in the meantime is not
 * fatal, because the destination's next delta lists the message under its new id
 * and re-ingests it.
 */
async function deleteMessageOverGraph(input: {
  userId: string;
  account: EmailAccountRow;
  message: ReadMessageRow;
  destinationPath: string | null;
}): Promise<
  | { ok: true; moved: false; providerGone?: true }
  | { ok: true; moved: true; newProviderMessageId: string; newUid: string }
  | { ok: false; status: number; error: string; code?: string }
> {
  const { account, message } = input;
  const connectionId = account.provider_connection_id;
  if (!connectionId) {
    return { ok: false, status: 409, error: 'This Microsoft account has no active provider connection', code: 'ACCOUNT_PROVIDER_CONNECTION_MISSING' };
  }
  const identity = await resolveGraphMessageIdentity({ query }, {
    messageId: message.id, accountId: account.id,
    connectionId, directProviderMessageId: message.provider_message_id,
  });
  if (identity.kind !== 'resolved') {
    const code = identity.kind === 'account_connection_missing' ? 'ACCOUNT_PROVIDER_CONNECTION_MISSING'
      : identity.kind === 'binding_ambiguous' ? 'MESSAGE_BINDING_AMBIGUOUS' : 'MESSAGE_PROVIDER_IDENTITY_MISSING';
    return { ok: false, status: 409, error: 'This message has no resolvable Microsoft Graph identity', code };
  }
  if (input.destinationPath === null) {
    const deleted = await deleteGraphMessagePermanently({
      userId: input.userId, accountId: message.account_id, connectionId,
      config: microsoftConfigFromEnv(), immutableIds: await immutableIdsEnabled(account.provider_connection_id!), resourceId: identity.canonicalMessageId, providerMessageId: identity.providerMessageId,
    });
    if (deleted.deleted) return { ok: true, moved: false };
    // A ghost row: the provider no longer has the message, so no delete can ever be
    // confirmed. Answer as a completed delete so the caller drops the stale local row
    // instead of refusing an action that can never succeed.
    if (deleted.code === 'RESOURCE_NOT_FOUND') return { ok: true, moved: false, providerGone: true };
    const refused = deleted.code === 'PROVIDER_AUTH_REQUIRED' || deleted.code === 'INSUFFICIENT_SCOPES' || deleted.code === 'OPERATION_FORBIDDEN';
    return {
      ok: false,
      status: refused ? 409 : 502,
      error: refused ? 'Microsoft Graph refused to delete this message' : 'The delete could not be confirmed with Microsoft Graph',
      ...(deleted.code ? { code: deleted.code } : {}),
    };
  }

  const resolvedDestination = await graphFolderIdForPath({
    connectionId,
    accountId: message.account_id,
    path: input.destinationPath,
  });
  if (!resolvedDestination) {
    return { ok: false, status: 422, error: `The folder "${input.destinationPath}" is not a folder this Microsoft account discovered`, code: 'RESOURCE_NOT_FOUND' };
  }

  // The same helper the bulk routes, spam/ham and the snooze wakeup use, so the
  // "adopt the identity a Graph move returns" rule exists in exactly one place.
  const moved = await moveGraphMessageToFolder({
    userId: input.userId,
    accountId: message.account_id,
    connectionId,
    config: microsoftConfigFromEnv(),
    immutableIds: await immutableIdsEnabled(account.provider_connection_id!),
    resourceId: identity.canonicalMessageId,
    providerMessageId: identity.providerMessageId,
    destinationPath: input.destinationPath,
  });
  if (moved.moved) {
    return { ok: true, moved: true, newProviderMessageId: moved.newProviderMessageId, newUid: moved.newUid };
  }
  // A ghost row: the provider no longer has the message, so no move to Trash can ever be
  // confirmed. Answer as a completed delete so the caller drops the stale local row.
  if (moved.code === 'RESOURCE_NOT_FOUND') return { ok: true, moved: false, providerGone: true };
  const permanent = moved.code === 'PROVIDER_AUTH_REQUIRED' || moved.code === 'INSUFFICIENT_SCOPES' || moved.code === 'OPERATION_FORBIDDEN';
  return {
    ok: false,
    status: permanent ? 409 : 502,
    error: permanent ? 'Microsoft Graph refused to move this message' : 'The move could not be confirmed with Microsoft Graph',
    ...(moved.code ? { code: moved.code } : {}),
  };
}

/**
 * Delete (or move to Trash) a Gmail API message.
 *
 * The provider call runs **before** the local row changes, exactly as the IMAP and
 * Graph paths do. `destinationPath` of `null` means a permanent delete, which is what
 * a draft and an already-trashed message get; otherwise the destination is the Trash
 * label, reached by the same label move every other Gmail move uses. The message keeps
 * its provider identity throughout, so nothing here returns a new one.
 */
async function deleteMessageOverGmail(input: {
  userId: string;
  account: EmailAccountRow;
  message: ReadMessageRow;
  destinationPath: string | null;
}): Promise<
  | { ok: true; moved: false; providerGone?: true }
  | { ok: true; moved: true }
  | { ok: false; status: number; error: string; code?: string }
> {
  const { account, message } = input;
  if (!account.provider_connection_id) {
    return { ok: false, status: 409, error: 'This Gmail account has no provider connection', code: 'ACCOUNT_PROVIDER_CONNECTION_MISSING' };
  }
  const api = { userId: account.user_id, connectionId: account.provider_connection_id, config: googleConfigFromEnv() };
  const identity = await resolveGmailMessageIdentity({ query }, api, {
    messageId: message.id, accountId: message.account_id, directProviderMessageId: message.provider_message_id,
    rfcMessageId: message.message_id, fromEmail: message.from_email, subject: message.subject, date: message.date,
  });
  if (identity.kind !== 'resolved') {
    return { ok: false, status: 409, error: 'This legacy Gmail message could not be matched safely to a Gmail API message', code: identity.kind === 'ambiguous' ? 'MESSAGE_BINDING_AMBIGUOUS' : 'MESSAGE_PROVIDER_IDENTITY_MISSING' };
  }
  if (input.destinationPath === null) {
    const deleted = await deleteGmailMessagePermanently({
      userId: input.userId, accountId: message.account_id, connectionId: account.provider_connection_id,
      config: googleConfigFromEnv(), resourceId: message.id, providerMessageId: identity.providerMessageId,
    });
    if (deleted.deleted) return { ok: true, moved: false };
    // A ghost row: the provider no longer has the message, so no delete can ever be
    // confirmed. Answer as a completed delete so the caller drops the stale local row
    // instead of refusing an action that can never succeed.
    if (deleted.code === 'RESOURCE_NOT_FOUND') return { ok: true, moved: false, providerGone: true };
    const refused = deleted.code === 'PROVIDER_AUTH_REQUIRED' || deleted.code === 'INSUFFICIENT_SCOPES' || deleted.code === 'OPERATION_FORBIDDEN';
    return {
      ok: false,
      status: refused ? 409 : 502,
      error: refused ? 'Gmail refused to delete this message' : 'The delete could not be confirmed with Gmail',
      ...(deleted.code ? { code: deleted.code } : {}),
    };
  }

  const moved = await moveGmailMessageToLabel({
    userId: input.userId,
    accountId: message.account_id,
    connectionId: account.provider_connection_id,
    config: googleConfigFromEnv(),
    resourceId: message.id,
    providerMessageId: identity.providerMessageId,
    destinationPath: input.destinationPath,
    sourcePath: message.folder,
  });
  if (moved.moved) return { ok: true, moved: true };
  // A ghost row: the provider no longer has the message, so no move to Trash can ever be
  // confirmed. Answer as a completed delete so the caller drops the stale local row.
  if (moved.code === 'RESOURCE_NOT_FOUND') return { ok: true, moved: false, providerGone: true };
  const permanent = moved.code === 'PROVIDER_AUTH_REQUIRED' || moved.code === 'INSUFFICIENT_SCOPES' || moved.code === 'OPERATION_FORBIDDEN';
  return {
    ok: false,
    status: permanent ? 409 : 502,
    error: permanent ? 'Gmail refused to move this message' : 'The move could not be confirmed with Gmail',
    ...(moved.code ? { code: moved.code } : {}),
  };
}


/**
 * How many provider moves one bulk request runs at once.
 *
 * A move is network-bound, so a sequential loop turns a 500-message request into
 * 500 round trips. Four in flight keeps the request bounded (and well inside the
 * providers' per-app concurrency limits) without serialising it.
 */
const PROVIDER_MOVE_CONCURRENCY = 4;

/**
 * Move several Microsoft Graph messages into one local folder.
 *
 * The per-message work stays per message: each move is its own journal claim,
 * provider call and local projection. What is resolved once is what every message
 * shares — the immutable-id preference and the destination folder id — and the
 * moves run with bounded concurrency instead of one after another.
 *
 * `moveGraphMessageToFolder` owns the mechanics and is also what the snooze wakeup
 * uses. The bulk routes were written around IMAP's per-UIDPLUS move — guards, then a
 * delete-and-re-insert — and a Graph move does not fit that shape, so it gets its own
 * pass and the shared count/broadcast bookkeeping afterwards.
 */
async function moveMessagesOverGraph(input: {
  userId: string;
  accountId: string;
  account: EmailAccountRow;
  /** Only what a move needs: the local id and the provider identity to address. */
  messages: ReadonlyArray<{ id: string; provider_message_id?: string | null }>;
  destinationPath: string;
  /** Resolved once by a caller that loops over messages; otherwise read here once for the whole batch. */
  immutableIds?: boolean;
}): Promise<{ movedIds: string[]; failedIds: string[]; newUids: Record<string, string>; failures: Array<{ id: string; code: string | null }> }> {
  const movedIds: string[] = [];
  const failedIds: string[] = [];
  const newUids: Record<string, string> = {};
  // Every failed move with the provider's own refusal code, so a caller can tell a ghost
  // (RESOURCE_NOT_FOUND: the provider object no longer exists) from an ordinary refusal.
  const failures: Array<{ id: string; code: string | null }> = [];
  if (!input.account.provider_connection_id) {
    return { movedIds, failedIds: input.messages.map(message => message.id), newUids, failures: input.messages.map(message => ({ id: message.id, code: null })) };
  }
  if (input.messages.length === 0) return { movedIds, failedIds, newUids, failures };

  const connectionId = input.account.provider_connection_id;
  const immutableIds = input.immutableIds ?? await immutableIdsEnabled(connectionId);
  // The destination is the same for every message of the request: resolve the
  // path projection once instead of once per move. A null answer is still a
  // refusal per message, with the code callers distinguish from a ghost.
  const destinationFolderId = await graphFolderIdForPath({
    connectionId,
    accountId: input.accountId,
    path: input.destinationPath,
  });

  // An old IMAP row and its canonical Graph projection may both be selected. Move
  // the provider object once: a later alias waits for the in-flight attempt and
  // only starts its own when that attempt failed, exactly as the sequential loop
  // would have retried after a failure.
  const canonicalAttempts = new Map<string, Promise<MoveGraphMessageResult>>();
  type Outcome =
    | { status: 'moved'; id: string; uid: string }
    | { status: 'skipped' }
    | { status: 'failed'; id: string; code: string | null };
  const outcomes = await mapConcurrent(input.messages, PROVIDER_MOVE_CONCURRENCY, async (message): Promise<Outcome> => {
    try {
      const identity = await resolveGraphMessageIdentity({ query }, {
        messageId: message.id, accountId: input.accountId,
        connectionId,
        directProviderMessageId: message.provider_message_id ?? null,
      });
      if (identity.kind !== 'resolved') return { status: 'failed', id: message.id, code: null };

      for (;;) {
        const inFlight = canonicalAttempts.get(identity.canonicalMessageId);
        if (!inFlight) break;
        try {
          if ((await inFlight).moved) return { status: 'skipped' };
          // The sibling attempt failed; retry as the sequential loop would.
        } catch {
          // The attempt's owner reports its own failure; this alias retries.
        }
      }

      const attempt = moveGraphMessageToFolder({
        userId: input.userId,
        accountId: input.accountId,
        connectionId,
        config: microsoftConfigFromEnv(),
        immutableIds,
        destinationFolderId,
        resourceId: identity.canonicalMessageId,
        providerMessageId: identity.providerMessageId,
        destinationPath: input.destinationPath,
      });
      canonicalAttempts.set(identity.canonicalMessageId, attempt);
      let result: MoveGraphMessageResult;
      try {
        result = await attempt;
      } catch (error) {
        canonicalAttempts.delete(identity.canonicalMessageId);
        throw error;
      }
      if (!result.moved) {
        canonicalAttempts.delete(identity.canonicalMessageId);
        console.error(`bulk-move: Graph refused or did not confirm the move of ${message.id} (${result.code ?? 'unknown'})`);
        return { status: 'failed', id: message.id, code: result.code ?? null };
      }
      return { status: 'moved', id: identity.canonicalMessageId, uid: result.newUid };
    } catch (error) {
      // One message's failure must not reject the pool: an uncaught worker would
      // stop claiming new items and the route could answer while siblings still run.
      console.error(`bulk-move: Graph move of ${message.id} failed:`, toAppError(error).message);
      return { status: 'failed', id: message.id, code: null };
    }
  });

  for (const outcome of outcomes) {
    if (outcome.status === 'moved') {
      movedIds.push(outcome.id);
      newUids[outcome.id] = outcome.uid;
    } else if (outcome.status === 'failed') {
      failedIds.push(outcome.id);
      failures.push({ id: outcome.id, code: outcome.code });
    }
  }
  return { movedIds, failedIds, newUids, failures };
}

/**
 * Move several Gmail API messages into one local folder.
 *
 * Gmail keeps the message's identity across a move, so unlike the Graph pass there
 * is no new provider id and no new `uid` to report — `newUids` is empty by
 * construction, and the caller's UIDPLUS delete-and-re-insert must be skipped for
 * these rows. Each message is still its own journal claim, provider call and local
 * projection; the label-id catalog is read once for the request and the moves run
 * with bounded concurrency.
 */
async function moveMessagesOverGmail(input: {
  userId: string;
  accountId: string;
  account: EmailAccountRow;
  messages: ReadonlyArray<{ id: string; folder?: string | null; provider_message_id?: string | null }>;
  destinationPath: string;
}): Promise<{ movedIds: string[]; failedIds: string[]; newUids: Record<string, string>; failures: Array<{ id: string; code: string | null }> }> {
  const movedIds: string[] = [];
  const failedIds: string[] = [];
  const failures: Array<{ id: string; code: string | null }> = [];
  if (!input.account.provider_connection_id) {
    return { movedIds, failedIds: input.messages.map(message => message.id), newUids: {}, failures: input.messages.map(message => ({ id: message.id, code: null })) };
  }
  if (input.messages.length === 0) return { movedIds, failedIds, newUids: {}, failures };

  const connectionId = input.account.provider_connection_id;
  // One catalog read answers the destination and every source path; a missing
  // path is still refused per message by the move helper.
  const labelIdsByPath = await gmailLabelIdsByPath({ connectionId, accountId: input.accountId });
  type Outcome = { status: 'moved'; id: string } | { status: 'failed'; id: string; code: string | null };
  const outcomes = await mapConcurrent(input.messages, PROVIDER_MOVE_CONCURRENCY, async (message): Promise<Outcome> => {
    try {
      if (!message.provider_message_id) return { status: 'failed', id: message.id, code: null };
      const result = await moveGmailMessageToLabel({
        userId: input.userId,
        accountId: input.accountId,
        connectionId,
        config: googleConfigFromEnv(),
        resourceId: message.id,
        providerMessageId: message.provider_message_id,
        destinationPath: input.destinationPath,
        labelIdsByPath,
        ...(message.folder ? { sourcePath: message.folder } : {}),
      });
      if (!result.moved) {
        console.error(`bulk-move: Gmail refused or did not confirm the move of ${message.id} (${result.code ?? 'unknown'})`);
        return { status: 'failed', id: message.id, code: result.code ?? null };
      }
      return { status: 'moved', id: message.id };
    } catch (error) {
      console.error(`bulk-move: Gmail move of ${message.id} failed:`, toAppError(error).message);
      return { status: 'failed', id: message.id, code: null };
    }
  });
  for (const outcome of outcomes) {
    if (outcome.status === 'moved') movedIds.push(outcome.id);
    else {
      failedIds.push(outcome.id);
      failures.push({ id: outcome.id, code: outcome.code });
    }
  }
  return { movedIds, failedIds, newUids: {}, failures };
}

/**
 * Archive several Gmail API messages: leave the inbox, keep every other label.
 *
 * Gmail has no Archive folder, so this is not a move and takes no destination. Each
 * message's local folder becomes the first of its remaining labels that is a
 * mailbox, or the row is removed when no label is one — the same archived state the
 * ingest path produces, rather than a synthetic "Archive" path Gmail does not have.
 */
async function archiveMessagesOverGmail(input: {
  userId: string;
  accountId: string;
  account: EmailAccountRow;
  messages: ReadonlyArray<{ id: string; provider_message_id?: string | null }>;
}): Promise<{ archivedIds: string[]; failedIds: string[] }> {
  const archivedIds: string[] = [];
  const failedIds: string[] = [];
  if (!input.account.provider_connection_id) {
    return { archivedIds, failedIds: input.messages.map(message => message.id) };
  }
  if (input.messages.length === 0) return { archivedIds, failedIds };

  const connectionId = input.account.provider_connection_id;
  // Which label is a mailbox is the same catalog answer for every archived
  // message; read it once and let each message project through it.
  const pathByLabelId = await gmailFolderPathByLabelId({ connectionId, accountId: input.accountId });
  const outcomes = await mapConcurrent(input.messages, PROVIDER_MOVE_CONCURRENCY, async (message): Promise<{ status: 'archived' | 'failed'; id: string }> => {
    try {
      if (!message.provider_message_id) return { status: 'failed', id: message.id };
      const result = await archiveGmailMessage({
        userId: input.userId,
        accountId: input.accountId,
        connectionId,
        config: googleConfigFromEnv(),
        resourceId: message.id,
        providerMessageId: message.provider_message_id,
        pathByLabelId,
      });
      if (!result.archived) {
        console.error(`bulk-archive: Gmail refused or did not confirm archiving ${message.id} (${result.code ?? 'unknown'})`);
        return { status: 'failed', id: message.id };
      }
      return { status: 'archived', id: message.id };
    } catch (error) {
      console.error(`bulk-archive: Gmail archive of ${message.id} failed:`, toAppError(error).message);
      return { status: 'failed', id: message.id };
    }
  });
  for (const outcome of outcomes) {
    if (outcome.status === 'archived') archivedIds.push(outcome.id);
    else failedIds.push(outcome.id);
  }
  return { archivedIds, failedIds };
}

/**
 * Load and cache the body of a Microsoft Graph message.
 *
 * The result lands in the same `body_html`/`body_text`/`attachments` columns the
 * IMAP path uses, so the reading interface needs no branch and every later view is
 * served from the cache. Inline images are embedded as data URIs, which is also
 * what keeps the cached HTML out of the "unresolved `cid:`" rule that forces a
 * re-fetch on every view.
 *
 * Returns the outcome instead of writing the response: concurrent opens share
 * this work through loadMessageBodyOnce(), and the caller applies the remote
 * image policy per request.
 */
async function loadGraphBody(message: ReadMessageRow, account: EmailAccountRow): Promise<BodyLoadOutcome> {
  const identity = await resolveGraphMessageIdentity({ query }, {
    messageId: message.id,
    accountId: account.id,
    connectionId: account.provider_connection_id,
    directProviderMessageId: message.provider_message_id,
  });
  if (identity.kind !== 'resolved') {
    const details = identity.kind === 'account_connection_missing'
      ? { error: 'This Microsoft account has no active provider connection', code: 'ACCOUNT_PROVIDER_CONNECTION_MISSING' }
      : identity.kind === 'binding_ambiguous'
        ? { error: 'This message has more than one possible Microsoft Graph binding', code: 'MESSAGE_BINDING_AMBIGUOUS' }
        : { error: 'This message has no Microsoft Graph identity', code: 'MESSAGE_PROVIDER_IDENTITY_MISSING' };
    return { status: 409, payload: details };
  }
  const api = {
    userId: account.user_id,
    connectionId: account.provider_connection_id!,
    config: microsoftConfigFromEnv(),
    immutableIds: await immutableIdsEnabled(account.provider_connection_id!),
  };
  const providerMessageId = identity.providerMessageId;

  try {
    // The body is independently useful. An attachments-list failure must not turn a readable message into a
    // false 404/503, nor may it overwrite a previously complete attachment cache with an empty list.
    const cachedBody = message.body_html || message.body_text;
    const body = message.graph_reader_body_complete === true && cachedBody && !/\bcid:/i.test(message.body_html ?? '')
      ? { contentType: message.body_html ? 'html' : 'text', content: cachedBody }
      : await fetchGraphMessageBody(api, providerMessageId);
    let attachments: Awaited<ReturnType<typeof fetchGraphAttachments>> = [];
    let attachmentProblem: GraphApiError | null = null;
    try {
      attachments = await fetchGraphAttachments(api, providerMessageId);
    } catch (caught) {
      attachmentProblem = caught instanceof GraphApiError ? caught : new GraphApiError({
        code: 'UPSTREAM_UNAVAILABLE', status: 503, retryable: true, message: 'Could not load Microsoft Graph attachments',
      });
      console.error('Graph attachment list fetch error:', attachmentProblem.message);
    }

    let html: string | null = null;
    let text: string | null = null;
    if (body?.contentType === 'html') {
      const inline = await collectGraphInlineImages(api, providerMessageId, attachments);
      html = sanitizeDbText(sanitizeEmail(embedGraphInlineImages(body.content, inline)));
    } else if (body) {
      text = sanitizeDbText(body.content);
    }

    const visibleAttachments = attachmentProblem ? null : localAttachmentsForGraph(attachments);
    const snip = sanitizeDbText(snippetFromBody(text ?? '', html));

    // Only cache when there is something to cache. A null attachment value preserves prior metadata if its
    // independent provider read failed; it is not evidence that the message has no files.
    if (body || html || text || visibleAttachments?.length) {
      await query(
        `UPDATE messages
            SET body_html = $1, body_text = $2,
                attachments = CASE WHEN $3::jsonb IS NULL THEN attachments ELSE $3::jsonb END,
                graph_attachment_metadata_complete = CASE WHEN $6::boolean THEN true ELSE graph_attachment_metadata_complete END,
                graph_reader_body_complete = graph_reader_body_complete OR $7::boolean,
                snippet = CASE WHEN $5 != '' THEN $5 ELSE snippet END
          WHERE id = $4`,
        [html, text, visibleAttachments ? JSON.stringify(visibleAttachments) : null, message.id, snip, attachmentProblem === null, body !== null]
      );
      if (html && /\bcid:/i.test(html)) await markCidUnresolved(message.id);
    }

    // A failed refresh must not present previously known files as an empty list.
    // `attachmentsIncomplete` remains the durable signal that the list needs retrying.
    const cachedAttachments = message.attachments
      ? (typeof message.attachments === 'string' ? JSON.parse(message.attachments) : message.attachments)
      : [];
    const responseAttachments = visibleAttachments ?? cachedAttachments;
    return {
      status: 200,
      payload: {
        html,
        text,
        attachments: responseAttachments,
        attachmentsIncomplete: attachmentProblem !== null,
        ...(attachmentProblem ? { attachmentError: { code: attachmentProblem.code, retryable: attachmentProblem.retryable } } : {}),
        senderEmail: message.sender_email,
        senderName: message.sender_name,
        ...(message.calendar_invitation_id ? { calendarInvitation: true } : {}),
      },
    };
  } catch (caught) {
    const problem = caught instanceof GraphApiError ? caught : null;
    console.error('Graph body fetch error:', problem?.message ?? (caught instanceof Error ? caught.message : caught));
    if (problem?.code === 'RESOURCE_NOT_FOUND') {
      // The provider just proved this message no longer exists in the mailbox.
      // Enqueue the same tombstone the folder delta uses so the durable
      // reconciliation deletes the ghost row instead of leaving an unread
      // message that can never be read or flagged again.
      if (account.provider_connection_id && message.provider_message_id) {
        scheduleGraphGhostRemoval({
          connectionId: account.provider_connection_id,
          accountId: message.account_id,
          providerMessageId: message.provider_message_id,
          folderPath: message.folder,
        });
      }
      return { status: 404, payload: { error: 'This message no longer exists in the mailbox', code: problem.code } };
    }
    if (problem?.code === 'RATE_LIMITED') return { status: 503, payload: { error: 'Microsoft Graph is throttling this mailbox. Please try again shortly.', code: problem.code, retryable: true } };
    if (problem && (problem.code === 'PROVIDER_AUTH_REQUIRED' || problem.code === 'INSUFFICIENT_SCOPES')) {
      return { status: 403, payload: { error: 'Microsoft Graph refused this request. Reconnect the account or check its permissions.', code: problem.code } };
    }
    return { status: 502, payload: { error: 'Could not load the message body from Microsoft Graph' } };
  }
}

/**
 * Read and cache one Gmail API message's body and attachments on demand.
 *
 * Gmail's `format=full` answers both questions in one call — the MIME tree carries
 * each part's headers, size and the id its bytes are fetched by — so the visible
 * attachment list and the body cannot disagree. The provider's attachment id is
 * stored as the `part` a download addresses, exactly as the Graph adapter stores
 * Graph's, which is what lets the attachment route stay transport-agnostic.
 *
 * Inline images are embedded as data URIs under a bounded count and byte budget, and
 * the cache columns are the same ones the IMAP path writes, so the interface needs
 * no branch. A transient empty answer never overwrites a previously good cache.
 */
async function loadGmailBody(message: ReadMessageRow, account: EmailAccountRow): Promise<BodyLoadOutcome> {
  if (!account.provider_connection_id) {
    return { status: 409, payload: { error: 'This Gmail account has no provider connection', code: 'ACCOUNT_PROVIDER_CONNECTION_MISSING' } };
  }
  const api = { userId: account.user_id, connectionId: account.provider_connection_id, config: googleConfigFromEnv() };

  try {
    const identity = await resolveGmailMessageIdentity({ query }, api, {
      messageId: message.id, accountId: message.account_id, directProviderMessageId: message.provider_message_id,
      rfcMessageId: message.message_id, fromEmail: message.from_email, subject: message.subject, date: message.date,
    });
    if (identity.kind !== 'resolved') {
      const code = identity.kind === 'ambiguous' ? 'MESSAGE_BINDING_AMBIGUOUS' : 'MESSAGE_PROVIDER_IDENTITY_MISSING';
      return { status: 409, payload: { error: 'This legacy Gmail message could not be matched safely to a Gmail API message', code } };
    }
    const providerMessageId = identity.providerMessageId;
    const content = await fetchGmailMessageContent(api, providerMessageId);
    if (content.complete === false) {
      return { status: 404, payload: { error: 'This message no longer exists in the mailbox', code: 'RESOURCE_NOT_FOUND' } };
    }

    let html: string | null = null;
    let text: string | null = null;
    if (content.html !== null) {
      // Reuse the MIME tree this read already fetched: inline parts referenced as
      // `gmail-part:` resolve from it instead of re-reading the whole message per image.
      const inline = await collectGmailInlineImages(api, providerMessageId, content.attachments, { payload: content.payload });
      html = sanitizeDbText(sanitizeEmail(embedGmailInlineImages(content.html, inline)));
    }
    if (content.text !== null) text = sanitizeDbText(content.text);

    const visibleAttachments = localAttachmentsForGmail(content.attachments);
    const snip = sanitizeDbText(snippetFromBody(text ?? '', html));

    // A successful `format=full` response is authoritative even when it has no
    // text, HTML, or visible attachment. Persist that completeness so a legitimate
    // attachment-only/empty message is not fetched forever; errors and a missing
    // message returned above never reach this update.
    await query(
      `UPDATE messages
          SET body_html = $1, body_text = $2, attachments = $3,
              snippet = CASE WHEN $5 != '' THEN $5 ELSE snippet END,
              gmail_reader_body_complete = true,
              gmail_attachment_metadata_complete = true
        WHERE id = $4`,
      [html, text, JSON.stringify(visibleAttachments), message.id, snip]
    );
    if (html && /\bcid:/i.test(html)) await markCidUnresolved(message.id);

    return {
      status: 200,
      payload: {
        html,
        text,
        attachments: visibleAttachments,
        senderEmail: message.sender_email,
        senderName: message.sender_name,
        ...(message.calendar_invitation_id ? { calendarInvitation: true } : {}),
      },
    };
  } catch (caught) {
    const problem = caught instanceof GoogleApiError ? caught : null;
    console.error('Gmail body fetch error:', problem?.message ?? (caught instanceof Error ? caught.message : caught));
    if (problem?.code === 'RESOURCE_NOT_FOUND') return { status: 404, payload: { error: 'This message no longer exists in the mailbox', code: problem.code } };
    if (problem?.code === 'RATE_LIMITED') return { status: 503, payload: { error: 'Gmail is throttling this mailbox. Please try again shortly.', code: problem.code, retryable: true } };
    if (problem && (problem.code === 'PROVIDER_AUTH_REQUIRED' || problem.code === 'INSUFFICIENT_SCOPES')) {
      return { status: 403, payload: { error: 'Gmail refused this request. Reconnect the account or check its permissions.', code: problem.code } };
    }
    return { status: 502, payload: { error: 'Could not load the message body from Gmail' } };
  }
}

// Flag responses distinguish confirmed provider writes from durable pending work.
for (const [path, field, flag] of [
  ['/messages/:id/read', 'read', '\\Seen'],
  ['/messages/:id/star', 'starred', '\\Flagged'],
] as const) {
  router.patch(path, async (req, res) => {
    const { id } = req.params;
    const value: unknown = req.body[field];
    if (!UUID_RE.test(id)) return res.status(400).json({ error: 'Invalid message id' });
    if (typeof value !== 'boolean') return res.status(400).json({ error: `${field} must be a boolean` });
    const message = (await query<ReadMessageRow>(`SELECT m.* FROM messages m
      JOIN email_accounts a ON a.id=m.account_id WHERE m.id=$1 AND a.user_id=$2`, [id, sessionUserId(req)])).rows[0];
    if (!message) return res.status(404).json({ error: 'Message not found' });
    const account = (await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id=$1 AND user_id=$2', [message.account_id, sessionUserId(req)])).rows[0];
    const outcome = await pushProviderMessageFlag({ manager: imapManager, userId: sessionUserId(req), account,
      accountId: message.account_id, messageId: id, providerMessageId: message.provider_message_id,
      uid: message.uid, folder: message.folder, flag, value });
    invalidateMailCounts(sessionUserId(req));
    if (outcome.status === 'confirmed') {
      notifyMailMutation([message], sessionUserId(req));
    }
    const body = mailFlagResponse([{ id, ...outcome }]);
    res.json({ ...body, ...(outcome.status === 'confirmed' ? { [field === 'read' ? 'is_read' : 'is_starred']: value } : {}) });
  });
}

// Manual sync (INBOX)
router.post('/sync', async (req, res) => {
  const { accountId } = req.body; // optional — omit for all accounts
  if (accountId) {
    if (!UUID_RE.test(accountId)) return res.status(400).json({ error: 'Invalid account id' });
    const target = await resolveMailTransportForSync(sessionUserId(req), accountId);
    if (target.kind === 'refused') return res.status(target.status).json({ error: target.error });
    if (target.kind === 'graph') {
      const userId = sessionUserId(req);
      // A native account has no IMAP session to sync: discovery first, because the
      // message cursors are per discovered folder.
      void (async () => {
        try {
          await syncGraphMailFoldersForAccount({ userId, connectionId: target.connectionId, accountId, config: target.config });
          await syncGraphMailMessagesForAccount({ userId, connectionId: target.connectionId, accountId, config: target.config });
          imapManager.broadcast({ type: 'sync_complete', accountId }, userId);
        } catch (err) {
          console.error('Graph mail sync error:', err instanceof Error ? err.message : err);
        }
      })();
      return res.json({ ok: true, transport: 'microsoft_graph' });
    }
    if (target.kind === 'gmail') {
      const userId = sessionUserId(req);
      // Labels first: the message cursors are per discovered label, and a message's
      // primary folder is only resolvable once the label paths exist locally.
      void (async () => {
        try {
          await syncGmailMailLabelsForAccount({ userId, connectionId: target.connectionId, accountId, config: target.config });
          await syncGmailMailMessagesForAccount({ userId, connectionId: target.connectionId, accountId, config: target.config });
          imapManager.broadcast({ type: 'sync_complete', accountId }, userId);
        } catch (err) {
          console.error('Gmail mail sync error:', err instanceof Error ? err.message : err);
        }
      })();
      return res.json({ ok: true, transport: 'gmail_api' });
    }
  }
  // Run sync in background so response returns immediately
  imapManager.syncNow(sessionUserId(req), accountId || null)
    .catch(err => console.error('syncNow error:', err.message));
  res.json({ ok: true });
});

// Manual folder-structure resync ("Sync folders now" in the sidebar account menu
// and on the accounts settings page). Refreshes the folder LIST so folders
// created or renamed in other clients appear without waiting for a reconnect.
router.post('/sync-folders', async (req, res) => {
  const { accountId } = req.body; // optional — omit for all accounts
  if (accountId) {
    if (!UUID_RE.test(accountId)) return res.status(400).json({ error: 'Invalid account id' });
    const target = await resolveMailTransportForSync(sessionUserId(req), accountId);
    if (target.kind === 'refused') return res.status(target.status).json({ error: target.error });
    // A native account discovers its folders from its provider, not over IMAP. This
    // is the trigger that creates the first mail-folder collection; without it the
    // scheduled refresh would have nothing to refresh, because it only visits
    // collections that already exist.
    if (target.kind === 'graph') {
      const userId = sessionUserId(req);
      // In the background, like the IMAP path: the response returns immediately and
      // `folders_synced` tells the client when to refetch the folder list.
      syncGraphMailFoldersForAccount({ userId, connectionId: target.connectionId, accountId, config: target.config })
        .then(() => imapManager.broadcast({ type: 'folders_synced', accountId }, userId))
        .catch(err => console.error('Graph folder discovery error:', err.message));
      return res.json({ ok: true, transport: 'microsoft_graph' });
    }
    if (target.kind === 'gmail') {
      const userId = sessionUserId(req);
      // As for Graph: this is the trigger that creates the first label collection;
      // without it the scheduled refresh has nothing to refresh.
      syncGmailMailLabelsForAccount({ userId, connectionId: target.connectionId, accountId, config: target.config })
        .then(() => imapManager.broadcast({ type: 'folders_synced', accountId }, userId))
        .catch(err => console.error('Gmail label discovery error:', err.message));
      return res.json({ ok: true, transport: 'gmail_api' });
    }
  }
  // Run in background so the response returns immediately; the folders_synced
  // broadcast tells clients when to refetch the folder list.
  imapManager.syncFoldersNow(sessionUserId(req), accountId || null)
    .catch(err => console.error('syncFoldersNow error:', err.message));
  res.json({ ok: true });
});

// On-demand folder sync is a background sweep, and the client asks for it every
// time an empty folder opens. Two clicks (or two devices) must not start two
// sweeps of the same account, and re-opening a folder that just came back empty
// must not sweep again immediately: the provider syncs whole accounts, so the
// repeat would repeat the same expensive work for the same empty answer.
const folderSyncInFlight = new Map<string, Promise<unknown>>();
const folderSyncRecent = new Map<string, number>();
const FOLDER_SYNC_NEGATIVE_MS = 60_000;
const folderSyncKey = (accountId: string, folder: string) => `${accountId}\u0000${folder}`;

function folderSyncRecentlyRan(accountId: string, folder: string): boolean {
  const key = folderSyncKey(accountId, folder);
  const at = folderSyncRecent.get(key);
  if (at === undefined) return false;
  if (Date.now() - at < FOLDER_SYNC_NEGATIVE_MS) return true;
  folderSyncRecent.delete(key);
  return false;
}

/** Own one background folder sync for its account and remember it for the negative cache. */
function startFolderSync(accountId: string, folder: string, work: Promise<unknown>): void {
  folderSyncInFlight.set(accountId, work);
  void work.finally(() => {
    if (folderSyncInFlight.get(accountId) === work) folderSyncInFlight.delete(accountId);
    folderSyncRecent.set(folderSyncKey(accountId, folder), Date.now());
    const cutoff = Date.now() - FOLDER_SYNC_NEGATIVE_MS;
    for (const [key, at] of folderSyncRecent) if (at < cutoff) folderSyncRecent.delete(key);
  }).catch(() => { /* the work logs its own failure */ });
}

// On-demand folder sync — called when the user navigates to a folder with no local messages
router.post('/sync-folder', async (req, res) => {
  const { accountId, folder } = req.body;
  if (!accountId || !folder) return res.status(400).json({ error: 'accountId and folder required' });
  if (!UUID_RE.test(accountId)) return res.status(400).json({ error: 'Invalid account id' });
  if (!isValidFolderName(folder)) return res.status(400).json({ error: 'Invalid folder name' });

  if (folderSyncRecentlyRan(accountId, folder)) return res.json({ ok: true, skipped: 'recent' });
  if (folderSyncInFlight.has(accountId)) return res.json({ ok: true, skipped: 'in_flight' });

  // The account's own transport decides what "sync this folder" means. A native account has no IMAP
  // session to open — doing so would be the silent fallback its cutover replaced — so it is refreshed
  // through its provider, which projects every folder at once.
  const target = await resolveMailTransportForSync(sessionUserId(req), accountId);
  if (target.kind === 'refused') return res.status(target.status).json({ error: target.error });
  if (target.kind === 'graph' || target.kind === 'gmail') {
    const userId = sessionUserId(req);
    const work = (async () => {
      try {
        if (target.kind === 'graph') {
          await syncGraphMailFoldersForAccount({ userId, connectionId: target.connectionId, accountId, config: target.config });
          await syncGraphMailMessagesForAccount({ userId, connectionId: target.connectionId, accountId, config: target.config });
        } else {
          await syncGmailMailLabelsForAccount({ userId, connectionId: target.connectionId, accountId, config: target.config });
          await syncGmailMailMessagesForAccount({ userId, connectionId: target.connectionId, accountId, config: target.config });
        }
        imapManager.broadcast({ type: 'sync_complete', accountId }, userId);
      } catch (err) {
        console.error('Provider folder sync error:', err instanceof Error ? err.message : err);
      }
    })();
    startFolderSync(accountId, folder, work);
    return res.json({ ok: true, transport: target.kind === 'graph' ? 'microsoft_graph' : 'gmail_api' });
  }

  const check = await query<EmailAccountRow>(
    'SELECT * FROM email_accounts WHERE id = $1 AND user_id = $2',
    [accountId, sessionUserId(req)]
  );
  if (!check.rows.length) return res.status(404).json({ error: 'Account not found' });

  // Fire-and-forget — response returns immediately, WebSocket sync_complete notifies frontend
  const work = imapManager.syncFolderOnDemand(check.rows[0], folder)
    .catch(err => console.error('syncFolderOnDemand error:', err.message));
  startFolderSync(accountId, folder, work);

  res.json({ ok: true });
});

// Mark all read (DB + IMAP)
router.post('/mark-all-read', async (req, res) => {
  const { accountId, folder = 'INBOX' } = req.body;
  if (!accountId || !UUID_RE.test(accountId)) return res.status(400).json({ error: 'Invalid account id' });
  if (!isValidFolderName(folder)) return res.status(400).json({ error: 'Invalid folder name' });
  const account = (await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id=$1 AND user_id=$2', [accountId, sessionUserId(req)])).rows[0];
  if (!account) return res.status(404).json({ error: 'Account not found' });
  const rows = (await query<ReadMessageRow>(`SELECT m.* FROM messages m WHERE m.account_id=$1
    AND (m.folder=$2 OR EXISTS (SELECT 1 FROM message_labels ml WHERE ml.message_id=m.id AND ml.account_id=$1 AND ml.folder_path=$2))
    AND m.is_deleted=false AND (m.is_archived=false OR $2<>'INBOX') AND ${visiblePhysicalMessageSql}
    AND (m.is_read=false OR EXISTS (SELECT 1 FROM mail_flag_intents i WHERE i.message_id=m.id AND i.flag=$3 AND i.status IN ('pending','writing','readback','failed')))`,
    [accountId, folder, '\\Seen'])).rows;
  const outcomes = await pushProviderMessageFlags(rows.map(message => ({
    userId: sessionUserId(req), accountId, messageId: message.id, flag: '\\Seen', value: true,
  })), { manager: imapManager });
  invalidateMailCounts(sessionUserId(req));
  const confirmedIds = new Set(outcomes.filter(outcome => outcome.status === 'confirmed').map(outcome => outcome.id));
  notifyMailMutation(rows.filter(row => confirmedIds.has(row.id)), sessionUserId(req));
  res.json(mailFlagResponse(outcomes));
});

// Create folder
router.post('/folders', async (req, res) => {
  const { accountId, name, parentPath } = req.body;
  if (!accountId || !name?.trim()) return res.status(400).json({ error: 'accountId and name required' });
  if (!isValidFolderName(name.trim())) return res.status(400).json({ error: 'Invalid folder name' });
  if (parentPath && !isValidFolderName(parentPath)) return res.status(400).json({ error: 'Invalid parent path' });
  const check = await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id = $1 AND user_id = $2', [accountId, sessionUserId(req)]);
  if (!check.rows.length) return res.status(404).json({ error: 'Account not found' });
  // A native account creates on the provider, then discovers: the local `folders`
  // row and its `mail_folder` collection are what discovery produces, so creating
  // them here too would make a second source of truth.
  if (check.rows[0].mail_transport === 'microsoft_graph') {
    if (parentPath) return res.status(501).json(folderManagementRefusal(check.rows[0])!);
    const created = await createGraphFolder(sessionUserId(req), check.rows[0], name.trim());
    if (!created.ok) return res.status(created.status).json({ error: created.error, code: created.code });
    return res.json({ ok: true, folder: created.path });
  }
  // A Gmail label nests by carrying its parent in its own name, so a nested create
  // is the same call with the provider's own path.
  if (check.rows[0].mail_transport === 'gmail_api') {
    const labelName = parentPath ? `${parentPath}/${name.trim()}` : name.trim();
    const created = await createGmailLabelFolder(sessionUserId(req), check.rows[0], labelName);
    if (!created.ok) return res.status(created.status).json({ error: created.error, code: created.code });
    return res.json({ ok: true, folder: created.path });
  }
  const folderRefusal = folderManagementRefusal(check.rows[0]);
  if (folderRefusal) return res.status(501).json(folderRefusal);

  // Build path: if parentPath given, look up the delimiter used by this account's folders
  let path = name.trim();
  if (parentPath) {
    const delimResult = await query('SELECT delimiter FROM folders WHERE account_id = $1 LIMIT 1', [accountId]);
    const delim = delimResult.rows[0]?.delimiter || '/';
    path = `${parentPath}${delim}${name.trim()}`;
  }

  try {
    await imapManager.createFolder(check.rows[0], path);
    await query(
      `INSERT INTO folders (account_id, path, name) VALUES ($1, $2, $3)
       ON CONFLICT (account_id, path) DO NOTHING`,
      [accountId, path, name.trim()]
    );
    res.json({ ok: true, path });
  } catch (err) {
    console.error('Create folder error:', err);
    res.status(500).json({ error: 'Failed to create folder' });
  }
});

// Delete folder
router.post('/folders/delete', async (req, res) => {
  const { accountId, path } = req.body;
  if (!accountId || !path) return res.status(400).json({ error: 'accountId and path required' });
  if (!isValidFolderName(path)) return res.status(400).json({ error: 'Invalid folder path' });
  const check = await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id = $1 AND user_id = $2', [accountId, sessionUserId(req)]);
  if (!check.rows.length) return res.status(404).json({ error: 'Account not found' });
  // A native account deletes on the provider. The local cleanup below then mirrors
  // it, which is the behaviour the IMAP path already established — the provider
  // removes the folder's contents with it, and so does Inboxora's copy.
  if (check.rows[0].mail_transport === 'microsoft_graph') {
    const removed = await deleteGraphFolder(sessionUserId(req), check.rows[0], path);
    if (!removed.ok) return res.status(removed.status).json({ error: removed.error, code: removed.code });
    await query('DELETE FROM folders WHERE account_id = $1 AND path = $2', [accountId, path]);
    await query('DELETE FROM messages WHERE account_id = $1 AND folder = $2', [accountId, path]);
    await query('DELETE FROM integration_collections WHERE connection_id = $1 AND kind = $2 AND remote_id = $3',
      [check.rows[0].provider_connection_id, 'mail_folder', removed.remoteId]).catch(() => {});
    return res.json({ ok: true });
  }
  // A Gmail label delete is followed by discovery, which removes the label's
  // collection and folder and re-homes the messages it held. Deleting them here as
  // well would drop messages that are still in another mailbox.
  if (check.rows[0].mail_transport === 'gmail_api') {
    const removed = await deleteGmailLabelFolder(sessionUserId(req), check.rows[0], path);
    if (!removed.ok) return res.status(removed.status).json({ error: removed.error, code: removed.code });
    return res.json({ ok: true });
  }
  const folderRefusal = folderManagementRefusal(check.rows[0]);
  if (folderRefusal) return res.status(501).json(folderRefusal);

  try {
    await imapManager.deleteFolder(check.rows[0], path);
  } catch (caught) {
    const err = toAppError(caught);
    console.error(`IMAP deleteFolder failed for ${path}:`, err.message);
    return res.status(500).json({ error: 'Failed to delete folder on server' });
  }
  await query('DELETE FROM folders WHERE account_id = $1 AND path = $2', [accountId, path]);
  await query('DELETE FROM messages WHERE account_id = $1 AND folder = $2', [accountId, path]);
  res.json({ ok: true });
});

// Rename folder
router.post('/folders/rename', async (req, res) => {
  const { accountId, oldPath, newName } = req.body;
  if (!accountId || !oldPath || !newName?.trim()) return res.status(400).json({ error: 'Missing required fields' });
  if (!isValidFolderName(newName.trim())) return res.status(400).json({ error: 'Invalid folder name' });
  if (!isValidFolderName(oldPath)) return res.status(400).json({ error: 'Invalid folder path' });
  const check = await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id = $1 AND user_id = $2', [accountId, sessionUserId(req)]);
  if (!check.rows.length) return res.status(404).json({ error: 'Account not found' });
  // A native rename is a display-name change plus a discovery run; the folder sync
  // already recognises the resulting path change and moves the folder's messages.
  if (check.rows[0].mail_transport === 'microsoft_graph') {
    const renamed = await renameGraphFolder(sessionUserId(req), check.rows[0], oldPath, newName.trim());
    if (!renamed.ok) return res.status(renamed.status).json({ error: renamed.error, code: renamed.code });
    return res.json({ ok: true });
  }
  if (check.rows[0].mail_transport === 'gmail_api') {
    const renamed = await renameGmailLabelFolder(sessionUserId(req), check.rows[0], oldPath, newName.trim());
    if (!renamed.ok) return res.status(renamed.status).json({ error: renamed.error, code: renamed.code });
    return res.json({ ok: true });
  }
  const folderRefusal = folderManagementRefusal(check.rows[0]);
  if (folderRefusal) return res.status(501).json(folderRefusal);

  // Build the new path by replacing only the last path component
  const delimResult = await query('SELECT delimiter FROM folders WHERE account_id = $1 AND path = $2', [accountId, oldPath]);
  const delim = delimResult.rows[0]?.delimiter || '/';
  const parts = oldPath.split(delim);
  parts[parts.length - 1] = newName.trim();
  const newPath = parts.join(delim);

  try {
    await imapManager.renameFolder(check.rows[0], oldPath, newPath);
    // IMAP RENAME moves the entire subtree server-side — mirror that in the DB.
    // Updating only the exact path left every child folder (and its messages)
    // under the old path: the next folder sync then upserted the renamed tree
    // from LIST (a visible duplicate), while the per-folder message sync kept
    // trying to open the stale old child paths forever.
    const childPrefix = oldPath + delim;
    // If a sync raced us and already inserted rows at the new paths, drop the
    // stale old rows instead of colliding with the unique (account_id, path) /
    // (account_id, uid, folder) constraints.
    await query(`
      DELETE FROM folders old
      WHERE old.account_id = $1
        AND (old.path = $2 OR substr(old.path, 1, length($3)) = $3)
        AND EXISTS (
          SELECT 1 FROM folders n
          WHERE n.account_id = $1
            AND n.path = $4 || substr(old.path, length($2) + 1)
        )`, [accountId, oldPath, childPrefix, newPath]);
    await query(`
      UPDATE folders SET path = $4 || substr(path, length($2) + 1), updated_at = NOW()
      WHERE account_id = $1
        AND (path = $2 OR substr(path, 1, length($3)) = $3)`,
      [accountId, oldPath, childPrefix, newPath]);
    await query(
      'UPDATE folders SET name = $1, updated_at = NOW() WHERE account_id = $2 AND path = $3',
      [newName.trim(), accountId, newPath]
    );
    await query(`
      DELETE FROM messages old
      WHERE old.account_id = $1
        AND (old.folder = $2 OR substr(old.folder, 1, length($3)) = $3)
        AND EXISTS (
          SELECT 1 FROM messages n
          WHERE n.account_id = $1
            AND n.folder = $4 || substr(old.folder, length($2) + 1)
            AND n.uid = old.uid
        )`, [accountId, oldPath, childPrefix, newPath]);
    await query(`
      UPDATE messages SET folder = $4 || substr(folder, length($2) + 1)
      WHERE account_id = $1
        AND (folder = $2 OR substr(folder, 1, length($3)) = $3)`,
      [accountId, oldPath, childPrefix, newPath]);
    res.json({ ok: true, newPath });
  } catch (err) {
    console.error('Rename folder error:', err);
    res.status(500).json({ error: 'Failed to rename folder' });
  }
});

// Guards against two overlapping empties of the same (account, folder) — a double-click or a
// second device would otherwise start two background deletes over the same folder.
const emptyInFlight = new Set();

// Empty folder (delete all messages). Emptying a large folder is a slow IMAP operation (chunked
// delete + expunge over the provider), so it runs in the BACKGROUND: the request returns 202
// immediately and the outcome is reported over WebSocket (folder_emptied). This keeps the UI from
// hanging on big folders. On failure the DB rows are left in place so the next sync reconciles.
router.post('/folders/empty', async (req, res) => {
  const { accountId, path } = req.body;
  if (!accountId || !path) return res.status(400).json({ error: 'accountId and path required' });
  if (!isValidFolderName(path)) return res.status(400).json({ error: 'Invalid folder path' });
  const check = await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id = $1 AND user_id = $2', [accountId, sessionUserId(req)]);
  if (!check.rows.length) return res.status(404).json({ error: 'Account not found' });
  // Every folder route is implemented for a native account now, so there is no
  // refusal left to make here; the transport decides inside the work below.
  const account = check.rows[0];

  // A native folder is emptied by a durable job: the provider has no whole-folder
  // call, and a restart must resume the sweep rather than forget it.
  if (account.mail_transport === 'microsoft_graph' || account.mail_transport === 'gmail_api') {
    try {
      const started = await startEmptyFolderJob({ userId: account.user_id, account, folder: path, imapManager });
      if (started.alreadyRunning) return res.status(409).json({ error: 'This folder is already being emptied' });
      return res.status(202).json({ ok: true, started: true, jobId: started.job.id });
    } catch (caught) {
      const err = toAppError(caught);
      console.error(`Failed to start emptyFolder for ${path}:`, err.message);
      return res.status(500).json({ error: 'Failed to start emptying the folder' });
    }
  }

  const inflightKey = `${accountId}:${path}`;
  if (emptyInFlight.has(inflightKey)) return res.status(409).json({ error: 'This folder is already being emptied' });
  emptyInFlight.add(inflightKey);

  res.status(202).json({ ok: true, started: true });

  (async () => {
    try {
      await imapManager.emptyFolder(account, path);
      await query('DELETE FROM messages WHERE account_id = $1 AND folder = $2', [accountId, path]);
      await query(
        'UPDATE folders SET total_count = 0, unread_count = 0 WHERE account_id = $1 AND path = $2',
        [accountId, path]
      );
      imapManager.broadcast({ type: 'folder_emptied', accountId, folder: path, ok: true }, account.user_id);
      imapManager.broadcast({ type: 'sync_complete', accountId }, account.user_id);
    } catch (caught) {
      const err = toAppError(caught);
      console.error(`Async emptyFolder failed for ${path}:`, err.message);
      imapManager.broadcast({ type: 'folder_emptied', accountId, folder: path, ok: false }, account.user_id);
    } finally {
      emptyInFlight.delete(inflightKey);
    }
  })();
});

// Bulk mark read/unread
for (const [path, field, flag] of [
  ['/messages/bulk-read', 'read', '\\Seen'],
  ['/messages/bulk-star', 'starred', '\\Flagged'],
] as const) {
  router.post(path, async (req, res) => {
    const { ids } = req.body;
    const value: unknown = req.body[field];
    if (!Array.isArray(ids) || !ids.length || ids.length > 500 || !areValidUUIDs(ids)) return res.status(400).json({ error: '1–500 valid message IDs required' });
    if (typeof value !== 'boolean') return res.status(400).json({ error: `${field} must be a boolean` });
    const rows = (await query<ReadMessageRow>(`SELECT m.* FROM messages m JOIN email_accounts a ON a.id=m.account_id
      WHERE m.id=ANY($1::uuid[]) AND a.user_id=$2`, [ids, sessionUserId(req)])).rows;
    const outcomes = await pushProviderMessageFlags(rows.map(message => ({
      userId: sessionUserId(req), accountId: message.account_id, messageId: message.id, flag, value,
    })), { manager: imapManager });
    // The flag worker's broadcast also invalidates, but the request that changed
    // read/star state drops the cached counts immediately.
    invalidateMailCounts(sessionUserId(req));
    for (const id of new Set<string>(ids)) {
      if (!rows.some(row => row.id === id)) outcomes.push({ id, status: 'permanent' as const, code: 'RESOURCE_NOT_FOUND' });
    }
    const confirmedIds = new Set(outcomes.filter(outcome => outcome.status === 'confirmed').map(outcome => outcome.id));
    notifyMailMutation(rows.filter(row => confirmedIds.has(row.id)), sessionUserId(req));
    res.json(mailFlagResponse(outcomes));
  });
}

// Bulk delete (move to trash)
router.post('/messages/bulk-delete', async (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: 'ids array required' });
  }
  if (ids.length > 500) {
    return res.status(400).json({ error: 'Too many ids — maximum 500 per request' });
  }
  if (!areValidUUIDs(ids)) {
    return res.status(400).json({ error: 'Invalid message id format' });
  }

  const moveGuards = [];
  try {
    const result = await query<ReadMessageRow>(
      `SELECT m.*, a.user_id, a.folder_mappings FROM messages m
       JOIN email_accounts a ON m.account_id = a.id
       WHERE m.id = ANY($2::uuid[]) AND a.user_id = $1`,
      [sessionUserId(req), ids]
    );

    const owned = result.rows;
    if (!owned.length) return res.json({ ok: true, deleted: [] });

    // Guard source UIDs for the whole operation so reconcileDeletes can't delete a
    // trash-move source row between the IMAP move and the re-INSERT CTE (message vanishing
    // from both folders). Harmless for the expunge path (those rows are deleted anyway).
    // Released in the finally below.
    for (const m of owned) {
      moveGuards.push({ accountId: m.account_id, folder: m.folder, uid: m.uid });
      imapManager._guardMoveUid(m.account_id, m.folder, m.uid);
    }

    const byAccount: Record<string, MailMessageRow[]> = {};
    for (const msg of owned) {
      (byAccount[msg.account_id] = byAccount[msg.account_id] || []).push(msg);
    }

    // expungeSucceeded: permanently deleted (already in Trash, or no Trash folder on account).
    // trashMoveSucceeded: moved from a non-Trash folder into Trash.
    const expungeSucceeded: MailMessageRow[] = [];
    const trashMoveSucceeded: Array<{ msg: MailMessageRow; trashPath: string; newUid: number | null }> = [];
    // Graph trash-moves were re-homed by the provider pass. They belong in the counts
    // and the response, and they must stay out of the CTE.
    const graphTrashMoved: Array<{ msg: MailMessageRow; trashPath: string; newUid: null }> = [];
    const accountsById: Record<string, import('../services/imapManager.js').EmailAccountRow> = {};

    for (const [accountId, msgs] of Object.entries(byAccount)) {
      const accountResult = await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id = $1', [accountId]);
      const account = accountResult.rows[0];
      accountsById[accountId] = account;
      const trashPath = await resolveTrashFolder(accountId, msgs[0].folder_mappings);
      const allTrashPaths = await resolveAllTrashPaths(accountId, msgs[0].folder_mappings);
      const allDraftsPaths = await resolveAllDraftsPaths(accountId, msgs[0].folder_mappings);

      if (!trashPath) {
        console.error(`bulk-delete: no Trash folder found for account ${accountId} — skipping ${msgs.length} messages`);
        continue;
      }

      // Drafts and messages already in Trash are permanently deleted; others move to Trash.
      const toExpunge = msgs.filter(m => allTrashPaths.has(m.folder) || allDraftsPaths.has(m.folder));
      const toMove    = msgs.filter(m => !allTrashPaths.has(m.folder) && !allDraftsPaths.has(m.folder));

      // A native account deletes through its provider. The decision above is the
      // same one; only the calls differ. Graph trash-moves are re-homed by the move
      // helper itself, so they must stay out of the CTE below — it re-inserts under
      // an IMAP UID the provider does not have.
      if (account.mail_transport === 'microsoft_graph') {
        // One connection-metadata read for the whole account batch, shared by the permanent
        // removals and every trash move below.
        const immutableIds = account.provider_connection_id ? await immutableIdsEnabled(account.provider_connection_id) : false;
        const expungedCanonicalIds = new Set<string>();
        for (const m of toExpunge) {
          const identity = await resolveGraphMessageIdentity({ query }, {
            messageId: m.id, accountId, connectionId: account.provider_connection_id,
            directProviderMessageId: m.provider_message_id,
          });
          if (identity.kind !== 'resolved' || expungedCanonicalIds.has(identity.canonicalMessageId)) {
            if (identity.kind !== 'resolved') console.error(`bulk-delete: ${m.id} has no resolvable Graph identity`);
            continue;
          }
          const removed = await deleteGraphMessagePermanently({
            userId: sessionUserId(req), accountId, connectionId: account.provider_connection_id ?? '',
            config: microsoftConfigFromEnv(), immutableIds, resourceId: identity.canonicalMessageId, providerMessageId: identity.providerMessageId,
          });
          if (removed.deleted) {
            expungedCanonicalIds.add(identity.canonicalMessageId);
            expungeSucceeded.push({ ...m, id: identity.canonicalMessageId });
          } else console.error(`bulk-delete: Graph did not confirm the removal of ${m.id} (${removed.code ?? 'unknown'})`);
        }
        if (toMove.length > 0) {
          // One provider pass for the account's whole trash batch: the folder id
          // and immutable-id preference resolve once, each message keeps its own
          // journal claim and local projection.
          const moved = await moveMessagesOverGraph({
            userId: sessionUserId(req), accountId, account, messages: toMove, destinationPath: trashPath, immutableIds,
          });
          const failed = new Set(moved.failedIds);
          for (const m of toMove) {
            if (failed.has(m.id)) console.error(`bulk-delete: Graph did not confirm the trash move of ${m.id}`);
            else graphTrashMoved.push({ msg: m, trashPath, newUid: null });
          }
        }
        continue;
      }
      // A Gmail API account: a permanent removal is `messages.delete`, and a trash
      // move is the Trash label reached by the shared label move. The message keeps
      // its provider identity, so `newUid` is null exactly as for Graph.
      if (account.mail_transport === 'gmail_api') {
        for (const m of toExpunge) {
          if (!m.provider_message_id) { console.error(`bulk-delete: ${m.id} has no provider id`); continue; }
          const removed = await deleteGmailMessagePermanently({
            userId: sessionUserId(req), accountId, connectionId: account.provider_connection_id ?? '',
            config: googleConfigFromEnv(), resourceId: m.id, providerMessageId: m.provider_message_id,
          });
          if (removed.deleted) expungeSucceeded.push(m);
          else console.error(`bulk-delete: Gmail did not confirm the removal of ${m.id} (${removed.code ?? 'unknown'})`);
        }
        if (toMove.length > 0) {
          const moved = await moveMessagesOverGmail({
            userId: sessionUserId(req), accountId, account, messages: toMove, destinationPath: trashPath,
          });
          const movedSet = new Set(moved.movedIds);
          for (const m of toMove) {
            if (movedSet.has(m.id)) graphTrashMoved.push({ msg: m, trashPath, newUid: null });
            else console.error(`bulk-delete: Gmail did not confirm the trash move of ${m.id}`);
          }
        }
        continue;
      }

      // Permanently delete messages already in a trash-like folder (grouped by actual folder).
      if (toExpunge.length) {
        const byExpungeFolder: Record<string, MailMessageRow[]> = {};
        for (const msg of toExpunge) {
          (byExpungeFolder[msg.folder] = byExpungeFolder[msg.folder] || []).push(msg);
        }
        for (const [expungeFolder, folderMsgs] of Object.entries(byExpungeFolder)) {
          const uidToMsg = new Map(folderMsgs.map(m => [String(m.uid), m]));
          const { succeeded, failed } = await imapManager.bulkPermanentDelete(account, folderMsgs.map(m => m.uid), expungeFolder);
          for (const uid of succeeded) {
            const m = uidToMsg.get(String(uid));
            if (m) expungeSucceeded.push(m);
          }
          for (const uid of failed) console.error(`bulk-delete IMAP expunge uid ${uid} from ${expungeFolder}: IMAP delete failed`);
        }
      }

      // Move messages from non-Trash folders into Trash.
      if (toMove.length) {
        const byFolder: Record<string, MailMessageRow[]> = {};
        for (const msg of toMove) {
          (byFolder[msg.folder] = byFolder[msg.folder] || []).push(msg);
        }
        for (const [srcFolder, folderMsgs] of Object.entries(byFolder)) {
          const uidToMsg = new Map(folderMsgs.map(m => [String(m.uid), m]));
          const { uidMap, succeeded, failed } = await imapManager.bulkMoveMessages(account, folderMsgs.map(m => m.uid), srcFolder, trashPath);
          for (const uid of succeeded) {
            const m = uidToMsg.get(String(uid));
            if (!m) continue;
            trashMoveSucceeded.push({ msg: m, trashPath, newUid: uidMap.get(Number(uid)) || null });
          }
          for (const uid of failed) console.error(`bulk-delete IMAP move uid ${uid}: IMAP move failed`);
        }
      }
    }

    // Permanently deleted: remove DB rows immediately.
    if (expungeSucceeded.length) {
      await query('DELETE FROM messages WHERE id = ANY($1::uuid[])', [expungeSucceeded.map(m => m.id)]);
    }

    // Trash moves: same CTE approach as bulk-move — DELETE source rows and
    // immediately re-INSERT at the destination when new UIDs are known.
    // Group by trashPath since different accounts may have different Trash folders.
    if (trashMoveSucceeded.length) {
      // The UID relocation CTE belongs strictly to IMAP. Native provider moves have
      // already updated their stable local row; including their null UID here deletes
      // that row without a reinsert when an IMAP item shares the bulk request.
      const byTrashPath: Record<string, Array<{ msg: MailMessageRow; trashPath: string; newUid: number | null }>> = {};
      for (const u of trashMoveSucceeded) {
        (byTrashPath[u.trashPath] = byTrashPath[u.trashPath] || []).push(u);
      }
      for (const [trashPath, entries] of Object.entries(byTrashPath)) {
        const allIds    = entries.map(u => u.msg.id);
        const withUid   = entries.filter(u => u.newUid);
        await query(`
          WITH deleted AS (
            DELETE FROM messages WHERE id = ANY($1::uuid[]) RETURNING *
          ),
          uid_map(src_id, new_uid) AS (
            SELECT * FROM unnest($2::uuid[], $3::bigint[])
          )
          INSERT INTO messages (${RELOCATE_INSERT_COLS})
          SELECT ${RELOCATE_SELECT_COLS}
          FROM deleted d
          JOIN uid_map u ON d.id = u.src_id
          ON CONFLICT (account_id, uid, folder) DO NOTHING
        `, [allIds, withUid.map(u => u.msg.id), withUid.map(u => u.newUid), trashPath]);
      }
      // Non-UIDPLUS trash moves were deleted with no reinsert; pull each affected
      // (account, trash folder) now so they reappear promptly instead of via IDLE.
      const needResync = new Map(); // accountId -> Set<trashPath>
      for (const u of trashMoveSucceeded) {
        if (u.newUid) continue;
        if (!needResync.has(u.msg.account_id)) needResync.set(u.msg.account_id, new Set());
        needResync.get(u.msg.account_id).add(u.trashPath);
      }
      for (const [acctId, paths] of needResync) {
        const acct = accountsById[acctId];
        if (!acct) continue;
        for (const tp of paths) {
          imapManager.syncFolderOnDemand(acct, tp)
            .catch(err => console.warn('post-trash destination sync failed:', err.message));
        }
      }
    }

    // Adjust cached folder counts.
    // Source folders always lose the message; Trash gains only for non-Trash moves.
    const allSucceeded = [
      ...expungeSucceeded.map(m => m.id),
      ...trashMoveSucceeded.map(u => u.msg.id),
      ...graphTrashMoved.map(u => u.msg.id),
    ];
    if (allSucceeded.length) {
      const srcDeltas: Record<string, { accountId: string; path: string; total: number; unread: number }> = {};
      for (const msg of expungeSucceeded) {
        const key = `${msg.account_id}:${msg.folder}`;
        if (!srcDeltas[key]) srcDeltas[key] = { accountId: msg.account_id, path: msg.folder, total: 0, unread: 0 };
        srcDeltas[key].total++;
        if (!msg.is_read) srcDeltas[key].unread++;
      }
      for (const { msg } of trashMoveSucceeded) {
        const key = `${msg.account_id}:${msg.folder}`;
        if (!srcDeltas[key]) srcDeltas[key] = { accountId: msg.account_id, path: msg.folder, total: 0, unread: 0 };
        srcDeltas[key].total++;
        if (!msg.is_read) srcDeltas[key].unread++;
      }
      for (const { accountId, path, total, unread } of Object.values(srcDeltas)) {
        adjustFolderCounts(accountId, path, -total, -unread);
      }
      const dstDeltas: Record<string, { accountId: string; path: string; total: number; unread: number }> = {};
      for (const { msg, trashPath } of trashMoveSucceeded) {
        const key = `${msg.account_id}:${trashPath}`;
        if (!dstDeltas[key]) dstDeltas[key] = { accountId: msg.account_id, path: trashPath, total: 0, unread: 0 };
        dstDeltas[key].total++;
        if (!msg.is_read) dstDeltas[key].unread++;
      }
      for (const { accountId, path, total, unread } of Object.values(dstDeltas)) {
        adjustFolderCounts(accountId, path, total, unread);
      }
      // Notify clients viewing each Trash folder to refresh silently.
      for (const { accountId, path } of Object.values(dstDeltas)) {
        imapManager.broadcast({ type: 'folder_updated', folder: path, accountId }, sessionUserId(req));
      }
    }

    // Refresh GTD section data for any deleted thread that still carries a GTD label sibling.
    notifyMailMutation(owned, sessionUserId(req));

    res.json({ ok: true, deleted: allSucceeded });
  } catch (err) {
    console.error('bulk-delete error:', err);
    res.status(500).json({ error: 'Failed to delete messages' });
  } finally {
    for (const g of moveGuards) imapManager._unguardMoveUid(g.accountId, g.folder, g.uid);
  }
});

// ── Mailbox cleanup (bloat analysis + per-sender preview) ──────────────────────
// Both routes are READ-ONLY and strictly scoped to the caller's own account. Nothing here
// deletes: the actual cleanup is performed by the client feeding the returned ids to the
// existing /messages/bulk-delete (move-to-Trash) endpoint in <=500 batches.

// Analyze an INBOX for "bloat": how much is bulk mail, the top bulk senders (Tier 1 cleanup
// targets, exact from_email addresses), and promo-keyword buckets (Tier 2 guidance).
router.get('/mailbox-usage', async (req, res) => {
  const accountId = queryString(req.query.accountId);
  if (!accountId || !UUID_RE.test(accountId)) return res.status(400).json({ error: 'valid accountId required' });
  const acct = await query<{ id: string; folder_mappings?: Record<string, string> | null }>('SELECT id, folder_mappings FROM email_accounts WHERE id = $1 AND user_id = $2', [accountId, sessionUserId(req)]);
  if (!acct.rows.length) return res.status(404).json({ error: 'Account not found' });
  // Whether Archive is a usable cleanup action for this account (#403): the client
  // offers Archive vs Trash and needs to know if an archive folder can be resolved.
  const archiveFolder = await resolveArchiveFolder(accountId, acct.rows[0].folder_mappings);

  const summary = await query(
    `SELECT count(*)::int AS inbox_total, count(*) FILTER (WHERE is_bulk)::int AS bulk_total
     FROM messages WHERE account_id = $1 AND folder = 'INBOX'`,
    [accountId]
  );
  // Group senders case-insensitively so a sender that uses mixed-case addresses
  // (Promo@x vs promo@x) is one row whose count matches the delete — cleanup-preview
  // matches lower(from_email), so a case-sensitive count here would understate what
  // clicking the row actually trashes. min(from_email) is a real observed casing for
  // display; the delete lower-matches it and so still captures every case variant.
  const senders = await query(
    `SELECT min(from_email) AS from_email, max(from_name) AS from_name, count(*)::int AS count
     FROM messages
     WHERE account_id = $1 AND folder = 'INBOX' AND is_bulk
       AND from_email IS NOT NULL AND from_email <> ''
     GROUP BY lower(from_email) ORDER BY count DESC, lower(min(from_email)) LIMIT 25`,
    [accountId]
  );

  // Tier 2 promo keyword buckets (fixed set), counted over INBOX in one pass. Informational only.
  const KEYWORDS = ['% off', 'deal', 'sale', 'newsletter', 'coupon', 'webinar', 'last chance'];
  const filters = KEYWORDS
    .map((_, i) => `count(*) FILTER (WHERE subject ILIKE $${i + 2} OR coalesce(snippet,'') ILIKE $${i + 2})::int AS k${i}`)
    .join(', ');
  const kw = await query(
    `SELECT ${filters} FROM messages WHERE account_id = $1 AND folder = 'INBOX'`,
    [accountId, ...KEYWORDS.map(k => `%${k}%`)]
  );

  res.json({
    accountId,
    inboxTotal: summary.rows[0].inbox_total,
    bulkTotal: summary.rows[0].bulk_total,
    archiveAvailable: Boolean(archiveFolder),
    tier1Senders: senders.rows.map(r => ({ fromEmail: r.from_email, fromName: r.from_name || '', count: r.count })),
    tier2Keywords: KEYWORDS.map((k, i) => ({ keyword: k, count: kw.rows[0][`k${i}`] })),
  });
});

// Return the INBOX message ids for ONE specific sender, so the client can move exactly those to
// Trash via /messages/bulk-delete. Read-only; strictly scoped to the caller's account, INBOX, and
// an EXACT (case-insensitive) from_email match — never a wildcard, never another folder. Scoped to
// is_bulk so it trashes exactly the bulk messages the sender list counted (mailbox-usage counts
// bulk-only): a non-bulk message from that sender (a receipt, a personal note) is never surprise-
// trashed. Idempotent: once those messages are trashed, a re-run returns an empty set.
router.get('/cleanup-preview', async (req, res) => {
  const accountId = queryString(req.query.accountId);
  const fromEmail = queryString(req.query.fromEmail);
  if (!accountId || !UUID_RE.test(accountId)) return res.status(400).json({ error: 'valid accountId required' });
  if (!fromEmail || typeof fromEmail !== 'string' || !fromEmail.trim()) return res.status(400).json({ error: 'fromEmail required' });
  const acct = await query<{ id: string }>('SELECT id FROM email_accounts WHERE id = $1 AND user_id = $2', [accountId, sessionUserId(req)]);
  if (!acct.rows.length) return res.status(404).json({ error: 'Account not found' });

  const rows = await query<{ id: string }>(
    `SELECT id FROM messages
     WHERE account_id = $1 AND folder = 'INBOX' AND is_bulk AND lower(from_email) = lower($2)`,
    [accountId, fromEmail.trim()]
  );
  res.json({ accountId, fromEmail: fromEmail.trim(), count: rows.rows.length, ids: rows.rows.map(r => r.id) });
});

// Bulk move to folder
router.post('/messages/bulk-move', async (req, res) => {
  const { ids, folder } = req.body;
  if (!Array.isArray(ids) || ids.length === 0 || !folder) {
    return res.status(400).json({ error: 'ids array and folder required' });
  }
  if (ids.length > 500) {
    return res.status(400).json({ error: 'Too many ids — maximum 500 per request' });
  }
  if (!isValidFolderName(folder)) {
    return res.status(400).json({ error: 'Invalid destination folder' });
  }
  if (!areValidUUIDs(ids)) {
    return res.status(400).json({ error: 'Invalid message id format' });
  }

  const moveGuards = [];
  try {
    const result = await query<ReadMessageRow>(
      `SELECT m.*, a.user_id FROM messages m
       JOIN email_accounts a ON m.account_id = a.id
       WHERE m.id = ANY($2::uuid[]) AND a.user_id = $1`,
      [sessionUserId(req), ids]
    );

    const owned = result.rows;
    if (!owned.length) return res.json({ ok: true, moved: [] });

    // Guard every source (account, folder, uid) for the whole bulk move. bulkMoveMessages
    // removes the UIDs from the server (seconds of wall-clock), and a concurrent
    // reconcileDeletes tick would otherwise see the source rows as orphans and delete them
    // before the DELETE...RETURNING CTE re-inserts them at the destination — dropping the
    // message from BOTH folders. Unguarded in the finally once the CTE has committed.
    // Mirrors the single-message move paths.
    for (const m of owned) {
      moveGuards.push({ accountId: m.account_id, folder: m.folder, uid: m.uid });
      imapManager._guardMoveUid(m.account_id, m.folder, m.uid);
    }

    const byAccount: Record<string, MailMessageRow[]> = {};
    for (const msg of owned) {
      (byAccount[msg.account_id] = byAccount[msg.account_id] || []).push(msg);
    }

    const movedIds = [];
    // Graph moves are already applied by the branch above; they belong in the count
    // and broadcast pass, not in the CTE that re-inserts an IMAP row.
    const graphMovedIds: string[] = [];
    const graphFailedIds: string[] = [];
    // Rows whose provider object no longer exists: the move is answered as done and the
    // stale row deleted, instead of failing an action that can never succeed.
    const graphGoneIds: string[] = [];
    const uidUpdates = [];
    const resyncAccounts = []; // accounts whose moved msgs lacked new UIDs (non-UIDPLUS)
    for (const [accountId, msgs] of Object.entries(byAccount)) {
      // Verify the destination folder exists for this account
      const folderCheck = await query(
        'SELECT 1 FROM folders WHERE account_id = $1 AND path = $2',
        [accountId, folder]
      );
      if (!folderCheck.rows.length) {
        console.warn(`bulk-move: folder "${folder}" not found for account ${accountId}, skipping`);
        continue;
      }
      const accountResult = await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id = $1', [accountId]);
      const account = accountResult.rows[0];
      // A native account moves through its provider and re-homes its own rows, so it
      // is kept out of the UIDPLUS delete-and-re-insert below — which assumes the UID
      // survives the move, and with Graph it does not.
      if (account.mail_transport === 'microsoft_graph') {
        const graphMove = await moveMessagesOverGraph({
          userId: sessionUserId(req), accountId, account, messages: msgs, destinationPath: folder,
        });
        // Deliberately *not* `movedIds`: that list feeds the UIDPLUS delete-and-re-insert
        // below, and a Graph move re-identifies the message, so the CTE would delete the
        // row and re-insert it under a UID the provider does not have.
        graphMovedIds.push(...graphMove.movedIds);
        graphFailedIds.push(...graphMove.failedIds);
        graphGoneIds.push(...graphMove.failures.filter(failure => failure.code === 'RESOURCE_NOT_FOUND').map(failure => failure.id));
        continue;
      }
      // Gmail keeps the message's identity across a move, so the caller's UIDPLUS
      // delete-and-re-insert is still wrong for it — it re-inserts under a UID the
      // provider never had — and the move helper has already re-homed the row.
      if (account.mail_transport === 'gmail_api') {
        const gmailMove = await moveMessagesOverGmail({
          userId: sessionUserId(req), accountId, account, messages: msgs, destinationPath: folder,
        });
        graphMovedIds.push(...gmailMove.movedIds);
        graphFailedIds.push(...gmailMove.failedIds);
        graphGoneIds.push(...gmailMove.failures.filter(failure => failure.code === 'RESOURCE_NOT_FOUND').map(failure => failure.id));
        continue;
      }
      const byFolder: Record<string, MailMessageRow[]> = {};
      for (const msg of msgs) {
        (byFolder[msg.folder] = byFolder[msg.folder] || []).push(msg);
      }
      let accountMissingUid = false;
      for (const [srcFolder, folderMsgs] of Object.entries(byFolder)) {
        const uidToMsg = new Map(folderMsgs.map(m => [String(m.uid), m]));
        const { uidMap, succeeded, failed } = await imapManager.bulkMoveMessages(account, folderMsgs.map(m => m.uid), srcFolder, folder);
        for (const uid of succeeded) {
          const msg = uidToMsg.get(String(uid));
          if (!msg) continue;
          movedIds.push(msg.id);
          const newUid = uidMap.get(Number(uid)) || null;
          if (newUid) uidUpdates.push({ id: msg.id, newUid });
          else accountMissingUid = true;
        }
        for (const uid of failed) console.error(`bulk-move IMAP uid ${uid}: IMAP move failed`);
      }
      if (accountMissingUid) resyncAccounts.push(account);
    }

    // A ghost row whose provider object no longer exists did not fail the move — there is
    // nothing at the provider to move. Delete the stale row and report it as moved so the
    // client drops it, instead of answering "failed" for an object that can never succeed.
    if (graphGoneIds.length > 0) {
      const goneRows = owned.filter(m => graphGoneIds.includes(m.id));
      if (goneRows.length > 0) {
        await query('DELETE FROM messages WHERE id = ANY($1::uuid[])', [goneRows.map(m => m.id)]);
        const goneSrcTotals: Record<string, { accountId: string; path: string; total: number; unread: number }> = {};
        for (const msg of goneRows) {
          const key = `${msg.account_id}:${msg.folder}`;
          if (!goneSrcTotals[key]) goneSrcTotals[key] = { accountId: msg.account_id, path: msg.folder, total: 0, unread: 0 };
          goneSrcTotals[key].total++;
          if (!msg.is_read) goneSrcTotals[key].unread++;
        }
        for (const { accountId, path, total, unread } of Object.values(goneSrcTotals)) {
          // Only the source loses a message: nothing arrives in the destination.
          adjustFolderCounts(accountId, path, -total, -unread);
          imapManager.broadcast({ type: 'folder_updated', folder: path, accountId }, sessionUserId(req));
        }
      }
    }

    if (movedIds.length > 0 || graphMovedIds.length > 0) {
      if (movedIds.length > 0) {
        // DELETE source rows and, when we have UIDPLUS-provided new UIDs, immediately
        // re-INSERT at the destination in one atomic CTE statement. This avoids any
        // transient folder/uid state that could collide with existing rows (UIDs are
        // per-folder, so the same UID number is valid in two different folders).
        // If IMAP IDLE already inserted the destination row, ON CONFLICT DO NOTHING
        // keeps it intact. For messages without new UIDs the DELETE-only path relies
        // on IMAP IDLE + the message_id pre-check in processMsg to re-insert them.
        const uidUpdateMap = new Map(uidUpdates.map(u => [u.id, u.newUid]));
        const withNewUid   = movedIds.filter(id =>  uidUpdateMap.has(id));
        await query(`
          WITH deleted AS (
            DELETE FROM messages WHERE id = ANY($1::uuid[]) RETURNING *
          ),
          uid_map(src_id, new_uid) AS (
            SELECT * FROM unnest($2::uuid[], $3::bigint[])
          )
          INSERT INTO messages (${RELOCATE_INSERT_COLS})
          SELECT ${RELOCATE_SELECT_COLS}
          FROM deleted d
          JOIN uid_map u ON d.id = u.src_id
          ON CONFLICT (account_id, uid, folder) DO NOTHING
        `, [movedIds, withNewUid, withNewUid.map(id => uidUpdateMap.get(id)), folder]);
      }
      // Messages moved on a non-UIDPLUS server were deleted with no reinsert; pull the
      // destination folder now so they reappear promptly instead of waiting for IDLE.
      for (const acct of resyncAccounts) {
        imapManager.syncFolderOnDemand(acct, folder)
          .catch(err => console.warn('post-move destination sync failed:', err.message));
      }
      // Adjust cached counts: decrement source folders, increment the destination.
      // A Graph move re-homed its own row already, but the counts are the same
      // bookkeeping either way.
      const movedSet = new Set([...movedIds, ...graphMovedIds]);
      const srcTotals: Record<string, { accountId: string; path: string; total: number; unread: number }> = {};
      for (const msg of owned) {
        if (!movedSet.has(msg.id)) continue;
        const key = `${msg.account_id}:${msg.folder}`;
        if (!srcTotals[key]) srcTotals[key] = { accountId: msg.account_id, path: msg.folder, total: 0, unread: 0 };
        srcTotals[key].total++;
        if (!msg.is_read) srcTotals[key].unread++;
      }
      for (const { accountId, path, total, unread } of Object.values(srcTotals)) {
        adjustFolderCounts(accountId, path, -total, -unread);
        adjustFolderCounts(accountId, folder, total, unread);
      }

      // Notify clients that the destination folder has new content so they
      // refresh without sounds or alerts (unlike new_messages).
      for (const accountId of Object.keys(srcTotals).map(k => k.split(':')[0])) {
        imapManager.broadcast({ type: 'folder_updated', folder, accountId }, sessionUserId(req));
      }
    }

    // Refresh GTD section data for any moved thread that still carries a GTD label sibling.
    notifyMailMutation(owned, sessionUserId(req));

    // Ghosts are reported as moved (their stale rows are already deleted above), not
    // as failures — the client would just restore them into the list they came from.
    const moved = [...movedIds, ...graphMovedIds, ...graphGoneIds];
    const failedIds = graphFailedIds.filter(id => !graphGoneIds.includes(id));
    res.json(failedIds.length > 0
      ? { ok: false, moved, failed: failedIds }
      : { ok: true, moved });
  } catch (err) {
    console.error('bulk-move error:', err);
    res.status(500).json({ error: 'Failed to move messages' });
  } finally {
    for (const g of moveGuards) imapManager._unguardMoveUid(g.accountId, g.folder, g.uid);
  }
});

// Bulk archive — moves messages to the archive folder for each account
router.post('/messages/bulk-archive', async (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: 'ids array required' });
  }
  if (ids.length > 500) {
    return res.status(400).json({ error: 'Too many ids — maximum 500 per request' });
  }
  if (!areValidUUIDs(ids)) {
    return res.status(400).json({ error: 'Invalid message IDs' });
  }

  const moveGuards = [];
  try {
    const result = await query<ReadMessageRow>(
      `SELECT m.*, a.user_id, a.folder_mappings FROM messages m
       JOIN email_accounts a ON m.account_id = a.id
       WHERE m.id = ANY($2::uuid[]) AND a.user_id = $1`,
      [sessionUserId(req), ids]
    );

    const owned = result.rows;
    if (!owned.length) return res.json({ ok: true, archived: [], noArchiveFolder: [] });

    // Guard source UIDs for the whole operation so reconcileDeletes can't delete a source
    // row between the IMAP move and the re-INSERT CTE (message vanishing from both folders).
    // Released in the finally below.
    for (const m of owned) {
      moveGuards.push({ accountId: m.account_id, folder: m.folder, uid: m.uid });
      imapManager._guardMoveUid(m.account_id, m.folder, m.uid);
    }

    const byAccount: Record<string, MailMessageRow[]> = {};
    for (const msg of owned) {
      (byAccount[msg.account_id] = byAccount[msg.account_id] || []).push(msg);
    }

    const archivedIds = [];
    // Graph archives were re-homed by the provider pass. They belong in the returned
    // list and in the count bookkeeping, and they must stay out of the CTE.
    const graphArchived: Array<{ id: string; accountId: string; folder: string }> = [];
    // A Gmail archive has no destination folder to report — the row either stays
    // under a label it kept or is removed — so it carries the source folder and the
    // unread flag the count adjustment needs instead.
    const gmailArchived: Array<{ id: string; accountId: string; sourceFolder: string; wasUnread: boolean }> = [];
    const noArchiveFolder = [];
    const accountsById: Record<string, EmailAccountRow> = {};
    // Archive-folder paths that resolved to Gmail's All Mail (special_use '\All').
    // All Mail is excluded from sync/backfill and the relocate guard (imapManager.js),
    // so messages archived there get their DB row deleted below instead of re-homed.
    const allMailDestFolders = new Set();

    for (const [accountId, msgs] of Object.entries(byAccount)) {
      // Select transport before resolving a legacy presentation mapping. Gmail
      // archive means removing INBOX membership, never IMAP-moving to an old Archive
      // or All Mail mapping left behind by a pre-migration account.
      const accountResult = await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id = $1', [accountId]);
      const account = accountResult.rows[0];
      accountsById[accountId] = account;
      if (account?.mail_transport === 'gmail_api') {
        const archived = await archiveMessagesOverGmail({
          userId: sessionUserId(req), accountId, account, messages: msgs,
        });
        for (const id of archived.archivedIds) {
          const message = msgs.find(candidate => candidate.id === id);
          if (message) gmailArchived.push({ id, accountId, sourceFolder: message.folder, wasUnread: !message.is_read });
        }
        for (const id of archived.failedIds) console.error(`bulk-archive: Gmail did not archive ${id}`);
        continue;
      }

      const archiveFolder = await resolveArchiveFolder(accountId, msgs[0].folder_mappings);
      if (!archiveFolder) {
        noArchiveFolder.push(accountId);
        continue;
      }
      if (await isAllMailFolder(accountId, archiveFolder)) {
        allMailDestFolders.add(archiveFolder);
      }
      // A native account archives through its provider, and the re-homing below is
      // done by the move pass, so it does not go through the UIDPLUS CTE.
      if (account.mail_transport === 'microsoft_graph') {
        const graphMove = await moveMessagesOverGraph({
          userId: sessionUserId(req), accountId, account, messages: msgs, destinationPath: archiveFolder,
        });
        // Deliberately *not* pushed into `archivedIds`: that list feeds the CTE below,
        // which deletes each row and re-inserts it under a new UID. A Graph entry has
        // no new UID to map, so it would be deleted with nothing put back.
        for (const id of graphMove.movedIds) graphArchived.push({ id, accountId, folder: archiveFolder });
        for (const id of graphMove.failedIds) console.error(`bulk-archive: Graph did not move ${id}`);
        continue;
      }
      const byFolder: Record<string, MailMessageRow[]> = {};
      for (const msg of msgs) {
        (byFolder[msg.folder] = byFolder[msg.folder] || []).push(msg);
      }
      for (const [srcFolder, folderMsgs] of Object.entries(byFolder)) {
        const uidToMsg = new Map(folderMsgs.map(m => [String(m.uid), m]));
        const { uidMap, succeeded, failed } = await imapManager.bulkMoveMessages(account, folderMsgs.map(m => m.uid), srcFolder, archiveFolder);
        for (const uid of succeeded) {
          const msg = uidToMsg.get(String(uid));
          if (!msg) continue;
          archivedIds.push({ id: msg.id, accountId, folder: archiveFolder, newUid: uidMap.get(Number(uid)) || null });
        }
        for (const uid of failed) console.error(`bulk-archive IMAP uid ${uid}: IMAP move failed`);
      }
    }

    // Update DB: same CTE DELETE+INSERT pattern as bulk-move — except when the
    // destination is Gmail's All Mail, where the message just vanishes from our view
    // (see allMailDestFolders above), so a plain DELETE with no reinsert is correct.
    const byFolder: Record<string, Array<{ id: string; newUid: number | null }>> = {};
    for (const { id, folder, newUid } of archivedIds) {
      (byFolder[folder] = byFolder[folder] || []).push({ id, newUid });
    }
    for (const [archiveFolder, entries] of Object.entries(byFolder)) {
      const allIds  = entries.map(e => e.id);
      if (allMailDestFolders.has(archiveFolder)) {
        await query('DELETE FROM messages WHERE id = ANY($1::uuid[])', [allIds]);
        continue;
      }
      const withUid = entries.filter(e => e.newUid != null);
      await query(`
        WITH deleted AS (
          DELETE FROM messages WHERE id = ANY($1::uuid[]) RETURNING *
        ),
        uid_map(src_id, new_uid) AS (
          SELECT * FROM unnest($2::uuid[], $3::bigint[])
        )
        INSERT INTO messages (${RELOCATE_INSERT_COLS})
        SELECT ${RELOCATE_SELECT_COLS}
        FROM deleted d
        JOIN uid_map u ON d.id = u.src_id
        ON CONFLICT (account_id, uid, folder) DO NOTHING
      `, [allIds, withUid.map(e => e.id), withUid.map(e => e.newUid), archiveFolder]);
    }

    // Non-UIDPLUS archive moves were deleted with no reinsert; pull each affected
    // (account, archive folder) now so they reappear promptly instead of via IDLE.
    const needResync = new Map(); // accountId -> Set<archiveFolder>
    for (const e of archivedIds) {
      if (e.newUid) continue;
      if (allMailDestFolders.has(e.folder)) continue; // no DB row there to keep fresh
      if (!needResync.has(e.accountId)) needResync.set(e.accountId, new Set());
      needResync.get(e.accountId).add(e.folder);
    }
    for (const [acctId, paths] of needResync) {
      const acct = accountsById[acctId];
      if (!acct) continue;
      for (const fp of paths) {
        imapManager.syncFolderOnDemand(acct, fp)
          .catch(err => console.warn('post-archive destination sync failed:', err.message));
      }
    }

    // Adjust cached folder counts: use signed deltas so source and dest share one pass.
    // A Gmail archive is not a move: the row left the folder it was in and either
    // landed under a label it kept (which the helper already wrote) or is gone.
    for (const entry of gmailArchived) {
      adjustFolderCounts(entry.accountId, entry.sourceFolder, -1, entry.wasUnread ? -1 : 0);
    }
    if (archivedIds.length > 0 || graphArchived.length > 0) {
      const idToArchiveDest = new Map([
        ...archivedIds.map(({ id, folder: dest }) => [id, dest] as const),
        ...graphArchived.map(({ id, folder: dest }) => [id, dest] as const),
      ]);
      const folderDeltas: Record<string, { accountId: string; path: string; totalDelta: number; unreadDelta: number }> = {}; // key: `${accountId}:${path}` -> { accountId, path, totalDelta, unreadDelta }
      for (const msg of owned) {
        const dest = idToArchiveDest.get(msg.id);
        if (!dest) continue;
        const wasUnread = !msg.is_read ? 1 : 0;
        const srcKey = `${msg.account_id}:${msg.folder}`;
        if (!folderDeltas[srcKey]) folderDeltas[srcKey] = { accountId: msg.account_id, path: msg.folder, totalDelta: 0, unreadDelta: 0 };
        folderDeltas[srcKey].totalDelta--;
        folderDeltas[srcKey].unreadDelta -= wasUnread;
        if (allMailDestFolders.has(dest)) continue; // All Mail counts aren't tracked
        const dstKey = `${msg.account_id}:${dest}`;
        if (!folderDeltas[dstKey]) folderDeltas[dstKey] = { accountId: msg.account_id, path: dest, totalDelta: 0, unreadDelta: 0 };
        folderDeltas[dstKey].totalDelta++;
        folderDeltas[dstKey].unreadDelta += wasUnread;
      }
      for (const { accountId, path, totalDelta, unreadDelta } of Object.values(folderDeltas)) {
        adjustFolderCounts(accountId, path, totalDelta, unreadDelta);
      }
      // Notify clients viewing each destination folder to refresh silently.
      // One pass over the batch: the old nested filter/find was O(archived × owned).
      const accountByMessageId = new Map(owned.map(message => [message.id, message.account_id]));
      const accountsByDestFolder = new Map<string, Set<string>>();
      for (const entry of archivedIds) {
        if (allMailDestFolders.has(entry.folder)) continue;
        const accountId = accountByMessageId.get(entry.id);
        if (!accountId) continue;
        const accountIds = accountsByDestFolder.get(entry.folder) ?? new Set<string>();
        accountIds.add(accountId);
        accountsByDestFolder.set(entry.folder, accountIds);
      }
      for (const [dest, accountIds] of accountsByDestFolder) {
        for (const accountId of accountIds) {
          imapManager.broadcast({ type: 'folder_updated', folder: dest, accountId }, sessionUserId(req));
        }
      }
    }

    // Refresh GTD section data for any archived thread that still carries a GTD label sibling.
    notifyMailMutation(owned, sessionUserId(req));

    res.json({ ok: true, archived: [...archivedIds.map(a => a.id), ...graphArchived.map(a => a.id), ...gmailArchived.map(a => a.id)], noArchiveFolder });
  } catch (err) {
    console.error('bulk-archive error:', err);
    res.status(500).json({ error: 'Failed to archive messages' });
  } finally {
    for (const g of moveGuards) imapManager._unguardMoveUid(g.accountId, g.folder, g.uid);
  }
});

interface SnoozeThreadRow {
  id: string;
  uid: number;
  account_id: string;
  folder: string;
  message_id: string | null;
  in_reply_to?: string | null;
  thread_references?: string | null;
  is_read?: boolean;
  thread_id?: string | null;
  [key: string]: unknown;
}

// Gather the reply-chain conversation that should be snoozed alongside `msg`.
//
// Snoozing a single message doesn't work on Gmail: Gmail groups the inbox by
// conversation, so moving one message to Snoozed only strips \Inbox from that
// message — its thread siblings keep \Inbox and the whole conversation stays in
// the inbox (#271). MailFlow's own inbox is thread-grouped too. So we snooze the
// entire conversation, but bounded to the RFC 5322 reply chain (Message-ID /
// In-Reply-To / References links) rather than thread_id: thread_id falls back to
// subject grouping and can lump hundreds of unrelated messages together (e.g.
// identical automated-notification emails), which must never be swept into Snoozed.
//
// Returns the messages in `msg`'s source folder reachable from `msg` through
// header links (always including `msg` itself); excludes already-snoozed messages.
export async function gatherSnoozeConversation(msg: SnoozeThreadRow) {
  if (!msg.thread_id) return [msg];

  // Load the whole thread across ALL folders. thread_id is a superset of the true
  // conversation, and the messages that hold a real conversation together — the
  // other party's replies, your own Sent messages, the thread root — frequently
  // live in Sent / All Mail rather than the inbox. They must be present as graph
  // connectors or a genuine thread fragments and only part of it snoozes. The
  // reply-chain walk below filters out the subject-only collisions that thread_id
  // also collects (e.g. identical automated-notification emails).
  const pool = (await query<SnoozeThreadRow>(
    `SELECT id, uid, account_id, folder, message_id, in_reply_to, thread_references, is_read
     FROM messages
     WHERE account_id = $1 AND thread_id = $2 AND message_id IS NOT NULL`,
    [msg.account_id, msg.thread_id]
  )).rows;

  // Ensure the triggering message is present (the query above could miss it on a
  // transient read skew).
  if (!pool.some(r => r.message_id === msg.message_id)) pool.push(msg);

  const refsOf = (r: SnoozeThreadRow) => {
    const ids: string[] = (r.thread_references || '').match(/<[^>]+>/g) || [];
    if (r.in_reply_to) ids.push(r.in_reply_to);
    return ids;
  };

  // Undirected reply-chain graph over the whole thread; take the connected
  // component containing `msg`. Messages with no header link into that component
  // (subject-only collisions) are left out.
  const adj = new Map<string | null, Set<string | null>>();
  const node = (m: string | null) => { let s = adj.get(m); if (!s) { s = new Set<string | null>(); adj.set(m, s); } return s; };
  for (const r of pool) node(r.message_id);
  for (const r of pool) {
    for (const ref of refsOf(r)) {
      if (adj.has(ref)) { node(r.message_id).add(ref); node(ref).add(r.message_id); }
    }
  }
  const seen = new Set([msg.message_id]);
  const queue = [msg.message_id];
  while (queue.length) {
    const cur = queue.shift();
    if (cur === undefined) continue;
    for (const nb of (adj.get(cur) || [])) if (!seen.has(nb)) { seen.add(nb); queue.push(nb); }
  }

  // Snooze only the conversation members in the acted-on message's source folder
  // (the inbox copies — Sent copies carry no \Inbox and shouldn't move), skipping
  // any already snoozed. Already-snoozed messages stay valid graph connectors above.
  const already = new Set(
    (await query(
      'SELECT message_id_header FROM snoozed_messages WHERE account_id = $1 AND message_id_header = ANY($2)',
      [msg.account_id, [...seen]]
    )).rows.map(r => r.message_id_header)
  );
  // Dedupe by Message-ID so a message that somehow has two rows in the source
  // folder isn't moved (and recorded) twice.
  const picked = new Map<string | null, SnoozeThreadRow>();
  for (const r of pool) {
    if (seen.has(r.message_id) && r.folder === msg.folder && !already.has(r.message_id) && !picked.has(r.message_id)) {
      picked.set(r.message_id, r);
    }
  }
  // Return the acted-on message first so the caller can treat a failure moving it
  // as fatal before any sibling has been touched (no partial snooze on error).
  const rest = [...picked.values()].filter(r => r.message_id !== msg.message_id);
  // msg always qualifies (it's the acted-on, not-yet-snoozed message in its own
  // folder); fall back to it directly if the pool row for it was missed.
  const self = picked.get(msg.message_id) || msg;
  return [self, ...rest];
}

// Snooze a message: move it to a Snoozed IMAP folder and record when to restore it
router.post('/messages/:id/snooze', async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) return res.status(400).json({ error: 'Invalid message id' });

  const { until } = req.body;
  if (!until) return res.status(400).json({ error: 'until is required' });

  const untilDate = new Date(until);
  if (isNaN(untilDate.getTime())) return res.status(400).json({ error: 'until must be a valid ISO date' });
  if (untilDate <= new Date()) return res.status(400).json({ error: 'until must be in the future' });
  const maxDate = new Date();
  maxDate.setDate(maxDate.getDate() + 30);
  if (untilDate > maxDate) return res.status(400).json({ error: 'until must be within 30 days' });

  // Ownership check
  const msgResult = await query<ReadMessageRow>(
    `SELECT m.*, a.user_id FROM messages m
     JOIN email_accounts a ON a.id = m.account_id
     WHERE m.id = $1 AND a.user_id = $2`,
    [id, sessionUserId(req)]
  );
  if (!msgResult.rows.length) return res.status(404).json({ error: 'Message not found' });
  const msg = msgResult.rows[0];

  if (!msg.message_id) return res.status(400).json({ error: 'Message has no Message-ID header — cannot snooze' });

  const snoozedFolder = 'Snoozed';

  if (msg.folder === snoozedFolder) {
    return res.status(400).json({ error: 'Message is already in Snoozed folder' });
  }

  // Check if already snoozed
  const existing = await query<{ id: string }>(
    'SELECT id FROM snoozed_messages WHERE account_id = $1 AND message_id_header = $2',
    [msg.account_id, msg.message_id]
  );
  if (existing.rows.length) return res.status(400).json({ error: 'Message is already snoozed' });

  const accountResult = await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id = $1', [msg.account_id]);
  const account = accountResult.rows[0];

  // Snooze the whole reply-chain conversation, not just this message (see
  // gatherSnoozeConversation for why Gmail requires this and why it's bounded
  // to the header reply chain rather than thread_id).
  const convo = await gatherSnoozeConversation(msg);

  try {
    const ensured = await ensureSnoozedFolder(sessionUserId(req), account, snoozedFolder);
    if (!ensured.ok) {
      console.error(`Snooze could not prepare the ${snoozedFolder} folder:`, ensured.error);
      return res.status(502).json({ error: ensured.error });
    }
  } catch (caught) {
    const err = toAppError(caught);
    console.error(`Snooze ensureFolder failed for message ${id}:`, err.message);
    return res.status(500).json({ error: 'Failed to move message to Snoozed folder' });
  }

  for (const tm of convo) {
    if (account.mail_transport === 'microsoft_graph') {
      // The shared move re-homes the row onto the identity Graph returns, so the
      // snooze record's original folder and the counts below are the only local
      // bookkeeping left to do here.
      const moved = await moveMessagesOverGraph({
        userId: sessionUserId(req), accountId: account.id, account, messages: [tm], destinationPath: snoozedFolder,
      });
      if (moved.movedIds.length === 0) {
        console.error(`Snooze Graph move did not confirm for message ${tm.id}`);
        if (tm.id === msg.id) return res.status(502).json({ error: 'Failed to move message to Snoozed folder' });
        continue;
      }
    } else if (account.mail_transport === 'gmail_api') {
      // As for Graph: the move helper owns the label change and re-homes the row, so
      // only the snooze record's own bookkeeping and the counts are left here.
      const moved = await moveMessagesOverGmail({
        userId: sessionUserId(req), accountId: account.id, account, messages: [tm], destinationPath: snoozedFolder,
      });
      if (moved.movedIds.length === 0) {
        console.error(`Snooze Gmail move did not confirm for message ${tm.id}`);
        if (tm.id === msg.id) return res.status(502).json({ error: 'Failed to move message to Snoozed folder' });
        continue;
      }
    } else {
      imapManager._guardMoveUid(tm.account_id, tm.folder, tm.uid);
      try {
        let snoozedUid;
        try {
          snoozedUid = await imapManager.moveMessage(account, tm.uid, tm.folder, snoozedFolder);
        } catch (caught) {
          const err = toAppError(caught);
          console.error(`Snooze IMAP move failed for message ${tm.id}:`, err.message);
          // The message the user acted on must succeed; a failed sibling is logged
          // and skipped so the rest of the conversation still snoozes.
          if (tm.id === msg.id) return res.status(500).json({ error: 'Failed to move message to Snoozed folder' });
          continue;
        }
        if (snoozedUid != null) {
          await query('UPDATE messages SET folder = $1, uid = $2 WHERE id = $3', [snoozedFolder, snoozedUid, tm.id]);
        } else {
          imapManager._guardMoveUid(tm.account_id, snoozedFolder, tm.uid);
          await query('UPDATE messages SET folder = $1 WHERE id = $2', [snoozedFolder, tm.id]);
          setTimeout(() => imapManager._unguardMoveUid(tm.account_id, snoozedFolder, tm.uid), 10_000);
        }
      } finally {
        imapManager._unguardMoveUid(tm.account_id, tm.folder, tm.uid);
      }
    }

    // Shared: the snooze record and the cached counts, on either transport.
    await query(
      `INSERT INTO snoozed_messages (user_id, account_id, message_id_header, original_folder, snooze_until, snoozed_folder)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [sessionUserId(req), tm.account_id, tm.message_id, tm.folder, untilDate.toISOString(), snoozedFolder]
    );

    adjustFolderCounts(tm.account_id, tm.folder, -1, tm.is_read ? 0 : -1);
    adjustFolderCounts(tm.account_id, snoozedFolder, 1, tm.is_read ? 0 : 1);
  }

  // Refresh GTD section data if the snoozed conversation carries a GTD label (its in_inbox flips).
  notifyMailMutation(convo, sessionUserId(req));

  res.json({ ok: true });
});

// Delete (move to trash; drafts are permanently deleted)
router.delete('/messages/:id', async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) return res.status(400).json({ error: 'Invalid message id' });

  const result = await query<ReadMessageRow>(`
    SELECT m.*, a.user_id FROM messages m
    JOIN email_accounts a ON m.account_id = a.id
    WHERE m.id = $1 AND a.user_id = $2
  `, [id, sessionUserId(req)]);

  if (!result.rows.length) return res.status(404).json({ error: 'Message not found' });
  const message = result.rows[0];

  const accountResult = await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id = $1', [message.account_id]);
  const account = accountResult.rows[0];
  const wasUnread = !message.is_read ? 1 : 0;

  // Drafts bypass Trash and are permanently deleted (consistent with all major email clients).
  const allDraftsPaths = await resolveAllDraftsPaths(message.account_id, account.folder_mappings);
  const isDraft = allDraftsPaths.has(message.folder);

  // A native account deletes through its provider, and the strategy that decides
  // between Trash and a permanent removal is the same one the IMAP path uses —
  // read from the same `special_use` values the folder discovery wrote.
  if (account.mail_transport === 'microsoft_graph') {
    const trashPath = await resolveTrashFolder(message.account_id, account.folder_mappings);
    const allTrashPaths = await resolveAllTrashPaths(message.account_id, account.folder_mappings);
    const strategy = getDeleteStrategy(message.folder, trashPath, allTrashPaths);
    const permanent = isDraft || strategy.action === 'expunge';
    if (!permanent && (!trashPath || strategy.action === 'no_trash')) {
      return res.status(422).json({ error: 'No Trash folder configured for this account' });
    }

    const outcome = await deleteMessageOverGraph({
      userId: sessionUserId(req),
      account,
      message,
      destinationPath: permanent ? null : trashPath,
    });
    if (!outcome.ok) return res.status(outcome.status).json({ error: outcome.error, ...(outcome.code ? { code: outcome.code } : {}) });

    if (outcome.moved && trashPath) {
      // The shared Graph mover already committed identity and folder atomically.
      adjustFolderCounts(message.account_id, message.folder, -1, -wasUnread);
      adjustFolderCounts(message.account_id, trashPath, 1, wasUnread);
    } else {
      await query('DELETE FROM messages WHERE id = $1', [id]);
      adjustFolderCounts(message.account_id, message.folder, -1, -wasUnread);
    }
    imapManager.broadcast({ type: 'folder_updated', folder: message.folder, accountId: message.account_id }, sessionUserId(req));
    notifyMailMutation([message], sessionUserId(req));
    // `providerGone`: the row was dropped because the provider no longer has the message.
    return res.json({ ok: true, ...('providerGone' in outcome && outcome.providerGone ? { providerGone: true } : {}) });
  }

  if (account.mail_transport === 'gmail_api') {
    const trashPath = await resolveTrashFolder(message.account_id, account.folder_mappings);
    const allTrashPaths = await resolveAllTrashPaths(message.account_id, account.folder_mappings);
    const strategy = getDeleteStrategy(message.folder, trashPath, allTrashPaths);
    const permanent = isDraft || strategy.action === 'expunge';
    if (!permanent && (!trashPath || strategy.action === 'no_trash')) {
      return res.status(422).json({ error: 'No Trash folder configured for this account' });
    }

    const outcome = await deleteMessageOverGmail({
      userId: sessionUserId(req),
      account,
      message,
      destinationPath: permanent ? null : trashPath,
    });
    if (!outcome.ok) return res.status(outcome.status).json({ error: outcome.error, ...(outcome.code ? { code: outcome.code } : {}) });

    if (outcome.moved && trashPath) {
      // A Gmail move keeps the message's identity — the helper already re-homed the
      // row's folder and stored labels — so only the counts move with it.
      adjustFolderCounts(message.account_id, message.folder, -1, -wasUnread);
      adjustFolderCounts(message.account_id, trashPath, 1, wasUnread);
    } else {
      await query('DELETE FROM messages WHERE id = $1', [id]);
      adjustFolderCounts(message.account_id, message.folder, -1, -wasUnread);
    }
    imapManager.broadcast({ type: 'folder_updated', folder: message.folder, accountId: message.account_id }, sessionUserId(req));
    notifyMailMutation([message], sessionUserId(req));
    // `providerGone`: the row was dropped because the provider no longer has the message.
    return res.json({ ok: true, ...('providerGone' in outcome && outcome.providerGone ? { providerGone: true } : {}) });
  }

  if (isDraft) {
    try {
      await imapManager.permanentDeleteMessage(account, message.uid, message.folder);
    } catch (caught) {
      const err = toAppError(caught);
      console.error('IMAP permanent delete (draft) failed:', err.message);
      return res.status(500).json({ error: 'Failed to delete draft' });
    }
    await query('DELETE FROM messages WHERE id = $1', [id]);
    adjustFolderCounts(message.account_id, message.folder, -1, -wasUnread);
    imapManager.broadcast({ type: 'folder_updated', folder: message.folder, accountId: message.account_id }, sessionUserId(req));
    return res.json({ ok: true });
  }

  const trashPath = await resolveTrashFolder(message.account_id, account.folder_mappings);
  const allTrashPaths = await resolveAllTrashPaths(message.account_id, account.folder_mappings);
  const strategy = getDeleteStrategy(message.folder, trashPath, allTrashPaths);

  if (!trashPath || strategy.action === 'no_trash') {
    return res.status(422).json({ error: 'No Trash folder configured for this account' });
  }

  if (strategy.action === 'move') {
    // Guard the source UID before the IMAP move so reconcileDeletes cannot delete
    // the DB row if an EXPUNGE arrives while the move is in flight.
    imapManager._guardMoveUid(message.account_id, message.folder, message.uid);
    let newUid;
    try {
      try {
        newUid = await imapManager.moveMessage(account, message.uid, message.folder, trashPath);
      } catch (caught) {
        const err = toAppError(caught);
        console.error('IMAP move to trash failed:', err.message);
        return res.status(500).json({ error: 'Failed to delete message' });
      }
      if (newUid != null) {
        // Delete any stale row the sync may have already inserted at the destination,
        // then update the source row in place to avoid a unique-constraint violation.
        await query('DELETE FROM messages WHERE account_id = $1 AND uid = $2 AND folder = $3 AND id != $4',
          [message.account_id, newUid, trashPath, id]);
        await query('UPDATE messages SET folder = $1, uid = $2 WHERE id = $3', [trashPath, newUid, id]);
      } else {
        // Non-UIDPLUS: DB holds the stale source UID at the destination. Guard it so
        // reconcileDeletes does not treat it as an orphan before the next sync corrects it.
        imapManager._guardMoveUid(message.account_id, trashPath, message.uid);
        await query('UPDATE messages SET folder = $1 WHERE id = $2', [trashPath, id]);
        setTimeout(() => imapManager._unguardMoveUid(message.account_id, trashPath, message.uid), 10_000);
      }
    } finally {
      imapManager._unguardMoveUid(message.account_id, message.folder, message.uid);
    }
    adjustFolderCounts(message.account_id, message.folder, -1, -wasUnread);
    adjustFolderCounts(message.account_id, trashPath, 1, wasUnread);
  } else {
    // strategy.action === 'expunge': message is already in Trash — permanently delete.
    try {
      await imapManager.permanentDeleteMessage(account, message.uid, message.folder);
    } catch (caught) {
      const err = toAppError(caught);
      console.error('IMAP permanent delete failed:', err.message);
      return res.status(500).json({ error: 'Failed to delete message' });
    }
    await query('DELETE FROM messages WHERE id = $1', [id]);
    adjustFolderCounts(message.account_id, message.folder, -1, -wasUnread);
  }
  imapManager.broadcast({ type: 'folder_updated', folder: message.folder, accountId: message.account_id }, sessionUserId(req));
  // Refresh GTD section data if this thread still carries a GTD label sibling (same staleness the
  // bulk-delete route addresses, reached via the single-message delete button).
  notifyMailMutation([message], sessionUserId(req));
  res.json({ ok: true });
});

// ── Antispam (v0.1) ─────────────────────────────────────────────────────────
// Manual "Mark as Spam" / "Mark as Not Spam" endpoints.
// They move the message to the account's spam folder (or back to INBOX for
// ham) via IMAP, persist the user override in messages.spam_user_override,
// and log the decision to spam_training_log so future releases can train
// per-user models on it.
//
// No automatic classification runs here — that ships in v0.2 (ML) and v0.3 (SA).

// Helper: move a single message to a destination folder, update DB, log to
// training_log, and broadcast folder_updated. Shared between /spam and /ham.
function senderDomainOf(fromEmail: unknown): string | null {
  if (typeof fromEmail !== 'string') return null;
  const at = fromEmail.lastIndexOf('@');
  if (at < 0) return null;
  const domain = fromEmail.slice(at + 1).toLowerCase();
  return domain || null;
}

// Compute mark-time training features (Solution C): the retrain path reads
// spam_training_log only and never JOINs back to messages, so emptying Junk
// cannot silently drop training records. Pure function over an already-loaded
// message row — no DB access, so it can run before the INSERT.
function extractSpamTrainingFeatures(row: {
  subject?: string | null; body_text?: string | null; body_html?: string | null;
  from_email?: string | null; reply_to?: unknown; attachments?: unknown;
}): {
  tokenCounts: Record<string, number>;
  flagFeatures: ReturnType<typeof extractFlagFeatures>;
  senderDomain: string | null;
  attachmentTypes: string[] | null;
  trainMessage: Parameters<typeof recordManualFeedback>[0]['trainMessage'];
} {
  const attachments = Array.isArray(row.attachments) ? row.attachments : [];
  const msg = {
    subject: row.subject ?? '',
    body: row.body_text ?? '',
    bodyHtml: row.body_html ?? '',
    from: typeof row.from_email === 'string' && row.from_email ? `<${row.from_email}>` : null,
    replyTo: typeof row.reply_to === 'string' ? row.reply_to : null,
    attachments: attachments.filter((a): a is { filename?: string | null; name?: string | null; contentType?: string | null; type?: string | null } =>
      a !== null && typeof a === 'object'),
    headers: [],
  };
  const tokens = tokenize(msg);
  const tokenCounts: Record<string, number> = {};
  for (const token of tokens) tokenCounts[token] = (tokenCounts[token] ?? 0) + 1;
  const flagFeatures = extractFlagFeatures(msg);
  const attachmentTypes = msg.attachments.map(a => {
    const filename = a.filename ?? a.name;
    if (typeof filename === 'string' && filename.includes('.')) {
      return filename.slice(filename.lastIndexOf('.') + 1).toLowerCase();
    }
    return null;
  }).filter((ext): ext is string => ext !== null);
  return {
    tokenCounts, flagFeatures,
    senderDomain: senderDomainOf(row.from_email),
    attachmentTypes: attachmentTypes.length ? attachmentTypes : null,
    trainMessage: msg,
  };
}

// Manual feedback persistence: the training_log INSERT and the incremental
// model update run atomically inside one per-user serializer hold (see
// recordManualFeedback), so two concurrent mark-spam clicks on the same mail
// cannot both mint a distinct usable sample. Awaited — not fire-and-forget —
// so the HTTP response reflects the persisted decision; a failure here fails
// the request loudly instead of silently dropping training data.
async function recordSpamFeedback(input: Parameters<typeof recordManualFeedback>[0]): Promise<void> {
  await recordManualFeedback(input);
}

/**
 * Collects training rows instead of writing them one by one. A bulk spam/ham
 * action passes one so every decision lands in a single training transaction;
 * the single-message routes leave it undefined and keep their awaited write.
 */
type SpamTrainingSink = (input: Parameters<typeof recordManualFeedback>[0]) => void;

async function moveForSpamLabel(messageId: string, userId: string, destinationFolder: string, label: string, trainingSink?: SpamTrainingSink) {
  const result = await query<ReadMessageRow>(`
    SELECT m.*, a.user_id, a.folder_mappings FROM messages m
    JOIN email_accounts a ON m.account_id = a.id
    WHERE m.id = $1 AND a.user_id = $2
  `, [messageId, userId]);

  if (!result.rows.length) return { ok: false, status: 404, error: 'Message not found' };
  const message = result.rows[0];

  // No-op: message already in the destination folder.
  if (message.folder === destinationFolder) {
    // Still record the full training row (features included) and train the
    // model, so re-confirming a verdict actually reinforces it.
    const features = extractSpamTrainingFeatures(message);
    const feedback = {
      userId, accountId: message.account_id, messageIdHeader: message.message_id,
      messageUid: message.uid, folder: message.folder, label: label as 'spam' | 'ham',
      subject: message.subject ?? null, bodyText: message.body_text ?? null, bodyHtml: message.body_html ?? null,
      tokenCounts: features.tokenCounts, flagFeatures: features.flagFeatures,
      senderDomain: features.senderDomain, attachmentTypes: features.attachmentTypes,
      trainMessage: features.trainMessage,
    };
    if (trainingSink) trainingSink(feedback); else await recordSpamFeedback(feedback);
    await query(
      `UPDATE messages SET spam_user_override = $1, spam_verdict = $1, spam_analyzed_at = NOW() WHERE id = $2`,
      [label, messageId]
    );
    return { ok: true, status: 200, body: { ok: true, alreadyInFolder: true, folder: destinationFolder } };
  }

  const accountResult = await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id = $1', [message.account_id]);
  const account = accountResult.rows[0];

  // A native account moves through its provider and re-homes the row itself, so the
  // IMAP branch below — with its UID guards and its two UIDPLUS cases — is skipped
  // entirely. Everything after the move is shared: the training record, the
  // auto-persisted spam mapping, the counts, the broadcast and the GTD refresh.
  // Assigned by whichever branch runs; there is no useful default.
  let newUid: number | string | null;
  if (account.mail_transport === 'microsoft_graph') {
    const move = await moveMessagesOverGraph({
      userId, accountId: account.id, account, messages: [message], destinationPath: destinationFolder,
    });
    if (move.failures.some(failure => failure.code === 'RESOURCE_NOT_FOUND')) {
      // A ghost row: the provider no longer has this message, so no move can be confirmed
      // and no verdict can be trained. Delete the stale row instead of answering with an
      // error the user cannot act on — this is exactly the "cannot be marked as spam"
      // deadlock a ghost otherwise creates.
      await query('DELETE FROM messages WHERE id = $1', [message.id]);
      adjustFolderCounts(account.id, message.folder, -1, !message.is_read ? -1 : 0);
      imapManager.broadcast({ type: 'folder_updated', folder: message.folder, accountId: account.id }, userId);
      notifyMailMutation([message], userId);
      return { ok: true, status: 200, body: { ok: true, providerGone: true, folder: destinationFolder } };
    }
    if (move.movedIds.length === 0) {
      // The message stays where the user can see it; the verdict is not recorded,
      // because a training row for a move that did not happen would be a lie.
      return { ok: false, status: 502, error: 'Microsoft Graph did not confirm the move' };
    }
    const canonicalMessageId = move.movedIds[0]!;
    newUid = move.newUids[canonicalMessageId] ?? null;
    // The move re-homed the row; the user's verdict is recorded separately, exactly
    // as the IMAP branch records it alongside its own folder/uid update.
    await query(
      `UPDATE messages SET spam_user_override = $1, spam_verdict = $1, spam_analyzed_at = NOW() WHERE id = $2`,
      [label, canonicalMessageId]
    );
  } else if (account.mail_transport === 'gmail_api') {
    const move = await moveMessagesOverGmail({
      userId, accountId: account.id, account, messages: [message], destinationPath: destinationFolder,
    });
    if (move.failures.some(failure => failure.code === 'RESOURCE_NOT_FOUND')) {
      // A ghost row: the provider no longer has this message, so no move can be confirmed
      // and no verdict can be trained. Delete the stale row instead of answering with an
      // error the user cannot act on.
      await query('DELETE FROM messages WHERE id = $1', [message.id]);
      adjustFolderCounts(account.id, message.folder, -1, !message.is_read ? -1 : 0);
      imapManager.broadcast({ type: 'folder_updated', folder: message.folder, accountId: account.id }, userId);
      notifyMailMutation([message], userId);
      return { ok: true, status: 200, body: { ok: true, providerGone: true, folder: destinationFolder } };
    }
    if (move.movedIds.length === 0) {
      // The message stays where the user can see it; the verdict is not recorded,
      // because a training row for a move that did not happen would be a lie.
      return { ok: false, status: 502, error: 'Gmail did not confirm the move' };
    }
    // Gmail keeps the message's identity across a label change, so there is no new
    // UID to adopt; the helper already re-homed the row's folder and stored labels.
    newUid = null;
    await query(
      `UPDATE messages SET spam_user_override = $1, spam_verdict = $1, spam_analyzed_at = NOW() WHERE id = $2`,
      [label, messageId]
    );
  } else {
    // Guard the source UID before the IMAP move so reconcileDeletes cannot
    // delete the DB row if an EXPUNGE arrives while the move is in flight.
    imapManager._guardMoveUid(account.id, message.folder, message.uid);
    try {
      try {
        newUid = await imapManager.moveMessage(account, message.uid, message.folder, destinationFolder);
      } catch (caught) {
        const err = toAppError(caught);
        console.error(`IMAP move for /${label} failed:`, err.message);
        return { ok: false, status: 502, error: `IMAP move failed: ${err.message}` };
      }
      if (newUid != null) {
        await query('DELETE FROM messages WHERE account_id = $1 AND uid = $2 AND folder = $3 AND id != $4',
          [account.id, newUid, destinationFolder, messageId]);
        await query(
          `UPDATE messages SET folder = $1, uid = $2,
              spam_user_override = $3, spam_verdict = $3, spam_analyzed_at = NOW()
           WHERE id = $4`,
          [destinationFolder, newUid, label, messageId]
        );
      } else {
        // Non-UIDPLUS server: DB holds the stale source UID at the destination.
        imapManager._guardMoveUid(account.id, destinationFolder, message.uid);
        await query(
          `UPDATE messages SET folder = $1,
              spam_user_override = $2, spam_verdict = $2, spam_analyzed_at = NOW()
           WHERE id = $3`,
          [destinationFolder, label, messageId]
        );
        setTimeout(() => imapManager._unguardMoveUid(account.id, destinationFolder, message.uid), 10_000);
      }
    } finally {
      imapManager._unguardMoveUid(account.id, message.folder, message.uid);
    }
  }

  // Adjust cached folder counts.
  const wasUnread = !message.is_read ? 1 : 0;
  adjustFolderCounts(account.id, message.folder, -1, -wasUnread);
  adjustFolderCounts(account.id, destinationFolder, 1, wasUnread);

  // Training log + incremental model update in ONE serialized step (see
  // recordSpamFeedback): the retrain path reads this row only and never JOINs
  // back to messages. Record the UID that now lives in the destination folder:
  // on a UIDPLUS move the row was re-keyed to newUid above, so message.uid
  // (the pre-move source UID) would no longer match the messages row.
  // Non-UIDPLUS servers keep the source UID at the destination, so newUid is
  // null there and we fall back to it.
  const trainingFeatures = extractSpamTrainingFeatures(message);
  const trainingLabel: 'spam' | 'ham' = label === 'spam' ? 'spam' : 'ham';
  const feedback = {
    userId, accountId: account.id, messageIdHeader: message.message_id,
    messageUid: newUid ?? message.uid, folder: destinationFolder, label: trainingLabel,
    subject: message.subject ?? null, bodyText: message.body_text ?? null, bodyHtml: message.body_html ?? null,
    tokenCounts: trainingFeatures.tokenCounts, flagFeatures: trainingFeatures.flagFeatures,
    senderDomain: trainingFeatures.senderDomain, attachmentTypes: trainingFeatures.attachmentTypes,
    trainMessage: trainingFeatures.trainMessage,
  };
  if (trainingSink) trainingSink(feedback); else await recordSpamFeedback(feedback);

  // If folder_mappings.spam is not yet configured, learn from the discovered folder.
  if (label === 'spam' && !account.folder_mappings?.spam) {
    await query(
      `UPDATE email_accounts SET folder_mappings = folder_mappings || jsonb_build_object('spam', $1::text)
       WHERE id = $2 AND NOT (folder_mappings ? 'spam')`,
      [destinationFolder, account.id]
    ).catch(err => console.warn('Failed to auto-persist folder_mappings.spam:', err.message));
  }

  imapManager.broadcast({ type: 'folder_updated', folder: message.folder, accountId: account.id }, userId);
  imapManager.broadcast(
    { type: 'folder_updated', folder: destinationFolder, accountId: account.id },
    userId
  );

  // Refresh GTD section data if the (un)spammed message's thread carries a GTD label. Covers both
  // /spam and /ham, which share this mover. The already-in-folder no-op path above returns
  // early without a move, so GTD section data is untouched there.
  notifyMailMutation([message], userId);

  return { ok: true, status: 200, body: { ok: true, folder: destinationFolder, newUid: newUid || null } };
}

// POST /api/mail/messages/:id/spam
// Moves the message to the account's spam/junk folder and records the user
// override as spam. Coexists with the future ML/SA auto-classification:
// spam_user_override always wins over auto verdicts.
router.post('/messages/:id/spam', async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) return res.status(400).json({ error: 'Invalid message id' });

  const lookup = await query<{ account_id: string; folder_mappings?: FolderMappings | null }>(`
    SELECT m.account_id, a.folder_mappings FROM messages m
    JOIN email_accounts a ON m.account_id = a.id
    WHERE m.id = $1 AND a.user_id = $2
  `, [id, sessionUserId(req)]);

  if (!lookup.rows.length) return res.status(404).json({ error: 'Message not found' });
  const spamFolder = await resolveSpamFolder(lookup.rows[0].account_id, lookup.rows[0].folder_mappings);
  if (!spamFolder) return res.status(422).json({ error: 'No spam folder configured for this account' });

  const result = await moveForSpamLabel(id, sessionUserId(req), spamFolder, 'spam');
  if (!result.ok) return res.status(result.status).json({ error: result.error });
  res.json(result.body);
});

// GET /api/mail/category-counts
// Returns unread message counts per category for the INBOX. Used by the
// category tab bar to show unread badges. Scoped to the user; optionally
// filtered to a single account via ?accountId=.
router.get('/category-counts', async (req, res) => {
  const accountId = queryString(req.query.accountId);
  if (accountId && !UUID_RE.test(accountId)) {
    return res.status(400).json({ error: 'Invalid account id' });
  }

  const accountsResult = await query<UnifiedInboxAccount>(
    'SELECT id, include_in_unified_inbox FROM email_accounts WHERE user_id = $1 AND enabled = true',
    [sessionUserId(req)]
  );
  const { accountIds: scopedIds } = resolveAccountScope(accountsResult.rows, accountId);
  if (!scopedIds.length) return res.json({ counts: {} });

  // One entry per resolved account set: the same user's unified view and a
  // single-account view must never share a cached value. Short TTL plus
  // invalidation on read/category/new-mail keeps it honest; messages stays the
  // source of truth on a miss.
  const cacheScope = `category-counts:${[...scopedIds].sort().join(',')}`;
  const counts = await cachedMailCount(sessionUserId(req), cacheScope, async () => {
    const result = await query<{ category: string; unread_count: number }>(`
      SELECT COALESCE(m.category, 'primary') AS category,
             COUNT(*)::int AS unread_count
      FROM messages m
      WHERE m.account_id = ANY($1)
        AND m.is_read = false
        AND ${messageFolderMembershipSetSql({ accountIdsParam: 1 })}
        AND m.is_deleted = false AND m.is_archived = false
        AND ${visiblePhysicalMessageSql} AND ${populatedMessageSql}
      GROUP BY COALESCE(m.category, 'primary')
    `, [scopedIds]);

    const byCategory: Record<string, number> = {};
    for (const row of result.rows) {
      byCategory[row.category] = row.unread_count;
    }
    return byCategory;
  });

  res.set('Cache-Control', 'no-store');
  res.json({ counts });
});

// PATCH /api/mail/messages/:id/category
// Manually override the computed category for a single message.
router.patch('/messages/:id/category', async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) return res.status(400).json({ error: 'Invalid message id' });

  const { category } = req.body;
  const VALID_CATEGORIES = new Set(['primary', 'newsletter', 'promotion', 'automated', 'social']);
  if (!VALID_CATEGORIES.has(category)) {
    return res.status(400).json({ error: 'Invalid category' });
  }

  const result = await query(
    `UPDATE messages SET category = $1
     FROM email_accounts a
     WHERE messages.id = $2
       AND messages.account_id = a.id
       AND a.user_id = $3
     RETURNING messages.id`,
    [category === 'primary' ? null : category, id, sessionUserId(req)]
  );
  if (!result.rows.length) return res.status(404).json({ error: 'Message not found' });
  invalidateMailCounts(sessionUserId(req));
  res.json({ ok: true, category });
});

// POST /api/mail/messages/:id/unsubscribe
// Processes a one-click unsubscribe (RFC 8058) or returns parsed
// unsubscribe options for the frontend to handle (URL open, mailto compose).
router.post('/messages/:id/unsubscribe', async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) return res.status(400).json({ error: 'Invalid message id' });

  const result = await query<{
    list_unsubscribe?: string | null;
    list_unsubscribe_post?: string | null;
    unsubscribed_at?: Date | null;
  }>(`
    SELECT m.list_unsubscribe, m.list_unsubscribe_post, m.unsubscribed_at
    FROM messages m
    JOIN email_accounts a ON m.account_id = a.id
    WHERE m.id = $1 AND a.user_id = $2 AND m.is_deleted = false
  `, [id, sessionUserId(req)]);

  if (!result.rows.length) return res.status(404).json({ error: 'Message not found' });
  const { list_unsubscribe: rawUnsub, list_unsubscribe_post: rawUnsubPost, unsubscribed_at: unsubscribedAt } = result.rows[0];
  if (!rawUnsub) return res.status(400).json({ error: 'No unsubscribe header' });
  const list_unsubscribe = decodeMimeWords(rawUnsub);
  const list_unsubscribe_post = rawUnsubPost ? decodeMimeWords(rawUnsubPost) : rawUnsubPost;

  // Parse angle-bracket-wrapped URLs/mailtos from the header value.
  // e.g. "<https://example.com/unsub>, <mailto:list@example.com?subject=unsubscribe>"
  const refs = [...list_unsubscribe.matchAll(/<([^>]+)>/g)].map(m => m[1].trim());
  const httpsUrl = refs.find(r => /^https:\/\//i.test(r));
  const mailtoUrl = refs.find(r => /^mailto:/i.test(r));
  const isOneClick = /List-Unsubscribe=One-Click/i.test(list_unsubscribe_post || '');

  // A URL or mailto merely offers an action to the user. It is not evidence that
  // the provider accepted it, so it never changes unsubscribed_at.
  if (!isOneClick || !httpsUrl) {
    return res.json({ ok: true, state: 'offered', type: httpsUrl ? 'url' : 'mailto', url: httpsUrl || null, mailto: mailtoUrl || null });
  }
  if (unsubscribedAt) return res.json({ ok: true, state: 'confirmed', type: 'one-click', replayed: true });

  let parsed: URL;
  try { parsed = new URL(httpsUrl); } catch {
    return res.status(400).json({ error: 'Invalid unsubscribe URL' });
  }
  const hostErr = await validateHost(parsed.hostname);
  if (hostErr) return res.status(400).json({ error: 'Unsubscribe URL not allowed' });

  // Claim before the external side effect. A crash or transport failure leaves a
  // durable unresolved record, rather than authorising a second POST blindly.
  const claimed = await query<{ state: 'pending' | 'confirmed' | 'uncertain' }>(`
    INSERT INTO message_unsubscribe_attempts (message_id, state)
    VALUES ($1, 'pending')
    ON CONFLICT (message_id) DO NOTHING
    RETURNING state
  `, [id]);
  if (!claimed.rows.length) {
    const existing = await query<{ state: 'pending' | 'confirmed' | 'uncertain' }>(
      'SELECT state FROM message_unsubscribe_attempts WHERE message_id = $1', [id],
    );
    const state = existing.rows[0]?.state;
    if (state === 'confirmed') return res.json({ ok: true, state: 'confirmed', type: 'one-click', replayed: true });
    return res.status(409).json({
      error: 'The result of this unsubscribe is not confirmed. It will not be submitted again automatically.',
      code: 'UNSUBSCRIBE_OUTCOME_UNKNOWN',
    });
  }

  try {
    // Do not follow redirects: a 3xx only proves the endpoint received the POST,
    // not that RFC 8058 completed at the redirect target.
    const unsub = await safeFetch(httpsUrl, {
      method: 'POST', redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'Inboxora/4.0.0' },
      body: 'List-Unsubscribe=One-Click', signal: AbortSignal.timeout(10000),
    });
    if (!unsub.ok) {
      await query("UPDATE message_unsubscribe_attempts SET state = 'uncertain', updated_at = NOW() WHERE message_id = $1 AND state = 'pending'", [id]);
      // Never log the URL: unsubscribe links commonly embed recipient tokens.
      console.warn('One-click unsubscribe did not confirm success', { status: unsub.status });
      return res.status(502).json({ error: 'The unsubscribe provider did not confirm the request.', code: 'UNSUBSCRIBE_OUTCOME_UNKNOWN' });
    }
    // Write the user-visible confirmation first: if the process stops between these
    // statements, a replay still observes the confirmed provider result.
    await query('UPDATE messages SET unsubscribed_at = NOW() WHERE id = $1', [id]);
    await query("UPDATE message_unsubscribe_attempts SET state = 'confirmed', confirmed_at = NOW(), updated_at = NOW() WHERE message_id = $1 AND state = 'pending'", [id]);
    return res.json({ ok: true, state: 'confirmed', type: 'one-click' });
  } catch {
    await query("UPDATE message_unsubscribe_attempts SET state = 'uncertain', updated_at = NOW() WHERE message_id = $1 AND state = 'pending'", [id]).catch(() => {});
    // The URL and upstream error can carry a recipient-specific token; do not log either.
    console.warn('One-click unsubscribe transport failed; outcome is uncertain');
    return res.status(502).json({ error: 'The unsubscribe provider did not confirm the request.', code: 'UNSUBSCRIBE_OUTCOME_UNKNOWN' });
  }
});

// POST /api/mail/messages/:id/ham
// Moves a message back from the spam folder to INBOX and records the override
// as ham (not spam). Only meaningful when the message is currently in a
// spam-like folder; returns 400 otherwise.
router.post('/messages/:id/ham', async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) return res.status(400).json({ error: 'Invalid message id' });

  const lookup = await query<{ id: string; account_id: string; folder: string; folder_mappings?: FolderMappings | null }>(`
    SELECT m.account_id, m.folder, a.folder_mappings FROM messages m
    JOIN email_accounts a ON m.account_id = a.id
    WHERE m.id = $1 AND a.user_id = $2
  `, [id, sessionUserId(req)]);

  if (!lookup.rows.length) return res.status(404).json({ error: 'Message not found' });
  const allSpam = await resolveAllSpamPaths(lookup.rows[0].account_id, lookup.rows[0].folder_mappings);
  if (!allSpam.has(lookup.rows[0].folder)) {
    return res.status(400).json({ error: 'Message is not in the spam folder' });
  }

  // Resolve inbox folder per account — Gmail, Exchange and others may not use
  // the literal 'INBOX' (e.g. 'Inbox' on Dovecot, 'Posteingang', etc.).
  // Same pattern as folder_mappings.sent / .drafts in send.js and draft.js.
  const inboxFolder = lookup.rows[0].folder_mappings?.inbox || 'INBOX';
  const result = await moveForSpamLabel(id, sessionUserId(req), inboxFolder, 'ham');
  if (!result.ok) return res.status(result.status).json({ error: result.error });
  res.json(result.body);
});

// POST /api/mail/messages/bulk-spam and /bulk-ham
//
// One request for a whole selection. The moves keep bounded concurrency, but
// every training row is collected and committed in ONE transaction: the old
// fan-out took the per-user model serializer once per message, so a 200-message
// selection paid 200 serialized transactions after 200 HTTP requests.
const BULK_SPAM_CONCURRENCY = 3;
for (const [path, label] of [['/messages/bulk-spam', 'spam'], ['/messages/bulk-ham', 'ham']] as const) {
  router.post(path, async (req, res) => {
    const { ids } = req.body as { ids?: unknown };
    if (!Array.isArray(ids) || !ids.length || ids.length > 500 || !areValidUUIDs(ids)) {
      return res.status(400).json({ error: '1–500 valid message IDs required' });
    }
    const userId = sessionUserId(req);
    const uniqueIds = [...new Set(ids as string[])];
    const rows = (await query<{ id: string; account_id: string; folder_mappings?: FolderMappings | null }>(
      `SELECT m.id, m.account_id, a.folder_mappings FROM messages m
         JOIN email_accounts a ON a.id = m.account_id
        WHERE m.id = ANY($1::uuid[]) AND a.user_id = $2`,
      [uniqueIds, userId],
    )).rows;
    const byId = new Map(rows.map(row => [row.id, row]));
    const failed: Array<{ id: string; error: string }> = [];
    const destinations = new Map<string, string>();
    const destinationByAccount = new Map<string, string | null>();
    for (const id of uniqueIds) {
      const row = byId.get(id);
      if (!row) { failed.push({ id, error: 'Message not found' }); continue; }
      let destination = destinationByAccount.get(row.account_id);
      if (destination === undefined) {
        destination = label === 'spam'
          ? await resolveSpamFolder(row.account_id, row.folder_mappings)
          : (row.folder_mappings?.inbox || 'INBOX');
        destinationByAccount.set(row.account_id, destination);
      }
      if (!destination) { failed.push({ id, error: 'No spam folder configured for this account' }); continue; }
      destinations.set(id, destination);
    }

    const training: Array<Parameters<typeof recordManualFeedback>[0]> = [];
    const moved: string[] = [];
    const providerGone: string[] = [];
    await mapConcurrent([...destinations.entries()], BULK_SPAM_CONCURRENCY, async ([id, destination]) => {
      const result = await moveForSpamLabel(id, userId, destination, label, input => training.push(input));
      if (!result.ok) { failed.push({ id, error: result.error ?? 'Failed to move message' }); return; }
      if ((result.body as { providerGone?: boolean } | undefined)?.providerGone) providerGone.push(id);
      else moved.push(id);
    });

    let trainingFailed = false;
    if (training.length) {
      try {
        await recordManualFeedbackBatch(training);
      } catch (caught) {
        // The moves succeeded; say so and keep the failure visible rather than
        // making the client restore rows that are no longer in their folder.
        trainingFailed = true;
        console.error('Bulk spam training failed:', toAppError(caught).message);
      }
    }
    res.json({
      ok: true, moved, providerGone, failed,
      trained: trainingFailed ? 0 : training.length,
      ...(trainingFailed ? { trainingFailed: true } : {}),
    });
  });
}

export default router;
