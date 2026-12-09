import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const source = readFileSync(new URL('./useWebSocket.ts', import.meta.url), 'utf8');

describe('New-mail notification content contract', () => {
  it('builds a Gmail-style card: sender title, subject plus snippet preview', () => {
    assert.match(source, /title: latest\.fromName \|\| latest\.fromEmail \|\| i18n\.t\('notifications\.newMessage'\),/);
    assert.match(source, /body: \[latest\.subject, latest\.snippet\]\.filter\(Boolean\)\.join\('\\n'\) \|\| i18n\.t\('common\.noSubject'\),/);
  });

  it('keeps the translation function out of the socket lifecycle dependencies', () => {
    // A language change gives a hook-bound `t` a new identity; if it were a
    // dependency of handleMessage/connect, the socket effect would tear down,
    // cancel mail refresh and invalidate in-flight unread counts. The singleton
    // i18n.t is stable.
    assert.doesNotMatch(source, /useTranslation/);
    assert.match(source, /}, \[addNotification, updateAccount, setBackfillProgress\]\);/);
  });
});
