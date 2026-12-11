# Development changes - unreleased

Not released yet. This page collects the changes that will become the release notes of the next
release.

[Downloads](https://github.com/Dragonk/Inboxora/releases) -
[Changelog](https://github.com/Dragonk/Inboxora/blob/main/docs/CHANGELOG.md) -
[Upgrading](Upgrading.md)

## Index review: unused indexes dropped

`0192_drop_unused_indexes.sql` removes nine indexes that the production
statistics showed as unused (zero scans) and that are either not referenced by
any runtime query or covered by a longer index: old threaded de-duplication and
count shapes, thread-id, provider-thread and category indexes, the superseded
body GIN, `normalized_subject`, the Graph attachment partial index (covered by
`(account_id, id)`), and a logical-message prefix covered by its unique index.

### Operator impact

- `DROP INDEX CONCURRENTLY` only (`-- no-transaction`): no table lock, no data
  change, no query capability lost. Apply it like any migration; an interrupted
  drop leaves the index in place and can simply be retried.
- Fewer indexes mean less write amplification and disk on the busiest table.
- If a rare path ever needs one, it can be recreated concurrently.

### Validation

Chosen from `pg_stat_user_indexes` on a live installation (stats window with
80M primary-key scans on `messages`), cross-checked against runtime SQL and
index coverage. `migrationIntegrity.test.ts` pins the exact drop list, the
`-- no-transaction` marker and the absence of any rebuild or data change.
