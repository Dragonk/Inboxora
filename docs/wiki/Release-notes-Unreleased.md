# Development changes - unreleased

Not released yet. This page collects the changes that will become the release notes of the next
release.

[Downloads](https://github.com/Dragonk/Inboxora/releases) -
[Changelog](https://github.com/Dragonk/Inboxora/blob/main/docs/CHANGELOG.md) -
[Upgrading](Upgrading.md)

## Android deep-link and intent gating

An `inboxora://` or `mailto:` intent can be sent by any installed app, so it is treated as
untrusted input. The Android shell now accepts only the published routes (`compose`, `calendar`,
`contacts`, `sync`) in the exact `inboxora://<route>` shape, rejects credentials, ports, queries,
fragments and extra path segments, and drops links longer than 8 KiB. Queued intents are handed to
the WebView only after the web app reports a signed-in, unlocked session; the queue is released once
and cleared when the configured server changes. The web layer re-checks the session before running
an action, so an intent that outlives a logout or lock does not act in a later session.

### Validation

`InboxoraDeepLinkTest` covers the accepted routes, rejected schemes/authorities, oversized URLs and
the mailto limit; the frontend session gate is covered by `nativeActionSecurity.test.ts`. Frontend
typecheck and ESLint pass. The Android sources were syntax-checked only: this checkout has no
Capacitor/AndroidX artifacts, so the Gradle Android build was not run.

## Frontend dependency security patch

The frontend production dependencies are patched for the advisories that made the
`npm audit --omit=dev --audit-level=high` CI gate fail. There are no application changes and no
version bump in this patch.

## Backend dependency security patch

The backend production dependencies are patched for the advisories that made the
`npm audit --omit=dev --audit-level=high` CI gate fail. `npm audit --omit=dev` reports no
vulnerabilities after the patch. The only code changes are the call sites the dependency upgrades
required; there is no application version bump.

AD
## Android cleartext traffic restricted

The Android app no longer permits unencrypted HTTP to any host. The manifest dropped
`android:usesCleartextTraffic="true"` and now points at `res/xml/network_security_config.xml`:
cleartext is denied by default and allowed only for `localhost`, `127.0.0.1` and `10.0.2.2` (the
Android emulator's alias for the development machine). HTTPS is not affected. The OIDC/SSO redirect
flow in the WebView runs over HTTPS and needs no additional exception.

### Self-hosted servers reached over HTTP

The setup screen already accepted plain HTTP only for loopback and private (RFC 1918) addresses,
behind an explicit "unencrypted connection" warning. With the platform policy in place, only
`localhost`, `127.0.0.1` and `10.0.2.2` remain reachable over cleartext: `http://192.168.x.x`,
`http://172.16-31.x.x` and `http://10.x.x.x` (except `10.0.2.2`) no longer connect - WebView pages,
API requests and the native live-push WebSocket all follow the same policy. Serve that server over
HTTPS with a certificate the device trusts, or reach it at localhost through a tunnel or `adb
reverse`. This is a conscious restriction of this change, not something to work around by
re-enabling global cleartext.
## SSRF host validation

Outbound fetches that resolve through `resolveForConnection` (mail unsubscribe links, calendar
subscriptions, CardDAV discovery, web-push delivery) now parse IPv6 numerically before deciding
whether a host is private. The whole `::ffff:0:0/96` mapped range, the `::/96` compatible range, the
NAT64 prefix `64:ff9b::/96`, ULA, link-local, multicast, the complete Teredo prefix and 6to4
addresses embedding a private IPv4 are refused.

Because those ranges are rejected as a whole, a **public** IPv4 embedded in them (for example
`64:ff9b::808:808` or a mapped public address) is refused too. An operator whose service is
reachable only through such a form must address it by its ordinary hostname or a direct IPv4/IPv6
address instead.

`resolveForConnection` also fails closed: a DNS answer with no address is refused instead of
falling through to the platform resolver, except where an operator explicitly allows private
hosts. That is specific to its callers: `validateHost` (used when a calendar source is registered)
still accepts an empty answer, and the ICS fetch uses `safeFetch` with the system resolver, so a
public host resolved only through `/etc/hosts` keeps working.

A stored web-push endpoint is revalidated on every delivery, not only when it was registered. When
that lookup fails, the subscription is skipped for this notification - logged as
`Skipping push subscription <id>: endpoint host is not allowed` - and stays stored, so the next
notification tries again; the skipped notification itself is not retried.

### Validation

`backend/src/services/hostValidation.test.ts` covers the numeric IPv6 forms (`::ffff:7f00:1`,
`::ffff:a9fe:a9fe`, `::`, NAT64), the fail-closed empty DNS answer and the `allowPrivate` exception;
`pushNotifications.test.ts` covers the pre-delivery endpoint check. The full backend suite and
`tsc --noEmit` pass.
n

## Security

- `dompurify` 3.4.17 -> 3.5.1: template-expression bypasses when sanitized output is reparsed
  (nested `<form>` and orphaned end tags).
- `i18next` 26.0.8 -> 26.7.2: `deepExtend` recursed into inherited built-ins, allowing shared
  built-in objects to be corrupted (denial of service).
- `react-router-dom` 7.18.4 -> 7.18.7: `react-router` advisories for a denial of service during
  SSR route-manifest path expansion and prototype pollution through the vendored turbo-stream
  deserializer.
- `mermaid` 11.17.2 -> 12.2.0: mermaid 11 pinned `katex ^0.16`, which is affected by a
  trust-restriction bypass through existing prototype pollution; mermaid 12.2.0 depends on
  `katex ^0.18`. The package is pinned exactly (no caret) because mermaid 12.3.0 removed
  `[ ] ( ) { } |` from flowchart edge IDs, so diagrams such as `A e[1]@--> B` would no longer
  parse.
- `ws` 8.21.0 -> 8.23.1: memory exhaustion through unbounded automatic pong responses.
- `cross-spawn` 7.0.6 -> 7.1.2: command injection on Windows when spawning batch files or
  arguments containing backslashes before a quote.
- `@hono/node-server` 2.1.3 -> 2.1.11 and `hono` 4.13.12 -> 4.13.23: a backslash in the request
  path bypassing path-based access control at a reverse proxy, a process crash on an unhandled
  `ECONNRESET` during WebSocket upgrade, and mount/router middleware, CSRF, form-validator and
  CSS-helper issues.
- `fast-xml-parser` 5.10.1 -> 5.12.1: quadratic-time (ReDoS-class) denial of service while
  validating XML.
- `archiver` 7.0.1 -> 8.0.0: archiver 7 pulled the vulnerable `glob`/`minimatch` chain through
  `archiver-utils`; archiver 8 uses `readdir-glob`, whose `minimatch ^10` dependency is overridden
  to `^11.0.8` to clear the remaining minimatch advisories (globparts amplification and
  `minimatch.escape()` mismatch). The lockfile marks `minimatch` as a production dependency so
  `npm ci --omit=dev` keeps it for `readdir-glob`. The attachment ZIP route now loads the named
  `ZipArchive` export with a dynamic import (archiver 8 no longer provides the callable default
  export) and constructs it; the dynamic import also keeps the backend starting on the whole
  declared Node range (`>=22 <23`), including 22.0-22.11 where `require()` of an ES module is not
  enabled by default. The ZIP output is unchanged.
- `mailparser` 3.9.32 -> 3.15.2: it now bundles `nodemailer` 10.6.3 instead of 10.0.13, fixing
  addressparser advisories where a nested comment, a semicolon in a quoted string or a `>` in a
  quoted local part could turn display text into a recipient. The package now ships its own types,
  in which `AttachmentStream.release` is nullable after use, so Inboxora calls it optionally.

## Session cookie lifetime and rolling refresh

The session cookie no longer keeps one fixed 7-day expiry from sign-in. It is now
rolling: every authenticated response re-issues it, so normal use keeps a session
alive, while an abandoned browser, a shared computer or a stolen cookie stops
working after an idle window. The idle window defaults to **24 hours**, and a
session is destroyed after an absolute **7 days** however active it is. Both are
configurable:

| Variable | Default | Meaning |
| --- | --- | --- |
| `SESSION_IDLE_TIMEOUT_MINUTES` | `1440` (24 h) | Inactivity after which the session expires. |
| `SESSION_ABSOLUTE_TIMEOUT_DAYS` | `7` | Hard cap on a session's total lifetime. |

Invalid or non-positive values keep the default, and the idle window never
exceeds the absolute lifetime. The absolute deadline is stored on the session, so
a rolling refresh cannot extend a session past it; a session found past the
deadline is destroyed and its cookie cleared.

In production, a request that arrives through the trusted HTTPS proxy
(`req.secure`, derived from `X-Forwarded-Proto` with `trust proxy`) upgrades the
cookie to `Secure`, even when the stored session was created over cleartext, and a
`Secure` cookie is never downgraded. Cleartext HTTP deployments keep working
without `Secure`, so local/homelab access over plain HTTP is not broken - but it
should stay on a trusted network.

The cookie name is unchanged (`connect.sid`), so the upgrade signs nobody out.
A `__Host-` prefixed cookie is deliberately not used yet: renaming the cookie
would invalidate every existing session at once and needs a coordinated release.

Existing sessions adopt the absolute deadline on their first request after the
upgrade (so they last at most 7 more days) and the idle window on the same
request.

### Validation

`backend/src/middleware/sessionSecurity.test.ts` covers the environment parsing
(defaults, invalid values, idle capped by absolute), the cookie attributes
(`HttpOnly`, `SameSite=Lax`, `Secure` only over HTTPS), rolling re-issue, the
upgrade to `Secure` on HTTPS in production without a downgrade over cleartext, and
that a session past its absolute deadline is destroyed and its cookie cleared.
Backend `tsc --noEmit` and ESLint pass.

## Known safe limitations

- Android cleartext is limited to `localhost`, `127.0.0.1` and `10.0.2.2`; IPv6 loopback `::1` and
  other private addresses are not exempt. Use `localhost` or `127.0.0.1` for local development.
- `mermaid` stays at 12.2.0 until the bracketed edge-ID syntax is restored upstream or the
  diagrams are migrated; the mermaid API used by Inboxora (`initialize`/`render`) is unchanged.
- `minimatch` is forced to `^11.0.8` for `readdir-glob` through an npm override even though
  `readdir-glob` declares `^10.2.2`; the archiver directory-walk path was exercised separately and
  works with minimatch 11.
- No database migration, configuration change or application version change is part of this
  patch.

## Validation

- Frontend and backend `npm audit --omit=dev --audit-level=high` report no vulnerabilities.
- Frontend typecheck, lint, the full unit suite (3969 passed), the i18n suite (2699 passed) and the
  production build passed.
- The Mermaid attachment e2e test passed against the built app, and `mermaid.parse` accepts
  `flowchart TD\nA e[1]@--> B` on mermaid 12.2.0.
- Backend typecheck, lint, the full unit suite (4366 passed, 819 skipped) and the production build
  passed; the attachment ZIP test (`mail.graphBody.test.ts`) passes with archiver 8.
- In a scratch directory, `npm ci --omit=dev` with npm 10.9.4 (the npm shipped with Node 22)
  installed the production tree and `import('archiver')` resolved.
- Android cleartext policy: the edited manifest and `network_security_config.xml` parse as XML,
  `aapt2 compile` accepts the full Android resource tree, and the new
  `NetworkSecurityConfigTest` passes (2 tests). A full Gradle Android build was not run in the fix
  worktree because the generated Capacitor plugin project and `node_modules` are not present
  there; the Android CI job runs `:app:testDebugUnitTest`, `:app:lintDebug` and
  `:app:assembleDebug`.
