import { query, withTransaction } from './db.js';
import type { DbClient } from './db.js';
import { projectCalendarResources } from './calendarProjectionPool.js';
import { mapConcurrent } from '../utils/mapConcurrent.js';
import { toAppError } from '../utils/errors.js';

// Materialising calendar occurrences.
//
// A recurring series has to be expanded from its own start date (see the migration for why
// re-seeding the rule iterator is not equivalent). That walk costs ~10-20 us per occurrence,
// so a calendar whose series are years old spent most of a second of CPU per cold window.
// This module moves that work off the read path: the worker expands an event once, stores the
// concrete instances, and a read becomes an indexed range scan.
//
// The read path never depends on this having run. An event that is dirty, never built, or not
// covered for the requested window is expanded on the fly exactly as before (see the events
// route), so a lagging or failing worker makes the calendar slower — never wrong or incomplete.

// How far around "now" occurrences are materialised. Past is small because calendars are
// read forward; future is large enough that ordinary navigation never reaches the edge.
const HORIZON_PAST_MONTHS = 3;
const HORIZON_FUTURE_MONTHS = 18;
// Events rebuilt per tick. Bounded so a bulk import cannot monopolise the process.
const BATCH_SIZE = 25;
// Events a single drain rebuilds at once. Expansion already runs in the bounded
// projection pool; this bound only decides how many rebuilds may wait on the
// database concurrently, so it stays small.
const WORKER_CONCURRENCY = 2;
// How often the queue is drained.
const TICK_MS = 5000;

function envInt(name: string, fallback: number, { min, max }: { min: number; max: number }): number {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

export function occurrenceHorizon(now = new Date()) {
  const past = envInt('CALENDAR_OCCURRENCE_HORIZON_PAST_MONTHS', HORIZON_PAST_MONTHS, { min: 0, max: 120 });
  const future = envInt('CALENDAR_OCCURRENCE_HORIZON_FUTURE_MONTHS', HORIZON_FUTURE_MONTHS, { min: 1, max: 120 });
  const from = new Date(now);
  from.setUTCMonth(from.getUTCMonth() - past, 1);
  from.setUTCHours(0, 0, 0, 0);
  const to = new Date(now);
  to.setUTCMonth(to.getUTCMonth() + future + 1, 1);
  to.setUTCHours(0, 0, 0, 0);
  return { from, to };
}

// Columns the projection needs from the event row. Shared with the events route's fallback
// query so the two can never disagree about what an expansion is given.
export const EVENT_COLUMNS = `e.id, e.user_id, e.calendar_id, e.uid, e.etag, e.raw_ical, e.summary, e.description,
  e.location, e.url, e.organizer, e.attendees, e.starts_at, e.ends_at, e.all_day, e.timezone,
  e.cancellation_outbox_id`;

// The value the parent event carries, used to decide whether an occurrence overrides it.
// Storing only genuine overrides keeps a description from being duplicated across hundreds
// of instances.
function masterValue(row: Record<string, unknown>, field: string) {
  const value = row[field];
  return value === undefined ? null : value;
}

function overridesFor(event: {
  id?: string;
  summary?: unknown;
  description?: unknown;
  location?: unknown;
  url?: unknown;
  organizer?: unknown;
  attendees?: unknown;
}, row: Record<string, unknown>) {
  const pick = (field: string, current: unknown) => {
    const master = masterValue(row, field);
    const same = Array.isArray(master) || Array.isArray(current)
      ? JSON.stringify(master ?? []) === JSON.stringify(current ?? [])
      : master === current;
    return same ? null : (current ?? null);
  };
  return {
    summary: pick('summary', event.summary ?? null),
    description: pick('description', event.description ?? null),
    location: pick('location', event.location ?? null),
    url: pick('url', event.url ?? null),
    organizer: pick('organizer', event.organizer ?? null),
    attendees: Array.isArray(event.attendees) && JSON.stringify(event.attendees) !== JSON.stringify(row.attendees ?? [])
      ? JSON.stringify(event.attendees)
      : null,
  };
}

/**
 * Records what a build covered. Exported because it holds the guard that makes the dangerous
 * race safe, and a guard with no test is a guard that quietly disappears:
 *
 *   * `etag` is the version the occurrence rows were expanded from. If the event changed while
 *     the build was running, those rows describe the *previous* version, so `dirty` must stay
 *     set — otherwise the next read serves a calendar that silently ignores the edit.
 *   * `truncated` keeps a partial expansion dirty, so the read path keeps expanding that series
 *     on the fly instead of presenting a partial month as complete.
 */
export async function finalizeMaterialization(client: DbClient, { eventId, horizon, etag, truncated }: {
  eventId: string;
  horizon: { from: Date; to: Date };
  etag: unknown;
  truncated: boolean;
}) {
  await client.query(
    `UPDATE calendar_occurrence_state s
        SET built_from = $2, built_to = $3, built_etag = $4,
            dirty = ($5 OR e.etag IS DISTINCT FROM $4),
            updated_at = NOW()
       FROM calendar_events e
      WHERE s.event_id = e.id AND s.event_id = $1`,
    [eventId, horizon.from, horizon.to, etag, truncated],
  );
}

/**
 * Expands one event over the materialisation horizon and replaces its stored occurrences.
 * Returns 'built', 'truncated' (stored what it could, still needs the on-the-fly path) or
 * 'skipped' when the event disappeared while queued.
 */
export async function materializeEvent(eventId: string, horizon = occurrenceHorizon()) {
  const result = await query(`SELECT ${EVENT_COLUMNS} FROM calendar_events e WHERE e.id = $1`, [eventId]);
  const row = result.rows[0];
  if (!row) return 'skipped';

  // Expansion goes through the bounded worker pool, NOT inline. Running it on this thread was
  // the first attempt and it froze the API: measured with monitorEventLoopDelay, four series
  // blocked the event loop for the whole 429 ms of the batch and recorded *zero* timer samples,
  // where the pool kept the worst stall to 8 ms. The pool costs ~30% more wall time and buys a
  // responsive process, which is the entire reason it exists — and reads served from
  // materialised rows never touch it, so it is idle exactly when it is needed here.
  const projection = await projectCalendarResources([row], horizon.from, horizon.to, {
    userId: row.user_id,
    cache: false,
  });

  const insertable = projection.events.map(event => ({
    recurrence_id: event.recurrence_id ?? '',
    starts_at: event.starts_at,
    ends_at: event.ends_at,
    all_day: Boolean(event.all_day),
    ...overridesFor(event, row),
  }));

  await withTransaction(async client => {
    // One statement for the whole series. The previous loop issued one INSERT per
    // occurrence inside this transaction: a daily series over the 22-month horizon is
    // ~670 round trips, and each waited for the previous one. `incoming` is the new
    // projection as a set; `removed` deletes only the instances it no longer contains;
    // the upsert rewrites only rows whose values actually changed. That keeps the
    // transaction short without ever leaving a stale instance behind.
    await client.query(
      `WITH incoming AS (
         SELECT * FROM unnest(
           $5::text[], $6::timestamptz[], $7::timestamptz[], $8::boolean[],
           $9::text[], $10::text[], $11::text[], $12::text[], $13::text[], $14::text[]
         ) AS occurrence(recurrence_id, starts_at, ends_at, all_day, summary, description, location, url, organizer, attendees)
       ), removed AS (
         DELETE FROM calendar_occurrences existing
          WHERE existing.event_id = $1
            AND NOT EXISTS (SELECT 1 FROM incoming WHERE incoming.recurrence_id = existing.recurrence_id)
       )
       INSERT INTO calendar_occurrences
         (event_id, calendar_id, user_id, recurrence_id, starts_at, ends_at, all_day, timezone,
          summary, description, location, url, organizer, attendees)
       SELECT $1, $2, $3, incoming.recurrence_id, incoming.starts_at, incoming.ends_at, incoming.all_day, $4,
              incoming.summary, incoming.description, incoming.location, incoming.url, incoming.organizer,
              incoming.attendees::jsonb
         FROM incoming
       ON CONFLICT (event_id, recurrence_id) DO UPDATE SET
         starts_at = EXCLUDED.starts_at, ends_at = EXCLUDED.ends_at, all_day = EXCLUDED.all_day,
         timezone = EXCLUDED.timezone, summary = EXCLUDED.summary, description = EXCLUDED.description,
         location = EXCLUDED.location, url = EXCLUDED.url, organizer = EXCLUDED.organizer,
         attendees = EXCLUDED.attendees
       WHERE (calendar_occurrences.starts_at, calendar_occurrences.ends_at, calendar_occurrences.all_day,
              calendar_occurrences.timezone, calendar_occurrences.summary, calendar_occurrences.description,
              calendar_occurrences.location, calendar_occurrences.url, calendar_occurrences.organizer,
              calendar_occurrences.attendees)
         IS DISTINCT FROM
             (EXCLUDED.starts_at, EXCLUDED.ends_at, EXCLUDED.all_day,
              EXCLUDED.timezone, EXCLUDED.summary, EXCLUDED.description,
              EXCLUDED.location, EXCLUDED.url, EXCLUDED.organizer,
              EXCLUDED.attendees)`,
      [eventId, row.calendar_id, row.user_id, row.timezone ?? null,
        insertable.map(occurrence => occurrence.recurrence_id),
        insertable.map(occurrence => occurrence.starts_at),
        insertable.map(occurrence => occurrence.ends_at),
        insertable.map(occurrence => occurrence.all_day),
        insertable.map(occurrence => occurrence.summary),
        insertable.map(occurrence => occurrence.description),
        insertable.map(occurrence => occurrence.location),
        insertable.map(occurrence => occurrence.url),
        insertable.map(occurrence => occurrence.organizer),
        insertable.map(occurrence => occurrence.attendees)],
    );
    await finalizeMaterialization(client, {
      eventId, horizon, etag: row.etag, truncated: projection.truncated,
    });
  });

  return projection.truncated ? 'truncated' : 'built';
}

/**
 * Drains up to `limit` queued events. Returns the ids it attempted and whether anything is
 * still queued, so a caller can report progress.
 */
export async function materializePendingOccurrences({ limit = BATCH_SIZE } = {}) {
  // Claim atomically. `FOR UPDATE SKIP LOCKED` inside the UPDATE means two API instances
  // running this worker at the same time never take the same event, and neither blocks on the
  // other. Clearing `dirty` here is what performs the claim; a failure below sets it back.
  const pending = await query<{ event_id: string }>(
    `UPDATE calendar_occurrence_state
        SET dirty = false, updated_at = NOW()
      WHERE event_id IN (
        SELECT event_id FROM calendar_occurrence_state
         WHERE dirty
         ORDER BY updated_at ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED
      )
      RETURNING event_id`,
    [limit],
  );
  const horizon = occurrenceHorizon();
  // Bounded concurrency, not a sequential loop: one rebuild is dominated by the
  // projection walk and the database round trips, so two can overlap safely while
  // the bound keeps a bulk import from opening unbounded transactions. Ordered
  // results keep the reported outcomes deterministic.
  const outcomes = await mapConcurrent(pending.rows, occurrenceWorkerConcurrency(), async ({ event_id: eventId }) => {
    try {
      return { eventId, result: await materializeEvent(eventId, horizon) };
    } catch (caught) {
      const error = toAppError(caught);
      // One broken series must not stall the queue for everyone else. Re-arm it so the next
      // tick retries, and let reads keep using the on-the-fly path in the meantime.
      await query('UPDATE calendar_occurrence_state SET dirty = true, updated_at = NOW() WHERE event_id = $1', [eventId])
        .catch(() => { /* a failure to re-arm is recovered by the next full pass */ });
      console.warn('Calendar occurrence materialisation failed:', eventId, error.message);
      return { eventId, result: 'failed' };
    }
  });
  return { processed: outcomes.length, outcomes };
}

/** Queue an event for rebuild and (optionally) rebuild it right away, off the request path. */
export async function requestOccurrenceRebuild(eventIds: string | string[]) {
  const ids = (Array.isArray(eventIds) ? eventIds : [eventIds]).filter(Boolean);
  if (!ids.length) return { queued: 0 };
  const result = await query(
    `UPDATE calendar_occurrence_state SET dirty = true, updated_at = NOW()
      WHERE event_id = ANY($1::uuid[])`,
    [ids],
  );
  return { queued: result.rowCount ?? 0 };
}

/**
 * Events that are not covered for a window need the on-the-fly path regardless of whether
 * they have stored occurrences. Single place for that decision so the route and its tests
 * cannot drift apart.
 */
export function coveragePredicate(alias = 's') {
  return `(${alias}.event_id IS NULL OR ${alias}.dirty OR ${alias}.built_from > $2 OR ${alias}.built_to < $3)`;
}

/**
 * Events one drain rebuilds concurrently. Bounded because each rebuild holds a
 * transaction and feeds the projection pool; unbounded fan-out would let a bulk
 * import own the database connections the API also needs.
 */
export function occurrenceWorkerConcurrency() {
  return envInt('CALENDAR_OCCURRENCE_CONCURRENCY', WORKER_CONCURRENCY, { min: 1, max: 16 });
}

let timer: NodeJS.Timeout | null = null;
// Re-entrancy guard for the timer. A tick rebuilds a batch of whole series and can
// take minutes when several are pathological; without this, setInterval stacked a
// new drain on top of the running one every tick, multiplying pool and database load
// exactly when the process was already saturated.
let draining = false;

/** Start draining the queue in the background. Safe to call twice. */
export function startOccurrenceScheduler() {
  if (timer) return;
  const tick = () => {
    if (draining) return;
    draining = true;
    materializePendingOccurrences()
      .then(summary => {
        if (summary.processed) {
          console.log('Calendar occurrences materialised:', JSON.stringify(summary.outcomes.filter(o => o.result !== 'built')));
        }
      })
      .catch(error => console.warn('Calendar occurrence scheduler failed:', error.message))
      .finally(() => { draining = false; });
  };
  timer = setInterval(tick, envInt('CALENDAR_OCCURRENCE_TICK_MS', TICK_MS, { min: 250, max: 600000 }));
  // A long-running process should not be held open by this timer alone, and the first pass
  // should not wait a full tick after a restart.
  timer.unref?.();
  tick();
}

export function stopOccurrenceScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
}
