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
