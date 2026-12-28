# Release notes 4.4.16

Released 2026-12-28. An opt-in catch-all sender feature and an Android shell corrective release,
with updated mail/HTML parsing dependencies.

[Downloads](https://github.com/Dragonk/Inboxora/releases) -
[Changelog](https://github.com/Dragonk/Inboxora/blob/main/docs/CHANGELOG.md) -
[Upgrading](Upgrading.md)

## Catch-all sender addresses

Accounts on a catch-all domain can now reply and compose from ad-hoc addresses without creating an
alias row for every address (#285). The feature is opt-in per mail account and disabled by default:
in **Settings → General → Accounts → Sender addresses** enable the switch and list one or more bare
domains (for example `example.com`). Nothing changes for accounts that leave it off.

When domains are configured:

- Replies still prefer a configured alias or the primary mailbox address. If neither matches, the
  first allowed address from the message's delivery, To or Cc headers is used as the From address
  (the From header itself is not trusted for this choice). Reply All also treats addresses on an
  allowed domain as the account's own addresses and does not copy them back into the recipient list.
- The composer shows a custom From field for the account. The address must be a bare mailbox whose
  domain exactly matches one of the configured domains; wildcards, schemes, paths, display names
  and header control characters are rejected. The same validation applies to drafts, scheduled
  mail and the MCP `send_email`, `reply_email`, `create_draft` and `update_draft` tools through a
  `fromAddress` field, and `get_draft` plus the approval review return the saved value.
- Selecting both a configured alias and a custom From address is refused (`SENDER_IDENTITY_CONFLICT`);
  a malformed or disallowed address is refused (`CATCH_ALL_SENDER_NOT_ALLOWED`). Configured aliases
  keep their own display name, Reply-To, signature and default recipients.
- The provider or SMTP server must still authorize the chosen From address (send-as). Inboxora
  does not bypass that permission; a rejection is surfaced like an existing alias send failure.

## Android shell fixes

The Android app can load a remote saved host instead of the bundled local page. On that path the
native compatibility bridge was missing or incomplete at boot, which caused three user-visible
problems fixed here:

- Tapping a new-mail notification now opens the target message instead of the last used tab. The
  complete `window.inboxoraNative` compatibility API is injected at document start for the
  configured host, and the app refreshes its native-bridge detection when the bridge becomes ready,
  so the notification and lifecycle handlers attach even when the page was already running.
- Reading a message now dismisses its native notification; the read path had no working native
  bridge to call `cancelMessageNotifications`.
- Attachment Download buttons now do something on Android. A plain `<a download>` click is ignored by
  the WebView, so attachment links and Download All are handed to the native download handler with
  the saved server origin and validated attachment path. A single attachment that cannot be queued
  natively falls back to the existing in-memory blob download; Download All falls back to a direct
  ZIP link, which the Android WebView may not handle when native queueing fails.
- The Java bridge handler now exposes the same methods as the in-app bridge (host and session
  state, unread counts and updates, notifications, push, reminders, actions and attachments), and a
  missing method no longer aborts the whole bridge request.

## Security dependencies

Backend mail and HTML parsing dependencies were updated to resolve production npm audit findings:
`mailparser` 3.15.15 (which removes the old `html-to-text`/`htmlparser2` chain), `htmlparser2`
12.0.0, `sanitize-html` 2.19.0, plus transitive `hono` 4.13.28 and `domutils` 4.1.2. On the
frontend, `papaparse` 5.7.2 and transitive `es-toolkit` 1.54.0 cover the corresponding parsing
advisories. Production dependency audits (`npm audit --omit=dev --audit-level=high`) are clean for
both packages.

### Upgrade requirements

- Migration `0197_account_catch_all_domains.sql` runs on startup after `0196`. Apply it before
  rolling out the application. It only adds `email_accounts.catch_all_domains` as
  `TEXT[] NOT NULL DEFAULT '{}'`, deletes no row and is safe on an existing database; catch-all
  remains disabled for every existing account.
- No configuration change is required. Catch-all sending must be enabled and given domains per
  account in settings before it takes effect, and the SMTP provider must allow sending from those
  addresses.
- The Android fixes ship in the app shell; install the updated Android build to receive them. The
  server and WebView remote host need no extra configuration.

### Known safe limitations

- Catch-all domains are exact, case-insensitive bare domains only: no wildcard matches subdomains
  implicitly and every subdomain must be listed explicitly. Addresses on an enabled domain are
  treated as the account's own identities for Reply All, so enable only domains dedicated to that
  mailbox, not a shared company domain with other people. Catch-all sending only chooses a custom
  From address from the account's allowed domains; it does not grant SMTP/Graph send-as permission,
  so a server that rejects the address still rejects the send with a visible error. Catch-all
  replies use the account's sender name and signature and have no Reply-To override.
- The Android attachment download handoff requires a saved `http`/`https` host. If no native bridge
  or valid host is available, single attachments fall back to the existing in-memory download path;
  Download All falls back to a direct ZIP link, which the Android WebView may ignore when native
  queueing is unavailable.

### Validation

- Full backend suite: 5201 passed, 882 skipped (PostgreSQL integration suites skip without a test
  database), plus backend type checking, ESLint and a clean production audit.
- Full frontend suite (4243 tests), frontend type checking, ESLint, the translation completeness
  gate (2732 tests across all ten locales) and a production build.
- Android `:app:testDebugUnitTest --offline` passed, including the compatibility-asset test (asset
  API markers, plugin asset loading and document-start injection wiring).
- New unit coverage: catch-all domain/address validation, sender resolution (alias priority,
  conflict and disallowed errors), draft/scheduled/MCP `fromAddress` preservation, Reply-To/Reply
  All own-identity handling, account route persistence and migration integrity for `0197`, native
  download routing, bridge installation/retry and the composer/settings UI contract.
- The historical PostgreSQL migration gate that rebuilds conversation copies against the schema
  before `0197` runs through the updated own-identity query without requiring the new column.
