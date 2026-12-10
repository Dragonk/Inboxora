import { describe, expect, it, vi } from 'vitest';

// The adapter never sees a token; the grant service is stubbed so the HTTP layer is what is exercised.
const tokenMock = vi.hoisted(() => vi.fn(async () => ({
  accessToken: 'graph-token-1', expiresAt: new Date(Date.now() + 3600_000), generation: 1, refreshed: false, scopes: [],
})));
vi.mock('../../providerTokenService.js', () => ({ getMicrosoftAccessToken: tokenMock }));
vi.mock('../../providerAuthService.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../providerAuthService.js')>()),
  microsoftConfigFromEnv: () => ({ clientId: 'client-1', clientSecret: 'secret-1', redirectUri: 'https://x/cb', tenantId: 'common' }),
}));

import {
  buildGraphEventICalendar,
  buildGraphSeriesICalendar,
  fetchGraphCalendarEventsPage,
  graphCalendarAllowsWrites,
  graphCalendarColor,
  graphEventGroupId,
  graphEventIsCancelled,
  graphRecurrenceRule,
  groupGraphEvents,
} from './graphCalendar.js';
import type { GraphEvent } from './graphCalendar.js';
import { projectCalendarResource } from '../../../utils/calendarRecurrence.js';

const api = { userId: 'user-1', connectionId: 'connection-1' };

function timed(overrides: Partial<GraphEvent> = {}): GraphEvent {
  return {
    id: 'AAMkAD-evt-1',
    iCalUId: 'standup@contoso.test',
    subject: 'Standup',
    start: { dateTime: '2026-09-01T09:00:00.0000000', timeZone: 'Europe/Warsaw' },
    end: { dateTime: '2026-09-01T09:30:00.0000000', timeZone: 'Europe/Warsaw' },
    ...overrides,
  };
}

describe('Graph recurrence becomes an RRULE', () => {
  it('maps every pattern type Graph defines', () => {
    expect(graphRecurrenceRule({ type: 'daily' }, { type: 'noEnd' })).toBe('RRULE:FREQ=DAILY');
    expect(graphRecurrenceRule({ type: 'daily', interval: 3 }, { type: 'noEnd' })).toBe('RRULE:FREQ=DAILY;INTERVAL=3');
    expect(graphRecurrenceRule(
      { type: 'weekly', daysOfWeek: ['monday', 'wednesday'], firstDayOfWeek: 'sunday' },
      { type: 'noEnd' },
    )).toBe('RRULE:FREQ=WEEKLY;BYDAY=MO,WE;WKST=SU');
    expect(graphRecurrenceRule({ type: 'absoluteMonthly', dayOfMonth: 15 }, { type: 'noEnd' }))
      .toBe('RRULE:FREQ=MONTHLY;BYMONTHDAY=15');
    expect(graphRecurrenceRule({ type: 'relativeMonthly', daysOfWeek: ['tuesday'], index: 'last' }, { type: 'noEnd' }))
      .toBe('RRULE:FREQ=MONTHLY;BYDAY=-1TU');
    expect(graphRecurrenceRule({ type: 'absoluteYearly', month: 9, dayOfMonth: 1 }, { type: 'noEnd' }))
      .toBe('RRULE:FREQ=YEARLY;BYMONTH=9;BYMONTHDAY=1');
    expect(graphRecurrenceRule({ type: 'relativeYearly', month: 11, daysOfWeek: ['thursday'], index: 'fourth' }, { type: 'noEnd' }))
      .toBe('RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=4TH');
  });

  it('maps the range to COUNT or an inclusive UTC UNTIL', () => {
    expect(graphRecurrenceRule({ type: 'daily' }, { type: 'numbered', numberOfOccurrences: 4 }))
      .toBe('RRULE:FREQ=DAILY;COUNT=4');
    expect(graphRecurrenceRule({ type: 'daily' }, { type: 'endDate', endDate: '2026-12-31' }))
      .toBe('RRULE:FREQ=DAILY;UNTIL=20261231T235959Z');
  });

  it('refuses a rule it cannot express rather than guessing', () => {
    expect(graphRecurrenceRule(null, { type: 'noEnd' })).toBeNull();
    expect(graphRecurrenceRule({ type: 'unknownKind' }, { type: 'noEnd' })).toBeNull();
    // A relative pattern with no day, an impossible month and a numbered range with no count are all
    // incomplete, and a half-built rule would silently move a meeting.
    expect(graphRecurrenceRule({ type: 'relativeMonthly', index: 'second' }, { type: 'noEnd' })).toBeNull();
    expect(graphRecurrenceRule({ type: 'absoluteYearly', month: 13 }, { type: 'noEnd' })).toBeNull();
    expect(graphRecurrenceRule({ type: 'daily' }, { type: 'numbered' })).toBeNull();
  });
});

describe('a Graph event becomes one iCalendar resource', () => {
  it('writes the wall time with its TZID and a real VTIMEZONE', () => {
    const raw = buildGraphEventICalendar(timed(), { defaultTimeZone: null });
    expect(raw).toBeTruthy();
    expect(raw).toContain('DTSTART;TZID=Europe/Warsaw:20260901T090000');
    expect(raw).toContain('DTEND;TZID=Europe/Warsaw:20260901T093000');
    expect(raw).toContain('BEGIN:VTIMEZONE');
    expect(raw).toContain('UID:standup@contoso.test');
    expect(raw).toContain('PRODID:-//Inboxora//Microsoft Graph adapter//EN');

    // A DST boundary in the covered window is what the VTIMEZONE is there for.
    const projected = projectCalendarResource(
      { id: 'row', calendar_id: 'cal', raw_ical: raw! }, new Date('2026-09-01T00:00:00Z'), new Date('2026-09-02T00:00:00Z'),
    );
    expect(projected.map(event => event.starts_at?.toISOString())).toEqual(['2026-09-01T07:00:00.000Z']);
  });

  it('keeps an all-day event date-valued', () => {
    const raw = buildGraphEventICalendar(timed({
      isAllDay: true,
      start: { dateTime: '2026-09-01T00:00:00.0000000', timeZone: 'UTC' },
      end: { dateTime: '2026-09-02T00:00:00.0000000', timeZone: 'UTC' },
    }));
    expect(raw).toContain('DTSTART;VALUE=DATE:20260901');
    expect(raw).toContain('DTEND;VALUE=DATE:20260902');
    expect(raw).not.toContain('TZID=UTC');
  });

  it('stores a UTC stamp as an instant, not a floating time', () => {
    const raw = buildGraphEventICalendar(timed({
      start: { dateTime: '2026-09-01T09:00:00.0000000', timeZone: 'UTC' },
      end: { dateTime: '2026-09-01T09:30:00.0000000', timeZone: 'UTC' },
    }));
    expect(raw).toContain('DTSTART:20260901T090000Z');
  });

  it('merges a master and its moved instance into one resource with a RECURRENCE-ID', () => {
    const master = timed({
      recurrence: { pattern: { type: 'weekly', daysOfWeek: ['tuesday'], interval: 1 }, range: { type: 'numbered', numberOfOccurrences: 4 } },
    });
    const occurrence: GraphEvent = {
      id: 'AAMkAD-evt-1_occ', seriesMasterId: 'AAMkAD-evt-1', type: 'occurrence',
      subject: 'Standup (moved)', originalStart: '2026-09-15T09:00:00.0000000',
      start: { dateTime: '2026-09-16T11:00:00.0000000', timeZone: 'Europe/Warsaw' },
      end: { dateTime: '2026-09-16T12:00:00.0000000', timeZone: 'Europe/Warsaw' },
    };
    const raw = buildGraphSeriesICalendar({ master, overrides: [occurrence], defaultTimeZone: null });
    expect(raw).toBeTruthy();
    expect(raw!.match(/BEGIN:VEVENT/g)).toHaveLength(2);
    expect(raw).toContain('RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=4');
    expect(raw).toContain('RECURRENCE-ID;TZID=Europe/Warsaw:20260915T090000');

    const projected = projectCalendarResource(
      { id: 'row', calendar_id: 'cal', raw_ical: raw! },
      new Date('2026-09-01T00:00:00Z'), new Date('2026-10-01T00:00:00Z'),
    );
    const starts = projected.map(event => event.starts_at?.toISOString());
    // The moved instance replaces its original slot and the rest of the series stands.
    expect(starts).toContain('2026-09-16T09:00:00.000Z');
    expect(starts).not.toContain('2026-09-15T07:00:00.000Z');
  });

  it('marks a cancelled event and maps attendees, organizer and a free/busy hint', () => {
    const raw = buildGraphEventICalendar(timed({
      isCancelled: true,
      showAs: 'free',
      organizer: { emailAddress: { address: 'boss@contoso.test', name: 'Boss' } },
      attendees: [
        { emailAddress: { address: 'a@contoso.test', name: 'A' }, status: { response: 'accepted' }, type: 'required' },
        { emailAddress: { address: 'b@contoso.test' }, status: { response: 'tentative' }, type: 'optional' },
      ],
    }));
    expect(raw).toContain('STATUS:CANCELLED');
    expect(raw).toContain('TRANSP:TRANSPARENT');
    expect(raw).toContain('ORGANIZER;CN=Boss:mailto:boss@contoso.test');
    expect(raw).toContain('ATTENDEE;CN=A;PARTSTAT=ACCEPTED:mailto:a@contoso.test');
    expect(raw).toContain('ATTENDEE;PARTSTAT=TENTATIVE;ROLE=OPT-PARTICIPANT:mailto:b@contoso.test');
  });

  it('carries an HTML body as an alternative description without losing the preview', () => {
    const raw = buildGraphEventICalendar(timed({
      body: { contentType: 'HTML', content: '<p>Agenda</p>' },
      bodyPreview: 'Agenda',
    }));
    expect(raw).toContain('X-ALT-DESC;FMTTYPE=text/html:<p>Agenda</p>');
    expect(raw).toContain('DESCRIPTION:Agenda');
  });

  it('groups instances with their master and a tombstone by its own id', () => {
    const master = timed();
    const occurrence: GraphEvent = { ...timed(), id: 'occ-1', seriesMasterId: 'AAMkAD-evt-1', type: 'occurrence' };
    const removed: GraphEvent = { id: 'AAMkAD-evt-2', '@removed': { reason: 'deleted' } };
    const groups = groupGraphEvents([master, occurrence, removed]);
    expect(groups.get('AAMkAD-evt-1')?.master?.id).toBe('AAMkAD-evt-1');
    expect(groups.get('AAMkAD-evt-1')?.overrides.map(event => event.id)).toEqual(['occ-1']);
    expect(groups.get('AAMkAD-evt-2')?.master?.id).toBe('AAMkAD-evt-2');
    expect(graphEventGroupId(occurrence)).toBe('AAMkAD-evt-1');
    expect(graphEventIsCancelled(removed)).toBe(true);
    expect(graphEventIsCancelled(master)).toBe(false);
  });
});

describe('Graph calendar permissions and colour', () => {
  it('treats an absent canEdit as not editable', () => {
    expect(graphCalendarAllowsWrites({ id: 'c', canEdit: true })).toBe(true);
    expect(graphCalendarAllowsWrites({ id: 'c', canEdit: false })).toBe(false);
    expect(graphCalendarAllowsWrites({ id: 'c' })).toBe(false);
  });

  it('prefers the hex colour and maps a named one otherwise', () => {
    expect(graphCalendarColor({ id: 'c', hexColor: '#aabbcc' })).toBe('#aabbcc');
    expect(graphCalendarColor({ id: 'c', color: 'lightBlue' })).toBe('#0f6cbd');
    expect(graphCalendarColor({ id: 'c' })).toBe('#0f6cbd');
  });
});

describe('the Graph event delta page', () => {
  const jsonResponse = (body: unknown, status = 200): Response => ({
    ok: status >= 200 && status < 300, status, headers: new Headers(), json: async () => body,
  } as Response);
  const deltaPage = (events: GraphEvent[], deltaLink = 'https://graph.microsoft.com/beta/me/calendars/cal-1/events/delta?$deltatoken=def') => ({
    value: events.map(event => ({ id: event.id })), '@odata.deltaLink': deltaLink,
  });
  const batchRequests = (init?: RequestInit) =>
    (JSON.parse(String(init?.body)) as { requests: Array<{ id: string; url: string }> }).requests;

  it('reads the delta from an explicitly selected contract version, and expands the reduced beta form in one batch', async () => {
    // GRAPH-02: the per-calendar delta's documented home is beta, while the stable version is what this projection
    // has always used. The beta form answers a reduced resource, so each changed event is read back in full through
    // one JSON `$batch` instead of one sequential GET per event.
    const calls: string[] = [];
    const batches: Array<Array<{ id: string; url: string }>> = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push(String(url));
      if (String(url).includes('/events/delta')) {
        return jsonResponse(deltaPage([timed()]));
      }
      if (String(url).endsWith('/$batch')) {
        const requests = batchRequests(init);
        batches.push(requests);
        return jsonResponse({ responses: requests.map(request => ({ id: request.id, status: 200, body: timed() })) });
      }
      throw new Error(`Unexpected request: ${url}`);
    }) as unknown as typeof fetch;

    process.env.GRAPH_CALENDAR_DELTA_VERSION = 'beta';
    try {
      const page = await fetchGraphCalendarEventsPage({ ...api, fetchImpl }, 'cal-1');
      expect(calls[0]).toContain('https://graph.microsoft.com/beta/me/calendars/cal-1/events/delta');
      // The expansion is what makes the reduced answer usable, and it goes to the stable resource in one batch.
      expect(calls.filter(call => call.endsWith('/$batch'))).toHaveLength(1);
      expect(batches[0]).toHaveLength(1);
      expect(batches[0]![0]!.url).toContain('/me/calendars/cal-1/events/AAMkAD-evt-1');
      expect(batches[0]![0]!.url).toContain('%24select=');
      expect(page.events[0]).toMatchObject({ id: 'AAMkAD-evt-1', subject: timed().subject });
      expect(page.deltaLink).toContain('$deltatoken=def');
    } finally {
      delete process.env.GRAPH_CALENDAR_DELTA_VERSION;
    }
  });

  it('expands a page larger than the batch limit in order, preserving every event and its identity', async () => {
    const events = Array.from({ length: 25 }, (_, index) => timed({ id: `evt-${index}`, subject: `Event ${index}` }));
    const batches: number[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      if (String(url).includes('/events/delta')) return jsonResponse(deltaPage(events));
      if (String(url).endsWith('/$batch')) {
        const requests = batchRequests(init);
        batches.push(requests.length);
        return jsonResponse({
          responses: requests.map(request => {
            const id = decodeURIComponent(request.url.split('/events/')[1]!.split('?')[0]!);
            const event = events.find(candidate => candidate.id === id)!;
            return { id: request.id, status: 200, body: event };
          }),
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    }) as unknown as typeof fetch;

    const page = await fetchGraphCalendarEventsPage({ ...api, fetchImpl }, 'cal-1');
    // 20 + 5: the documented per-batch ceiling, never exceeded.
    expect(batches).toEqual([20, 5]);
    expect(page.events.map(event => event.id)).toEqual(events.map(event => event.id));
    expect(page.events.map(event => event.subject)).toEqual(events.map(event => event.subject));
  });

  it('isolates a failed sub-request: a 404 becomes the tombstone, any other status fails the page', async () => {
    const events = [timed({ id: 'evt-gone' }), timed({ id: 'evt-throttled' }), timed({ id: 'evt-ok' })];
    const withStatuses = (statuses: Record<string, number>) => (async (url: string, init?: RequestInit) => {
      if (String(url).includes('/events/delta')) return jsonResponse(deltaPage(events));
      if (String(url).endsWith('/$batch')) {
        const requests = batchRequests(init);
        return jsonResponse({
          responses: requests.map(request => {
            const id = decodeURIComponent(request.url.split('/events/')[1]!.split('?')[0]!);
            const status = statuses[id] ?? 200;
            return {
              id: request.id,
              status,
              ...(status === 200 ? { body: events.find(event => event.id === id) } : { body: { error: { code: 'ItemNotFound', message: 'gone' } } }),
            };
          }),
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    }) as unknown as typeof fetch;

    // A 404 is a gone event, not a page-wide failure: the projection deletes the tombstone and the rest of the
    // page is still read.
    const page = await fetchGraphCalendarEventsPage({ ...api, fetchImpl: withStatuses({ 'evt-gone': 404 }) }, 'cal-1');
    expect(page.events).toEqual([
      { id: 'evt-gone', '@removed': { reason: 'deleted' } },
      events[1], events[2],
    ]);

    // A throttled sub-request keeps its typed error (and its retry hint), so the caller cannot advance the
    // cursor past an event it did not read. It is not mistaken for an expired delta token.
    await expect(fetchGraphCalendarEventsPage({ ...api, fetchImpl: withStatuses({ 'evt-throttled': 429 }) }, 'cal-1'))
      .rejects.toMatchObject({ code: 'RATE_LIMITED', retryable: true, status: 429 });
  });

  it('fails closed for an explicit v1.0 item-delta override before any HTTP request', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    process.env.GRAPH_CALENDAR_DELTA_VERSION = 'v1.0';
    try {
      await expect(fetchGraphCalendarEventsPage({ ...api, fetchImpl }, 'cal-1'))
        .rejects.toMatchObject({ code: 'VALIDATION_ERROR', status: 400 });
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      delete process.env.GRAPH_CALENDAR_DELTA_VERSION;
    }
  });

  it('does not convert a failed beta event expansion into a deletion tombstone', async () => {
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes('/events/delta')) {
        return jsonResponse({ value: [{ id: 'AAMkAD-evt-1', type: 'seriesMaster' }] });
      }
      if (String(url).endsWith('/$batch')) {
        const requests = batchRequests(init);
        return jsonResponse({
          responses: requests.map(request => ({
            id: request.id, status: 429, headers: { 'retry-after': '10' },
            body: { error: { code: 'TooManyRequests', message: 'throttled' } },
          })),
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    }) as unknown as typeof fetch;

    await expect(fetchGraphCalendarEventsPage({ ...api, fetchImpl }, 'cal-1'))
      .rejects.toMatchObject({ code: 'RATE_LIMITED', retryable: true });
    // The delta read and exactly one batch: no per-event fallback requests.
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});


it('does not invent a new DTSTAMP when the unchanged provider object lacks timestamps', () => {
  vi.useFakeTimers();
  try {
    const event = { id:'stable',start:{dateTime:'2026-09-27T09:00:00',timeZone:'UTC'},end:{dateTime:'2026-09-27T10:00:00',timeZone:'UTC'} };
    vi.setSystemTime(new Date('2026-09-27T00:00:00Z'));
    const first = buildGraphEventICalendar(event);
    vi.setSystemTime(new Date('2026-10-01T00:00:00Z'));
    expect(buildGraphEventICalendar(event)).toBe(first);
    expect(first).toContain('DTSTAMP:19700101T000000Z');
  } finally { vi.useRealTimers(); }
});
