# Release notes 4.4.11

Released 2026-12-11. A corrective release: unused database indexes were removed
after reviewing production statistics, and body-cache retention now resumes after
a saved scan cursor instead of re-scanning a protected prefix on every batch.

[Downloads](https://github.com/Dragonk/Inboxora/releases) -
[Changelog](https://github.com/Dragonk/Inboxora/blob/main/docs/CHANGELOG.md) -
[Upgrading](Upgrading.md)

## Body-cache retention resumes instead of re-scanning

The background task that clears cached mail bodies after `mail_body_cache_days` used to order
every batch by `GREATEST(body_cache_refreshed_at, body_last_opened_at), id` and start from the
beginning each time. With many protected rows (drafts, disconnected accounts, pending work) that
prefix was re-scanned on every batch: measured on PostgreSQL 16, a batch took 26 ms with no
prefix, 60 ms at 10k protected rows, 118 ms at 100k, and 930 ms at 500k. The 15-second statement
timeout of the maintenance pass could cancel every batch forever at a few million protected rows,
and the swallowed error meant the task deferred silently.

The `body-cache` task now stores `{cursor_ts, cursor_id}` in `storage_maintenance.progress` in the
same transaction as the eviction, resumes after that tuple, advances it to the last evicted row,
and wraps it to `NULL` when a batch evicts fewer than `BODY_CACHE_RETENTION_BATCH` rows (end of a
sweep, so rows that became eligible behind the cursor are not starved). A cursor experiment at a
500k protected prefix measured 153 ms instead of 930 ms.

Only this retention transaction raises `statement_timeout` to 2 minutes; the surrounding
maintenance pass keeps its 15 seconds. A full sweep after wraparound can still scan a large
protected prefix once, and that single scan is why the longer, still finite budget exists. A
failed batch keeps its previous cursor, records the error code in the progress (for example
`57014` for a statement timeout) and is retried with the existing deferral.

### Known safe limitations

- A row that becomes eligible behind the cursor is picked up only when the sweep wraps (a short
  batch), not in the same sweep. The one-hour backoff after a completed sweep bounds that delay.
- Rows skipped because they were locked while being opened are also picked up on the next sweep;
  opening a message moves its key forward anyway.
- No migration or configuration change is required. Existing deployments start with no cursor
  and begin a fresh sweep on the first pass after upgrade.

### Validation

- `mailBodyCacheRetention.test.ts` (fake client): the cursor predicate appears in the SQL only
  when a cursor is provided, the cursor advances to the last evicted key on a full batch and wraps
  to `NULL` on a short one.
- `storageMaintenance.test.ts` (fake client): the retention transaction sets a 2-minute local
  statement timeout, resumes from the saved cursor, stores the advanced key, and keeps the
  previous cursor while recording `last_error_code: 57014` after a timeout.
- `mailBodyCacheRetention.integration.test.ts` (PostgreSQL): the protected prefix is measured
  with `EXPLAIN ANALYZE` (size configurable with `BODY_CACHE_PREFIX_ROWS`, 20k in the suite). At
  500k the batch after the first one read 1 index row instead of 500,001.
- `storageMaintenance.integration.test.ts` (PostgreSQL): the cursor is persisted with the
  eviction, a second pass resumes from it and wraps at the end of the sweep.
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
