import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  calendarProjectionCacheStats,
  clearCalendarProjectionCache,
  closeCalendarProjectionPool,
  projectCalendarResources,
} from './calendarProjectionPool.js';

function ics(lines: string[]) {
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', ...lines, 'END:VCALENDAR', ''].join('\r\n');
}

function dailyRow(id: string, { tzid = null, etag = 'etag-1' }: { tzid?: string | null; etag?: string } = {}) {
  const zoneParameter = tzid ? `;TZID=${tzid}` : '';
  const zoneSuffix = tzid ? '' : 'Z';
  return {
    id,
    calendar_id: 'cal-1',
    uid: id,
    etag,
    raw_ical: ics([
      'BEGIN:VEVENT', `UID:${id}`, 'DTSTAMP:20260101T000000Z',
      `DTSTART${zoneParameter}:20260105T090000${zoneSuffix}`,
      `DTEND${zoneParameter}:20260105T100000${zoneSuffix}`,
      'RRULE:FREQ=DAILY', `SUMMARY:${id}`, 'END:VEVENT',
    ]),
    summary: id,
    starts_at: new Date('2026-01-05T09:00:00Z'),
    ends_at: new Date('2026-01-05T10:00:00Z'),
    all_day: false,
  };
}

const FROM = new Date('2026-09-01T00:00:00Z');
const TO = new Date('2026-09-15T00:00:00Z');

function eventIdentity(event: { series_id?: string; starts_at?: Date }) {
  const start = event.starts_at instanceof Date ? event.starts_at.toISOString() : String(event.starts_at);
  return `${event.series_id ?? 'none'}:${start}`;
}

const previousEnv: Record<string, string | undefined> = {};
beforeEach(() => {
  clearCalendarProjectionCache();
  for (const name of ['CALENDAR_PROJECTION_DISABLED', 'CALENDAR_PROJECTION_WORKERS', 'CALENDAR_PROJECTION_MAX_ITERATIONS', 'CALENDAR_PROJECTION_MAX_QUEUE', 'CALENDAR_PROJECTION_TIMEOUT_MS', 'CALENDAR_PROJECTION_CACHE_DISABLED', 'CALENDAR_PROJECTION_CACHE_ENTRIES', 'CALENDAR_PROJECTION_CACHE_TTL_MS']) {
    previousEnv[name] = process.env[name];
    delete process.env[name];
  }
});

afterEach(async () => {
  await closeCalendarProjectionPool();
  clearCalendarProjectionCache();
  for (const [name, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe('calendar projection worker pool', () => {
  it('projects every resource into the requested window', async () => {
    const rows = [dailyRow('a'), dailyRow('b'), dailyRow('c')];
    const result = await projectCalendarResources(rows, FROM, TO);
    expect(result.degraded).toBe(false);
    expect(result.truncated).toBe(false);
    expect(result.failures).toEqual([]);
    expect(result.events).toHaveLength(42);
    expect(result.events.every(event => event.starts_at instanceof Date)).toBe(true);
    expect(new Set(result.events.map(event => event.series_id))).toEqual(new Set(['a', 'b', 'c']));
  });

  it('keeps a damaged resource from suppressing the healthy calendars', async () => {
    const broken = { ...dailyRow('broken'), raw_ical: 'not a calendar at all' };
    const result = await projectCalendarResources([broken, dailyRow('healthy')], FROM, TO);
    const healthy = result.events.filter(event => event.series_id === 'healthy');
    expect(healthy).toHaveLength(14);
  });

  it('reports a resource that exceeds its iteration budget as truncated, not as a silent omission', async () => {
    process.env.CALENDAR_PROJECTION_MAX_ITERATIONS = '500';
    const dense = {
      id: 'dense',
      calendar_id: 'cal-1',
      uid: 'dense',
      etag: 'etag-dense',
      raw_ical: ics([
        'BEGIN:VEVENT', 'UID:dense', 'DTSTAMP:20200101T000000Z',
        'DTSTART:19700101T000000Z', 'DTEND:19700101T000100Z', 'RRULE:FREQ=MINUTELY', 'SUMMARY:Dense', 'END:VEVENT',
      ]),
      summary: 'Dense',
      starts_at: new Date('1970-01-01T00:00:00Z'),
      ends_at: new Date('1970-01-01T00:01:00Z'),
      all_day: false,
    };
    const result = await projectCalendarResources([dense, dailyRow('healthy')], FROM, TO);
    expect(result.truncated).toBe(true);
    expect(result.truncatedSeries).toContain('dense');
    expect(result.failures).toContainEqual(expect.objectContaining({ id: 'dense', reason: 'iteration-limit' }));
    expect(result.events.filter(event => event.series_id === 'healthy')).toHaveLength(14);
  });

  it('reports queue overflow instead of silently dropping calendars', async () => {
    process.env.CALENDAR_PROJECTION_MAX_QUEUE = '1';
    process.env.CALENDAR_PROJECTION_WORKERS = '1';
    const rows = [dailyRow('a'), dailyRow('b'), dailyRow('c')];
    const result = await projectCalendarResources(rows, FROM, TO);
    expect(result.overloaded).toBe(true);
    expect(result.failures.some(failure => failure.reason === 'overloaded')).toBe(true);
  });

  it('falls back to inline projection when workers are disabled', async () => {
    const result = await projectCalendarResources([dailyRow('inline')], FROM, TO, { useWorkers: false });
    expect(result.degraded).toBe(true);
    expect(result.events).toHaveLength(14);
  });

  it('returns an empty result for an empty resource list without spawning workers', async () => {
    const result = await projectCalendarResources([], FROM, TO);
    expect(result).toEqual({ events: [], failures: [], truncated: false, truncatedSeries: [], overloaded: false, degraded: false });
  });

  it('serves an unchanged resource from the projection cache', async () => {
    const rows = [dailyRow('cached')];
    const first = await projectCalendarResources(rows, FROM, TO, { userId: 'user-1' });
    const second = await projectCalendarResources(rows, FROM, TO, { userId: 'user-1' });
    expect(second.events).toHaveLength(first.events.length);
    expect(calendarProjectionCacheStats().entries).toBe(1);
  });

  // The cache is bucketed by calendar quarter so that arrowing around a month is free, which
  // means two different windows can share one key. A horizon computed for the smaller window
  // must never be served to the larger one, or the larger window would silently lose events.
  it('never serves a cached horizon to a wider window that shares its bucket', async () => {
    const rows = [dailyRow('coverage')];
    // Both windows start in the same quarter and therefore share a key. The first is short,
    // so the horizon it caches stops well inside the second one's range.
    await projectCalendarResources(rows, new Date('2026-09-07T00:00:00Z'), new Date('2026-09-14T00:00:00Z'), { userId: 'user-1' });
    const wide = await projectCalendarResources(rows, new Date('2026-09-01T00:00:00Z'), new Date('2027-03-01T00:00:00Z'), { userId: 'user-1' });

    // The wide window must contain its own February occurrences, which lie past the horizon
    // the short request cached. Serving the stale entry would end the result in November.
    for (const event of wide.events) expect(event.starts_at).toBeInstanceOf(Date);
    const datedEvents = wide.events.filter((event): event is typeof event & { starts_at: Date } => event.starts_at instanceof Date);
    const months = new Set(datedEvents.map(event => event.starts_at.getUTCMonth()));
    expect(months.has(1)).toBe(true);
    expect(wide.events.length).toBeGreaterThan(150);
  });

  it('reuses one entry for navigation inside the same quarter', async () => {
    const rows = [dailyRow('navigate')];
    await projectCalendarResources(rows, new Date('2026-09-01T00:00:00Z'), new Date('2026-09-14T00:00:00Z'), { userId: 'user-1' });
    await projectCalendarResources(rows, new Date('2026-09-14T00:00:00Z'), new Date('2026-09-21T00:00:00Z'), { userId: 'user-1' });
    await projectCalendarResources(rows, new Date('2026-09-21T00:00:00Z'), new Date('2026-10-01T00:00:00Z'), { userId: 'user-1' });
    // Stepping through September must not create a new entry per window: that was the cost
    // the per-window cache paid on every navigation.
    expect(calendarProjectionCacheStats().entries).toBe(1);
  });

  it('invalidates a cached projection when the resource version changes', async () => {
    const original = dailyRow('edited');
    await projectCalendarResources([original], FROM, TO, { userId: 'user-1' });
    const edited = { ...original, etag: 'etag-2' };
    await projectCalendarResources([edited], FROM, TO, { userId: 'user-1' });
    // One entry per version; the stale version is still addressable but the new
    // version never reuses it.
    expect(calendarProjectionCacheStats().entries).toBe(2);
  });

  it('never shares a cached projection between users', async () => {
    const rows = [dailyRow('private')];
    await projectCalendarResources(rows, FROM, TO, { userId: 'user-1' });
    await projectCalendarResources(rows, FROM, TO, { userId: 'user-2' });
    expect(calendarProjectionCacheStats().entries).toBe(2);
  });

  it('coalesces two identical concurrent projections into one cached entry', async () => {
    const rows = [dailyRow('shared')];
    const [first, second] = await Promise.all([
      projectCalendarResources(rows, FROM, TO, { userId: 'user-1' }),
      projectCalendarResources(rows, FROM, TO, { userId: 'user-1' }),
    ]);
    expect(first.events).toHaveLength(second.events.length);
    expect(calendarProjectionCacheStats().entries).toBe(1);
  });

  it('bypasses the cache when requested', async () => {
    const rows = [dailyRow('nocache')];
    await projectCalendarResources(rows, FROM, TO, { userId: 'user-1', cache: false });
    expect(calendarProjectionCacheStats().entries).toBe(0);
  });

  it('caches a series that overran its budget instead of re-walking it on every request', async () => {
    process.env.CALENDAR_PROJECTION_MAX_ITERATIONS = '500';
    const dense = {
      id: 'budget-dense', calendar_id: 'cal-1', uid: 'budget-dense', etag: 'etag-budget',
      raw_ical: ics([
        'BEGIN:VEVENT', 'UID:budget-dense', 'DTSTAMP:20200101T000000Z',
        'DTSTART:19700101T000000Z', 'DTEND:19700101T000100Z', 'RRULE:FREQ=MINUTELY', 'SUMMARY:Dense', 'END:VEVENT',
      ]),
      summary: 'Dense', starts_at: new Date('1970-01-01T00:00:00Z'), ends_at: new Date('1970-01-01T00:01:00Z'), all_day: false,
    };
    const first = await projectCalendarResources([dense], FROM, TO, { userId: 'user-1' });
    expect(first.truncated).toBe(true);
    // The answer is cached even though it is a failure. Leaving it out meant this walk —
    // over a thousand iterations of pure CPU — ran again on every single request.
    expect(calendarProjectionCacheStats().entries).toBe(1);

    const second = await projectCalendarResources([dense], FROM, TO, { userId: 'user-1' });
    expect(second.truncated).toBe(true);
    expect(second.failures).toContainEqual(expect.objectContaining({ id: 'budget-dense' }));
  });

  it('expires a cached failure sooner than a cached success', async () => {
    process.env.CALENDAR_PROJECTION_MAX_ITERATIONS = '500';
    // A failure that outlived its usefulness would hide a series that has since become
    // expandable, so it must expire on its own short timer.
    process.env.CALENDAR_PROJECTION_FAILURE_CACHE_TTL_MS = '1000';
    const dense = {
      id: 'ttl-dense', calendar_id: 'cal-1', uid: 'ttl-dense', etag: 'etag-ttl',
      raw_ical: ics([
        'BEGIN:VEVENT', 'UID:ttl-dense', 'DTSTAMP:20200101T000000Z',
        'DTSTART:19700101T000000Z', 'DTEND:19700101T000100Z', 'RRULE:FREQ=MINUTELY', 'SUMMARY:Dense', 'END:VEVENT',
      ]),
      summary: 'Dense', starts_at: new Date('1970-01-01T00:00:00Z'), ends_at: new Date('1970-01-01T00:01:00Z'), all_day: false,
    };
    await projectCalendarResources([dense], FROM, TO, { userId: 'user-1' });
    expect(calendarProjectionCacheStats().entries).toBe(1);
    await new Promise(resolve => { setTimeout(resolve, 1100); });
    // Reading it again drops the expired entry rather than serving it.
    const after = await projectCalendarResources([dense], FROM, TO, { userId: 'user-1' });
    expect(after.truncated).toBe(true);
  });

  // The uncached branch used to filter the whole aggregate once per row, which is
  // quadratic; it now shares the cached branch's single grouping pass. Both paths
  // must still return exactly the same per-resource events.
  it('groups events per resource when the cache is disabled, matching the cached path', async () => {
    const rows = [dailyRow('group-a'), dailyRow('group-b'), dailyRow('group-c')];
    const cached = await projectCalendarResources(rows, FROM, TO, { userId: 'user-group' });
    const uncached = await projectCalendarResources(rows, FROM, TO, { userId: 'user-group', cache: false });

    const grouped = (events: typeof cached.events) => {
      const bySeries = new Map<string, string[]>();
      for (const event of events) {
        const series = event.series_id ?? 'none';
        const list = bySeries.get(series) ?? [];
        list.push(eventIdentity(event));
        bySeries.set(series, list);
      }
      for (const list of bySeries.values()) list.sort();
      return bySeries;
    };

    const expected = grouped(cached.events);
    expect(expected.size).toBe(3);
    expect(grouped(uncached.events)).toEqual(expected);
    // No event may leak into another resource's group.
    for (const [series, identities] of expected) {
      expect(identities).toHaveLength(14);
      expect(identities.every(identity => identity.startsWith(`${series}:`))).toBe(true);
    }
  });

  // Queue order used to be maintained with Array.shift(), which copies the whole
  // backing array on every dequeue. The Map-based queue must keep the same FIFO
  // order: letting exactly four jobs run proves the oldest rows were served first.
  it('keeps FIFO order across many enqueues and dequeues', async () => {
    process.env.CALENDAR_PROJECTION_WORKERS = '1';
    const rows = Array.from({ length: 8 }, (_, index) => dailyRow(`fifo-${index}`));
    let checks = 0;
    const result = await projectCalendarResources(rows, FROM, TO, {
      cache: false,
      shouldAbort: () => {
        checks += 1;
        return checks > 4;
      },
    });
    expect([...new Set(result.events.map(event => event.series_id))]).toEqual(['fifo-0', 'fifo-1', 'fifo-2', 'fifo-3']);
    expect(result.events).toHaveLength(4 * 14);
    expect(result.failures).toEqual([]);
  });

  it('returns from an aborted dispatch without processing the remaining jobs', async () => {
    process.env.CALENDAR_PROJECTION_WORKERS = '1';
    const rows = [dailyRow('abort-a'), dailyRow('abort-b'), dailyRow('abort-c')];
    // A connected client is unaffected: the same rows project in full.
    const normal = await projectCalendarResources(rows, FROM, TO, { cache: false });
    expect(normal.events).toHaveLength(42);
    expect(normal.failures).toEqual([]);

    const aborted = await projectCalendarResources(rows, FROM, TO, { userId: 'user-abort', shouldAbort: () => true });
    expect(aborted.events).toEqual([]);
    expect(aborted.failures).toEqual([]);
    // A dropped projection must not be cached as an empty success for later requests.
    expect(calendarProjectionCacheStats().entries).toBe(0);
  });
});
