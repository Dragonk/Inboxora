import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Grant } from './policy.js';

const f = vi.hoisted(() => ({
  domainRead: vi.fn(),
  query: vi.fn(),
  liveGrant: vi.fn(),
}));
vi.mock('../services/db.js', () => ({ query: f.query, withTransaction: vi.fn() }));
vi.mock('./bridge.js', () => ({ domainRead: f.domainRead, domainRequest: vi.fn() }));
vi.mock('./policy.js', () => ({
  allowedId: (ids: string[] | null, value: string) => ids === null || ids.includes(value),
  McpError: class McpError extends Error { constructor(public code: string, message: string, public status = 403) { super(message); } },
  requireAccount: vi.fn(), requireCalendar: vi.fn(), requireMessage: vi.fn(), requireScope: vi.fn(),
  liveGrant: f.liveGrant,
}));

import { calendarTools, mergeBusyIntervals } from './calendarTools.js';

const calendarId = '11111111-1111-4111-8111-111111111111';
const grant: Grant = {
  id: '22222222-2222-4222-8222-222222222222', user_id: '33333333-3333-4333-8333-333333333333', client_id: null,
  name: 'Calendar test', scopes: ['calendar.read'], restrictions: { accounts: null, folders: null, calendars: [calendarId], addressBooks: null },
  require_confirmation: true, expires_at: new Date(Date.now() + 60_000), revoked_at: null,
};
const from = '2026-09-01T00:00:00Z';
const to = '2026-10-01T00:00:00Z';
const occurrence = (index: number) => ({
  id: `event-${index}`, series_id: null, calendar_id: calendarId, recurrence_id: '', starts_at: new Date(Date.UTC(2026, 8, 1, index)).toISOString(),
  ends_at: new Date(Date.UTC(2026, 8, 1, index + 1)).toISOString(), all_day: false, timezone: null, summary: `Event ${index}`,
  description: null, location: null, url: null, organizer: null, attendees: [], etag: `etag-${index}`, recurring: false,
});
function eventReadUrl(): URL {
  const call = f.domainRead.mock.calls.find(([, path]) => String(path).startsWith('/calendar/events'));
  if (!call) throw new Error('The calendar range read was not made');
  return new URL(String(call[1]), 'http://inboxora.test');
}
async function invoke(name: string, args: Record<string, unknown>) {
  const tool = calendarTools.find(candidate => candidate.definition.name === name);
  if (!tool) throw new Error(`Missing tool ${name}`);
  return tool.invoke(grant, args, grant);
}

beforeEach(() => {
  vi.clearAllMocks();
  f.domainRead.mockImplementation(async (_userId: string, path: string) => {
    if (path === '/calendar/calendars') return { calendars: [{ id: calendarId, name: 'Work', source: 'local', read_only: false }] };
    if (path.startsWith('/calendar/events')) return { events: [occurrence(0)] };
    return {};
  });
});

describe('calendar range reads', () => {
  it('asks the domain read for one row beyond the page instead of the whole range', async () => {
    f.domainRead.mockImplementation(async (_userId: string, path: string) => {
      if (path === '/calendar/calendars') return { calendars: [{ id: calendarId, name: 'Work', source: 'local', read_only: false }] };
      return { events: Array.from({ length: 51 }, (_, index) => occurrence(index)) };
    });

    const result = await invoke('list_events', { from, to, limit: 50, offset: 100 });

    const url = eventReadUrl();
    expect(url.searchParams.get('limit')).toBe('51');
    expect(url.searchParams.get('offset')).toBe('100');
    expect(result.events).toHaveLength(50);
    expect(result.nextOffset).toBe(150);
  });

  it('reports no next offset when the extra row is absent', async () => {
    f.domainRead.mockImplementation(async (_userId: string, path: string) => {
      if (path === '/calendar/calendars') return { calendars: [{ id: calendarId, name: 'Work', source: 'local', read_only: false }] };
      return { events: [occurrence(0), occurrence(1)] };
    });

    const result = await invoke('list_events', { from, to, limit: 50, offset: 0 });

    expect(eventReadUrl().searchParams.get('limit')).toBe('51');
    expect(result.events).toHaveLength(2);
    expect(result.nextOffset).toBeNull();
  });

  it('sends the search term to the domain read and keeps the exact value filter', async () => {
    f.domainRead.mockImplementation(async (_userId: string, path: string) => {
      if (path === '/calendar/calendars') return { calendars: [{ id: calendarId, name: 'Work', source: 'local', read_only: false }] };
      // The SQL prefilter may over-match (for example an attendee email key); the tool must not.
      return { events: [{ ...occurrence(0), summary: 'Planning meeting' }, { ...occurrence(1), summary: 'Dentist' }] };
    });

    const result = await invoke('search_events', { from, to, query: 'planning', limit: 50, offset: 0 });

    expect(eventReadUrl().searchParams.get('q')).toBe('planning');
    expect((result.events as Array<Record<string, unknown>>).map(event => event.summary)).toEqual(['Planning meeting']);
  });

  it('does not page the availability read, which needs the whole range', async () => {
    await invoke('get_availability', { from, to });

    const url = eventReadUrl();
    expect(url.searchParams.has('limit')).toBe(false);
    expect(url.searchParams.has('offset')).toBe(false);
  });

  it('keeps the 366-day cap before any domain read', async () => {
    await expect(invoke('list_events', { from: '2026-01-01T00:00:00Z', to: '2027-01-03T00:00:00Z' }))
      .rejects.toThrow('at most 366 days');
    expect(f.domainRead).not.toHaveBeenCalled();
  });
});

describe('mergeBusyIntervals', () => {
  it('merges overlapping busy intervals and ignores transparent or cancelled events', () => {
    expect(mergeBusyIntervals([
      { starts_at: '2026-09-01T08:00:00Z', ends_at: '2026-09-01T10:00:00Z' },
      { starts_at: '2026-09-01T09:00:00Z', ends_at: '2026-09-01T11:00:00Z' },
      { starts_at: '2026-09-01T12:00:00Z', ends_at: '2026-09-01T13:00:00Z', status: 'CANCELLED' },
      { starts_at: '2026-09-01T14:00:00Z', ends_at: '2026-09-01T15:00:00Z', transparency: 'TRANSPARENT' },
    ], '2026-09-01T00:00:00Z', '2026-09-02T00:00:00Z')).toEqual([
      { from: '2026-09-01T08:00:00.000Z', to: '2026-09-01T11:00:00.000Z' },
    ]);
  });
});
