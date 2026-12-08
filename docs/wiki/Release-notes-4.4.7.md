# Inboxora 4.4.7 – security and reliability release

[Downloads](https://github.com/Dragonk/Inboxora/releases) -
[Changelog](https://github.com/Dragonk/Inboxora/blob/main/docs/CHANGELOG.md) -
[Upgrading](Upgrading.md)

This patch release closes the findings of the 2026-12-06 code audit: five High
and dozens of Medium/Low items across authentication, SSRF, provider mail
handling, calendar/DAV, the database layer, the frontend and the native shells.

## Upgrading

Use the standard upgrade steps and deploy matching backend and frontend
**4.4.7** images. The migration chain (through `0176`) is applied by the
backend runner at startup; for a rolling deployment apply the migrations
before the new backend starts. No new environment variable is required:
`SESSION_IDLE_TIMEOUT_MINUTES` (default 1440), `SESSION_ABSOLUTE_TIMEOUT_DAYS`
(default 7), `OIDC_CA_CERT`, `FRONTEND_TLS_*` and `INBOXORA_NO_SANDBOX` are
optional (see below).

## Security

- **SSRF (High).** IPv6 is parsed numerically and matched against blocked CIDR
  prefixes (`::ffff:0:0/96`, `::/96`, `64:ff9b::/96`, ULA, link-local, multicast,
  Teredo, 6to4 carrying a private IPv4) instead of comparing text prefixes;
  `resolveForConnection` fails closed on an empty DNS answer (except an explicit
  `allowPrivate`), and web-push endpoints are revalidated on every delivery.
- **Recovery email (High).** Changing it requires the current password or a TOTP
  code and is activated only through a link mailed to the new address.
  Migration `0174` normalizes addresses, archives duplicates and adds a partial
  UNIQUE index; it must be applied before the backend. Resetting a password now
  also revokes trusted devices, DAV app passwords and MCP grants/tokens in one
  transaction.
- **Electron IPC (High).** Every privileged channel verifies the sender (document
  origin and main frame) and the native bridge is exposed only after a trust
  query, so the OIDC document gets no API. Renderer permissions are denied
  outside a short origin-checked allowlist, and the AppImage keeps the Chromium
  sandbox unless `INBOXORA_NO_SANDBOX=1` is set.
- **OIDC.** `allow_insecure` is scoped to the issuer/JWKS origin; the token
  exchange always verifies TLS and requires HTTPS. A CA can be trusted with
  `OIDC_CA_CERT` instead of disabling verification.
- **DAV.** Write-back stays on the collection origin (href and redirects), the
  auth rejection spends the same bcrypt cost on every branch, and DAV app
  passwords are revocable and revoked on password reset.
- **Auth.** One password policy for registration and reset; the per-account
  limiter cannot be reset by another account's success; an SSO identity is never
  merged into an account that has a password; the TOTP limiter is shared through
  Redis; mutating GETs became POST; session cookies roll with an idle and an
  absolute limit (no `__Host-` rename yet, so nobody is signed out).
- **Webhooks and logs.** A Pub/Sub token from the query string is removed from
  the URL before logging, with `Authorization: Bearer` preferred.
- Dependency advisories are patched in both frontend and backend (`npm audit`
  reports no production vulnerabilities).

## Fixed

- Gmail snooze wakeups now go through the provider (a message no longer stays
  in `Snoozed` forever).
- A second compose no longer freezes the open composer or loses its draft.
- Draft BCC is ingested from Gmail/Graph and preserved when a re-save omits it.
- Sending: the durable receipt is replayed before preparation, an orphaned
  pending intent expires instead of blocking its key forever, and a stale owner
  can no longer cancel a newer claim or lease.
- Gmail API accounts use Gmail labels in `ensureFolder`, label renames move the
  stored memberships, and a label without `type` is treated as a user label.
- Calendar: occurrences are identified by instant (an exception replaces its
  occurrence in place), wall-clock stamps resolve in the series zone, a
  cancelled occurrence is written at its own start, positional `BYDAY` stays
  `custom`, and the ICS parser accepts floating times and missing
  `DTEND`/`DURATION`.
- Database: the migration runner restores `statement_timeout`, takes the lock
  under it, splits no-transaction migrations with SQL awareness, and discards a
  client whose rollback failed; a repair migration rebuilds an invalid index and
  retention indexes match their predicates; the body prefetch holds a pool
  connection only while claiming.
- The system mailer follows the insecure-TLS policy; Graph upload chunks have
  a deadline; completing an operation keeps its journaled upstream reference.

## Known safe limitations

- The session cookie name is unchanged (`connect.sid`); a `__Host-` prefix is
  deferred because it would sign everyone out.
- Android permits cleartext only for `localhost`, `127.0.0.1` and the emulator
  (`10.0.2.2`): a self-hosted server reached over plain HTTP on a private IP must
  use HTTPS (or a tunnel to localhost).
- Update verification is fail-closed: on Linux an update without a published
  digest is refused, and Authenticode/TeamIdentifier remain required on
  Windows/macOS.
- An unknown time-zone id without its VTIMEZONE definition is still refused
  rather than guessed.

## Validation

Backend and frontend typecheck, lint and unit suites pass in CI, together with
the PostgreSQL integration suites (including the ones previously skipped) and
the browser E2E suite. New regressions cover each corrected defect; the migration
integrity and upgrade suites run the full chain.
