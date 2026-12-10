import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import type { ReactTestRenderer } from 'react-test-renderer';

const storage = new Map<string, string>();
Reflect.set(globalThis, 'localStorage', {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => { storage.set(key, value); },
  removeItem: (key: string) => { storage.delete(key); },
});
const media = { matches: false, addEventListener() {}, removeEventListener() {} };
Reflect.set(globalThis, 'window', {
  matchMedia: () => media,
  addEventListener() {},
  removeEventListener() {},
  setTimeout,
  clearTimeout,
  history: { state: null, pushState() {}, replaceState() {}, back() {} },
});
Reflect.set(globalThis, 'document', { documentElement: {} });
Reflect.set(globalThis, 'ResizeObserver', class { observe() {} disconnect() {} });

await i18n.use(initReactI18next).init({
  lng: 'en', fallbackLng: 'en', resources: { en: { translation: {} } }, interpolation: { escapeValue: false },
});
const originalT = i18n.t.bind(i18n);
let translationCalls = 0;
i18n.t = ((...args: Parameters<typeof originalT>) => {
  translationCalls += 1;
  return originalT(...args);
}) as typeof i18n.t;

const { default: CommandPalette } = await import('../components/CommandPalette.tsx');
const { act, create } = await import('react-test-renderer');

let tree: ReactTestRenderer | undefined;
afterEach(() => { if (tree) act(() => tree?.unmount()); tree = undefined; });

test('a closed command palette builds no actions and renders nothing', () => {
  act(() => { tree = create(<CommandPalette open={false} onClose={() => {}} />); });
  assert.equal(tree!.toJSON(), null);
  assert.equal(translationCalls, 0);
});

test('an open command palette builds its action list', () => {
  act(() => { tree = create(<CommandPalette open onClose={() => {}} />); });
  assert.ok(translationCalls > 0);
  assert.ok(tree!.toJSON());
});
