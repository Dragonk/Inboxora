import assert from 'node:assert/strict';
import test from 'node:test';
import { dismissMessageNotifications } from './nativeNotificationDismiss.ts';

function withNativeBridge(run: (calls: string[][]) => void) {
  const calls: string[][] = [];
  Reflect.set(globalThis, 'window', {
    inboxoraNative: {
      notifications: {
        cancelMessageNotifications: async (ids: string[]) => { calls.push(ids); return {}; },
      },
    },
  });
  try {
    run(calls);
  } finally {
    Reflect.deleteProperty(globalThis, 'window');
  }
}

test('forwards deduplicated message ids to the native canceller', () => {
  withNativeBridge(calls => {
    dismissMessageNotifications(['a', null, 'a', '', 'b', undefined]);
    assert.deepEqual(calls, [['a', 'b']]);
  });
});

test('does nothing for empty ids or without a native bridge', () => {
  withNativeBridge(calls => {
    dismissMessageNotifications([]);
    dismissMessageNotifications([null, undefined, '']);
    assert.deepEqual(calls, []);
  });
  assert.doesNotThrow(() => dismissMessageNotifications(['a']));
});
