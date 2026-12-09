import test from 'node:test';
import assert from 'node:assert/strict';
import { agendaDays, calendarVisibleRange, shiftCalendarAnchor, sortedDayEvents } from './calendarView.ts';

test('month fetch includes all 42 visible days while agenda covers exactly its month', () => {
  const anchor = new Date(2026, 8, 10);
  const grid = calendarVisibleRange(anchor, 'month', 1);
  const agenda = calendarVisibleRange(anchor, 'agenda', 1);
  assert.deepEqual([grid.start.getMonth(), grid.start.getDate(), grid.end.getMonth(), grid.end.getDate()], [7, 31, 9, 12]);
  assert.deepEqual([agenda.start.getMonth(), agenda.start.getDate(), agenda.end.getMonth(), agenda.end.getDate()], [8, 1, 9, 1]);
  assert.equal(calendarVisibleRange(anchor, 'month', 0).start.getDay(), 0);
});

test('agenda navigation clamps dates through month and year boundaries', () => {
  const next = shiftCalendarAnchor(new Date(2026, 0, 31), 'agenda', 1);
  assert.equal(next.getMonth(), 1); assert.equal(next.getDate(), 28);
  assert.equal(shiftCalendarAnchor(new Date(2026, 11, 31), 'agenda', 1).getFullYear(), 2027);
});

test('agendas use end-exclusive multi-day membership and put all-day events before timed entries', () => {
  const allDay = { id: 'all', all_day: true, starts_at: '2026-09-10', ends_at: '2026-09-12' };
  const later = { id: 'late', starts_at: new Date(2026, 8, 10, 14).toISOString(), ends_at: new Date(2026, 8, 10, 15).toISOString() };
  const earlier = { id: 'early', starts_at: new Date(2026, 8, 10, 9).toISOString(), ends_at: new Date(2026, 8, 10, 10).toISOString() };
  const events = [later, allDay, earlier];
  assert.deepEqual(sortedDayEvents(events, new Date(2026, 8, 10)).map(event => event.id), ['all', 'early', 'late']);
  assert.deepEqual(agendaDays(events, new Date(2026, 8, 1)).map(group => [group.day.getDate(), group.events.length]), [[10, 3], [11, 1]]);
  assert.deepEqual(agendaDays(events, new Date(2026, 9, 1)), []);
  assert.equal(events[0], later, 'presentation must not mutate fetched data');
});

test('the month agenda groups exactly the sorted per-day events', () => {
  // A spanning all-day event, a timed event and an event outside the month exercise
  // the per-day bucketing the agenda now shares with the grid resolver.
  const events = [
    { id: 'span', all_day: true, starts_at: '2026-09-09', ends_at: '2026-09-12' },
    { id: 'timed', starts_at: new Date(2026, 8, 10, 14).toISOString(), ends_at: new Date(2026, 8, 10, 15).toISOString() },
    { id: 'outside', starts_at: new Date(2026, 9, 2, 9).toISOString(), ends_at: new Date(2026, 9, 2, 10).toISOString() },
    { id: 'all-day', all_day: true, starts_at: '2026-09-10', ends_at: '2026-09-11' },
  ];
  const anchor = new Date(2026, 8, 1);
  const expected: Array<{ day: number; ids: Array<string | undefined> }> = [];
  const start = new Date(2026, 8, 1), end = new Date(2026, 9, 1);
  for (const day = new Date(start); day < end; day.setDate(day.getDate() + 1)) {
    const entries = sortedDayEvents(events, day);
    if (entries.length) expected.push({ day: day.getDate(), ids: entries.map(event => event.id) });
  }
  assert.deepEqual(
    agendaDays(events, anchor).map(group => ({ day: group.day.getDate(), ids: group.events.map(event => event.id) })),
    expected,
  );
});
