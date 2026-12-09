// Bounded worker-thread pool for calendar recurrence projection.
//
// Recurrence expansion is synchronous CPU work. Running it on the API event loop
// delays every other request handled by that process (mail, contacts, auth),
// which is what makes the calendar feel like it "freezes" the rest of the app.
// This pool keeps that work on a small, fixed set of worker threads and gives it
// an explicit budget.
//
// Design constraints (all deliberate):
//  * One resource per job. A pathological series can only ever fail or time out
//    its own job; every other calendar in the request still projects normally.
//  * A worker handles one job at a time, so a hard timeout can terminate and
//    replace exactly that worker without destroying unrelated in-flight work.
//  * The pending queue is bounded. Overflow is reported, never silently dropped.
//  * Exceeding the budget surfaces as `truncated` plus a per-resource failure —
//    never as a quietly incomplete event list.
//  * If workers cannot be created the pool degrades to inline projection so a
//    calendar request still succeeds; the caller can see that it was degraded.

import { Worker } from 'node:worker_threads';
import os from 'node:os';

import { DEFAULT_MAX_ITERATIONS, projectCalendarResourceWithStatus } from '../utils/calendarRecurrence.js';
import { toAppError } from '../utils/errors.js';

interface ProjectionEvent {
  id?: string;
  series_id?: string;
  starts_at?: Date;
  ends_at?: Date;
  recurrence_id?: string | null;
  all_day?: boolean;
}

interface ProjectionAggregate {
  events: ProjectionEvent[];
  failures: ProjectionFailure[];
  truncated: boolean;
  truncatedSeries: Array<string | null>;
  overloaded: boolean;
  degraded: boolean;
  // Rows whose jobs were dropped because the caller aborted. They must never be
  // cached or reported as a successful empty projection.
  abortedIds: Set<string>;
}

interface ProjectionFailure {
  id: string | null;
  error: string;
  reason: string;
}

// Worker threads are spawned by raw Node, which bypasses the TypeScript toolchain.
// In the source tree the worker is TypeScript, so it is executed through the tsx
// loader (dev/test only); the compiled build ships the same worker as .js, which
// Node runs directly without any extra loader.
const SOURCE_WORKER = import.meta.url.endsWith('.ts');
const WORKER_URL = new URL(
  SOURCE_WORKER ? './calendarProjectionWorker.ts' : './calendarProjectionWorker.js',
  import.meta.url,
);

interface ProjectionOptions {
  useWorkers?: boolean;
  maxIterations?: number;
  deadline?: number;
  userId?: unknown;
  cache?: unknown;
  // Polled between resource jobs. Returning true means the caller went away, so
  // queued work is settled without being projected and its result is not cached.
  shouldAbort?: () => boolean;
}

interface ProjectionRow {
  id: string;
  [key: string]: unknown;
}

interface ProjectionStatus {
  events: ProjectionEvent[];
  truncated: boolean;
  reason?: string | null;
  error?: string | null;
}

function envInt(name: string, fallback: number, { min = 1, max = Number.MAX_SAFE_INTEGER }: { min?: number; max?: number } = {}) {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function defaultWorkerCount() {
  const parallelism = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  return Math.max(1, Math.min(4, parallelism - 1));
}

function config() {
  return {
    enabled: process.env.CALENDAR_PROJECTION_DISABLED !== '1',
    workers: envInt('CALENDAR_PROJECTION_WORKERS', defaultWorkerCount(), { min: 1, max: 16 }),
    timeoutMs: envInt('CALENDAR_PROJECTION_TIMEOUT_MS', 5000, { min: 100, max: 120000 }),
    maxQueue: envInt('CALENDAR_PROJECTION_MAX_QUEUE', 2000, { min: 1, max: 100000 }),
    maxIterations: envInt('CALENDAR_PROJECTION_MAX_ITERATIONS', DEFAULT_MAX_ITERATIONS, { min: 1 }),
    cacheEnabled: process.env.CALENDAR_PROJECTION_CACHE_DISABLED !== '1',
    cacheEntries: envInt('CALENDAR_PROJECTION_CACHE_ENTRIES', PROJECTION_CACHE_ENTRIES_DEFAULT, { min: 1, max: 100000 }),
    cacheMaxEvents: envInt('CALENDAR_PROJECTION_CACHE_MAX_EVENTS', PROJECTION_CACHE_MAX_EVENTS_DEFAULT, { min: 1 }),
    cacheTtlMs: envInt('CALENDAR_PROJECTION_CACHE_TTL_MS', PROJECTION_CACHE_TTL_MS_DEFAULT, { min: 1000, max: 86400000 }),
    failureCacheTtlMs: envInt('CALENDAR_PROJECTION_FAILURE_CACHE_TTL_MS', PROJECTION_FAILURE_CACHE_TTL_MS_DEFAULT, { min: 1000, max: 86400000 }),
    // Extra whole months appended to a cached horizon. 0 keeps a cold view as cheap as
    // possible; raising it makes month-to-month navigation free instead, at the cost of
    // emitting more occurrences on the first open.
    horizonForwardMonths: envInt('CALENDAR_PROJECTION_HORIZON_FORWARD_MONTHS', PROJECTION_FORWARD_MONTHS_DEFAULT, { min: 0, max: 12 }),
  };
}

let slots: Array<ReturnType<typeof spawnSlot>> | null = null;
interface ProjectionJobResult {
  id: string | null;
  events: ProjectionEvent[];
  truncated: boolean;
  reason: string | null;
  error: string | null;
  aborted?: boolean;
}

type PendingProjectionJob = {
  jobId: number;
  row: ProjectionEvent | null;
  from: Date;
  to: Date;
  // Resolved at request time so a queued worker cannot silently pick up a later
  // process-wide configuration value.
  maxIterations: number;
  resolve: (value: ProjectionJobResult) => void;
  done: boolean;
  shouldAbort?: () => boolean;
};

type ProjectionSlot = {
  worker: Worker;
  job: PendingProjectionJob | null;
  timer: NodeJS.Timeout | null;
  // A worker that emitted error or is being terminated must never receive another job
  // while Node is still waiting to emit its final exit event.
  retiring: boolean;
};
// FIFO queue keyed by job id. A Map iterates in insertion order, so the oldest
// job is always the first key: dequeue is O(1) amortised instead of the O(n)
// copy that Array.shift() performs on every job.
const pending = new Map<number, PendingProjectionJob>();
let nextJobId = 1;
let closing = false;

// Worker threads inherit the parent's process.execArgv. Flags that only make
// sense for `--eval`/`--print` input (notably --input-type) make a file-based
// worker fail at startup, which would otherwise turn every projection into a
// reported failure. Strip those so the pool works however the server was
// launched; the remaining flags (memory limits, etc.) are still inherited.
function workerExecArgv() {
  const inherited = process.execArgv || [];
  const filtered: string[] = [];
  for (let index = 0; index < inherited.length; index += 1) {
    const flag = inherited[index];
    if (flag === '--input-type') { index += 1; continue; }
    if (flag.startsWith('--input-type=')) continue;
    filtered.push(flag);
  }
  // A TypeScript source worker needs the tsx loader to resolve its .js import
  // specifiers; the compiled .js worker must not depend on dev-only tooling.
  const hasTsx = filtered.some((flag, index) => flag === '--import' && filtered[index + 1] === 'tsx')
    || filtered.includes('--import=tsx');
  if (SOURCE_WORKER && !hasTsx) filtered.push('--import', 'tsx');
  return filtered;
}

function spawnSlot(settings: ReturnType<typeof config>) {
  const worker = new Worker(WORKER_URL, { name: 'calendar-projection', execArgv: workerExecArgv() });
  const slot: ProjectionSlot = { worker, job: null, timer: null, retiring: false };
  worker.unref?.();
  worker.on('message', (message) => {
    if (!slot.job || message?.jobId !== slot.job.jobId) return;
    settleJob(slot, job => job.resolve({
      id: message.id ?? job.row?.id ?? null,
      events: Array.isArray(message.events) ? message.events : [],
      truncated: Boolean(message.truncated),
      reason: message.reason || null,
      error: message.error || null,
    }));
    drain();
  });
  worker.on('error', (error) => {
    // Node emits exit after error. Retire before settling/draining so a queued job
    // cannot be posted to this already-dying worker in that gap.
    if (!retireSlot(slot, settings)) return;
    settleJob(slot, job => job.resolve({
      id: job.row?.id ?? null,
      events: [],
      truncated: true,
      reason: 'worker-error',
      error: error instanceof Error ? error.message : String(error),
    }));
    drain();
  });
  worker.on('exit', () => {
    // A worker that stops mid-job (crash, OOM, terminate) fails only its own job.
    // If error/timeout already retired it, its job was settled with that more useful reason.
    const retiredNow = retireSlot(slot, settings);
    if (retiredNow) {
      settleJob(slot, job => job.resolve({
        id: job.row?.id ?? null,
        events: [],
        truncated: true,
        reason: 'worker-exit',
        error: 'The calendar projection worker stopped unexpectedly',
      }));
    }
    drain();
  });
  return slot;
}

function ensureSlots(settings: ReturnType<typeof config>) {
  if (slots) return slots;
  const created: Array<ReturnType<typeof spawnSlot>> = [];
  for (let index = 0; index < settings.workers; index += 1) {
    try {
      created.push(spawnSlot(settings));
    } catch {
      // Worker startup can fail (restricted sandbox, exhausted threads). The
      // caller falls back to inline projection rather than failing the request.
      break;
    }
  }
  if (!created.length) return null;
  slots = created;
  return slots;
}

// Remove a dying slot from dispatch before any callback resolves a job or drains
// the queue. error and exit are both possible for one Worker, so this is idempotent.
function retireSlot(slot: ProjectionSlot, settings: ReturnType<typeof config>) {
  if (slot.retiring) return false;
  slot.retiring = true;
  if (slots) {
    const index = slots.indexOf(slot);
    if (index >= 0) slots.splice(index, 1);
    if (!closing && slots.length < settings.workers) {
      try { slots.push(spawnSlot(settings)); } catch { /* keep the remaining workers */ }
    }
  }
  return true;
}

function settleJob(slot: ProjectionSlot, build: (job: PendingProjectionJob) => void) {
  const job = slot.job;
  if (!job || job.done) return false;
  job.done = true;
  slot.job = null;
  if (slot.timer) { clearTimeout(slot.timer); slot.timer = null; }
  build(job);
  return true;
}

function takePendingJob() {
  const oldest = pending.keys().next();
  if (oldest.done) return undefined;
  const job = pending.get(oldest.value);
  pending.delete(oldest.value);
  return job;
}

function abortPendingJob(job: PendingProjectionJob) {
  if (job.done) return;
  job.done = true;
  job.resolve({ id: job.row?.id ?? null, events: [], truncated: false, reason: 'aborted', error: null, aborted: true });
}

function drain() {
  if (!slots || closing) return;
  const settings = config();
  for (const slot of [...slots]) {
    if (slot.job || slot.retiring) continue;
    let next = takePendingJob();
    // Checked between resource jobs: a request that disconnected settles its
    // remaining queued work immediately instead of waiting for a worker.
    while (next && next.shouldAbort?.()) {
      abortPendingJob(next);
      next = takePendingJob();
    }
    if (!next) return;
    startJob(slot, next, settings);
  }
}

function startJob(slot: ProjectionSlot, job: PendingProjectionJob, settings: ReturnType<typeof config>) {
  slot.job = job;
  // The projection loop cannot be interrupted from outside, so the hard budget
  // terminates this worker. Only this job is lost, and it is reported as such.
  slot.timer = setTimeout(() => {
    slot.timer = null;
    // terminate() is asynchronous; remove this slot before settling or draining so
    // no later queue turn can assign work while the worker is still exiting.
    if (!retireSlot(slot, settings)) return;
    settleJob(slot, current => current.resolve({
      id: current.row?.id ?? null,
      events: [],
      truncated: true,
      reason: 'timeout',
      error: `Calendar projection exceeded the ${settings.timeoutMs} ms budget`,
    }));
    slot.worker.terminate().catch(() => {});
    drain();
  }, settings.timeoutMs);
  try {
    slot.worker.postMessage({
      jobId: job.jobId,
      row: job.row,
      from: job.from,
      to: job.to,
      maxIterations: job.maxIterations,
      deadlineMs: settings.timeoutMs,
    });
  } catch (caught) {
    const error = toAppError(caught);
    if (!retireSlot(slot, settings)) return;
    settleJob(slot, current => current.resolve({
      id: current.row?.id ?? null,
      events: [],
      truncated: true,
      reason: 'post-failed',
      error: error instanceof Error ? error.message : String(error),
    }));
    slot.worker.terminate().catch(() => {});
    drain();
  }
}

function inlineProject(rows: ProjectionRow[], from: Date, to: Date, options: ProjectionOptions): ProjectionAggregate {
  const maxIterations = options.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  const events = [];
  const failures: ProjectionFailure[] = [];
  const truncatedSeries = [];
  const abortedIds = new Set<string>();
  for (let index = 0; index < rows.length; index += 1) {
    if (options.shouldAbort?.()) {
      for (const remaining of rows.slice(index)) abortedIds.add(remaining.id);
      break;
    }
    const row = rows[index];
    try {
      const status = projectCalendarResourceWithStatus(row, from, to, { maxIterations });
      events.push(...status.events);
      if (status.truncated) {
        truncatedSeries.push(row.id);
        failures.push({ id: row.id, error: status.error || 'Calendar projection was truncated', reason: status.reason || 'truncated' });
      }
    } catch (caught) {
      const error = toAppError(caught);
      failures.push({ id: row.id, error: error instanceof Error ? error.message : String(error), reason: 'rule-error' });
    }
  }
  return {
    events,
    failures,
    truncated: truncatedSeries.length > 0,
    truncatedSeries,
    overloaded: false,
    degraded: true,
    abortedIds,
  };
}

// ── Projection cache ────────────────────────────────────────────────────────
//
// The SQL lookup that feeds a projection is cheap and indexed; expanding the
// recurrences is what costs seconds. Results are cached per resource, keyed by
// the resource's data version (`etag`) and the requested window, so an unchanged
// calendar never re-expands. Every mutation path in the application — GUI edits,
// CalDAV writes, and external-source sync — assigns a new `etag` (a fresh UUID
// or a content hash), which makes an etag-keyed entry self-invalidating: an edit,
// import, exception change or delete simply stops matching. Bump
// PROJECTION_VERSION whenever the projection semantics change.
const PROJECTION_VERSION = 1;
// The key already carries the resource's `etag`, so an edit stops matching immediately and
// the TTL is only a memory safety valve, not a freshness mechanism. It is therefore set well
// beyond a browsing session: at five minutes, a normal visit to the calendar after any pause
// was a cold cache and re-walked every series from its origin — tens of milliseconds each,
// all of it CPU the request waits on. Thirty minutes makes re-entering the month the user
// was just looking at free.
const PROJECTION_CACHE_TTL_MS_DEFAULT = 1800000;
// A series that ran out of iteration budget or timed out is not cached for the full TTL,
// because the answer may change once load drops — but it is cached briefly all the same.
// Leaving it uncached meant one pathological series (measured at over a second to expand)
// was re-walked on every request, which is worse than repeating the same honest
// "incomplete" notice a moment later.
const PROJECTION_FAILURE_CACHE_TTL_MS_DEFAULT = 30000;
const PROJECTION_CACHE_ENTRIES_DEFAULT = 500;
const PROJECTION_CACHE_MAX_EVENTS_DEFAULT = 50000;

const projectionCache = new Map();
type InflightProjection = {
  horizonStartMs: number;
  horizonEndMs: number;
  promise: Promise<ProjectionStatus>;
};
const inflightProjections = new Map<string, InflightProjection>();
let projectionCacheEvents = 0;
// Counts expansions handed to the worker pool. Exposed so a caller that must not run
// expansion on the event loop — the occurrence materialiser — can prove it is really using
// the pool; a timing assertion cannot, because an inline batch hands the loop back between
// events and its longest stall then looks small compared to the batch.
let jobsDispatched = 0;

function projectionKey(userId: unknown, row: ProjectionRow, horizonKey: string, maxIterations: number) {
  return `${userId ?? ''}\u0000${row.id}\u0000${row.etag ?? ''}\u0000${horizonKey}\u0000${maxIterations}\u0000${PROJECTION_VERSION}`;
}

// Projecting a window costs a walk from each series' origin, which grows with the series'
// age and cannot be skipped: re-seeding the rule iterator at the window start is not
// equivalent (it resets the INTERVAL phase, re-anchors MONTHLY/YEARLY rules, drops the
// time of day and ignores COUNT — verified against ical.js, see the projection tests).
// Measured at ~12 us per occurrence, a daily series running since 2015 costs ~50 ms every
// time it is expanded, so fifty of them cost ~2.3 s of CPU.
//
// Caching per requested window therefore made every navigation pay that walk again: moving
// to the next week is a new window and a cold entry (measured 0.4-0.9 s for 25-50 series).
//
// The cache now covers whole calendar months:
//
//   * the entry is bucketed by the month the window starts in and runs to the end of the last
//     month the window touches, so every view of that month — the 42-day grid, any week
//     inside it, the day agenda — is one entry. Stepping week by week through a month, or
//     switching between month and week view, is therefore free after the first;
//   * the horizon is bounded to at most about two months of occurrences. A whole-year horizon
//     was tried first and a quarter bucket second; both made a *cold* short view clearly
//     slower (measured: a cold week view went from 421 ms to 567 ms with a quarter bucket),
//     because emitting an occurrence costs ~40 us — three times the raw iterator step — and a
//     wide horizon emits ten times more of them than a week needs. The first open is what the
//     user judges the app by, so it must not be the case that pays.
//
// Crossing a month boundary costs one walk, which is the smallest bucket that still makes
// ordinary navigation — stepping through the visible month — free.
const PROJECTION_FORWARD_MONTHS_DEFAULT = 0;

function monthToUtcMs(absoluteMonth: number) {
  return Date.UTC(Math.floor(absoluteMonth / 12), absoluteMonth % 12, 1);
}

function absoluteMonthOf(date: Date) {
  return date.getUTCFullYear() * 12 + date.getUTCMonth();
}

function horizonFor(fromMs: number, toMs: number, forwardMonths: number) {
  const lower = new Date(Math.min(fromMs, toMs));
  const upper = new Date(Math.max(fromMs, toMs));
  const startMonth = absoluteMonthOf(lower);
  const lastTouchedMonth = absoluteMonthOf(upper);
  // Never end before the requested window, even for a window wider than the bucket.
  const endMonth = Math.max(lastTouchedMonth + 1, startMonth + 1 + forwardMonths);
  return {
    key: `m${startMonth}:${forwardMonths}`,
    startMs: monthToUtcMs(startMonth),
    endMs: monthToUtcMs(endMonth),
  };
}

// Narrows a cached horizon projection to the window the caller asked for, using the same
// predicate the projection itself applies when it emits an occurrence.
function filterStatus(status: ProjectionStatus, fromMs: number, toMs: number) {
  if (!status?.events?.length) return status;
  const events = status.events.filter(event => {
    const startsAt = dateMs(event.starts_at);
    const endsAt = dateMs(event.ends_at);
    return startsAt < toMs && endsAt > fromMs;
  });
  return events.length === status.events.length ? status : { ...status, events };
}

function dateMs(value: unknown) {
  const date = value instanceof Date ? value : new Date(String(value));
  return date.getTime();
}

// An entry only answers for windows it actually covers. Two requests share a key whenever
// they start in the same quarter, but their windows can differ: a week inside September and
// the 42-day September grid both bucket to Q3 yet the grid reaches further, so a horizon
// cached from the smaller request must not be served to the larger one. A miss simply
// recomputes with the wider horizon.
function cacheGet(key: string, fromMs: number, toMs: number) {
  const entry = projectionCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    projectionCache.delete(key);
    projectionCacheEvents -= entry.status.events.length;
    return null;
  }
  if (!(entry.horizonStartMs <= fromMs && entry.horizonEndMs >= toMs)) return null;
  // Re-insert to keep the most recently used entries at the tail.
  projectionCache.delete(key);
  projectionCache.set(key, entry);
  return entry.status;
}

function evictProjectionCache(settings: ReturnType<typeof config>) {
  while (projectionCache.size > (settings.cacheEntries ?? PROJECTION_CACHE_ENTRIES_DEFAULT)
    || projectionCacheEvents > (settings.cacheMaxEvents ?? PROJECTION_CACHE_MAX_EVENTS_DEFAULT)) {
    const oldestKey = projectionCache.keys().next().value;
    if (oldestKey === undefined) break;
    const entry = projectionCache.get(oldestKey);
    projectionCache.delete(oldestKey);
    if (entry) projectionCacheEvents -= entry.status.events.length;
  }
}

interface CacheSetOptions {
  ttlMs?: number;
  horizonStartMs?: number;
  horizonEndMs?: number;
}

function cacheSet(key: string, status: ProjectionStatus, settings: ReturnType<typeof config>, { ttlMs, horizonStartMs, horizonEndMs }: CacheSetOptions = {}) {
  // Empty successful results are cached too: a COUNT series that already ended
  // is a legitimate answer, and re-walking it on every request is pure waste.
  const existing = projectionCache.get(key);
  if (existing) {
    projectionCacheEvents -= existing.status.events.length;
    projectionCache.delete(key);
  }
  const ttl = ttlMs ?? settings.cacheTtlMs ?? PROJECTION_CACHE_TTL_MS_DEFAULT;
  projectionCache.set(key, { status, expiresAt: Date.now() + ttl, horizonStartMs, horizonEndMs });
  projectionCacheEvents += status.events.length;
  evictProjectionCache(settings);
}

/** Drop cached projections. Used by tests and by an explicit admin reset. */
export function clearCalendarProjectionCache() {
  projectionCache.clear();
  projectionCacheEvents = 0;
}

/** Introspection for diagnostics and tests. */
export function calendarProjectionCacheStats() {
  return { entries: projectionCache.size, events: projectionCacheEvents };
}

async function dispatchProjection(rows: ProjectionRow[], from: Date, to: Date, options: ProjectionOptions, settings: ReturnType<typeof config>): Promise<ProjectionAggregate> {
  if (!rows.length) return { events: [], failures: [], truncated: false, truncatedSeries: [], overloaded: false, degraded: false, abortedIds: new Set() };
  if (options.useWorkers === false || !settings.enabled) return inlineProject(rows, from, to, { ...options, maxIterations: settings.maxIterations });
  const active = ensureSlots(settings);
  if (!active) return inlineProject(rows, from, to, options);

  const accepted = [];
  const overflow = [];
  for (const row of rows) {
    if (pending.size + accepted.length >= settings.maxQueue) overflow.push(row);
    else accepted.push(row);
  }

  const jobs: Array<Promise<ProjectionJobResult>> = accepted.map(row => new Promise<ProjectionJobResult>((resolve) => {
    jobsDispatched += 1;
    const job: PendingProjectionJob = {
      jobId: nextJobId++,
      row,
      from,
      to,
      maxIterations: settings.maxIterations,
      resolve,
      done: false,
      shouldAbort: options.shouldAbort,
    };
    pending.set(job.jobId, job);
  }));
  drain();

  const settled = await Promise.all(jobs);
  const events: ProjectionEvent[] = [];
  const failures: ProjectionFailure[] = overflow.map(row => ({ id: row.id, error: 'Calendar projection queue is full', reason: 'overloaded' }));
  const truncatedSeries = [];
  const abortedIds = new Set<string>();
  for (const result of settled) {
    if (result.aborted) {
      if (result.id != null) abortedIds.add(result.id);
      continue;
    }
    if (result.events?.length) events.push(...result.events);
    if (result.truncated || result.error) {
      if (result.id != null) truncatedSeries.push(result.id);
      failures.push({ id: result.id, error: result.error || 'Calendar projection was truncated', reason: result.reason || 'truncated' });
    }
  }
  return {
    events,
    failures,
    truncated: failures.length > 0,
    truncatedSeries,
    overloaded: overflow.length > 0,
    degraded: false,
    abortedIds,
  };
}

/**
 * Project many calendar resources into a window.
 *
 * Always resolves with a structured result; an individual resource failure is
 * reported in `failures` instead of rejecting the whole batch. Results for
 * unchanged resources are served from the projection cache, and identical
 * concurrent projections of the same resource share one computation.
 */
export async function projectCalendarResources(rows: unknown, from: Date, to: Date, options: ProjectionOptions = {}) {
  const list: ProjectionRow[] = Array.isArray(rows) ? rows : [];
  if (!list.length) return { events: [], failures: [], truncated: false, truncatedSeries: [], overloaded: false, degraded: false };
  const settings = config();
  if (options.maxIterations !== undefined) {
    if (!Number.isInteger(options.maxIterations) || options.maxIterations < 1) {
      throw new RangeError('maxIterations must be a positive integer');
    }
    settings.maxIterations = options.maxIterations;
  }
  const cacheEnabled = settings.cacheEnabled && options.cache !== false;
  const userId = options.userId ?? null;
  const fromMs = dateMs(from);
  const toMs = dateMs(to);
  const horizon = cacheEnabled
    ? horizonFor(fromMs, toMs, settings.horizonForwardMonths ?? PROJECTION_FORWARD_MONTHS_DEFAULT)
    : null;

  const statuses = new Map();
  const missing = [];
  const awaiting = [];
  if (cacheEnabled && horizon) {
    for (const row of list) {
      const key = projectionKey(userId, row, horizon.key, settings.maxIterations);
      const cached = cacheGet(key, fromMs, toMs);
      if (cached) { statuses.set(row.id, filterStatus(cached, fromMs, toMs)); continue; }
      const inflight = inflightProjections.get(key);
      // Unlike a ready cache entry, an in-flight computation has not yet had its
      // coverage checked. Only await it when its horizon fully contains this window.
      if (inflight && inflight.horizonStartMs <= fromMs && inflight.horizonEndMs >= toMs) {
        awaiting.push({ row, promise: inflight.promise });
        continue;
      }
      missing.push({ row, key });
    }
  } else {
    for (const row of list) missing.push({ row, key: null });
  }

  // Register in-flight markers before dispatching so a concurrent request with
  // the same (resource, version, horizon) waits for this result instead of
  // queueing a duplicate expansion.
  const deferred = new Map<string, { promise: Promise<ProjectionStatus>; resolve: (status: ProjectionStatus) => void }>();
  for (const item of missing) {
    if (!item.key) continue;
    let resolve!: (status: ProjectionStatus) => void;
    const promise = new Promise<ProjectionStatus>(done => { resolve = done; });
    inflightProjections.set(item.key, {
      horizonStartMs: horizon?.startMs ?? fromMs,
      horizonEndMs: horizon?.endMs ?? toMs,
      promise,
    });
    deferred.set(item.key, { promise, resolve });
  }

  // dispatchProjection resolves with a structured result and only rejects on a
  // programming error, in which case this call rejects too (never a cached
  // success). The finally block only releases the in-flight markers.
  let aggregate: ProjectionAggregate;
  try {
    aggregate = await dispatchProjection(
      missing.map(item => item.row),
      new Date(horizon ? horizon.startMs : fromMs),
      new Date(horizon ? horizon.endMs : toMs),
      options,
      settings,
    );
  } finally {
    for (const [key, marker] of deferred) {
      // A wider request may have replaced this marker while this shorter job ran.
      // Never erase that newer in-flight computation.
      if (inflightProjections.get(key)?.promise === marker.promise) inflightProjections.delete(key);
    }
  }

  // Group once by owning row. Both cache branches need the same mapping, and the
  // uncached branch used to re-filter the whole aggregate for every row, which is
  // quadratic in events × rows.
  const eventsByRow = new Map<string, ProjectionEvent[]>();
  for (const event of aggregate.events) {
    const rowId = event.series_id ?? event.id;
    if (rowId === undefined) continue;
    let grouped = eventsByRow.get(rowId);
    if (!grouped) {
      grouped = [];
      eventsByRow.set(rowId, grouped);
    }
    grouped.push(event);
  }
  const failuresByRow = new Map(aggregate.failures.map(failure => [failure.id, failure]));
  const useCache = cacheEnabled && missing.length > 0;
  for (const item of missing) {
    if (aggregate.abortedIds.has(item.row.id)) {
      // The caller disconnected, so this projection was never computed. Resolve
      // a concurrent waiter explicitly and cache nothing: an empty success here
      // would hide the row's events from every later request.
      const deferredMarker = item.key ? deferred.get(item.key) : null;
      deferredMarker?.resolve({ events: [], truncated: true, reason: 'aborted', error: null });
      continue;
    }
    const failure = failuresByRow.get(item.row.id);
    const status: ProjectionStatus = failure
      ? { events: [], truncated: true, reason: failure.reason || 'truncated', error: failure.error || null }
      : { events: eventsByRow.get(item.row.id) || [], truncated: false, reason: null, error: null };
    if (useCache) {
      // The cache and any waiter keep the whole-horizon result; what this caller returns
      // is narrowed to the window it actually asked for.
      statuses.set(item.row.id, filterStatus(status, fromMs, toMs));
      // Failures are cached too, on a short TTL: a series that overran its budget was
      // otherwise re-walked on every request, so one bad series could make the whole
      // calendar slow indefinitely. The short expiry lets it recover on its own.
      if (item.key) {
        cacheSet(item.key, status, settings, {
          ttlMs: failure ? (settings.failureCacheTtlMs ?? PROJECTION_FAILURE_CACHE_TTL_MS_DEFAULT) : undefined,
          horizonStartMs: horizon ? horizon.startMs : fromMs,
          horizonEndMs: horizon ? horizon.endMs : toMs,
        });
      }
    } else {
      statuses.set(item.row.id, status);
    }
    const deferredMarker = item.key ? deferred.get(item.key) : null;
    deferredMarker?.resolve(status);
  }

  for (const item of awaiting) {
    try {
      // The in-flight entry is a horizon projection (it was started for whichever window
      // asked first), so this request narrows it to its own window.
      const status = await item.promise;
      statuses.set(item.row.id, status ? filterStatus(status, fromMs, toMs) : status);
    } catch { /* fall through to no result for this row */ }
  }

  const events: ProjectionEvent[] = [];
  const failures: ProjectionFailure[] = [];
  const truncatedSeries: Array<string | null> = [];
  for (const row of list) {
    const status = statuses.get(row.id);
    if (!status) continue;
    if (status.events?.length) events.push(...status.events);
    if (status.truncated) {
      truncatedSeries.push(row.id);
      failures.push({ id: row.id, reason: status.reason, error: status.error });
    }
  }
  return {
    events,
    failures,
    truncated: failures.length > 0,
    truncatedSeries,
    overloaded: aggregate.overloaded,
    degraded: aggregate.degraded,
  };
}

/** Stop every worker. Intended for tests and graceful shutdown. */
export async function closeCalendarProjectionPool() {
  closing = true;
  const current = slots;
  slots = null;
  pending.clear();
  if (current) {
    await Promise.allSettled(current.map(slot => {
      if (slot.timer) { clearTimeout(slot.timer); slot.timer = null; }
      return slot.worker.terminate();
    }));
  }
  closing = false;
}

/** Introspection for diagnostics and tests. */
export function calendarProjectionPoolStats() {
  const settings = config();
  return {
    enabled: settings.enabled,
    workers: slots ? slots.length : 0,
    configuredWorkers: settings.workers,
    queued: pending.size,
    maxQueue: settings.maxQueue,
    jobsDispatched,
    timeoutMs: settings.timeoutMs,
    maxIterations: settings.maxIterations,
    cacheEnabled: settings.cacheEnabled,
    ...calendarProjectionCacheStats(),
  };
}
