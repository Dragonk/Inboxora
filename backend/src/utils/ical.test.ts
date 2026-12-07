import { describe, expect, it, vi } from 'vitest';
import { parseCalendarEvent } from './ical.js';

// RFC 5545 permits forms this parser used to reject outright: a floating time,
// an event with neither DTEND nor DURATION, and a TZID the resource does not define.
const event = (lines: string[]) => [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:floating@example.test', ...lines, 'END:VEVENT', 'END:VCALENDAR',
].join('\r\n');

describe('parseCalendarEvent accepted forms', () => {
  it('reads a floating time as UTC instead of dropping the event', () => {
    const parsed = parseCalendarEvent(event(['DTSTART:20260915T090000', 'DTEND:20260915T100000', 'SUMMARY:Floating']));
    expect(parsed?.startsAt.toISOString()).toBe('2026-09-15T09:00:00.000Z');
    expect(parsed?.endsAt.toISOString()).toBe('2026-09-15T10:00:00.000Z');
  });

  it('accepts a timed event without DTEND or DURATION as instantaneous', () => {
    const parsed = parseCalendarEvent(event(['DTSTART:20260915T090000', 'SUMMARY:Instant']));
    expect(parsed?.startsAt.toISOString()).toBe('2026-09-15T09:00:00.000Z');
    expect(parsed?.endsAt.toISOString()).toBe('2026-09-15T09:00:00.000Z');
  });

  it('still refuses an explicit end that is not after the start', () => {
    expect(parseCalendarEvent(event(['DTSTART:20260915T090000', 'DTEND:20260915T090000']))).toBeNull();
  });

  it('falls back to floating time for an unknown TZID with a warning', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const parsed = parseCalendarEvent(event(['DTSTART;TZID=Mars/Olympus:20260915T090000', 'DTEND;TZID=Mars/Olympus:20260915T100000']));
      expect(parsed?.startsAt.toISOString()).toBe('2026-09-15T09:00:00.000Z');
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
