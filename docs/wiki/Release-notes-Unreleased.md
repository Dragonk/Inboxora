# Development changes - unreleased

Not released yet. This page collects the changes that will become the release notes of the next
release.

[Downloads](https://github.com/Dragonk/Inboxora/releases) -
[Changelog](https://github.com/Dragonk/Inboxora/blob/main/docs/CHANGELOG.md) -
[Upgrading](Upgrading.md)

## Frontend dependency security patch

The frontend production dependencies are patched for the advisories that made the
`npm audit --omit=dev --audit-level=high` CI gate fail. There are no application changes and no
version bump in this patch.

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

## Known safe limitations

- `mermaid` stays at 12.2.0 until the bracketed edge-ID syntax is restored upstream or the
  diagrams are migrated; the mermaid API used by Inboxora (`initialize`/`render`) is unchanged.
- No database migration, configuration change or application version change is part of this
  patch.

## Validation

- `npm audit --omit=dev --audit-level=high` reports no vulnerabilities.
- Frontend typecheck, lint, the full unit suite (3969 passed), the i18n suite (2699 passed) and the
  production build passed.
- The Mermaid attachment e2e test passed against the built app, and `mermaid.parse` accepts
  `flowchart TD\nA e[1]@--> B` on mermaid 12.2.0.
