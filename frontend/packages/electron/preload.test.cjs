const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');

const PRELOAD_PATH = require.resolve('./preload.cjs');

function loadPreload({ trusted, syncThrows = false }) {
  const exposed = [];
  const listeners = [];
  const fakeElectron = {
    contextBridge: {
      exposeInMainWorld: (name, api) => exposed.push({ name, api }),
    },
    ipcRenderer: {
      sendSync: (channel) => {
        assert.equal(channel, 'inboxora:bridge:trusted');
        if (syncThrows) throw new Error('main process unavailable');
        return trusted;
      },
      invoke: () => Promise.resolve(),
      on: (channel, listener) => listeners.push({ channel, listener }),
      removeListener: () => {},
    },
  };

  const originalLoad = Module._load;
  Module._load = function load(request, parent, isMain) {
    if (request === 'electron') return fakeElectron;
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    delete require.cache[PRELOAD_PATH];
    require(PRELOAD_PATH);
  } finally {
    Module._load = originalLoad;
    delete require.cache[PRELOAD_PATH];
  }

  return { exposed, listeners };
}

test('exposes the native bridge only to documents the main process trusts', () => {
  const trusted = loadPreload({ trusted: true });
  assert.equal(trusted.exposed.length, 1);
  assert.equal(trusted.exposed[0].name, 'inboxoraNative');
  assert.equal(trusted.exposed[0].api.shell, 'electron');

  const untrusted = loadPreload({ trusted: false });
  assert.deepEqual(untrusted.exposed, []);
  // No bridge also means no native-action listener that could collect pending
  // mailto payloads or notification metadata.
  assert.deepEqual(untrusted.listeners, []);
});

test('fails closed when the trust query cannot be answered', () => {
  const result = loadPreload({ trusted: true, syncThrows: true });
  assert.deepEqual(result.exposed, []);
  assert.deepEqual(result.listeners, []);
});
