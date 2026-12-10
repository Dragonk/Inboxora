// Real PostgreSQL tests for the Microsoft Graph calendar read sync (P07d). The provider is faked at the
// HTTP boundary; discovery, the remote link, the stored series, the lease and the delta cursor are real.
//
// Run with:
//   DB_HOST=127.0.0.1 DB_PORT=55432 DB_NAME=… DB_USER=… DB_PASSWORD=… \
//     npx vitest run src/services/providers/microsoft/graphCalendarSync.integration.test.ts

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import crypto from 'crypto';
import type { PoolClient } from 'pg';
import { pool } from '../../db.js';
import { MICROSOFT_GRANT_AUDIENCE, MICROSOFT_ISSUER, storeOAuthGrant, upsertProviderConnection } from '../../providerAuthService.js';
import { projectCalendarResource } from '../../../utils/calendarRecurrence.js';
import { syncGraphCalendar } from './graphCalendarSync.js';
import { applyGraphEventGroup, applyGraphEventGroupsPage } from './graphCalendarSync.js';
import type { GraphEvent } from './graphCalendar.js';

const hasPg = process.env.DB_HOST && process.env.DB_NAME;
const describeOrSkip = hasPg ? describe : describe.skip;

const USER_ID = '00000000-0000-0000-0000-0000000004f1';
const CONFIG = { clientId: 'client-1', clientSecret: 'secret-1', redirectUri: 'https://inboxora.example/oauth/google/callback', tenantId: 'common', providerRedirectUri: '' };
const originalKey = process.env.ENCRYPTION_KEY;

const DELTA_LINK_1 = 'https://graph.microsoft.com/v1.0/me/calendars/cal-1/events/delta?$deltatoken=1';

const CALENDAR_LIST = {
  value: [
    { id: 'cal-1', name: 'Calendar', canEdit: true, isDefaultCalendar: true, hexColor: '#0f6cbd' },
    { id: 'cal-2', name: 'Team', canEdit: false, hexColor: '#1a7f37' },
  ],
};

const master: GraphEvent = {
  id: 'evt-master', iCalUId: 'standup@contoso.test', subject: 'Standup',
  // Graph's own version of the item; it is what the link must record (CAL-05).
  changeKey: 'graph-change-1',
  start: { dateTime: '2026-09-01T09:00:00.0000000', timeZone: 'Europe/Warsaw' },
  end: { dateTime: '2026-09-01T09:30:00.0000000', timeZone: 'Europe/Warsaw' },
  recurrence: { pattern: { type: 'weekly', daysOfWeek: ['tuesday'], interval: 1 }, range: { type: 'numbered', numberOfOccurrences: 4 } },
};
const single: GraphEvent = {
  id: 'evt-single', iCalUId: 'dentist@contoso.test', subject: 'Dentist',
  start: { dateTime: '2026-09-10T15:00:00.0000000', timeZone: 'Europe/Warsaw' },
  end: { dateTime: '2026-09-10T15:30:00.0000000', timeZone: 'Europe/Warsaw' },
};

function json(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, headers: new Headers(), json: async () => body } as Response;
}

type GraphRoute = { matches: (url: string) => boolean; handle: (url: string) => Response | Promise<Response> };

/**
 * A stateful Graph fixture: every request must name its path, version and resource.
 *
 * The calendar adapter expands a delta page through one JSON `$batch`, so a batch is dispatched back
 * into the same per-resource routes: a sub-request URL is turned into the absolute v1.0 URL the routes
 * already match, and its answer becomes that sub-response. A resource no route knows is a 404 inside
 * the batch, exactly as Graph would answer it, instead of failing the whole page.
 */
function fakeProvider(routes: readonly GraphRoute[]) {
  const urls: string[] = [];
  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    urls.push(url);
    if (url.endsWith('/$batch')) {
      const body = JSON.parse(String(init?.body)) as { requests: Array<{ id: string; url: string }> };
      const responses = [];
      for (const request of body.requests) {
        const absolute = `https://graph.microsoft.com/v1.0${request.url}`;
        const route = routes.find(candidate => candidate.matches(absolute));
        if (!route) {
          responses.push({ id: request.id, status: 404, body: { error: { code: 'ErrorItemNotFound', message: 'not found' } } });
          continue;
        }
        const response = await route.handle(absolute);
        responses.push({ id: request.id, status: response.status, body: await response.json() });
      }
      return json({ responses });
    }
    const route = routes.find(candidate => candidate.matches(url));
    if (!route) throw new Error(`Unexpected Graph request: ${url}`);
    return route.handle(url);
  };
  return { fetchImpl: fetchImpl as unknown as typeof fetch, urls };
}

function graphPath(pathname: string, body: unknown, status = 200): GraphRoute {
  return { matches: url => new URL(url).pathname === pathname, handle: () => json(body, status) };
}

function graphUrl(url: string, body: unknown, status = 200): GraphRoute {
  return { matches: candidate => candidate === url, handle: () => json(body, status) };
}

async function autocommit<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try { return await fn(client); } finally { client.release(); }
}

async function inTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function seedConnection(): Promise<string> {
  return inTransaction(async client => {
    const connectionId = await upsertProviderConnection(client, {
      userId: USER_ID, provider: 'microsoft', issuer: MICROSOFT_ISSUER, subject: 'sub-calendar',
    });
    await storeOAuthGrant(client, {
      connectionId,
      audience: MICROSOFT_GRANT_AUDIENCE,
      accessToken: 'access-valid',
      refreshToken: 'refresh-1',
      expiresAt: new Date(Date.now() + 3600_000),
      scopes: ['https://graph.microsoft.com/Calendars.ReadWrite'],
      clientIdAtIssue: CONFIG.clientId,
    });
    return connectionId;
  });
}

async function storedEvents(): Promise<Array<{ uid: string; raw_ical: string }>> {
  const result = await autocommit(client => client.query<{ uid: string; raw_ical: string }>(
    'SELECT uid, raw_ical FROM calendar_events WHERE user_id = $1 ORDER BY uid', [USER_ID],
  ));
  return result.rows;
}

function project(raw: string, from: string, to: string): string[] {
  return projectCalendarResource(
    { id: 'row', calendar_id: 'cal', raw_ical: raw },
    new Date(from), new Date(to),
  ).map(event => event.starts_at?.toISOString() ?? 'missing').sort();
}

// These cases do real database work while the whole gated set shares one PostgreSQL instance, so a
// 5-second default is a deadline on the machine rather than on the behaviour: the rebuild case was
// observed timing out at 5.8s under that load while passing alone. The timeout is raised (the
// assertions still have to pass) rather than the test being weakened or skipped.
const PG_TEST_TIMEOUT_MS = 30_000;

describeOrSkip('Microsoft Graph calendar sync (PostgreSQL)', { timeout: PG_TEST_TIMEOUT_MS }, () => {
  beforeAll(async () => {
    process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
    await autocommit(client => client.query(
      `INSERT INTO users (id, username) VALUES ($1, 'graph-calendar-user') ON CONFLICT (id) DO NOTHING`,
      [USER_ID],
    ));
  });

  afterAll(async () => {
    await autocommit(client => client.query('DELETE FROM users WHERE id = $1', [USER_ID]));
    if (originalKey === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = originalKey;
  });

  beforeEach(async () => {
    await autocommit(async client => {
      await client.query('DELETE FROM provider_connections WHERE user_id = $1', [USER_ID]);
      await client.query('DELETE FROM calendars WHERE user_id = $1', [USER_ID]);
    });
  });

  it('creates hidden read-only calendars, records the provider permission, and stores the series', async () => {
    const connectionId = await seedConnection();
    const provider = fakeProvider([
      graphPath('/v1.0/me/calendars', CALENDAR_LIST),
      graphPath('/beta/me/calendars/cal-1/events/delta', {
        value: [{ id: master.id }, { id: single.id }], '@odata.deltaLink': DELTA_LINK_1,
      }),
      graphPath('/v1.0/me/calendars/cal-1/events/evt-master', master),
      graphPath('/v1.0/me/calendars/cal-1/events/evt-single', single),
      graphPath('/beta/me/calendars/cal-2/events/delta', {
        value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/calendars/cal-2/events/delta?$deltatoken=2',
      }),
    ]);

    const result = await syncGraphCalendar({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: provider.fetchImpl });
    expect(result).toMatchObject({ collections: 2, created: 2, updated: 0, deleted: 0, errors: [] });
    expect(provider.urls[0]).toContain('/me/calendars');
    expect(decodeURIComponent(provider.urls[1])).toContain('/me/calendars/cal-1/events/delta');
    // GRAPH-02: the delta function does not accept `$select` (nor `$top`); the projection is requested by the
    // resource's own default shape and paged with the `odata.maxpagesize` preference.
    expect(decodeURIComponent(provider.urls[1])).not.toContain('$select');
    expect(decodeURIComponent(provider.urls[1])).not.toContain('$top');

    const calendars = await autocommit(client => client.query<{ source: string; read_only: boolean; dav_mode: string; color: string }>(
      'SELECT source, read_only, dav_mode, color FROM calendars WHERE user_id = $1 ORDER BY name', [USER_ID],
    ));
    expect(calendars.rows).toHaveLength(2);
    for (const row of calendars.rows) {
      expect(row).toMatchObject({ source: 'microsoft', read_only: true, dav_mode: 'read_write' });
    }
    expect(calendarColors(calendars.rows)).toEqual(['#0f6cbd', '#1a7f37']);

    // The provider's own permission is recorded on the collection link: the calendar Graph refuses to
    // edit can never be offered for write-back.
    const collections = await autocommit(client => client.query<{ remote_id: string; source_access: string }>(
      'SELECT remote_id, source_access FROM integration_collections WHERE user_id = $1 ORDER BY remote_id', [USER_ID],
    ));
    expect(collections.rows).toEqual([
      { remote_id: 'cal-1', source_access: 'read_write' },
      { remote_id: 'cal-2', source_access: 'read_only' },
    ]);

    const events = await storedEvents();
    expect(events.map(event => event.uid)).toEqual(['dentist@contoso.test', 'standup@contoso.test']);
    const series = events.find(event => event.uid === 'standup@contoso.test');
    if (!series) throw new Error('expected the series to be stored');
    expect(series.raw_ical).toContain('BEGIN:VTIMEZONE');
    expect(series.raw_ical).toContain('RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=4');
    expect(project(series.raw_ical, '2026-09-01T00:00:00Z', '2026-10-01T00:00:00Z')).toEqual([
      '2026-09-01T07:00:00.000Z', '2026-09-08T07:00:00.000Z', '2026-09-15T07:00:00.000Z', '2026-09-22T07:00:00.000Z',
    ]);

    const state = await autocommit(client => client.query<{ cursor: string | null }>(
      'SELECT cursor FROM sync_states WHERE user_id = $1 AND feature = $2 AND coverage = \'events\' ORDER BY created_at ASC', [USER_ID, 'calendars'],
    ));
    expect(state.rows[0]?.cursor).toBe(DELTA_LINK_1);

    // CAL-05: the link records Graph's `changeKey` for the item, not the hash of the locally merged iCalendar.
    const links = await autocommit(client => client.query<{ object_remote_id: string; remote_version: string | null }>(
      `SELECT object_remote_id, remote_version FROM remote_object_links
        WHERE user_id = $1 AND object_type = 'calendar_event' ORDER BY object_remote_id`, [USER_ID],
    ));
    expect(links.rows.find(row => row.object_remote_id === 'evt-master')?.remote_version).toBe('graph-change-1');
    expect(links.rows.find(row => row.object_remote_id === 'evt-single')?.remote_version).toBeNull();
  });

  it('refreshes a revoked write permission without touching the user’s choices', async () => {
    // SYNC-09: Google refreshed `source_access` on an already-linked calendar; Graph returned early and never
    // did, so a share whose write permission was revoked kept being described locally as writable.
    const connectionId = await seedConnection();
    await syncGraphCalendar({
      userId: USER_ID, connectionId, config: CONFIG,
      fetchImpl: fakeProvider([
        graphPath('/v1.0/me/calendars', CALENDAR_LIST),
        graphPath('/beta/me/calendars/cal-1/events/delta', { value: [], '@odata.deltaLink': DELTA_LINK_1 }),
        graphPath('/beta/me/calendars/cal-2/events/delta', { value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/calendars/cal-2/events/delta?$deltatoken=2' }),
      ]).fetchImpl,
    });
    const before = await autocommit(client => client.query<{ remote_id: string; source_access: string; enabled: boolean; user_access: string }>(
      'SELECT remote_id, source_access, enabled, user_access FROM integration_collections WHERE user_id = $1 ORDER BY remote_id', [USER_ID],
    ));
    expect(before.rows).toEqual([
      { remote_id: 'cal-1', source_access: 'read_write', enabled: true, user_access: 'source' },
      { remote_id: 'cal-2', source_access: 'read_only', enabled: true, user_access: 'source' },
    ]);
    // The user disables cal-2 and restricts write-back to a local-only choice; neither may be overwritten.
    await autocommit(client => client.query(
      "UPDATE integration_collections SET user_access = 'read_only' WHERE user_id = $1 AND remote_id = 'cal-2'", [USER_ID],
    ));

    const downgraded = { value: [{ ...CALENDAR_LIST.value[0], canEdit: false }, CALENDAR_LIST.value[1]] };
    await syncGraphCalendar({
      userId: USER_ID, connectionId, config: CONFIG,
      fetchImpl: fakeProvider([
        graphPath('/v1.0/me/calendars', downgraded),
        graphPath('/v1.0/me/calendars/cal-1/events/delta', { value: [], '@odata.deltaLink': DELTA_LINK_1 }),
        graphPath('/v1.0/me/calendars/cal-2/events/delta', { value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/calendars/cal-2/events/delta?$deltatoken=3' }),
      ]).fetchImpl,
    });

    const after = await autocommit(client => client.query<{ remote_id: string; source_access: string; enabled: boolean; user_access: string }>(
      'SELECT remote_id, source_access, enabled, user_access FROM integration_collections WHERE user_id = $1 ORDER BY remote_id', [USER_ID],
    ));
    expect(after.rows).toEqual([
      // The provider's fact follows the share; the user's own choice does not move.
      { remote_id: 'cal-1', source_access: 'read_only', enabled: true, user_access: 'source' },
      { remote_id: 'cal-2', source_access: 'read_only', enabled: true, user_access: 'read_only' },
    ]);
  });

  it('resumes from the stored delta link and merges a moved instance with a cancelled event', async () => {
    const connectionId = await seedConnection();
    await syncGraphCalendar({
      userId: USER_ID, connectionId, config: CONFIG,
      fetchImpl: fakeProvider([
        graphPath('/v1.0/me/calendars', CALENDAR_LIST),
        graphPath('/beta/me/calendars/cal-1/events/delta', {
          value: [{ id: master.id }, { id: single.id }], '@odata.deltaLink': DELTA_LINK_1,
        }),
        graphPath('/v1.0/me/calendars/cal-1/events/evt-master', master),
        graphPath('/v1.0/me/calendars/cal-1/events/evt-single', single),
        graphPath('/beta/me/calendars/cal-2/events/delta', {
          value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/calendars/cal-2/events/delta?$deltatoken=2',
        }),
      ]).fetchImpl,
    });

    const moved: GraphEvent = {
      id: 'evt-master_occ', iCalUId: 'standup@contoso.test', seriesMasterId: 'evt-master', type: 'occurrence',
      subject: 'Standup (moved)', originalStart: '2026-09-15T09:00:00.0000000',
      start: { dateTime: '2026-09-16T11:00:00.0000000', timeZone: 'Europe/Warsaw' },
      end: { dateTime: '2026-09-16T12:00:00.0000000', timeZone: 'Europe/Warsaw' },
    };
    const removed: GraphEvent = { id: 'evt-single', '@removed': { reason: 'deleted' } };
    const provider = fakeProvider([
      graphPath('/v1.0/me/calendars', CALENDAR_LIST),
      graphUrl(DELTA_LINK_1, {
        value: [{ id: moved.id }, removed], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/calendars/cal-1/events/delta?$deltatoken=2',
      }),
      graphPath('/v1.0/me/calendars/cal-1/events/evt-master_occ', moved),
      graphPath('/v1.0/me/calendars/cal-2/events/delta', {
        value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/calendars/cal-2/events/delta?$deltatoken=2',
      }),
    ]);

    const result = await syncGraphCalendar({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: provider.fetchImpl });
    expect(result).toMatchObject({ collections: 2, created: 0, updated: 1, deleted: 1, errors: [] });

    const events = await storedEvents();
    expect(events.map(event => event.uid)).toEqual(['standup@contoso.test']);
    const series = events[0];
    const occurrences = project(series.raw_ical, '2026-09-01T00:00:00Z', '2026-10-01T00:00:00Z');
    expect(occurrences).toContain('2026-09-16T09:00:00.000Z');
    expect(occurrences).not.toContain('2026-09-15T07:00:00.000Z');

    const state = await autocommit(client => client.query<{ cursor: string | null }>(
      `SELECT s.cursor FROM sync_states s JOIN integration_collections ic ON ic.id = s.collection_id
        WHERE s.user_id = $1 AND ic.remote_id = 'cal-1'`, [USER_ID],
    ));
    expect(state.rows[0]?.cursor).toContain('$deltatoken=2');
  });

  it('rebuilds from a baseline when Graph rejects the stored delta link', async () => {
    const connectionId = await seedConnection();
    await syncGraphCalendar({
      userId: USER_ID, connectionId, config: CONFIG,
      fetchImpl: fakeProvider([
        graphPath('/v1.0/me/calendars', { value: [CALENDAR_LIST.value[0]] }),
        graphPath('/beta/me/calendars/cal-1/events/delta', {
          value: [{ id: master.id }, { id: single.id }], '@odata.deltaLink': DELTA_LINK_1,
        }),
        graphPath('/v1.0/me/calendars/cal-1/events/evt-master', master),
        graphPath('/v1.0/me/calendars/cal-1/events/evt-single', single),
      ]).fetchImpl,
    });
    expect((await storedEvents()).map(event => event.uid)).toEqual(['dentist@contoso.test', 'standup@contoso.test']);

    const provider = fakeProvider([
      graphPath('/v1.0/me/calendars', { value: [CALENDAR_LIST.value[0]] }),
      // The stored cursor is gone: Graph answers 410, and the run rebuilds.
      graphUrl(DELTA_LINK_1, { error: { code: 'syncStateNotFound', message: 'gone' } }, 410),
      graphPath('/beta/me/calendars/cal-1/events/delta', {
        value: [{ id: master.id }], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/calendars/cal-1/events/delta?$deltatoken=9',
      }),
      graphPath('/v1.0/me/calendars/cal-1/events/evt-master', master),
    ]);

    const result = await syncGraphCalendar({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: provider.fetchImpl });
    expect(result).toMatchObject({ fullSync: true, errors: [] });
    // The rebuild reconciles: the event the baseline no longer lists is gone.
    expect((await storedEvents()).map(event => event.uid)).toEqual(['standup@contoso.test']);
  });
  it('resumes a capped run from its page checkpoint instead of re-reading the first page', async () => {
    const connectionId = await seedConnection();
    const NEXT = 'https://graph.microsoft.com/beta/me/calendars/cal-1/events/delta?$skiptoken=page-2';
    const first = fakeProvider([
      graphPath('/v1.0/me/calendars', { value: [CALENDAR_LIST.value[0]] }),
      graphPath('/beta/me/calendars/cal-1/events/delta', { value: [{ id: single.id }], '@odata.nextLink': NEXT }),
      graphPath('/v1.0/me/calendars/cal-1/events/evt-single', single),
    ]);
    const result = await syncGraphCalendar({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: first.fetchImpl, maxPages: 1 });
    expect(result.incompleteCollections).toBe(1);
    expect((await storedEvents()).map(event => event.uid)).toEqual([single.iCalUId]);

    // The cursor did not move, the continuation did: a restart can only resume, never skip.
    const state = await autocommit(client => client.query<{ page_checkpoint: string | null; cursor: string | null }>(
      `SELECT page_checkpoint, cursor FROM sync_states WHERE user_id = $1 AND feature = 'calendars' AND coverage = 'events'`, [USER_ID],
    ));
    expect(state.rows[0]?.cursor).toBeNull();
    expect(JSON.parse(state.rows[0]?.page_checkpoint ?? 'null')).toMatchObject({ nextLink: NEXT, fullSync: true });

    // The delta endpoint itself is not served this time: the run must start at the stored continuation.
    const resumed = fakeProvider([
      graphPath('/v1.0/me/calendars', { value: [CALENDAR_LIST.value[0]] }),
      graphUrl(NEXT, { value: [{ id: master.id }], '@odata.deltaLink': DELTA_LINK_1 }),
      graphPath('/v1.0/me/calendars/cal-1/events/evt-master', master),
    ]);
    const second = await syncGraphCalendar({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: resumed.fetchImpl });
    expect(second.errors).toEqual([]);
    expect(second.incompleteCollections).toBe(0);
    expect((await storedEvents()).map(event => event.uid).sort()).toEqual([master.iCalUId, single.iCalUId].sort());
    expect(resumed.urls).toContain(NEXT);

    const finished = await autocommit(client => client.query<{ page_checkpoint: string | null; cursor: string | null }>(
      `SELECT page_checkpoint, cursor FROM sync_states WHERE user_id = $1 AND feature = 'calendars' AND coverage = 'events'`, [USER_ID],
    ));
    expect(finished.rows[0]).toEqual({ page_checkpoint: null, cursor: DELTA_LINK_1 });
  });

  it('applies a page in one fenced transaction with a savepoint per event group', async () => {
    const connectionId = await seedConnection();
    await syncGraphCalendar({
      userId: USER_ID, connectionId, config: CONFIG,
      fetchImpl: fakeProvider([
        graphPath('/v1.0/me/calendars', { value: [CALENDAR_LIST.value[0]] }),
        graphPath('/beta/me/calendars/cal-1/events/delta', { value: [], '@odata.deltaLink': DELTA_LINK_1 }),
      ]).fetchImpl,
    });
    const links = await autocommit(client => client.query<{ collection_id: string; local_calendar_id: string }>(
      `SELECT id AS collection_id, local_calendar_id FROM integration_collections
        WHERE user_id = $1 AND kind = 'calendar' AND remote_id = 'cal-1'`, [USER_ID],
    ));
    const context = {
      userId: USER_ID, connectionId,
      collectionId: links.rows[0]!.collection_id, remoteCalendarId: 'cal-1',
      calendarId: links.rows[0]!.local_calendar_id, defaultTimeZone: null,
    };
    const event = (id: string, uid: string): GraphEvent => ({
      id, iCalUId: uid, subject: uid,
      start: { dateTime: '2026-09-01T09:00:00.0000000', timeZone: 'UTC' },
      end: { dateTime: '2026-09-01T09:30:00.0000000', timeZone: 'UTC' },
    });
    const groups = new Map([
      ['evt-a', { master: event('evt-a', 'a@contoso.test'), overrides: [] }],
      ['evt-bad', { master: event('evt-bad', 'bad@contoso.test'), overrides: [] }],
      ['evt-c', { master: event('evt-c', 'c@contoso.test'), overrides: [] }],
    ]);
    const clients = new Set<PoolClient>();
    const applied = await inTransaction(client => applyGraphEventGroupsPage(client, context, groups, async (groupClient, groupContext, remoteId, group) => {
      clients.add(groupClient);
      if (remoteId === 'evt-bad') throw new Error('projection refused this event');
      return applyGraphEventGroup(groupClient, groupContext, remoteId, group);
    }));

    // The bad group only rolled back to its savepoint: the groups before and after it were applied on
    // one client, in one transaction.
    expect(applied.failures.map(failure => failure.remoteId)).toEqual(['evt-bad']);
    expect(applied).toMatchObject({ created: 2, updated: 0 });
    expect(clients.size).toBe(1);
    expect((await storedEvents()).map(entry => entry.uid).sort()).toEqual(['a@contoso.test', 'c@contoso.test']);
  });

  it('expands a delta page larger than one batch without losing an event', async () => {
    const connectionId = await seedConnection();
    const events: GraphEvent[] = Array.from({ length: 25 }, (_, index) => ({
      id: `evt-batch-${index}`,
      iCalUId: `batch-${index}@contoso.test`,
      subject: `Batch ${index}`,
      start: { dateTime: '2026-09-01T09:00:00.0000000', timeZone: 'UTC' },
      end: { dateTime: '2026-09-01T09:30:00.0000000', timeZone: 'UTC' },
    }));
    const provider = fakeProvider([
      graphPath('/v1.0/me/calendars', { value: [CALENDAR_LIST.value[0]] }),
      graphPath('/beta/me/calendars/cal-1/events/delta', {
        value: events.map(event => ({ id: event.id })), '@odata.deltaLink': DELTA_LINK_1,
      }),
      // One route per event: the expansion is dispatched by the fake back into these.
      ...events.map(event => graphPath(`/v1.0/me/calendars/cal-1/events/${event.id}`, event)),
    ]);
    const result = await syncGraphCalendar({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: provider.fetchImpl });
    expect(result.errors).toEqual([]);
    expect(result.created).toBe(25);
    expect((await storedEvents()).map(event => event.uid).sort()).toEqual(events.map(event => event.iCalUId).sort());
  });

  it('does not advance the cursor when one event expansion fails', async () => {
    const connectionId = await seedConnection();
    const provider = fakeProvider([
      graphPath('/v1.0/me/calendars', { value: [CALENDAR_LIST.value[0]] }),
      graphPath('/beta/me/calendars/cal-1/events/delta', {
        value: [{ id: single.id }, { id: master.id }], '@odata.deltaLink': DELTA_LINK_1,
      }),
      graphPath('/v1.0/me/calendars/cal-1/events/evt-single', single),
      // The second sub-request is throttled: the page is not complete, so nothing may be committed.
      graphPath('/v1.0/me/calendars/cal-1/events/evt-master', { error: { code: 'TooManyRequests', message: 'throttled' } }, 429),
    ]);
    const result = await syncGraphCalendar({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: provider.fetchImpl });
    expect(result.errors).toEqual([{ calendarId: 'cal-1', code: 'RATE_LIMITED' }]);
    expect(await storedEvents()).toEqual([]);
    const state = await autocommit(client => client.query<{ cursor: string | null; page_checkpoint: string | null }>(
      `SELECT cursor, page_checkpoint FROM sync_states WHERE user_id = $1 AND feature = 'calendars' AND coverage = 'events'`, [USER_ID],
    ));
    expect(state.rows[0]).toEqual({ cursor: null, page_checkpoint: null });
  });

  it('keeps the canonical event tuple and DAV version on an unchanged Graph replay', async () => {
    const connectionId = await seedConnection();
    const provider = fakeProvider([
      graphPath('/v1.0/me/calendars', { value: [CALENDAR_LIST.value[0]] }),
      graphPath('/beta/me/calendars/cal-1/events/delta', { value: [{ id: single.id }], '@odata.deltaLink': DELTA_LINK_1 }),
      graphUrl(DELTA_LINK_1, { value: [{ id: single.id }], '@odata.deltaLink': DELTA_LINK_1 }),
      graphPath('/v1.0/me/calendars/cal-1/events/evt-single', single),
    ]);
    const run = () => syncGraphCalendar({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: provider.fetchImpl });
    const result = await run(); expect(result.errors).toEqual([]);
    const snapshot = async () => (await autocommit(client => client.query(
      `SELECT e.id, e.ctid::text AS tuple, e.raw_ical, e.etag, c.sync_version::text AS version
       FROM calendar_events e JOIN calendars c ON c.id=e.calendar_id WHERE e.user_id=$1 ORDER BY e.id`, [USER_ID]))).rows;
    const before = await snapshot(); expect(before).toHaveLength(1);
    await expect(run()).resolves.toMatchObject({ errors: [] });
    await expect(run()).resolves.toMatchObject({ errors: [] }); expect(await snapshot()).toEqual(before);
  });

});

function calendarColors(rows: Array<{ color: string }>): string[] {
  return rows.map(row => row.color).sort();
}
