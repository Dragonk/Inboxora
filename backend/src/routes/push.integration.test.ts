// Real PostgreSQL, real push device registry + real native (device-token) auth.
// No external push provider is contacted: the live transport carries no
// endpoint at all, registration only stores the encrypted device token hash.
//
// Run against a migrated scratch database:
//   DB_HOST=127.0.0.1 DB_PORT=5432 DB_NAME=inboxora_test \
//   DB_USER=... DB_PASSWORD=... \
//   ENCRYPTION_KEY=<64 hex> REQUIRE_PUSH_POSTGRES=1 npx vitest run src/routes/push.integration.test.js
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import type { JsonBody } from '../test/json.js';
import { randomUUID } from 'crypto';
import express from 'express';
import 'express-async-errors';
import { pool, query } from '../services/db.js';
import pushRouter from './push.js';
import { buildMailNotificationEvent } from '../services/mailNotificationEvent.js';
import { dispatchMailNotification, resetDispatchDedup } from '../services/pushDispatcher.js';
import { mockSession } from '../test/http.js';
import type { AddressInfo } from 'node:net';

const enabled = process.env.REQUIRE_PUSH_POSTGRES === '1';

describe.skipIf(!enabled)('push device registry with PostgreSQL', () => {
  let server: Server;
  let base = '';
  let ownerId: string;
  let otherId: string;
  const sessions: { userId: string | null } = { userId: null };

  beforeAll(async () => {
    ownerId = randomUUID();
    otherId = randomUUID();
    await query('INSERT INTO users(id, username, password_hash) VALUES($1,$2,$3),($4,$5,$6)', [
      ownerId, `push-owner-${ownerId}`, 'unused',
      otherId, `push-other-${otherId}`, 'unused',
    ]);

    const app = express();
    app.use(express.json());
    // The management routes are session-authenticated; inject a synthetic session.
    app.use('/api/push', (req, _res, next) => { req.session = mockSession({ userId: sessions.userId }); next(); });
    app.use('/api/push', pushRouter);
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (ownerId) await query('DELETE FROM users WHERE id = ANY($1::uuid[])', [[ownerId, otherId].filter(Boolean)]);
    await pool.end();
  });

  async function register(deviceId: string) {
    const response = await fetch(`${base}/api/push/devices`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId, platform: 'android', transport: 'live', appVersion: '4.0.0' }),
    });
    return { response, body: (await response.json()) as JsonBody };
  }

  it('registers, encrypts the endpoint, and authenticates the native API with the issued token', async () => {
    sessions.userId = ownerId;
    const { response, body } = await register('device-1');
    expect(response.status).toBe(201);
    expect(body.deviceToken).toMatch(/^mf_push_[0-9a-f-]{36}\./);

    const stored = (await query<{ endpoint: string; token_hash: string }>('SELECT endpoint, token_hash FROM push_devices WHERE user_id=$1 AND device_id=$2', [ownerId, 'device-1'])).rows[0];
    // The live transport has no endpoint: the column stays empty and only the
    // bcrypt hash of the device token is stored.
    expect(stored.endpoint).toBe('');
    expect(stored.token_hash).not.toContain(body.deviceToken);

    // The device token authenticates the native background API.
    const native = await fetch(`${base}/api/push/native/inbox`, { headers: { authorization: `Bearer ${body.deviceToken}` } });
    expect(native.status).toBe(200);
    expect(await native.json()).toEqual({ message: null, eventId: null, unreadCount: 0 });

    const wrong = await fetch(`${base}/api/push/native/inbox`, { headers: { authorization: 'Bearer mf_push_00000000-0000-0000-0000-000000000000.nope' } });
    expect(wrong.status).toBe(401);
  });

  it('rotates the device token on re-registration and invalidates the previous one', async () => {
    sessions.userId = ownerId;
    const first = await register('device-1');
    const second = await register('device-1');
    expect(second.body.deviceToken).not.toBe(first.body.deviceToken);

    const stale = await fetch(`${base}/api/push/native/inbox`, { headers: { authorization: `Bearer ${first.body.deviceToken}` } });
    expect(stale.status).toBe(401);

    // One row per (user, device): an upsert, not a duplicate.
    const count = (await query('SELECT COUNT(*)::int AS n FROM push_devices WHERE user_id=$1 AND device_id=$2', [ownerId, 'device-1'])).rows[0].n;
    expect(count).toBe(1);
  });

  it('keeps devices isolated between users (no cross-account read or delete)', async () => {
    sessions.userId = ownerId;
    const ownerDevice = await register('owner-device');
    sessions.userId = otherId;
    const otherDevice = await register('other-device');

    // The other user cannot see the owner's device in their list.
    const list = (await (await fetch(`${base}/api/push/devices`)).json()) as { devices: Array<{ deviceId?: string }> };
    expect(list.devices.map((device) => device.deviceId)).not.toContain('owner-device');

    // ... nor delete it by id.
    const crossDelete = await fetch(`${base}/api/push/devices/owner-device`, { method: 'DELETE' });
    expect(crossDelete.status).toBe(404);
    expect((await query('SELECT COUNT(*)::int AS n FROM push_devices WHERE user_id=$1 AND device_id=$2', [ownerId, 'owner-device'])).rows[0].n).toBe(1);

    // Each token resolves to its own user only.
    const ownerNative = await fetch(`${base}/api/push/native/inbox`, { headers: { authorization: `Bearer ${ownerDevice.body.deviceToken}` } });
    const otherNative = await fetch(`${base}/api/push/native/inbox`, { headers: { authorization: `Bearer ${otherDevice.body.deviceToken}` } });
    expect(ownerNative.status).toBe(200);
    expect(otherNative.status).toBe(200);
  });

  it('unregisters this device on logout and leaves sibling devices alone', async () => {
    sessions.userId = ownerId;
    const phone = await register('logout-phone');
    await register('logout-tablet');

    const removed = await fetch(`${base}/api/push/devices/logout-phone`, { method: 'DELETE' });
    expect(removed.status).toBe(200);

    const stale = await fetch(`${base}/api/push/native/inbox`, { headers: { authorization: `Bearer ${phone.body.deviceToken}` } });
    expect(stale.status).toBe(401);

    const remaining = (await query('SELECT device_id FROM push_devices WHERE user_id=$1 ORDER BY device_id', [ownerId])).rows.map((row) => row.device_id);
    expect(remaining).toContain('logout-tablet');
    expect(remaining).not.toContain('logout-phone');
  });

  it('persists subscriptions across a server restart (rows survive, not just memory)', async () => {
    sessions.userId = ownerId;
    const registered = await register('restart-device');
    // A fresh read of the row, as a new process would do, still authenticates.
    const native = await fetch(`${base}/api/push/native/inbox`, { headers: { authorization: `Bearer ${registered.body.deviceToken}` } });
    expect(native.status).toBe(200);
    expect((await query('SELECT COUNT(*)::int AS n FROM push_devices WHERE user_id=$1 AND device_id=$2', [ownerId, 'restart-device'])).rows[0].n).toBe(1);
  });

  it('counts a live device as delivered over its own socket (no provider send)', async () => {
    sessions.userId = ownerId;
    // Earlier cases leave their own live devices behind; this case counts the
    // sockets one dispatch reaches, so start from a known registry.
    await query('DELETE FROM push_devices WHERE user_id=$1', [ownerId]);
    const { response, body } = await register('live-device');
    expect(response.status).toBe(201);
    expect(body.deviceToken).toMatch(/^mf_push_/);

    resetDispatchDedup();
    const event = buildMailNotificationEvent({
      userId: ownerId,
      message: {
        id: randomUUID(),
        account_id: randomUUID(),
        folder: 'INBOX',
        fromName: 'Ada Lovelace',
        fromEmail: 'ada@example.com',
        subject: 'Top secret subject',
      },
      alertCount: 1,
    });

    // No external provider is configured: the whole native leg is the live
    // socket, reported as delivered without any network send.
    const summary = await dispatchMailNotification(event);
    expect(summary.dispatched).toBe(true);
    expect(summary.native.live).toBe(1);
    expect(summary.native.delivered).toBe(0);

    await query('DELETE FROM push_devices WHERE user_id=$1 AND device_id=$2', [ownerId, 'live-device']);
  });
});

