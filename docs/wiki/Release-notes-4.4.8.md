# Inboxora 4.4.8 - follow-up patch

[Downloads](https://github.com/Dragonk/Inboxora/releases) -
[Changelog](https://github.com/Dragonk/Inboxora/blob/main/docs/CHANGELOG.md) -
[Upgrading](Upgrading.md)

A small follow-up to 4.4.7 for three fixes merged right after it, plus the repair of `main`'s test
suite.

## Upgrading

Use the standard upgrade steps and deploy matching backend and frontend **4.4.8** images. There is
no database migration and no new environment variable. Android 4.4.8 uses `versionCode 4040800`.

## Fixed

- **Auth rate limiting** kept the shared address bucket consumed after a success, so ten auth
  requests from one address (a NAT, an office, a test runner) locked every user behind it out for
  the window. A success now clears the address bucket, but never another account's bucket: brute
  force on one account stays bounded by that account's own counter.
- **Frontend identity reset**: switching users now clears the previous identity's privacy and
  folder preferences (remote-image blocking, image whitelist, gravatar choice, favourite, recent,
  hidden, expanded, collapsed and ordered folders) and their browser cache entries.
- **`main` test suite**: the TOTP enrollment test used GET after the setup endpoint became POST,
  and an accidentally committed `node_modules` symlink was removed.

## Tests

The security-module suites (plugin mail/search access, redaction, auth limiter, trusted request
identity, push lifecycle, logger, provider callback URLs) and the extracted CSRF/screen-lock guard
tests now run in CI.

## Validation

Backend and frontend typecheck, lint and unit suites pass in CI, together with the PostgreSQL
integration and browser E2E suites.
