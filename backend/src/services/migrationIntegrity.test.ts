import { describe, expect, it } from 'vitest';
import { createHash } from 'crypto';
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';

describe('migration integrity', () => {
  it('adds opt-in catch-all sender domains after the account deletion fence without rewriting accounts', () => {
    const files = readdirSync(join(process.cwd(), 'migrations')).filter(name => name.endsWith('.sql')).sort();
    expect(files[files.indexOf('0196_account_deletion_generation.sql') + 1]).toBe('0197_account_catch_all_domains.sql');
    const sql = readFileSync(join(process.cwd(), 'migrations/0197_account_catch_all_domains.sql'), 'utf8');
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS catch_all_domains TEXT[] NOT NULL DEFAULT '{}'");
    expect(sql).not.toMatch(/UPDATE\s+email_accounts|DELETE\s+FROM|DROP\s+/i);
  });
  it('adds seen receipts after merge batches without rewriting delivery state or retained content', () => {
    const files = readdirSync(join(process.cwd(), 'migrations')).filter(name => name.endsWith('.sql')).sort();
    expect(files[files.indexOf('0154_mail_merge_batches.sql') + 1]).toBe('0155_scheduled_mail_seen.sql');
    const sql = readFileSync(join(process.cwd(), 'migrations/0155_scheduled_mail_seen.sql'), 'utf8');
    expect(sql).toContain('ADD COLUMN sent_seen_at TIMESTAMPTZ');
    expect(sql).toContain("ADD COLUMN sent_metadata JSONB NOT NULL DEFAULT '{}'::jsonb");
    expect(sql).toContain("WHERE state = 'sent' AND sent_seen_at IS NULL");
    expect(sql).not.toMatch(/UPDATE\s+scheduled_mail|DELETE\s+FROM|DROP\s+/i);
  });
  it('adds durable, bounded mail merge receipts after scheduled-mail dismissal', () => {
    const files = readdirSync(join(process.cwd(), 'migrations')).filter(name => name.endsWith('.sql')).sort();
    expect(files[files.indexOf('0153_scheduled_mail_dismissal.sql') + 1]).toBe('0154_mail_merge_batches.sql');
    const sql = readFileSync(join(process.cwd(), 'migrations/0154_mail_merge_batches.sql'), 'utf8');
    expect(sql).toContain('CREATE TABLE mail_merge_batches');
    expect(sql).toContain('user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE');
    expect(sql).toContain('UNIQUE (user_id, idempotency_key)');
    expect(sql).toContain('CHECK (cardinality(item_ids) BETWEEN 1 AND 100)');
    expect(sql).not.toMatch(/UPDATE\s+scheduled_mail|DELETE\s+FROM\s+scheduled_mail/i);
  });
  it('adds bounded account compose defaults immediately after 0150', () => {
    const files = readdirSync(join(process.cwd(), 'migrations')).filter(name => name.endsWith('.sql')).sort();
    expect(files[files.indexOf('0150_account_default_sender.sql') + 1]).toBe('0151_account_default_recipients.sql');
    const sql = readFileSync(join(process.cwd(), 'migrations/0151_account_default_recipients.sql'), 'utf8');
    for (const field of ['default_cc', 'default_bcc']) {
      expect(sql).toContain(`ADD COLUMN ${field} TEXT[] NOT NULL DEFAULT '{}'`);
      expect(sql).toContain(`CHECK (account_default_recipients_bounded(${field}))`);
    }
    expect(sql).toContain('cardinality(addresses) <= 50');
    expect(sql).toContain('array_ndims(addresses) = 1');
    expect(sql).toContain('array_lower(addresses, 1) = 1');
    expect(sql).toContain('address IS NULL OR char_length(address) NOT BETWEEN 3 AND 254');
    expect(sql).not.toMatch(/UPDATE\s+email_accounts|ALTER TABLE account_aliases/i);
  });

  it('adds nullable per-alias recipient overrides after the current migration chain', () => {
    const files = readdirSync(join(process.cwd(), 'migrations')).filter(name => name.endsWith('.sql')).sort();
    expect(files[files.indexOf('0167_mcp_authorization.sql') + 1]).toBe('0168_alias_default_recipients.sql');
    const sql = readFileSync(join(process.cwd(), 'migrations/0168_alias_default_recipients.sql'), 'utf8');
    for (const field of ['default_cc', 'default_bcc']) {
      expect(sql).toContain(`ADD COLUMN ${field} TEXT[] DEFAULT NULL`);
      expect(sql).toContain(`${field} IS NULL OR account_default_recipients_bounded(${field})`);
    }
    expect(sql).not.toMatch(/UPDATE\s+account_aliases|ALTER TABLE email_accounts/i);
  });

  it('adds an account-scoped optional sender alias without changing historical migrations', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0150_account_default_sender.sql'), 'utf8');
    expect(sql).toContain('UNIQUE (id, account_id)');
    expect(sql).toContain('FOREIGN KEY (default_alias_id, id) REFERENCES account_aliases (id, account_id)');
    expect(sql).toContain('ON DELETE SET NULL (default_alias_id)');
    expect(sql).not.toContain('UPDATE email_accounts');
  });

  it('indexes the retention prune by age instead of the sync columns', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0176_retention_prune_indexes.sql'), 'utf8');
    for (const predicate of [
      'ON conversation_rebuild_audit (created_at)',
      'ON conversation_ingest_failures (created_at) WHERE resolved_at IS NOT NULL',
      'ON conversation_ingest_failures (created_at) WHERE resolved_at IS NULL AND attempts >= 50',
      "ON domain_outbox (updated_at) WHERE status = 'done'",
    ]) expect(sql).toContain(predicate);
  });
  it('re-opens a completed Graph legacy binding repair when a legacy row is inserted', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0178_graph_legacy_repair_generation.sql'), 'utf8');
    // A concurrent build keeps the write lock off the messages table.
    expect(sql).toMatch(/^--\s*no-transaction/m);
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS generation BIGINT NOT NULL DEFAULT 0');
    // The partial index bounds the repair's own legacy-row lookup.
    expect(sql).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_messages_legacy_null_provider');
    expect(sql).toContain('ON messages (account_id)');
    expect(sql).toContain('WHERE provider_message_id IS NULL');
    // A late legacy insert invalidates the completion state atomically.
    expect(sql).toContain('AFTER INSERT ON messages');
    expect(sql).toContain("SET status = 'pending'");
    expect(sql).toContain('checkpoint = NULL');
    expect(sql).not.toMatch(/UPDATE\s+messages|DELETE\s+FROM/i);
  });
  it('rebuilds the conversation ingest failures index instead of trusting IF NOT EXISTS', () => {    const sql = readFileSync(join(process.cwd(), 'migrations/0175_repair_conversation_ingest_failures_index.sql'), 'utf8');
    // An interrupted CONCURRENTLY build leaves an INVALID index, which
    // IF NOT EXISTS keeps and which breaks ON CONFLICT with 42P10.
    expect(sql).toMatch(/DROP INDEX IF EXISTS idx_conversation_ingest_failures_unresolved_lookup/);
    expect(sql).toMatch(/CREATE UNIQUE INDEX idx_conversation_ingest_failures_unresolved_lookup/);
    expect(sql).not.toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS/);
    expect(sql).toMatch(/resolved_at IS NULL AND message_row_id IS NOT NULL/);
  });

  it('adds concurrent hot-path support indexes in 0177 after 0176 without rewriting rows', () => {
    const files = readdirSync(join(process.cwd(), 'migrations')).filter(name => name.endsWith('.sql')).sort();
    expect(files[files.indexOf('0176_retention_prune_indexes.sql') + 1]).toBe('0177_mail_hot_path_support_indexes.sql');
    const sql = readFileSync(join(process.cwd(), 'migrations/0177_mail_hot_path_support_indexes.sql'), 'utf8');
    expect(sql).toMatch(/^--\s*no-transaction/m);
    // Full statements: a substring check would still pass if a partial
    // `WHERE is_deleted = false` predicate came back (RI cannot use it).
    expect(sql).toContain(`CREATE INDEX CONCURRENTLY IF NOT EXISTS provider_operations_resource_idx
  ON provider_operations (resource_id, user_id, account_id)
  WHERE resource_id IS NOT NULL;`);
    expect(sql).toContain(`CREATE INDEX CONCURRENTLY IF NOT EXISTS provider_operations_provider_message_idx
  ON provider_operations (user_id, account_id, (payload->>'providerMessageId'))
  WHERE (payload->>'providerMessageId') IS NOT NULL;`);
    expect(sql).toContain(`CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_fk_conversation_owner_idx
  ON messages (conversation_id, conversation_user_id, account_id);`);
    expect(sql).toContain(`CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_fk_logical_owner_idx
  ON messages (logical_message_id, conversation_user_id, account_id);`);
    expect(sql).not.toMatch(/messages_fk_(conversation|logical)_owner_idx[\s\S]{0,300}is_deleted/);
    expect(sql).not.toMatch(/DROP\s+(TABLE|COLUMN)|DELETE\s+FROM|UPDATE\s+\w+/i);
  });

  it('adds ordered mail-list indexes in 0181 after 0180 without rewriting rows', () => {
    const files = readdirSync(join(process.cwd(), 'migrations')).filter(name => name.endsWith('.sql')).sort();
    expect(files).toContain('0181_mail_list_order_index.sql');
    expect(files.indexOf('0181_mail_list_order_index.sql')).toBeGreaterThan(files.indexOf('0180_mail_search_predicate_indexes.sql'));
    const sql = readFileSync(join(process.cwd(), 'migrations/0181_mail_list_order_index.sql'), 'utf8');
    expect(sql).toMatch(/^--\s*no-transaction/m);
    // Complete statements: the list index must keep its archive predicate so
    // the ordered scan cannot return archived rows the caller filters anyway.
    expect(sql).toContain(`CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_account_list_order_idx
  ON messages (account_id, date DESC NULLS LAST, id DESC)
  WHERE is_deleted = false AND is_archived = false;`);
    expect(sql).toContain(`CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_account_archive_order_idx
  ON messages (account_id, date DESC NULLS LAST, id DESC)
  WHERE is_deleted = false;`);
    expect(sql).not.toMatch(/DROP\s+(TABLE|COLUMN)|DELETE\s+FROM|UPDATE\s+\w+/i);
  });

  it('adds worker backlog indexes in 0182 after 0181 without rewriting rows', () => {
    const files = readdirSync(join(process.cwd(), 'migrations')).filter(name => name.endsWith('.sql')).sort();
    expect(files[files.indexOf('0181_mail_list_order_index.sql') + 1]).toBe('0182_worker_backlog_indexes.sql');
    const sql = readFileSync(join(process.cwd(), 'migrations/0182_worker_backlog_indexes.sql'), 'utf8');
    expect(sql).toMatch(/^--\s*no-transaction/m);
    // Complete statements: each partial predicate is what makes the index
    // match its worker query, so dropping or widening one must fail here.
    expect(sql).toContain(`CREATE INDEX CONCURRENTLY IF NOT EXISTS provider_rule_deferred_claim_idx
  ON provider_rule_deferred_messages (available_at, created_at)
  WHERE dispatch_state IN ('pending', 'dispatching') AND action_started_at IS NULL;`);
    expect(sql).toContain(`CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_conversation_ingest_failures_next_attempt
  ON conversation_ingest_failures (next_attempt_at)
  WHERE resolved_at IS NULL;`);
    expect(sql).toContain(`CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_snippet_backlog_idx
  ON messages (account_id, folder, date DESC)
  WHERE snippet_attempted_at IS NULL AND (snippet IS NULL OR snippet = '');`);
    expect(sql).toContain(`CREATE INDEX CONCURRENTLY IF NOT EXISTS scheduled_mail_uncertain_idx
  ON scheduled_mail (updated_at, id)
  WHERE state = 'uncertain';`);
    expect(sql).toContain(`CREATE INDEX CONCURRENTLY IF NOT EXISTS calendar_sync_changes_created_idx
  ON calendar_sync_changes (calendar_id, created_at);`);
    expect(sql).toContain(`CREATE INDEX CONCURRENTLY IF NOT EXISTS contact_sync_changes_created_idx
  ON contact_sync_changes (address_book_id, created_at);`);
    expect(sql.match(/CREATE INDEX CONCURRENTLY/g)).toHaveLength(6);
    const statements = sql.split('\n').filter(line => !line.trim().startsWith('--')).join('\n');
    expect(statements).not.toMatch(/DROP\s+(TABLE|COLUMN|INDEX)|DELETE\s+FROM|UPDATE\s+\w+/i);
  });

  it('indexes the contacts list order, per-book counts and lower(primary_email) lookup in 0183 after 0182', () => {
    const files = readdirSync(join(process.cwd(), 'migrations')).filter(name => name.endsWith('.sql')).sort();
    expect(files[files.indexOf('0182_worker_backlog_indexes.sql') + 1]).toBe('0183_contact_list_and_lookup_indexes.sql');
    const sql = readFileSync(join(process.cwd(), 'migrations/0183_contact_list_and_lookup_indexes.sql'), 'utf8');
    expect(sql).toMatch(/^--\s*no-transaction/m);
    // Complete statements: the expressions and the DESC direction must match
    // what the list query and the duplicate lookup actually ask for.
    expect(sql).toContain(`CREATE INDEX CONCURRENTLY IF NOT EXISTS contacts_user_list_order_idx
  ON contacts (
    user_id,
    is_auto,
    send_count DESC,
    lower(COALESCE(display_name, primary_email, '')),
    id
  );`);
    expect(sql).toContain(`CREATE INDEX CONCURRENTLY IF NOT EXISTS contacts_book_user_count_idx
  ON contacts (address_book_id, user_id);`);
    expect(sql).toContain(`CREATE INDEX CONCURRENTLY IF NOT EXISTS contacts_book_lower_primary_email_idx
  ON contacts (address_book_id, lower(primary_email))
  WHERE primary_email IS NOT NULL;`);
    const route = readFileSync(join(process.cwd(), 'src/routes/contacts.ts'), 'utf8');
    expect(route).toContain("lower(coalesce(c.display_name, c.primary_email, '')) ASC");
    expect(route).toContain('lower(primary_email) = $2');
    expect(sql).not.toMatch(/DROP\s+(TABLE|COLUMN|INDEX)|DELETE\s+FROM|UPDATE\s+\w+/i);
  });

  it('separates Gmail label and message push hints in 0185 after 0184', () => {
    const files = readdirSync(join(process.cwd(), 'migrations')).filter(name => name.endsWith('.sql')).sort();
    expect(files.indexOf('0185_provider_sync_hint_mail_scopes.sql')).toBeGreaterThan(files.indexOf('0183_contact_list_and_lookup_indexes.sql'));
    const sql = readFileSync(join(process.cwd(), 'migrations/0185_provider_sync_hint_mail_scopes.sql'), 'utf8');
    // The complete constraint: every pre-existing value stays allowed, so old rows
    // and old `mail` hints keep working after the deploy.
    expect(sql).toContain("CHECK (resource_type IN ('mail', 'calendar', 'contacts', 'mail_labels', 'mail_messages'))");
    expect(sql).not.toMatch(/DROP\s+(TABLE|COLUMN)|DELETE\s+FROM|UPDATE\s+\w+/i);
  });

  it('indexes the graph legacy binding anti-join in 0184 after 0183 without rewriting rows', () => {
    const files = readdirSync(join(process.cwd(), 'migrations')).filter(name => name.endsWith('.sql')).sort();
    expect(files[files.indexOf('0183_contact_list_and_lookup_indexes.sql') + 1]).toBe('0184_graph_binding_legacy_lookup.sql');
    const sql = readFileSync(join(process.cwd(), 'migrations/0184_graph_binding_legacy_lookup.sql'), 'utf8');
    expect(sql).toMatch(/^--\s*no-transaction/m);
    // The anti-join enters on (legacy_message_id, account_id) with status 'bound';
    // the partial predicate must match what visiblePhysicalMessageSql requires.
    expect(sql).toContain(`CREATE INDEX CONCURRENTLY IF NOT EXISTS graph_legacy_message_bindings_legacy_lookup_idx
  ON graph_legacy_message_bindings (legacy_message_id, account_id)
  WHERE status = 'bound';`);
    expect(sql).not.toMatch(/DROP\s+(TABLE|COLUMN|INDEX)|DELETE\s+FROM|UPDATE\s+\w+/i);
  });

  it('indexes every mail search arm concurrently in 0180 after 0179 without rewriting rows', () => {
    const files = readdirSync(join(process.cwd(), 'migrations')).filter(name => name.endsWith('.sql')).sort();
    expect(files[files.indexOf('0179_graph_legacy_repair_reopen.sql') + 1]).toBe('0180_mail_search_predicate_indexes.sql');
    const sql = readFileSync(join(process.cwd(), 'migrations/0180_mail_search_predicate_indexes.sql'), 'utf8');
    expect(sql).toMatch(/^--\s*no-transaction/m);
    for (const index of [
      'messages_to_addresses_trgm_idx',
      'messages_cc_addresses_trgm_idx',
      'messages_snippet_trgm_idx',
      'messages_body_text_trgm_idx',
      'messages_body_fts_capped_idx',
      'messages_body_html_stripped_trgm_idx',
    ]) expect(sql).toContain(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${index}`);
    const statements = sql.split('\n').filter(line => !line.trim().startsWith('--')).join('\n');
    expect(statements).not.toMatch(/DROP\s|DELETE FROM|UPDATE\s+\w+|ALTER TABLE/i);
  });

  it('keeps historical 0002 byte-identical to upstream checkout', () => {
    const current = readFileSync(join(process.cwd(), 'migrations/0002_subject_threading.sql'));
    expect(createHash('sha256').update(current).digest('hex')).toBe('b38fc30e6626f4e8a75819263b31531945a164f36e6a86f1ce0d301b3b421116');
  });

  it('contains tenant composite constraints in the repair migration', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0055_conversation_tenant_constraints.sql'), 'utf8');
    expect(sql).toContain('fk_logical_conversation_owner');
    expect(sql).toContain('fk_provider_mapping_conversation_owner');
    expect(sql).toContain('fk_message_conversation_owner');
  });

  it('adds no-message-id race protection and tenant-safe parent edges', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0061_conversation_identity_race_and_parent_tenant.sql'), 'utf8');
    expect(sql).toContain('uq_logical_messages_user_no_message_id_fingerprint');
    expect(sql).toContain('fk_logical_parent_owner');
    expect(sql).toContain('REFERENCES logical_messages(id, user_id)');
  });


  it('adds account-bound conversation identity and graph constraints in migration 0062', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0062_conversation_account_identity.sql'), 'utf8');
    expect(sql).toContain('ALTER TABLE logical_messages ADD COLUMN IF NOT EXISTS account_id UUID');
    expect(sql).toContain('ce_lm_map');
    expect(sql).toContain('fk_logical_parent_account');
    expect(sql).toContain('uq_logical_messages_account_canonical_collision');
    expect(sql).toContain('fk_message_conversation_account');
  });

  it('records durable calendar change tombstones for incremental CalDAV sync', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0065_calendar_sync_changes.sql'), 'utf8');
    expect(sql).toContain('calendar_sync_changes');
    expect(sql).toContain("TG_OP = 'DELETE'");
    expect(sql).toContain('calendar_events_sync_change');
  });

  it('keeps invitation senders referentially intact until their events are cancelled', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0067_calendar_event_invitations.sql'), 'utf8');
    expect(sql).toContain('invite_account_id UUID REFERENCES email_accounts(id) ON DELETE RESTRICT');
  });

  it('indexes both optional contact date fields used by the virtual calendar', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0068_contact_dates.sql'), 'utf8');
    expect(sql).toContain('contacts_user_birthday_idx');
    expect(sql).toContain('contacts_user_anniversary_idx');
  });

  it('adds the labelled contact-date projection for CardDAV round-trips', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0074_contact_dates_multi.sql'), 'utf8');
    expect(sql).toContain('contact_dates JSONB NOT NULL DEFAULT');
    expect(sql).toContain("'Birthday'");
    expect(sql).toContain("'Anniversary'");
  });

  it('stores one durable inbound calendar projection per physical message row', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0071_inbound_calendar_invitations.sql'), 'utf8');
    expect(sql).toContain('message_id UUID PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE');
    expect(sql).toContain("CHECK (method IN ('REQUEST', 'CANCEL'))");
    expect(sql).toContain("(method = 'REQUEST' AND state = 'pending')");
    expect(sql).toContain("(method = 'CANCEL' AND state = 'cancelled')");
    expect(sql).toContain('sequence INTEGER NOT NULL DEFAULT 0 CHECK (sequence >= 0)');
    expect(sql).toContain('raw_ical TEXT NOT NULL CHECK (octet_length(raw_ical) <= 1048576)');
    expect(sql).toContain('parsed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()');
    expect(sql).toContain('updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()');
    expect(sql).toContain('inbound_calendar_invitations_uid_idx');
    expect(sql).toContain('ON inbound_calendar_invitations (uid, recurrence_id)');
  });

  it('records migration checksums in the runner', () => {
    const source = readFileSync(join(process.cwd(), 'src/services/migrations.ts'), 'utf8');
    expect(source).toContain('sha256');
    expect(source).toContain('Migration checksum mismatch');
  });

  it('migrates calendar source URLs to user-scoped fingerprints before encryption', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0072_calendar_source_url_secrets.sql'), 'utf8');
    expect(createHash('sha256').update(sql).digest('hex')).toBe('b780dd8872d45ae32ea93a5ee34e67747de64bffb92f89b85616acc07e5bdce1');
    expect(sql).toContain('CREATE EXTENSION IF NOT EXISTS pgcrypto');
    expect(sql).toContain("digest(url, 'sha256')");
    expect(sql).toContain('calendar_source_url_fingerprint_trigger');
    expect(sql).toContain('DROP CONSTRAINT IF EXISTS calendar_import_sources_user_id_url_key');
    expect(sql).toContain('calendar_import_sources_user_url_fingerprint_key');
    expect(sql).toContain('ALTER COLUMN url_fingerprint SET NOT NULL');
    expect(sql).toContain('Legacy writers may omit the new column');
  });

  it('installs a no-bypass plaintext URL guard in the forward repair migration', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0073_calendar_source_url_plaintext_guard.sql'), 'utf8');
    expect(sql).toContain("ERRCODE = '23514'");
    expect(sql).toContain('Calendar source URLs must be encrypted before storage');
    expect(sql).toContain('NEW.url NOT LIKE \'enc:v1:%\'');
    expect(sql).toContain('CREATE TRIGGER calendar_source_url_fingerprint_trigger');
  });

  it('keeps contact-date migration identity unique after the existing 0072 migrations', () => {
    const sourceMigrations = readdirSync(join(process.cwd(), 'migrations')).filter(name => name.startsWith('0072_'));
    expect(sourceMigrations).toContain('0072_calendar_source_url_secrets.sql');
    expect(sourceMigrations).not.toContain('0072_contact_dates_multi.sql');
    expect(readFileSync(join(process.cwd(), 'migrations/0074_contact_dates_multi.sql'), 'utf8')).toContain('contact_dates JSONB NOT NULL DEFAULT');
  });

  it('creates a tenant-scoped push device registry with unique per-user device ids', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0084_push_devices.sql'), 'utf8');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS push_devices');
    expect(sql).toContain('user_id        UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE');
    expect(sql).toContain('UNIQUE (user_id, device_id)');
    expect(sql).toContain('push_devices_user_active_idx');
    expect(sql).toContain('push_devices_token_prefix_idx');
    expect(sql).toContain('push_devices_last_seen_idx');
  });

  it('adds owner-token invitation outbox claims for overlap-safe delivery', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0085_calendar_invitation_outbox_claim.sql'), 'utf8');
    expect(sql).toContain("'processing'");
    expect(sql).toContain('claim_token UUID');
    expect(sql).toContain('claim_expires_at TIMESTAMPTZ');
    expect(sql).toContain('calendar_invitation_outbox_claim_idx');
  });

  it('preserves invitation retries when their event is deleted', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0086_calendar_invitation_outbox_deleted_event.sql'), 'utf8');
    expect(sql).toContain('ALTER COLUMN event_id DROP NOT NULL');
    expect(sql).toContain('DROP CONSTRAINT IF EXISTS calendar_invitation_outbox_event_id_fkey');
    expect(sql).toContain('REFERENCES calendar_events(id) ON DELETE SET NULL');
  });

  it('marks recoverable final invitation checkpoints in migration 0088', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0088_calendar_invitation_outbox_completion_checkpoint.sql'), 'utf8');
    expect(sql).toContain('completion_checkpointed_at TIMESTAMPTZ');
    expect(sql).toContain('calendar_invitation_outbox_completion_checkpoint_idx');
  });

  it('persists uncertain invitation dispatches before SMTP', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0089_calendar_invitation_outbox_uncertain_dispatch.sql'), 'utf8');
    expect(sql).toContain("'uncertain'");
    expect(sql).toContain('dispatch_action JSONB');
    expect(sql).toContain('dispatch_started_at TIMESTAMPTZ');
    expect(sql).toContain('calendar_invitation_outbox_uncertain_dispatch_idx');
  });

  it('keeps the current cancellation outbox reference with its calendar event', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0090_calendar_cancellation_outbox_reference.sql'), 'utf8');
    expect(sql).toContain('cancellation_outbox_id UUID');
    expect(sql).toContain('REFERENCES calendar_invitation_outbox(id) ON DELETE SET NULL');
    expect(sql).toContain('calendar_events_cancellation_outbox_idx');
  });

  it('stores historical UIDVALIDITY for destructive draft identity checks', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0091_draft_uidvalidity_identity.sql'), 'utf8');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS draft_uid_validity BIGINT');
    expect(sql).toContain('messages_draft_identity_idx');
  });

  it('preserves editable draft composition and reply metadata', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0093_draft_composition_metadata.sql'), 'utf8');
    expect(sql).toContain('draft_alias_id UUID');
    expect(sql).toContain('draft_in_reply_to TEXT');
    expect(sql).toContain('draft_composition JSONB');
  });

  it('retains private BCC recipients for persisted drafts', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0092_draft_bcc_addresses.sql'), 'utf8');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS draft_bcc_addresses JSONB');
  });

  it('creates durable tenant-scoped send idempotency intents', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0087_send_idempotency.sql'), 'utf8');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS send_idempotency');
    expect(sql).toContain('REFERENCES users(id) ON DELETE CASCADE');
    expect(sql).toContain('PRIMARY KEY (user_id, idempotency_key)');
    expect(sql).toContain("'pending', 'uncertain', 'completed'");
    expect(sql).toContain('send_idempotency_reconciliation_idx');
  });

  it('adds a partial logical-message lookup index for non-deleted physical copies', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0060_conversation_logical_message_lookup_index.sql'), 'utf8');
    expect(sql).toContain('ON messages(logical_message_id, date DESC NULLS LAST, id DESC)');
    expect(sql).toContain('WHERE is_deleted = false AND logical_message_id IS NOT NULL');
  });

  it('stores the STATUS UIDNEXT watermark for folder freshness', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0094_folder_uidnext_status.sql'), 'utf8');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS uid_next BIGINT');
  });

  it('creates the per-user antispam classifier schema', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0095_spam_classifier_v2.sql'), 'utf8');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS spam_models');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS token_counts');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS antispam_enabled BOOLEAN NOT NULL DEFAULT false');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS trusted_authserv_id VARCHAR(255)');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS spam_training_deletions');
  });

  it('creates the per-account maintenance state table for one-time repairs', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0096_account_maintenance_state.sql'), 'utf8');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS account_maintenance_state');
    expect(sql).toContain('PRIMARY KEY (account_id, key)');
    expect(sql).toContain('REFERENCES email_accounts(id) ON DELETE CASCADE');
  });

  it('adds distinct-message maturity counters to the spam model', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0097_spam_model_usable_counts.sql'), 'utf8');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS usable_spam BIGINT NOT NULL DEFAULT 0');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS usable_ham BIGINT NOT NULL DEFAULT 0');
  });

  it('adds a stable training identity to the spam training log', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0098_spam_training_identity.sql'), 'utf8');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS training_identity TEXT');
    expect(sql).toContain('idx_spam_training_log_user_identity');
    expect(sql).toContain("'mid:'");
    expect(sql).toContain("'copy:'");
  });

  it('applies one normalization rule for identities in SQL and TypeScript', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0098_spam_training_identity.sql'), 'utf8');
    // Collapse whitespace + lowercase + trim, exactly like trainingIdentityFor.
    expect(sql).toContain("regexp_replace(lower(COALESCE");
    expect(sql).toContain("'\\s+', ' ', 'g'");
  });

  it('re-derives identities for databases that applied the first 0098 revision', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0099_spam_identity_rederivation.sql'), 'utf8');
    expect(sql).toContain('UPDATE spam_training_log');
    expect(sql).toContain('idx_spam_training_log_user_identity');
  });

  it('stores the final blended antispam score alongside the ML probability', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0100_message_spam_score_blended.sql'), 'utf8');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS spam_score_blended FLOAT');
  });

  it('accepts the replaced unreleased 0098 checksum so applied dev databases keep booting', () => {
    const source = readFileSync(join(process.cwd(), 'src/services/migrations.ts'), 'utf8');
    expect(source).toContain('0098_spam_training_identity');
    expect(source).toContain('82716d8414acd5f2a26fad940165827df0e48cc676a38ac20fd1a96ccb5b0ded');
  });

  it('adds the provider layer additively without forcing a transport', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0101_provider_layer.sql'), 'utf8');
    // Every new object is created conditionally, so a fresh install and an
    // upgrade from 0100 both converge on the same schema.
    for (const table of [
      'provider_connections', 'oauth_grants', 'account_notice_preferences',
      'account_integrations', 'source_connections', 'integration_collections',
      'remote_object_links', 'provider_operations', 'sync_states',
    ]) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
    }
    // New account columns are nullable or defaulted; nothing rewrites protocol.
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS mail_transport VARCHAR(32)');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS migration_required BOOLEAN NOT NULL DEFAULT false');
    expect(sql).not.toMatch(/UPDATE\s+email_accounts\s+SET\s+mail_transport/i);
    expect(sql).not.toMatch(/UPDATE\s+email_accounts\s+SET\s+migration_required/i);
    // The owner composite keys are what stop a child row from mixing users.
    expect(sql).toContain('account_notice_preferences_account_owner_fk');
    expect(sql).toContain('REFERENCES email_accounts(id, user_id)');
    // Widening the calendar/address-book source check stays backward compatible.
    expect(sql).toContain("CHECK (source IN ('local', 'caldav', 'ical_url', 'microsoft', 'google'))");
  });

  it('adds operation claims, sync leases and the domain outbox without rewriting rows', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0102_operation_journal_and_outbox.sql'), 'utf8');
    // Claim ownership and the monotonic fencing token the journal relies on.
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS claim_token UUID');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS generation BIGINT NOT NULL DEFAULT 1');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS result JSONB');
    // Sync-run ownership and failure timestamps.
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS running_owner TEXT');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS last_error_at TIMESTAMPTZ');
    // Outbox idempotency is enforced by the database, not by the caller.
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS domain_outbox');
    expect(sql).toContain('UNIQUE (user_id, topic, dedupe_key)');
    expect(sql).toContain("CHECK (status IN ('pending', 'processing', 'done', 'failed'))");
    // Expand-only: the migration defines no data rewrite.
    expect(sql).not.toMatch(/UPDATE\s+provider_operations/i);
    expect(sql).not.toMatch(/UPDATE\s+sync_states/i);
  });

  it('stores OAuth authorization flows hashed, single-use and owner-scoped', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0103_oauth_authorization_flows.sql'), 'utf8');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS oauth_authorization_flows');
    // Only a hash of the one-time state is stored, and it is unique.
    expect(sql).toContain('state_hash          TEXT NOT NULL UNIQUE');
    expect(sql).toContain('oauth_authorization_flows_account_owner_fk');
    expect(sql).toContain('REFERENCES email_accounts(id, user_id)');
    expect(sql).toContain("CHECK (status IN ('pending', 'exchanging', 'completed', 'failed', 'expired', 'cancelled'))");
    expect(sql).toContain("CHECK (auth_flow IN ('browser', 'device_code'))");
  });

  it('adds a single-flight refresh lease to OAuth grants', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0104_oauth_grant_refresh_lease.sql'), 'utf8');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS refresh_lease_owner TEXT');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS refresh_lease_expires_at TIMESTAMPTZ');
    expect(sql).toContain('oauth_grants_refresh_lease_idx');
    // Expand-only: no token is rewritten by the migration.
    expect(sql).not.toMatch(/UPDATE\s+oauth_grants/i);
  });

  it('adds per-collection DAV visibility with a behaviour-preserving default', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0105_collection_dav_mode.sql'), 'utf8');
    // Defaulting to read_write keeps existing local collections exactly as they were.
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS dav_mode VARCHAR(16) NOT NULL DEFAULT 'read_write'");
    expect(sql).toContain('calendars_dav_mode_check');
    expect(sql).toContain('address_books_dav_mode_check');
    expect(sql).toContain("CHECK (dav_mode IN ('off', 'read_only', 'read_write'))");
    expect(sql).toContain('calendars_user_dav_idx');
    expect(sql).toContain('address_books_user_dav_idx');
    // Expand-only: no collection is rewritten by the migration.
    expect(sql).not.toMatch(/UPDATE\s+calendars/i);
    expect(sql).not.toMatch(/UPDATE\s+address_books/i);
  });

  it('adds a per-credential DAV ceiling with a preserving default', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0106_dav_credential_max_mode.sql'), 'utf8');
    // Defaulting to read_write keeps every existing device password as capable as before.
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS max_dav_mode VARCHAR(16) NOT NULL DEFAULT 'read_write'");
    expect(sql).toContain('dav_app_passwords_max_dav_mode_check');
    expect(sql).toContain("CHECK (max_dav_mode IN ('read_only', 'read_write'))");
    // Expand-only: no credential is rewritten by the migration.
    expect(sql).not.toMatch(/UPDATE\s+dav_app_passwords/i);
  });

  it('adds a lease-owned native provider rule read queue without rewriting messages', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0121_provider_rule_deferred_queue.sql'), 'utf8');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS provider_rule_deferred_messages');
    expect(sql).toContain('UNIQUE (message_id)');
    expect(sql).toContain('lease_owner TEXT');
    expect(sql).toContain("transport IN ('gmail_api', 'microsoft_graph')");
    expect(sql).not.toMatch(/UPDATE\s+messages/i);
  });

  it('binds CardDAV books to one source and adds a fenced source lease', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0122_carddav_source_ownership_and_leases.sql'), 'utf8');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS source_connection_id UUID REFERENCES source_connections(id) ON DELETE CASCADE');
    expect(sql).toContain('HAVING count(DISTINCT sc.id) = 1');
    expect(sql).toContain('address_books_carddav_source_url_key');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS carddav_source_sync_leases');
    expect(sql).toContain('generation BIGINT NOT NULL DEFAULT 1');
  });

  it('persists Gmail baseline generations without rewriting messages', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0123_gmail_baseline_generations.sql'), 'utf8');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS gmail_baseline_runs');
    expect(sql).toContain("status IN ('active', 'completed', 'abandoned')");
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS gmail_baseline_seen');
    expect(sql).toContain('PRIMARY KEY (baseline_run_id, provider_message_id)');
    expect(sql).not.toMatch(/UPDATE\s+messages/i);
  });

  it('records whether stored provider headers are complete without rewriting messages', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0124_message_header_completeness.sql'), 'utf8');
    expect(sql).toContain('parsed_headers_complete BOOLEAN NOT NULL DEFAULT false');
    expect(sql).not.toMatch(/UPDATE\s+messages/i);
  });

  it('keeps verified Graph legacy aliases separate from provider identities', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0126_graph_legacy_message_bindings.sql'), 'utf8');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS graph_legacy_message_bindings');
    expect(sql).toContain('legacy_message_id UUID PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE');
    expect(sql).toContain("status IN ('bound', 'needs_review')");
    expect(sql).not.toMatch(/UPDATE\s+messages/i);
  });

  it('separates current OAuth-token scopes from consent history without guessing legacy grants', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0127_oauth_grant_current_scopes.sql'), 'utf8');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS current_scopes TEXT[]');
    expect(sql).not.toMatch(/UPDATE\s+oauth_grants/i);
  });

  it('keeps calendar presentation preferences user-scoped and independent of provider mutations', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0129_calendar_presentation_preferences.sql'), 'utf8');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS user_calendar_source_preferences');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS user_calendar_presentation_preferences');
    expect(sql).toContain('PRIMARY KEY (user_id, source_id)');
    expect(sql).toContain('PRIMARY KEY (user_id, calendar_id)');
    expect(sql).not.toMatch(/UPDATE\s+calendars/i);
  });

  it('separates Gmail rule, reader and attachment-metadata completeness', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0130_gmail_message_completeness.sql'), 'utf8');
    expect(sql).toContain('gmail_rule_body_complete BOOLEAN NOT NULL DEFAULT false');
    expect(sql).toContain('gmail_reader_body_complete BOOLEAN NOT NULL DEFAULT false');
    expect(sql).toContain('gmail_attachment_metadata_complete BOOLEAN NOT NULL DEFAULT false');
  });

  it('persists Graph attachment metadata completeness independently of body cache', () => {
    const sql = readFileSync(join(process.cwd(), 'migrations/0132_graph_attachment_metadata_completeness.sql'), 'utf8');
    expect(sql).toContain('graph_attachment_metadata_complete BOOLEAN NOT NULL DEFAULT false');
  });

  it('widens the OAuth flow purpose CHECK to accept account_enable', () => {
    // AUTH-01: the route-level allow-list was not the only gate — 0103's CHECK rejected account_enable too, so
    // a reconnect flow could never be persisted. The fix must widen the constraint, not rewrite 0103.
    const sql = readFileSync(join(process.cwd(), 'migrations/0115_oauth_account_enable_purpose.sql'), 'utf8');
    expect(sql).toContain('oauth_authorization_flows_purpose_check');
    expect(sql).toContain("'account_enable'");
    // Additive: it must not drop or rewrite rows.
    expect(sql).not.toMatch(/DELETE\s+FROM\s+oauth_authorization_flows/i);
    expect(sql).not.toMatch(/UPDATE\s+oauth_authorization_flows/i);
  });

  it('deduplicates unresolved ingest failures and adds partial unique index in 0169 after 0168', () => {
    const files = readdirSync(join(process.cwd(), 'migrations')).filter(name => name.endsWith('.sql')).sort();
    expect(files[files.indexOf('0168_alias_default_recipients.sql') + 1]).toBe('0169_deduplicate_conversation_ingest_failures.sql');
    const sql = readFileSync(join(process.cwd(), 'migrations/0169_deduplicate_conversation_ingest_failures.sql'), 'utf8');
    expect(sql).toMatch(/^--\s*no-transaction/m);
    expect(sql).toContain('m.logical_message_id IS NOT NULL');
    expect(sql).toContain('ROW_NUMBER() OVER');
    expect(sql).toContain('ranked.rank > 1');
    expect(sql).toContain('CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_conversation_ingest_failures_unresolved_lookup');
    expect(sql).toContain('WHERE resolved_at IS NULL AND message_row_id IS NOT NULL');
  });

  it('exposes external collections over CalDAV and CardDAV in 0170 after 0169', () => {
    const files = readdirSync(join(process.cwd(), 'migrations')).filter(name => name.endsWith('.sql')).sort();
    expect(files[files.indexOf('0169_deduplicate_conversation_ingest_failures.sql') + 1]).toBe('0170_expose_external_collections_over_dav.sql');
    const sql = readFileSync(join(process.cwd(), 'migrations/0170_expose_external_collections_over_dav.sql'), 'utf8');
    expect(sql).toContain("UPDATE calendars\n   SET dav_mode = 'read_write'");
    expect(sql).toContain("UPDATE address_books\n   SET dav_mode = 'read_write'");
    expect(sql).toContain("UPDATE integration_collections\n   SET dav_mode = 'read_write'");
    expect(sql).toContain("WHERE dav_mode = 'off'");
  });

  it('archives duplicate recovery emails before enforcing determinism in 0174', () => {
    const files = readdirSync(join(process.cwd(), 'migrations')).filter(name => name.endsWith('.sql')).sort();
    expect(files[files.indexOf('0173_calendar_notify_mode.sql') + 1]).toBe('0174_recovery_email_verification.sql');
    const sql = readFileSync(join(process.cwd(), 'migrations/0174_recovery_email_verification.sql'), 'utf8');
    // Existing duplicates are preserved for operators, not silently deleted.
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS recovery_email_conflicts');
    expect(sql).toContain('INSERT INTO recovery_email_conflicts');
    expect(sql).toContain('ROW_NUMBER() OVER (PARTITION BY recovery_email');
    expect(sql).toContain('SET recovery_email = NULL');
    // The reset lookup relies on at most one owner per address.
    expect(sql).toContain('CREATE UNIQUE INDEX IF NOT EXISTS users_recovery_email_unique_idx');
    expect(sql).toContain('WHERE recovery_email IS NOT NULL');
    // Pending changes store only a token hash and require opening the mailed link.
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS recovery_email_change_tokens');
    expect(sql).toContain('token_hash VARCHAR(64) NOT NULL UNIQUE');
    expect(sql).not.toMatch(/DELETE\s+FROM\s+users/i);
  });
});
  it('serializes in-flight mail action claims per message after the current chain', () => {
    const files = readdirSync(join(process.cwd(), 'migrations')).filter(name => name.endsWith('.sql')).sort();
    expect(files.indexOf('0188_mail_action_claims.sql')).toBeGreaterThan(files.indexOf('0186_mail_folder_empty_jobs.sql'));
    const sql = readFileSync(join(process.cwd(), 'migrations/0188_mail_action_claims.sql'), 'utf8');
    // The guard is partial: one row per message while a mail action is live.
    expect(sql).toContain('CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS provider_operations_mail_action_inflight_idx');
    expect(sql).toContain('ON provider_operations (user_id, resource_id)');
    expect(sql).toContain("operation LIKE 'mail-action:%'");
    expect(sql).toContain("status IN ('pending', 'in_flight')");
    // Additive only: no row rewrite and no existing object dropped.
    expect(sql).not.toMatch(/UPDATE\s+provider_operations|DELETE\s+FROM|DROP\s+/i);
  });

  it('adds a durable, resumable native folder-empty job after the current chain', () => {
    const files = readdirSync(join(process.cwd(), 'migrations')).filter(name => name.endsWith('.sql')).sort();
    expect(files[files.indexOf('0185_provider_sync_hint_mail_scopes.sql') + 1]).toBe('0186_mail_folder_empty_jobs.sql');
    const sql = readFileSync(join(process.cwd(), 'migrations/0186_mail_folder_empty_jobs.sql'), 'utf8');
    expect(sql).toContain('CREATE TABLE mail_folder_empty_jobs');
    expect(sql).toContain('UNIQUE (account_id, folder)');
    expect(sql).toContain("CHECK (state IN ('pending', 'running', 'completed', 'failed'))");
    expect(sql).toContain('FOREIGN KEY (account_id, user_id) REFERENCES email_accounts(id, user_id) ON DELETE CASCADE');
    // A job table only: the migration must not touch mail rows.
    expect(sql).not.toMatch(/UPDATE\s+messages|DELETE\s+FROM|DROP\s+/i);
  });
  it('adds the unresolved-cid body marker after the current chain without rewriting rows', () => {
    const files = readdirSync(join(process.cwd(), 'migrations')).filter(name => name.endsWith('.sql')).sort();
    expect(files.indexOf('0189_message_body_cid_marker.sql')).toBeGreaterThan(files.indexOf('0186_mail_folder_empty_jobs.sql'));
    const sql = readFileSync(join(process.cwd(), 'migrations/0189_message_body_cid_marker.sql'), 'utf8');
    // Nullable column: old rows stay valid and the default is "not marked".
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS body_cid_unresolved_at TIMESTAMPTZ');
    // The existing cache trigger keeps its behaviour and clears the stale marker.
    expect(sql).toContain('CREATE OR REPLACE FUNCTION track_message_body_cache()');
    expect(sql).toContain('NEW.body_cache_refreshed_at := clock_timestamp()');
    expect(sql).toContain('NEW.body_cid_unresolved_at := NULL');
    expect(sql).not.toMatch(/UPDATE\s+messages|DELETE\s+FROM|DROP\s+/i);
  });

  it('maintains a contact dates flag and its partial index in 0187 after 0186', () => {
    const files = readdirSync(join(process.cwd(), 'migrations')).filter(name => name.endsWith('.sql')).sort();
    expect(files[files.indexOf('0186_mail_folder_empty_jobs.sql') + 1]).toBe('0187_contact_dates_flag.sql');
    const sql = readFileSync(join(process.cwd(), 'migrations/0187_contact_dates_flag.sql'), 'utf8');
    expect(sql).toMatch(/^--\s*no-transaction/m);
    // A stored generated column is the predicate itself, so no writer can forget it.
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS has_dates BOOLEAN');
    expect(sql).toContain("jsonb_typeof(contact_dates) = 'array' AND jsonb_array_length(contact_dates) > 0");
    expect(sql).toContain(`CREATE INDEX CONCURRENTLY IF NOT EXISTS contacts_user_has_dates_idx
  ON contacts (user_id)
  WHERE has_dates;`);
    expect(sql).not.toMatch(/DROP\s+(TABLE|COLUMN|INDEX)|DELETE\s+FROM|UPDATE\s+\w+/i);
  });

it('adds CE supporting indexes in 0190 after 0188 without rewriting rows', () => {
  const files = readdirSync(join(process.cwd(), 'migrations')).filter(name => name.endsWith('.sql')).sort();
  expect(files).toContain('0190_ce_supporting_indexes.sql');
  expect(files.indexOf('0190_ce_supporting_indexes.sql')).toBeGreaterThan(files.indexOf('0188_mail_action_claims.sql'));
  const sql = readFileSync(join(process.cwd(), 'migrations/0190_ce_supporting_indexes.sql'), 'utf8');
  expect(sql).toMatch(/^--\s*no-transaction/m);
  // Complete statements: a dropped column or predicate must fail this pin.
  expect(sql).toContain(`CREATE INDEX CONCURRENTLY IF NOT EXISTS logical_messages_series_lookup_idx
  ON logical_messages (user_id, account_id, canonical_subject, message_date DESC);`);
  expect(sql).toContain(`CREATE INDEX CONCURRENTLY IF NOT EXISTS unresolved_message_references_pending_idx
  ON unresolved_message_references (user_id, account_id, referenced_message_id)
  WHERE resolved_at IS NULL;`);
  expect(sql).toContain(`CREATE INDEX CONCURRENTLY IF NOT EXISTS unresolved_message_references_resolved_idx
  ON unresolved_message_references (user_id, account_id, resolved_logical_message_id);`);
  expect(sql).toContain(`CREATE INDEX CONCURRENTLY IF NOT EXISTS conversation_evidence_logical_message_idx
  ON conversation_evidence (user_id, account_id, logical_message_id);`);
  // Additive only: no row rewrite and no existing object dropped. Match the
  // statements, not the explanatory comments that quote the served queries.
  const statements = sql.split('\n').filter(line => !line.trimStart().startsWith('--')).join('\n');
  expect(statements).not.toMatch(/DROP\s+(TABLE|COLUMN|INDEX)|DELETE\s+FROM|UPDATE\s+\w+/i);
});

it('adds the provider-operation retention indexes in 0191 after 0190 without rewriting rows', () => {
  const files = readdirSync(join(process.cwd(), 'migrations')).filter(name => name.endsWith('.sql')).sort();
  expect(files.indexOf('0191_provider_operation_retention.sql')).toBeGreaterThan(files.indexOf('0190_ce_supporting_indexes.sql'));
  const sql = readFileSync(join(process.cwd(), 'migrations/0191_provider_operation_retention.sql'), 'utf8');
  expect(sql).toMatch(/^--\s*no-transaction/m);
  expect(sql).toContain(`CREATE INDEX CONCURRENTLY IF NOT EXISTS provider_operations_terminal_retention_idx
  ON provider_operations (updated_at)
  WHERE status IN ('committed', 'accepted_pending', 'failed', 'cancelled');`);
  expect(sql).toContain(`CREATE INDEX CONCURRENTLY IF NOT EXISTS provider_operations_expiry_idx
  ON provider_operations (expires_at)
  WHERE expires_at IS NOT NULL;`);
  const statements = sql.split('\n').filter(line => !line.trimStart().startsWith('--')).join('\n');
  expect(statements).not.toMatch(/DROP\s+(TABLE|COLUMN|INDEX)|DELETE\s+FROM|UPDATE\s+\w+/i);
});

it('matches every CE supporting index to the query predicate it serves', () => {
  const sql = readFileSync(join(process.cwd(), 'migrations/0190_ce_supporting_indexes.sql'), 'utf8');
  const persistence = readFileSync(join(process.cwd(), 'src/services/conversationPersistence.ts'), 'utf8');
  const cases = [
    {
      index: 'logical_messages_series_lookup_idx',
      query: [
        'WHERE lm.user_id = $1 AND lm.account_id = $3 AND lm.canonical_subject = $2',
        'ORDER BY lm.message_date DESC NULLS LAST',
      ],
    },
    {
      index: 'unresolved_message_references_pending_idx',
      query: ['WHERE user_id = $2 AND account_id = $4 AND referenced_message_id = $3 AND resolved_at IS NULL'],
    },
    {
      index: 'unresolved_message_references_resolved_idx',
      query: ['WHERE resolved_logical_message_id = $1 AND user_id = $2 AND account_id = $3'],
    },
    {
      index: 'conversation_evidence_logical_message_idx',
      query: ['DELETE FROM conversation_evidence WHERE user_id = $1 AND account_id = $3 AND logical_message_id = ANY($2::uuid[])'],
    },
  ];
  for (const entry of cases) {
    expect(sql).toContain(entry.index);
    for (const predicate of entry.query) expect(persistence).toContain(predicate);
  }
});

it('drops only zero-usage redundant indexes concurrently in 0192 after 0191', () => {
  const files = readdirSync(join(process.cwd(), 'migrations')).filter(name => name.endsWith('.sql')).sort();
  expect(files.indexOf('0192_drop_unused_indexes.sql')).toBeGreaterThan(files.indexOf('0191_provider_operation_retention.sql'));
  const sql = readFileSync(join(process.cwd(), 'migrations/0192_drop_unused_indexes.sql'), 'utf8');
  expect(sql).toMatch(/^--\s*no-transaction/m);
  for (const index of [
    'idx_messages_threaded_dedup', 'idx_messages_thread_count', 'idx_messages_category',
    'idx_messages_thread_id', 'idx_messages_provider_thread', 'idx_messages_body',
    'idx_messages_norm_subject', 'idx_messages_graph_attachment_metadata_incomplete',
    'idx_logical_messages_user_account_message',
  ]) expect(sql).toContain(`DROP INDEX CONCURRENTLY IF EXISTS ${index};`);
  // Drops only: no rebuild that would block writes, no data change.
  expect(sql).not.toMatch(/CREATE\s+(UNIQUE\s+)?INDEX|DROP\s+TABLE|DELETE\s+FROM|UPDATE\s+\w+/i);
});

it('re-normalises IMAP provider identity in 0193 after 0192 without touching native transports', () => {
  const files = readdirSync(join(process.cwd(), 'migrations')).filter(name => name.endsWith('.sql')).sort();
  expect(files.indexOf('0193_imap_provider_identity_normalization.sql')).toBeGreaterThan(files.indexOf('0192_drop_unused_indexes.sql'));
  const sql = readFileSync(join(process.cwd(), 'migrations/0193_imap_provider_identity_normalization.sql'), 'utf8');
  const statements = sql.split('\n').filter(line => !line.trimStart().startsWith('--')).join('\n');
  // Only the one normalization: the same rule as 0108/0114, no other column and no row removed.
  expect(statements).toMatch(/UPDATE messages m\s+SET provider_message_id = NULL/);
  expect(statements).toContain("COALESCE(a.mail_transport, 'imap_smtp') = 'imap_smtp'");
  expect(statements).not.toMatch(/DELETE\s+FROM|DROP\s+(TABLE|COLUMN|INDEX)|ALTER\s+TABLE/i);
});

it('cascades a provider thread mapping with its conversation in 0194 after 0193', () => {
  const files = readdirSync(join(process.cwd(), 'migrations')).filter(name => name.endsWith('.sql')).sort();
  expect(files.indexOf('0194_provider_mapping_conversation_cascade.sql')).toBeGreaterThan(files.indexOf('0193_imap_provider_identity_normalization.sql'));
  const sql = readFileSync(join(process.cwd(), 'migrations/0194_provider_mapping_conversation_cascade.sql'), 'utf8');
  // Re-created with a cascade: no row rewrite, no column change, no table dropped.
  expect(sql).toMatch(/DROP CONSTRAINT IF EXISTS fk_provider_mapping_conversation_account/);
  expect(sql).toMatch(/REFERENCES conversations\(id, user_id, account_id\)\s+ON DELETE CASCADE/);
  expect(sql).not.toMatch(/DELETE\s+FROM|DROP\s+TABLE|DROP\s+COLUMN|ALTER TABLE messages/i);
});

it('adds a nullable account deletion fence in 0195 after 0194', () => {
  const files = readdirSync(join(process.cwd(), 'migrations')).filter(name => name.endsWith('.sql')).sort();
  expect(files.indexOf('0195_account_deletion_fence.sql')).toBeGreaterThan(files.indexOf('0194_provider_mapping_conversation_cascade.sql'));
  const sql = readFileSync(join(process.cwd(), 'migrations/0195_account_deletion_fence.sql'), 'utf8');
  const statements = sql.split('\n').filter(line => !line.trimStart().startsWith('--')).join('\n');
  // One additive nullable column: no backfill, no default, nothing dropped.
  expect(statements).toContain('ALTER TABLE email_accounts ADD COLUMN IF NOT EXISTS deletion_requested_at TIMESTAMPTZ;');
  expect(statements).not.toMatch(/DELETE\s+FROM|DROP\s+|UPDATE\s+\w+|NOT NULL/i);
});

it('adds a nullable per-request deletion generation in 0196 after 0195', () => {
  const files = readdirSync(join(process.cwd(), 'migrations')).filter(name => name.endsWith('.sql')).sort();
  expect(files.indexOf('0196_account_deletion_generation.sql')).toBeGreaterThan(files.indexOf('0195_account_deletion_fence.sql'));
  const sql = readFileSync(join(process.cwd(), 'migrations/0196_account_deletion_generation.sql'), 'utf8');
  const statements = sql.split('\n').filter(line => !line.trimStart().startsWith('--')).join('\n');
  // The generation is assigned by the delete request, not by a migration default.
  expect(statements).toContain('ALTER TABLE email_accounts ADD COLUMN IF NOT EXISTS deletion_generation UUID;');
  expect(statements).not.toMatch(/DELETE\s+FROM|DROP\s+|UPDATE\s+\w+|NOT NULL|DEFAULT/i);
});
