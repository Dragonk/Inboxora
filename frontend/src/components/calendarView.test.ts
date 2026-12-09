import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { allDayEventSegment, buildRecurrence, createDayEventsResolver, centeredScrollLeft, eventPayload, eventsForDay, layoutAllDayEvents, layoutTimedEvents, monthRange, recurrenceFormFromStored, shiftCalendarAnchor, sortedDayEvents, toggleAllDayTimes, weekFocusIndex, weekRange } from './calendarView.ts';

describe('calendar desktop helpers', () => {
  it('returns an exclusive month range', () => {
    const { start, end } = monthRange(new Date(2026, 8, 14));
    assert.deepEqual([start.getFullYear(), start.getMonth(), start.getDate()], [2026, 8, 1]);
    assert.deepEqual([end.getFullYear(), end.getMonth(), end.getDate()], [2026, 9, 1]);
  });
  it('returns Monday through Sunday for a weekly range', () => {
    const { start, end } = weekRange(new Date(2026, 8, 16));
    assert.deepEqual([start.getDay(), start.getDate()], [1, 14]);
    assert.deepEqual([end.getDay(), end.getDate()], [1, 21]);
  });
  it('honours Sunday as the selected first day of week', () => {
    const { start, end } = weekRange(new Date(2026, 8, 16), 0);
    assert.deepEqual([start.getDay(), start.getDate()], [0, 13]);
    assert.deepEqual([end.getDay(), end.getDate()], [0, 20]);
  });
  it('clamps month navigation to the target month instead of skipping February', () => {
    const forward = shiftCalendarAnchor(new Date(2026, 0, 31), 'month', 1);
    const backward = shiftCalendarAnchor(new Date(2026, 2, 31), 'month', -1);
    assert.deepEqual([forward.getFullYear(), forward.getMonth(), forward.getDate()], [2026, 1, 28]);
    assert.deepEqual([backward.getFullYear(), backward.getMonth(), backward.getDate()], [2026, 1, 28]);
  });
  it('rejects invalid event ranges before calling the API', () => {
    assert.equal(eventPayload({ calendarId: 'one', startsAt: '2026-09-10T10:00', endsAt: '2026-09-10T09:00', summary: '', description: '', location: '', url: '', organizer: '' }), null);
    assert.equal(eventPayload({ calendarId: 'one', startsAt: '2026-09-10T10:00', endsAt: '2026-09-10T10:00', summary: '', description: '', location: '', url: '', organizer: '' }), null);
  });
  it('requires a sender account and recipients when invitations are enabled', () => {
    const base = { calendarId: 'one', startsAt: '2026-09-10T10:00', endsAt: '2026-09-10T11:00', summary: 'Planning', description: '', location: '', url: '', organizer: '', sendInvites: true, attendees: ['guest@example.test'] };
    assert.equal(eventPayload(base), null);
    assert.equal(eventPayload({ ...base, inviteAccountId: 'account-1', attendees: [] }), null);
    const invited = eventPayload({ ...base, inviteAccountId: 'account-1' });
    assert.ok(invited);
    assert.deepEqual(invited.attendees, ['guest@example.test']);
  });
  it('does not mix a cancellation status operation into a normal event mutation (V8-04)', () => {
    const payload = eventPayload({ calendarId: 'one', startsAt: '2026-09-10T10:00', endsAt: '2026-09-10T11:00', summary: 'Planning', description: '', location: '', url: '', organizer: '', sendInvites: false, cancellationOutboxId: 'cancel-1' });
    assert.ok(payload);
    assert.equal(payload.cancellationOutboxId, undefined);
  });

  it('converts date field values when toggling all-day mode', () => {
    const timed = { allDay: false, startsAt: '2026-09-10T09:30', endsAt: '2026-09-10T10:30' };
    assert.deepEqual(toggleAllDayTimes(timed, true), { ...timed, allDay: true, startsAt: '2026-09-10', endsAt: '2026-09-11' });
    assert.deepEqual(toggleAllDayTimes({ ...timed, allDay: true, startsAt: '2026-09-10', endsAt: '2026-09-11' }, false), { ...timed, allDay: false, startsAt: '2026-09-10T00:00', endsAt: '2026-09-11T00:00' });
    assert.deepEqual(toggleAllDayTimes({ ...timed, allDay: true, startsAt: '2026-12-31', endsAt: '2026-12-31' }, true), { ...timed, allDay: true, startsAt: '2026-12-31', endsAt: '2027-01-01' });
  });
  it('preserves selected all-day dates as UTC date boundaries', () => {
    const payload = eventPayload({ calendarId: 'one', allDay: true, startsAt: '2026-09-10', endsAt: '2026-09-11', summary: '', description: '', location: '', url: '', organizer: '' });
    assert.ok(payload);
    assert.equal(payload.startsAt, '2026-09-10T00:00:00.000Z');
    assert.equal(payload.endsAt, '2026-09-11T00:00:00.000Z');
  });
  it('keeps an all-day event on its selected local calendar day west of UTC', () => {
    const originalTimeZone = globalThis.process.env.TZ;
    globalThis.process.env.TZ = 'America/Los_Angeles';
    try {
      const event = { all_day: true, starts_at: '2026-09-10T00:00:00.000Z', ends_at: '2026-09-11T00:00:00.000Z' };
      assert.equal(eventsForDay([event], new Date(2026, 8, 9)).length, 0);
      assert.equal(eventsForDay([event], new Date(2026, 8, 10)).length, 1);
    } finally {
      // Restore the ambient zone exactly: assigning `undefined` would store the
      // string "undefined" (effectively UTC) and shift the calendar day of Date
      // values other suites create at module load.
      if (originalTimeZone === undefined) delete globalThis.process.env.TZ;
      else globalThis.process.env.TZ = originalTimeZone;
    }
  });
  it('includes local multi-day events in each overlapped day', () => {
    const event = { starts_at: '2026-09-10T22:00:00', ends_at: '2026-09-11T02:00:00' };
    assert.equal(eventsForDay([event], new Date(2026, 8, 10)).length, 1);
    assert.equal(eventsForDay([event], new Date(2026, 8, 11)).length, 1);
  });
});

describe('calendar timed-event layout', () => {
  const day = new Date(2026, 8, 14);
  const timed = (id: string, start: string, end: string) => ({ id, starts_at: `2026-09-14T${start}:00`, ends_at: `2026-09-14T${end}:00` });

  it('is deterministic for the same input', () => {
    const events = [timed('a', '09:00', '11:00'), timed('b', '10:00', '12:00'), timed('c', '10:00', '12:00')];
    const first = layoutTimedEvents(events, day).map(item => [item.event.id, item.column, item.columns]);
    const second = layoutTimedEvents(events, day).map(item => [item.event.id, item.column, item.columns]);
    assert.deepEqual(first, second);
  });

  it('gives identical intervals distinct columns but a shared collision width', () => {
    const laidOut = layoutTimedEvents([timed('a', '09:00', '10:00'), timed('b', '09:00', '10:00'), timed('c', '09:00', '10:00')], day);
    assert.deepEqual(laidOut.map(item => [item.event.id, item.column, item.columns]), [['a', 0, 3], ['b', 1, 3], ['c', 2, 3]]);
  });

  it('does not treat touching intervals as overlapping', () => {
    const laidOut = layoutTimedEvents([timed('a', '09:00', '10:00'), timed('b', '10:00', '11:00')], day);
    assert.deepEqual(laidOut.map(item => [item.event.id, item.column, item.columns]), [['a', 0, 1], ['b', 0, 1]]);
  });

  it('reports the peak concurrency for each event, not the whole cluster', () => {
    // a overlaps b and c; b and c never overlap each other.
    const laidOut = layoutTimedEvents([timed('a', '09:00', '13:00'), timed('b', '09:00', '10:00'), timed('c', '12:00', '13:00')], day);
    assert.deepEqual(laidOut.map(item => [item.event.id, item.column, item.columns]), [['a', 0, 2], ['b', 1, 2], ['c', 1, 2]]);
  });

  it('lays out a large fully overlapping set without the previous cubic cost', () => {
    const events = Array.from({ length: 1000 }, (_, index) => timed(`m${index}`, '10:00', '11:00'));
    const started = Date.now();
    const laidOut = layoutTimedEvents(events, day);
    const elapsed = Date.now() - started;
    assert.equal(laidOut.length, 1000);
    assert.equal(laidOut[0].columns, 1000);
    assert.equal(Math.max(...laidOut.map(item => item.column)), 999);
    // Generous bound: the previous implementation took hundreds of milliseconds
    // for this shape, so this only guards against reintroducing that order.
    assert.ok(elapsed < 500, `expected < 500ms, took ${elapsed}ms`);
  });
});

describe('calendar day event index', () => {
  const collect = (events: NonNullable<Parameters<typeof sortedDayEvents>[0]>, day: Date) => sortedDayEvents([...events], day).map(event => event.id);

  it('matches the direct scan for mixed timed, all-day and multi-day events', () => {
    const events = [
      { id: 'timed', starts_at: '2026-09-14T09:00:00', ends_at: '2026-09-14T10:00:00' },
      { id: 'spanning', starts_at: '2026-09-13T22:00:00', ends_at: '2026-09-14T02:00:00' },
      { id: 'all-day', all_day: true, starts_at: '2026-09-14', ends_at: '2026-09-15' },
      { id: 'all-day-multi', all_day: true, starts_at: '2026-09-13', ends_at: '2026-09-16' },
      { id: 'other', starts_at: '2026-09-20T09:00:00', ends_at: '2026-09-20T10:00:00' },
    ];
    const resolve = createDayEventsResolver(events);
    for (let offset = 12; offset <= 16; offset += 1) {
      const day = new Date(2026, 8, offset);
      assert.deepEqual(resolve(day).map(event => event.id), collect(events, day), `day ${offset}`);
    }
  });

  it('orders all-day events before timed events and ties by id', () => {
    const events = [
      { id: 'z-timed', starts_at: '2026-09-14T08:00:00', ends_at: '2026-09-14T09:00:00' },
      { id: 'b-all-day', all_day: true, starts_at: '2026-09-14', ends_at: '2026-09-15' },
      { id: 'a-timed', starts_at: '2026-09-14T08:00:00', ends_at: '2026-09-14T09:00:00' },
      { id: 'a-all-day', all_day: true, starts_at: '2026-09-14', ends_at: '2026-09-15' },
    ];
    const resolved = createDayEventsResolver(events)(new Date(2026, 8, 14)).map(event => event.id);
    assert.deepEqual(resolved, ['a-all-day', 'b-all-day', 'a-timed', 'z-timed']);
    assert.deepEqual(resolved, collect(events, new Date(2026, 8, 14)));
  });

  it('answers a repeated day query from the same cached array', () => {
    const resolve = createDayEventsResolver([{ id: 'one', starts_at: '2026-09-14T09:00:00', ends_at: '2026-09-14T10:00:00' }]);
    const first = resolve(new Date(2026, 8, 14));
    // Identity is the observable part of the memoization: the grid asks for the
    // same day many times per render and must not re-filter or re-sort each time.
    assert.equal(resolve(new Date(2026, 8, 14)), first);
    assert.notEqual(resolve(new Date(2026, 8, 15)), first);
    assert.deepEqual(first.map(event => event.id), ['one']);
  });
});

describe('week grid focus and centring', () => {
  const week = Array.from({ length: 7 }, (_, index) => new Date(2026, 8, 7 + index)); // Mon 7 → Sun 13 Sep

  it('focuses today when the shown week contains it', () => {
    assert.equal(weekFocusIndex(week, new Date(2026, 8, 7), new Date(2026, 8, 10)), 3);
    assert.equal(weekFocusIndex(week, new Date(2026, 8, 7), new Date(2026, 8, 7)), 0);
    assert.equal(weekFocusIndex(week, new Date(2026, 8, 7), new Date(2026, 8, 13)), 6);
  });

  it('falls back to the selected day when today is in another week', () => {
    // Anchored on a later week, so today is nowhere in view: the anchor leads instead.
    const later = Array.from({ length: 7 }, (_, index) => new Date(2026, 8, 21 + index));
    assert.equal(weekFocusIndex(later, new Date(2026, 8, 24), new Date(2026, 8, 10)), 3);
  });

  it('reports nothing to focus for a work-week that excludes a weekend anchor', () => {
    // Mon 7 → Fri 11 September, which is what a work-week view renders.
    const workWeek = Array.from({ length: 5 }, (_, offset) => new Date(2026, 8, 7 + offset));
    // Today is Saturday and the anchor is that same Saturday, so neither is in view.
    const lastWorkDay = workWeek.at(-1);
    assert.ok(lastWorkDay);
    assert.equal(lastWorkDay.toDateString(), 'Fri Sep 11 2026');
    assert.equal(weekFocusIndex(workWeek, new Date(2026, 8, 12), new Date(2026, 8, 12)), -1);
  });

  it('handles an empty or missing day list', () => {
    assert.equal(weekFocusIndex([], new Date(2026, 8, 7)), -1);
    assert.equal(weekFocusIndex(null, new Date(2026, 8, 7)), -1);
    assert.equal(weekFocusIndex(week, null, new Date(2026, 9, 1)), -1);
  });

  it('centres a column in the viewport', () => {
    // Column 3 of a phone-width week grid: 52px axis, 150px columns, 390px viewport.
    // Its centre (502 + 75) goes to the middle of the viewport (195), so 382.
    const columnStart = 52 + 3 * 150;
    assert.equal(centeredScrollLeft({ columnStart, columnWidth: 150, viewportWidth: 390, contentWidth: 1102 }), 382);
  });

  it('clamps to the scrollable range instead of overscrolling past either edge', () => {
    // Monday sits at the left edge and cannot be centred, so it lands on 0.
    assert.equal(centeredScrollLeft({ columnStart: 52, columnWidth: 150, viewportWidth: 390, contentWidth: 1102 }), 0);
    // Sunday sits at the right edge and is pinned to the maximum scroll.
    assert.equal(centeredScrollLeft({ columnStart: 52 + 6 * 150, columnWidth: 150, viewportWidth: 390, contentWidth: 1102 }), 712);
  });

  it('leaves a grid that already fits exactly where it is', () => {
    // Desktop: the columns share the width, so there is nothing to scroll.
    assert.equal(centeredScrollLeft({ columnStart: 200, columnWidth: 180, viewportWidth: 1200, contentWidth: 1200 }), 0);
  });

  it('returns 0 rather than NaN for unmeasurable geometry', () => {
    assert.equal(centeredScrollLeft({ columnStart: NaN, columnWidth: 150, viewportWidth: 390, contentWidth: 1102 }), 0);
    assert.equal(centeredScrollLeft({}), 0);
  });
});

describe('calendar all-day and multi-day stretch layout', () => {
  const day = new Date(2026, 8, 14); // Mon 14 Sep 2026
  const allDay = (id: string, start: string, end: string) => ({ id, all_day: true, starts_at: start, ends_at: end });

  it('gives a single all-day event the whole day column', () => {
    const laidOut = layoutAllDayEvents([allDay('a', '2026-09-14', '2026-09-15')], day);
    assert.deepEqual(laidOut.map(item => [item.event.id, item.column, item.columns, item.continuesFrom, item.continuesTo]), [['a', 0, 1, false, false]]);
  });

  it('places several all-day events side by side so none hides another', () => {
    const laidOut = layoutAllDayEvents([allDay('b', '2026-09-14', '2026-09-15'), allDay('a', '2026-09-14', '2026-09-15')], day);
    assert.deepEqual(laidOut.map(item => [item.event.id, item.column, item.columns]), [['a', 0, 2], ['b', 1, 2]]);
  });

  it('marks the middle days of a multi-day event as a continuation', () => {
    const event = allDay('span', '2026-09-13', '2026-09-16');
    assert.deepEqual(allDayEventSegment(event, new Date(2026, 8, 13)), { continuesFrom: false, continuesTo: true });
    assert.deepEqual(allDayEventSegment(event, new Date(2026, 8, 14)), { continuesFrom: true, continuesTo: true });
    assert.deepEqual(allDayEventSegment(event, new Date(2026, 8, 15)), { continuesFrom: true, continuesTo: false });
  });

  it('includes each covered day and excludes the exclusive end date', () => {
    const event = allDay('span', '2026-09-13', '2026-09-16');
    assert.equal(layoutAllDayEvents([event], new Date(2026, 8, 12)).length, 0);
    assert.equal(layoutAllDayEvents([event], new Date(2026, 8, 15)).length, 1);
    assert.equal(layoutAllDayEvents([event], new Date(2026, 8, 16)).length, 0);
  });

  it('ignores timed events, which the time grid lays out separately', () => {
    const timed = { id: 'timed', starts_at: '2026-09-14T09:00:00', ends_at: '2026-09-14T10:00:00' };
    assert.deepEqual(layoutAllDayEvents([timed], day), []);
  });
});

describe('calendar recurrence form', () => {
  const base = { calendarId: 'cal-1', startsAt: '2026-09-01T09:00', endsAt: '2026-09-01T10:00', allDay: false };

  it('treats none or a missing rule as a single event', () => {
    assert.deepEqual(buildRecurrence({ ...base, recurrence: { frequency: 'none' } }), { ok: true, recurrence: null });
    assert.deepEqual(buildRecurrence(base), { ok: true, recurrence: null });
  });

  it('renders the chosen frequency, interval and sorted weekdays', () => {
    assert.deepEqual(buildRecurrence({ ...base, recurrence: { frequency: 'daily' } }), { ok: true, recurrence: { frequency: 'daily' } });
    const weekly = buildRecurrence({ ...base, recurrence: { frequency: 'weekly', interval: 2, byWeekday: [3, 1, 1] } });
    assert.deepEqual(weekly, { ok: true, recurrence: { frequency: 'weekly', interval: 2, byWeekday: [1, 3] } });
  });

  it('sends a date-only UNTIL for an all-day series and an ISO instant otherwise', () => {
    const allDay = buildRecurrence({ ...base, allDay: true, recurrence: { frequency: 'daily', end: 'until', until: '2026-12-31' } });
    assert.deepEqual(allDay, { ok: true, recurrence: { frequency: 'daily', until: '2026-12-31' } });
    const timed = buildRecurrence({ ...base, recurrence: { frequency: 'daily', end: 'until', until: '2026-12-31T23:59' } });
    assert.equal(timed.ok, true);
    if (!timed.ok || !timed.recurrence) throw new Error('expected a rule');
    assert.match(String(timed.recurrence.until), /^2026-12-31T\d{2}:59:00\.000Z$/);
  });

  it('rejects an empty end value or an out-of-range count instead of guessing', () => {
    assert.deepEqual(buildRecurrence({ ...base, recurrence: { frequency: 'daily', end: 'until', until: '' } }), { ok: false });
    assert.deepEqual(buildRecurrence({ ...base, recurrence: { frequency: 'daily', end: 'count', count: 0 } }), { ok: false });
    assert.deepEqual(buildRecurrence({ ...base, recurrence: { frequency: 'daily', interval: 0 } }), { ok: false });
  });

  it('never puts recurrence on a single-occurrence edit', () => {
    const payload = eventPayload({
      ...base, mode: 'edit', id: 'event-1', recurrenceId: '2026-09-08T09:00:00', editScope: 'single',
      recurrence: { frequency: 'weekly', byWeekday: [1] },
    });
    assert.equal(payload?.recurrenceId, '2026-09-08T09:00:00');
    assert.equal(payload?.recurrence, undefined);
  });

  it('states the intended rule on a series edit, including clearing it', () => {
    const withRule = eventPayload({
      ...base, mode: 'edit', id: 'event-1', seriesId: 'event-1', editScope: 'series',
      recurrence: { frequency: 'monthly' },
    });
    assert.equal(withRule?.recurrenceId, undefined);
    assert.deepEqual(withRule?.recurrence, { frequency: 'monthly' });

    const cleared = eventPayload({
      ...base, mode: 'edit', id: 'event-1', seriesId: 'event-1', editScope: 'series',
      recurrence: { frequency: 'none' },
    });
    assert.equal(cleared?.recurrence, null);
  });

  it('keeps a foreign rule untouched when the series edit did not replace it', () => {
    const payload = eventPayload({
      ...base, mode: 'edit', id: 'event-1', seriesId: 'event-1', editScope: 'series',
      recurrence: { frequency: 'monthly' }, recurrencePreserve: true,
    });
    assert.equal('recurrence' in (payload ?? {}), false);
  });

  it('adds a rule to a new event only when one was chosen', () => {
    const withRule = eventPayload({ ...base, mode: 'create', recurrence: { frequency: 'yearly' } });
    assert.deepEqual(withRule?.recurrence, { frequency: 'yearly' });
    const without = eventPayload({ ...base, mode: 'create', recurrence: { frequency: 'none' } });
    assert.equal('recurrence' in (without ?? {}), false);
  });

  it('maps a stored rule back into the editor, flagging a custom one', () => {
    const plain = recurrenceFormFromStored({ frequency: 'weekly', interval: 2, byWeekday: [1, 3], count: 5, custom: false, raw: 'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;COUNT=5' }, false);
    assert.equal(plain.recurrencePreserve, false);
    assert.deepEqual(plain.recurrence, { frequency: 'weekly', interval: 2, byWeekday: [1, 3], end: 'count', until: '', count: 5 });

    const custom = recurrenceFormFromStored({ frequency: 'monthly', interval: 1, byWeekday: [], until: null, count: null, custom: true, raw: 'FREQ=MONTHLY;BYDAY=2MO;BYSETPOS=1' }, false);
    assert.equal(custom.recurrencePreserve, true);
    assert.equal(custom.recurrenceRaw, 'FREQ=MONTHLY;BYDAY=2MO;BYSETPOS=1');
  });

  it('defaults to no repeat when there is no stored rule', () => {
    const form = recurrenceFormFromStored(null, false);
    assert.equal(form.recurrence.frequency, 'none');
    assert.equal(form.recurrencePreserve, false);
  });
});
