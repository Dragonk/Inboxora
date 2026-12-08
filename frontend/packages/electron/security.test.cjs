const assert = require('node:assert/strict');
const test = require('node:test');
const security = require('./security.cjs');

test('normalizes HTTPS hosts to an origin', () => {
  assert.equal(
    security.normalizeHost(' https://Mail.Example.com:8443/inbox?view=all#today '),
    'https://mail.example.com:8443',
  );
});

test('allows cleartext only for localhost, loopback, and RFC 1918 literals', () => {
  for (const host of [
    'http://localhost:3000',
    'http://127.0.0.1',
    'http://10.0.0.8',
    'http://172.16.0.1',
    'http://172.31.255.255',
    'http://192.168.1.20',
    'http://[::1]:8080',
  ]) {
    assert.equal(security.normalizeHost(host), host);
  }
});

test('rejects cleartext public, lookalike, and non-RFC 1918 hosts', () => {
  for (const host of [
    'http://example.com',
    'http://localhost.example.com',
    'http://10.example.com',
    'http://172.32.0.1',
    'http://192.169.0.1',
    'http://169.254.1.1',
  ]) {
    assert.throws(() => security.normalizeHost(host), /Public Inboxora hosts must use https/);
  }
});

test('matches configured hosts by exact origin instead of string prefix', () => {
  assert.equal(security.isSameOrigin('https://mail.example.com', 'https://mail.example.com/inbox'), true);
  assert.equal(security.isSameOrigin('https://mail.example.com', 'https://mail.example.com:443/inbox'), true);
  assert.equal(security.isSameOrigin('https://mail.example.com', 'https://mail.example.com.attacker.test'), false);
  assert.equal(security.isSameOrigin('https://mail.example.com', 'https://mail.example.com:444'), false);
});

test('classifies IPC documents by configured origin and bundled setup pages', () => {
  const localPages = [
    'file:///opt/inboxora/native-shell/index.html',
    'file:///opt/inboxora/native-shell/host-unavailable.html',
  ];
  const base = { host: 'https://mail.example.com', localPageUrls: localPages };

  assert.equal(
    security.classifyDocumentTrust({ ...base, frameOrigin: 'https://mail.example.com', frameUrl: 'https://mail.example.com/inbox' }),
    'app',
  );
  // Electron can report a "null" origin for a frame; the URL is the fallback.
  assert.equal(
    security.classifyDocumentTrust({ ...base, frameOrigin: 'null', frameUrl: 'https://mail.example.com/inbox' }),
    'app',
  );

  // The OIDC identity-provider document shares the same webContents, so only the
  // exact configured origin may be trusted.
  assert.equal(
    security.classifyDocumentTrust({ ...base, frameOrigin: 'https://idp.example.test', frameUrl: 'https://idp.example.test/authorize' }),
    'untrusted',
  );
  assert.equal(
    security.classifyDocumentTrust({ ...base, frameOrigin: 'https://mail.example.com.attacker.test', frameUrl: 'https://mail.example.com.attacker.test/' }),
    'untrusted',
  );
  assert.equal(
    security.classifyDocumentTrust({ ...base, frameOrigin: 'https://mail.example.com:444', frameUrl: 'https://mail.example.com:444/' }),
    'untrusted',
  );

  // The bundled setup pages keep working before any host is configured.
  assert.equal(
    security.classifyDocumentTrust({ ...base, frameOrigin: 'file://', frameUrl: localPages[0] }),
    'local',
  );
  assert.equal(
    security.classifyDocumentTrust({ host: null, frameOrigin: 'file://', frameUrl: localPages[1], localPageUrls: localPages }),
    'local',
  );
  assert.equal(
    security.classifyDocumentTrust({ host: null, frameOrigin: 'https://mail.example.com', frameUrl: 'https://mail.example.com/' }),
    'untrusted',
  );
  assert.equal(
    security.classifyDocumentTrust({ ...base, frameOrigin: 'file://', frameUrl: 'file:///tmp/evil.html' }),
    'untrusted',
  );
  assert.equal(
    security.classifyDocumentTrust({ ...base, frameOrigin: 'null', frameUrl: 'about:blank' }),
    'untrusted',
  );
});

test('navigation policy allows configured-origin pages and a bounded OIDC redirect chain', () => {
  const policy = security.createNavigationPolicy(() => 'https://mail.example.com', { oidcTimeoutMs: 60_000 });

  assert.equal(policy.decide('navigate', 'https://mail.example.com/inbox'), 'allow');
  assert.equal(policy.decide('navigate', 'https://idp.example.test/login'), 'block');

  assert.equal(policy.decide('navigate', 'https://mail.example.com/auth/oidc/work/start'), 'allow');
  assert.equal(policy.decide('redirect', 'https://idp.example.test/authorize'), 'allow');
  assert.equal(policy.decide('navigate', 'https://idp.example.test/login'), 'allow');
  assert.equal(policy.decide('redirect', 'https://login.example.test/mfa'), 'allow');
  assert.equal(policy.decide('redirect', 'https://mail.example.com/auth/oidc/work/callback?code=ok'), 'allow');
  assert.equal(policy.decide('redirect', 'https://mail.example.com/?oidc_success=login'), 'allow');
  assert.equal(policy.decide('navigate', 'https://idp.example.test/login'), 'block');
});

test('navigation policy does not let renderer navigation extend an OIDC origin chain', () => {
  const policy = security.createNavigationPolicy(() => 'https://mail.example.com', { oidcTimeoutMs: 60_000 });

  policy.decide('navigate', 'https://mail.example.com/auth/oidc/work/start');
  policy.decide('redirect', 'https://idp.example.test/authorize');

  assert.equal(policy.decide('navigate', 'https://attacker.test/phish'), 'block');
});

test('Windows signature verification requires a valid matching publisher', () => {
  assert.equal(
    security.hasMatchingWindowsPublisher(
      { status: 'Valid', subject: 'CN=MailFlow LLC' },
      { status: 'Valid', subject: 'CN=MailFlow LLC' },
    ),
    true,
  );
  assert.equal(
    security.hasMatchingWindowsPublisher(
      { status: 'Valid', subject: 'CN=MailFlow LLC' },
      { status: 'Valid', subject: 'CN=Other Publisher' },
    ),
    false,
  );
  assert.equal(
    security.hasMatchingWindowsPublisher(
      { status: 'Valid', subject: 'CN=MailFlow LLC' },
      { status: 'NotSigned', subject: 'CN=MailFlow LLC' },
    ),
    false,
  );
});

test('macOS signature verification requires a matching TeamIdentifier', () => {
  assert.equal(
    security.hasMatchingMacTeam(
      'Authority=Developer ID Application: MailFlow\nTeamIdentifier=ABC123',
      'Authority=Developer ID Application: MailFlow\nTeamIdentifier=ABC123',
    ),
    true,
  );
  assert.equal(
    security.hasMatchingMacTeam(
      'TeamIdentifier=ABC123',
      'TeamIdentifier=EVIL999',
    ),
    false,
  );
});

test('grants only allowlisted permissions to the application document', () => {
  const host = 'https://mail.example.com';
  assert.equal(security.permissionAllowed({ permission: 'notifications', requestingUrl: `${host}/inbox`, host }), true);
  assert.equal(security.permissionAllowed({ permission: 'clipboard-sanitized-write', requestingUrl: `${host}/`, host }), true);
  // Not on the allowlist, even from the app itself.
  assert.equal(security.permissionAllowed({ permission: 'media', requestingUrl: `${host}/`, host }), false);
  assert.equal(security.permissionAllowed({ permission: 'geolocation', requestingUrl: `${host}/`, host }), false);
});

test('refuses permissions to the identity-provider document and to unknown URLs', () => {
  const host = 'https://mail.example.com';
  assert.equal(security.permissionAllowed({ permission: 'notifications', requestingUrl: 'https://idp.example.test/authorize', host }), false);
  assert.equal(security.permissionAllowed({ permission: 'notifications', requestingUrl: 'not a url', host }), false);
  assert.equal(security.permissionAllowed({ permission: 'notifications', requestingUrl: `${host}/`, host: '' }), false);
});
