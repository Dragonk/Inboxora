import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const composePath = new URL('./ComposeModal.tsx', import.meta.url);
const adminPath = new URL('./AdminPanel.tsx', import.meta.url);
const mailAppPath = new URL('./MailApp.tsx', import.meta.url);

test('compose exposes an opt-in per-account catch-all From input and sends its address', async () => {
  const source = await readFile(composePath, 'utf8');
  assert.match(source, /allowedCatchAllDomains/);
  assert.match(source, /validateCatchAllSenderAddress/);
  assert.match(source, /const showCustomFrom = fromCatchAllDomains\.length > 0/);
  assert.match(source, /data-testid="compose-from-custom"/);
  assert.match(source, /data-testid="compose-from-error"/);
  assert.match(source, /aria-invalid=\{Boolean\(customFromError\)\}/);
  assert.match(source, /if \(customFromError && !frozenQueueRef\.current\) return;/);
  const replayBranch = source.indexOf('if (autosaveReceiptRef.current) {');
  const liveValidation = source.indexOf('if (customFromError) return;');
  const snapshot = source.indexOf('const draftSnapshot = {');
  assert.ok(replayBranch >= 0 && liveValidation > replayBranch && snapshot > liveValidation);
  assert.match(source, /fromAddress: resolvedFromAddress/);
  assert.match(source, /if \(val\.startsWith\('catchall:'\)\)/);
  assert.match(source, /const end = val\.lastIndexOf\(':'\);/);
  assert.match(source, /composeData\?\.fromAddress/);
});

test('account settings validate and persist catch-all domains only when enabled', async () => {
  const source = await readFile(adminPath, 'utf8');
  assert.match(source, /parseCatchAllDomainsInput/);
  assert.match(source, /const \[catchAllEnabled, setCatchAllEnabled\] = useState\(\(\) => \(initial\?\.catch_all_domains \?\? \[\]\)\.length > 0\)/);
  assert.match(source, /data-testid="account-catch-all-enabled"/);
  assert.match(source, /data-testid="account-catch-all-domains"/);
  assert.match(source, /if \(catchAllEnabled\) \{/);
  assert.match(source, /if \('error' in parsed \|\| !parsed\.domains\.length\)/);
  assert.match(source, /catch_all_domains: catchAllDomainsValue/);
  assert.match(source, /catch_all_domains: Array\.isArray\(form\.catch_all_domains\) \? form\.catch_all_domains : \[\]/);
});

test('MailApp tracks native bridge availability after document-start installation', async () => {
  const source = await readFile(mailAppPath, 'utf8');
  assert.match(source, /const \[hasNativeBridge, setHasNativeBridge\] = useState\(\(\) => Boolean\(window\.inboxoraNative \|\| window\.Capacitor\?\.isNativePlatform\?\.\(\)\)\)/);
  assert.match(source, /window\.addEventListener\('inboxora:native-bridge-ready', refreshNativeBridge\)/);
  assert.match(source, /window\.removeEventListener\('inboxora:native-bridge-ready', refreshNativeBridge\)/);
});
