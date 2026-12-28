// Catch-all sender settings accept bare domains only: no scheme, wildcard, @,
// path or port. Sender addresses built from them must be bare dot-atom mailboxes
// on one of those exact domains, so header injection and display-name forms are
// rejected before they reach the transport.
const LOCAL_PART = /^[a-z0-9!#$%&'+/=^_`{|}~-]+(?:\.[a-z0-9!#$%&'+/=^_`{|}~-]+)*$/i;
const DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

export const MAX_CATCH_ALL_DOMAINS = 50;

/** Normalize a bare domain name, or return the validation error. */
function normalizeDomain(value: unknown): string | { error: string } {
  // Check before trimming so leading/trailing header controls cannot disappear.
  if (typeof value !== 'string' || CONTROL.test(value) || value.length > 253) {
    return { error: 'catch_all_domains contains an invalid domain' };
  }
  const domain = value.trim().toLowerCase();
  if (!domain || !domain.includes('.') || domain.length > 253
    || !domain.split('.').every(label => DOMAIN_LABEL.test(label))) {
    return { error: 'catch_all_domains contains an invalid bare domain' };
  }
  return domain;
}

/** Validate and normalize the optional per-account catch-all domain list. */
export function normalizeCatchAllDomains(input: unknown): string[] | { error: string } {
  if (!Array.isArray(input) || input.length > MAX_CATCH_ALL_DOMAINS) {
    return { error: `catch_all_domains must be an array of at most ${MAX_CATCH_ALL_DOMAINS} domains` };
  }
  const normalized: string[] = [];
  for (const value of input) {
    const domain = normalizeDomain(value);
    if (typeof domain !== 'string') return domain;
    normalized.push(domain);
  }
  return [...new Set(normalized)];
}

/** Read the account row's list defensively, keeping only valid normalized domains. */
export function allowedCatchAllDomains(account: { catch_all_domains?: unknown } | null | undefined): string[] {
  const raw = account?.catch_all_domains;
  if (!Array.isArray(raw)) return [];
  const domains: string[] = [];
  for (const value of raw) {
    const domain = normalizeDomain(value);
    if (typeof domain === 'string' && !domains.includes(domain)) domains.push(domain);
  }
  return domains;
}

/**
 * Validate a free-form catch-all sender address against an account's allowed
 * domains. Returns the normalized lowercase address or a descriptive error.
 */
export function normalizeCatchAllSenderAddress(
  value: unknown,
  catchAllDomains: readonly string[],
): string | { error: string } {
  if (typeof value !== 'string' || CONTROL.test(value) || value.length > 320) {
    return { error: 'Sender address contains invalid characters' };
  }
  const address = value.trim().toLowerCase();
  const parts = address.split('@');
  const [local, domain] = parts;
  if (address.length > 254 || parts.length !== 2 || !local || local.length > 64 || !LOCAL_PART.test(local)
    || !domain || domain.length > 253 || !domain.includes('.') || !domain.split('.').every(label => DOMAIN_LABEL.test(label))) {
    return { error: 'Sender address must be a bare email address' };
  }
  if (!catchAllDomains.includes(domain)) {
    return { error: 'Sender address domain is not enabled for catch-all sending on this account' };
  }
  return address;
}
