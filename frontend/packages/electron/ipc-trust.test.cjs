const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const MAIN_PATH = path.join(__dirname, 'main.cjs');
const HOST = 'https://mail.example.com';
const SETUP_PAGE_URL = pathToFileURL(path.join(__dirname, '..', 'native-shell', 'index.html')).toString();
const SETUP_FRAME = { origin: 'file://', url: SETUP_PAGE_URL };
const IDP_FRAME = { origin: 'https://idp.example.test', url: 'https://idp.example.test/login' };
const SETUP_OR_APP_CHANNELS = new Set([
  'inboxora:language:get',
  'inboxora:getHost',
  'inboxora:saveHost',
  'inboxora:resetHost',
]);

// Loads the real main.cjs with a stubbed Electron runtime so the registered IPC
// callbacks can be driven directly. The appended accessor only exposes the
// module-scoped window to the test; main.cjs itself is unchanged.
function loadMainProcess() {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'inboxora-ipc-trust-'));
  fs.writeFileSync(path.join(userData, 'inboxora-host.json'), JSON.stringify({ host: HOST, language: 'en' }));

  const handlers = new Map();
  const listeners = new Map();
  const mainFrame = { origin: HOST, url: `${HOST}/inbox` };
  const webContents = { mainFrame, isDestroyed: () => false };
  const mainWindow = {
    webContents,
    isDestroyed: () => false,
    loadFile() {},
    setTitleBarOverlay() {},
  };
  const app = {
    setName() {},
    setAppUserModelId() {},
    requestSingleInstanceLock: () => false,
    quit() {},
    on() {},
    getPath: (name) => (name === 'userData' ? userData : os.tmpdir()),
  };
  const electron = {
    app,
    ipcMain: {
      handle: (channel, handler) => handlers.set(channel, handler),
      on: (channel, listener) => listeners.set(channel, listener),
    },
    BrowserWindow: class {},
    Menu: { setApplicationMenu() {}, buildFromTemplate: () => ({}) },
    Tray: class {},
    nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
    shell: { openExternal() {}, showItemInFolder() {} },
    dialog: { showMessageBox: async () => ({ response: 1 }) },
    Notification: class { static isSupported() { return true; } },
    session: {},
    clipboard: { writeText() {} },
  };

  const originalLoad = Module._load;
  Module._load = function load(request, parent, isMain) {
    if (request === 'electron') return electron;
    return originalLoad.call(this, request, parent, isMain);
  };

  const mainModule = new Module(MAIN_PATH, module);
  mainModule.filename = MAIN_PATH;
  mainModule.paths = Module._nodeModulePaths(path.dirname(MAIN_PATH));

  const source = `${fs.readFileSync(MAIN_PATH, 'utf8')}
module.exports.__test = {
  setMainWindow: (value) => { mainWindow = value; },
};
`;
  try {
    mainModule._compile(source, MAIN_PATH);
  } finally {
    Module._load = originalLoad;
  }
  mainModule.exports.__test.setMainWindow(mainWindow);

  return {
    handlers,
    listeners,
    userData,
    // The main frame keeps its identity across documents; only its URL/origin
    // changes. Subframes and foreign windows are different frame objects.
    event(document = { origin: HOST, url: `${HOST}/inbox` }) {
      mainFrame.origin = document.origin;
      mainFrame.url = document.url;
      return { sender: webContents, senderFrame: mainFrame };
    },
    subframeEvent() {
      return { sender: webContents, senderFrame: { origin: HOST, url: `${HOST}/embedded` } };
    },
    foreignEvent() {
      const foreignWebContents = { mainFrame: { origin: HOST, url: HOST }, isDestroyed: () => false };
      return { sender: foreignWebContents, senderFrame: foreignWebContents.mainFrame };
    },
    cleanup() {
      fs.rmSync(userData, { recursive: true, force: true });
    },
  };
}

async function assertUntrusted(handler, event, args, label) {
  try {
    await handler(event, ...args);
  } catch (error) {
    assert.match(String(error?.message || ''), /Untrusted IPC sender/, label);
    return;
  }
  assert.fail(`${label}: expected the sender to be rejected`);
}

// Events are built lazily: the main frame is one object whose URL/origin is
// swapped per document, so eager construction would alias every main-frame case
// to the last document.
function untrustedEvents(proc, { includeSetup = false } = {}) {
  const events = [];
  if (includeSetup) events.push(['setup page', () => proc.event(SETUP_FRAME)]);
  events.push(['IdP document', () => proc.event(IDP_FRAME)]);
  events.push(['subframe', () => proc.subframeEvent()]);
  events.push(['foreign window', () => proc.foreignEvent()]);
  return events;
}

test('the preload bridge is offered only to the app and bundled setup pages', () => {
  const proc = loadMainProcess();
  try {
    const bridge = proc.listeners.get('inboxora:bridge:trusted');
    assert.equal(typeof bridge, 'function');
    const query = (event) => {
      const message = { ...event, returnValue: undefined };
      bridge(message);
      return message.returnValue;
    };

    assert.equal(query(proc.event()), true);
    assert.equal(query(proc.event(SETUP_FRAME)), true);
    assert.equal(query(proc.event(IDP_FRAME)), false);
    assert.equal(query(proc.subframeEvent()), false);
    assert.equal(query(proc.foreignEvent()), false);
  } finally {
    proc.cleanup();
  }
});

test('host and locale setup channels accept the app and setup pages only', async () => {
  const proc = loadMainProcess();
  try {
    for (const channel of ['inboxora:language:get', 'inboxora:getHost', 'inboxora:saveHost']) {
      const handler = proc.handlers.get(channel);
      const args = channel === 'inboxora:saveHost' ? [HOST] : [];

      assert.ok(await handler(proc.event(), ...args) !== undefined, `${channel} must accept the app`);
      assert.ok(await handler(proc.event(SETUP_FRAME), ...args) !== undefined, `${channel} must accept setup`);
      for (const [name, makeEvent] of untrustedEvents(proc)) {
        await assertUntrusted(handler, makeEvent(), args, `${channel} (${name})`);
      }
    }
  } finally {
    proc.cleanup();
  }
});

test('resetHost is limited to the app and setup pages', async () => {
  const proc = loadMainProcess();
  try {
    const handler = proc.handlers.get('inboxora:resetHost');
    for (const [name, makeEvent] of untrustedEvents(proc)) {
      await assertUntrusted(handler, makeEvent(), [], `inboxora:resetHost (${name})`);
      const config = JSON.parse(fs.readFileSync(path.join(proc.userData, 'inboxora-host.json'), 'utf8'));
      assert.equal(config.host, HOST, `inboxora:resetHost must keep the host for ${name}`);
    }

    await handler(proc.event());
    const config = JSON.parse(fs.readFileSync(path.join(proc.userData, 'inboxora-host.json'), 'utf8'));
    assert.equal(config.host, undefined);

    // Without a configured host only the bundled setup page can configure one.
    assert.equal(await proc.handlers.get('inboxora:saveHost')(proc.event(SETUP_FRAME), HOST), HOST);
  } finally {
    proc.cleanup();
  }
});

test('app-only channels reject setup pages, IdP documents, subframes and foreign windows', async () => {
  const proc = loadMainProcess();
  try {
    const appOnly = [...proc.handlers.keys()].filter((channel) => !SETUP_OR_APP_CHANNELS.has(channel));
    assert.ok(appOnly.length > 10);

    for (const channel of appOnly) {
      const handler = proc.handlers.get(channel);
      for (const [name, makeEvent] of untrustedEvents(proc, { includeSetup: true })) {
        await assertUntrusted(handler, makeEvent(), [], `${channel} (${name})`);
      }
    }
  } finally {
    proc.cleanup();
  }
});

test('app-only channels accept the trusted app document', async () => {
  const proc = loadMainProcess();
  try {
    // Channels with external side effects (updates:check, notifications, mailto)
    // are covered by the rejection test above; these calls prove the app sender
    // passes the guard for the remaining handlers.
    const calls = [
      ['inboxora:language:get', []],
      ['inboxora:language:set', ['en']],
      ['inboxora:getHost', []],
      ['inboxora:titlebar:set-theme', [{ color: '#101113', symbolColor: '#f4f5f7' }]],
      ['inboxora:updates:install-downloaded', []],
      ['inboxora:updates:install-auto', []],
      ['inboxora:updates:copy-install-command-and-quit', [{}]],
      ['inboxora:updates:open-download', []],
      ['inboxora:native-actions:pending', []],
      ['inboxora:native-actions:ack', ['missing']],
    ];

    for (const [channel, args] of calls) {
      await proc.handlers.get(channel)(proc.event(), ...args);
    }
    assert.equal(proc.handlers.get('inboxora:getHost')(proc.event()), HOST);
  } finally {
    proc.cleanup();
  }
});
