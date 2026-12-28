// Mirrors backend accountCatchAllDomains.ts validation so the composer and
// account settings can refuse invalid input before a request is made. The
// server remains authoritative.
const LOCAL_PART = /^[a-z0-9!#$%&'+/=^_`{|}~-]+(?:\.[a-z0-9!#$%&'+/=^_`{|}~-]+)*$/i;
const DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

export const MAX_CATCH_ALL_DOMAINS = 50;

/** Normalize a bare domain name, or return null when it is not acceptable. */
export function normalizeCatchAllDomain(value: unknown): string | null {
  // Check before trimming so leading/trailing header controls cannot disappear.
  if (typeof value !== 'string' || CONTROL.test(value) || value.length > 253) return null;
  const domain = value.trim().toLowerCase();
  if (!domain || !domain.includes('.') || domain.length > 253
    || !domain.split('.').every(label => DOMAIN_LABEL.test(label))) return null;
  return domain;
}

/** Read an account's configured domains defensively, keeping only valid unique entries. */
export function allowedCatchAllDomains(account: { catch_all_domains?: unknown } | null | undefined): string[] {
  const raw = account?.catch_all_domains;
  if (!Array.isArray(raw)) return [];
  const domains: string[] = [];
  for (const value of raw) {
    const domain = normalizeCatchAllDomain(value);
    if (domain && !domains.includes(domain)) domains.push(domain);
  }
  return domains;
}

export type CatchAllDomainsInputResult = { domains: string[] } | { error: 'invalid' | 'tooMany' };

/** Parse comma/semicolon/whitespace separated settings input into validated bare domains. */
export function parseCatchAllDomainsInput(value: string): CatchAllDomainsInputResult {
  const items = String(value || '').split(/[\s,;]+/).map(item => item.trim()).filter(Boolean);
  if (items.length > MAX_CATCH_ALL_DOMAINS) return { error: 'tooMany' };
  const domains: string[] = [];
  for (const item of items) {
    const domain = normalizeCatchAllDomain(item);
    if (!domain) return { error: 'invalid' };
    if (!domains.includes(domain)) domains.push(domain);
  }
  return { domains };
}

export type CatchAllAddressResult = { address: string } | { error: 'invalid' | 'domain' };

/** Validate a free-form catch-all From address against the account's allowed domains. */
export function validateCatchAllSenderAddress(
  value: unknown,
  catchAllDomains: readonly unknown[] | null | undefined,
): CatchAllAddressResult {
  if (typeof value !== 'string' || CONTROL.test(value) || value.length > 320) return { error: 'invalid' };
  const address = value.trim().toLowerCase();
  const parts = address.split('@');
  const [local, domain] = parts;
  if (address.length > 254 || parts.length !== 2 || !local || local.length > 64 || !LOCAL_PART.test(local)
    || !domain || domain.length > 253 || !domain.includes('.') || !domain.split('.').every(label => DOMAIN_LABEL.test(label))) {
    return { error: 'invalid' };
  }
  const allowed = Array.isArray(catchAllDomains)
    ? catchAllDomains.map(normalizeCatchAllDomain).filter((entry): entry is string => Boolean(entry))
    : [];
  if (!allowed.includes(domain)) return { error: 'domain' };
  return { address };
}

export interface ComposeSenderAccount {
  id: string;
  catch_all_domains?: unknown;
}

export interface ComposeSenderValue {
  accountId: string;
  aliasId: string | null;
  fromAddress: string | null;
}

/** Parse a compose From selection value (`account:`, `alias:`, or `catchall:`). */
export function resolveComposeSenderValue(value: string | null | undefined): ComposeSenderValue {
  if (!value) return { accountId: '', aliasId: null, fromAddress: null };
  if (value.startsWith('alias:')) {
    const parts = value.split(':');
    return { aliasId: parts[1], accountId: parts[2], fromAddress: null };
  }
  if (value.startsWith('catchall:')) {
    const end = value.lastIndexOf(':');
    if (end > 'catchall:'.length) {
      return {
        accountId: value.slice(end + 1),
        aliasId: null,
        fromAddress: value.slice('catchall:'.length, end),
      };
    }
    return { accountId: '', aliasId: null, fromAddress: null };
  }
  return { accountId: value.replace('account:', ''), aliasId: null, fromAddress: null };
}

export interface ComposeSenderResolution {
  value: ComposeSenderValue;
  domains: string[];
  validationError: 'invalid' | 'domain' | null;
  fromAddress: string | null;
  showCustomInput: boolean;
  scopeKey: string;
}

/** Resolve the live catch-all sender selection shown and submitted by the composer. */
export function resolveComposeSender(
  fromValue: string,
  accounts: ReadonlyArray<ComposeSenderAccount>,
  hasCustomInput = false,
): ComposeSenderResolution {
  const value = resolveComposeSenderValue(fromValue);
  const account = accounts.find(candidate => candidate.id === value.accountId);
  const domains = allowedCatchAllDomains(account);
  const validation = value.fromAddress !== null
    ? validateCatchAllSenderAddress(value.fromAddress, domains)
    : null;
  const validationError = validation && !('address' in validation) ? validation.error : null;
  const fromAddress = validation && 'address' in validation ? validation.address : null;
  return {
    value,
    domains,
    validationError,
    fromAddress,
    showCustomInput: domains.length > 0 || hasCustomInput || value.fromAddress !== null,
    scopeKey: value.fromAddress !== null ? `account:${value.accountId}` : fromValue,
  };
}

/** Build the sender fields submitted by a compose or draft request. */
export function composeSenderRequest(
  fromValue: string,
  accounts: ReadonlyArray<ComposeSenderAccount>,
): { accountId: string; aliasId?: string; fromAddress?: string } {
  const resolved = resolveComposeSender(fromValue, accounts);
  return {
    accountId: resolved.value.accountId,
    ...(resolved.value.aliasId ? { aliasId: resolved.value.aliasId } : {}),
    ...(resolved.fromAddress ? { fromAddress: resolved.fromAddress } : {}),
  };
}

/** Persist catch-all domains only while the account switch is enabled. */
export function catchAllDomainsForSave(
  enabled: boolean,
  input: string,
): { domains: string[] } | { error: 'invalid' | 'tooMany' } {
  if (!enabled) return { domains: [] };
  const parsed = parseCatchAllDomainsInput(input);
  if ('error' in parsed) return parsed;
  if (!parsed.domains.length) return { error: 'invalid' };
  return { domains: parsed.domains };
}
