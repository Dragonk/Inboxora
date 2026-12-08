import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import type webPush from 'web-push';
import type { query as dbQuery } from './db.js';
import type { setTimeout as timerDelay } from 'node:timers/promises';

type SendNotification = (...args: Parameters<typeof webPush.sendNotification>) => Promise<{ statusCode: number }>;
type ResolveForConnection = (hostname: unknown, options?: { allowPrivate?: boolean }) => Promise<{ host: string; servername: string | null }>;

const { sendNotification, query, delay, resolveForConnection } = vi.hoisted(() => ({
  sendNotification: vi.fn<SendNotification>(),
  query: vi.fn<typeof dbQuery>(),
  delay: vi.fn<typeof timerDelay>(),
  resolveForConnection: vi.fn<ResolveForConnection>(),
}));
vi.mock('web-push', () => ({ default: { setVapidDetails: vi.fn(), sendNotification } }));
vi.mock('./db.js', () => ({ query }));
vi.mock('./hostValidation.js', () => ({ resolveForConnection }));
vi.mock('node:timers/promises', () => ({ setTimeout: delay }));
beforeEach(() => {
  vi.resetModules(); vi.stubEnv('VAPID_PUBLIC_KEY', 'synthetic'); vi.stubEnv('VAPID_PRIVATE_KEY', 'synthetic');
  query.mockReset().mockResolvedValue({ rows: [{ id: 'device', endpoint: 'https://push.example.test/token', p256dh: 'test', auth: 'test' }] });
  sendNotification.mockReset().mockResolvedValue({ statusCode: 201 }); delay.mockReset().mockResolvedValue(undefined);
  resolveForConnection.mockReset().mockResolvedValue({ host: '203.0.113.10', servername: 'push.example.test' });
});
afterEach(() => vi.unstubAllEnvs());
it('requests prompt delivery and retries a temporary push provider failure', async () => {
  sendNotification.mockRejectedValueOnce({ statusCode: 503, headers: { 'retry-after': '2' } });
  const { sendPushToUser } = vi.mocked(await import('./pushNotifications.js'));
  await sendPushToUser('user', { title: 'Synthetic message' });
  expect(sendNotification).toHaveBeenCalledTimes(2);
  expect(sendNotification.mock.calls[0][2]).toEqual({ TTL: 86400, urgency: 'high', timeout: 10000 });
  expect(delay).toHaveBeenCalledWith(2000);
});
it('removes expired endpoints without retrying or blocking another device', async () => {
  query.mockResolvedValueOnce({ rows: [{ id: 'old', endpoint: 'https://push.example.test/old' }, { id: 'new', endpoint: 'https://push.example.test/new' }] });
  sendNotification.mockRejectedValueOnce({ statusCode: 410 });
  const { sendPushToUser } = vi.mocked(await import('./pushNotifications.js'));
  await sendPushToUser('user', { title: 'Synthetic message' });
  expect(sendNotification).toHaveBeenCalledTimes(2);
  expect(query).toHaveBeenLastCalledWith('DELETE FROM push_subscriptions WHERE id = ANY($1)', [['old']]);
  expect(delay).not.toHaveBeenCalled();
});
it('bounds retry attempts on a persistent network failure', async () => {
  sendNotification.mockRejectedValue(new Error('Network failure'));
  const { sendPushToUser } = vi.mocked(await import('./pushNotifications.js'));
  await sendPushToUser('user', { title: 'Synthetic message' });
  expect(sendNotification).toHaveBeenCalledTimes(3);
});
it('revalidates the stored endpoint before sending and skips a private target', async () => {
  resolveForConnection.mockRejectedValue(new Error('Host resolves to a private or reserved IP address'));
  const { sendPushToUser } = vi.mocked(await import('./pushNotifications.js'));
  await sendPushToUser('user', { title: 'Synthetic message' });
  expect(resolveForConnection).toHaveBeenCalledWith('push.example.test');
  expect(sendNotification).not.toHaveBeenCalled();
});
it('skips an endpoint whose DNS no longer resolves instead of sending unpinned', async () => {
  resolveForConnection.mockRejectedValue(new Error('Host did not resolve to any address'));
  const { sendPushToUser } = vi.mocked(await import('./pushNotifications.js'));
  await sendPushToUser('user', { title: 'Synthetic message' });
  expect(sendNotification).not.toHaveBeenCalled();
});
it('refuses a stored non-HTTPS endpoint at send time', async () => {
  query.mockResolvedValueOnce({ rows: [{ id: 'device', endpoint: 'http://push.example.test/token', p256dh: 'test', auth: 'test' }] });
  const { sendPushToUser } = vi.mocked(await import('./pushNotifications.js'));
  await sendPushToUser('user', { title: 'Synthetic message' });
  expect(resolveForConnection).not.toHaveBeenCalled();
  expect(sendNotification).not.toHaveBeenCalled();
});
