import { query } from './db.js';
import type { EmailAccountRow } from './imapManager.js';
import { allowedCatchAllDomains, normalizeCatchAllSenderAddress } from './accountCatchAllDomains.js';

export type SenderIdentity = {
  aliasId: string | null;
  fromName: string | null | undefined;
  fromEmail: string;
  fromReplyTo: string | null;
  fromSignature: string | null | undefined;
  /** Normalized ad-hoc catch-all address selected as the sender, if any. */
  fromAddress: string | null;
};

/** Resolve an explicitly selected sender without silently changing identity. */
export async function resolveSenderIdentity(
  account: EmailAccountRow,
  aliasId?: string | null,
  fromAddress?: string | null,
): Promise<SenderIdentity> {
  const fallback: SenderIdentity = {
    aliasId: null,
    fromName: account.sender_name || account.name,
    fromEmail: account.email_address || '',
    fromReplyTo: null,
    fromSignature: account.signature,
    fromAddress: null,
  };
  if (fromAddress !== undefined && fromAddress !== null && typeof fromAddress !== 'string') {
    throw Object.assign(new Error('fromAddress must be a string'), { status: 400 });
  }
  const customAddress = typeof fromAddress === 'string' && fromAddress.length > 0 ? fromAddress : null;
  if (aliasId && customAddress !== null) {
    throw Object.assign(new Error('Select either a sender alias or a custom From address, not both'), {
      status: 400,
      code: 'SENDER_IDENTITY_CONFLICT',
    });
  }
  if (!aliasId && customAddress === null) return fallback;

  if (aliasId) {
    const aliasResult = await query<{ name?: string | null; email?: string | null; reply_to?: string | null; signature?: string | null }>(
      'SELECT name, email, reply_to, signature FROM account_aliases WHERE id = $1 AND account_id = $2',
      [aliasId, account.id],
    );
    const alias = aliasResult.rows[0];
    if (!alias) throw Object.assign(new Error('Selected sender alias is unavailable'), { status: 409 });
    return {
      aliasId,
      fromName: alias.name,
      fromEmail: alias.email || '',
      fromReplyTo: alias.reply_to || null,
      fromSignature: alias.signature === null ? account.signature : alias.signature,
      fromAddress: null,
    };
  }

  const normalized = normalizeCatchAllSenderAddress(customAddress, allowedCatchAllDomains(account));
  if (typeof normalized !== 'string') {
    throw Object.assign(new Error(normalized.error), { status: 400, code: 'CATCH_ALL_SENDER_NOT_ALLOWED' });
  }
  return {
    aliasId: null,
    fromName: account.sender_name || account.name,
    fromEmail: normalized,
    fromReplyTo: null,
    fromSignature: account.signature,
    fromAddress: normalized,
  };
}
