import { outlookCalendar } from '../test/fixtures/outlookCalendar.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { listeningPort } from '../test/net.js';
import type { Server } from 'node:http';
import { createBrowserCors } from '../middleware/browserCors.js';

type AuthenticateDavCredential = typeof import('../services/davCredentials.js').authenticateDavCredential;
type Query = typeof import('../services/db.js').query;

const { authenticateDavCredential, query } = vi.hoisted(() => ({
  authenticateDavCredential: vi.fn<AuthenticateDavCredential>(),
  query: vi.fn<Query>(),
}));
const { projectCalendarResources } = vi.hoisted(() => ({ projectCalendarResources: vi.fn() }));
vi.mock('../services/davCredentials.js', () => ({ authenticateDavCredential }));
vi.mock('../services/db.js', () => ({ query }));
// Spy on the pool seam while keeping the real projection: the REPORT must hand its
// candidates to the bounded pool (and its etag-keyed cache), never expand them inline.
vi.mock('../services/calendarProjectionPool.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/calendarProjectionPool.js')>();
  projectCalendarResources.mockImplementation(actual.projectCalendarResources);
  return { ...actual, projectCalendarResources };
});
vi.mock('../services/authLimiter.js', () => ({ authLimiterConfig: { maxRequests: 10, windowMs: 60_000 } }));
vi.mock('../services/rateLimiter.js', () => ({ consume: vi.fn(async () => ({ limited: false })) }));
vi.mock('../services/authEvents.js', () => ({ logAuthEvent: vi.fn() }));

import express from 'express';
import caldavRouter, { parseCalendarEvent } from './caldav.js';

function basic(username: string, password: string) {
  return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
}

type ParsedEvent = NonNullable<ReturnType<typeof parseCalendarEvent>>;

function parseEvent(raw: string): ParsedEvent {
  const event = parseCalendarEvent(raw);
  if (event === null) throw new Error('Expected the iCalendar document to contain a VEVENT');
  return event;
}

type QueryCall = [sql: string, parameters?: unknown[]];

function queryCallAt(index: number): QueryCall {
  const call = query.mock.calls[index];
  if (call === undefined) throw new Error(`Expected query call at index ${index}`);
  return call;
}

function queryParametersAt(index: number): unknown[] {
  const [, parameters] = queryCallAt(index);
  if (parameters === undefined) throw new Error(`Expected query parameters at index ${index}`);
  return parameters;
}

let server: Server;
let base = '';

beforeAll(async () => {
  const app = express();
  app.use(createBrowserCors({ origin: 'https://email.kmms.ovh', credentials: true }));
  app.use('/caldav', caldavRouter);
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${listeningPort(server)}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  authenticateDavCredential.mockReset();
  query.mockReset();
  projectCalendarResources.mockClear();
});

describe('CalDAV discovery', () => {
  it('advertises calendar access after dedicated DAV app-password authentication', async () => {
    authenticateDavCredential.mockResolvedValue({ userId: 'user-1', credentialId: 'credential-1', maxDavMode: 'read_write' });

    const response = await fetch(`${base}/caldav/`, {
      method: 'OPTIONS',
      headers: { authorization: basic('sam@example.test', 'test-dav-password') },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('dav')).toContain('calendar-access');
    expect(authenticateDavCredential).toHaveBeenCalledWith('sam@example.test', 'test-dav-password');
  });

  it('returns the authenticated user principal from root PROPFIND', async () => {
    authenticateDavCredential.mockResolvedValue({ userId: 'user-1', credentialId: 'credential-1', maxDavMode: 'read_write' });

    const response = await fetch(`${base}/caldav/`, {
      method: 'PROPFIND',
      headers: { authorization: basic('sam@example.test', 'test-dav-password'), depth: '0' },
    });

    expect(response.status).toBe(207);
    expect(await response.text()).toContain('/caldav/user-1/');
  });

  it('points calendar-home-set at the home collection, not the first calendar (A07)', async () => {
    authenticateDavCredential.mockResolvedValue({ userId: 'user-1', credentialId: 'credential-1', maxDavMode: 'read_write' });
    query.mockResolvedValueOnce({ rows: [{ id: 'calendar-1', name: 'Personal', sync_token: 'sync-0', read_only: false }] });

    const response = await fetch(`${base}/caldav/user-1/`, {
      method: 'PROPFIND',
      headers: { authorization: basic('sam@example.test', 'test-dav-password'), depth: '0' },
    });

    expect(response.status).toBe(207);
    const body = await response.text();
    // Depth: 0 returns only the home itself, and the home-set is the home URL even
    // when calendars exist. The old response returned the first calendar here, so a
    // client that trusted it could never discover the others.
    expect(body).toContain('<C:calendar-home-set><D:href>/caldav/user-1/</D:href></C:calendar-home-set>');
    expect(body).not.toContain('/caldav/user-1/calendar-1/');
    expect(query.mock.calls[0][0]).toContain('WHERE c.user_id = $1');
    expect(query.mock.calls[0][1]).toEqual(['user-1']);
  });

  it('lists the member calendars on Depth: 1 with honest privileges and reports', async () => {
    authenticateDavCredential.mockResolvedValue({ userId: 'user-1', credentialId: 'credential-1', maxDavMode: 'read_write' });
    query.mockResolvedValueOnce({ rows: [
      { id: 'calendar-1', name: 'Personal', sync_token: 'sync-3', read_only: false },
      { id: 'calendar-2', name: 'Read only', sync_token: 'sync-1', read_only: true },
    ] });

    const response = await fetch(`${base}/caldav/user-1/`, {
      method: 'PROPFIND',
      headers: { authorization: basic('sam@example.test', 'test-dav-password'), depth: '1' },
    });

    expect(response.status).toBe(207);
    const body = await response.text();
    expect(body).toContain('/caldav/user-1/calendar-1/');
    expect(body).toContain('/caldav/user-1/calendar-2/');
    expect(body).toContain('<D:supported-report-set>');
    expect(body).toContain('<C:calendar-query/>');
    expect(body).toContain('<D:sync-collection/>');
    expect(body).toContain('<D:current-user-privilege-set>');
  });

  it('exposes external Google and Microsoft calendars in CalDAV discovery with read-only DAV privileges', async () => {
    authenticateDavCredential.mockResolvedValue({ userId: 'user-1', credentialId: 'credential-1', maxDavMode: 'read_write' });
    query.mockResolvedValueOnce({ rows: [
      { id: 'google-cal', name: 'Google Work', sync_token: 'sync-g', read_only: false, source: 'google', dav_mode: 'read_write' },
      { id: 'ms-cal', name: 'Microsoft Calendar', sync_token: 'sync-ms', read_only: false, source: 'microsoft', dav_mode: 'read_write' },
    ] });

    const response = await fetch(`${base}/caldav/user-1/`, {
      method: 'PROPFIND',
      headers: { authorization: basic('sam@example.test', 'test-dav-password'), depth: '1' },
    });

    expect(response.status).toBe(207);
    const body = await response.text();
    expect(body).toContain('/caldav/user-1/google-cal/');
    expect(body).toContain('/caldav/user-1/ms-cal/');
    expect(body).toContain('<D:privilege><D:read/></D:privilege>');
    expect(body).not.toContain('<D:write');
  });

  it('advertises only the DAV classes it implements', async () => {
    authenticateDavCredential.mockResolvedValue({ userId: 'user-1', credentialId: 'credential-1', maxDavMode: 'read_write' });

    const response = await fetch(`${base}/caldav/`, {
      method: 'OPTIONS',
      headers: { authorization: basic('sam@example.test', 'test-dav-password') },
    });

    const dav = response.headers.get('dav') || '';
    expect(dav).toContain('calendar-access');
    // No LOCK (class 2) and no extended MKCOL (class 3): advertising them made
    // clients probe methods this server does not implement.
    expect(dav).not.toMatch(/\b2\b/);
    expect(dav).not.toMatch(/\b3\b/);
  });

  it('lists only calendars owned by the DAV user', async () => {
    authenticateDavCredential.mockResolvedValue({ userId: 'user-1', credentialId: 'credential-1', maxDavMode: 'read_write' });
    query.mockResolvedValueOnce({ rows: [{ id: 'calendar-1', name: 'Personal', sync_token: 'token-1' }] });

    const response = await fetch(`${base}/caldav/user-1/calendar-1/`, {
      method: 'PROPFIND',
      headers: { authorization: basic('sam@example.test', 'test-dav-password'), depth: '0' },
    });

    expect(response.status).toBe(207);
    expect(await response.text()).toContain('Personal');
    expect(query.mock.calls[0][0]).toContain('WHERE c.id = $1 AND c.user_id = $2');
    expect(query.mock.calls[0][1]).toEqual(['calendar-1', 'user-1']);
  });

  it('advertises write privileges only for a writable calendar', async () => {
    authenticateDavCredential.mockResolvedValue({ userId: 'user-1', credentialId: 'credential-1', maxDavMode: 'read_write' });
    query.mockResolvedValueOnce({ rows: [{ id: 'calendar-1', name: 'Personal', sync_token: 'sync-1', read_only: false }] });
    const writable = await fetch(`${base}/caldav/user-1/calendar-1/`, {
      method: 'PROPFIND',
      headers: { authorization: basic('sam@example.test', 'test-dav-password'), depth: '0' },
    });
    const writableBody = await writable.text();
    expect(writableBody).toContain('<D:current-user-privilege-set>');
    expect(writableBody).toContain('<D:privilege><D:write/></D:privilege>');
    expect(writableBody).toContain('<D:privilege><D:bind/></D:privilege>');

    query.mockReset();
    query.mockResolvedValueOnce({ rows: [{ id: 'calendar-2', name: 'Imported', sync_token: 'sync-2', read_only: true }] });
    const readOnly = await fetch(`${base}/caldav/user-1/calendar-2/`, {
      method: 'PROPFIND',
      headers: { authorization: basic('sam@example.test', 'test-dav-password'), depth: '0' },
    });
    const readOnlyBody = await readOnly.text();
    expect(readOnlyBody).toContain('<D:privilege><D:read/></D:privilege>');
    expect(readOnlyBody).not.toContain('<D:write');

    // A calendar synced from an external source is writable only through its own
    // adapter, so CalDAV must not advertise write privileges for it.
    query.mockReset();
    query.mockResolvedValueOnce({ rows: [{ id: 'calendar-3', name: 'Remote', sync_token: 'sync-3', read_only: false, source: 'caldav' }] });
    const synced = await fetch(`${base}/caldav/user-1/calendar-3/`, {
      method: 'PROPFIND',
      headers: { authorization: basic('sam@example.test', 'test-dav-password'), depth: '0' },
    });
    const syncedBody = await synced.text();
    expect(syncedBody).toContain('<D:privilege><D:read/></D:privilege>');
    expect(syncedBody).not.toContain('<D:write');
  });
});

describe('CalDAV calendar objects', () => {
  it('uses embedded Exchange timezone rules in summer and winter and accepts explicit DATE-TIME', () => {
    for (const [month, hour] of [['09', '07'], ['01', '08']]) {
      const event = parseCalendarEvent(outlookCalendar(month));
      expect(event?.startsAt.toISOString()).toBe(`2026-${month}-10T${hour}:00:00.000Z`);
      expect(event ? event.endsAt.getTime() - event.startsAt.getTime() : Number.NaN).toBe(3600000);
      expect(event?.timeZone).toBe('Central European Standard Time');
    }
  });
  it('does not read VALARM dates or titles as event properties', () => {
    const event = parseCalendarEvent(outlookCalendar('09', 'BEGIN:VALARM\nDTSTART:20260910T050000Z\nSUMMARY:Alarm\nACTION:DISPLAY\nEND:VALARM\n'));
    expect(event?.summary).toBe('Planning');
    expect(event?.startsAt.toISOString()).toBe('2026-09-10T07:00:00.000Z');
  });
  it('does not guess offsets for an unknown zone without its definition', () => {
    expect(parseCalendarEvent(outlookCalendar().replace(/BEGIN:VTIMEZONE[\s\S]*?END:VTIMEZONE/, ''))).toBeNull();
  });
  it('accepts case-insensitive iCalendar component markers and properties', () => {
    const event = parseEvent('begin:vcalendar\r\nbegin:vevent\r\nuid:case-insensitive\r\ndtstart:20260901T090000Z\r\ndtend:20260901T100000Z\r\nsummary:Planning\r\nend:vevent\r\nend:vcalendar\r\n');

    expect(event).toMatchObject({ uid: 'case-insensitive', summary: 'Planning' });
    expect(event.startsAt).toEqual(new Date('2026-09-01T09:00:00.000Z'));
  });

  it('projects a recurring VEVENT while preserving standard scheduling fields in its raw iCalendar object', () => {
    const raw = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VTIMEZONE\r\nTZID:Europe/Berlin\r\nEND:VTIMEZONE\r\nBEGIN:VEVENT\r\nUID:weekly-planning\r\nDTSTART;TZID=Europe/Berlin:20260901T090000\r\nDURATION:PT1H\r\nRRULE:FREQ=WEEKLY;COUNT=4\r\nSTATUS:CONFIRMED\r\nTRANSP:OPAQUE\r\nATTENDEE;CN=Sam;PARTSTAT=ACCEPTED:mailto:sam@example.test\r\nBEGIN:VALARM\r\nTRIGGER:-PT15M\r\nACTION:DISPLAY\r\nDESCRIPTION:Reminder\r\nEND:VALARM\r\nEND:VEVENT\r\nBEGIN:VTODO\r\nUID:todo-1\r\nSUMMARY:Ignored task projection\r\nEND:VTODO\r\nEND:VCALENDAR\r\n';

    const event = parseEvent(raw);

    expect(event).toMatchObject({ uid: 'weekly-planning', summary: null, allDay: false, timeZone: 'Europe/Berlin' });
    expect(event.startsAt).toEqual(new Date('2026-09-01T07:00:00.000Z'));
    expect(event.endsAt).toEqual(new Date('2026-09-01T08:00:00.000Z'));
    expect(event.raw).toBe(raw);
  });

  it('rejects an empty UID before projecting a calendar event', () => {
    const event = parseCalendarEvent('BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:\r\nDTSTART:20260901T090000Z\r\nDTEND:20260901T100000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n');

    expect(event).toBeNull();
  });

  it('creates a local event with an ETag and returns it through GET', async () => {
    authenticateDavCredential.mockResolvedValue({ userId: 'user-1', credentialId: 'credential-1', maxDavMode: 'read_write' });
    query
      .mockResolvedValueOnce({ rows: [{ id: 'calendar-1', source: 'local', read_only: false }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ uid: 'event-1', etag: 'etag-1' }] })
      .mockResolvedValueOnce({ rows: [] });

    const put = await fetch(`${base}/caldav/user-1/calendar-1/event-1.ics`, {
      method: 'PUT',
      headers: {
        authorization: basic('sam@example.test', 'test-dav-password'),
        'content-type': 'text/calendar; charset=utf-8',
        'if-none-match': '*',
      },
      body: 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:event-1\r\nDTSTART:20260901T090000Z\r\nDTEND:20260901T100000Z\r\nSUMMARY:Planning\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n',
    });

    expect(put.status).toBe(201);
    expect(put.headers.get('etag')).toBe('"etag-1"');
    expect(query.mock.calls[2][0]).toContain('INSERT INTO calendar_events');

    query.mockReset();
    query.mockResolvedValueOnce({ rows: [{ raw_ical: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n', etag: 'etag-1' }] });
    const get = await fetch(`${base}/caldav/user-1/calendar-1/event-1.ics`, {
      headers: { authorization: basic('sam@example.test', 'test-dav-password') },
    });

    expect(get.status).toBe(200);
    expect(get.headers.get('etag')).toBe('"etag-1"');
    expect(await get.text()).toContain('BEGIN:VCALENDAR');
  });

  it('accepts folded properties and DATE all-day values', async () => {
    authenticateDavCredential.mockResolvedValue({ userId: 'user-1', credentialId: 'credential-1', maxDavMode: 'read_write' });
    query
      .mockResolvedValueOnce({ rows: [{ id: 'calendar-1', source: 'local', read_only: false }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ uid: 'all-day', etag: 'etag-1' }] });

    const response = await fetch(`${base}/caldav/user-1/calendar-1/all-day.ics`, {
      method: 'PUT',
      headers: { authorization: basic('sam@example.test', 'test-dav-password') },
      body: 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:all-day\r\nDTSTART;VALUE=DATE:20260901\r\nDTEND;VALUE=DATE:20260903\r\nSUMMARY:Planning for the \r\n autumn release\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n',
    });

    expect(response.status).toBe(201);
    expect(query.mock.calls[2][1]).toEqual(expect.arrayContaining([
      'calendar-1', 'user-1', 'all-day', expect.any(String), 'Planning for the autumn release',
      new Date('2026-09-01T00:00:00.000Z'), new Date('2026-09-03T00:00:00.000Z'), true,
    ]));
  });

  it('converts TZID events and supported durations to UTC', async () => {
    authenticateDavCredential.mockResolvedValue({ userId: 'user-1', credentialId: 'credential-1', maxDavMode: 'read_write' });
    query
      .mockResolvedValueOnce({ rows: [{ id: 'calendar-1', source: 'local', read_only: false }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ uid: 'berlin-event', etag: 'etag-1' }] });

    const response = await fetch(`${base}/caldav/user-1/calendar-1/berlin-event.ics`, {
      method: 'PUT',
      headers: { authorization: basic('sam@example.test', 'test-dav-password') },
      body: 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:berlin-event\r\nDTSTART;TZID=Europe/Berlin:20260901T090000\r\nDURATION:PT90M\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n',
    });

    expect(response.status).toBe(201);
    expect(query.mock.calls[2][1]).toEqual(expect.arrayContaining([
      new Date('2026-09-01T07:00:00.000Z'), new Date('2026-09-01T08:30:00.000Z'), false,
    ]));
  });

  it('rejects malformed end semantics before storing', async () => {
    authenticateDavCredential.mockResolvedValue({ userId: 'user-1', credentialId: 'credential-1', maxDavMode: 'read_write' });
    for (const body of [
      'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:both-end-values\r\nDTSTART:20260901T090000Z\r\nDTEND:20260901T100000Z\r\nDURATION:PT1H\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n',
    ]) {
      query.mockReset();
      query.mockResolvedValueOnce({ rows: [{ id: 'calendar-1', source: 'local', read_only: false }] });
      const response = await fetch(`${base}/caldav/user-1/calendar-1/both-end-values.ics`, {
        method: 'PUT', headers: { authorization: basic('sam@example.test', 'test-dav-password') }, body,
      });
      expect(response.status).toBe(400);
      expect(query).toHaveBeenCalledTimes(1);
    }
  });

  it('rejects an unknown sync token before enumerating calendar objects', async () => {
    authenticateDavCredential.mockResolvedValue({ userId: 'user-1', credentialId: 'credential-1', maxDavMode: 'read_write' });
    query.mockResolvedValueOnce({ rows: [{ id: 'calendar-1', sync_token: 'current-token' }] });

    const response = await fetch(`${base}/caldav/user-1/calendar-1/`, {
      method: 'REPORT',
      headers: { authorization: basic('sam@example.test', 'test-dav-password'), 'content-type': 'application/xml' },
      body: '<D:sync-collection xmlns:D="DAV:"><D:sync-token>stale-token</D:sync-token></D:sync-collection>',
    });

    // RFC 6578 §3.2: an unrecognised sync token is the 403 valid-sync-token
    // precondition, which tells the client to resynchronise from scratch.
    expect(response.status).toBe(403);
    expect(await response.text()).toContain('valid-sync-token');
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('returns only changes since a sync token, including deletion tombstones', async () => {
    authenticateDavCredential.mockResolvedValue({ userId: 'user-1', credentialId: 'credential-1', maxDavMode: 'read_write' });
    query
      .mockResolvedValueOnce({ rows: [{ id: 'calendar-1', sync_token: 'sync-3', sync_version: 3 }] })
      .mockResolvedValueOnce({ rows: [
        { sync_version: '3', sync_min_version: '0', resource: { uid: 'updated', dav_filename: 'updated.ics', recurrence_id: '', etag: 'etag-2', deleted: false, raw_ical: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n' } },
        { sync_version: '3', sync_min_version: '0', resource: { uid: 'deleted', dav_filename: 'deleted.ics', recurrence_id: '', etag: null, deleted: true, raw_ical: null } },
      ] });

    const response = await fetch(`${base}/caldav/user-1/calendar-1/`, {
      method: 'REPORT',
      headers: { authorization: basic('sam@example.test', 'test-dav-password'), 'content-type': 'application/xml' },
      body: '<D:sync-collection xmlns:D="DAV:"><D:sync-token>sync-1</D:sync-token></D:sync-collection>',
    });

    const xml = await response.text();
    expect(response.status).toBe(207);
    expect(xml).toContain('/updated.ics');
    expect(xml).toContain('/deleted.ics');
    expect(xml).toContain('404 Not Found');
    expect(xml).toContain('<D:sync-token>sync-3</D:sync-token>');
    expect(query.mock.calls[1][0]).toContain('calendar_sync_changes');
    expect(query.mock.calls[1][0]).toContain('j.version <= o.sync_version');
    expect(query.mock.calls[1][0]).toContain('o.sync_min_version');
    expect(query.mock.calls[1][1]).toEqual(['calendar-1', 'user-1', 1]);
  });

  it('returns only explicitly requested resources for calendar-multiget', async () => {
    authenticateDavCredential.mockResolvedValue({ userId: 'user-1', credentialId: 'credential-1', maxDavMode: 'read_write' });
    query
      .mockResolvedValueOnce({ rows: [{ id: 'calendar-1', sync_token: 'sync-3', sync_version: 3 }] })
      .mockResolvedValueOnce({ rows: [{ uid: 'event-1', etag: 'etag-1', raw_ical: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n' }] });

    const response = await fetch(`${base}/caldav/user-1/calendar-1/`, {
      method: 'REPORT',
      headers: { authorization: basic('sam@example.test', 'test-dav-password'), 'content-type': 'application/xml' },
      body: '<C:calendar-multiget xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:D="DAV:"><D:href>/caldav/user-1/calendar-1/event%201.ics</D:href></C:calendar-multiget>',
    });

    expect(response.status).toBe(207);
    expect(query.mock.calls[1][0]).toContain("COALESCE(dav_filename, uid || '.ics') = ANY($3)");
    expect(query.mock.calls[1][1]).toEqual(['calendar-1', '', ['event 1.ics']]);
  });

  it('filters calendar-query results to the requested time range', async () => {
    authenticateDavCredential.mockResolvedValue({ userId: 'user-1', credentialId: 'credential-1', maxDavMode: 'read_write' });
    query
      .mockResolvedValueOnce({ rows: [{ id: 'calendar-1', sync_token: 'sync-3', sync_version: 3 }] })
      .mockResolvedValueOnce({ rows: [{ uid: 'event-1', etag: 'etag-1', raw_ical: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n' }] });

    const response = await fetch(`${base}/caldav/user-1/calendar-1/`, {
      method: 'REPORT',
      headers: { authorization: basic('sam@example.test', 'test-dav-password'), 'content-type': 'application/xml' },
      body: '<C:calendar-query xmlns:C="urn:ietf:params:xml:ns:caldav"><C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT"><C:time-range start="20260901T000000Z" end="20260902T000000Z"/></C:comp-filter></C:comp-filter></C:filter></C:calendar-query>',
    });

    expect(response.status).toBe(207);
    expect(query.mock.calls[1][0]).toContain('starts_at < $4 AND ends_at > $3');
    expect(query.mock.calls[1][1]).toEqual(['calendar-1', '', new Date('2026-09-01T00:00:00Z'), new Date('2026-09-02T00:00:00Z')]);
  });

  it('rejects a stale conditional update without mutating the event', async () => {
    authenticateDavCredential.mockResolvedValue({ userId: 'user-1', credentialId: 'credential-1', maxDavMode: 'read_write' });
    query
      .mockResolvedValueOnce({ rows: [{ id: 'calendar-1', source: 'local', read_only: false }] })
      .mockResolvedValueOnce({ rows: [{ etag: 'current-etag' }] });

    const response = await fetch(`${base}/caldav/user-1/calendar-1/event-1.ics`, {
      method: 'PUT',
      headers: { authorization: basic('sam@example.test', 'test-dav-password'), 'if-match': '"stale-etag"' },
      body: 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:event-1\r\nDTSTART:20260901T090000Z\r\nDTEND:20260901T100000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n',
    });

    expect(response.status).toBe(412);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('rejects a weak If-Match validator even when its value matches (RFC 9110 strong comparison)', async () => {
    authenticateDavCredential.mockResolvedValue({ userId: 'user-1', credentialId: 'credential-1', maxDavMode: 'read_write' });
    query
      .mockResolvedValueOnce({ rows: [{ id: 'calendar-1', source: 'local', read_only: false }] })
      .mockResolvedValueOnce({ rows: [{ etag: 'current-etag' }] });

    const response = await fetch(`${base}/caldav/user-1/calendar-1/event-1.ics`, {
      method: 'PUT',
      headers: { authorization: basic('sam@example.test', 'test-dav-password'), 'if-match': 'W/"current-etag"' },
      body: 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:event-1\r\nDTSTART:20260901T090000Z\r\nDTEND:20260901T100000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n',
    });

    expect(response.status).toBe(412);
    // The two reads are the calendar and the current event; no write was attempted.
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO calendar_events'))).toBe(false);
  });

  it('accepts a strong If-Match validator that matches the current ETag', async () => {
    authenticateDavCredential.mockResolvedValue({ userId: 'user-1', credentialId: 'credential-1', maxDavMode: 'read_write' });
    query
      .mockResolvedValueOnce({ rows: [{ id: 'calendar-1', source: 'local', read_only: false }] })
      .mockResolvedValueOnce({ rows: [{ uid: 'event-1', etag: 'current-etag' }] })
      .mockResolvedValueOnce({ rows: [{ uid: 'event-1', etag: 'next-etag' }] });

    const response = await fetch(`${base}/caldav/user-1/calendar-1/event-1.ics`, {
      method: 'PUT',
      headers: { authorization: basic('sam@example.test', 'test-dav-password'), 'if-match': '"current-etag"' },
      body: 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:event-1\r\nDTSTART:20260901T090000Z\r\nDTEND:20260901T100000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n',
    });

    expect(response.status).toBe(204);
    expect(response.headers.get('etag')).toBe('"next-etag"');
  });

  it('rejects CalDAV mutation of an event whose invitation lifecycle is managed by Inboxora', async () => {
    authenticateDavCredential.mockResolvedValue({ userId: 'user-1', credentialId: 'credential-1', maxDavMode: 'read_write' });
    query
      .mockResolvedValueOnce({ rows: [{ id: 'calendar-1', source: 'local', read_only: false }] })
      .mockResolvedValueOnce({ rows: [{ etag: 'current-etag', invite_account_id: 'account-1' }] });

    const response = await fetch(`${base}/caldav/user-1/calendar-1/event-1.ics`, {
      method: 'PUT', headers: { authorization: basic('sam@example.test', 'test-dav-password') },
      body: 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:event-1\r\nDTSTART:20260901T090000Z\r\nDTEND:20260901T100000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n',
    });

    expect(response.status).toBe(409);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('rejects CalDAV deletion of an event whose invitation lifecycle is managed by Inboxora', async () => {
    authenticateDavCredential.mockResolvedValue({ userId: 'user-1', credentialId: 'credential-1', maxDavMode: 'read_write' });
    query
      .mockResolvedValueOnce({ rows: [{ id: 'calendar-1', source: 'local', read_only: false }] })
      .mockResolvedValueOnce({ rows: [{ etag: 'current-etag', invite_account_id: 'account-1' }] });

    const response = await fetch(`${base}/caldav/user-1/calendar-1/event-1.ics`, {
      method: 'DELETE', headers: { authorization: basic('sam@example.test', 'test-dav-password') },
    });

    expect(response.status).toBe(409);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('keeps the CalDAV write guarded when an invitation is enabled after its initial read', async () => {
    authenticateDavCredential.mockResolvedValue({ userId: 'user-1', credentialId: 'credential-1', maxDavMode: 'read_write' });
    query
      .mockResolvedValueOnce({ rows: [{ id: 'calendar-1', source: 'local', read_only: false }] })
      .mockResolvedValueOnce({ rows: [{ etag: 'current-etag', invite_account_id: null }] })
      // A concurrent Inboxora update enabled invitations before the UPSERT locked the row.
      .mockResolvedValueOnce({ rows: [] });

    const response = await fetch(`${base}/caldav/user-1/calendar-1/event-1.ics`, {
      method: 'PUT', headers: { authorization: basic('sam@example.test', 'test-dav-password') },
      body: 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:event-1\r\nDTSTART:20260901T090000Z\r\nDTEND:20260901T100000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n',
    });

    expect(response.status).toBe(409);
    expect(query.mock.calls[2][0]).toContain('WHERE calendar_events.invite_account_id IS NULL');
  });

  it('keeps the CalDAV deletion guarded when an invitation is enabled after its initial read', async () => {
    authenticateDavCredential.mockResolvedValue({ userId: 'user-1', credentialId: 'credential-1', maxDavMode: 'read_write' });
    query
      .mockResolvedValueOnce({ rows: [{ id: 'calendar-1', source: 'local', read_only: false }] })
      .mockResolvedValueOnce({ rows: [{ etag: 'current-etag', invite_account_id: null }] })
      // A concurrent Inboxora update enabled invitations before DELETE locked the row.
      .mockResolvedValueOnce({ rows: [] });

    const response = await fetch(`${base}/caldav/user-1/calendar-1/event-1.ics`, {
      method: 'DELETE', headers: { authorization: basic('sam@example.test', 'test-dav-password') },
    });

    expect(response.status).toBe(409);
    expect(query.mock.calls[2][0]).toContain('AND invite_account_id IS NULL');
  });
});

 it('maps folded event metadata and quoted participant parameters through DAV PUT', async () => {
  authenticateDavCredential.mockResolvedValue({ userId: 'user-1', credentialId: 'credential-1', maxDavMode: 'read_write' });
  query.mockResolvedValueOnce({ rows: [{ id: 'calendar-1', source: 'local', read_only: false }] })
    .mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ uid: 'synthetic-exchange-event', etag: 'mapped' }] });
  const raw = outlookCalendar('09', 'DESCRIPTION:First line\\nSecond \r\n line\r\nLOCATION:Room\\, A\r\nURL:https://example.test/meeting\r\nORGANIZER;CN="Team: Europe":mailto:team@example.test\r\nATTENDEE;CN="Doe; Jane":mailto:jane@example.test\r\n');
  const event = parseEvent(raw);
  expect(event).toMatchObject({ description: 'First line\nSecond line', location: 'Room, A', url: 'https://example.test/meeting', organizer: 'team@example.test', attendees: ['jane@example.test'] });
  const response = await fetch(`${base}/caldav/user-1/calendar-1/synthetic-exchange-event.ics`, { method: 'PUT', headers: { authorization: basic('sam@example.test', 'test-dav-password') }, body: raw });
  expect(response.status).toBe(201);
  expect(queryParametersAt(2).slice(9, 14)).toEqual([event.description, event.location, event.url, event.organizer, JSON.stringify(event.attendees)]);
 });

it('keeps client resource filenames independent of the embedded calendar UID', async () => {
 authenticateDavCredential.mockResolvedValue({ userId: 'user-1', credentialId: 'credential-1', maxDavMode: 'read_write' });
 query.mockResolvedValueOnce({ rows: [{ id: 'calendar-1', source: 'local', read_only: false }] }).mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ uid: 'synthetic-exchange-event', etag: 'etag' }] });
 const response = await fetch(`${base}/caldav/user-1/calendar-1/client-generated.ics`, { method: 'PUT', headers: { authorization: basic('sam@example.test','secret'), 'if-none-match': '*' }, body: outlookCalendar() });
 expect(response.status).toBe(201);
 expect(queryParametersAt(2)[2]).toBe('synthetic-exchange-event');
 expect(queryParametersAt(2)[14]).toBe('client-generated.ics');
 query.mockReset(); query.mockResolvedValueOnce({ rows: [{ raw_ical: outlookCalendar(), etag: 'etag' }] });
 const get = await fetch(`${base}/caldav/user-1/calendar-1/client-generated.ics`, { headers: { authorization: basic('sam@example.test','secret') } });
 expect(get.status).toBe(200); expect(queryParametersAt(0)[2]).toBe('client-generated.ics');
 expect(query.mock.calls[0][0]).toContain('COALESCE(e.dav_filename');

});

describe('a time-range query is decided by the projection', () => {
  it('excludes a series that never occurs inside the window', async () => {
    // `OR recurring` selects candidates; a series whose rule never lands in the window is one that matches
    // nothing, and returning it hands the client resources it did not ask for.
    authenticateDavCredential.mockResolvedValue({ userId: 'user-1', credentialId: 'credential-1', maxDavMode: 'read_write' });
    const inside = [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:inside-window',
      'DTSTART:20260901T090000Z', 'DTEND:20260901T100000Z',
      'RRULE:FREQ=DAILY;COUNT=3', 'SUMMARY:Daily', 'END:VEVENT', 'END:VCALENDAR', '',
    ].join('\r\n');
    const outside = [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:outside-window',
      'DTSTART:20200101T090000Z', 'DTEND:20200101T100000Z',
      'RRULE:FREQ=DAILY;COUNT=3', 'SUMMARY:Long finished', 'END:VEVENT', 'END:VCALENDAR', '',
    ].join('\r\n');
    query
      .mockResolvedValueOnce({ rows: [{ id: 'calendar-1', sync_token: 'sync-9', sync_version: 9 }] })
      .mockResolvedValueOnce({ rows: [
        { uid: 'inside-window', etag: 'etag-1', raw_ical: inside, dav_filename: null },
        { uid: 'outside-window', etag: 'etag-2', raw_ical: outside, dav_filename: null },
      ] });

    const response = await fetch(`${base}/caldav/user-1/calendar-1/`, {
      method: 'REPORT',
      headers: { authorization: basic('sam@example.test', 'test-dav-password'), 'content-type': 'application/xml' },
      body: '<C:calendar-query xmlns:C="urn:ietf:params:xml:ns:caldav"><C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT"><C:time-range start="20260901T000000Z" end="20260904T000000Z"/></C:comp-filter></C:comp-filter></C:filter></C:calendar-query>',
    });
    const xml = await response.text();
    expect(xml).toContain('inside-window');
    expect(xml).not.toContain('outside-window');
  });

  it('projects candidates through the bounded pool instead of the event loop', async () => {
    authenticateDavCredential.mockResolvedValue({ userId: 'user-1', credentialId: 'credential-1', maxDavMode: 'read_write' });
    const raw = [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:pooled',
      'DTSTART:20260901T090000Z', 'DTEND:20260901T100000Z',
      'RRULE:FREQ=DAILY;COUNT=3', 'SUMMARY:Daily', 'END:VEVENT', 'END:VCALENDAR', '',
    ].join('\r\n');
    query
      .mockResolvedValueOnce({ rows: [{ id: 'calendar-1', sync_token: 'sync-9', sync_version: 9 }] })
      .mockResolvedValueOnce({ rows: [{ id: 'pooled-1', uid: 'pooled', etag: 'etag-pooled', raw_ical: raw, dav_filename: null }] });

    const response = await fetch(`${base}/caldav/user-1/calendar-1/`, {
      method: 'REPORT',
      headers: { authorization: basic('sam@example.test', 'test-dav-password'), 'content-type': 'application/xml' },
      body: '<C:calendar-query xmlns:C="urn:ietf:params:xml:ns:caldav"><C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT"><C:time-range start="20260901T000000Z" end="20260904T000000Z"/></C:comp-filter></C:comp-filter></C:filter></C:calendar-query>',
    });

    expect(response.status).toBe(207);
    expect(projectCalendarResources).toHaveBeenCalledTimes(1);
    const [rows, from, to, options] = projectCalendarResources.mock.calls[0];
    expect(rows).toHaveLength(1);
    // The resource identity travels with the row so the pool can key its cache.
    expect(rows[0]).toMatchObject({ id: 'pooled-1', etag: 'etag-pooled' });
    expect(from).toEqual(new Date('2026-09-01T00:00:00Z'));
    expect(to).toEqual(new Date('2026-09-04T00:00:00Z'));
    expect(options?.userId).toBe('user-1');
    expect(await response.text()).toContain('pooled.ics');
  });
});

describe('a report is dispatched by its root element', () => {
  it('reads a multiget as a multiget even when an href carries another report name', async () => {
    // Dispatch used to be a substring search, so a client asking for a resource whose filename contains
    // "calendar-query" had its request read as a query — the plan names this as the thing not to do.
    authenticateDavCredential.mockResolvedValue({ userId: 'user-1', credentialId: 'credential-1', maxDavMode: 'read_write' });
    query
      .mockResolvedValueOnce({ rows: [{ id: 'calendar-1', sync_token: 'sync-4', sync_version: 4 }] })
      .mockResolvedValueOnce({ rows: [{ uid: 'named-oddly', etag: 'etag-1', raw_ical: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n', dav_filename: 'calendar-query.ics' }] });

    const response = await fetch(`${base}/caldav/user-1/calendar-1/`, {
      method: 'REPORT',
      headers: { authorization: basic('sam@example.test', 'test-dav-password'), 'content-type': 'application/xml' },
      body: '<C:calendar-multiget xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:D="DAV:"><D:prop><D:getetag/></D:prop><D:href>/caldav/user-1/calendar-1/calendar-query.ics</D:href></C:calendar-multiget>',
    });
    // A multiget answers 207 with the requested resource; being read as a query would have answered differently.
    expect(response.status).toBe(207);
    expect(await response.text()).toContain('calendar-query.ics');
  });
});
