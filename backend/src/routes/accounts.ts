import { isImapAccount } from '../services/imapTransportGuard.js';
import { resolveMailTransportForSync } from '../services/mailTransportTarget.js';
import { syncGmailMailLabelsForAccount, syncGmailMailMessagesForAccount } from '../services/providers/google/gmailMailSync.js';
import { syncGraphMailFoldersForAccount, syncGraphMailMessagesForAccount } from '../services/providers/microsoft/graphMailSync.js';
import { mailIndexDiagnostics } from '../services/mailIndexDiagnostics.js';
import { Router } from 'express';
import type { Response } from 'express';
import { query, type DbRow } from '../services/db.js';
import { requireAuth } from '../middleware/auth.js';
import { imapManager } from '../index.js';
import type { EmailAccountRow } from '../services/imapManager.js';
import { encrypt } from '../services/encryption.js';
import { sanitizeSignature } from '../services/emailSanitizer.js';
import { validateHost } from '../services/hostValidation.js';
import { getConnectionPolicy } from '../services/connectionPolicy.js';
import { pluginRegistry } from '../plugins/registry.js';
import { createKeyedSerializer } from '../utils/keyedSerializer.js';
import { isUuid, uuidParam } from '../utils/uuid.js';
import { toAppError } from '../utils/errors.js';
import { cutOverMicrosoftMailAccount } from '../services/providerMailCutover.js';
import { releaseProviderPushForConnection } from '../services/providerPushLifecycle.js';
import { accountDeletionPlan, deleteAccountWithProviderArtifacts, purgeAccountMailRows } from '../services/accountDeletionCleanup.js';
import { requireUidEpochRecheckForAllFolders } from '../services/imapManager.js';
import { createNativeMailAccount, describeNativeCandidates, nativeProviderReadiness } from '../services/nativeAccountService.js';
import { classifyProviderAccountById } from '../services/providerAccountClassifier.js';
import { describeAccountProviderFeatures } from '../services/accountProviderFeatures.js';
import { isAccountProviderService, setAccountProviderFeatureSetting } from '../services/accountProviderFeatureSettings.js';
import { providerIntegrationsEnabled } from '../services/providerSwitches.js';
import { googleConfigFromEnv, microsoftConfigFromEnv } from '../services/providerAuthService.js';
import { providerSyncPreflight, describeProviderSyncFailure } from '../services/providerSyncDiagnostics.js';
import { syncGoogleCalendar } from '../services/providers/google/googleCalendarSync.js';
import { syncGraphCalendar } from '../services/providers/microsoft/graphCalendarSync.js';
import { syncGoogleContacts } from '../services/providers/google/googleContactsSync.js';
import { syncGraphContacts } from '../services/providers/microsoft/graphContactsSync.js';
import { reduceProviderSyncResult } from '../services/providerSyncOutcome.js';
import type { MicrosoftMailCutoverAccount } from '../services/providerMailCutover.js';
import { cutOverGoogleMailAccount } from '../services/providerGoogleMailCutover.js';
import type { GoogleMailCutoverAccount } from '../services/providerGoogleMailCutover.js';
import { normalizeAliasDefaultRecipients, normalizeDefaultRecipients } from '../services/accountDefaultRecipients.js';
import { normalizeCatchAllDomains } from '../services/accountCatchAllDomains.js';
import calendarManagementRouter from './accountsCalendarManagement.js';

// Serialize an account's reconnect triggers so a rapid settings change (e.g. a
// gtd_enabled double-toggle) can't fire two overlapping disconnect→connect chains —
// connectAccount's in-progress guard would drop the second and leave the GTD sync
// tick armed inconsistently with the final DB value. Queued per account id.
const reconnectQueue = createKeyedSerializer();

const ALLOWED_IMAP_PORTS = new Set([143, 993]);
const ALLOWED_SMTP_PORTS = new Set([465, 587]);

function validatePort(port: number, allowed: Set<number>) {
  const n = Number(port);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    return `Port ${port} is not a valid port number`;
  }
  // When private/local hosts are explicitly allowed (e.g. Proton Mail Bridge on 1143/1025),
  // skip the whitelist — the operator has already opted into unrestricted host access.
  if (process.env.ALLOW_PRIVATE_IMAP_HOSTS === 'true') return null;
  if (!allowed.has(n)) {
    return `Port ${port} is not allowed. Allowed: ${[...allowed].join(', ')}`;
  }
  return null;
}

// Reject strings that contain characters that could inject extra email headers.
function hasHeaderInjectionChars(str: string) {
  return typeof str === 'string' && /[\r\n\0]/.test(str);
}

const router = Router();
router.use(requireAuth);
// Reject malformed UUID path params with a 400 before they reach a uuid-typed query (else the
// Postgres cast error surfaces as a 500). Every :id/:aliasId in this router is a UUID.
router.param('id', uuidParam('id'));
router.param('aliasId', uuidParam('aliasId'));
// Keep native collection lifecycle endpoints isolated from mailbox CRUD.
router.use('/', calendarManagementRouter);

// Fields safe to return to the client — matches the GET list, excludes credentials and tokens
const SAFE_FIELDS = [
  'id', 'name', 'sender_name', 'email_address', 'color', 'protocol', 'default_alias_id', 'default_cc', 'default_bcc', 'catch_all_domains',
  'imap_host', 'imap_port', 'imap_skip_tls_verify',
  'smtp_host', 'smtp_port', 'smtp_tls',
  'auth_user', 'smtp_auth_user', 'oauth_provider', 'enabled',
  'include_in_unified_inbox',
  'last_sync', 'sync_error', 'sort_order', 'folder_mappings',
  'signature', 'created_at', 'categorization_enabled',
  'antispam_enabled', 'trusted_authserv_id',
  // v4 transport and migration state, so the account card can say which transport an account uses
  // and why a migration it attempted did not complete. No credential or token is carried here.
  'mail_transport', 'migration_state', 'migration_required', 'migration_error_code',
];
function safeAccount(row: DbRow): Record<string, unknown> {
  const obj: Record<string, unknown> = Object.fromEntries(SAFE_FIELDS.map(k => [k, row[k]]));
  // Sanitize on read so legacy values stored before the write-time sanitizer are safe
  const signature = obj.signature;
  if (typeof signature === 'string' && signature) obj.signature = sanitizeSignature(signature);
  return obj;
}

/** An account_aliases row as selected by the alias queries below. */
type AccountAliasRow = {
  id: string;
  account_id: string;
  name?: string | null;
  email?: string | null;
  reply_to?: string | null;
  signature?: string | null;
  default_cc?: string[] | null;
  default_bcc?: string[] | null;
  created_at?: string | Date | null;
};

/** A full email_accounts row (SELECT * / RETURNING *), including columns like protocol that EmailAccountRow omits. */
type EmailAccountDbRow = EmailAccountRow & { protocol?: string | null } & DbRow;

router.get('/', async (req, res) => {
  const result = await query<EmailAccountRow>(
    `SELECT id, name, sender_name, email_address, default_alias_id, default_cc, default_bcc, catch_all_domains, color, protocol, imap_host, imap_port, imap_tls, imap_skip_tls_verify,
            smtp_host, smtp_port, smtp_tls, auth_user, smtp_auth_user, oauth_provider, enabled,
            include_in_unified_inbox,
            last_sync, sync_error, sort_order, folder_mappings, signature, created_at,
            categorization_enabled, antispam_enabled, trusted_authserv_id,
            mail_transport, migration_state, migration_required, migration_error_code
     FROM email_accounts WHERE user_id = $1 ORDER BY sort_order, created_at`,
    [req.session.userId]
  );

  // Attach aliases to each account in one query
  const accountIds = result.rows.map(a => a.id);
  const aliasMap: Record<string, AccountAliasRow[]> = {};
  if (accountIds.length) {
    const aliasResult = await query<AccountAliasRow>(
      `SELECT id, account_id, name, email, reply_to, signature, default_cc, default_bcc, created_at
       FROM account_aliases WHERE account_id = ANY($1) ORDER BY created_at`,
      [accountIds]
    );
    for (const alias of aliasResult.rows) {
      if (!aliasMap[alias.account_id]) aliasMap[alias.account_id] = [];
      aliasMap[alias.account_id].push(alias);
    }
  }

  // Let plugins re-attach their own account-scoped fields (GTD: gtd_enabled/gtd_folders, no longer
  // columns) so the client sees them as before. The batched hook reads every account's plugin
  // config in one query and returns a patch map keyed by account id.
  const enrichments = await pluginRegistry.collectHook<Record<string, Record<string, unknown>>>('enrichAccounts', { accounts: result.rows });
  const enrichmentsByAccount: Record<string, Record<string, unknown> | undefined> = Object.assign({}, ...enrichments);
  const enriched = result.rows.map((a: EmailAccountRow) => ({
    ...a,
    ...enrichmentsByAccount[a.id],
    signature: a.signature ? sanitizeSignature(a.signature) : a.signature,
    aliases: (aliasMap[a.id] || []).map(alias => ({
      ...alias,
      signature: alias.signature ? sanitizeSignature(alias.signature) : alias.signature,
    })),
  }));
  res.json(enriched);
});

router.post('/', async (req, res) => {
  const {
    name, sender_name = null, email_address, color = '#6366f1', protocol = 'imap',
    imap_host, imap_port = 993, imap_tls, imap_skip_tls_verify = false,
    smtp_host, smtp_port = 587, smtp_tls = 'STARTTLS',
    auth_user, auth_pass, smtp_auth_user = null, smtp_auth_pass = null,
    oauth_provider, oauth_access_token, oauth_refresh_token,
    signature = null
  } = req.body;

  if (!name || !email_address) return res.status(400).json({ error: 'Name and email required' });
  if (hasHeaderInjectionChars(name) || hasHeaderInjectionChars(email_address)) {
    return res.status(400).json({ error: 'Name and email address cannot contain control characters' });
  }
  if (sender_name && hasHeaderInjectionChars(sender_name)) {
    return res.status(400).json({ error: 'Sender name cannot contain control characters' });
  }

  const defaults = normalizeDefaultRecipients(req.body);
  if ('error' in defaults) return res.status(400).json({ error: defaults.error });
  const catchAllInput = Object.hasOwn(req.body || {}, 'catch_all_domains') ? req.body.catch_all_domains : [];
  const catchAll = normalizeCatchAllDomains(catchAllInput);
  if (!Array.isArray(catchAll)) return res.status(400).json({ error: catchAll.error });

  const policy = await getConnectionPolicy();
  if (imap_tls !== undefined && typeof imap_tls !== 'boolean') return res.status(400).json({ error: 'IMAP TLS must be a boolean' });

  if (imap_host) {
    const err = (await validateHost(imap_host, { allowPrivate: policy.allowPrivateHosts }))
      || (!policy.allowNonstandardPorts && validatePort(imap_port, ALLOWED_IMAP_PORTS));
    if (err) return res.status(400).json({ error: `IMAP: ${err}` });
  }
  if (smtp_host) {
    const err = (await validateHost(smtp_host, { allowPrivate: policy.allowPrivateHosts }))
      || (!policy.allowNonstandardPorts && validatePort(smtp_port, ALLOWED_SMTP_PORTS));
    if (err) return res.status(400).json({ error: `SMTP: ${err}` });
  }

  try {
    const result = await query<EmailAccountRow>(`
      INSERT INTO email_accounts (
        user_id, name, sender_name, email_address, color, protocol,
        imap_host, imap_port, imap_tls, imap_skip_tls_verify, smtp_host, smtp_port, smtp_tls,
        auth_user, auth_pass, smtp_auth_user, smtp_auth_pass, oauth_provider, oauth_access_token, oauth_refresh_token,
        signature, default_cc, default_bcc, catch_all_domains
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)
      RETURNING *
    `, [
      req.session.userId, name, sender_name || null, email_address, color, protocol,
      imap_host, imap_port, imap_tls === undefined ? Number(imap_port) % 1000 === 993 : imap_tls, !!imap_skip_tls_verify, smtp_host, smtp_port, smtp_tls,
      auth_user, encrypt(auth_pass), smtp_auth_user || null, encrypt(smtp_auth_pass) || null,
      oauth_provider, encrypt(oauth_access_token), encrypt(oauth_refresh_token),
      sanitizeSignature(signature) || null, defaults.default_cc ?? [], defaults.default_bcc ?? [], catchAll
    ]);

    const account = result.rows[0];

    // Immediately try to connect — needs full credentials from DB row
    if (protocol === 'imap') {
      imapManager.connectAccount(account).catch(console.error);
    }

    res.json(safeAccount(account));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to add account' });
  }
});

router.put('/:id', async (req, res) => {
  const { id } = req.params;
  const updates = req.body;

  // Verify ownership.
  const check = await query<{ id: string }>('SELECT id FROM email_accounts WHERE id = $1 AND user_id = $2', [id, req.session.userId]);
  if (!check.rows.length) return res.status(404).json({ error: 'Account not found' });

  if ('name' in updates && hasHeaderInjectionChars(updates.name)) {
    return res.status(400).json({ error: 'Name cannot contain control characters' });
  }
  if ('sender_name' in updates && updates.sender_name && hasHeaderInjectionChars(updates.sender_name)) {
    return res.status(400).json({ error: 'Sender name cannot contain control characters' });
  }
  const defaults = normalizeDefaultRecipients(updates);
  if ('error' in defaults) return res.status(400).json({ error: defaults.error });
  const catchAll = Object.hasOwn(updates, 'catch_all_domains') ? normalizeCatchAllDomains(updates.catch_all_domains) : undefined;
  if (catchAll && !Array.isArray(catchAll)) return res.status(400).json({ error: catchAll.error });

  const policy = await getConnectionPolicy();
  if ('imap_tls' in updates && typeof updates.imap_tls !== 'boolean') return res.status(400).json({ error: 'IMAP TLS must be a boolean' });

  if ('imap_host' in updates && updates.imap_host) {
    const err = await validateHost(updates.imap_host, { allowPrivate: policy.allowPrivateHosts });
    if (err) return res.status(400).json({ error: `IMAP: ${err}` });
  }
  if ('imap_port' in updates && updates.imap_port !== undefined && updates.imap_port !== null) {
    if (!policy.allowNonstandardPorts) {
      const err = validatePort(updates.imap_port, ALLOWED_IMAP_PORTS);
      if (err) return res.status(400).json({ error: `IMAP: ${err}` });
    }
  }
  if ('smtp_host' in updates && updates.smtp_host) {
    const err = await validateHost(updates.smtp_host, { allowPrivate: policy.allowPrivateHosts });
    if (err) return res.status(400).json({ error: `SMTP: ${err}` });
  }
  if ('smtp_port' in updates && updates.smtp_port !== undefined && updates.smtp_port !== null) {
    if (!policy.allowNonstandardPorts) {
      const err = validatePort(updates.smtp_port, ALLOWED_SMTP_PORTS);
      if (err) return res.status(400).json({ error: `SMTP: ${err}` });
    }
  }


  // Let plugins validate the settings fields they own (GTD owns gtd_enabled/gtd_folders) before we
  // touch anything. A plugin may hard-reject the change (return an error response), report per-field
  // sub-values it reset to defaults, and flag whether its change requires a reconnect. The actual
  interface ValidateAccountSettingsResult {
  error?: { status: number; body: unknown };
  rejected?: Record<string, string>;
  requiresReconnect?: boolean;
}

// write of a plugin's fields happens in persistAccountSettings below (into the plugin's own store,
  // not a column). This is the generic account-scoped settings surface; core knows nothing
  // GTD-specific here.
  const settingsResults = await pluginRegistry.collectHook<ValidateAccountSettingsResult>('validateAccountSettings', {
    updates, accountId: id,
  });
  const rejectedByField: Record<string, string> = {};
  let pluginRequiresReconnect = false;
  for (const r of settingsResults) {
    if (r.error) return res.status(r.error.status).json(r.error.body);
    if (r.rejected) Object.assign(rejectedByField, r.rejected);
    if (r.requiresReconnect) pluginRequiresReconnect = true;
  }

  const allowed = ['default_cc', 'default_bcc', 'catch_all_domains', 'name', 'sender_name', 'color', 'enabled', 'include_in_unified_inbox', 'auth_user', 'auth_pass', 'sort_order', 'imap_host', 'imap_port', 'imap_tls', 'imap_skip_tls_verify', 'smtp_host', 'smtp_port', 'smtp_tls', 'smtp_auth_user', 'smtp_auth_pass', 'folder_mappings', 'signature', 'categorization_enabled', 'antispam_enabled', 'trusted_authserv_id'];
  const sets = [];
  const values = [];
  let i = 1;
  for (const key of allowed) {
    if (key in updates) {
      if (key === 'antispam_enabled' && typeof updates[key] !== 'boolean') {
        return res.status(400).json({ error: 'antispam_enabled must be a boolean' });
      }
      if (key === 'trusted_authserv_id' && updates[key] !== null && typeof updates[key] !== 'string') {
        return res.status(400).json({ error: 'trusted_authserv_id must be a string or null' });
      }
      sets.push(`${key} = $${i++}`);
      const value = ((key === 'auth_pass' || key === 'smtp_auth_pass') && updates[key]) ? encrypt(updates[key])
        : (key === 'smtp_auth_user' || key === 'smtp_auth_pass') ? (updates[key] || null)
        : (key === 'signature') ? sanitizeSignature(updates[key]) || null
        : (key === 'include_in_unified_inbox') ? !!updates[key]
        : (key === 'default_cc' || key === 'default_bcc') ? defaults[key]
        : (key === 'catch_all_domains') ? catchAll
        : updates[key];
      values.push(value);
    }
  }

  // Re-enabling an account cancels a pending removal. If the removal had started,
  // the purge may already have deleted mail while the provider sync cursor
  // survived, so a reindex is requested too: the next sync run rebuilds from a
  // baseline instead of applying a valid cursor to an emptied mailbox.
  if (updates.enabled === true) {
    sets.push('reindex_requested_at = CASE WHEN deletion_requested_at IS NOT NULL THEN NOW() ELSE reindex_requested_at END');
    // A cancellation starts a new recovery request: a previous request's error
    // must not make the fresh request look failed before its worker reports.
    sets.push('reindex_error = CASE WHEN deletion_requested_at IS NOT NULL THEN NULL ELSE reindex_error END');
    sets.push('deletion_requested_at = NULL');
    sets.push('deletion_generation = NULL');
  }

  // Write the core columns (if any changed), then let plugins persist their own owned fields into
  // their stores (GTD: gtd_enabled/gtd_folders → plugin_account_config). A request may touch ONLY
  // plugin fields (e.g. the GTD enable toggle), in which case there are no core columns to write —
  // re-read the row for the response base instead of running an empty UPDATE.
  let updated: EmailAccountDbRow;
  if (sets.length) {
    values.push(id);
    const result = await query<EmailAccountDbRow>(
      `UPDATE email_accounts SET ${sets.join(', ')} WHERE id = $${i} RETURNING *`,
      values
    );
    updated = result.rows[0];
  } else {
    const reread = await query<EmailAccountDbRow>('SELECT * FROM email_accounts WHERE id = $1', [id]);
    updated = reread.rows[0];
  }

  // Persist plugin-owned fields into their own stores; each returns { patch } (the saved values) to
  // echo back on the response so the client sees them as if they were columns.
  const persistResults = await pluginRegistry.collectHook<{ patch?: Record<string, unknown> }>('persistAccountSettings', {
    accountId: id, updates,
  });
  const pluginPatch = {};
  let pluginPersisted = false;
  for (const r of persistResults) {
    if (r?.patch) { Object.assign(pluginPatch, r.patch); pluginPersisted = true; }
  }

  if (!sets.length && !pluginPersisted) return res.status(400).json({ error: 'No valid fields to update' });

  const payload: Record<string, unknown> = { ...safeAccount(updated), ...pluginPatch };
  // Surface any plugin-rejected field sub-values (e.g. GTD folder paths reset to defaults) so the
  // settings form can flag them. Keyed by field name as the client expects.
  if (rejectedByField.gtd_folders) payload.gtd_folders_rejected = rejectedByField.gtd_folders;
  res.json(payload);

  // Sync live IMAP state after DB update (fire-and-forget, non-fatal). Core reconnect triggers
  // are the connection/credential/host fields; a plugin can also require a reconnect for its own
  // field change (GTD: a gtd_enabled toggle re-arms the tick, a folder remap backfills the newly
  // designated folder) via validateAccountSettings' requiresReconnect.
  const isDisabling = 'enabled' in updates && !updates.enabled;
  const needsReconnect = !isDisabling && (
    'enabled' in updates ||
    'auth_user' in updates ||
    'auth_pass' in updates ||
    'imap_host' in updates ||
    'imap_port' in updates ||
    'imap_tls' in updates ||
    'imap_skip_tls_verify' in updates ||
    pluginRequiresReconnect
  );

  // Both branches queue through the per-account serializer so overlapping settings
  // changes (e.g. a rapid gtd_enabled double-toggle) apply their connection-state
  // effects in order, never as two overlapping chains.
  if (isDisabling) {
    reconnectQueue(id, () => imapManager.disconnectAccount(id))
      .catch(err => console.error(`Failed to disconnect account ${id} after disable:`, err.message));
  } else if (needsReconnect && updated.protocol === 'imap' && isImapAccount(updated) && updated.enabled) {
    reconnectQueue(id, () =>
      imapManager.disconnectAccount(id)
        .then(() => query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id = $1', [id]))
        .then(r => { if (r.rows[0]?.enabled && isImapAccount(r.rows[0])) return imapManager.connectAccount(r.rows[0]); })
    ).catch(err => console.error(`Failed to reconnect account ${id} after update:`, err.message));
  }
});

router.delete('/:id', async (req, res) => {
  try {
    // UUIDs are case-insensitive in PostgreSQL but manager state (sync/backfill
    // keys, advisory locks) is keyed by the lowercase database id. Normalize
    // before any manager call so an uppercase request cannot look idle.
    const id = String(req.params.id).toLowerCase();
    const userId = req.session.userId!;
    const plan = await accountDeletionPlan(userId, id);
    if (!plan) return res.status(404).json({ error: 'Account not found' });
    if (plan.invitationReferences > 0) {
      return res.status(409).json({ error: 'This account is still used to send calendar invitations. Cancel or transfer those invitations before deleting it.' });
    }

    // Durable fence before any irreversible cleanup: enabled=false stops the
    // connect/sync/health paths, and the timestamp records that a removal is in
    // progress if the final delete cannot finish. Its value is also the
    // generation of this request: a later cancel + new delete gets a new stamp,
    // so the cleanup of the first one cannot continue under the second.
    const fenceRow = (await query<{ deletion_generation: string | null }>(
      'UPDATE email_accounts SET enabled = false, deletion_requested_at = COALESCE(deletion_requested_at, NOW()), deletion_generation = COALESCE(deletion_generation, gen_random_uuid()) WHERE id = $1 AND user_id = $2 RETURNING deletion_generation',
      [id, userId],
    )).rows[0];
    if (!fenceRow?.deletion_generation) return res.status(404).json({ error: 'Account not found' });
    const deletionGeneration = fenceRow.deletion_generation;

    // Stop provider-side push while the credentials/connection still exist.
    // Only connections that become unused are released; shared connections are
    // intentionally preserved for their remaining account(s).
    for (const connectionId of plan.connectionsToDelete) {
      await releaseProviderPushForConnection({ userId, connectionId })
        .catch(error => console.warn('Provider push cleanup after account delete failed:', error instanceof Error ? error.message : error));
    }

    // Stop the mailbox before deleting it: a live sync or backfill that keeps
    // inserting while the account graph is being removed both extends the
    // deletion and can deadlock with it. Waiting here is bounded by the IMAP
    // logout command timeout.
    await imapManager.disconnectAccount(id).catch(error =>
      console.warn(`Disconnect error before delete for ${id}:`, error instanceof Error ? error.message : error)
    );
    // A backfill that passed its enabled check before the fence may still
    // commit one batch; let it drain before the purge starts.
    const quiescent = await imapManager.waitForAccountQuiescence(id);
    if (!quiescent) {
      console.warn(`Account ${id} still had running sync/backfill work after disconnect; continuing with the bounded purge`);
    }

    // A later cancellation (re-enable) must restore history the purge removed:
    // IMAP does not consume reindex_requested_at, so mark folders for a forced
    // UID diff. This runs after the drain on purpose: a folder that an in-flight
    // sync (for example an opened Gmail All Mail) populated meanwhile is seen as
    // populated and recovered, while a still-empty duplicate view is not marked.
    // If the drain timed out, the folders still active are marked explicitly.
    // The markers disappear with the account if removal finishes.
    await requireUidEpochRecheckForAllFolders(id, quiescent ? {} : { extraFolders: imapManager.activeRecoveryFolders(id) });

    // The message rows are the bulk of the cascade. Removing them in bounded
    // batches keeps every transaction well under the statement timeout and
    // makes a retry continue where the previous run stopped; the final account
    // delete then only has the Conversation Engine graph left.
    try {
      const purged = await purgeAccountMailRows(userId, id, { expectedGeneration: deletionGeneration });
      // The fence disappeared or was replaced mid-purge: the account was
      // re-enabled (or deletion was requested again), so stop - and still report
      // the rows that were already removed.
      if (purged.cancelled) return res.json({ ok: true, cancelled: true, removedMessages: purged.deleted });

      const deleted = await deleteAccountWithProviderArtifacts(userId, id, plan, { expectedGeneration: deletionGeneration });
      if (!deleted) return res.status(404).json({ error: 'Account not found' });
      if (deleted.cancelled) return res.json({ ok: true, cancelled: true, removedMessages: purged.deleted });

      res.json({
        ok: true,
        removedProviderConnections: plan.connectionsToDelete.length,
        removedCalendars: deleted.calendars,
        removedAddressBooks: deleted.addressBooks,
        removedMessages: purged.deleted,
      });
    } catch (error) {
      // The purge may have committed before the final delete failed (a concurrent
      // calendar invitation is the known cause). Keep the state explicit: the
      // account stays fenced and its error says what to do next.
      await query(
        'UPDATE email_accounts SET sync_error = $3 WHERE id = $1 AND user_id = $2 AND deletion_requested_at IS NOT NULL AND deletion_generation = $4',
        [id, userId, 'Account removal did not finish. Cancel or transfer calendar invitations, then delete the account again.', deletionGeneration],
      ).catch(statusError => {
        // The deletion error is more important, but an operator must know the
        // recovery reason was not stored either.
        console.warn(`Could not store the removal reason for account ${id}:`, statusError instanceof Error ? statusError.message : statusError);
      });
      throw error;
    }
  } catch (caught) {
    const err = toAppError(caught);
    if (err.code === '23503') {
      return res.status(409).json({ error: 'This account is still used to send calendar invitations. Cancel or transfer those invitations before deleting it.' });
    }
    console.error('Account delete error:', err);
    res.status(500).json({ error: 'Failed to delete account' });
  }
});

/**
 * Add a **native** mail account for a mailbox the user has already authorized.
 *
 * The split this route exists for: Settings → Integrations configures the provider application (client id,
 * secret, tenant, redirect URI) and Settings → Accounts connects individual mailboxes. The OAuth flows record
 * the connection and its grant; this turns one into an account whose identity comes from the provider, with
 * no IMAP/SMTP configuration at all and no "create an IMAP account, then migrate it" detour.
 *
 * An existing account for the same address is never duplicated: the answer names it and its transport so the
 * interface can offer the migration that already exists for that provider.
 */
router.post('/native', async (req, res) => {
  const userId = req.session.userId;
  if (!userId) return res.status(401).json({ error: 'Not authenticated' });
  const provider = req.body?.provider;
  if (provider !== 'microsoft' && provider !== 'google') {
    return res.status(400).json({ error: 'provider must be microsoft or google' });
  }
  const connectionId = req.body?.connectionId;
  if (connectionId !== undefined && connectionId !== null && !isUuid(connectionId)) {
    return res.status(400).json({ error: 'connectionId must be a UUID' });
  }
  const name = req.body?.name;
  if (name !== undefined && name !== null && typeof name !== 'string') {
    return res.status(400).json({ error: 'name must be a string' });
  }

  try {
    const result = await createNativeMailAccount({ userId, provider, connectionId: connectionId ?? null, name: name ?? null });
    switch (result.status) {
      case 'created':
        // The account row exists; its first discovery and baseline run in the scheduler. The
        // interface refreshes on the mail-state WebSocket events instead of holding the request.
        return res.status(202).json({
          ok: true,
          created: true,
          account: result.account,
          connectionId: result.connectionId,
          discovered: result.discovered,
          folders: result.folders,
          sync: result.sync ?? 'not_requested',
        });
      case 'exists_native':
        // Idempotent: the mailbox is already added on this transport.
        return res.json({ ok: true, created: false, account: result.account, connectionId: result.connectionId });
      case 'exists_other_transport':
        return res.status(result.httpStatus).json({
          error: result.message,
          code: result.code,
          existingAccountId: result.existingAccountId,
          existingTransport: result.existingTransport,
          suggestion: result.suggestion,
        });
      case 'refused':
        return res.status(result.httpStatus).json({ error: result.message, code: result.code });
      case 'not_found':
        return res.status(404).json({ error: 'Account not found' });
    }
    return res.status(500).json({ error: 'Unexpected account creation outcome' });
  } catch (caught) {
    const err = toAppError(caught);
    console.error('Native account creation failed:', err.message);
    return res.status(err.status || 500).json({ error: err.message || 'The account could not be added' });
  }
});

/**
 * What the caller's authorized mailboxes look like: the connection for each, and whether an account already
 * exists for that address and on which transport. The Add-account flow uses it to offer "migrate this account"
 * instead of "add it again".
 */
router.get('/native/candidates', async (req, res) => {
  const userId = req.session.userId;
  if (!userId) return res.status(401).json({ error: 'Not authenticated' });
  const provider = req.query.provider === 'google' ? 'google' : req.query.provider === 'microsoft' ? 'microsoft' : null;
  if (!provider) return res.status(400).json({ error: 'provider must be microsoft or google' });
  const candidates = await describeNativeCandidates({ userId, provider });
  res.json({ provider, candidates, readiness: nativeProviderReadiness()[provider] });
});

/**
 * One account's provider services: its mail transport and whether the native one is available, and the state
 * of its calendar, contacts and push.
 *
 * The account card is account-centric, so this is where a user sees "Gmail API", "connect Google Calendar",
 * "contacts: polling" — not in Integrations, which only configures the installation.
 */
router.get('/:id/provider-features', async (req, res) => {
  const userId = req.session.userId;
  if (!userId) return res.status(401).json({ error: 'Not authenticated' });
  const features = await describeAccountProviderFeatures({ userId, accountId: req.params.id });
  if (!features) return res.status(404).json({ error: 'Account not found' });
  res.json(features);
});

/** One coherent read for the account card: capabilities and diagnostics share this snapshot. */
router.get('/:id/provider-status', async (req, res) => {
  const userId = req.session.userId;
  if (!userId) return res.status(401).json({ error: 'Not authenticated' });
  const features = await describeAccountProviderFeatures({ userId, accountId: req.params.id });
  if (!features) return res.status(404).json({ error: 'Account not found' });
  const generatedAt = new Date().toISOString();
  // Response-local monotonic identity: clients discard superseded fetches, without
  // claiming independent provider transactions were frozen atomically.
  const snapshotRevision = `${features.accountId}:${generatedAt}`;
  res.json({ ...features, generatedAt, snapshotRevision, diagnostics: { accountId: features.accountId, provider: features.provider, transport: features.mail.transport, ...features.diagnostics } });
});

/** Persist the account owner's optional calendar/contact intent, without revoking its grant. */
router.patch('/:id/provider-features/:feature', async (req, res) => {
  const userId = req.session.userId;
  if (!userId) return res.status(401).json({ error: 'Not authenticated' });
  if (!isAccountProviderService(req.params.feature)) {
    return res.status(400).json({ error: 'feature must be calendars or contacts', code: 'INVALID_PROVIDER_FEATURE' });
  }
  if (typeof req.body?.enabled !== 'boolean') {
    return res.status(400).json({ error: 'enabled must be a boolean', code: 'INVALID_PROVIDER_FEATURE_SETTING' });
  }
  const setting = await setAccountProviderFeatureSetting({
    userId,
    accountId: req.params.id,
    feature: req.params.feature,
    enabled: req.body.enabled,
  });
  if (!setting) return res.status(404).json({ error: 'Account not found', code: 'ACCOUNT_NOT_FOUND' });
  // Persisting intent is not itself a successful synchronization. Return an explicit preparation contract so the
  // card can offer the next safe action and never turn an unchecked/current-scope migration into a false denial.
  const snapshot = await describeAccountProviderFeatures({ userId, accountId: req.params.id });
  const service = req.params.feature === 'calendars' ? snapshot?.calendar : snapshot?.contacts;
  const preparation = !req.body.enabled ? 'ready'
    : !snapshot?.provider || !service?.connectionId ? 'authorization_required'
      : service.authorized ? 'queued'
        : service.missingScopes.length === 0 ? 'verification_required' : 'authorization_required';
  res.json({ accountId: req.params.id, ...setting, preparation });
});

/** Sync exactly one enabled account service; connection identity is resolved server-side. */
router.post('/:id/provider-features/:feature/sync', async (req, res) => {
  const userId = req.session.userId;
  if (!userId) return res.status(401).json({ error: 'Not authenticated', code: 'NOT_AUTHENTICATED' });
  const requested = req.params.feature;
  if (requested !== 'calendars' && requested !== 'contacts') {
    return res.status(400).json({ error: 'feature must be calendars or contacts', code: 'INVALID_PROVIDER_FEATURE' });
  }
  if (!providerIntegrationsEnabled()) return res.status(403).json({ error: 'Provider integrations are disabled', code: 'PROVIDER_INTEGRATIONS_DISABLED' });
  const features = await describeAccountProviderFeatures({ userId, accountId: req.params.id });
  if (!features) return res.status(404).json({ error: 'Account not found', code: 'ACCOUNT_NOT_FOUND' });
  const service = requested === 'calendars' ? features.calendar : features.contacts;
  const feature = requested === 'calendars' ? 'calendar' : 'contacts';
  if (!features.provider || !service?.connectionId) {
    return res.status(409).json({ error: `No provider ${feature} connection for this account`, code: 'PROVIDER_AUTH_REQUIRED' });
  }
  // User intent owns this setting. A manual button must never silently re-enable it.
  if (service.enabled !== true) return res.status(409).json({ error: `${requested === 'calendars' ? 'Calendars' : 'Contacts'} are disabled for this account`, code: 'FEATURE_DISABLED' });
  const provider = features.provider;
  const connectionId = service.connectionId;
  const refusal = await providerSyncPreflight({ userId, connectionId, provider, feature });
  if (refusal) {
    return res.status(409).json({
      connectionId, code: refusal.code, error: 'Provider authorization is required before synchronization',
      details: { feature: refusal.feature, missingScopes: refusal.missingScopes, retryable: refusal.retryable },
    });
  }
  try {
    const result = requested === 'calendars'
      ? (provider === 'google'
        ? await syncGoogleCalendar({ userId, connectionId, config: googleConfigFromEnv() })
        : await syncGraphCalendar({ userId, connectionId, config: microsoftConfigFromEnv() }))
      : (provider === 'google'
        ? await syncGoogleContacts({ userId, connectionId, config: googleConfigFromEnv() })
        : await syncGraphContacts({ userId, connectionId, config: microsoftConfigFromEnv() }));
    const reduced = reduceProviderSyncResult(result);
    res.json({ accountId: req.params.id, connectionId, provider, feature, state: reduced.state, outcome: reduced.outcome, synchronized: reduced.synchronized, syncPending: reduced.syncPending, code: reduced.errorCode, result });
  } catch (caught) {
    const failure = await describeProviderSyncFailure({ userId, connectionId, provider, feature, caught });
    res.status(502).json({ accountId: req.params.id, connectionId, provider, feature, state: 'error', code: failure.code, error: failure.message, details: failure });
  }
});

/**
 * The same capability view, plus what the last runs did, for the account's own diagnostics section.
 *
 * It is the same call rather than a second implementation: authorization is decided by the one capability
 * evaluator, so a diagnostics screen can never disagree with the buttons beside it. No token, secret or raw
 * provider payload is part of the answer — the evaluator reads only the granted scope names and the grant's
 * status.
 */
router.get('/:id/provider-diagnostics', async (req, res) => {
  const userId = req.session.userId;
  if (!userId) return res.status(401).json({ error: 'Not authenticated' });
  const features = await describeAccountProviderFeatures({ userId, accountId: req.params.id });
  if (!features) return res.status(404).json({ error: 'Account not found' });
  res.json({
    accountId: features.accountId,
    provider: features.provider,
    transport: features.mail.transport,
    ...features.diagnostics,
  });
});

router.post('/:id/reconnect', async (req, res) => {
  const { id } = req.params;
  const result = await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id = $1 AND user_id = $2', [id, req.session.userId]);
  if (!result.rows.length) return res.status(404).json({ error: 'Account not found' });

  const account = result.rows[0];
  // A native account has no IMAP session to rebuild. Opening one would be a silent fallback to the
  // transport its cutover deliberately replaced, so this refuses instead; the provider sync is the
  // way to refresh such an account.
  if (account.mail_transport === 'microsoft_graph' || account.mail_transport === 'gmail_api') {
    return res.status(409).json({
      error: 'This account reads mail through its provider. Reconnect the provider instead of the IMAP session.',
      code: 'PROVIDER_MANAGED_TRANSPORT',
      transport: account.mail_transport,
    });
  }

  imapManager.connectAccount(account).catch(console.error);
  res.json({ ok: true });
});

// ── In-place transport cutover (P12) ────────────────────────────────────────

/** The account fields a cutover response returns; all of them are also on the account list. */
function cutoverAccountPayload(account: MicrosoftMailCutoverAccount | GoogleMailCutoverAccount) {
  return {
    id: account.id,
    email_address: account.email_address,
    mail_transport: account.mail_transport,
    protocol: account.protocol,
    provider_connection_id: account.provider_connection_id,
    provider_mailbox_id: account.provider_mailbox_id,
    migration_state: account.migration_state,
    migration_required: account.migration_required,
    mail_method_preference: account.mail_method_preference,
    transport_generation: account.transport_generation,
  };
}

router.post('/:id/migrate', async (req, res) => {
  const { id } = req.params;
  const userId = req.session.userId;
  if (!userId) return res.status(401).json({ error: 'Not authenticated' });
  const requestedConnection = (req.body ?? {}).connectionId;
  if (requestedConnection !== undefined && requestedConnection !== null && !isUuid(requestedConnection)) {
    return res.status(400).json({ error: 'connectionId must be a UUID' });
  }
  const allowIdentityMismatch = (req.body ?? {}).allowIdentityMismatch;
  if (allowIdentityMismatch !== undefined && typeof allowIdentityMismatch !== 'boolean') {
    return res.status(400).json({ error: 'allowIdentityMismatch must be a boolean' });
  }

  // Which cutover applies is decided by the shared classifier, exactly as the interface decided to offer the
  // migration. A caller may name the provider it believes the account has, but the classification is
  // authoritative — a legacy Gmail mailbox with a NULL `oauth_provider` used to answer "not applicable" here
  // while the recommendation card offered the very migration.
  try {
    const classified = await classifyProviderAccountById({ userId, accountId: id });
    if (!classified.account) return res.status(404).json({ error: 'Account not found' });
    const claimed = req.body?.provider;
    if (claimed !== undefined && claimed !== 'microsoft' && claimed !== 'google') {
      return res.status(400).json({ error: 'provider must be microsoft or google' });
    }
    if (claimed && classified.kind && claimed !== classified.kind) {
      return res.status(409).json({
        code: 'ACCOUNT_PROVIDER_MISMATCH',
        error: `This account is a ${classified.kind} account, not a ${claimed} one`,
      });
    }
    const input = {
      userId,
      accountId: id,
      connectionId: requestedConnection ?? null,
      allowIdentityMismatch: allowIdentityMismatch === true,
    };
    if (classified.kind === 'google') {
      return respondGoogleCutoverResult(res, id, await cutOverGoogleMailAccount(input));
    }
    if (classified.kind === 'microsoft') {
      return respondMicrosoftCutoverResult(res, id, await cutOverMicrosoftMailAccount(input));
    }
    return res.status(409).json({
      code: 'ACCOUNT_MIGRATION_NOT_APPLICABLE',
      error: 'This account has no native provider transport to migrate to',
    });
  } catch (caught) {
    const err = toAppError(caught);
    console.error('Account cutover failed:', err.message);
    return res.status(err.status || 500).json({ error: err.message || 'The account could not be migrated' });
  }
});

/** The HTTP answer for a Microsoft cutover outcome. */
function respondMicrosoftCutoverResult(res: Response, id: string, result: Awaited<ReturnType<typeof cutOverMicrosoftMailAccount>>): void {
  switch (result.status) {
    case 'not_found':
      res.status(404).json({ error: 'Account not found' });
      return;
    case 'not_applicable':
      res.status(409).json({ error: result.reason, code: 'ACCOUNT_MIGRATION_NOT_APPLICABLE' });
      return;
    case 'refused':
      res.status(result.httpStatus).json({
        error: result.message,
        code: result.code,
        ...(result.missingScopes?.length ? { missingScopes: result.missingScopes } : {}),
        ...(result.migrationState ? { migrationState: result.migrationState } : {}),
      });
      return;
    case 'already_native':
      res.json({
        ok: true,
        alreadyNative: true,
        transport: 'microsoft_graph',
        connectionId: result.connectionId,
        account: cutoverAccountPayload(result.account),
      });
      return;
    case 'migrated':
      // No IMAP session may outlive the switch; the transport, not the session, is authoritative now, and
      // `protocol` keeps the legacy reconnect loops away from this account.
      imapManager.disconnectAccount(id).catch(err =>
        console.error(`Failed to disconnect account ${id} after the Graph cutover:`, err instanceof Error ? err.message : err)
      );
      // The switch is committed; discovery and the baseline continue in the scheduler.
      res.status(202).json({
        ok: true,
        alreadyNative: false,
        transport: 'microsoft_graph',
        connectionId: result.connectionId,
        transitions: result.transitions,
        foldersDiscovered: result.foldersDiscovered,
        sync: result.sync ?? 'not_requested',
        account: cutoverAccountPayload(result.account),
      });
      return;
    default:
      res.status(500).json({ error: 'Unexpected cutover outcome' });
  }
}

/** The HTTP answer for a Gmail cutover outcome. */
function respondGoogleCutoverResult(res: Response, accountId: string, result: Awaited<ReturnType<typeof cutOverGoogleMailAccount>>): void {
  switch (result.status) {
    case 'not_found':
      res.status(404).json({ error: 'Account not found' });
      return;
    case 'not_applicable':
      res.status(409).json({ error: result.reason, code: 'ACCOUNT_MIGRATION_NOT_APPLICABLE' });
      return;
    case 'refused':
      res.status(result.httpStatus).json({
        error: result.message,
        code: result.code,
        ...(result.missingScopes?.length ? { missingScopes: result.missingScopes } : {}),
        ...(result.migrationState ? { migrationState: result.migrationState } : {}),
      });
      return;
    case 'already_native':
      res.json({
        ok: true,
        alreadyNative: true,
        transport: 'gmail_api',
        connectionId: result.connectionId,
        account: cutoverAccountPayload(result.account),
      });
      return;
    case 'migrated':
      // No IMAP session may outlive the switch; the transport, not the session, is authoritative now.
      imapManager.disconnectAccount(accountId).catch(err =>
        console.error(`Failed to disconnect account ${accountId} after the Gmail cutover:`, err instanceof Error ? err.message : err)
      );
      res.json({
        ok: true,
        alreadyNative: false,
        transport: 'gmail_api',
        connectionId: result.connectionId,
        transitions: result.transitions,
        labelsDiscovered: result.labelsDiscovered,
        account: cutoverAccountPayload(result.account),
      });
      return;
    default:
      res.status(500).json({ error: 'Unexpected cutover outcome' });
  }
}

// A single owned account row is the serialization point. The composite FK also
// fences alias deletion/reassignment racing this update; never accept a foreign alias.
router.put('/:id/default-sender', async (req, res) => {
  const aliasId: unknown = req.body?.aliasId;
  if (aliasId !== null && !isUuid(aliasId)) {
    return res.status(400).json({ error: 'aliasId must be a UUID or null for the primary address' });
  }
  try {
    const result = await query<{ id: string; default_alias_id: string | null }>(
      `UPDATE email_accounts SET default_alias_id = $1::uuid
       WHERE id = $2 AND user_id = $3
         AND ($1::uuid IS NULL OR EXISTS (
           SELECT 1 FROM account_aliases WHERE id = $1::uuid AND account_id = $2
         ))
       RETURNING id, default_alias_id`,
      [aliasId, req.params.id, req.session.userId],
    );
    if (result.rows.length) return res.json(result.rows[0]);
    const account = await query<{ id: string }>(
      'SELECT id FROM email_accounts WHERE id = $1 AND user_id = $2',
      [req.params.id, req.session.userId],
    );
    return account.rows.length
      ? res.status(409).json({ error: 'Selected sender alias is unavailable' })
      : res.status(404).json({ error: 'Account not found' });
  } catch (error) {
    if (toAppError(error).code === '23503') {
      return res.status(409).json({ error: 'Selected sender alias is unavailable' });
    }
    throw error;
  }
});

// ── Alias CRUD ─────────────────────────────────────────────────────────────

router.get('/:id/aliases', async (req, res) => {
  const { id } = req.params;
  const check = await query<{ id: string }>('SELECT id FROM email_accounts WHERE id = $1 AND user_id = $2', [id, req.session.userId]);
  if (!check.rows.length) return res.status(404).json({ error: 'Account not found' });

  const result = await query<AccountAliasRow>(
    'SELECT id, account_id, name, email, reply_to, signature, default_cc, default_bcc, created_at FROM account_aliases WHERE account_id = $1 ORDER BY created_at',
    [id]
  );
  res.json(result.rows.map(alias => ({
    ...alias,
    signature: alias.signature ? sanitizeSignature(alias.signature) : alias.signature,
  })));
});

router.post('/:id/aliases', async (req, res) => {
  const { id } = req.params;
  const { name, email, reply_to, signature } = req.body;
  if (!name || !email) return res.status(400).json({ error: 'Name and email required' });
  if (hasHeaderInjectionChars(name) || hasHeaderInjectionChars(email) || hasHeaderInjectionChars(reply_to)) {
    return res.status(400).json({ error: 'Fields cannot contain control characters' });
  }
  const defaults = normalizeAliasDefaultRecipients(req.body);
  if ('error' in defaults) return res.status(400).json({ error: defaults.error });

  const check = await query<{ id: string }>('SELECT id FROM email_accounts WHERE id = $1 AND user_id = $2', [id, req.session.userId]);
  if (!check.rows.length) return res.status(404).json({ error: 'Account not found' });

  const result = await query(
    'INSERT INTO account_aliases (account_id, name, email, reply_to, signature, default_cc, default_bcc) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *',
    [id, name, email, reply_to || null, sanitizeSignature(signature) || null, defaults.default_cc ?? null, defaults.default_bcc ?? null]
  );
  pluginRegistry.runHook('onAccountIdentityChanged', { accountId: id }).catch(err => console.warn('onAccountIdentityChanged hook failed:', err.message));
  res.json(result.rows[0]);
});

router.put('/:id/aliases/:aliasId', async (req, res) => {
  const { id, aliasId } = req.params;
  const { name, email, reply_to, signature } = req.body;
  if (!name || !email) return res.status(400).json({ error: 'Name and email required' });
  if (hasHeaderInjectionChars(name) || hasHeaderInjectionChars(email) || hasHeaderInjectionChars(reply_to)) {
    return res.status(400).json({ error: 'Fields cannot contain control characters' });
  }
  const defaults = normalizeAliasDefaultRecipients(req.body);
  if ('error' in defaults) return res.status(400).json({ error: defaults.error });

  const check = await query<{ id: string; account_id: string; default_cc?: string[] | null; default_bcc?: string[] | null }>(
    `SELECT a.id, a.account_id, a.default_cc, a.default_bcc FROM account_aliases a
     JOIN email_accounts e ON a.account_id = e.id
     WHERE a.id = $1 AND e.user_id = $2 AND e.id = $3`,
    [aliasId, req.session.userId, id]
  );
  if (!check.rows.length) return res.status(404).json({ error: 'Alias not found' });
  const previous = check.rows[0];
  const defaultCc = Object.hasOwn(defaults, 'default_cc') ? defaults.default_cc : previous.default_cc ?? null;
  const defaultBcc = Object.hasOwn(defaults, 'default_bcc') ? defaults.default_bcc : previous.default_bcc ?? null;

  const result = await query(
    'UPDATE account_aliases SET name = $1, email = $2, reply_to = $3, signature = $4, default_cc = $5, default_bcc = $6 WHERE id = $7 RETURNING *',
    [name, email, reply_to || null, sanitizeSignature(signature) || null, defaultCc, defaultBcc, aliasId]
  );
  pluginRegistry.runHook('onAccountIdentityChanged', { accountId: check.rows[0].account_id }).catch(err => console.warn('onAccountIdentityChanged hook failed:', err.message));
  res.json(result.rows[0]);
});

router.delete('/:id/aliases/:aliasId', async (req, res) => {
  const { id, aliasId } = req.params;

  const check = await query<{ id: string; account_id: string }>(
    `SELECT a.id, a.account_id FROM account_aliases a
     JOIN email_accounts e ON a.account_id = e.id
     WHERE a.id = $1 AND e.user_id = $2 AND e.id = $3`,
    [aliasId, req.session.userId, id]
  );
  if (!check.rows.length) return res.status(404).json({ error: 'Alias not found' });

  await query('DELETE FROM account_aliases WHERE id = $1', [aliasId]);
  pluginRegistry.runHook('onAccountIdentityChanged', { accountId: check.rows[0].account_id }).catch(err => console.warn('onAccountIdentityChanged hook failed:', err.message));
  res.json({ ok: true });
});

router.get('/:id/folders', async (req, res) => {
  const { id } = req.params;
  // Ownership and the folder list in one round trip. The LEFT JOIN keeps an owned
  // account with no folders distinguishable from a missing/foreign one: it yields
  // one row of NULL folder columns, while a missing account yields no row at all.
  // No ETag: folders.updated_at exists, but unread/total counters and other
  // mutations update the row without bumping it, so it cannot validate this body.
  const result = await query<{ id: string | null }>(
    `SELECT f.*
       FROM email_accounts a
       LEFT JOIN folders f ON f.account_id = a.id
      WHERE a.id = $1 AND a.user_id = $2
      ORDER BY f.path`,
    [id, req.session.userId]
  );
  if (!result.rows.length) return res.status(404).json({ error: 'Account not found' });
  res.json(result.rows.filter(row => row.id !== null));
});

router.get('/:id/index-status', async (req, res) => {
  const status = await mailIndexDiagnostics(req.session.userId!, req.params.id, imapManager.backfillAllRunning.has(req.params.id));
  if (!status) return res.status(404).json({ error: 'Account not found' });
  res.json(status);
});

router.post('/:id/reindex', async (req, res) => {
  const result = await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id = $1 AND user_id = $2 AND enabled = true', [req.params.id, req.session.userId]);
  const account = result.rows[0];
  if (!account) return res.status(404).json({ error: 'Account not found or disabled' });
  const target = await resolveMailTransportForSync(req.session.userId!, account.id);
  if (target.kind === 'refused') return res.status(target.status).json({ error: target.error });
  const alreadyRunning = target.kind === 'imap' && imapManager.backfillAllRunning.has(account.id);
  if (alreadyRunning) return res.json({ ok: true, alreadyRunning: true });
  await query('UPDATE email_accounts SET reindex_requested_at = NOW(), reindex_error = NULL WHERE id = $1 AND user_id = $2', [account.id, req.session.userId]);
  // Native requests survive process restarts in email_accounts and are consumed
  // by the next leased message run. Never route an API-only account through IMAP.
  const run = async () => {
    if (target.kind === 'gmail') {
      const input = { userId: req.session.userId!, accountId: account.id, connectionId: target.connectionId, config: target.config };
      await syncGmailMailLabelsForAccount(input); await syncGmailMailMessagesForAccount(input);
    } else if (target.kind === 'graph') {
      const input = { userId: req.session.userId!, accountId: account.id, connectionId: target.connectionId, config: target.config };
      await syncGraphMailFoldersForAccount(input); await syncGraphMailMessagesForAccount(input);
    } else {
      const outcome = await imapManager.backfillAllFolders(account);
      if (!outcome.ran || outcome.failedFolders || outcome.skippedFolders) {
        throw Object.assign(new Error('IMAP reindex did not complete'), {
          code: outcome.failedFolders ? 'REINDEX_FAILED' : 'REINDEX_INCOMPLETE',
        });
      }
      await query('UPDATE email_accounts SET reindex_completed_at = NOW(), reindex_error = NULL WHERE id = $1', [account.id]);
    }
  };
  void run().catch(async (caught: unknown) => {
    const error = toAppError(caught);
    // An active native lease will consume this request on its next pass.
    if (error.code !== 'SYNC_ALREADY_RUNNING') {
      console.error('Account reindex failed:', account.id, error.code || error.name);
      await query('UPDATE email_accounts SET reindex_error = $2 WHERE id = $1', [account.id, error.code || 'REINDEX_FAILED']).catch(console.error);
    }
  });
  res.status(202).json({ ok: true, alreadyRunning: false });
});

export default router;
