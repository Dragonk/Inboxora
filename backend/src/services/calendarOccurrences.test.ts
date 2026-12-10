import type { DbClient } from './db.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The occurrence materialiser runs in the background, but "background" is not the same as
// "off the event loop": its first implementation called the projection inline and blocked the
// API for the whole batch. Measured with monitorEventLoopDelay, four long-running series held
// the loop for 429 ms with *zero* timer samples in between, against 5-7 ms through the pool.
//
// This file pins that with the projection mocked, because a timing assertion cannot decide it:
// an inline batch hands the loop back between events, so its longest stall is only a fraction
// of the total. The real database behaviour is covered by
// calendarOccurrences.integration.test.js.

const { query, withTransaction, projectCalendarResources } = vi.hoisted(() => ({
  query: vi.fn(),
  withTransaction: vi.fn(),
  projectCalendarResources: vi.fn(),
}));

vi.mock('./db.js', () => ({ query, withTransaction }));
vi.mock('./calendarProjectionPool.js', () => ({ projectCalendarResources }));

const {
  coveragePredicate, materializeEvent, materializePendingOccurrences, occurrenceHorizon,
  requestOccurrenceRebuild, startOccurrenceScheduler, stopOccurrenceScheduler,
} = vi.mocked(await import('./calendarOccurrences.js'));

const ROW = {
  id: 'event-1', user_id: 'user-1', calendar_id: 'calendar-1', uid: 'uid-1', etag: 'etag-1',
  raw_ical: 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n',
  summary: 'Blocker', description: null, location: null, url: null, organizer: null, attendees: null,
  starts_at: new Date('2018-06-01T07:00:00Z'), ends_at: new Date('2018-06-01T07:30:00Z'),
  all_day: false, timezone: 'Europe/Warsaw',
};

beforeEach(() => {
  query.mockReset();
  withTransaction.mockReset();
  withTransaction.mockImplementation(async (fn: (client: DbClient) => Promise<unknown>) => fn({ query }));
  projectCalendarResources.mockReset();
  projectCalendarResources.mockResolvedValue({ events: [], failures: [], truncated: false });
});

afterEach(() => {
  stopOccurrenceScheduler();
  vi.useRealTimers();
  delete process.env.CALENDAR_OCCURRENCE_TICK_MS;
  delete process.env.CALENDAR_OCCURRENCE_CONCURRENCY;
  projectCalendarResources.mockReset();
});

describe('calendar occurrence materialisation', () => {
  it('expands through the worker pool instead of on the event loop', async () => {
    query.mockResolvedValueOnce({ rows: [ROW] });

    await materializeEvent('event-1', occurrenceHorizon());

    expect(projectCalendarResources).toHaveBeenCalledTimes(1);
    const options = projectCalendarResources.mock.calls[0][3];
    // `useWorkers: false` is the regression this guards: it renders the expansion inline.
    expect(options?.useWorkers).not.toBe(false);
    // The cached projection is keyed for interactive reads; the materialiser must see the
    // event as it is now, not a stale entry.
    expect(options?.cache).toBe(false);
  });

  it('expands over the horizon the caller asked for, not over the requested window', async () => {
    query.mockResolvedValueOnce({ rows: [ROW] });
    const horizon = { from: new Date('2026-01-01T00:00:00Z'), to: new Date('2027-01-01T00:00:00Z') };

    await materializeEvent('event-1', horizon);

    const [rows, from, to] = projectCalendarResources.mock.calls[0];
    expect(rows).toHaveLength(1);
    expect(from).toEqual(horizon.from);
    expect(to).toEqual(horizon.to);
  });

  it('writes a whole series with one batched statement', async () => {
    query.mockResolvedValueOnce({ rows: [ROW] });
    projectCalendarResources.mockResolvedValueOnce({
      events: [
        { id: 'event-1@a', series_id: 'event-1', recurrence_id: '20260105T080000Z', starts_at: new Date('2026-01-05T08:00:00Z'), ends_at: new Date('2026-01-05T09:00:00Z'), all_day: false, summary: 'A' },
        { id: 'event-1@b', series_id: 'event-1', recurrence_id: '20260106T080000Z', starts_at: new Date('2026-01-06T08:00:00Z'), ends_at: new Date('2026-01-06T09:00:00Z'), all_day: false, summary: 'B' },
      ],
      failures: [], truncated: false,
    });

    await materializeEvent('event-1', occurrenceHorizon());

    const writes = query.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO calendar_occurrences'));
    // One round trip for the series, not one per occurrence: a daily series over the
    // horizon is hundreds of instances and the old loop awaited each of them.
    expect(writes).toHaveLength(1);
    const [sql, parameters] = writes[0];
    expect(String(sql)).toContain('unnest');
    // The stale-row delete is part of the same statement, keyed by the new set.
    expect(String(sql)).toContain('NOT EXISTS');
    expect(parameters?.[4]).toEqual(['20260105T080000Z', '20260106T080000Z']);
    expect(parameters?.[5]).toHaveLength(2);
  });

  it('does not stack scheduler ticks while one is still draining', async () => {
    process.env.CALENDAR_OCCURRENCE_TICK_MS = '1000';
    vi.useFakeTimers();
    let release!: (value: { rows: never[] }) => void;
    const blocked = new Promise<{ rows: never[] }>(resolve => { release = resolve; });
    query.mockImplementation(async (sql: string) => String(sql).includes('RETURNING event_id') ? blocked : { rows: [] });

    try {
      startOccurrenceScheduler();
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(1000);
      await vi.advanceTimersByTimeAsync(1000);

      // A slow drain must not be joined by the next ticks: they would multiply the
      // pool and database load exactly when the process is already saturated.
      const claims = query.mock.calls.filter(([sql]) => String(sql).includes('RETURNING event_id'));
      expect(claims).toHaveLength(1);
    } finally {
      release({ rows: [] });
      await vi.advanceTimersByTimeAsync(0);
      stopOccurrenceScheduler();
    }
  });

  it('drains queued events with bounded concurrency', async () => {
    process.env.CALENDAR_OCCURRENCE_CONCURRENCY = '2';
    const ids = ['e1', 'e2', 'e3', 'e4'];
    query.mockImplementation(async (sql: string) => {
      if (String(sql).includes('RETURNING event_id')) return { rows: ids.map(event_id => ({ event_id })) };
      if (String(sql).includes('FROM calendar_events e WHERE e.id = $1')) return { rows: [{ ...ROW, id: 'event-1' }] };
      return { rows: [] };
    });
    let active = 0;
    let peak = 0;
    projectCalendarResources.mockImplementation(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active -= 1;
      return { events: [], failures: [], truncated: false };
    });

    const summary = await materializePendingOccurrences({ limit: 4 });

    // Overlapping rebuilds, but never more than the configured bound.
    expect(peak).toBe(2);
    // Ordered outcomes: reporting stays deterministic however the work interleaves.
    expect(summary.outcomes.map(outcome => outcome.eventId)).toEqual(ids);
  });

  it('stays dirty when the expansion was only partial', async () => {
    query.mockResolvedValueOnce({ rows: [ROW] });
    projectCalendarResources.mockResolvedValueOnce({ events: [], failures: [], truncated: true });
    const client = { query: vi.fn().mockResolvedValue({ rows: [] }) };
    withTransaction.mockImplementationOnce(async (fn: (transactionClient: typeof client) => Promise<unknown>) => fn(client));

    const result = await materializeEvent('event-1', occurrenceHorizon());

    expect(result).toBe('truncated');
    // The final bookkeeping must record `dirty = true`, so the read path keeps expanding this
    // series on the fly rather than presenting a partial month as complete.
    const finalize = client.query.mock.calls.at(-1);
    if (finalize === undefined) throw new Error('Expected materialization finalization query');
    expect(finalize[1][4]).toBe(true);
  });

  it('reports a missing event as skipped rather than writing an empty build', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    await expect(materializeEvent('gone', occurrenceHorizon())).resolves.toBe('skipped');
    expect(projectCalendarResources).not.toHaveBeenCalled();
  });

  it('gives the horizon a past and a future side', () => {
    const { from, to } = occurrenceHorizon(new Date('2026-09-11T12:00:00Z'));
    expect(from.getTime()).toBeLessThan(new Date('2026-09-11T12:00:00Z').getTime());
    expect(to.getTime()).toBeGreaterThan(new Date('2026-09-11T12:00:00Z').getTime());
  });

  it('queues the requested events for rebuild', async () => {
    query.mockResolvedValueOnce({ rowCount: 2 });
    const result = await requestOccurrenceRebuild(['a', 'b']);
    expect(result.queued).toBe(2);
    expect(query.mock.calls[0][0]).toContain('SET dirty = true');
  });

  it('ignores an empty rebuild request without querying', async () => {
    await expect(requestOccurrenceRebuild([])).resolves.toEqual({ queued: 0 });
    expect(query).not.toHaveBeenCalled();
  });

  // The read path's "is this event covered?" test lives in one place, because the route and
  // the integration tests must agree on it exactly.
  it('exposes a coverage predicate that treats a missing state row as uncovered', () => {
    const predicate = coveragePredicate('s');
    expect(predicate).toContain('s.event_id IS NULL');
    expect(predicate).toContain('s.dirty');
    expect(predicate).toContain('s.built_from > $2');
    expect(predicate).toContain('s.built_to < $3');
  });
});
