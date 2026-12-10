import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.json')) {
      return { format: 'module', source: `export default ${readFileSync(new URL(url), 'utf8')}`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

let customSoundReads = 0;
const values: Record<string, string> = { mailflow_custom_sound: 'data:audio/wav;base64,AAAA' };
Reflect.set(globalThis, 'localStorage', {
  getItem: (key: string) => {
    if (key === 'mailflow_custom_sound') customSoundReads += 1;
    return values[key] ?? null;
  },
  setItem: (key: string, value: string) => { values[key] = value; },
  removeItem: (key: string) => { delete values[key]; },
});

const { useStore } = await import('./index.ts');

test('the custom notification sound is read lazily, once', () => {
  assert.equal(customSoundReads, 0);
  assert.equal(useStore.getState().customSoundDataUrl, null);

  assert.equal(useStore.getState().ensureCustomSoundLoaded(), 'data:audio/wav;base64,AAAA');
  assert.equal(customSoundReads, 1);
  assert.equal(useStore.getState().customSoundDataUrl, 'data:audio/wav;base64,AAAA');

  useStore.getState().ensureCustomSoundLoaded();
  assert.equal(customSoundReads, 1);

  useStore.getState().setCustomSoundDataUrl('data:audio/wav;base64,BBBB');
  assert.equal(values.mailflow_custom_sound, 'data:audio/wav;base64,BBBB');
  assert.equal(useStore.getState().customSoundDataUrl, 'data:audio/wav;base64,BBBB');
});
