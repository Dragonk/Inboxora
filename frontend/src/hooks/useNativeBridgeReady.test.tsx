import 'global-jsdom/register';
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';

const { cleanup, render, waitFor } = await import('@testing-library/react');
const { useNativeBridgeReady } = await import('./useNativeBridgeReady.ts');

function Probe() {
  return <span data-testid="bridge">{String(useNativeBridgeReady())}</span>;
}

afterEach(() => {
  cleanup();
  delete window.inboxoraNative;
  Reflect.deleteProperty(window, '__inboxoraNativeCompat');
});

test('native bridge state becomes true when the bridge-ready event arrives after mount', async () => {
  const view = render(<Probe />);
  assert.equal(view.getByTestId('bridge').textContent, 'false');

  window.__inboxoraNativeCompat = true;
  window.inboxoraNative = { platform: 'android', __compat: true };
  window.dispatchEvent(new window.Event('inboxora:native-bridge-ready'));

  await waitFor(() => assert.equal(view.getByTestId('bridge').textContent, 'true'));
});

test('native bridge state starts true when a preload bridge is already present', () => {
  window.inboxoraNative = { platform: 'electron' };
  const view = render(<Probe />);
  assert.equal(view.getByTestId('bridge').textContent, 'true');
});
