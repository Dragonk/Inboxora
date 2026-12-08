import webPush from 'web-push';
import { query } from './db.js';
import { setTimeout as delay } from 'node:timers/promises';
import { toAppError } from '../utils/errors.js';
import { resolveForConnection } from './hostValidation.js';

const vapidPublicKey  = process.env.VAPID_PUBLIC_KEY;
const vapidPrivateKey = process.env.VAPID_PRIVATE_KEY;
// subject must be either a mailto: or an https: URL identifying the sender
const vapidSubject =
  process.env.VAPID_SUBJECT ||
  (process.env.APP_URL ? process.env.APP_URL : 'mailto:admin@mailflow.local');

export const pushConfigured = !!(vapidPublicKey && vapidPrivateKey);

if (vapidPublicKey && vapidPrivateKey) {
  webPush.setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);
} else {
  console.log('Push notifications disabled: VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY not set.');
}

/**
 * Send a Web Push notification to every subscribed device for a user.
 * Stale subscriptions (410 / 404 from the push service) are pruned automatically.
 * Errors from individual devices never throw — they are logged and skipped so
 * one bad subscription can't block delivery to the rest.
 */
interface PushSubscriptionRow {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

// The endpoint is validated when it is registered, but the stored hostname is resolved
// again by the push library on every send. Re-check it here, immediately before sending,
// so a subscription can never make the server POST to a private/reserved address.
async function isAllowedPushEndpoint(endpoint: string): Promise<boolean> {
  let parsed: URL;
  try { parsed = new URL(endpoint); } catch { return false; }
  if (parsed.protocol !== 'https:') return false;
  try {
    await resolveForConnection(parsed.hostname);
    return true;
  } catch {
    return false;
  }
}

export async function sendPushToUser(userId: string, payload: unknown) {
  if (!pushConfigured) return;

  const result = await query<PushSubscriptionRow>(
    'SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = $1',
    [userId]
  );
  if (result.rows.length === 0) return;

  const body = JSON.stringify(payload);
  const staleIds: string[] = [];

  await Promise.allSettled(result.rows.map(async (row) => {
    if (!(await isAllowedPushEndpoint(row.endpoint))) {
      console.warn(`Skipping push subscription ${row.id}: endpoint host is not allowed`);
      return;
    }
    const subscription = {
      endpoint: row.endpoint,
      keys: { p256dh: row.p256dh, auth: row.auth },
    };
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await webPush.sendNotification(subscription, body, {
          TTL: 86400,
          urgency: 'high',
          timeout: 10000,
        });
        break;
      } catch (caught) {
        const err = toAppError(caught);
        if (err.statusCode === 410 || err.statusCode === 404) {
          staleIds.push(row.id);
          break;
        }
        const transient = !err.statusCode || err.statusCode === 429 || err.statusCode >= 500;
        if (!transient || attempt === 2) {
          console.warn(`Push delivery failed (${err.statusCode || 'network'}, attempt ${attempt + 1})`);
          break;
        }
        const retryAfter = err.headers?.['retry-after'];
        const requestedDelay = /^\d+$/.test(String(retryAfter || ''))
          ? Number(retryAfter) * 1000 : Date.parse(String(retryAfter)) - Date.now();
        await delay(Math.min(60000, Math.max(1000 * (2 ** attempt), Number.isFinite(requestedDelay) ? requestedDelay : 0)));
      }
    }
  }));

  if (staleIds.length > 0) {
    await query('DELETE FROM push_subscriptions WHERE id = ANY($1)', [staleIds])
      .catch(err => console.error('Failed to prune stale push subscriptions:', err.message));
  }
}
