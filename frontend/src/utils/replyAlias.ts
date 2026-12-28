import { allowedCatchAllDomains, validateCatchAllSenderAddress } from './catchAllSenders.ts';

/** A name/email entry as stored in a message address-list field. */
export interface AddressListEntry {
  name?: string | null;
  email?: string | null;
  address?: string | null;
}

export function parseAddressListField<T = AddressListEntry>(value: unknown): T[] {
  if (Array.isArray(value)) return value;
  try {
    const parsed: unknown = JSON.parse(String(value || '[]'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Extract a normalized lowercase email from a raw address string, handling
 * "Name <mail@example.com>" and bare "mail@example.com" forms.
 * Mirrors backend `conversationIngestEnvelope.js#normalizeAddress` so the
 * frontend own-identity set matches the server's classification exactly.
 */
function normalizeAddress(raw: unknown): string | null {
  if (!raw) return null;
  const s = String(raw).trim();
  const angleMatch = s.match(/<([^>]+)>/);
  if (angleMatch) return angleMatch[1].toLowerCase().trim();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) return s.toLowerCase().trim();
  return null;
}

/** Resolve both stored address shapes consistently, after normalization. */
function addressOf(value: unknown): string | null {
  if (value && typeof value === 'object') {
    const email = 'email' in value ? normalizeAddress(value.email) : null;
    return email || ('address' in value ? normalizeAddress(value.address) : null);
  }
  return typeof value === 'string' ? normalizeAddress(value) : null;
}

/**
 * P1-16: Central own-identity resolver for Reply All self-exclusion.
 *
 * Returns a Set of lowercase own addresses for the account + message pair,
 * comprising:
 *   - the account's primary email_address,
 *   - account aliases / send-as addresses,
 *   - the message's persisted `delivery_addresses` column, which already
 *     aggregates Delivered-To / X-Delivered-To / X-Original-To / Envelope-To
 *     headers parsed at ingest (see backend `parseDeliveryAddresses` and
 *     `conversationIngestEnvelope.resolveOwnIdentityAddresses`).
 *
 * This MUST stay in sync with the backend `resolveOwnIdentityAddresses` set so
 * that direction classification and Reply All self-exclusion agree on what is
 * "me". Without the delivery addresses, a catch-all / shared alias such as
 * `user+newsletter@example.com` would not be recognized as own and Reply All
 * would Cc the user's own copy back to themselves.
 */

/** An account alias / send-as address, as exposed by the accounts store. */
export interface ReplyAlias {
  id: string;
  email?: string | null;
}

export interface OwnAddressAccount {
  email_address?: string | null;
  aliases?: Array<ReplyAlias> | null;
  catch_all_domains?: string[] | null;
}

export interface OwnAddressMessage {
  delivery_addresses?: string | Array<{ email?: string | null; address?: string | null } | string> | null;
  to_addresses?: unknown;
  cc_addresses?: unknown;
}

function rawAddressList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

export function collectOwnAddresses({ account, message }: { account?: OwnAddressAccount | null; message?: OwnAddressMessage | null } = {}): Set<string> {
  const own = new Set<string>();
  const push = (value: unknown) => {
    const email = normalizeAddress(value);
    if (email) own.add(email);
  };

  if (account) {
    push(account.email_address);
    const aliases: Array<ReplyAlias | string> = Array.isArray(account.aliases) ? account.aliases : [];
    for (const alias of aliases) push(typeof alias === 'string' ? alias : alias?.email);
  }

  if (message) {
    for (const item of rawAddressList(message.delivery_addresses)) push(addressOf(item));
  }

  // With opt-in catch-all sending, every address on an allowed domain belongs
  // to this account. Delivery/To/Cc addresses there are own identities and must
  // not be copied back by Reply All.
  const catchAllDomains = account ? allowedCatchAllDomains(account) : [];
  if (message && catchAllDomains.length) {
    for (const raw of [message.delivery_addresses, message.to_addresses, message.cc_addresses]) {
      for (const item of rawAddressList(raw)) {
        const email = addressOf(item);
        if (!email) continue;
        const domain = email.slice(email.lastIndexOf('@') + 1);
        if (catchAllDomains.includes(domain)) own.add(email);
      }
    }
  }

  return own;
}

type ReplyAliasLookup = {
  aliases?: Array<ReplyAlias> | null;
  accountEmail?: string | null;
  deliveryAddresses?: unknown;
  toAddresses?: unknown;
  ccAddresses?: unknown;
  fromEmail?: string | null;
};

function configuredReplySender({
  aliases = [], accountEmail, deliveryAddresses, toAddresses, ccAddresses, fromEmail,
}: ReplyAliasLookup): { matched: boolean; aliasId: string | null } {
  const identities = new Map<string, string | null>();
  const primary = normalizeAddress(accountEmail);
  if (primary) identities.set(primary, null);
  for (const alias of aliases ?? []) {
    const email = normalizeAddress(alias.email);
    if (email && !identities.has(email)) identities.set(email, alias.id);
  }
  const delivered = parseAddressListField<unknown>(deliveryAddresses);
  // Ingest flattens final Delivered-To and original-recipient headers into one
  // list. A configured delivery alias is specific; the primary mailbox may only
  // be the final forwarding destination. Never let that generic primary entry
  // hide an original delivery/To/Cc alias and expose a different sender address.
  // Within visible headers, primary To still wins over an alias in Cc. From is
  // only a final fallback for continuing an outgoing conversation.
  for (const candidates of [
    delivered.filter(candidate => addressOf(candidate) !== primary),
    parseAddressListField<unknown>(toAddresses),
    parseAddressListField<unknown>(ccAddresses),
    delivered,
    [fromEmail],
  ]) {
    for (const candidate of candidates) {
      const email = addressOf(candidate);
      if (email && identities.has(email)) return { matched: true, aliasId: identities.get(email) ?? null };
    }
  }
  return { matched: false, aliasId: null };
}

/** Only configured identities may become From; delivery metadata cannot grant send-as rights. */
export function pickReplyAlias(input: ReplyAliasLookup): string | null {
  return configuredReplySender(input).aliasId;
}

export interface ReplySender {
  aliasId: string | null;
  fromAddress: string | null;
}

/**
 * Pick the reply sender: a configured alias or the primary mailbox first, then
 * an opt-in catch-all address from the message's delivery/To/Cc metadata.
 * From is intentionally excluded from catch-all matching.
 */
export function resolveReplySender({
  aliases = [], accountEmail, catchAllDomains, deliveryAddresses, toAddresses, ccAddresses, fromEmail,
}: ReplyAliasLookup & { catchAllDomains?: readonly string[] | null }): ReplySender {
  const configured = configuredReplySender({ aliases, accountEmail, deliveryAddresses, toAddresses, ccAddresses, fromEmail });
  if (configured.matched) return { aliasId: configured.aliasId, fromAddress: null };

  const allowed = allowedCatchAllDomains({ catch_all_domains: catchAllDomains });
  if (!allowed.length) return { aliasId: null, fromAddress: null };
  const primary = normalizeAddress(accountEmail);
  const delivered = parseAddressListField<unknown>(deliveryAddresses);
  for (const candidates of [
    delivered.filter(candidate => addressOf(candidate) !== primary),
    parseAddressListField<unknown>(toAddresses),
    parseAddressListField<unknown>(ccAddresses),
  ]) {
    for (const candidate of candidates) {
      const email = addressOf(candidate);
      if (!email) continue;
      const validated = validateCatchAllSenderAddress(email, allowed);
      if ('address' in validated) return { aliasId: null, fromAddress: validated.address };
    }
  }
  return { aliasId: null, fromAddress: null };
}
