import { Router } from 'express';
import crypto from 'crypto';
import { query } from '../services/db.js';
import type { DbRow } from '../services/db.js';
import { requireAuth } from '../middleware/auth.js';
import { consume } from '../services/rateLimiter.js';
import { hashCalendarFeedToken, issueCalendarFeedToken, serializeCalendarFeed } from '../services/calendarFeed.js';
import type { Request, Response } from 'express';

const router = Router();
const PUBLIC_FAILURE_LIMIT = 30;
const PUBLIC_FAILURE_WINDOW_MS = 60 * 1000;
// A subscription feed is a rolling view, not an archive: importers keep history
// bounded so one request never selects and serializes every event ever stored.
const FEED_PAST_YEARS = 1;
const FEED_FUTURE_YEARS = 2;
const invalidResponse = (res: Response) => res.status(404).type('text').send('Not found');

interface FeedStateRow extends DbRow {
  id: string;
  calendar_ids: string[];
  owner_user_id: string;
  /** [calendar id, sync version, name] per calendar, ordered by id. */
  calendar_state: Array<[string, string, string]> | null;
}

function compareFeedRows(left: DbRow, right: DbRow) {
  for (const field of ['starts_at', 'calendar_id', 'id']) {
    const leftValue = String(left[field] ?? '');
    const rightValue = String(right[field] ?? '');
    if (leftValue < rightValue) return -1;
    if (leftValue > rightValue) return 1;
  }
  return 0;
}

/** The rolling window a feed exposes, anchored to UTC day boundaries so validators stay stable within a day. */
function feedWindow(now = new Date()) {
  const start = new Date(Date.UTC(now.getUTCFullYear() - FEED_PAST_YEARS, now.getUTCMonth(), now.getUTCDate()));
  const end = new Date(Date.UTC(now.getUTCFullYear() + FEED_FUTURE_YEARS, now.getUTCMonth(), now.getUTCDate()));
  return { start, end };
}

/**
 * A cheap validator over the calendars a feed exposes. Every event write bumps
 * `calendars.sync_version` (0065_calendar_sync_changes.sql), so this changes
 * whenever the serialized feed could, without reading or serializing one event.
 * The window is part of the validator because the representation depends on it.
 */
function feedEtag(state: readonly unknown[], start: Date, end: Date): string {
  const seed = JSON.stringify({ state, window: [start.toISOString(), end.toISOString()] });
  return `"${crypto.createHash('sha256').update(seed).digest('hex')}"`;
}

async function publicFailureOrLimited(req: Request, res: Response) {
  const limited = await consume(`calendar-feed:${req.ip}`, PUBLIC_FAILURE_LIMIT, PUBLIC_FAILURE_WINDOW_MS);
  if (!limited.limited) return false;
  res.setHeader('Retry-After', Math.ceil(limited.resetMs / 1000));
  invalidResponse(res);
  return true;
}

// Anonymous route: token shape is checked before hashing, and all failures share
// one response so a feed cannot be enumerated.
router.get(['/calendar/feeds/:token.ics', '/calendar/feeds/:token'], async (req: Request, res: Response) => {
  const feedToken = Array.isArray(req.params.token) ? req.params.token[0] : req.params.token;
  // Check the anonymous request budget before hashing/querying. All denied and
  // invalid requests retain the same 404 response to avoid token enumeration.
  if (await publicFailureOrLimited(req, res)) return;
  const hash = hashCalendarFeedToken(feedToken);
  if (!hash) return invalidResponse(res);
  const { start: windowStart, end: windowEnd } = feedWindow();
  // One aggregate read decides both existence and the validator. Nothing from
  // the event table is selected, and nothing is serialized, for a 304.
  const stateResult = await query<FeedStateRow>(
    `SELECT f.id, f.calendar_ids, f.owner_user_id,
            (SELECT COALESCE(jsonb_agg(jsonb_build_array(c.id::text, c.sync_version::text, c.name) ORDER BY c.id), '[]'::jsonb)
               FROM calendars c
              WHERE c.id = ANY(f.calendar_ids) AND c.owner_user_id = f.owner_user_id) AS calendar_state
       FROM calendar_secret_feeds f
      WHERE f.token_hash = $1 AND f.revoked_at IS NULL`,
    [hash],
  );
  const feed = stateResult.rows[0];
  const calendarState = feed?.calendar_state;
  // No feed, or a feed whose calendars are all gone, keeps the original 404:
  // the joined event query used to produce no rows for either.
  if (!feed || !Array.isArray(calendarState) || calendarState.length === 0) return invalidResponse(res);
  const etag = feedEtag(calendarState, windowStart, windowEnd);
  res.set({ 'Content-Type': 'text/calendar; charset=utf-8', 'Cache-Control': 'private, no-cache, must-revalidate', ETag: etag, 'X-Content-Type-Options': 'nosniff' });
  const validators = String(req.headers['if-none-match'] || '').split(',').map(value => value.trim());
  if (validators.includes('*') || validators.includes(etag) || validators.includes(`W/${etag}`)) return res.status(304).end();
  const result = await query(
    `SELECT c.id AS calendar_id, c.name AS calendar_name, e.id, e.uid, e.summary, e.description,
            e.location, e.url, e.starts_at, e.ends_at, e.all_day, e.created_at, e.updated_at
       FROM calendars c
       LEFT JOIN calendar_events e ON e.calendar_id = c.id AND e.user_id = $2
         AND (e.recurring OR (e.starts_at < $4 AND e.ends_at >= $3))
      WHERE c.id = ANY($1) AND c.owner_user_id = $2
      ORDER BY e.starts_at ASC NULLS LAST, c.id ASC, e.id ASC`,
    [feed.calendar_ids, feed.owner_user_id, windowStart, windowEnd],
  );
  const events = result.rows.filter(row => row.id).sort(compareFeedRows);
  const names = [...new Set(calendarState.map(entry => entry[2]).filter(Boolean))].sort();
  const body = serializeCalendarFeed(events, names.join(', ') || 'Inboxora');
  return res.send(body);
});

router.use('/api/calendar/feeds', requireAuth);
router.post('/api/calendar/feeds', async (req: Request, res: Response) => {
  const requested = Array.isArray(req.body?.calendarIds) ? [...new Set(req.body.calendarIds)] : [];
  if (!requested.length || requested.some(id => typeof id !== 'string')) return res.status(400).json({ error: 'calendarIds must contain at least one calendar' });
  const owned = await query('SELECT id, name FROM calendars WHERE id = ANY($1) AND owner_user_id = $2 ORDER BY created_at', [requested, req.session.userId]);
  if (owned.rows.length !== requested.length) return res.status(404).json({ error: 'Calendar not found' });
  const { token, hash } = issueCalendarFeedToken();
  const result = await query('INSERT INTO calendar_secret_feeds (owner_user_id, token_hash, calendar_ids) VALUES ($1, $2, $3) RETURNING id, calendar_ids, created_at', [req.session.userId, hash, requested]);
  const feed = result.rows[0];
  return res.status(201).json({ feed: { id: feed.id, calendarIds: feed.calendar_ids, createdAt: feed.created_at, url: `/calendar/feeds/${token}.ics` }, secret: token });
});

router.get('/api/calendar/feeds', async (req: Request, res: Response) => {
  const result = await query('SELECT id, calendar_ids, created_at, revoked_at FROM calendar_secret_feeds WHERE owner_user_id = $1 ORDER BY created_at DESC', [req.session.userId]);
  return res.json({ feeds: result.rows.map(feed => ({ id: feed.id, calendarIds: feed.calendar_ids, createdAt: feed.created_at, revokedAt: feed.revoked_at })) });
});

router.delete('/api/calendar/feeds/:feedId', async (req: Request, res: Response) => {
  const result = await query('UPDATE calendar_secret_feeds SET revoked_at = COALESCE(revoked_at, NOW()) WHERE id = $1 AND owner_user_id = $2 RETURNING id', [req.params.feedId, req.session.userId]);
  if (!result.rows[0]) return res.status(404).json({ error: 'Feed not found' });
  return res.status(204).end();
});

router.post('/api/calendar/feeds/:feedId/rotate', async (req: Request, res: Response) => {
  const { token, hash } = issueCalendarFeedToken();
  const result = await query(
    'UPDATE calendar_secret_feeds SET token_hash = $1, revoked_at = NULL WHERE id = $2 AND owner_user_id = $3 RETURNING id, calendar_ids, created_at',
    [hash, req.params.feedId, req.session.userId],
  );
  if (!result.rows[0]) return res.status(404).json({ error: 'Feed not found' });
  const feed = result.rows[0];
  return res.json({ feed: { id: feed.id, calendarIds: feed.calendar_ids, createdAt: feed.created_at, url: `/calendar/feeds/${token}.ics` }, secret: token });
});

export default router;
