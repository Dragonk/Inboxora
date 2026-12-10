/** Search external values, never JSON property names or serialization punctuation. */
function containsText(value: unknown, term: string, depth = 0): boolean {
  if (typeof value === 'string') return value.toLocaleLowerCase().includes(term);
  if (depth >= 16 || value === null || typeof value !== 'object') return false;
  const values: unknown[] = Array.isArray(value) ? value : Object.values(value);
  return values.some(item => containsText(item, term, depth + 1));
}
const SEARCH_FIELDS = ['summary', 'description', 'location', 'organizer', 'attendees'] as const;
export function eventMatchesSearch(event: object, term: string): boolean {
  const normalized = term.trim().toLocaleLowerCase();
  if (normalized.length === 0) return false;
  // Every event shape carries these fields (or none of them); the cast only
  // gives the lookup a key type without demanding an index signature.
  const fields = event as Partial<Record<typeof SEARCH_FIELDS[number], unknown>>;
  return SEARCH_FIELDS.some(key => containsText(fields[key], normalized));
}
