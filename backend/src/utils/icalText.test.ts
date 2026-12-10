import { describe, expect, it } from 'vitest';
import { foldICalendarLine, foldICalendarLineWithLimits } from './icalText.js';

// The previous implementation, kept as the byte-identical reference.
function referenceFold(line: string): string {
  if (Buffer.byteLength(line, 'utf8') <= 75) return line;
  const chunks: string[] = [];
  let chunk = '';
  for (const character of line) {
    if (Buffer.byteLength(chunk + character, 'utf8') > 74) {
      chunks.push(chunk);
      chunk = character;
    } else chunk += character;
  }
  chunks.push(chunk);
  return chunks.join('\r\n ');
}

const unfold = (folded: string) => folded.replace(/\r\n[ \t]/g, '');

const corpus: Array<[string, string]> = [
  ['short', 'SUMMARY:hello'],
  ['multibyte boundary', 'A'.repeat(60) + 'ż'.repeat(7) + '🚀'],
  ['76 ascii octets', 'A'.repeat(76)],
  ['long ascii', 'DESCRIPTION:' + 'word '.repeat(100)],
  ['2-byte characters', 'SUMMARY:' + 'ż'.repeat(120)],
  ['4-byte characters', 'SUMMARY:' + '🚀'.repeat(80)],
  ['mixed UTF-8', 'DESCRIPTION:' + 'Zażółć gęślą jaźń 🚀 '.repeat(40)],
  ['combining marks', 'SUMMARY:e\u0301'.repeat(60)],
];

describe('foldICalendarLine', () => {
  it.each(corpus)('is byte-identical to the previous folding for %s', (_label, line) => {
    expect(foldICalendarLine(line)).toBe(referenceFold(line));
  });

  it('round-trips long UTF-8 lines through unfolding', () => {
    for (const [, line] of corpus) {
      const folded = foldICalendarLine(line);
      expect(unfold(folded)).toBe(line);
      expect(folded).not.toContain('\uFFFD');
      for (const physical of folded.split('\r\n')) {
        expect(Buffer.byteLength(physical, 'utf8')).toBeLessThanOrEqual(75);
      }
    }
  });

  it('folds a very long line in one pass', () => {
    const line = 'DESCRIPTION:' + 'Zażółć 🚀 '.repeat(100_000);
    const started = performance.now();
    const folded = foldICalendarLine(line);
    const elapsed = performance.now() - started;
    expect(unfold(folded)).toBe(line);
    // A quadratic fold would spend minutes on ~1.1M characters; one pass is
    // milliseconds. The bound is deliberately generous for loaded CI hosts.
    expect(elapsed).toBeLessThan(2000);
  });

  it('keeps the first line at 74 octets but allows 75 for invitations', () => {
    const line = 'X:' + 'A'.repeat(100);
    const shared = foldICalendarLineWithLimits(line, 74, 74).split('\r\n');
    const invitation = foldICalendarLineWithLimits(line, 75, 74).split('\r\n');
    expect(Buffer.byteLength(shared[0], 'utf8')).toBeLessThanOrEqual(74);
    expect(Buffer.byteLength(invitation[0], 'utf8')).toBe(75);
    for (const physical of [...shared.slice(1), ...invitation.slice(1)]) {
      expect(Buffer.byteLength(physical, 'utf8')).toBeLessThanOrEqual(75);
    }
  });
});
