/**
 * iCalendar text helpers shared by the provider adapters (P09).
 *
 * RFC 5545 §3.3.11 escapes text values and §3.1 folds physical lines at 75
 * octets. Both are easy to get subtly wrong (a comma inside a SUMMARY, a
 * multi-byte character at the fold boundary), so the adapters share one tested
 * implementation instead of each carrying its own.
 */

/** Escape an iCalendar TEXT value (backslash, semicolon, comma, newline). */
export function escapeICalendarText(value: unknown): string {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n');
}

/** Escape a parameter value, quoting it when it contains a delimiter. */
export function escapeICalendarParameter(value: unknown): string {
  const text = String(value ?? '').replace(/[\r\n]/g, ' ');
  return /[;:,]/.test(text) ? `"${text.replace(/"/g, '')}"` : text;
}

/** UTF-8 octet length of one code point, without allocating. */
function utf8Length(character: string): number {
  const code = character.codePointAt(0) ?? 0;
  return code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
}

/**
 * Fold one logical line into physical lines of at most `firstLimit` octets
 * (first line) and `continuationLimit` octets (every line after the CRLF and
 * its leading space). One pass with a running octet count: each character is
 * measured once, so the cost is linear in the line length.
 */
export function foldICalendarLineWithLimits(line: string, firstLimit: number, continuationLimit: number): string {
  if (Buffer.byteLength(line, 'utf8') <= 75) return line;
  const chunks: string[] = [];
  let chunk = '';
  let chunkBytes = 0;
  let limit = firstLimit;
  for (const character of line) {
    const bytes = utf8Length(character);
    if (chunkBytes + bytes > limit) {
      chunks.push(chunk);
      chunk = character;
      chunkBytes = bytes;
      limit = continuationLimit;
    } else {
      chunk += character;
      chunkBytes += bytes;
    }
  }
  chunks.push(chunk);
  return chunks.join('\r\n ');
}

/** Fold one logical line into physical lines of at most 75 octets. */
export function foldICalendarLine(line: string): string {
  return foldICalendarLineWithLimits(line, 74, 74);
}

/** A `Date` as an iCalendar UTC date-time (`YYYYMMDDTHHMMSSZ`). */
export function formatICalendarUtc(value: Date): string {
  const pad = (part: number, size = 2) => String(part).padStart(size, '0');
  return `${pad(value.getUTCFullYear(), 4)}${pad(value.getUTCMonth() + 1)}${pad(value.getUTCDate())}`
    + `T${pad(value.getUTCHours())}${pad(value.getUTCMinutes())}${pad(value.getUTCSeconds())}Z`;
}

/** A `Date` as an iCalendar date-only value (`YYYYMMDD`). */
export function formatICalendarDate(value: Date): string {
  const pad = (part: number, size = 2) => String(part).padStart(size, '0');
  return `${pad(value.getUTCFullYear(), 4)}${pad(value.getUTCMonth() + 1)}${pad(value.getUTCDate())}`;
}
