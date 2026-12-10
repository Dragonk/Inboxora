import { visiblePhysicalMessageSql, visiblePhysicalMessageForAlias } from '../services/messageVisibility.js';
import { Router } from 'express';
import { query } from '../services/db.js';
import { requireAuth } from '../middleware/auth.js';
import { resolveConversationAlias } from '../services/conversationOverridePolicy.js';
import { sanitizeEmail, blockRemoteImages, hasRemoteImages, shouldBlockRemoteImages } from '../services/emailSanitizer.js';
import type { RemoteImagePreferences } from '../services/emailSanitizer.js';
import { isUuid, uuidParam } from '../utils/uuid.js';
import { applyConversationAction, applyBulkConversationAction } from '../services/conversationActions.js';
import { normalizeMessageId } from '../services/threading/normalizeMessageId.js';
import { routeParam, sessionUserId } from '../utils/query.js';
import { toAppError } from '../utils/errors.js';
import type { Request, Response } from 'express';

const router = Router();
router.use(requireAuth);

/** One grouped row of the conversation detail read. */
interface ConversationDetailRow {
  logical_id: string | null;
  canonical_message_id: string | null;
  subject: string | null;
  direction: string | null;
  message_date: string | Date | null;
  threading_reason: string | null;
  threading_confidence: number | null;
  copies: Array<{ isRead?: boolean; [key: string]: unknown }> | null;
  [key: string]: unknown;
}

/** The one preferred physical copy a logical message body is served from. */
interface LogicalMessageBodyRow {
  id: string;
  body_text: string | null;
  body_html: string | null;
  attachments: unknown;
  physical_copy_id: string;
  account_id: string;
  folder: string;
  preferences: RemoteImagePreferences | null;
  from_email: string | null;
  [key: string]: unknown;
}

// Reuse the upstream uuidParam guard so malformed conversation/logical-message IDs
// return 400, not a Postgres 500 from a failed uuid cast.
router.param('id', uuidParam('id'));
router.param('conversationId', uuidParam('conversationId'));
router.param('logicalMessageId', uuidParam('logicalMessageId'));

function parseLimit(value: unknown) {
  return Math.min(Math.max(Number(value) || 50, 1), 100);
}

function decodeCursor(value: unknown) {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(String(value), 'base64url').toString('utf8'));
    // The cursor is opaque, but both parts must be present strings: the date is
    // a microsecond-precision timestamp and the id is a UUID.
    if (typeof parsed?.date !== 'string' || !parsed.date || typeof parsed?.id !== 'string' || !parsed.id) return null;
    return parsed;
  } catch { return null; }
}

function encodeCursor(row: Record<string, unknown>) {
  // sort_date_cursor keeps the database's microsecond precision (a JS Date
  // would truncate it to milliseconds); sort_date is the fallback for callers
  // that only have the JSON-facing value.
  return Buffer.from(JSON.stringify({ date: row.sort_date_cursor ?? row.sort_date, id: row.conversation_id })).toString('base64url');
}

router.get('/conversations', async (req: Request, res: Response) => {
  const userId = req.session.userId;
  const {
    accountId,
    folder: requestedFolder,
    limit = 50,
    cursor,
    search,
    unreadOnly,
    category,
    searchAllFolders,
    unifiedInbox,
  } = req.query;
  // List filters are entry-point predicates only. Once a conversation qualifies,
  // every aggregate and preview is built from its full account-local CE graph.
  const folder = searchAllFolders === '1' ? undefined : requestedFolder;
  const cursorValue = decodeCursor(cursor);
  if (cursor && !cursorValue) return res.status(400).json({ error: 'Invalid conversation cursor' });
  const values: unknown[] = [userId];
  if (accountId) values.push(accountId);
  const entryFilters = [
    'm_entry.conversation_id = c.id',
    'm_entry.account_id = c.account_id',
    'm_entry.is_deleted = false',
    visiblePhysicalMessageForAlias('m_entry'),
  ];
  if (accountId) entryFilters.push('m_entry.account_id = $2');
  if (unifiedInbox === '1' && !accountId) {
    entryFilters.push('EXISTS (SELECT 1 FROM email_accounts scoped_account WHERE scoped_account.id = m_entry.account_id AND scoped_account.user_id = $1 AND scoped_account.include_in_unified_inbox = true)');
  }
  let folderParam = null;
  if (folder) {
    values.push(folder);
    folderParam = values.length;
    entryFilters.push(`m_entry.folder = $${folderParam}`);
  }
  if (unreadOnly === '1' || unreadOnly === 'true') entryFilters.push('m_entry.is_read = false');
  if (category && category !== 'all') {
    values.push(category);
    entryFilters.push(`COALESCE(m_entry.category, 'primary') = $${values.length}`);
  }
  if (search && String(search).trim()) {
    values.push(`%${String(search).trim()}%`);
    entryFilters.push(`(m_entry.subject ILIKE $${values.length} OR m_entry.snippet ILIKE $${values.length} OR m_entry.from_email ILIKE $${values.length})`);
  }
  let cursorFilter = '';
  if (cursorValue) {
    values.push(cursorValue.date, cursorValue.id);
    // Cursor, ORDER BY and the page boundary use this one key expression.
    // COALESCE keeps the key non-null (created_at is NOT NULL), so the tuple
    // comparison needs no NULLS FIRST/LAST clause. A row whose key changes
    // between two requests (for example a new message arrives) can still be
    // skipped or duplicated; the cursor is an opaque page marker, not a snapshot.
    cursorFilter = `AND (COALESCE(c.last_message_at, c.created_at), c.id) < ($${values.length - 1}::timestamptz, $${values.length}::uuid)`;
  }
  values.push(parseLimit(limit));
  const limitParam = values.length;
  const preferredCopyOrder = folderParam
    ? `CASE WHEN m_copy.folder = $${folderParam} THEN 0 WHEN m_copy.folder = 'INBOX' THEN 1 WHEN LOWER(m_copy.folder) = 'sent' THEN 2 ELSE 3 END,`
    : `CASE WHEN m_copy.folder = 'INBOX' THEN 0 WHEN LOWER(m_copy.folder) = 'sent' THEN 1 ELSE 2 END,`;

  const result = await query(`
    WITH page AS MATERIALIZED (
      SELECT c.id AS conversation_id
        FROM conversations c
        JOIN email_accounts a ON a.id = c.account_id AND a.user_id = $1
       WHERE c.user_id = $1
         AND (${accountId ? 'c.account_id = $2' : 'true'})
         AND EXISTS (SELECT 1 FROM messages m_entry WHERE ${entryFilters.join(' AND ')})
         AND NOT EXISTS (SELECT 1 FROM conversation_aliases ca WHERE ca.user_id = $1 AND ca.account_id = c.account_id AND ca.alias_conversation_id = c.id)
         ${cursorFilter}
       ORDER BY COALESCE(c.last_message_at, c.created_at) DESC, c.id DESC
       LIMIT $${limitParam}
    ),
    visible AS MATERIALIZED (
      -- One evaluation of the canonical-copy projection for the whole page.
      -- The aggregate and every lateral below read this set instead of
      -- repeating the anti-join, which is the audit's A8 fix.
      SELECT m.id, m.conversation_id, m.account_id, m.logical_message_id, m.folder,
             m.date, m.subject, m.snippet, m.from_name, m.from_email,
             m.is_read, m.is_starred, m.has_attachments
        FROM messages m
        JOIN page p ON p.conversation_id = m.conversation_id
       WHERE m.is_deleted = false
         AND (${visiblePhysicalMessageSql})
    )
    SELECT c.id AS conversation_id, c.account_id, c.kind, c.canonical_subject,
           MIN(m.date) AS first_message_at, MAX(m.date) AS last_message_at,
           COUNT(DISTINCT m.logical_message_id)::int AS logical_message_count,
           COUNT(m.id)::int AS copy_count,
           COUNT(DISTINCT m.logical_message_id) FILTER (WHERE m.is_read = false)::int AS unread_count,
           c.threading_confidence,
           COALESCE(BOOL_OR(m.is_starred), false) AS is_starred,
           COUNT(DISTINCT m.id)::int AS visible_copy_count,
           COALESCE(c.last_message_at, c.created_at) AS sort_date,
           to_char(COALESCE(c.last_message_at, c.created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS sort_date_cursor,
           BOOL_OR(COALESCE(m.has_attachments, false)) AS has_attachments,
           top_latest.direction IN ('outgoing', 'self') AS latest_message_is_mine,
           COALESCE(preview.logical_messages, '[]'::jsonb) AS logical_messages,
           top_latest.id AS latest_copy_id,
           top_latest.folder AS folder, top_latest.date AS date,
           top_latest.subject AS subject, top_latest.snippet AS snippet,
           top_latest.from_name AS from_name, top_latest.from_email AS from_email,
           top_latest.is_read AS is_read, top_latest.is_starred AS latest_copy_is_starred,
           top_latest.has_attachments AS latest_copy_has_attachments
      FROM page p
      JOIN conversations c ON c.id = p.conversation_id AND c.user_id = $1
      JOIN visible m ON m.conversation_id = c.id AND m.account_id = c.account_id
      LEFT JOIN LATERAL (
        SELECT m_copy.id, m_copy.folder, m_copy.date, m_copy.subject, m_copy.snippet,
               m_copy.from_name, m_copy.from_email, m_copy.is_read, m_copy.is_starred,
               m_copy.has_attachments, lm.direction
          FROM logical_messages lm
          JOIN visible m_copy ON m_copy.logical_message_id = lm.id
            AND m_copy.conversation_id = c.id AND m_copy.account_id = c.account_id
         WHERE lm.conversation_id = c.id AND lm.account_id = c.account_id
         ORDER BY lm.message_date DESC NULLS LAST, m_copy.date DESC NULLS LAST, m_copy.id DESC
         LIMIT 1
      ) top_latest ON true
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(jsonb_build_object(
          'id', logical_preview.id, 'subject', logical_preview.subject,
          'canonicalSubject', logical_preview.canonical_subject,
          'direction', logical_preview.direction, 'messageDate', logical_preview.message_date,
          'snippet', logical_preview.snippet, 'fromName', logical_preview.from_name,
          'fromEmail', logical_preview.from_email, 'unread', logical_preview.unread,
          'accountId', logical_preview.account_id,
          'hasAttachments', logical_preview.has_attachments,
          'latestCopyId', logical_preview.copy_id, 'folder', logical_preview.folder,
          'isLatest', logical_preview.id = top_latest_logical.id
        ) ORDER BY logical_preview.message_date ASC NULLS LAST, logical_preview.id) AS logical_messages
        FROM (
          SELECT lm.id, lm.subject, lm.canonical_subject, lm.direction, lm.message_date,
                 preferred_copy.id AS copy_id, preferred_copy.folder, preferred_copy.snippet,
                 preferred_copy.from_name, preferred_copy.from_email, preferred_copy.account_id,
                 COALESCE(preferred_copy.has_attachments, false) AS has_attachments,
                 EXISTS (SELECT 1 FROM visible m_unread WHERE m_unread.logical_message_id = lm.id AND m_unread.conversation_id = c.id AND m_unread.account_id = c.account_id AND NOT m_unread.is_read) AS unread
            FROM logical_messages lm
            JOIN LATERAL (
              SELECT m_copy.id, m_copy.folder, m_copy.snippet, m_copy.from_name,
                     m_copy.from_email, m_copy.account_id, m_copy.has_attachments, m_copy.is_read
                FROM visible m_copy
               WHERE m_copy.logical_message_id = lm.id
                 AND m_copy.conversation_id = c.id
                 AND m_copy.account_id = c.account_id
               ORDER BY ${preferredCopyOrder} m_copy.date DESC NULLS LAST, m_copy.id DESC
               LIMIT 1
            ) preferred_copy ON true
           WHERE lm.conversation_id = c.id AND lm.account_id = c.account_id
        ) logical_preview
        LEFT JOIN LATERAL (
          SELECT lm_latest.id
            FROM logical_messages lm_latest
           WHERE lm_latest.conversation_id = c.id AND lm_latest.account_id = c.account_id
             AND EXISTS (SELECT 1 FROM visible m_latest WHERE m_latest.logical_message_id = lm_latest.id
               AND m_latest.conversation_id = c.id AND m_latest.account_id = c.account_id)
           ORDER BY lm_latest.message_date DESC NULLS LAST, lm_latest.id DESC
           LIMIT 1
        ) top_latest_logical ON true
      ) preview ON true
     GROUP BY c.id, top_latest.id, top_latest.folder, top_latest.date, top_latest.subject,
              top_latest.snippet, top_latest.from_name, top_latest.from_email,
              top_latest.is_read, top_latest.is_starred, top_latest.has_attachments,
              top_latest.direction, preview.logical_messages
     ORDER BY COALESCE(c.last_message_at, c.created_at) DESC, c.id DESC
  `, values);
  for (const row of result.rows) row.latestCopyId = row.latest_copy_id;
  const lastRow = result.rows[result.rows.length - 1];
  const nextCursor = result.rows.length === parseLimit(limit) && lastRow ? encodeCursor(lastRow) : null;
  // Internal cursor column: keep the public row shape unchanged.
  for (const row of result.rows) delete row.sort_date_cursor;
  // `total` is intentionally no longer returned: the old COUNT(*) OVER() forced
  // the aggregation of every matching conversation before LIMIT. The frontend
  // does not call this endpoint today; a consumer that needs a count should ask
  // for it explicitly instead of paying for it on every page.
  res.json({ conversations: result.rows, nextCursor });
});

router.get('/conversations/:id', async (req: Request, res: Response) => {
  const owned = await query('SELECT account_id FROM conversations WHERE id = $1 AND user_id = $2', [req.params.id, req.session.userId]);
  if (!owned.rows.length) return res.status(404).json({ error: 'Conversation not found' });
  const accountId = owned.rows[0].account_id;
  // Plain reads share the pool instead of pinning one connection across the
  // ownership check, the alias resolution and the detail query.
  const canonicalId = await resolveConversationAlias({ query }, { userId: req.session.userId, accountId, conversationId: req.params.id });
  const result = await query<ConversationDetailRow>(`
      SELECT c.*, lm.id AS logical_id, lm.canonical_message_id, lm.subject,
             lm.direction, lm.message_date, lm.threading_reason, lm.threading_confidence,
             COALESCE(jsonb_agg(jsonb_build_object(
               'id', m.id, 'accountId', m.account_id, 'folder', m.folder,
               'messageId', m.message_id, 'canonicalMessageId', m.canonical_message_id,
               'subject', m.subject, 'fromName', m.from_name, 'fromEmail', m.from_email,
               'to', m.to_addresses, 'cc', m.cc_addresses, 'date', m.date,
               'snippet', m.snippet, 'replyTo', m.reply_to, 'inReplyTo', m.in_reply_to, 'references', m.thread_references, 'attachments', m.attachments,
               'listUnsubscribe', m.list_unsubscribe, 'listUnsubscribePost', m.list_unsubscribe_post, 'unsubscribedAt', m.unsubscribed_at,
               'isRead', m.is_read, 'isStarred', m.is_starred,
               'providerMessageId', m.provider_message_id, 'providerThreadId', m.provider_thread_id,
               'providerNamespace', m.provider_namespace, 'threadKey', m.thread_key,
               'deliveryAddresses', m.delivery_addresses
             ) ORDER BY m.date ASC NULLS LAST, m.id) FILTER (WHERE m.id IS NOT NULL), '[]'::jsonb) AS copies
        FROM conversations c
        LEFT JOIN logical_messages lm ON lm.conversation_id = c.id AND lm.account_id = c.account_id
        LEFT JOIN messages m ON m.logical_message_id = lm.id AND m.conversation_id = c.id AND m.account_id = c.account_id AND m.is_deleted = false AND (${visiblePhysicalMessageSql})
       WHERE c.id = $1 AND c.user_id = $2 AND c.account_id = $3
       GROUP BY c.id, lm.id
       ORDER BY lm.message_date ASC NULLS LAST, lm.id
    `, [canonicalId, req.session.userId, accountId]);
  if (!result.rows.length) return res.status(404).json({ error: 'Conversation not found' });
  const logicalRows = result.rows.filter(row => row.logical_id && Array.isArray(row.copies) && row.copies.length > 0).map(row => ({
    id: row.logical_id, canonicalMessageId: row.canonical_message_id, subject: row.subject,
    direction: row.direction, messageDate: row.message_date, threadingReason: row.threading_reason,
    threadingConfidence: row.threading_confidence, copies: row.copies || [],
  }));
  const first = result.rows[0];
  const summary = Object.fromEntries(Object.entries(first).filter(([key]) => !['logical_id', 'canonical_message_id', 'subject', 'direction', 'message_date', 'threading_reason', 'threading_confidence', 'copies'].includes(key)));
  // Cached CE counters are ingest metadata, not current physical-copy flags.
  // Build the reader summary from the same visible copies it can actually open.
  const copyCount = logicalRows.reduce((sum, row) => sum + row.copies.length, 0);
  const unreadCount = logicalRows.filter(row => row.copies.some((copy: { isRead?: boolean }) => copy.isRead === false)).length;
  res.json({ summary: { ...summary,
    logical_message_count: logicalRows.length, copy_count: copyCount, unread_count: unreadCount,
    conversation_id: canonicalId, requested_conversation_id: req.params.id }, logicalMessages: logicalRows });
});

router.get('/conversations/:conversationId/logical-messages/:logicalMessageId/body', async (req: Request, res: Response) => {
  const owned = await query('SELECT account_id FROM conversations WHERE id = $1 AND user_id = $2', [req.params.conversationId, req.session.userId]);
  if (!owned.rows.length) return res.status(404).json({ error: 'Logical message body not found' });
  const accountId = owned.rows[0].account_id;
  const canonicalId = await resolveConversationAlias({ query }, { userId: req.session.userId, accountId, conversationId: req.params.conversationId });
  const result = await query<LogicalMessageBodyRow>(`
      SELECT lm.id, m.body_text, m.body_html, m.attachments, m.id AS physical_copy_id, m.account_id, m.folder, u.preferences, m.from_email
        FROM logical_messages lm
        JOIN messages m ON m.logical_message_id = lm.id AND m.conversation_id = $3 AND m.account_id = lm.account_id AND m.is_deleted = false AND (${visiblePhysicalMessageSql})
        JOIN email_accounts a ON a.id = m.account_id AND a.user_id = $2
        JOIN users u ON u.id = a.user_id
       WHERE lm.id = $1 AND lm.user_id = $2 AND lm.account_id = $5 AND lm.conversation_id = $3
       AND ($4::uuid IS NULL OR m.id = $4::uuid)
       ORDER BY (m.body_html IS NOT NULL OR m.body_text IS NOT NULL) DESC, m.is_read ASC, m.date DESC NULLS LAST, m.id DESC
       LIMIT 1
    `, [req.params.logicalMessageId, req.session.userId, canonicalId, req.query.copyId || null, accountId]);
  if (!result.rows.length) return res.status(404).json({ error: 'Logical message body not found' });
  await query(`UPDATE messages m SET body_last_opened_at=clock_timestamp()
      FROM email_accounts a WHERE m.id=$1 AND m.account_id=a.id AND a.user_id=$2`,
  [result.rows[0].physical_copy_id,req.session.userId]);
  const requestedRemoteImages = req.query.remoteImages === '1';
  const explicitOptIn = req.get('X-MailFlow-Image-Opt-In') === '1';
  const policyBlocksImages = shouldBlockRemoteImages(result.rows[0].preferences ?? undefined, result.rows[0]);
  // The stored preference/whitelist is the default policy. A one-time frontend
  // opt-in can only loosen it when the request carries the explicit header; this
  // mirrors the legacy body route without allowing a bare query parameter to bypass
  // privacy settings.
  const remoteImages = requestedRemoteImages && explicitOptIn && !policyBlocksImages;
  const rawHtml = result.rows[0].body_html;
  const html = rawHtml && !remoteImages && hasRemoteImages(rawHtml)
    ? blockRemoteImages(sanitizeEmail(rawHtml))
    : (rawHtml ? sanitizeEmail(rawHtml) : rawHtml);
  res.json({ ...result.rows[0], body_html: html, remoteImages, hasBlockedRemoteImages: Boolean(rawHtml && html !== rawHtml) });
});

// Resolve the canonical reader selection from either a physical-copy UUID or a
// durable RFC Message-ID reference. `:ref` deliberately does not use the generic
// `:id` UUID guard: deep links and integration selections use RFC Message-ID values.
// A UUID remains copy-exact. A Message-ID is first normalized with the CE canonical
// normalizer, then candidates are restricted to the requested managed account before
// ambiguity is evaluated. Copy preference is permitted only after the account-local
// LogicalMessage/conversation identity is proven unique.
router.get('/messages/:ref/conversation', async (req: Request, res: Response) => {
  const ref = req.params.ref;
  const byPhysicalCopy = isUuid(ref);
  const canonicalMessageId = byPhysicalCopy ? null : normalizeMessageId(ref);
  const rawAccountId = typeof req.query.accountId === 'string' ? req.query.accountId.trim() : '';
  const requestedAccountId = rawAccountId || null;
  if (!byPhysicalCopy && !canonicalMessageId) {
    return res.status(400).json({ error: 'Invalid message reference' });
  }
  if (rawAccountId && !isUuid(rawAccountId)) {
    return res.status(400).json({ error: 'Invalid accountId' });
  }

  const result = await query(byPhysicalCopy ? `
    SELECT m.id, m.account_id, m.folder, m.date, m.conversation_id, m.logical_message_id
      FROM messages m
      JOIN email_accounts a ON a.id = m.account_id
     WHERE m.id = $1 AND a.user_id = $2 AND m.is_deleted = false
  ` : `
    SELECT m.id, m.account_id, m.folder, m.date, m.conversation_id, m.logical_message_id
      FROM messages m
      JOIN email_accounts a ON a.id = m.account_id
     WHERE m.canonical_message_id = $1 AND a.user_id = $2
       AND ($3::uuid IS NULL OR m.account_id = $3)
       AND m.is_deleted = false
     ORDER BY (m.folder = 'INBOX') DESC, m.date DESC NULLS LAST, m.id DESC
  `, byPhysicalCopy ? [ref, req.session.userId] : [canonicalMessageId, req.session.userId, requestedAccountId]);

  if (!result.rows.length) return res.status(404).json({ error: 'Conversation not found' });
  if (byPhysicalCopy) {
    if (!result.rows[0].conversation_id) return res.status(404).json({ error: 'Conversation not found' });
    return res.json(result.rows[0]);
  }

  // When account context is supplied, SQL removes every cross-account candidate
  // before ambiguity evaluation. Without it, account remains part of the identity,
  // so a Message-ID shared by two managed accounts is intentionally ambiguous.
  const identities = new Set(result.rows.map(row => `${row.account_id || ''}:${row.logical_message_id || ''}:${row.conversation_id || ''}`));
  const ambiguous = identities.size !== 1
    || !result.rows[0].logical_message_id
    || !result.rows[0].conversation_id;
  if (ambiguous) {
    return res.status(409).json({ error: 'Conversation reference is ambiguous', code: 'CONVERSATION_REFERENCE_AMBIGUOUS' });
  }
  // The SQL order selects the preferred physical representation only after the
  // preceding identity check established that every live candidate is the same message.
  return res.json(result.rows[0]);
});

// ── Copy-aware actions ─────────────────────────────────────────────────────────
// These routes are deliberately separate from legacy /messages/bulk-* routes.
// Every CE action requires an explicit scope and is tenant-scoped by session user.

async function runAction(req: Request, res: Response, action: string, extra: Record<string, unknown> = {}) {
  try {
    const result = await applyConversationAction({
      userId: req.session.userId,
      conversationId: routeParam(req.params.id),
      scope: req.body?.scope || 'THIS_COPY',
      copyId: req.body?.copyId || null,
      logicalMessageId: req.body?.logicalMessageId || null,
      action,
      imapManager: req.app.get('imapManager'),
      ...extra,
    });
    res.json(result);
  } catch (caught) {
    const err = toAppError(caught);
    res.status(err.statusCode || 400).json({ error: err.message });
  }
}

router.post('/conversations/:id/archive', (req: Request, res: Response) => runAction(req, res, 'archive'));
router.post('/conversations/:id/delete', (req: Request, res: Response) => runAction(req, res, 'delete'));
router.post('/conversations/:id/move', (req: Request, res: Response) => runAction(req, res, 'move', { targetFolder: req.body?.targetFolder }));
router.post('/conversations/:id/read', (req: Request, res: Response) => runAction(req, res, 'read', { isRead: req.body?.isRead }));
router.post('/conversations/:id/star', (req: Request, res: Response) => runAction(req, res, 'star', { isStarred: req.body?.isStarred }));

router.post('/conversations/bulk-archive', async (req: Request, res: Response) => {
  try { res.json(await applyBulkConversationAction({ userId: sessionUserId(req), conversationIds: req.body?.conversationIds, items: req.body?.items, scope: req.body?.scope || 'THIS_COPY', action: 'archive', imapManager: req.app.get('imapManager') })); }
  catch (caught) { const err = toAppError(caught); res.status(err.statusCode || 400).json({ error: err.message }); }
});
router.post('/conversations/bulk-delete', async (req: Request, res: Response) => {
  try { res.json(await applyBulkConversationAction({ userId: sessionUserId(req), conversationIds: req.body?.conversationIds, items: req.body?.items, scope: req.body?.scope || 'THIS_COPY', action: 'delete', imapManager: req.app.get('imapManager') })); }
  catch (caught) { const err = toAppError(caught); res.status(err.statusCode || 400).json({ error: err.message }); }
});
router.post('/conversations/bulk-read', async (req: Request, res: Response) => {
  try { res.json(await applyBulkConversationAction({ userId: sessionUserId(req), conversationIds: req.body?.conversationIds, items: req.body?.items, scope: req.body?.scope || 'THIS_COPY', action: 'read', isRead: req.body?.isRead, imapManager: req.app.get('imapManager') })); }
  catch (caught) { const err = toAppError(caught); res.status(err.statusCode || 400).json({ error: err.message }); }
});
router.post('/conversations/bulk-move', async (req: Request, res: Response) => {
  try { res.json(await applyBulkConversationAction({ userId: sessionUserId(req), conversationIds: req.body?.conversationIds, items: req.body?.items, scope: req.body?.scope || 'THIS_COPY', action: 'move', targetFolder: req.body?.targetFolder, imapManager: req.app.get('imapManager') })); }
  catch (caught) { const err = toAppError(caught); res.status(err.statusCode || 400).json({ error: err.message }); }
});

export default router;

// ── Manual operations ──────────────────────────────────────────────────────────
// Merge, split, move, lock, unlock, force include/exclude — all operate on the
// CE v2 conversation model and respect tenant ownership.

import { applyConversationOverride } from '../services/conversationOverrides.js';

// Merge: merge source conversation into target. Delegates to the service layer
// which handles alias resolution, cycle guard, deterministic locks, provider
// mappings, evidence reconciliation, overrides reconciliation, aggregate
// refresh, and cross-conversation edge protection.
router.post('/conversations/:id/merge', async (req: Request, res: Response) => {
  const { targetConversationId } = req.body || {};
  if (!targetConversationId) return res.status(400).json({ error: 'targetConversationId required' });
  try {
    const result = await applyConversationOverride({
      userId: sessionUserId(req),
      conversationId: req.params.id,
      overrideType: 'manual-merge',
      targetId: targetConversationId,
    });
    res.json({ merged: true, ...result });
  } catch (caught) {
    const err = toAppError(caught);
    const status = err.statusCode || 400;
    res.status(status).json({ error: 'Merge failed', detail: err.message });
  }
});

// Split: split a logical message (and optionally its replies) into a new conversation.
// Delegates to the service layer which handles kind='manual_conversation',
// cross-conversation edge cleanup, and aggregate refresh.
router.post('/conversations/:id/logical-messages/:logicalMessageId/split', async (req: Request, res: Response) => {
  const { includeReplies = false } = req.body || {};
  try {
    const result = await applyConversationOverride({
      userId: sessionUserId(req),
      conversationId: req.params.id,
      logicalMessageId: routeParam(req.params.logicalMessageId),
      scope: includeReplies ? 'message-with-descendants' : 'message-only',
      overrideType: 'manual-split',
    });
    res.status(201).json({ split: true, newConversationId: result.targetId, ...result });
  } catch (caught) {
    const err = toAppError(caught);
    const status = err.statusCode || 400;
    res.status(status).json({ error: 'Split failed', detail: err.message });
  }
});

// Move a logical message to a different conversation. Delegates to the service
// layer which handles cross-conversation edge cleanup and aggregate refresh.
router.post('/conversations/:id/logical-messages/:logicalMessageId/move', async (req: Request, res: Response) => {
  const { targetConversationId } = req.body || {};
  if (!targetConversationId) return res.status(400).json({ error: 'targetConversationId required' });
  try {
    const result = await applyConversationOverride({
      userId: sessionUserId(req),
      conversationId: req.params.id,
      logicalMessageId: routeParam(req.params.logicalMessageId),
      overrideType: 'manual-move',
      targetId: targetConversationId,
    });
    res.json({ moved: true, ...result });
  } catch (caught) {
    const err = toAppError(caught);
    const status = err.statusCode || 400;
    res.status(status).json({ error: 'Move failed', detail: err.message });
  }
});

// Lock/unlock conversation — delegates to service which uses manually_locked.
router.post('/conversations/:id/lock', async (req: Request, res: Response) => {
  try {
    const result = await applyConversationOverride({
      userId: sessionUserId(req),
      conversationId: req.params.id,
      overrideType: 'lock-conversation',
    });
    res.json({ locked: true, ...result });
  } catch (caught) {
    const err = toAppError(caught);
    const status = err.statusCode || 400;
    res.status(status).json({ error: 'Lock failed', detail: err.message });
  }
});

router.post('/conversations/:id/unlock', async (req: Request, res: Response) => {
  try {
    const result = await applyConversationOverride({
      userId: sessionUserId(req),
      conversationId: req.params.id,
      overrideType: 'unlock-conversation',
    });
    res.json({ locked: false, ...result });
  } catch (caught) {
    const err = toAppError(caught);
    const status = err.statusCode || 400;
    res.status(status).json({ error: 'Unlock failed', detail: err.message });
  }
});

// Force include/exclude a logical message in/from a conversation
router.post('/conversations/:id/logical-messages/:logicalMessageId/force-include', async (req: Request, res: Response) => {
  const result = await applyConversationOverride({
    userId: sessionUserId(req),
    conversationId: req.params.id,
    logicalMessageId: routeParam(req.params.logicalMessageId),
    scope: 'message-only',
    overrideType: 'force-include',
    targetConversationId: req.body?.targetConversationId || req.body?.targetId || req.params.id,
  });
  res.status(201).json(result);
});

router.post('/conversations/:id/logical-messages/:logicalMessageId/force-exclude', async (req: Request, res: Response) => {
  const result = await applyConversationOverride({
    userId: sessionUserId(req),
    conversationId: req.params.id,
    logicalMessageId: routeParam(req.params.logicalMessageId),
    scope: 'message-only',
    overrideType: 'force-exclude',
  });
  res.status(201).json(result);
});

// Diagnostics: "Why is this grouped?"
router.get('/conversations/:id/diagnostics', async (req: Request, res: Response) => {
  const owned = await query('SELECT account_id FROM conversations WHERE id = $1 AND user_id = $2', [req.params.id, req.session.userId]);
  if (!owned.rows.length) return res.status(404).json({ error: 'Conversation not found' });
  const accountId = owned.rows[0].account_id;
  const canonicalId = await resolveConversationAlias({ query }, { userId: req.session.userId, accountId, conversationId: req.params.id });
  const conv = await query(
    'SELECT id, kind, canonical_subject, threading_confidence, manually_locked, logical_message_count, unread_count, copy_count FROM conversations WHERE id = $1 AND user_id = $2 AND account_id = $3',
    [canonicalId, req.session.userId, accountId]
  );
  if (!conv.rows.length) return res.status(404).json({ error: 'Conversation not found' });

  const logicalMessages = await query(
    `SELECT lm.id, lm.canonical_message_id, lm.subject, lm.direction, lm.message_date,
            lm.threading_reason, lm.threading_confidence, lm.parent_logical_message_id,
            COUNT(m.id)::int AS copy_count
       FROM logical_messages lm
       LEFT JOIN messages m ON m.logical_message_id = lm.id AND m.is_deleted = false
      WHERE lm.conversation_id = $1 AND lm.user_id = $2
      GROUP BY lm.id
      ORDER BY lm.message_date ASC NULLS LAST, lm.id`,
    [canonicalId, req.session.userId]
  );

  const overrides = await query(
    'SELECT * FROM conversation_overrides WHERE conversation_id = $1 AND user_id = $2 ORDER BY created_at DESC',
    [canonicalId, req.session.userId]
  );

  res.json({
    conversation: conv.rows[0],
    logicalMessages: logicalMessages.rows.map(row => ({
      ...row,
      // Include raw Message-ID and provider identity for debugging
      providerMessageId: null, // populated from messages if needed
    })),
    overrides: overrides.rows,
  });
});
