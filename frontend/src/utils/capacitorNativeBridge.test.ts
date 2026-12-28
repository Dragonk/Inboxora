import 'global-jsdom/register';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { installCapacitorNativeBridge } from './capacitorNativeBridge.ts';

const script = readFileSync(
  new URL('../../packages/android/app/src/main/assets/native-bridge-compat.js', import.meta.url),
  'utf8',
);

interface BridgeRequest {
  id: string;
  method: string;
  args: Record<string, unknown>;
}

function createBridge(responder: (request: BridgeRequest) => Record<string, unknown>) {
  const requests: BridgeRequest[] = [];
  const bridge = {
    onmessage: undefined as ((event: { data: string }) => void) | undefined,
    postMessage(text: string) {
      const request = JSON.parse(text) as BridgeRequest;
      requests.push(request);
      const response = responder(request);
      bridge.onmessage?.({ data: JSON.stringify({ id: request.id, ...response }) });
    },
  };
  return { bridge, requests };
}

function runCompatScript(bridge: ReturnType<typeof createBridge>['bridge'] | null) {
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  let intervalCallback: (() => void) | null = null;
  let intervalCleared = false;
  const timers = new Map<number, () => void>();
  let nextTimer = 1;
  const target: Record<string, unknown> = {
    Capacitor: undefined,
    InboxoraAndroid: bridge ?? undefined,
    addEventListener(name: string, listener: (event: unknown) => void) {
      listeners.set(name, [...(listeners.get(name) || []), listener]);
    },
    removeEventListener(name: string, listener: (event: unknown) => void) {
      listeners.set(name, (listeners.get(name) || []).filter(entry => entry !== listener));
    },
    dispatchEvent(event: { type: string; detail?: unknown }) {
      for (const listener of listeners.get(event.type) || []) listener(event);
      return true;
    },
    setTimeout(callback: () => void) {
      const id = nextTimer++;
      timers.set(id, callback);
      return id;
    },
    clearTimeout(id: number) {
      timers.delete(id);
    },
    setInterval(callback: () => void) {
      intervalCallback = callback;
      return 1;
    },
    clearInterval() {
      intervalCleared = true;
    },
    btoa: (value: string) => Buffer.from(value, 'binary').toString('base64'),
  };
  target.window = target;
  target.document = {
    createEvent: () => ({ initCustomEvent() {}, initEvent() {} }),
  };
  target.CustomEvent = class CustomEvent {
    type: string;
    detail: unknown;
    constructor(type: string, init?: { detail?: unknown }) {
      this.type = type;
      this.detail = init?.detail;
    }
  };
  const events: string[] = [];
  const originalDispatch = target.dispatchEvent as (event: { type: string; detail?: unknown }) => boolean;
  target.dispatchEvent = (event: { type: string; detail?: unknown }) => {
    events.push(event.type);
    return originalDispatch(event);
  };
  runInNewContext(script, target);
  return {
    target,
    listeners,
    events,
    tickInterval() {
      intervalCallback?.();
      return intervalCleared;
    },
  };
}

test('document-start compat script installs the full native API and resolves native requests', async () => {
  const { bridge, requests } = createBridge(request => {
    if (request.method === 'getHost') return { result: { host: 'https://mail.example.test' } };
    if (request.method === 'getLanguage') return { result: { language: 'pl' } };
    if (request.method === 'downloadAttachment') return { result: { queued: true } };
    if (request.method === 'saveAttachmentBegin') return { error: 'No write access' };
    return { result: {} };
  });
  const { target } = runCompatScript(bridge);
  const native = target.inboxoraNative as Record<string, unknown> & {
    platform: string;
    __compat: boolean;
    getHost(): Promise<string | null>;
    getLanguage(): Promise<unknown>;
    attachments: {
      download(url: string, filename?: string): Promise<{ queued?: boolean } | null>;
      saveBlob(blob: unknown, filename: string): Promise<unknown>;
    };
  };
  const capacitor = target.Capacitor as { isNativePlatform(): boolean; getPlatform(): string };

  assert.equal(target.__inboxoraNativeCompat, true);
  assert.equal(native.platform, 'android');
  assert.equal(native.__compat, true);
  assert.equal(capacitor.isNativePlatform(), true);
  assert.equal(capacitor.getPlatform(), 'android');

  for (const path of [
    'getLanguage', 'setLanguage', 'getHost', 'saveHost', 'resetHost',
    'session.setReady', 'badges.setUnreadCount',
    'attachments.download', 'attachments.saveBlob',
    'updates.check', 'updates.installDownloaded', 'updates.installAuto', 'updates.openDownload', 'updates.onStatus',
    'notifications.checkPermission', 'notifications.requestPermission', 'notifications.openSettings',
    'notifications.showNewMail', 'notifications.getStatus', 'notifications.register', 'notifications.clear',
    'notifications.openLiveChannelSettings', 'notifications.cancelMessageNotifications', 'notifications.syncReminders',
    'notifications.getReminderStatus', 'notifications.requestExactAlarmPermission',
    'notifications.requestIgnoreBatteryOptimizations',
    'actions.getPending', 'actions.getPendingOpenMessage', 'actions.ackPendingOpenMessage', 'actions.ack', 'actions.onAction',
  ]) {
    const value = path.split('.').reduce<unknown>((owner, key) => (owner as Record<string, unknown>)[key], native);
    assert.equal(typeof value, 'function', `${path} must be exposed by the compat bridge`);
  }

  assert.equal(await native.getHost(), 'https://mail.example.test');
  assert.deepEqual(requests[0], { id: requests[0].id, method: 'getHost', args: {} });
  const language = await native.getLanguage() as { language?: string } | null;
  assert.equal(language?.language, 'pl');

  const download = await native.attachments.download('/api/mail/messages/1/attachments/0', 'report.pdf');
  assert.equal(download?.queued, true);
  assert.equal(requests.at(-1)?.method, 'downloadAttachment');
  assert.deepEqual(requests.at(-1)?.args, { url: '/api/mail/messages/1/attachments/0', filename: 'report.pdf' });

  const blob = {
    type: 'text/plain',
    size: 1,
    async arrayBuffer() { return new Uint8Array([65]).buffer; },
  };
  await assert.rejects(native.attachments.saveBlob(blob, 'note.txt'), /No write access/);

  const beforeReadFailure = requests.length;
  const unreadable = {
    type: 'text/plain',
    size: 1,
    async arrayBuffer() { throw new Error('blob read failed'); },
  };
  await assert.rejects(native.attachments.saveBlob(unreadable, 'broken.txt'), /blob read failed/);
  assert.equal(requests.slice(beforeReadFailure).some(request => request.method === 'saveAttachmentBegin'), false);
});

test('document-start compat script waits for a late InboxoraAndroid bridge and queues early calls', async () => {
  const { target, tickInterval, events } = runCompatScript(null);
  const native = target.inboxoraNative as { getHost(): Promise<string | null> };
  assert.equal(events.includes('inboxora:native-bridge-ready'), false);
  // Called before the native listener exists: it must wait instead of dropping the call.
  const pendingHost = native.getHost();

  const { bridge, requests } = createBridge(request => {
    if (request.method === 'getHost') return { result: { host: 'https://late.example.test' } };
    return { result: {} };
  });
  target.InboxoraAndroid = bridge;
  // Simulate the native WebView listener appearing after document-start.
  tickInterval();
  assert.equal(typeof bridge.onmessage, 'function');
  assert.equal(await pendingHost, 'https://late.example.test');
  assert.equal(requests[0].method, 'getHost');
  assert.equal(events.includes('inboxora:native-bridge-ready'), true);
});

test('Capacitor bridge install retries after an unavailable attempt and accepts the compat bridge', async context => {
  const globalWindow = window as unknown as Record<string, unknown>;
  for (const key of ['__inboxoraNativeCompat', 'inboxoraNative', 'Capacitor']) {
    Reflect.deleteProperty(globalWindow, key);
  }
  assert.equal(await installCapacitorNativeBridge(), false);

  const dispatched = context.mock.method(window, 'dispatchEvent', () => true);
  try {
    const compatNative = { platform: 'android', __compat: true };
    globalWindow.__inboxoraNativeCompat = true;
    globalWindow.inboxoraNative = compatNative;
    assert.equal(await installCapacitorNativeBridge(), true);
    assert.equal(globalWindow.inboxoraNative, compatNative);
    assert.equal(dispatched.mock.callCount(), 1);
    const readyEvent = dispatched.mock.calls[0].arguments[0] as { type?: string } | undefined;
    assert.equal(readyEvent?.type, 'inboxora:native-bridge-ready');
    assert.equal(await installCapacitorNativeBridge(), true);
    assert.equal(dispatched.mock.callCount(), 1);
  } finally {
    for (const key of ['__inboxoraNativeCompat', 'inboxoraNative', 'Capacitor']) {
      Reflect.deleteProperty(globalWindow, key);
    }
  }
});
