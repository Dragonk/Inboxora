import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import type { ReactTestRenderer } from 'react-test-renderer';

let matches = false;
let matchMediaCalls = 0;
let mediaAdds = 0;
let mediaRemoves = 0;
let timerCalls = 0;
const changeHandlers = new Set<() => void>();
const media = {
  get matches() { return matches; },
  addEventListener(type: string, handler: () => void) {
    if (type === 'change') { mediaAdds += 1; changeHandlers.add(handler); }
  },
  removeEventListener(type: string, handler: () => void) {
    if (type === 'change') { mediaRemoves += 1; changeHandlers.delete(handler); }
  },
};
Reflect.set(globalThis, 'window', {
  matchMedia: () => { matchMediaCalls += 1; return media; },
  setTimeout: (callback: () => void, ms: number) => { timerCalls += 1; return setTimeout(callback, ms); },
  clearTimeout: (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle),
});
Reflect.set(globalThis, 'document', { documentElement: {} });
let observers = 0;
let disconnects = 0;
Reflect.set(globalThis, 'ResizeObserver', class {
  constructor(public callback: () => void) { observers += 1; }
  observe() {}
  disconnect() { disconnects += 1; }
});

const { useMobile } = await import('./useMobile.ts');
const { act, create } = await import('react-test-renderer');

function Consumer({ label }: { label: string }) {
  const mobile = useMobile();
  return <span data-label={label}>{String(mobile)}</span>;
}

let tree: ReactTestRenderer | undefined;
afterEach(() => { if (tree) act(() => tree?.unmount()); tree = undefined; });

test('two useMobile consumers share one matchMedia listener, observer and timer', () => {
  act(() => { tree = create(<><Consumer label="a" /><Consumer label="b" /></>); });
  assert.equal(matchMediaCalls, 1);
  assert.equal(mediaAdds, 1);
  assert.equal(observers, 1);
  assert.equal(timerCalls, 1);

  const values = () => tree!.root.findAllByType('span').map(node => node.children[0]);
  assert.deepEqual(values(), ['false', 'false']);

  act(() => {
    matches = true;
    for (const handler of changeHandlers) handler();
  });
  assert.deepEqual(values(), ['true', 'true']);

  act(() => tree!.unmount());
  tree = undefined;
  assert.equal(mediaRemoves, 1);
  assert.equal(disconnects, 1);
});
