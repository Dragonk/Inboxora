import { richTextOrNull } from '../utils/richText.ts';

/** A calendar event as these view helpers read it. */
export interface CalendarViewEvent {
  id?: string;
  all_day?: boolean;
  allDay?: boolean;
  /** The API hands these back as ISO strings, epoch numbers or Dates depending on the calendar. */
  starts_at?: string | number | Date | null;
  startsAt?: string | number | Date | null;
  ends_at?: string | number | Date | null;
  endsAt?: string | number | Date | null;
  attendees?: string[] | null;
  cancellation_outbox_id?: string | null;
  recurring?: boolean;
  recurrence_id?: string | null;
  calendar_id?: string | null;
  series_id?: string | null;
  calendar_color?: string | null;
  location?: string | null;
  summary?: string | null;
  [key: string]: unknown;
}


export function monthRange(anchor: Date): { start: Date; end: Date } {
  const start = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
  const end = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 1);
  return { start, end };
}

export function weekRange(anchor: Date, weekStartsOn = 1): { start: Date; end: Date } {
  const start = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate());
  const normalizedWeekStartsOn = weekStartsOn === 0 ? 0 : 1;
  const weekday = (start.getDay() - normalizedWeekStartsOn + 7) % 7;
  start.setDate(start.getDate() - weekday);
  const end = new Date(start);
  end.setDate(end.getDate() + 7);
  return { start, end };
}

export function shiftCalendarAnchor(anchor: Date, view: string, direction: number): Date {
  if (view !== 'month' && view !== 'agenda') {
    const next = new Date(anchor);
    next.setDate(next.getDate() + direction * 7);
    return next;
  }
  const year = anchor.getFullYear();
  const month = anchor.getMonth() + direction;
  const lastDay = new Date(year, month + 1, 0).getDate();
  return new Date(year, month, Math.min(anchor.getDate(), lastDay));
}

export function calendarVisibleRange(anchor: Date, view: string, weekStartsOn = 1): { start: Date; end: Date } {
  if (view === 'agenda') return monthRange(anchor);
  if (view !== 'month') return weekRange(anchor, weekStartsOn);
  const { start: monthStart } = monthRange(anchor);
  const { start } = weekRange(monthStart, weekStartsOn);
  const end = new Date(start);
  end.setDate(end.getDate() + 42);
  return { start, end };
}

// A week column grid is wider than a phone screen, so opening it at scrollLeft 0 would
// hide today behind a horizontal swipe. These two helpers pick the day to bring into
// view and work out where to scroll to, kept pure so the behaviour is testable without
// a browser.

/**
 * The index of the visible day a week/work-week grid should open on: today when the
 * shown week contains it, otherwise the selected day. `-1` when neither is visible
 * (for example a work-week that excludes a weekend anchor), meaning "leave it alone".
 */
export function weekFocusIndex(days: Date[] | null | undefined, anchor: Date | null, today = new Date()): number {
  if (!Array.isArray(days) || !days.length) return -1;
  const todayIndex = days.findIndex(day => day.toDateString() === today.toDateString());
  if (todayIndex >= 0) return todayIndex;
  return days.findIndex(day => day.toDateString() === anchor?.toDateString());
}

/**
 * The scrollLeft that puts the middle of one column in the middle of the viewport,
 * clamped to the scrollable range. Returns 0 when the content already fits, so a wide
 * screen is unaffected.
 */
export function centeredScrollLeft({ columnStart, columnWidth, viewportWidth, contentWidth }: { columnStart?: number; columnWidth?: number; viewportWidth?: number; contentWidth?: number }) {
  if (typeof columnStart !== 'number' || typeof columnWidth !== 'number' || typeof viewportWidth !== 'number' || typeof contentWidth !== 'number') return 0;
  if (![columnStart, columnWidth, viewportWidth, contentWidth].every((value) => Number.isFinite(value))) return 0;
  const maxScroll = Math.max(0, contentWidth - viewportWidth);
  if (maxScroll <= 0) return 0;
  const target = columnStart + columnWidth / 2 - viewportWidth / 2;
  return Math.max(0, Math.min(maxScroll, Math.round(target)));
}

export function agendaDays(events: CalendarViewEvent[] | null | undefined, anchor: Date): Array<{ day: Date; events: CalendarViewEvent[] }> {
  const { start, end } = monthRange(anchor);
  // One parse-and-bucket pass for the whole month instead of filtering and
  // re-sorting the full event list again for every day.
  const resolve = createDayEventsResolver(events);
  const days: Array<{ day: Date; events: CalendarViewEvent[] }> = [];
  for (const day = new Date(start); day < end; day.setDate(day.getDate() + 1)) {
    const entries = resolve(day);
    if (entries.length) days.push({ day: new Date(day), events: entries });
  }
  return days;
}

export function sortedDayEvents(events: CalendarViewEvent[] | null | undefined, day: Date): CalendarViewEvent[] {
  return eventsForDay(events, day).sort((a, b) =>
    Number(Boolean(b.all_day || b.allDay)) - Number(Boolean(a.all_day || a.allDay)) ||
    parseEventDate(a.starts_at ?? a.startsAt).getTime() - parseEventDate(b.starts_at ?? b.startsAt).getTime() ||
    String(a.id).localeCompare(String(b.id)));
}

// Build a per-day lookup for a fixed event array.
//
// The month grid asks for 42 days on every render, and the week grid asks twice
// per visible day; re-filtering and re-sorting the whole event array each time
// repeated the same work (and re-parsed every date). This parses each event's
// dates once, then answers per-day queries from a cache, so a render costs one
// pass over the events plus one pass per distinct day. The predicate and the
// ordering are exactly those of eventsForDay/sortedDayEvents.
export function createDayEventsResolver(events: CalendarViewEvent[] | null | undefined): (day: Date) => CalendarViewEvent[] {
  const list = Array.isArray(events) ? events : [];
  const prepared = list.map(event => ({
    event,
    allDay: Boolean(event.all_day || event.allDay),
    startKey: String(event.starts_at ?? event.startsAt ?? '').slice(0, 10),
    endKey: String(event.ends_at ?? event.endsAt ?? '').slice(0, 10),
    startDate: parseEventDate(event.starts_at ?? event.startsAt ?? null),
    endDate: parseEventDate(event.ends_at ?? event.endsAt ?? null),
  }));
  const cache = new Map<string, CalendarViewEvent[]>();
  return day => {
    const dayKey = [day.getFullYear(), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0')].join('-');
    const cached = cache.get(dayKey);
    if (cached) return cached;
    const dayStart = new Date(day.getFullYear(), day.getMonth(), day.getDate());
    const dayEnd = new Date(dayStart); dayEnd.setDate(dayEnd.getDate() + 1);
    const entries: typeof prepared = [];
    for (const item of prepared) {
      if (item.allDay) {
        if (item.startKey <= dayKey && dayKey < item.endKey) entries.push(item);
      } else if (item.startDate < dayEnd && item.endDate > dayStart) entries.push(item);
    }
    entries.sort((a, b) =>
      Number(b.allDay) - Number(a.allDay) ||
      a.startDate.getTime() - b.startDate.getTime() ||
      String(a.event.id).localeCompare(String(b.event.id)));
    const result = entries.map(item => item.event);
    cache.set(dayKey, result);
    return result;
  };
}

/** The recurrence editor fields. `none` (or a missing object) means a single event. */
export type RecurrenceFrequency = 'none' | 'daily' | 'weekly' | 'monthly' | 'yearly';
export interface RecurrenceForm {
  frequency?: RecurrenceFrequency;
  interval?: number;
  /** 0 = Sunday … 6 = Saturday, matching the work-day preference. */
  byWeekday?: number[];
  end?: 'never' | 'until' | 'count';
  until?: string;
  count?: number;
}

/** The structured rule the API accepts; the server renders the RRULE. */
export interface RecurrencePayload {
  frequency: Exclude<RecurrenceFrequency, 'none'>;
  interval?: number;
  byWeekday?: number[];
  until?: string;
  count?: number;
}

/** The event/calendar form the payload builders read. */
export interface CalendarEventForm {
  summary?: string;
  description?: string;
  location?: string;
  url?: string;
  startsAt?: string;
  endsAt?: string;
  allDay?: boolean;
  attendees?: string[];
  calendarId?: string;
  inviteAccountId?: string;
  inviteAliasId?: string;
  organizer?: string;
  recurrenceId?: string | null;
  sendInvites?: boolean;
  mode?: 'create' | 'edit';
  /** Which occurrence of a series the edit applies to. */
  /** Which part of a series the editor is changing: the occurrence, it and the rest, or the whole series. */
  editScope?: 'single' | 'following' | 'series';
  /** The master event id of a series (the list row carries its occurrence id). */
  seriesId?: string;
  recurrence?: RecurrenceForm;
  /** A stored rule the editor cannot represent; kept untouched unless replaced. */
  recurrenceRaw?: string | null;
  recurrencePreserve?: boolean;
  [key: string]: unknown;
}

/**
 * Build the structured recurrence for the API. `ok: false` means the user left a
 * required end value empty, so the caller shows the generic invalid-event error
 * rather than silently creating a different rule.
 */
export function buildRecurrence(form: CalendarEventForm): { ok: true; recurrence: RecurrencePayload | null } | { ok: false } {
  const recurrence = form.recurrence;
  const frequency = recurrence?.frequency ?? 'none';
  if (frequency === 'none') return { ok: true, recurrence: null };

  const payload: RecurrencePayload = { frequency };
  const interval = Number(recurrence?.interval ?? 1);
  if (!Number.isInteger(interval) || interval < 1 || interval > 999) return { ok: false };
  if (interval > 1) payload.interval = interval;

  if (frequency === 'weekly') {
    const weekdays = Array.isArray(recurrence?.byWeekday)
      ? [...new Set(recurrence.byWeekday)].filter(day => Number.isInteger(day) && day >= 0 && day <= 6).sort((left, right) => left - right)
      : [];
    if (weekdays.length) payload.byWeekday = weekdays;
  }

  if (recurrence?.end === 'until') {
    const raw = String(recurrence.until ?? '');
    const until = form.allDay ? raw.slice(0, 10) : (fromDateTimeLocal(raw) ?? raw);
    if (!until) return { ok: false };
    payload.until = until;
  } else if (recurrence?.end === 'count') {
    const count = Number(recurrence.count ?? 1);
    if (!Number.isInteger(count) || count < 1 || count > 1000) return { ok: false };
    payload.count = count;
  }
  return { ok: true, recurrence: payload };
}

/** The recurrence controls a stored series rule populates, or the create defaults. */
export function recurrenceFormFromStored(stored: { frequency?: string; interval?: number; byWeekday?: number[]; until?: string | null; count?: number | null; custom?: boolean; raw?: string } | null | undefined, allDay: boolean): { recurrence: RecurrenceForm; recurrenceRaw: string | null; recurrencePreserve: boolean } {
  if (!stored || typeof stored.frequency !== 'string') {
    return { recurrence: { frequency: 'none', interval: 1, byWeekday: [], end: 'never', until: '', count: 1 }, recurrenceRaw: null, recurrencePreserve: false };
  }
  const frequency = ['daily', 'weekly', 'monthly', 'yearly'].includes(stored.frequency) ? stored.frequency as RecurrencePayload['frequency'] : 'none';
  const count = typeof stored.count === 'number' && stored.count > 0 ? stored.count : null;
  const until = typeof stored.until === 'string' && stored.until ? stored.until : '';
  return {
    recurrence: {
      frequency,
      interval: typeof stored.interval === 'number' && stored.interval > 0 ? stored.interval : 1,
      byWeekday: Array.isArray(stored.byWeekday) ? stored.byWeekday : [],
      end: count !== null ? 'count' : until ? 'until' : 'never',
      until: until && !allDay ? icalUntilToDateTimeLocal(until) : until,
      count: count ?? 1,
    },
    recurrenceRaw: typeof stored.raw === 'string' ? stored.raw : null,
    recurrencePreserve: stored.custom === true,
  };
}

/** An iCalendar UNTIL (basic format, usually UTC) as a `datetime-local` value. */
function icalUntilToDateTimeLocal(value: string): string {
  const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z?)?$/.exec(value);
  if (!match) return value;
  const [, year, month, day, hours = '00', minutes = '00'] = match;
  const iso = `${year}-${month}-${day}T${hours}:${minutes}:00${value.endsWith('Z') ? 'Z' : ''}`;
  return toDateTimeLocal(iso);
}


export function toDateTimeLocal(value: unknown): string {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) return '';
  const offset = date.getTimezoneOffset() * 60_000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 16);
}

export function fromDateTimeLocal(value: unknown): string | null {
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function toggleAllDayTimes(form: CalendarEventForm, allDay: boolean): CalendarEventForm {
  const toDate = (value: unknown): string => String(value || '').slice(0, 10);
  const nextDate = (date: string): string => {
    const [year, month, day] = date.split('-').map(Number);
    const next = new Date(Date.UTC(year, month - 1, day + 1));
    return next.toISOString().slice(0, 10);
  };
  const toDateTime = (value: unknown): string => {
    const date = toDate(value);
    return date ? `${date}T00:00` : '';
  };
  const startsDate = toDate(form.startsAt);
  const endsDate = toDate(form.endsAt);
  if (allDay) {
    // All-day ends are exclusive. A one-hour timed event normally collapses to
    // one date, so carry its end to the following day rather than making it invalid.
    const endsAt = startsDate && (!endsDate || endsDate <= startsDate) ? nextDate(startsDate) : endsDate;
    return { ...form, allDay: true, startsAt: startsDate, endsAt };
  }
  const startsAt = toDateTime(form.startsAt);
  let endsAt = toDateTime(form.endsAt);
  // Also recover events created by older clients that stored equal all-day dates.
  if (startsAt && (!endsAt || endsAt <= startsAt)) endsAt = `${startsDate}T01:00`;
  return { ...form, allDay: false, startsAt, endsAt };
}

export function eventPayload(form: CalendarEventForm): Record<string, unknown> | null {
  const dateOnlyToIso = (value: unknown): string | null => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return null;
    const [year, month, day] = String(value).split('-').map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
    return date.toISOString();
  };
  const startsAt = form.allDay ? dateOnlyToIso(form.startsAt) : fromDateTimeLocal(form.startsAt);
  const endsAt = form.allDay ? dateOnlyToIso(form.endsAt) : fromDateTimeLocal(form.endsAt);
  if (!form.calendarId || !startsAt || !endsAt || new Date(endsAt) <= new Date(startsAt)) return null;
  const attendees = Array.isArray(form.attendees) ? form.attendees.map(value => value.trim()).filter(Boolean) : [];
  const sendInvites = Boolean(form.sendInvites);
  if (sendInvites && (!form.inviteAccountId || !attendees.length)) return null;
  const recurrenceBuild = buildRecurrence(form);
  if (!recurrenceBuild.ok) return null;
  // Create sends a rule only when one was chosen. A series edit always states the
  // intended rule (null clears it) unless it is preserving a foreign rule the
  // editor cannot represent. Any other edit must not touch the series rule.
  // "This and following" states the rule the remainder keeps, exactly as a whole-series edit does; a
  // single-occurrence edit must not touch the rule at all.
  const includeRecurrence = form.mode === 'create'
    ? recurrenceBuild.recurrence !== null
    : (form.editScope === 'series' || form.editScope === 'following') && !form.recurrencePreserve;
  return {
    ...(form.recurrenceId && form.editScope !== 'series' ? { recurrenceId: form.recurrenceId } : {}),
    ...(form.editScope === 'following' ? { scope: 'following' } : {}),
    ...(includeRecurrence ? { recurrence: recurrenceBuild.recurrence } : {}),
    calendarId: form.calendarId,
    summary: String(form.summary ?? '').trim(),
    description: richTextOrNull(form.description),
    location: String(form.location ?? '').trim() || null,
    url: String(form.url ?? '').trim() || null,
    organizer: String(form.organizer ?? '').trim() || null,
    allDay: Boolean(form.allDay),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || null,
    startsAt,
    endsAt,
    attendees,
    sendInvites,
    inviteAccountId: sendInvites ? form.inviteAccountId : null,
    ...(sendInvites && form.inviteAliasId ? { inviteAliasId: form.inviteAliasId } : {}),
  };
}

export function eventsForDay(events: CalendarViewEvent[] | null | undefined, day: Date): CalendarViewEvent[] {
  const dayKey = [day.getFullYear(), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0')].join('-');
  const dayStart = new Date(day.getFullYear(), day.getMonth(), day.getDate());
  const dayEnd = new Date(dayStart); dayEnd.setDate(dayEnd.getDate() + 1);
  return (events ?? []).filter(event => {
    if (event.all_day || event.allDay) {
      const start = String(event.starts_at ?? event.startsAt ?? '').slice(0, 10);
      const end = String(event.ends_at ?? event.endsAt ?? '').slice(0, 10);
      return start <= dayKey && dayKey < end;
    }
    return parseEventDate(event.starts_at ?? event.startsAt) < dayEnd && parseEventDate(event.ends_at ?? event.endsAt) > dayStart;
  });
}

function localDayStart(day: Date): Date {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate());
}

function parseEventDate(value: unknown): Date {
  const text = String(value ?? '');
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})T24:00(?::00(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/);
  if (!match) return value instanceof Date ? value : new Date(String(value));
  const [, year, month, day, fraction = '', timezone] = match;
  if (!timezone) return new Date(Number(year), Number(month) - 1, Number(day) + 1);
  const nextDay = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day) + 1));
  return new Date(`${nextDay.toISOString().slice(0, 10)}T00:00${fraction ? `:00${fraction}` : ''}${timezone}`);
}

export function eventGeometryForDay(event: CalendarViewEvent, day: Date) {
  if (event.all_day || event.allDay) return null;
  const dayStart = localDayStart(day);
  const dayEnd = new Date(dayStart); dayEnd.setDate(dayEnd.getDate() + 1);
  const starts = parseEventDate(event.starts_at ?? event.startsAt);
  const ends = parseEventDate(event.ends_at ?? event.endsAt);
  if (Number.isNaN(starts.getTime()) || Number.isNaN(ends.getTime()) || ends <= dayStart || starts >= dayEnd) return null;
  const start = Math.max(0, Math.round((starts.getTime() - dayStart.getTime()) / 60000));
  const end = Math.min(1440, Math.round((ends.getTime() - dayStart.getTime()) / 60000));
  return { start, end: Math.max(start + 1, end) };
}

function localDayKey(day: Date): string {
  return [day.getFullYear(), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0')].join('-');
}

// Whether the copy of an all-day event shown in one day continues from an earlier
// day or into a later one. The week grid draws these events as full-height bands, so
// the edges that join a neighbouring day are squared off instead of rounded, which
// makes a multi-day event read as one stretched block rather than separate chips.
export function allDayEventSegment(event: CalendarViewEvent, day: Date) {
  const dayKey = localDayKey(day);
  const next = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1);
  const startKey = String(event.starts_at ?? event.startsAt ?? '').slice(0, 10);
  const endKey = String(event.ends_at ?? event.endsAt ?? '').slice(0, 10);
  return { continuesFrom: startKey < dayKey, continuesTo: endKey > localDayKey(next) };
}

// Place every all-day event that covers `day`. Unlike timed events these all span
// the whole day, so they simply take one equal-width column each, which keeps two
// full-day events side by side instead of hiding one behind the other. The input is
// re-sorted by start then id so the same event keeps the same column on every day it
// covers, even though each day is laid out independently.
export function layoutAllDayEvents(events: CalendarViewEvent[] | null | undefined, day: Date) {
  const dayKey = localDayKey(day);
  const covering = (Array.isArray(events) ? events : [])
    .filter(event => {
      if (!(event.all_day || event.allDay)) return false;
      const startKey = String(event.starts_at ?? event.startsAt ?? '').slice(0, 10);
      const endKey = String(event.ends_at ?? event.endsAt ?? '').slice(0, 10);
      return startKey <= dayKey && dayKey < endKey;
    })
    .sort((a, b) => {
      const startDifference = String(a.starts_at ?? a.startsAt ?? '').localeCompare(String(b.starts_at ?? b.startsAt ?? ''));
      return startDifference || String(a.id).localeCompare(String(b.id));
    });
  const columns = Math.max(1, covering.length);
  return covering.map((event, column) => ({ event, column, columns, ...allDayEventSegment(event, day) }));
}

// Range-maximum over a static array. The collision-group width below needs the
// peak overlap inside an interval; a sparse table answers each query in O(1)
// after O(n log n) construction. This replaces the previous nested scans, which
// were cubic in the number of simultaneously overlapping events.
function buildRangeMax(values: number[]) {
  const length = values.length;
  if (!length) return () => 0;
  const logs = new Array(length + 1).fill(0);
  for (let index = 2; index <= length; index += 1) logs[index] = logs[index >> 1] + 1;
  const table = [values.slice()];
  for (let level = 1; (1 << level) <= length; level += 1) {
    const previous = table[level - 1];
    const row = new Array(length - (1 << level) + 1);
    for (let index = 0; index < row.length; index += 1) {
      row[index] = Math.max(previous[index], previous[index + (1 << (level - 1))]);
    }
    table.push(row);
  }
  // `start` is inclusive, `end` exclusive.
  return (start: number, end: number): number => {
    if (start >= end) return 0;
    const level = logs[end - start];
    return Math.max(table[level][start], table[level][end - (1 << level)]);
  };
}

// Intervals already placed in one column are pairwise disjoint, so they can be
// kept sorted by start (and therefore by end). That makes "does any of them
// overlap [start, end)?" a binary search: the last interval starting before
// `end` carries the largest end, so it alone decides the answer.
function columnOverlaps(columnIntervals: Array<[number, number]>, start: number, end: number) {
  let low = 0;
  let high = columnIntervals.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (columnIntervals[middle][0] < end) low = middle + 1;
    else high = middle;
  }
  return low > 0 && columnIntervals[low - 1][1] > start;
}

function insertByStart(columnIntervals: Array<[number, number]>, interval: [number, number]) {
  let low = 0;
  let high = columnIntervals.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (columnIntervals[middle][0] < interval[0]) low = middle + 1;
    else high = middle;
  }
  columnIntervals.splice(low, 0, interval);
}

// Lay timed events out in the day column.
//
// `column` keeps the original first-fit semantics: events are assigned in input
// order, and an event takes the lowest column index whose already-placed events
// do not overlap it. `columns` is the peak number of events overlapping at once
// inside the event's own interval — the collision-group width used to size each
// card. Both are computed without the nested scans the previous implementation
// used, which made assigning columns cubic in the number of overlapping events.
export function layoutTimedEvents(events: CalendarViewEvent[] | null | undefined, day: Date) {
  const items = (events ?? []).map(event => ({ event, geometry: eventGeometryForDay(event, day) })).filter((item): item is { event: CalendarViewEvent; geometry: NonNullable<ReturnType<typeof eventGeometryForDay>> } => Boolean(item.geometry));
  if (!items.length) return [];
  const columns: Array<Array<[number, number]>> = [];
  const placed = items.map(item => {
    const { start, end } = item.geometry;
    let column = 0;
    while (column < columns.length && columnOverlaps(columns[column], start, end)) column += 1;
    if (column === columns.length) columns.push([[start, end]]);
    else insertByStart(columns[column], [start, end]);
    return { ...item, column };
  });
  if (placed.length === 1) return placed.map(item => ({ ...item, columns: 1 }));
  const boundaries = [...new Set<number>(placed.flatMap(item => [item.geometry.start, item.geometry.end]))].sort((left: number, right: number) => left - right);
  const boundaryIndex = new Map(boundaries.map((value, index) => [value, index] as const));
  // Concurrency is constant between adjacent boundaries, so a difference array
  // yields the peak overlap for every elementary interval in one pass.
  const delta = new Array<number>(boundaries.length).fill(0);
  for (const item of placed) {
    const startIndex = boundaryIndex.get(item.geometry.start);
    const endIndex = boundaryIndex.get(item.geometry.end);
    if (startIndex === undefined || endIndex === undefined) continue;
    delta[startIndex] += 1;
    delta[endIndex] -= 1;
  }
  const concurrency = new Array<number>(Math.max(0, boundaries.length - 1));
  let running = 0;
  for (let index = 0; index < concurrency.length; index += 1) {
    running += delta[index];
    concurrency[index] = running;
  }
  const rangeMax = buildRangeMax(concurrency);
  return placed.map(item => {
    const startIndex = boundaryIndex.get(item.geometry.start) ?? 0;
    const endIndex = boundaryIndex.get(item.geometry.end) ?? startIndex;
    return { ...item, columns: Math.max(1, rangeMax(startIndex, endIndex)) };
  });
}

export function workHoursGeometry(start = '09:00', end = '17:00') {
  const toMinutes = (value: unknown): number => {
    const [hours, minutes] = String(value || '').split(':').map(Number);
    return (Number.isFinite(hours) ? hours : 9) * 60 + (Number.isFinite(minutes) ? minutes : 0);
  };
  const startMinutes = Math.max(0, Math.min(1440, toMinutes(start)));
  const endMinutes = Math.max(startMinutes, Math.min(1440, toMinutes(end)));
  return { start: startMinutes, end: endMinutes };
}
