import { collectOwnAddresses, resolveReplySender } from './replyAlias.ts';
import type { OwnAddressAccount, OwnAddressMessage } from './replyAlias.ts';

/** The message fields the reply/forward builders read. */
export interface ReplyMessageLike extends OwnAddressMessage {
  message_id?: string | null;
  references?: unknown;
  thread_references?: unknown;
  in_reply_to?: unknown;
  reply_to?: unknown;
  from_email?: string | null;
  from_name?: string | null;
  subject?: string | null;
  account_id?: string | null;
  id?: string | null;
  selectedCopyId?: string | null;
  date?: string | number | Date | null;
  [key: string]: unknown;
}

/** A message attachment returned by the body endpoint. */
interface MessageBodyAttachment {
  part?: string;
  filename?: string;
  type?: string;
  size?: number;
}

/** A message body returned by the body endpoint. */
interface MessageBody {
  text?: string;
  html?: string;
  attachments?: MessageBodyAttachment[];
}

/** Collaborators the reply flow is handed. */
export interface ReplyOpenOptions {
  accounts: Array<OwnAddressAccount & { id?: string }>;
  openCompose: (draft: Record<string, unknown>) => unknown;
  getMessageBody: (id: string, remoteImages?: boolean, copyId?: string | null) => Promise<MessageBody | null>;
  replyAll?: boolean;
  /** True when the session that started the flow is gone (logout or another identity). */
  isStale?: () => boolean;
}

function messageIds(value: unknown): string[] {
  const text = Array.isArray(value) ? value.join(' ') : String(value || '');
  const ids: string[] = [];
  for (const match of text.matchAll(/<[^<>\r\n]+>/g)) {
    const id = match[0].trim();
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

/**
 * P1-15: Single source of truth for the In-Reply-To / References headers of a
 * reply to `message`.
 *
 * Both single-message and conversation-reader reply paths MUST
 * build these headers through this helper so the two reply paths produce byte-
 * identical output:
 *   - In-Reply-To = the parent Message-ID,
 *   - References  = existing References + existing In-Reply-To + parent
 *                   Message-ID, in that order, angle-bracketed, normalized and
 *                   de-duplicated (preserving first-seen order).
 *
 * Returns `{ inReplyTo, references }` where `references` is a space-joined
 * string or `null` when no Message-ID is available at all.
 */
export function buildReplyHeaders(message: ReplyMessageLike): { inReplyTo: string | null; references: string | null } {
  const inReplyTo = message?.message_id || null;
  const chain = [
    ...messageIds(message?.references || message?.thread_references),
    ...messageIds(message?.in_reply_to),
    ...messageIds(inReplyTo),
  ];
  // Dedup preserving first-seen order (messageIds already dedups within each
  // field, but the same id can appear in both References and In-Reply-To).
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const id of chain) {
    if (!seen.has(id)) { seen.add(id); ordered.push(id); }
  }
  const references = ordered.join(' ') || null;
  return { inReplyTo, references };
}

/** Normalize provider email/address fields before choosing reply recipients. */
function addressList(value: unknown): Array<{ name?: string; email?: string }> {
  let parsed: unknown = value;
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value); } catch { return []; }
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap(entry => {
    if (!entry || typeof entry !== 'object') return [];
    const email = typeof entry.email === 'string' ? entry.email.trim() : '';
    const address = typeof entry.address === 'string' ? entry.address.trim() : '';
    const resolved = email || address;
    if (!resolved) return [];
    return [{ ...(typeof entry.name === 'string' ? { name: entry.name } : {}), email: resolved }];
  });
}

function isAddressLike(value: unknown): value is { name?: unknown; email?: unknown } {
  return typeof value === 'object' && value !== null;
}

function parseAddressField(raw: unknown): string {
  try {
    const parsed: unknown = Array.isArray(raw) ? raw : JSON.parse(String(raw || '[]'));
    if (!Array.isArray(parsed)) return '';
    return parsed
      .map((entry: unknown) => {
        if (!isAddressLike(entry)) return '';
        const name = typeof entry.name === 'string' ? entry.name : '';
        const email = typeof entry.email === 'string' ? entry.email : '';
        return name ? `${name} <${email}>` : email;
      })
      .filter(Boolean)
      .join(', ');
  } catch { return ''; }
}

export async function openReplyFromMessage(message: ReplyMessageLike, { accounts, openCompose, getMessageBody, replyAll = false, isStale }: ReplyOpenOptions) {
  const replyToArr = addressList(message.reply_to);
  const replyTarget = (replyToArr.length && replyToArr[0].email)
    ? replyToArr[0]
    : { name: message.from_name || '', email: message.from_email || '' };
  const sender = replyTarget.email ? [replyTarget] : [];

  const myAccount = accounts.find(a => a.id === message.account_id);
  // P1-16: use the central own-identity resolver so Reply All self-exclusion
  // covers primary + aliases + delivery_addresses (Delivered-To / X-Original-To /
  // Envelope-To), matching backend `resolveOwnIdentityAddresses`. This prevents
  // Cc'ing the user's own catch-all / shared alias copy back to themselves.
  const myAddresses = collectOwnAddresses({ account: myAccount, message });

  const replySender = resolveReplySender({
    accountEmail: myAccount?.email_address,
    aliases: myAccount?.aliases || [],
    catchAllDomains: myAccount?.catch_all_domains,
    deliveryAddresses: message.delivery_addresses,
    toAddresses: message.to_addresses,
    ccAddresses: message.cc_addresses,
    fromEmail: message.from_email,
  });

  const allRecipients = (() => {
    try {
      const toArr = addressList(message.to_addresses);
      const ccArr = addressList(message.cc_addresses);
      const seen = new Set();
      return [...toArr, ...ccArr].filter(t => {
        const email = t.email?.toLowerCase();
        if (!email || myAddresses.has(email) || email === (replyTarget.email || '').toLowerCase() || seen.has(email)) return false;
        seen.add(email);
        return true;
      });
    } catch { return []; }
  })();

  // P1-15: build In-Reply-To / References via the single shared helper so this
  // path and MessagePane.jsx produce byte-identical reply headers.
  const { inReplyTo, references: referencesChain } = buildReplyHeaders(message);
  const rawSubject = (message.subject || '').trim();

  const replyBody = await getMessageBody(String(message.id), false, message.selectedCopyId || message.id).catch(() => null);
  const replyDate = message.date ? new Date(message.date).toLocaleString() : '';
  const replySafeName = (message.from_name || '').replace(/[\r\n]+/g, ' ');
  const replyFromStr = replySafeName
    ? `${replySafeName} <${message.from_email}>`
    : message.from_email || '';
  const quotedText = replyBody?.text
    ? `\n\n---\nOn ${replyDate}, ${replyFromStr} wrote:\n${replyBody.text.split('\n').map(l => '> ' + l).join('\n')}`
    : '';
  const quotedBodyHtml = replyBody?.html
    ? `<div style="border-left:3px solid var(--border,#ccc);padding-left:12px;margin-top:12px;color:var(--text-secondary,#666)"><p style="margin:0 0 6px;font-size:12px">On ${replyDate}, ${replyFromStr} wrote:</p>${replyBody.html}</div>`
    : null;

  // The body fetch above can outlive the session: never open a composer in the next one.
  if (isStale?.()) return;
  openCompose({
    to: sender,
    cc: replyAll ? allRecipients : [],
    subject: rawSubject.startsWith('Re:') ? rawSubject : rawSubject ? `Re: ${rawSubject}` : 'Re:',
    body: '',
    quotedBody: quotedText,
    quotedBodyHtml,
    inReplyTo,
    references: referencesChain,
    accountId: message.account_id,
    aliasId: replySender.aliasId,
    ...(replySender.fromAddress ? { fromAddress: replySender.fromAddress } : {}),
    isReply: true,
    isReplyAll: replyAll,
    originalFrom: sender,
    allRecipients,
    threadId: message.thread_key || message.thread_id || null,
    threadCacheId: message.thread_id || message.thread_key || null,
    conversationId: message.conversationId || message.conversation_id || null,
    // The server, not this helper, derives authoritative RFC/provider identity
    // from this physical row. selectedCopyId wins for a Conversation Reader copy.
    replyToMessageId: message.selectedCopyId || message.id || null,
    // A draft may outlive a MOVE that replaces its physical row. Preserve a
    // stable same-account RFC identity as a resolver fallback, never as a
    // cross-account provider identity.
    replyParentMessageId: message.message_id || null,
    replyParentAccountId: message.account_id || null,
  });
}

export async function openForwardFromMessage(message: ReplyMessageLike, { openCompose, getMessageBody, isStale }: Pick<ReplyOpenOptions, 'openCompose' | 'getMessageBody' | 'isStale'>) {
  const fwdBody = await getMessageBody(String(message.id), false, message.selectedCopyId || message.id).catch(() => null);
  const fwdDate = message.date ? new Date(message.date).toLocaleString() : '';
  const fwdSafeName = (message.from_name || '').replace(/[\r\n]+/g, ' ');
  const fwdFromStr = fwdSafeName
    ? `${fwdSafeName} <${message.from_email}>`
    : message.from_email || '';
  const safeSubject = (message.subject || '').replace(/[\r\n]+/g, ' ');
  const toStr = parseAddressField(message.to_addresses);
  const ccStr = parseAddressField(message.cc_addresses);

  const fwdText = `\n\n---------- Forwarded message ----------\nFrom: ${fwdFromStr}\nDate: ${fwdDate}\nSubject: ${safeSubject}${toStr ? `\nTo: ${toStr}` : ''}${ccStr ? `\nCc: ${ccStr}` : ''}\n\n${fwdBody?.text || ''}`;
  const fwdHtml = fwdBody?.html
    ? `<div style="border-left:3px solid var(--border,#ccc);padding-left:12px;margin-top:12px;color:var(--text-secondary,#666)"><p style="margin:0 0 6px;font-size:12px">---------- Forwarded message ----------<br>From: ${fwdFromStr}<br>Date: ${fwdDate}<br>Subject: ${safeSubject}${toStr ? `<br>To: ${toStr}` : ''}${ccStr ? `<br>Cc: ${ccStr}` : ''}</p>${fwdBody.html}</div>`
    : null;

  if (isStale?.()) return;
  openCompose({
    subject: message.subject?.startsWith('Fwd:') ? message.subject : `Fwd: ${message.subject}`,
    body: '',
    quotedBody: fwdText,
    quotedBodyHtml: fwdHtml,
    accountId: message.account_id,
    isForward: true,
    // Graph forwarding is provider-native too. Preserve the selected physical
    // copy and durable RFC fallback so `/send` can use createForward after MOVE.
    replyToMessageId: message.selectedCopyId || message.id || null,
    replyParentMessageId: message.message_id || null,
    replyParentAccountId: message.account_id || null,
    forwardedAttachments: (fwdBody?.attachments || []).map(att => ({
      messageId: message.id,
      part: att.part,
      filename: att.filename || 'attachment',
      type: att.type || 'application/octet-stream',
      size: att.size || 0,
    })),
  });
}
