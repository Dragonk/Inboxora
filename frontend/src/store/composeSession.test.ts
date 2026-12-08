import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

registerHooks({ load(url, context, nextLoad) {
  if (url.endsWith('.json')) return { format: 'module', source: `export default ${readFileSync(new URL(url), 'utf8')}`, shortCircuit: true };
  return nextLoad(url, context);
} });

const storage = new Map<string, string>();
Reflect.set(globalThis, 'localStorage', {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => { storage.set(key, String(value)); },
  removeItem: (key: string) => { storage.delete(key); },
});

const { useStore } = await import('./index.ts');

function reset() {
  storage.clear();
  useStore.setState({ composing: false, composeData: null, pendingComposeData: null, composeSessionId: 0 });
}

test('a second compose request waits instead of replacing the mounted editor', () => {
  reset();
  const first = { subject: 'first' };
  useStore.getState().openCompose(first);
  const session = useStore.getState().composeSessionId;

  useStore.getState().openCompose({ subject: 'second' });

  assert.equal(useStore.getState().composing, true);
  assert.equal(useStore.getState().composeData, first);
  assert.deepEqual(useStore.getState().pendingComposeData, { subject: 'second' });
  assert.equal(useStore.getState().composeSessionId, session, 'the live editor is not remounted underneath itself');
});

test('the latest queued intent wins and activation starts a fresh compose session', () => {
  reset();
  useStore.getState().openCompose({ subject: 'first' });
  const session = useStore.getState().composeSessionId;
  useStore.getState().openCompose({ subject: 'second' });
  useStore.getState().openCompose({ subject: 'third' });

  useStore.getState().activatePendingCompose();

  assert.deepEqual(useStore.getState().composeData, { subject: 'third' });
  assert.equal(useStore.getState().pendingComposeData, null);
  assert.equal(useStore.getState().composeSessionId, session + 1);
});

test('closing the active draft opens the queued compose instead of dropping it', () => {
  reset();
  useStore.getState().openCompose({ subject: 'first' });
  useStore.getState().openCompose({ subject: 'second' });
  const session = useStore.getState().composeSessionId;

  useStore.getState().closeCompose();

  assert.equal(useStore.getState().composing, true);
  assert.deepEqual(useStore.getState().composeData, { subject: 'second' });
  assert.equal(useStore.getState().pendingComposeData, null);
  assert.equal(useStore.getState().composeSessionId, session + 1);
});

test('closing without a queued compose clears the composer', () => {
  reset();
  useStore.getState().openCompose({ subject: 'only' });

  useStore.getState().closeCompose();

  assert.equal(useStore.getState().composing, false);
  assert.equal(useStore.getState().composeData, null);
  assert.equal(useStore.getState().pendingComposeData, null);
});

test('the same compose payload is a no-op while it is already active', () => {
  reset();
  const draft = { subject: 'same' };
  useStore.getState().openCompose(draft);

  useStore.getState().openCompose(draft);

  assert.equal(useStore.getState().pendingComposeData, null);
});

test('keeping the current draft cancels the queued compose', () => {
  reset();
  useStore.getState().openCompose({ subject: 'first' });
  useStore.getState().openCompose({ subject: 'second' });

  useStore.getState().cancelPendingCompose();

  assert.equal(useStore.getState().pendingComposeData, null);
  assert.deepEqual(useStore.getState().composeData, { subject: 'first' });
});

test('an identity change clears a queued compose request', () => {
  reset();
  useStore.setState({ user: { id: 'user-a' }, composing: true, composeData: { subject: 'first' }, pendingComposeData: { subject: 'second' } });

  useStore.getState().setUser({ id: 'user-b' });

  assert.equal(useStore.getState().composing, false);
  assert.equal(useStore.getState().composeData, null);
  assert.equal(useStore.getState().pendingComposeData, null);
});
