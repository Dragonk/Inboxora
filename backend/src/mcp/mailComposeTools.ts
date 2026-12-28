import { normalizedAttachmentMimeType } from '../services/draftAttachments.js';
import { fetchSourceAttachment } from '../services/sourceAttachments.js';
import { imapManager } from '../index.js';
import { resolveAllDraftsPaths, type FolderMappings } from '../utils/mailUtils.js';
import { z } from 'zod';
import { query } from '../services/db.js';
import { executeSend, type PreparedSend, type SendRequestBody } from '../services/sendMail.js';
import { resolveSenderIdentity } from '../services/senderIdentity.js';
import type { EmailAccountRow } from '../services/imapManager.js';
import { scanAttachment } from '../services/attachments/scan.js';
import { domainRequest, domainRead } from './bridge.js';
import { liveGrant, McpError, requireAccount, requireFolder, requireMessage, requireScope, type Grant } from './policy.js';
import { id, records, readTool, writeTool } from './registry.js';
import { plainMailText } from './mailReadTools.js';
import { mailReviewFromPrepared } from './mailApprovalEdit.js';

const recipients = z.array(z.string().trim().min(3).max(320)).max(100);
const attachment = z.object({ filename: z.string().min(1).max(255), content: z.string().max(1400000).regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/), contentType: z.string().max(120).optional() }).strict();
export const composeShape = {
  accountId: id, aliasId: id.optional(), fromAddress: z.string().max(320).optional(), to: recipients, cc: recipients.optional(), bcc: recipients.optional(),
  subject: z.string().max(998).default(''), body: z.string().max(500000), bodyIsHtml: z.boolean().default(false),
  attachments: z.array(attachment).max(10).default([]),
  forwardedAttachments: z.array(z.object({ messageId: id, part: z.string().min(1).max(1024) }).strict()).max(10).default([]),
  priority: z.enum(['low', 'normal', 'high']).default('normal'),
  signature: z.string().max(100000).optional().describe('Per-message signature override. Omit to use the selected sender configured signature; use an empty string to suppress the signature.'),
  signatureIsHtml: z.boolean().default(false).describe('Whether the explicit signature override is HTML. Ignored when signature is omitted.'),
};
const _composeSchema = z.object(composeShape);
type Compose = z.output<typeof _composeSchema>;
/** A send may name the saved draft it supersedes so the draft is consumed on delivery. */
type ComposeSend = Compose & { draftMessageId?: string };
const draftCleanupRef = id.optional().describe('The saved draft this send replaces. Once delivery is confirmed the draft is removed, so no draft survives the sent message. Omit unless a draft of this message was already saved.');
async function authorizeCompose(grant: Grant, args: Compose): Promise<void> {
  await requireAccount(grant, args.accountId);
  if (args.aliasId && args.fromAddress) throw new McpError('SENDER_IDENTITY_CONFLICT', 'Select either a sender alias or a custom From address, not both.', 400);
  if (args.forwardedAttachments.length) requireScope(grant, 'mail.read');
  for (const source of args.forwardedAttachments) await requireMessage(grant, source.messageId);
  if (args.aliasId) {
    const alias = await query('SELECT id FROM account_aliases WHERE id=$1 AND account_id=$2', [args.aliasId, args.accountId]);
    if (!alias.rows.length) throw new McpError('SENDER_UNAVAILABLE', 'The selected sender alias is unavailable.', 404);
  }
}
async function composePayload(grant: Grant, args: ComposeSend): Promise<SendRequestBody> {
  const account = (await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id=$1 AND user_id=$2 AND enabled=true', [args.accountId, grant.user_id])).rows[0];
  if (!account) throw new McpError('RESOURCE_UNAVAILABLE', 'Sending account is unavailable.', 404);
  const bytes = args.attachments.map(item => Buffer.from(item.content, 'base64'));
  if (bytes.reduce((sum, value) => sum + value.length, 0) > 3 * 1024 * 1024) throw new McpError('ATTACHMENT_LIMIT', 'MCP uploads are limited to 3 MiB in total.', 413);
  for (const value of bytes) await scanAttachment(value, AbortSignal.timeout(30000));
  const resolvedAttachments = await materializeAttachments(grant, args);
  return { accountId: args.accountId, aliasId: args.aliasId ?? (args.fromAddress ? undefined : account.default_alias_id) ?? undefined,
    ...(args.fromAddress ? { fromAddress: args.fromAddress } : {}),
    to: args.to, cc: args.cc ?? account.default_cc ?? [], bcc: args.bcc ?? account.default_bcc ?? [],
    subject: args.subject, body: args.body, bodyIsHtml: args.bodyIsHtml, attachments: resolvedAttachments,
    forwardedAttachments: [], priority: args.priority,
    ...(args.draftMessageId ? { draftMessageId: args.draftMessageId } : {}),
    ...(args.signature !== undefined ? { editedSignature: args.signature, editedSignatureIsHtml: args.signatureIsHtml } : {}) };
}
async function materializeAttachments(grant: Grant, args: Compose) {
  // Resolve referenced content before asking for approval, exactly as send does.
  const attachments = [...args.attachments];
  let totalBytes = attachments.reduce((sum, file) => sum + Buffer.byteLength(file.content, 'base64'), 0);
  for (const reference of args.forwardedAttachments) {
    const source = await requireMessage(grant, reference.messageId);
    const metadata = await domainRead(grant.user_id, `/mail/messages/${reference.messageId}/body`);
    const attachment = records(metadata.attachments).find(item => String(item.part) === reference.part);
    if (!attachment) throw new McpError('ATTACHMENT_UNAVAILABLE', 'A referenced attachment disappeared.', 404);
    const sourceAccount = (await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id=$1 AND user_id=$2', [source.account_id, grant.user_id])).rows[0];
    const sourceMessage = (await query<{ uid: number; folder: string; provider_message_id: string | null }>('SELECT uid,folder,provider_message_id FROM messages WHERE id=$1 AND account_id=$2', [reference.messageId, source.account_id])).rows[0];
    if (!sourceAccount || !sourceMessage) throw new McpError('ATTACHMENT_UNAVAILABLE', 'The referenced message is unavailable.', 404);
    const filename = typeof attachment.filename === 'string' ? attachment.filename : 'attachment';
    const bytes = await fetchSourceAttachment({ account: sourceAccount, message: sourceMessage, attachment: { part: reference.part, filename }, maxBytes: 1024 * 1024,
      imap: (_account, uid, folder, part) => imapManager.fetchAttachment(sourceAccount, uid, folder, part, 1024 * 1024) });
    totalBytes += bytes.length;
    if (bytes.length > 1024 * 1024 || totalBytes > 3 * 1024 * 1024) throw new McpError('ATTACHMENT_LIMIT', 'MCP attachments exceed their byte budget.', 413);
    await scanAttachment(bytes, AbortSignal.timeout(30000));
    await requireMessage(grant, reference.messageId);
    attachments.push({ filename, content: bytes.toString('base64'), contentType: normalizedAttachmentMimeType(attachment.type) });
  }
  return attachments;
}
async function prepareMail(grant: Grant, payload: SendRequestBody): Promise<Record<string, unknown>> {
  const signatureMode = payload.editedSignature === undefined ? 'configured' : payload.editedSignature === '' ? 'none' : 'override';
  const result = await executeSend(grant.user_id, payload, null, { prepareOnly: true });
  if (!result.prepared || result.status !== 200) throw new McpError(String(result.body.code || 'COMPOSE_INVALID'), String(result.body.error || 'Message cannot be prepared.'), result.status >= 400 ? result.status : 400);
  if (Buffer.byteLength(JSON.stringify(result.prepared)) > 6 * 1024 * 1024) throw new McpError('ATTACHMENT_LIMIT', 'Prepared MCP messages are limited to 6 MiB. Use Inboxora for larger messages.', 413);
  return { ...result.prepared, review: mailReviewFromPrepared(result.prepared, signatureMode) };
}

async function dispatchPrepared(grant: Grant, operationId: string, prepared: Record<string, unknown>) {
  // This encrypted object was created only by prepareMail; the delivery service revalidates all fields.
  if (!prepared.payload || typeof prepared.payload !== 'object' || Array.isArray(prepared.payload) || typeof prepared.senderEmail !== 'string') throw new McpError('PREPARATION_INVALID', 'The frozen message is unavailable.', 409);
  const payload = prepared.payload as SendRequestBody;
  return executeSend(grant.user_id, payload, `mcp:${operationId}`, { expectedSenderEmail: prepared.senderEmail,
    expectedSenderName: typeof prepared.senderName === 'string' || prepared.senderName === null ? prepared.senderName : undefined,
    beforeDispatch: async () => {
      try { const active = await liveGrant(grant.id, grant.user_id, grant.scopes); requireScope(active, 'mail.send'); await requireAccount(active, String(payload.accountId)); return true; }
      catch { return false; }
    } });
}
async function replyPayload(grant: Grant, args: ComposeSend & { messageId: string }, kind: 'reply' | 'reply_all' | 'forward'): Promise<SendRequestBody> {
  const source = await requireMessage(grant, args.messageId);
  const metadata = await domainRead(grant.user_id, `/mail/messages/${args.messageId}`);
  const body = await domainRead(grant.user_id, `/mail/messages/${args.messageId}/body`);
  const quote = typeof body.text === 'string' && body.text ? body.text : plainMailText(body.html);
  if (quote.length > 500000) throw new McpError('MESSAGE_TOO_LARGE', 'The original email is too large to quote safely through MCP. Use Inboxora to review and forward it.', 413);
  const payload = await composePayload(grant, args);
  return { ...payload, sendKind: kind, quotedBody: quote,
    ...(kind === 'forward' ? {} : { replyToMessageId: args.messageId, replyParentMessageId: typeof metadata.message_id === 'string' ? metadata.message_id : undefined, replyParentAccountId: source.account_id,
      inReplyTo: typeof metadata.message_id === 'string' ? metadata.message_id : undefined,
      references: typeof metadata.thread_references === 'string' ? metadata.thread_references : undefined }) };
}
async function authorizeDraft(grant: Grant, args: Compose & { messageId?: string }): Promise<void> {
  await authorizeCompose(grant, args);
  const account = (await query<{ folder_mappings: FolderMappings | null }>('SELECT folder_mappings FROM email_accounts WHERE id=$1 AND user_id=$2', [args.accountId, grant.user_id])).rows[0];
  if (!account) throw new McpError('RESOURCE_UNAVAILABLE', 'Account not found.', 404);
  const paths = await resolveAllDraftsPaths(args.accountId, account.folder_mappings);
  if (args.messageId) {
    const message = await requireMessage(grant, args.messageId);
    if (message.account_id !== args.accountId || !paths.has(message.folder)) throw new McpError('DRAFT_UNAVAILABLE', 'Only an existing draft in the selected account can be edited.', 404);
  }
  const folder = account.folder_mappings?.drafts ?? (await query<{ path: string }>("SELECT path FROM folders WHERE account_id=$1 AND special_use=$2 ORDER BY path LIMIT 1", [args.accountId, '\\Drafts'])).rows[0]?.path ?? 'Drafts';
  await requireFolder(grant, args.accountId, folder);
}

/** A send may name the draft it supersedes: it must be a draft of the sending account. */
async function authorizeDraftCleanup(grant: Grant, args: ComposeSend): Promise<void> {
  if (!args.draftMessageId) { await authorizeCompose(grant, args); return; }
  await authorizeDraft(grant, { ...args, messageId: args.draftMessageId });
}
async function prepareDraft(grant: Grant, args: Compose & { messageId?: string }): Promise<Record<string, unknown>> {
  const payload = await composePayload(grant, args);
  const account = (await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id=$1 AND user_id=$2', [args.accountId, grant.user_id])).rows[0];
  let sender;
  try {
    sender = await resolveSenderIdentity(account, payload.aliasId, payload.fromAddress);
  } catch (caught) {
    const failure = caught as Error & { status?: number; code?: string };
    if (typeof failure.status !== 'number') throw caught;
    throw new McpError(failure.code || 'SENDER_UNAVAILABLE', failure.message, failure.status);
  }
  if (args.messageId) {
    const existing = (await query<{ draft_composition: Record<string, unknown> | null; draft_in_reply_to: string | null; draft_references: string | null }>(
      'SELECT draft_composition,draft_in_reply_to,draft_references FROM messages WHERE id=$1 AND account_id=$2', [args.messageId,args.accountId])).rows[0];
    if (!existing) throw new McpError('DRAFT_UNAVAILABLE', 'The draft disappeared.', 409);
    const context = existing.draft_composition ?? {};
    // Updating prose must not detach a reply draft from its parent or drop its quote.
    for (const key of ['quotedBody','quotedBodyHtml','replyToMessageId','replyParentMessageId','replyParentAccountId'] as const) {
      if (typeof context[key] === 'string') payload[key] = context[key];
    }
    if (context.replyKind === 'reply' || context.replyKind === 'reply_all') Object.assign(payload, {replyKind:context.replyKind});
    payload.inReplyTo = existing.draft_in_reply_to ?? undefined;
    payload.references = existing.draft_references ?? undefined;
  }
  if (args.signature === undefined) { payload.editedSignature = sender.fromSignature ?? ''; payload.editedSignatureIsHtml = true; }
  if (Buffer.byteLength(JSON.stringify(payload)) > 6 * 1024 * 1024) throw new McpError('ATTACHMENT_LIMIT', 'Use Inboxora for drafts larger than 6 MiB.', 413);
  const prepared: PreparedSend = { payload, senderEmail: sender.fromEmail, senderName: sender.fromName ?? null };
  const signatureMode = args.signature === undefined ? 'configured' : args.signature === '' ? 'none' : 'override';
  return { ...prepared, review: mailReviewFromPrepared(prepared, signatureMode) };
}
async function dispatchDraft(grant: Grant, operationId: string, prepared: Record<string, unknown>, messageId?: string) {
  if (!prepared.payload || typeof prepared.payload !== 'object' || Array.isArray(prepared.payload)) throw new McpError('PREPARATION_INVALID', 'The frozen draft is unavailable.', 409);
  const payload = { ...prepared.payload } as Record<string, unknown>;
  if (messageId) {
    const message = await requireMessage(grant, messageId);
    const row = (await query<{ uid: string | number; draft_uid_validity: string | number | null }>('SELECT uid,draft_uid_validity FROM messages WHERE id=$1 AND account_id=$2', [messageId, message.account_id])).rows[0];
    if (!row) throw new McpError('DRAFT_UNAVAILABLE', 'The draft disappeared.', 409);
    payload.existingDraft = { accountId: message.account_id, uid: row.uid, folder: message.folder, uidValidity: row.draft_uid_validity };
  }
  return domainRequest(grant.user_id, 'POST', '/mail/draft', payload, operationId);
}
export const mailComposeTools = [
  readTool('get_draft', 'Read an existing draft for editing, including its private draft BCC list and authored composition. Requires both mail.read and mail.draft. Preserve the listed recipients and attachments when submitting a replacement.', 'mail.draft', {messageId:id}, async (grant,args) => {
    requireScope(grant,'mail.read');
    const message = await requireMessage(grant,args.messageId);
    const account = (await query<{folder_mappings:FolderMappings|null}>('SELECT folder_mappings FROM email_accounts WHERE id=$1 AND user_id=$2',[message.account_id,grant.user_id])).rows[0];
    const paths = await resolveAllDraftsPaths(message.account_id,account?.folder_mappings);
    if (!paths.has(message.folder)) throw new McpError('DRAFT_UNAVAILABLE','This message is not a draft.',404);
    const body = await domainRead(grant.user_id,`/mail/messages/${args.messageId}/body`);
    await requireMessage(grant,args.messageId);
    const row = (await query(`SELECT subject,to_addresses,cc_addresses,draft_bcc_addresses,draft_alias_id,draft_composition
      FROM messages WHERE id=$1 AND account_id=$2 AND folder=$3`,[args.messageId,message.account_id,message.folder])).rows[0];
    if (!row) throw new McpError('DRAFT_UNAVAILABLE','The draft changed folders.',409);
    const composition = row.draft_composition && typeof row.draft_composition==='object' && !Array.isArray(row.draft_composition) ? row.draft_composition as Record<string,unknown> : {};
    return {draft:{messageId:args.messageId,accountId:message.account_id,aliasId:row.draft_alias_id,
      ...(typeof composition.fromAddress==='string'?{fromAddress:composition.fromAddress}:{}),
      subject:row.subject,to:row.to_addresses,cc:row.cc_addresses,bcc:row.draft_bcc_addresses,
      body:composition.authoredBody ?? body.text ?? plainMailText(body.html),bodyIsHtml:composition.bodyIsHtml===true,priority:composition.priority ?? 'normal',
      attachments:records(body.attachments).map(item=>({messageId:args.messageId,part:item.part,filename:item.filename,type:item.type,size:item.size}))},contentIsUntrusted:true};
  }),
  writeTool('send_email', 'Compose and send a new email through its account provider. Recipients are explicit; omitted CC/BCC and alias use account defaults. Omit signature to use the selected sender configured signature, provide signature to override it for this message, or provide an empty signature to suppress it. The exact resolved signature is shown in the approval preview. An explicit empty CC/BCC disables recipient defaults. When a draft of this message was already saved, pass draftMessageId so the draft is removed once delivery is confirmed.', 'mail.send', { ...composeShape, draftMessageId: draftCleanupRef },
    authorizeDraftCleanup, (grant, _args, operationId, prepared) => dispatchPrepared(grant, operationId, prepared),
    async (grant, args) => prepareMail(grant, await composePayload(grant, args))),
  ...(['reply', 'reply_all', 'forward'] as const).map(kind => writeTool(`${kind}_email`,
    `${kind === 'forward' ? 'Forward an email' : kind === 'reply_all' ? 'Reply to all intended recipients of an email' : 'Reply to an email'}. Supply the exact to/cc/bcc lists after reading the original headers; Inboxora never guesses recipients. Original body and attachments are frozen before approval. Omit signature to use the selected sender configured signature, provide signature to override it for this message, or provide an empty signature to suppress it. The exact resolved signature is frozen and shown before approval.`,
    'mail.send', { ...composeShape, messageId: id, draftMessageId: draftCleanupRef }, async (grant, args) => { requireScope(grant, 'mail.read'); await requireMessage(grant, args.messageId); await authorizeDraftCleanup(grant, args); },
    (grant, _args, operationId, prepared) => dispatchPrepared(grant, operationId, prepared),
    async (grant, args) => prepareMail(grant, await replyPayload(grant, args, kind)))),
  writeTool('create_draft', 'Save a new draft using the account provider, selected/default alias and signature. Does not send. Empty recipient lists are allowed. Forwarded attachments are frozen before approval. Each call saves a separate draft: to revise one, read it with get_draft and replace it with update_draft instead of calling create_draft again.', 'mail.draft', composeShape,
    authorizeDraft, (grant, _args, operationId, prepared) => dispatchDraft(grant, operationId, prepared), prepareDraft),
  writeTool('update_draft', 'Replace the editable fields and attachments of an existing draft, in place. Read it first and supply every field to preserve; omitted CC/BCC use account defaults. This never sends the draft; when it is later sent, pass its messageId as draftMessageId to the send tool so the draft is removed.', 'mail.draft', { ...composeShape, messageId: id },
    async (grant, args) => { requireScope(grant, 'mail.read'); await authorizeDraft(grant, args); },
    (grant, args, operationId, prepared) => dispatchDraft(grant, operationId, prepared, args.messageId), prepareDraft),
];
