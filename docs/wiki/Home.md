# Inboxora Wiki

**Inboxora** is a self-hosted unified inbox for email, contacts and calendars, with
IMAP/SMTP, native Google/Microsoft APIs, CalDAV and CardDAV.

Latest release: **[Inboxora 4.4.7](Release-notes-4.4.7.md)**.
[Downloads](https://github.com/Dragonk/Inboxora/releases/tag/v4.4.7) ·
[Upgrading](Upgrading.md#upgrading-to-447) · [Archive](Archive.md)

4.4.7 is the security and reliability patch release that closes the 2026-12-06 code audit:
five High findings (SSRF IPv6 bypass, Gmail snooze wakeup, composer freeze, Electron IPC trust,
recovery-email takeover) and dozens of Medium/Low ones across mail, calendar/DAV, the database
layer, sessions, the frontend and the native shells. See the
[release notes](Release-notes-4.4.7.md) for impact, known safe limitations and upgrade steps.

## Release documentation

[Release notes 4.4.7](Release-notes-4.4.7.md) contains the current maintenance changes,
limitations and upgrade instructions. **[Archive](Archive.md)** contains every older release-note
page, including 4.4.4, 4.4.3 and 4.4.2. The Archive sidebar group is collapsed; existing page URLs and release
bookmarks remain valid. [Development changes](Release-notes-Unreleased.md) is reserved for
work after the latest release.

## Platforms and integrations

Use the web app or install it as a PWA, connect a Windows/Linux desktop app, or use the Android
app. Native apps connect to your existing server. Android notifications are built into the app (a live
connection to your server); synchronization and device notifications are separate.

Mail accounts keep their configured IMAP/SMTP or native Gmail/Graph transport. Switching a
mailbox is explicit and in place. Calendar/contact authorization and per-collection write-back
are separate choices. Local metadata and selected caches are stored by Inboxora; cache expiry
never deletes the provider's mail. Read the relevant guide before enabling remote collection
deletion, which is distinct from local disconnection.

## About this Wiki

The reviewed source is in
[`docs/wiki/`](https://github.com/Dragonk/Inboxora/tree/main/docs/wiki) and is published with
`scripts/publish-wiki.sh`. Propose documentation changes in that source so they are reviewed
with the application. Screenshots live in the main repository and are checked by CI.

Inboxora is an independent [MailFlow](https://github.com/maathimself/mailflow) fork by
[Dragonk](https://github.com/Dragonk), with thanks to upstream author
[maathimself](https://github.com/maathimself), under
[AGPL-3.0-only](https://github.com/Dragonk/Inboxora/blob/main/LICENSE).
