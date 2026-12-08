import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.json')) {
      return {
        format: 'module',
        source: `export default ${readFileSync(new URL(url), 'utf8')}`,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

Reflect.set(globalThis, 'localStorage', (() => {
  let values: Record<string, string> = { mailflow_theme: 'dark' };
  return {
    getItem: (key: string) => values[key] ?? null,
    setItem: (key: string, value: unknown) => { values[key] = String(value); },
    removeItem: (key: string) => { delete values[key]; },
    clear: () => { values = {}; },
  };
})());

const { api } = await import('../utils/api.ts');
const { useStore } = await import('./index.ts');
const originalGetPreferences = api.getPreferences;
const originalSavePreferences = api.savePreferences;

function deferred(): { promise: Promise<unknown>; resolve: (value: unknown) => void; reject: (reason?: unknown) => void } {
  let resolve: (value: unknown) => void = () => {};
  let reject: (reason?: unknown) => void = () => {};
  const promise = new Promise<unknown>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe('preference hydration ownership', () => {
  beforeEach(() => {
    useStore.getState().setUser(null);
    useStore.getState().setUser({ id: 'preferences-owner' });
    useStore.setState({
      threadedView: false,
      plaintextEmail: false,
      hiddenFolders: {},
      aiActions: [],
    });
    api.savePreferences = async () => ({});
  });

  afterEach(() => {
    useStore.getState().setUser(null);
    api.getPreferences = originalGetPreferences;
    api.savePreferences = originalSavePreferences;
  });

  it('keeps a preference changed while the hydration GET is in flight', async () => {
    const load = deferred();
    api.getPreferences = () => load.promise;
    const hydrating = useStore.getState().loadPreferences();

    useStore.getState().setThreadedView(true);

    // The response was produced before the change, so it carries the old value.
    load.resolve({ threadedView: false, plaintextEmail: true, aiActions: [] });
    await hydrating;

    assert.equal(useStore.getState().threadedView, true);
    // Untouched preferences from the same response still hydrate.
    assert.equal(useStore.getState().plaintextEmail, true);
  });

  it('keeps a directly saved preference changed while the hydration GET is in flight', async () => {
    const load = deferred();
    api.getPreferences = () => load.promise;
    const hydrating = useStore.getState().loadPreferences();

    useStore.getState().setHiddenFolders({ 'account-1': ['Archive'] });

    load.resolve({ hiddenFolders: { 'account-1': ['Trash'] }, aiActions: [] });
    await hydrating;

    assert.deepEqual(useStore.getState().hiddenFolders, { 'account-1': ['Archive'] });
  });

  it('does not seed default AI actions over a local change', async () => {
    const load = deferred();
    api.getPreferences = () => load.promise;
    const hydrating = useStore.getState().loadPreferences();
    const customActions = [{ id: 'custom', label: 'Custom', prompt: 'Summarise' }];

    useStore.getState().setAiActions(customActions);

    load.resolve({});
    await hydrating;

    assert.deepEqual(useStore.getState().aiActions, customActions);
  });
});
