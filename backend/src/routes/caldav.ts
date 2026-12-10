import { readDavSyncSnapshot } from '../services/davSyncSnapshot.js';
// CalDAV server — RFC 4791 discovery surface for DAVx5 and compatible clients.
// Auth: HTTP Basic with dedicated, revocable DAV application passwords only.

import { Router } from 'express';
import { parseCalendarEvent, parseUtc } from '../utils/ical.js';
import { projectCalendarResourceWithStatus } from '../utils/calendarRecurrence.js';
export { parseCalendarEvent } from '../utils/ical.js';
import { query } from '../services/db.js';
import { projectCalendarResources } from '../services/calendarProjectionPool.js';
import { authLimiterConfig } from '../services/authLimiter.js';
import { createDavAuthMiddleware } from '../services/davServerAuth.js';
import { collectionDavWritable, davWriteRefusalMessage, resolveCollectionAccess } from '../services/providerAccess.js';
import { deleteCaldavEvent, putCaldavEvent } from '../services/providers/caldavWriteBack.js';
import { davWriteBackHttpStatus } from '../services/providers/davWriteBack.js';
import type { DavWriteBackRouteResult } from '../services/providers/davWriteBack.js';
import { evaluateDavIf, ifMatchSatisfied } from '../utils/davPreconditions.js';
import { toAppError } from '../utils/errors.js';
import type { Request, Response, NextFunction } from 'express';

/**
 * Refuse a DAV write with a reason.
 *
 * `403` with no body is the least useful answer a client can get: it cannot distinguish a
 * permissions problem from a collection Inboxora keeps read-only because its source writes it, and
 * neither can a user reading a log. A `DAV:error` body is the standard place to say which.
 */
function davRefusal(res: Response, reason: string): void {
  res
    .status(403)
    .type('application/xml')
    .send(`<?xml version="1.0" encoding="utf-8"?><D:error xmlns:D="DAV:"><D:responsedescription>${xmlEscape(reason)}</D:responsedescription></D:error>`);
}

/**
 * Answer an external write-back's result.
 *
 * The mapping lives in the write-back module so the two DAV routers cannot drift; here only the
 * ETag a confirmed write produced is added, because a client stores it for its next `If-Match`.
 */
function respondWriteBack(res: Response, result: DavWriteBackRouteResult): void {
  if (result.retryAfterSeconds !== undefined) res.setHeader('Retry-After', String(result.retryAfterSeconds));
  if (result.status === 'confirmed' && result.etag) res.setHeader('ETag', `"${result.etag}"`);
  res.status(davWriteBackHttpStatus(result)).end();
}

/** The collection columns the capability model and the write-back both read. */
interface CalendarAccessRow {
  id: string;
  name?: string | null;
  sync_token?: string | null;
  read_only?: boolean | null;
  source?: string | null;
  dav_mode?: string | null;
  external_url?: string | null;
  /** `integration_collections.source_access`: what the origin itself permits. */
  source_access?: string | null;
  /** `integration_collections.user_access`: the user's own write-back opt-in. */
  user_access?: string | null;
}

const CALENDAR_ACCESS_COLUMNS = 'c.id, c.name, c.sync_token, c.read_only, c.source, c.dav_mode, c.external_url, ic.source_access, ic.user_access';
/** A calendar maps to at most one integration collection; an absent row leaves the columns null. */
const CALENDAR_ACCESS_JOIN = `LEFT JOIN LATERAL (
    SELECT source_access, user_access FROM integration_collections
     WHERE local_calendar_id = c.id ORDER BY created_at ASC LIMIT 1
  ) ic ON true`;

// Candidates projected per pool round. The pool has a bounded queue, and a large
// collection must not overflow it just because its REPORT listed thousands of
// resources; chunking keeps the queue depth proportional to this number.
const REPORT_PROJECTION_CHUNK = 200;
// Budget for the rare resource the pool could not finish (timeout, iteration
// budget, worker failure). It is decided by the inline path exactly as before,
// but bounded so one pathological rule cannot hold the request forever.
const REPORT_FALLBACK_DEADLINE_MS = 1000;

/**
 * The calendar-query time-range decision, per resource.
 *
 * The projection walks every series from its origin, so doing it inline froze the
 * API event loop for the duration of a REPORT. The bounded pool keeps that work on
 * worker threads and its etag-keyed cache makes a repeated window free. Resources
 * are projected in bounded chunks so the pool queue cannot overflow on a huge
 * collection; a resource the pool could not finish is decided by the old inline
 * path under a deadline rather than silently dropped from the answer.
 */
async function resourcesMatchingWindow(
  rows: CalendarEventRow[], start: Date, end: Date, userId: string, shouldAbort: () => boolean,
): Promise<CalendarEventRow[]> {
  // The pool keys and groups results by `id`. DAV rows always have one in
  // production, but derive a stable identity so a row without it can never share
  // another row's cache entry.
  const resources = rows.map((row, index) => ({ ...row, id: String(row.id ?? row.uid ?? row.dav_filename ?? `resource-${index}`) }));
  const matching = new Set<string>();
  const undecided = new Set<string>();
  for (let offset = 0; offset < resources.length; offset += REPORT_PROJECTION_CHUNK) {
    const chunk = resources.slice(offset, offset + REPORT_PROJECTION_CHUNK);
    const projected = await projectCalendarResources(chunk, start, end, { userId, shouldAbort });
    for (const event of projected.events) {
      const resourceId = event.series_id ?? event.id;
      if (resourceId !== undefined) matching.add(String(resourceId));
    }
    for (const failure of projected.failures) {
      if (failure.id !== null) undecided.add(String(failure.id));
    }
    if (projected.overloaded) for (const row of chunk) undecided.add(row.id);
  }
  const deadline = Date.now() + REPORT_FALLBACK_DEADLINE_MS;
  for (const row of resources) {
    if (matching.has(row.id) || !undecided.has(row.id)) continue;
    // Past the deadline the answer cannot be decided honestly. Include the
    // resource: an extra candidate is recoverable by the client, a missing one
    // is not.
    if (Date.now() > deadline) { matching.add(row.id); continue; }
    const status = projectCalendarResourceWithStatus(
      { id: row.id, uid: row.uid, etag: row.etag ?? null, raw_ical: row.raw_ical ?? null, dav_filename: row.dav_filename ?? null },
      start, end, { deadline, shouldAbort },
    );
    if (status.events.length > 0) matching.add(row.id);
  }
  return rows.filter((_row, index) => matching.has(resources[index].id));
}

const router = Router();
const caldavBuckets = new Map();
const CALDAV_MAX_REQUESTS = 500;
const DAV_NS = 'DAV:';
const CALDAV_NS = 'urn:ietf:params:xml:ns:caldav';

/** Row shape shared by the event SELECTs below (calendar_events / calendar_sync_changes). */
interface CalendarEventRow {
  id?: string;
  uid: string;
  etag?: string | null;
  deleted?: boolean;
  raw_ical?: string | null;
  dav_filename?: string | null;
}

setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of caldavBuckets) {
    if (now > bucket.resetAt) caldavBuckets.delete(key);
  }
}, 5 * 60 * 1000).unref();

function xmlEscape(value: unknown): string {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function sendXml(res: Response, status: number, body: string) {
  res.status(status).setHeader('Content-Type', 'application/xml; charset=utf-8').send(body);
}

/**
 * The largest DAV body that means anything is one event or one card, and nothing else bounds this
 * stream: the application's JSON body limit does not apply to XML, calendar and vCard content types.
 * The cap belongs here, where the request is legitimately read.
 *
 * An oversized body is discarded rather than buffered, and the answer comes once the client has
 * finished sending — replying mid-upload left the exchange hanging. The rejection carries
 * body-parser's `entity.too.large` marker, so the application answers `413` with the same route-aware
 * message it already gives for an oversized JSON upload.
 */
const DAV_BODY_LIMIT_BYTES = 1_048_576;

function davBodyTooLarge(): Error & { type: string } {
  return Object.assign(new Error('DAV request body is too large'), { type: 'entity.too.large' });
}

function rawBody(req: Request) {
  return new Promise<string>((resolve, reject) => {
    if (typeof req.body === 'string') return resolve(req.body);
    if (Buffer.isBuffer(req.body)) return resolve(req.body.toString('utf8'));
    const declared = Number(req.headers['content-length'] ?? 0);
    let tooLarge = Number.isFinite(declared) && declared > DAV_BODY_LIMIT_BYTES;
    let body = '';
    let seen = 0;
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      seen += Buffer.byteLength(chunk, 'utf8');
      if (seen > DAV_BODY_LIMIT_BYTES) { tooLarge = true; return; }
      body += chunk;
    });
    req.on('end', () => (tooLarge ? reject(davBodyTooLarge()) : resolve(body)));
    req.on('error', reject);
  });
}

/**
 * The report's root element name, with any namespace prefix removed.
 *
 * Dispatch used to be `body.includes('calendar-query')`, which the plan names as the wrong way: the string can
 * appear inside an href, and a multiget naming such a resource was then read as a query. The root element is what
 * the report actually is, and a declaration, comment or CDATA before it is skipped.
 */
function davReportName(body: string): string | null {
  const withoutPreamble = body
    .replace(/<\?xml[^>]*\?>/i, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trimStart();
  return /^<\s*(?:[A-Za-z_][\w.-]*:)?([A-Za-z_][\w.-]*)\b/.exec(withoutPreamble)?.[1] ?? null;
}

function uidFromCalendarHref(href: string) {
  try {
    return decodeURIComponent(href.trim().replace(/^.*\//, '')) || null;
  } catch {
    return null;
  }
}

function etagMatches(header: string, etag: string): boolean {
  // Strong comparison for If-Match (RFC 9110 §13.1.1): a weak validator never
  // matches. Kept as a thin alias so the two call sites read the same as before.
  return ifMatchSatisfied(header, etag);
}

function multistatus(responses: string[]) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<D:multistatus xmlns:D="${DAV_NS}" xmlns:C="${CALDAV_NS}">`,
    ...responses,
    '</D:multistatus>',
  ].join('');
}

function response(href: string, properties: string[], status = '200 OK') {
  return [
    '<D:response>',
    `<D:href>${xmlEscape(href)}</D:href>`,
    '<D:propstat><D:prop>',
    ...properties,
    `</D:prop><D:status>HTTP/1.1 ${status}</D:status></D:propstat>`,
    '</D:response>',
  ].join('');
}

// RFC 3744 privileges this server can actually enforce. The home collection is a
// container only — MKCALENDAR is not implemented — so it advertises read; a
// calendar collection adds the write privileges only when it is not read-only.
const READ_PRIVILEGES = ['<D:read/>'];
const WRITE_PRIVILEGES = ['<D:read/>', '<D:write/>', '<D:write-content/>', '<D:bind/>', '<D:unbind/>'];

type DavMode = 'off' | 'read_only' | 'read_write';

/** An unknown/absent mode is treated as fully enabled, matching pre-0105 rows. */
function davModeOf(value: unknown): DavMode {
  return value === 'off' || value === 'read_only' || value === 'read_write' ? value : 'read_write';
}

function privilegeSet(writable: boolean) {
  const privileges = writable ? WRITE_PRIVILEGES : READ_PRIVILEGES;
  return `<D:current-user-privilege-set>${privileges.map(privilege => `<D:privilege>${privilege}</D:privilege>`).join('')}</D:current-user-privilege-set>`;
}

// Only the reports this route actually implements are advertised (RFC 3253).
function supportedReportSet() {
  const reports = ['<C:calendar-query/>', '<C:calendar-multiget/>', '<D:sync-collection/>'];
  return `<D:supported-report-set>${reports.map(report => `<D:supported-report>${report}</D:supported-report>`).join('')}</D:supported-report-set>`;
}

/** The authenticating device password's ceiling, or `null` when it sets none. */
function credentialMaxMode(req: Request): 'read_only' | 'read_write' | null {
  return req.davMaxMode === 'read_only' || req.davMaxMode === 'read_write' ? req.davMaxMode : null;
}

/** Whether the capability model accepts a DAV write to this calendar. */
function calendarDavWritable(req: Request, calendar: { source?: string | null; read_only?: boolean | null; dav_mode?: string | null }): boolean {
  return collectionDavWritable(calendar, 'calendars', credentialMaxMode(req));
}

/** The `Depth: 1` member listing of a calendar collection (RFC 4791 §5.2). */
function calendarCollectionProperties(calendar: { id: string; name?: string | null; sync_token?: string | null }, writable: boolean): string[] {
  // `writable` comes from the capability resolver, the same decision the PUT and
  // DELETE handlers enforce, so the advertised privileges cannot offer a write
  // the guard would refuse.
  return [
    '<D:resourcetype><D:collection/><C:calendar/></D:resourcetype>',
    `<D:displayname>${xmlEscape(calendar.name)}</D:displayname>`,
    `<D:sync-token>${xmlEscape(calendar.sync_token)}</D:sync-token>`,
    privilegeSet(writable),
    supportedReportSet(),
  ];
}

function caldavRateLimit(req: Request, res: Response, next: NextFunction) {
  const { windowMs } = authLimiterConfig;
  const now = Date.now();
  const bucket = caldavBuckets.get(req.ip);
  if (!bucket || now > bucket.resetAt) {
    caldavBuckets.set(req.ip, { count: 1, resetAt: now + windowMs });
    return next();
  }
  if (bucket.count >= CALDAV_MAX_REQUESTS) {
    res.setHeader('Retry-After', Math.ceil((bucket.resetAt - now) / 1000));
    return res.status(429).end();
  }
  bucket.count++;
  next();
}

router.use(caldavRateLimit);
router.use(createDavAuthMiddleware({ realm: 'Inboxora CalDAV', eventType: 'caldav_auth_fail' }));
router.use((req, _res, next) => {
  req.caldavUserId = req.davUserId;
  req.caldavCredentialId = req.davCredentialId;
  next();
});

router.options('*', (_req: Request, res: Response) => {
  // Class 2 (LOCK) and class 3 (extended MKCOL) are not implemented and must not
  // be advertised; `calendar-access` plus class 1 matches the methods below.
  res.set({
    Allow: 'OPTIONS, GET, PUT, DELETE, PROPFIND, REPORT',
    DAV: '1, calendar-access',
  }).status(200).end();
});

router.propfind('/', (req: Request, res: Response) => {
  const principalPath = `/caldav/${req.caldavUserId}/`;
  sendXml(res, 207, multistatus([
    response('/caldav/', [
      '<D:resourcetype><D:collection/></D:resourcetype>',
      `<D:current-user-principal><D:href>${xmlEscape(principalPath)}</D:href></D:current-user-principal>`,
    ]),
  ]));
});

router.propfind('/:userId/', async (req: Request, res: Response) => {
  if (req.params.userId !== req.caldavUserId) return res.status(403).end();

  const calendars = await query<CalendarAccessRow>(
    // A collection turned off is not discoverable at all.
    `SELECT ${CALENDAR_ACCESS_COLUMNS} FROM calendars c ${CALENDAR_ACCESS_JOIN}
      WHERE c.user_id = $1 AND c.dav_mode <> 'off' ORDER BY c.created_at ASC`,
    [req.caldavUserId],
  );
  const principalPath = `/caldav/${req.caldavUserId}/`;
  // The home is the principal collection itself, not one of its calendars: the old
  // response pointed `calendar-home-set` at the first calendar, so a client that
  // trusted it never discovered the others (plan A07/RFC 4791 §6.2.1).
  const responses = [
    response(principalPath, [
      '<D:resourcetype><D:principal/><D:collection/></D:resourcetype>',
      `<D:displayname>${xmlEscape(req.caldavUserId)}</D:displayname>`,
      `<D:current-user-principal><D:href>${xmlEscape(principalPath)}</D:href></D:current-user-principal>`,
      `<C:calendar-home-set><D:href>${xmlEscape(principalPath)}</D:href></C:calendar-home-set>`,
      // The home is a container; creating/removing calendars over DAV is not supported.
      privilegeSet(false),
    ]),
  ];
  // Depth: 1 lists the member calendar collections; Depth: 0 (the default) returns
  // only the home itself, as RFC 4918 requires.
  if (String(req.headers.depth ?? '0') === '1') {
    for (const calendar of calendars.rows) {
      responses.push(response(`${principalPath}${calendar.id}/`, calendarCollectionProperties(calendar, calendarDavWritable(req, calendar))));
    }
  }
  sendXml(res, 207, multistatus(responses));
});

router.propfind('/:userId/:calendarId/', async (req: Request, res: Response) => {
  if (req.params.userId !== req.caldavUserId) return res.status(403).end();

  const result = await query<CalendarAccessRow>(
    `SELECT ${CALENDAR_ACCESS_COLUMNS} FROM calendars c ${CALENDAR_ACCESS_JOIN} WHERE c.id = $1 AND c.user_id = $2`,
    [req.params.calendarId, req.caldavUserId],
  );
  const calendar = result.rows[0];
  // An off collection is reported as missing, so its existence is not leaked.
  if (!calendar || davModeOf(calendar.dav_mode) === 'off') return res.status(404).end();

  sendXml(res, 207, multistatus([
    response(`/caldav/${req.caldavUserId}/${calendar.id}/`, calendarCollectionProperties(calendar, calendarDavWritable(req, calendar))),
  ]));
});

router.proppatch('/:userId/:calendarId/', async (req: Request, res: Response) => {
  if (req.params.userId !== req.caldavUserId) return res.status(403).end();
  return davRefusal(res, 'Calendar properties are managed by Inboxora, not by DAV clients.');
});

router.report('/:userId/:calendarId/', async (req: Request, res: Response) => {
  if (req.params.userId !== req.caldavUserId) return res.status(403).end();
  // A client that disconnects must not keep the projection pool busy on resources
  // nobody will receive. The response's 'close' also fires after a completed
  // response, so only a close before it finished means the client actually went away.
  let clientDisconnected = false;
  res.on('close', () => { if (!res.writableEnded) clientDisconnected = true; });
  const calendarResult = await query<{ id: string; sync_version: number; dav_mode?: string | null; [key: string]: unknown }>(
    'SELECT id, sync_token, sync_version, dav_mode FROM calendars WHERE id = $1 AND user_id = $2',
    [req.params.calendarId, req.caldavUserId],
  );
  const calendar = calendarResult.rows[0];
  if (!calendar || davModeOf(calendar.dav_mode) === 'off') return res.status(404).end();

  const body = await rawBody(req);
  // Dispatch on the report's root element, not on a substring of its body.
  const reportName = davReportName(body);
  const isSyncCollection = reportName === 'sync-collection';
  const isCalendarQuery = reportName === 'calendar-query';
  const isCalendarMultiget = reportName === 'calendar-multiget';
  if (!reportName) return res.status(400).end();
  if (!isSyncCollection && !isCalendarQuery && !isCalendarMultiget) return res.status(400).end();

  const basePath = `/caldav/${req.caldavUserId}/${calendar.id}/`;
  let events: CalendarEventRow[];
  if (isSyncCollection) {
    const requestedToken = body.match(/<(?:[A-Za-z][\w.-]*:)?sync-token(?:\s[^>]*)?>([^<]*)<\/(?:[A-Za-z][\w.-]*:)?sync-token>/)?.[1]?.trim();
    const match = requestedToken?.match(/^sync-(\d+)$/);
    const requestedVersion = match ? Number(match[1]) : null;
    if (requestedToken && (requestedVersion === null || !Number.isSafeInteger(requestedVersion) || requestedVersion > calendar.sync_version)) {
      // RFC 6578 §3.2: an unrecognised/expired sync token is the 403
      // DAV:valid-sync-token precondition, which tells the client to resynchronise.
      return sendXml(res, 403, `<?xml version="1.0" encoding="UTF-8"?><D:error xmlns:D="${DAV_NS}"><D:valid-sync-token/></D:error>`);
    }
    const snapshot = await readDavSyncSnapshot('calendar', calendar.id, req.caldavUserId!, requestedToken ? requestedVersion : null);
    if (snapshot.status === 'missing') return res.status(404).end();
    if (snapshot.status === 'expired') return sendXml(res, 403, `<?xml version="1.0" encoding="UTF-8"?><D:error xmlns:D="${DAV_NS}"><D:valid-sync-token/></D:error>`);
    events = snapshot.resources;
    calendar.sync_token = snapshot.token;
  } else if (isCalendarMultiget) {
    const requestedUids = [...body.matchAll(/<(?:[A-Za-z][\w.-]*:)?href(?:\s[^>]*)?>([^<]+)<\/(?:[A-Za-z][\w.-]*:)?href>/g)]
      .map((match) => uidFromCalendarHref(match[1]))
      .filter(Boolean);
    if (!requestedUids.length) return res.status(400).end();
    const current = await query<CalendarEventRow>(
      "SELECT uid, recurrence_id, etag, raw_ical, dav_filename FROM calendar_events WHERE calendar_id = $1 AND recurrence_id = $2 AND COALESCE(dav_filename, uid || '.ics') = ANY($3) ORDER BY uid ASC",
      [calendar.id, '', requestedUids],
    );
    events = current.rows;
  } else {
    const timeRange = body.match(/<(?:[A-Za-z][\w.-]*:)?time-range\b[^>]*\bstart=["'](\d{8}T\d{6}Z)["'][^>]*\bend=["'](\d{8}T\d{6}Z)["'][^>]*\/?\s*>/i);
    const start = timeRange && parseUtc(timeRange[1]);
    const end = timeRange && parseUtc(timeRange[2]);
    if (timeRange && (!start || !end || end <= start)) return res.status(400).end();
    const current = start
      ? await query<CalendarEventRow>(
        // `recurring` is the stored, indexed form of the old raw_ical regex, which could
        // not use an index and forced a scan of the calendar (see migration 0082).
        "SELECT id, uid, recurrence_id, etag, raw_ical, dav_filename FROM calendar_events WHERE calendar_id = $1 AND recurrence_id = $2 AND ((starts_at < $4 AND ends_at > $3) OR recurring) ORDER BY uid ASC",
        [calendar.id, '', start, end],
      )
      : await query<CalendarEventRow>(
        "SELECT id, uid, recurrence_id, etag, raw_ical, dav_filename FROM calendar_events WHERE calendar_id = $1 AND recurrence_id = $2 ORDER BY uid ASC",
        [calendar.id, ''],
      );
    // `OR recurring` selects candidates; it is not the final word. A series whose rule never lands inside the
    // requested window is a candidate that matches nothing, and returning it hands the client resources it did
    // not ask for — so the projection decides, which is also what makes the filter correct across DST and
    // overrides rather than approximately right. The decision runs through the projection pool, never inline.
    events = start && end
      ? await resourcesMatchingWindow(current.rows, start, end, req.caldavUserId!, () => clientDisconnected)
      : current.rows;
  }

  const responses = events.map((event) => response(`${basePath}${encodeURIComponent(event.dav_filename || `${event.uid}.ics`)}`, event.deleted
    ? ['<D:resourcetype/>']
    : [
      '<D:resourcetype/>', `<D:getetag>"${xmlEscape(event.etag)}"</D:getetag>`,
      '<D:getcontenttype>text/calendar;charset=utf-8</D:getcontenttype>', `<C:calendar-data>${xmlEscape(event.raw_ical || '')}</C:calendar-data>`,
    ], event.deleted ? '404 Not Found' : '200 OK'));
  const xml = multistatus(responses).replace('</D:multistatus>', `<D:sync-token>${xmlEscape(calendar.sync_token)}</D:sync-token></D:multistatus>`);
  sendXml(res, 207, xml);
});

router.get('/:userId/:calendarId/:filename', async (req: Request, res: Response) => {
  if (req.params.userId !== req.caldavUserId) return res.status(403).end();
  const uid = req.params.filename;
  const result = await query(
    `SELECT e.raw_ical, e.etag FROM calendar_events e
     JOIN calendars c ON c.id = e.calendar_id
     WHERE c.id = $1 AND c.user_id = $2 AND c.dav_mode <> 'off' AND COALESCE(e.dav_filename, e.uid || '.ics') = $3`,
    [req.params.calendarId, req.caldavUserId, uid],
  );
  if (!result.rows[0]) return res.status(404).end();
  const event = result.rows[0];
  res.set({ ETag: `"${event.etag}"`, 'Content-Type': 'text/calendar; charset=utf-8' }).send(event.raw_ical);
});

router.put('/:userId/:calendarId/:filename', async (req: Request, res: Response) => {
  if (req.params.userId !== req.caldavUserId) return res.status(403).end();
  const calendarResult = await query<CalendarAccessRow>(
    `SELECT ${CALENDAR_ACCESS_COLUMNS} FROM calendars c ${CALENDAR_ACCESS_JOIN} WHERE c.id = $1 AND c.user_id = $2`,
    [req.params.calendarId, req.caldavUserId],
  );
  const calendar = calendarResult.rows[0];
  if (!calendar || davModeOf(calendar.dav_mode) === 'off') return res.status(404).end();
  // One decision, from the capability model: the source's adapter, the
  // collection's own access and the device password's ceiling are combined there
  // rather than re-derived here.
  const access = resolveCollectionAccess(calendar, { feature: 'calendars', operation: 'update', channel: 'dav', credentialMaxMode: credentialMaxMode(req) });
  if (!access.allowed) return davRefusal(res, davWriteRefusalMessage(access, 'calendar'));
  const event = parseCalendarEvent(await rawBody(req));
  const filename = req.params.filename;
  if (!event) return res.status(400).end();
  const currentResult = await query<{ id: string; uid: string; dav_filename?: string | null; etag: string; invite_account_id?: string | null }>(
    "SELECT id, uid, dav_filename, etag, invite_account_id FROM calendar_events WHERE calendar_id = $1 AND (uid = $2 OR COALESCE(dav_filename, uid || '.ics') = $4) AND recurrence_id = $3",
    [calendar.id, event.uid, '', filename],
  );
  const current = currentResult.rows[0];
  if (current?.uid && (current.uid !== event.uid || (current.dav_filename || `${current.uid}.ics`) !== filename)) return res.status(409).end();
  if (current?.invite_account_id) return res.status(409).end();
  if (req.headers['if-none-match'] === '*' && current) return res.status(412).end();
  if (req.headers['if-match'] && (!current || !etagMatches(req.headers['if-match'], current.etag))) return res.status(412).end();
  // The `If` header is a precondition too: a form we cannot evaluate fails rather
  // than silently unprotecting the write.
  const ifDecision = evaluateDavIf(req.headers['if'], { etag: current?.etag ?? null, syncToken: calendar.sync_token ?? null });
  if (ifDecision.status === 'bad-request') return res.status(400).end();
  if (ifDecision.status === 'precondition-failed') return res.status(412).end();
  // An imported collection writes through its own adapter; the source's answer is what decides
  // whether the local projection changes at all.
  if (access.providerKey === 'caldav') {
    return respondWriteBack(res, await putCaldavEvent({
      method: 'PUT',
      userId: req.caldavUserId,
      calendar: { id: calendar.id, external_url: calendar.external_url ?? null, source: calendar.source ?? null },
      filename: String(filename),
      uid: event.uid,
      raw: event.raw,
      parsed: event,
      exists: Boolean(current),
      localObjectId: current?.id ?? null,
      localRevision: current?.etag ?? null,
      credentialId: req.caldavCredentialId ?? null,
    }));
  }
  let stored;
  try {
    stored = await query(
    `INSERT INTO calendar_events (calendar_id, user_id, uid, raw_ical, etag, summary, starts_at, ends_at, all_day, timezone, description, location, url, organizer, attendees, dav_filename)
     VALUES ($1, $2, $3, $4, gen_random_uuid()::text, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15)
     ON CONFLICT (calendar_id, uid, recurrence_id) DO UPDATE SET
       raw_ical = EXCLUDED.raw_ical, etag = gen_random_uuid()::text, summary = EXCLUDED.summary,
       starts_at = EXCLUDED.starts_at, ends_at = EXCLUDED.ends_at, all_day = EXCLUDED.all_day,
       timezone = EXCLUDED.timezone, description = EXCLUDED.description, location = EXCLUDED.location,
       url = EXCLUDED.url, organizer = EXCLUDED.organizer, attendees = EXCLUDED.attendees, dav_filename = EXCLUDED.dav_filename, updated_at = NOW()
     WHERE calendar_events.invite_account_id IS NULL AND COALESCE(calendar_events.dav_filename, calendar_events.uid || '.ics') = EXCLUDED.dav_filename AND calendar_events.etag = $16
     RETURNING uid, etag`,
     [calendar.id, req.caldavUserId, event.uid, event.raw, event.summary, event.startsAt, event.endsAt, event.allDay, event.timeZone, event.description, event.location, event.url, event.organizer, JSON.stringify(event.attendees), filename, current?.etag || null],
     );
  } catch (caught) {
    const error = toAppError(caught);
    if (error.code === '23505') return res.status(req.headers['if-none-match'] === '*' ? 412 : 409).end();
    throw error;
  }
     if (!stored.rows[0]) return res.status(req.headers['if-match'] || req.headers['if-none-match'] ? 412 : 409).end();
     res.setHeader('ETag', `"${stored.rows[0].etag}"`).status(current ? 204 : 201).end();
});

router.delete('/:userId/:calendarId/:filename', async (req: Request, res: Response) => {
  if (req.params.userId !== req.caldavUserId) return res.status(403).end();
  const calendarResult = await query<CalendarAccessRow>(
    `SELECT ${CALENDAR_ACCESS_COLUMNS} FROM calendars c ${CALENDAR_ACCESS_JOIN} WHERE c.id = $1 AND c.user_id = $2`,
    [req.params.calendarId, req.caldavUserId],
  );
  const calendar = calendarResult.rows[0];
  if (!calendar || davModeOf(calendar.dav_mode) === 'off') return res.status(404).end();
  const access = resolveCollectionAccess(calendar, { feature: 'calendars', operation: 'delete', channel: 'dav', credentialMaxMode: credentialMaxMode(req) });
  if (!access.allowed) return davRefusal(res, davWriteRefusalMessage(access, 'calendar'));
  const uid = req.params.filename;
  const currentResult = await query<{ id: string; uid: string; etag: string; invite_account_id?: string | null }>("SELECT id, uid, etag, invite_account_id FROM calendar_events WHERE calendar_id = $1 AND COALESCE(dav_filename, uid || '.ics') = $2 AND recurrence_id = $3", [calendar.id, uid, '']);
  const current = currentResult.rows[0];
  if (!current) return res.status(404).end();
  if (current.invite_account_id) return res.status(409).end();
  if (req.headers['if-match'] && !etagMatches(req.headers['if-match'], current.etag)) return res.status(412).end();
  // The `If` header is a precondition too: a form we cannot evaluate fails rather
  // than silently unprotecting the delete.
  const ifDecision = evaluateDavIf(req.headers['if'], { etag: current.etag, syncToken: calendar.sync_token ?? null });
  if (ifDecision.status === 'bad-request') return res.status(400).end();
  if (ifDecision.status === 'precondition-failed') return res.status(412).end();
  if (access.providerKey === 'caldav') {
    return respondWriteBack(res, await deleteCaldavEvent({
      method: 'DELETE',
      userId: req.caldavUserId,
      calendar: { id: calendar.id, external_url: calendar.external_url ?? null, source: calendar.source ?? null },
      filename: String(uid),
      uid: current.uid,
      raw: '',
      parsed: null,
      exists: true,
      localObjectId: current.id,
      localRevision: current.etag,
      credentialId: req.caldavCredentialId ?? null,
    }));
  }
  const deleted = await query(
    "DELETE FROM calendar_events WHERE calendar_id = $1 AND COALESCE(dav_filename, uid || '.ics') = $2 AND recurrence_id = $3 AND invite_account_id IS NULL AND etag = $4 RETURNING id",
    [calendar.id, uid, '', current.etag],
  );
  if (!deleted.rows[0]) return res.status(req.headers['if-match'] ? 412 : 409).end();
  res.status(204).end();
});

export default router;
