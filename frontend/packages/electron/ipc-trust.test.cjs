const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const mainSource = fs.readFileSync(path.join(__dirname, 'main.cjs'), 'utf8');

// H4 regression guard: a privileged channel that forgets the sender check is
// reachable from the OIDC identity-provider document, which shares the main
// window's webContents and preload.
test('every IPC handler verifies the sending document', () => {
  const registrations = [...mainSource.matchAll(/ipcMain\.handle\('([^']+)'/g)];
  assert.ok(registrations.length > 10, 'expected the Electron IPC handlers to be registered');

  registrations.forEach((match, index) => {
    const start = match.index;
    const end = index + 1 < registrations.length ? registrations[index + 1].index : mainSource.length;
    const body = mainSource.slice(start, end);
    assert.match(
      body,
      /assertTrusted(?:App|SetupOrApp)Sender\(event\)/,
      `${match[1]} must verify its sender`,
    );
  });
});

test('the preload trust query answers from the shared sender classification', () => {
  const start = mainSource.indexOf("ipcMain.on('inboxora:bridge:trusted'");
  assert.ok(start >= 0, 'the bridge trust channel must be registered');

  const nextHandler = mainSource.indexOf('ipcMain.handle(', start);
  const body = mainSource.slice(start, nextHandler === -1 ? mainSource.length : nextHandler);
  assert.match(body, /event\.returnValue = classifyIpcSender\(event\) !== 'untrusted'/);
});
