import { describe, expect, it } from 'vitest';
import { calendarResourceComponents, calendarResources, mergeCalendarResource, projectCalendarResource, rruleFromCalendarResource, setSeriesRecurrence, truncateSeriesBefore } from './calendarRecurrence.js';
import { parseCalendarEvent } from './ical.js';
import type { ParsedICalendarEvent } from './ical.js';
import type { ProjectedEvent } from './calendarRecurrence.js';

function mustParse(raw: string): ParsedICalendarEvent {
  const event = parseCalendarEvent(raw);
  if (!event) throw new Error('expected the fixture to parse');
  return event;
}

function startIso(event: ProjectedEvent): string {
  if (!event.starts_at) throw new Error('expected a projected start date');
  return event.starts_at.toISOString();
}

function findEvent(events: ProjectedEvent[], summary: string): ProjectedEvent {
  const found = events.find(event => event.summary === summary);
  if (!found) throw new Error('expected the projected event');
  return found;
}

function mustTruncate(raw: string, recurrenceId: string): { raw: string; empty: boolean } {
  const result = truncateSeriesBefore(raw, recurrenceId);
  if (!result) throw new Error('expected the series to truncate');
  return result;
}

const resource = (extra: string = '', exception: string = '') => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:series', 'DTSTART;TZID=Europe/Warsaw:20260322T090000', 'DTEND;TZID=Europe/Warsaw:20260322T100000', 'RRULE:FREQ=WEEKLY;COUNT=4', 'SUMMARY:Weekly', 'DESCRIPTION:Full agenda', extra, 'END:VEVENT', exception, 'END:VCALENDAR'].filter(Boolean).join('\r\n');
const row = (raw: string) => ({ id: 'row', calendar_id: 'cal', raw_ical: raw });
const from = new Date('2026-03-01'), to = new Date('2026-05-01');
describe('recurring calendar resources', () => {
 it('expands a series across DST while preserving wall time and descriptions', () => {
   const events = projectCalendarResource(row(resource()), from, to);
   expect(events.map(startIso)).toEqual(['2026-03-22T08:00:00.000Z', '2026-03-29T07:00:00.000Z', '2026-04-05T07:00:00.000Z', '2026-04-12T07:00:00.000Z']);
   expect(events.every(event => event.description === 'Full agenda' && event.series_id === 'row')).toBe(true);
   expect(projectCalendarResource(row(resource()), new Date('2026-05-01'), new Date('2026-06-01'))).toEqual([]);
 });
 it('honors excluded dates and moved exceptions, grouping by UID on import', () => {
   const exception = ['BEGIN:VEVENT', 'UID:series', 'RECURRENCE-ID;TZID=Europe/Warsaw:20260405T090000', 'DTSTART;TZID=Europe/Warsaw:20260406T110000', 'DTEND;TZID=Europe/Warsaw:20260406T120000', 'SUMMARY:Moved', 'END:VEVENT'].join('\r\n');
   const raw = resource('EXDATE;TZID=Europe/Warsaw:20260329T090000', exception);
   expect(calendarResources(raw)).toHaveLength(1);
   expect(parseCalendarEvent(raw)?.uid).toBe('series');
   const events = projectCalendarResource(row(raw), from, to);
   expect(events).toHaveLength(3);
   expect(startIso(findEvent(events, 'Moved'))).toBe('2026-04-06T09:00:00.000Z');
 });
 it('shares one parsed VTIMEZONE across every event group', () => {
   const timezone = ['BEGIN:VTIMEZONE', 'TZID:Europe/Warsaw', 'BEGIN:STANDARD', 'DTSTART:19701025T030000', 'TZOFFSETFROM:+0200', 'TZOFFSETTO:+0100', 'END:STANDARD', 'BEGIN:DAYLIGHT', 'DTSTART:19700329T020000', 'TZOFFSETFROM:+0100', 'TZOFFSETTO:+0200', 'END:DAYLIGHT', 'END:VTIMEZONE'].join('\r\n');
   const event = (uid: string, day: string) => ['BEGIN:VEVENT', `UID:${uid}`, `DTSTART;TZID=Europe/Warsaw:202601${day}T090000`, `SUMMARY:${uid}`, 'END:VEVENT'].join('\r\n');
   const raw = ['BEGIN:VCALENDAR', 'VERSION:2.0', timezone, event('series-a', '01'), event('series-b', '02'), 'END:VCALENDAR'].join('\r\n');
   const groups = calendarResourceComponents(raw);
   expect(groups).toHaveLength(2);
   const zones = groups.map(group => group.getFirstSubcomponent('vtimezone'));
   expect(zones[0]).not.toBeNull();
   // The same parsed jCal array is reused: the zone is parsed once, not deep-cloned per group.
   expect(zones[0]!.jCal).toBe(zones[1]!.jCal);
   for (const group of groups) expect(group.toString()).toContain('BEGIN:VTIMEZONE');
 });

 it('writes a cancellation at the occurrence it names, not at the series start', () => {
   const replacement = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:series', 'DTSTART;TZID=Europe/Warsaw:20260322T090000', 'DTEND;TZID=Europe/Warsaw:20260322T100000', 'SUMMARY:Weekly', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
   const merged = mergeCalendarResource(resource(), replacement, '2026-04-05T09:00:00', true);
   // iTIP clients pair the CANCEL with the instance named by RECURRENCE-ID.
   expect(merged).toMatch(/RECURRENCE-ID;TZID=Europe\/Warsaw:20260405T090000/);
   expect(merged).toMatch(/DTSTART;TZID=Europe\/Warsaw:20260405T090000/);
   expect(merged).toMatch(/DTEND;TZID=Europe\/Warsaw:20260405T100000/);
   expect(merged).toMatch(/STATUS:CANCELLED/);
 });
 it('deduplicates an exception that spells the same occurrence in another zone form', () => {
   // The rule yields 2026-03-29 09:00 Europe/Warsaw (07:00Z, after the DST switch),
   // while the exception names the same instant in UTC. Both are one occurrence.
   const exception = ['BEGIN:VEVENT', 'UID:series', 'RECURRENCE-ID:20260329T070000Z', 'DTSTART;TZID=Europe/Warsaw:20260329T110000', 'DTEND;TZID=Europe/Warsaw:20260329T120000', 'SUMMARY:Moved', 'END:VEVENT'].join('\r\n');
   const events = projectCalendarResource(row(resource('', exception)), from, to);
   expect(events.filter(event => event.summary === 'Moved')).toHaveLength(1);
   expect(events).toHaveLength(4);
 });
 it('edits and cancels one instance without removing recurrence or alarms', () => {
   const raw = resource('BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nDESCRIPTION:Reminder\r\nEND:VALARM');
   const replacement = resource().replace('SUMMARY:Weekly','SUMMARY:Changed').replace('20260322T090000','20260329T120000').replace('20260322T100000','20260329T130000');
   const edited = mergeCalendarResource(raw, replacement, '2026-03-29T09:00:00');
   const events = projectCalendarResource(row(edited), from, to);
   expect(events).toHaveLength(4); expect(events.filter(event => event.summary === 'Changed')).toHaveLength(1);
   expect(edited).toContain('BEGIN:VALARM');
   const cancelled = mergeCalendarResource(edited, replacement, '2026-03-29T09:00:00', true);
   expect(projectCalendarResource(row(cancelled), from, to)).toHaveLength(3);
 });
});

// A description is displayed by the same sanitized HTML pipeline as a mail body,
// so an HTML alternative is preserved as markup (not flattened to text) and is
// cleaned on the way out of the parser: scripts and event handlers never reach
// the client, while the formatting the sender wrote survives.
it('keeps an HTML-only description as sanitized mail-like markup', () => {
 const raw = resource().replace('DESCRIPTION:Full agenda', 'X-ALT-DESC;FMTTYPE=text/html:<p>Plan &amp; details</p><script>hidden()</script><p><a href="javascript:alert(1)" onclick="x()">Next</a></p>');
 const expected = '<p>Plan &amp; details</p><p><a rel="noopener noreferrer" target="_blank">Next</a></p>';
 expect(projectCalendarResource(row(raw), from, to)[0].description).toBe(expected);
 expect(mustParse(raw).description).toBe(expected);
});

it('stores a plain-text description verbatim and sanitizes raw markup in DESCRIPTION', () => {
 expect(mustParse(resource()).description).toBe('Full agenda');
 const raw = resource().replace('DESCRIPTION:Full agenda', 'DESCRIPTION:<p>Line one</p><p>Line&nbsp;two</p><script>bad()</script>');
 expect(mustParse(raw).description).toBe('<p>Line one</p><p>Line\u00a0two</p>');
});

// "Cancel this and every following occurrence".
//
// The natural-looking implementation is an exception carrying
// `RECURRENCE-ID;RANGE=THISANDFUTURE` with `STATUS:CANCELLED`, and it does *nothing* here:
// a cancelled range exception left the series unchanged when measured, while a range
// exception does reschedule the tail. Truncating the rule with UNTIL is what actually ends
// the series, and it is what other calendars write, so the result stays portable.
describe('cancelling a series from an occurrence onward', () => {
  const seriesWith = (extra: string[] = []) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:s',
    'DTSTART;TZID=Europe/Warsaw:20260105T090000', 'DTEND;TZID=Europe/Warsaw:20260105T100000',
    'RRULE:FREQ=DAILY;COUNT=10', 'SUMMARY:Daily', 'END:VEVENT', ...extra, 'END:VCALENDAR'].join('\r\n');
  const starts = (raw: string) => projectCalendarResource(row(raw), new Date('2026-01-01'), new Date('2026-03-01'))
    .map(event => startIso(event).slice(5, 16));

  it('ends the series just before the named occurrence', () => {
    const result = mustTruncate(seriesWith(), '2026-01-09T09:00:00');
    expect(starts(result.raw)).toEqual(['01-05T08:00', '01-06T08:00', '01-07T08:00', '01-08T08:00']);
    expect(result.empty).toBe(false);
  });

  it('reports that cutting at the first occurrence leaves nothing', () => {
    const result = mustTruncate(seriesWith(), '2026-01-05T09:00:00');
    expect(starts(result.raw)).toEqual([]);
    expect(result.empty).toBe(true);
  });

  it('keeps an earlier moved instance and drops the ones past the cut', () => {
    const earlier = ['BEGIN:VEVENT', 'UID:s', 'RECURRENCE-ID;TZID=Europe/Warsaw:20260106T090000',
      'DTSTART;TZID=Europe/Warsaw:20260106T150000', 'DTEND;TZID=Europe/Warsaw:20260106T160000', 'SUMMARY:Early', 'END:VEVENT'];
    const later = ['BEGIN:VEVENT', 'UID:s', 'RECURRENCE-ID;TZID=Europe/Warsaw:20260112T090000',
      'DTSTART;TZID=Europe/Warsaw:20260112T150000', 'DTEND;TZID=Europe/Warsaw:20260112T160000', 'SUMMARY:Later', 'END:VEVENT'];
    const result = mustTruncate(seriesWith([...earlier, ...later]), '2026-01-09T09:00:00');
    // The moved instance before the cut survives at its moved time; the one after is gone.
    expect(starts(result.raw)).toEqual(['01-05T08:00', '01-06T14:00', '01-07T08:00', '01-08T08:00']);
  });

  it('handles a date-valued series without leaving the boundary occurrence behind', () => {
    const raw = seriesWith().replace('DTSTART;TZID=Europe/Warsaw:20260105T090000', 'DTSTART;VALUE=DATE:20260105')
      .replace('DTEND;TZID=Europe/Warsaw:20260105T100000', 'DTEND;VALUE=DATE:20260106');
    const result = mustTruncate(raw, '2026-01-09');
    expect(projectCalendarResource(row(result.raw), new Date('2026-01-01'), new Date('2026-03-01')).map(event => startIso(event).slice(5, 10)))
      .toEqual(['01-05', '01-06', '01-07', '01-08']);
  });

  it('drops COUNT when it sets UNTIL, because a rule may carry only one end', () => {
    // RFC 5545 forbids UNTIL and COUNT together, and leaving both would tell a client that the series both
    // ends at a boundary and produces the original number of occurrences.
    const result = mustTruncate(seriesWith(), '2026-01-09T09:00:00');
    const rule = result.raw.split('\r\n').find(line => line.startsWith('RRULE:'));
    // The series starts at 09:00 Europe/Warsaw, so the instant before the 9 January occurrence is
    // 07:59:59 UTC.
    expect(rule).toContain('UNTIL=20260109T075959Z');
    expect(rule).not.toContain('COUNT=');
  });

  it('reports nothing to truncate for an event that does not recur', () => {
    expect(truncateSeriesBefore(seriesWith().replace('RRULE:FREQ=DAILY;COUNT=10\r\n', ''), '2026-01-09T09:00:00')).toBeNull();
  });
});

describe('series recurrence editing', () => {
  const series = (extra = '') => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:s', 'DTSTART;TZID=Europe/Warsaw:20260105T090000', 'DTEND;TZID=Europe/Warsaw:20260105T100000', 'RRULE:FREQ=WEEKLY;BYDAY=MO', 'SUMMARY:Standup', extra, 'END:VEVENT', 'END:VCALENDAR'].filter(Boolean).join('\r\n');

  it('reads the master rule back out of a resource', () => {
    expect(rruleFromCalendarResource(series())).toBe('FREQ=WEEKLY;BYDAY=MO');
    expect(rruleFromCalendarResource(series().replace('RRULE:FREQ=WEEKLY;BYDAY=MO\r\n', ''))).toBeNull();
    expect(rruleFromCalendarResource(null)).toBeNull();
  });

  it('replaces the rule while keeping editor-owned fields', () => {
    const updated = setSeriesRecurrence(series(), 'FREQ=MONTHLY;INTERVAL=2');
    expect(updated).not.toBeNull();
    expect(updated).toContain('RRULE:FREQ=MONTHLY;INTERVAL=2');
    expect(updated).toContain('SUMMARY:Standup');
    expect(rruleFromCalendarResource(updated)).toBe('FREQ=MONTHLY;INTERVAL=2');
  });

  it('clearing the rule drops RECURRENCE-ID overrides that no longer describe anything', () => {
    const exception = ['BEGIN:VEVENT', 'UID:s', 'RECURRENCE-ID;TZID=Europe/Warsaw:20260112T090000', 'DTSTART;TZID=Europe/Warsaw:20260112T110000', 'DTEND;TZID=Europe/Warsaw:20260112T120000', 'SUMMARY:Moved', 'END:VEVENT'].join('\r\n');
    const withException = series().replace('END:VCALENDAR', `${exception}\r\nEND:VCALENDAR`);
    expect(calendarResources(withException)).toHaveLength(1);
    const cleared = setSeriesRecurrence(withException, null);
    expect(cleared).not.toBeNull();
    expect(rruleFromCalendarResource(cleared)).toBeNull();
    expect(cleared).not.toContain('RECURRENCE-ID');
    expect(cleared).not.toContain('SUMMARY:Moved');
  });

  it('leaves the resource untouched when it cannot be parsed', () => {
    expect(setSeriesRecurrence('not an icalendar document', 'FREQ=DAILY')).toBeNull();
    expect(setSeriesRecurrence(null, 'FREQ=DAILY')).toBeNull();
  });
});
