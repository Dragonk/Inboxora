import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

const compose = readFileSync(new URL('./ComposeModal.tsx', import.meta.url), 'utf8');
const mailApp = readFileSync(new URL('./MailApp.tsx', import.meta.url), 'utf8');

test('each compose session remounts the composer instead of reusing frozen editor state', () => {
  assert.match(mailApp, /<ComposeModal key=\{composeSessionId\} \/>/);
  assert.match(compose, /pendingComposeData/);
  assert.match(compose, /activatePendingCompose\(\)/);
});

test('a dirty draft is resolved before the queued compose is activated', () => {
  const dirtyCheck = compose.indexOf('if (!isDirtyRef.current())');
  const activation = compose.indexOf('activatePendingCompose()', dirtyCheck);

  assert.ok(dirtyCheck >= 0, 'the pending compose waits for a dirty check');
  assert.ok(activation > dirtyCheck, 'activation happens only for a pristine editor');
  assert.match(compose, /if \(isMobile\) setShowDiscardSheet\(true\); else setShowCloseDialog\(true\);/);
});

test('keeping the current draft cancels the queued compose on both layouts', () => {
  assert.match(compose, /setShowCloseDialog\(false\); if \(pendingComposeData\) cancelPendingCompose\(\);/);
  assert.match(compose, /setShowDiscardSheet\(false\); if \(pendingComposeData\) cancelPendingCompose\(\);/);
});
