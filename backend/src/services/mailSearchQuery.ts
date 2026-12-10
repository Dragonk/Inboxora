export interface SearchFilter { key: string; value: string; negate: boolean }
export interface SearchTerm { value: string; negate: boolean }

/**
 * Most positive free-text terms one search compiles. Every positive term adds
 * two more OR arms (and two parameters) to the local predicate, so an
 * unbounded query costs linearly in both planning and index probes.
 *
 * Negated terms are deliberately never truncated: dropping an exclusion would
 * silently widen the result set instead of narrowing it, which is a match
 * semantics change no cap can justify. One-character positive terms are
 * dropped (they match nearly every message and are what a user types while
 * still typing); one-character negated terms are kept for the same reason.
 */
export const MAX_SEARCH_TERMS = 8;

/** Dedupe (case-insensitive), drop 1-character positive terms and cap positives. */
export function boundSearchTerms(terms: readonly SearchTerm[]): SearchTerm[] {
  const seen = new Set<string>();
  const bounded: SearchTerm[] = [];
  let positives = 0;
  for (const term of terms) {
    if (!term.value) continue;
    const key = `${term.negate ? '-' : '+'}${term.value.toLocaleLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!term.negate) {
      if (term.value.length < 2) continue;
      if (positives >= MAX_SEARCH_TERMS) continue;
      positives++;
    }
    bounded.push(term);
  }
  return bounded;
}

/** Tokenize once: quotes delimit phrases, never become literal search characters. */
export function parseSearchQuery(raw: string): { filters: SearchFilter[]; terms: SearchTerm[] } {
  const tokens: Array<{ text: string; literal: boolean }> = [];
  let token = ''; let quoted = false; let literal = false;
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i];
    if (char === '\\' && (raw[i + 1] === '"' || raw[i + 1] === '\\')) { token += raw[++i]; }
    else if (char === '"') { if (!quoted && !token) literal = true; quoted = !quoted; }
    else if (/\s/.test(char) && !quoted) {
      if (token) tokens.push({ text: token, literal });
      token = ''; literal = false;
    } else token += char;
  }
  if (token) tokens.push({ text: token, literal });
  const filters: SearchFilter[] = []; const terms: SearchTerm[] = [];
  for (const { text, literal: isLiteral } of tokens) {
    let value = text;
    if (!value) continue;
    if (isLiteral) { terms.push({ value, negate: false }); continue; }
    if (value === '-') continue;
    const negate = value.startsWith('-');
    if (negate) value = value.slice(1);
    const operator = /^(from|to|subject|has|is|after|before|in):(.*)$/i.exec(value);
    if (operator) {
      if (operator[2].trim()) filters.push({ key: operator[1].toLowerCase(), value: operator[2].trim().toLowerCase(), negate });
    } else if (value) terms.push({ value, negate });
  }
  return { filters, terms: boundSearchTerms(terms) };
}

/** User text is literal, not a SQL LIKE pattern. */
export function escapeSearchLike(value: string): string { return value.replace(/[\\%_]/g, '\\$&'); }
