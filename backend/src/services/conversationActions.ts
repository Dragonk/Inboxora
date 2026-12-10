import { createHash, randomUUID } from 'crypto';
import type { DbClient } from './db.js';
import { withTransaction } from './db.js';
import { resolveConversationAlias } from './conversationOverridePolicy.js';
import { conversationSerializeKey } from './conversationPersistence.js';
import { completeOperation } from './providerOperations.js';
import { adjustFolderCounts } from '../utils/mailUtils.js';

interface ConversationRow {
  id: string;
  // Both columns are selected by every message query this service issues (see
  // resolvePhysicalIds), so they are required on the shared row shape.
  account_id: string;
  folder: string;
  uid?: number | string | null;
  is_read?: boolean;
  is_starred?: boolean;
  destinationFolder?: string;
  special_use?: string;
  [key: string]: unknown;
}

/** Row shape of the `UPDATE`/`DELETE ... RETURNING` statements issued by the actions. */
interface ActionRow {
  id: string;
  [key: string]: unknown;
}

interface ActionResult {
  rows: ActionRow[];
  rowCount: number | null;
}

interface MovedConversationRow extends ConversationRow {
  newUid: number | string | null | undefined;
}

interface ResyncTarget {
  account: unknown;
  folder: string;
}

/**
 * The resolved row a result row was derived from. Every id in a result comes from
 * the resolved rows passed alongside it, so the lookup always finds a row.
 */
function resolvedRowFor(rows: ConversationRow[], id: string): ConversationRow {
  return rows[rows.findIndex(row => row.id === id)];
}



async function resolveMoveDestination(client: DbClient, accountId: string, targetFolder: string): Promise<{ path: string; special_use: string | null } | null> {
  const result = await client.query<{ path: string; special_use: string | null }>(
    'SELECT path, special_use FROM folders WHERE account_id = $1 AND path = $2 AND no_select = false LIMIT 1',
    [accountId, targetFolder],
  );
  return result.rows[0] || null;
}

// CE actions must use the provider-aware IMAP move path when invoked from the
// application routes. The optional manager keeps the pure service tests and
// offline planning callers deterministic. The database row is updated only for
// confirmed IMAP moves; non-UIDPLUS moves are removed locally and re-synced so
// an unknown destination UID is never fabricated.
async function movePhysicalRowsWithProvider(client: DbClient, rows: ConversationRow[], destinations: Map<string, { path: string }>, imapManager: ConversationImapManager | null): Promise<{ moved: MovedConversationRow[]; resync: ResyncTarget[] }> {
  if (!imapManager) {
    // Pure service callers (unit/planning paths) retain the deterministic DB-only
    // behavior. Application routes always pass the ImapManager and therefore take
    // the provider-confirmed branch below.
    return { moved: rows.map(row => ({ ...row, newUid: row.uid })), resync: [] };
  }
  const moved: MovedConversationRow[] = [];
  const resync: ResyncTarget[] = [];
  const groups = new Map<string, { accountId: string; fromFolder: string; destination: string; rows: ConversationRow[] }>();
  for (const row of rows) {
    const destination = destinations.get(row.id);
    if (!destination) continue;
    const key = `${row.account_id}\u0000${row.folder}\u0000${destination.path}`;
    let group = groups.get(key);
    if (!group) {
      group = { accountId: row.account_id, fromFolder: row.folder, destination: destination.path, rows: [] };
      groups.set(key, group);
    }
    group.rows.push(row);
  }
  for (const group of groups.values()) {
    const accountResult = await client.query(
      'SELECT * FROM email_accounts WHERE id = $1',
      [group.accountId],
    );
    const account = accountResult.rows[0];
    if (!account) throw Object.assign(new Error('Account not found'), { statusCode: 404 });
    const bulkMoveMessages = imapManager.bulkMoveMessages;
    if (!bulkMoveMessages) throw new TypeError('imapManager.bulkMoveMessages is not a function');
    const result = await bulkMoveMessages(account, group.rows.map(row => row.uid), group.fromFolder, group.destination);
    const succeeded = new Set((result.succeeded || []).map(String));
    for (const row of group.rows) {
      if (!succeeded.has(String(row.uid))) {
        throw Object.assign(new Error(`Provider move failed for copy ${row.id}`), { statusCode: 502 });
      }
      const newUid = result.uidMap?.get(Number(row.uid)) || null;
      if (newUid == null) {
        resync.push({ account, folder: group.destination });
      }
      moved.push({ ...row, destinationFolder: group.destination, newUid });
    }
  }
  return { moved, resync };
}

async function archiveRows(client: DbClient, rows: ConversationRow[], userId: string, imapManager: ConversationImapManager | null = null): Promise<{ rows: ActionRow[]; rowCount: number }> {
  const destinations = await resolveArchiveDestinations(client, rows, userId);
  const providerResult = await movePhysicalRowsWithProvider(client, rows, destinations, imapManager);
  const result = await applyArchiveProviderWrites(client, destinations, providerResult.moved);
  for (const item of providerResult.resync) {
    resyncFolderOnDemand(imapManager, item.account, item.folder, 'CE archive resync failed:');
  }
  return { rows: result.rows, rowCount: result.rowCount ?? result.rows.length };
}

export const COPY_SCOPES = new Set([
  'THIS_COPY',
  'ALL_COPIES_OF_LOGICAL_MESSAGE',
  'COPIES_ON_THIS_ACCOUNT',
  'WHOLE_CONVERSATION',
]);

function updateFolderCountsForAction(rows: ConversationRow[], action: string, imapManager: ConversationImapManager | null, userId: string) {
  if (!imapManager || !rows.length || !['archive', 'move', 'delete'].includes(action)) return;
  const deltas = new Map();
  const add = (accountId: string, folder: string, total: number, unread: number) => {
    const key = `${accountId}:${folder}`;
    const current = deltas.get(key) || { accountId, folder, total: 0, unread: 0 };
    current.total += total;
    current.unread += unread;
    deltas.set(key, current);
  };
  for (const row of rows) {
    const unread = row.is_read ? 0 : 1;
    add(row.account_id, row.folder, -1, -unread);
    if (action === 'move' && row.destinationFolder && row.destinationFolder !== row.folder) {
      add(row.account_id, row.destinationFolder, 1, unread);
    }
    if (action === 'archive' && row.destinationFolder && row.destinationFolder !== row.folder && row.special_use !== '\\All') {
      add(row.account_id, row.destinationFolder, 1, unread);
    }
  }
  for (const delta of deltas.values()) {
    adjustFolderCounts(delta.accountId, delta.folder, delta.total, delta.unread);
    imapManager.broadcast?.({ type: 'folder_updated', folder: delta.folder, accountId: delta.accountId }, userId);
  }
}

function broadcastMessageFlagsForAction(rows: ConversationRow[], action: string, imapManager: ConversationImapManager | null, userId: string) {
  if (!imapManager || !rows.length || !['read', 'star'].includes(action)) return;
  const changesByAccount = new Map();
  for (const row of rows) {
    const field = action === 'read' ? 'is_read' : 'is_starred';
    if (typeof row[field] !== 'boolean') continue;
    const changes = changesByAccount.get(row.account_id) || [];
    changes.push({ id: row.id, [field]: row[field] });
    changesByAccount.set(row.account_id, changes);
  }
  for (const [accountId, changes] of changesByAccount) {
    imapManager.broadcast?.({ type: 'message_flags', accountId, changes }, userId);
  }
}

function assertScope(scope: string) {
  if (!COPY_SCOPES.has(scope)) {
    const error = new Error(`Unsupported copy scope: ${scope}`);
    error.statusCode = 400;
    throw error;
  }
}

function normalizeIds(value: unknown): string[] {
  return [...new Set((Array.isArray(value) ? value : [value]).filter(Boolean).map(String))];
}

/**
 * Resolve the physical rows affected by a CE action. THIS_COPY requires an
 * explicit physical copy id when the caller supplies one; for list rows the
 * deterministic latest visible copy is used as the selected copy.
 */
async function resolvePhysicalIds(client: DbClient, { userId, conversationId, scope, copyId, logicalMessageId }: { userId: string; conversationId: string; scope: string; copyId?: string | null; logicalMessageId?: string | null }) {
  assertScope(scope);
  const owned = await client.query('SELECT account_id FROM conversations WHERE id = $1 AND user_id = $2 FOR UPDATE', [conversationId, userId]);
  if (!owned.rows[0]) {
    const error = new Error('Conversation not found or not owned by user');
    error.statusCode = 404;
    throw error;
  }
  const accountId = owned.rows[0].account_id;
  const canonicalConversationId = await resolveConversationAlias(client, { userId, accountId, conversationId });
  const params = [userId, canonicalConversationId, accountId];
  let selector;
  if (copyId) {
    params.push(copyId);
    selector = `m.id = $4`;
  } else if (logicalMessageId) {
    params.push(logicalMessageId);
    selector = `m.logical_message_id = $4`;
  } else {
    selector = `m.id = (
      SELECT latest.id FROM messages latest
       JOIN email_accounts latest_account ON latest_account.id = latest.account_id
      WHERE latest.conversation_id = $2 AND latest.account_id = $3 AND latest_account.user_id = $1 AND latest.is_deleted = false
      ORDER BY latest.date DESC NULLS LAST, latest.id DESC LIMIT 1
    )`;
  }

  const selected = await client.query<ConversationRow>(
    `SELECT m.id, m.account_id, m.logical_message_id, m.conversation_id
       FROM messages m
       JOIN email_accounts a ON a.id = m.account_id AND a.user_id = $1
      WHERE m.conversation_id = $2 AND m.account_id = $3 AND m.is_deleted = false AND ${selector}
      FOR UPDATE`,
    params,
  );
  if (!selected.rows.length) {
    const error = new Error('Selected copy not found or not owned by user');
    error.statusCode = 404;
    throw error;
  }

  const selectedRow = selected.rows[0];
  let where;
  let values = [userId, accountId];
  if (scope === 'THIS_COPY') {
    values.push(selectedRow.id);
    where = 'm.account_id = $2 AND m.id = $3';
  } else if (scope === 'ALL_COPIES_OF_LOGICAL_MESSAGE') {
    if (!selectedRow.logical_message_id) {
      values.push(selectedRow.id);
      where = 'm.account_id = $2 AND m.id = $3';
    } else {
      values.push(selectedRow.logical_message_id);
      where = 'm.account_id = $2 AND m.logical_message_id = $3';
    }
  } else if (scope === 'COPIES_ON_THIS_ACCOUNT') {
    // Scope is account-local copies of the SELECTED logical message, not every
    // LogicalMessage in the conversation. This keeps the UI/API meaning aligned
    // with the explicit scope label and prevents unrelated replies from moving.
    values.push(selectedRow.logical_message_id || selectedRow.id);
    where = selectedRow.logical_message_id
      ? 'm.account_id = $2 AND m.logical_message_id = $3'
      : 'm.account_id = $2 AND m.id = $3';
  } else {
    values.push(canonicalConversationId);
    where = 'm.account_id = $2 AND m.conversation_id = $3';
  }

  const affected = await client.query<ConversationRow>(
    `SELECT m.id, m.account_id, m.logical_message_id, m.conversation_id, m.folder, m.uid, m.is_read
       FROM messages m
       JOIN email_accounts a ON a.id = m.account_id AND a.user_id = $1
      WHERE m.is_deleted = false AND ${where}
      FOR UPDATE`,
    values,
  );
  return { canonicalConversationId, selected: selectedRow, rows: affected.rows };
}

/** Hard cap on one bulk request: every item can fan out into many provider messages. */
export const MAX_BULK_CONVERSATION_ITEMS = 100;

/** How long a claim is owned before it is considered abandoned. */
const MAIL_ACTION_LEASE_SECONDS = 120;
const MAIL_ACTION_OPERATION_PREFIX = 'mail-action:';

/**
 * A durable claim on one message, taken from the provider_operations journal.
 * The token and generation fence every later write: only the request that began
 * the operation may complete it.
 */
interface ClaimHandle {
  operationId: string;
  claimToken: string;
  generation: number;
  messageId: string;
}

interface ProviderPlan {
  canonicalConversationId: string;
  selected: ConversationRow;
  rows: ConversationRow[];
  destinations: Map<string, { path: string; special_use?: string | null }>;
  accounts: Map<string, Record<string, unknown>>;
  claims: ClaimHandle[];
  provider: { moved: MovedConversationRow[]; resync: ResyncTarget[] } | null;
  result: ActionResult;
  mutatedRows: ConversationRow[];
}

/** True for the actions that reach the provider when a manager is present. */
function performsProviderIo(action: string, imapManager: ConversationImapManager | null): imapManager is ConversationImapManager {
  return imapManager != null && (action === 'archive' || action === 'move');
}

function claimActionClass(action: string): string {
  if (action === 'archive' || action === 'move') return 'move';
  if (action === 'delete') return 'delete';
  return 'flag';
}

function claimBusy(message: string, expiredOperationId: string | null = null) {
  return Object.assign(new Error(message), { statusCode: 409, expiredOperationId });
}

/**
 * Claim one message for a provider action.
 *
 * The partial unique index `provider_operations_mail_action_inflight_idx`
 * (migration 0187) allows at most one in-flight mail-action claim per message,
 * so two actions on one message serialize even when they are different action
 * classes. The claim row is committed before any provider call and carries the
 * lease token + generation the finishing transaction revalidates.
 */
async function claimMessage(client: DbClient, { userId, accountId, messageId, action, payload }: {
  userId: string;
  accountId: string;
  messageId: string;
  action: string;
  payload: Record<string, unknown>;
}): Promise<ClaimHandle> {
  const operation = `${MAIL_ACTION_OPERATION_PREFIX}${claimActionClass(action)}`;
  const idempotencyKey = `${operation}:${randomUUID()}`;
  const payloadHash = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const claimToken = randomUUID();
  const inserted = await client.query<{ id: string; claim_token: string; generation: string | number }>(
    `INSERT INTO provider_operations
       (user_id, account_id, resource_type, operation, resource_id, idempotency_key, payload_hash,
        status, payload, claim_token, claimed_at, lease_expires_at, owner, attempts)
     VALUES ($1,$2,'message',$3,$4,$5,$6,'in_flight',$7::jsonb,$8,NOW(),
             NOW() + make_interval(secs => $9), $10, 1)
     ON CONFLICT DO NOTHING
     RETURNING id, claim_token, generation`,
    [userId, accountId, operation, messageId, idempotencyKey, payloadHash, JSON.stringify(payload), claimToken, MAIL_ACTION_LEASE_SECONDS, 'conversation-action'],
  );
  const started = inserted.rows[0];
  if (started) return { operationId: started.id, claimToken: started.claim_token, generation: Number(started.generation), messageId };

  // The unique in-flight guard rejected the insert: another action owns this
  // message. Lock the row to read its lease without racing its owner.
  const existing = await client.query<{ id: string; status: string; generation: string | number; lease_expires_at: string | Date | null }>(
    `SELECT id, status, generation, lease_expires_at
       FROM provider_operations
      WHERE user_id = $1 AND resource_type = 'message' AND resource_id = $2
        AND operation LIKE 'mail-action:%' AND status IN ('pending', 'in_flight')
      ORDER BY created_at, id
      LIMIT 1
      FOR UPDATE NOWAIT`,
    [userId, messageId],
  );
  const row = existing.rows[0];
  if (!row) throw claimBusy('A concurrent mail action changed this message; retry the request');
  if (new Date(row.lease_expires_at ?? 0).getTime() > Date.now()) {
    throw claimBusy('A mail action is already in progress for this message');
  }
  // An expired lease may have dispatched to the provider. It is never retried
  // automatically: the caller parks it as outcome_unknown and asks for a readback.
  throw claimBusy('The previous mail action for this message has an unknown outcome; a folder readback is required before retrying', row.id);
}

/** Park an expired claim whose previous owner disappeared. */
async function parkExpiredClaim(operationId: string) {
  await withTransaction(async client => {
    await client.query(
      `UPDATE provider_operations
          SET status = 'outcome_unknown', error_code = 'lease_expired', claim_token = NULL,
              lease_expires_at = NULL, updated_at = NOW()
        WHERE id = $1 AND status IN ('pending', 'in_flight')
          AND (lease_expires_at IS NULL OR lease_expires_at <= NOW())`,
      [operationId],
    );
  }, { retries: 2 }).catch(err => console.warn('Expired mail action claim could not be parked:', err.message));
}

async function tryAdvisoryXactLock(client: DbClient, key: string): Promise<boolean> {
  const result = await client.query<{ locked: boolean }>(
    'SELECT pg_try_advisory_xact_lock(hashtext($1), hashtext($2)) AS locked',
    [key, key + ':2'],
  );
  return result.rows[0]?.locked === true;
}

/**
 * Take the per-account advisory locks live ingest uses, in sorted order, before
 * any row lock. This preserves the ingest lock order (account, then rows) and
 * makes a bulk action spanning accounts deadlock-free.
 */
async function lockAccountsForConversations(client: DbClient, userId: string, conversationIds: string[]) {
  const found = await client.query<{ id: string; account_id: string }>(
    'SELECT id, account_id FROM conversations WHERE id = ANY($1::uuid[]) AND user_id = $2',
    [conversationIds, userId],
  );
  const accountIds = [...new Set(found.rows.map(row => row.account_id))].sort();
  for (const accountId of accountIds) {
    const key = conversationSerializeKey(userId, accountId);
    if (!(await tryAdvisoryXactLock(client, key))) {
      throw Object.assign(new Error(`Mail account lock is held elsewhere: ${accountId}`), { code: '55P03' });
    }
  }
}

async function lockAccountsForPlans(client: DbClient, userId: string, plans: ProviderPlan[]) {
  const accountIds = [...new Set(plans.flatMap(plan => [...plan.accounts.keys()]))].sort();
  for (const accountId of accountIds) {
    const key = conversationSerializeKey(userId, accountId);
    if (!(await tryAdvisoryXactLock(client, key))) {
      throw Object.assign(new Error(`Mail account lock is held elsewhere: ${accountId}`), { code: '55P03' });
    }
  }
}

async function resolveArchiveDestinations(client: DbClient, rows: ConversationRow[], userId: string) {
  const accountIds = [...new Set(rows.map(row => row.account_id))];
  const accountMappings = new Map();
  const accountDestinations = new Map();

  if (accountIds.length > 0) {
    const accounts = await client.query(
      'SELECT id, folder_mappings FROM email_accounts WHERE id = ANY($1::uuid[]) AND user_id = $2',
      [accountIds, userId],
    );
    for (const row of accounts.rows) {
      accountMappings.set(row.id, row.folder_mappings || {});
    }
  }

  if (accountIds.length > 0) {
    const ids = [];
    const mappedPaths = [];
    for (const accountId of accountIds) {
      ids.push(accountId);
      mappedPaths.push(accountMappings.get(accountId)?.archive || null);
    }

    const query = `
      WITH account_mappings AS (
        SELECT * FROM unnest($1::uuid[], $2::text[]) AS t(account_id, mapped_path)
      ),
      mapped_destinations AS (
        SELECT am.account_id, f.path, f.special_use, 1 AS priority
        FROM account_mappings am
        JOIN folders f ON f.account_id = am.account_id AND f.path = am.mapped_path
        WHERE f.no_select = false AND am.mapped_path IS NOT NULL
      ),
      fallback_destinations AS (
        SELECT am.account_id, f.path, f.special_use,
          CASE
            WHEN f.special_use = '\\Archive' THEN 2
            WHEN f.special_use = '\\All' THEN 3
            WHEN lower(f.name) LIKE '%archive%' THEN 4
            ELSE 5
          END AS priority
        FROM account_mappings am
        JOIN folders f ON f.account_id = am.account_id
        WHERE f.no_select = false
          AND (f.special_use IN ('\\Archive','\\All') OR lower(f.name) LIKE '%archive%')
          AND am.account_id NOT IN (SELECT account_id FROM mapped_destinations)
      ),
      all_destinations AS (
        SELECT * FROM mapped_destinations
        UNION ALL
        SELECT * FROM fallback_destinations
      ),
      ranked_destinations AS (
        SELECT account_id, path, special_use,
               ROW_NUMBER() OVER(PARTITION BY account_id ORDER BY priority) as rn
        FROM all_destinations
      )
      SELECT account_id, path, special_use FROM ranked_destinations WHERE rn = 1
    `;

    const destinationsResult = await client.query(query, [ids, mappedPaths]);

    for (const row of destinationsResult.rows) {
      accountDestinations.set(row.account_id, { path: row.path, special_use: row.special_use });
    }

    for (const accountId of accountIds) {
      if (!accountDestinations.has(accountId)) {
        throw Object.assign(new Error('No archive folder configured for account'), { statusCode: 409 });
      }
    }
  }

  const destinations = new Map();
  for (const row of rows) destinations.set(row.id, accountDestinations.get(row.account_id));
  return destinations;
}

async function applyArchiveProviderWrites(client: DbClient, destinations: Map<string, { path: string; special_use?: string | null }>, movedRows: MovedConversationRow[]): Promise<ActionResult> {
  const changed: ActionRow[] = [];
  const unmappedDeletes: { row: MovedConversationRow; destination: { path: string; special_use?: string | null } }[] = [];
  const deleteIds: string[] = [];
  const updateIds: string[] = [];
  const updateUids: (number | string)[] = [];
  const updateFolders: string[] = [];

  for (const row of movedRows) {
    const destination = destinations.get(row.id);
    if (!destination) continue;
    if (destination.special_use === '\\All') {
      unmappedDeletes.push({ row, destination });
    } else if (row.newUid == null) {
      deleteIds.push(row.id);
      changed.push({ ...row, folder: row.folder, destinationFolder: destination.path, special_use: destination.special_use, needsResync: true });
    } else {
      updateIds.push(row.id);
      updateUids.push(row.newUid);
      updateFolders.push(destination.path);
    }
  }

  if (unmappedDeletes.length > 0) {
    const deleted = await client.query<ActionRow>('DELETE FROM messages WHERE id = ANY($1::uuid[]) RETURNING id, folder', [unmappedDeletes.map(item => item.row.id)]);
    const deletedMap = new Map(deleted.rows.map(row => [row.id, row]));
    for (const { row, destination } of unmappedDeletes) {
      const deletedRow = deletedMap.get(row.id);
      if (deletedRow) changed.push({ ...row, ...deletedRow, destinationFolder: destination.path, special_use: destination.special_use });
    }
  }
  if (deleteIds.length > 0) await client.query('DELETE FROM messages WHERE id = ANY($1::uuid[])', [deleteIds]);
  if (updateIds.length > 0) {
    const updated = await client.query<ActionRow>(
      'UPDATE messages AS m SET folder = v.folder, uid = v.uid FROM unnest($1::uuid[], $2::bigint[], $3::text[]) AS v(id, uid, folder) WHERE m.id = v.id RETURNING m.id, m.folder',
      [updateIds, updateUids, updateFolders],
    );
    const updatedMap = new Map(updated.rows.map(row => [row.id, row]));
    const movedMap = new Map(movedRows.map(row => [row.id, row]));
    for (const id of updateIds) {
      const row = movedMap.get(id);
      const destination = destinations.get(id);
      const updatedRow = updatedMap.get(id);
      if (row && destination && updatedRow) changed.push({ ...row, ...updatedRow, destinationFolder: destination.path, special_use: destination.special_use });
    }
  }
  return { rows: changed, rowCount: changed.length };
}

async function applyMoveProviderWrites(client: DbClient, targetFolder: string, movedRows: MovedConversationRow[]): Promise<ActionResult> {
  const rows: ActionRow[] = [];
  let rowCount = 0;
  const deleteIds: string[] = [];
  const updateIds: string[] = [];
  const updateUids: (number | string)[] = [];
  for (const row of movedRows) {
    if (row.newUid == null) deleteIds.push(row.id);
    else { updateIds.push(row.id); updateUids.push(row.newUid); }
  }
  if (deleteIds.length > 0) {
    await client.query('DELETE FROM messages WHERE id = ANY($1::uuid[])', [deleteIds]);
    for (const id of deleteIds) rows.push({ id, folder: targetFolder, needsResync: true });
    rowCount += deleteIds.length;
  }
  if (updateIds.length > 0) {
    const updated = await client.query<ActionRow>('UPDATE messages AS m SET folder = $1, uid = v.uid FROM unnest($2::uuid[], $3::bigint[]) AS v(id, uid) WHERE m.id = v.id RETURNING m.id, m.folder', [targetFolder, updateIds, updateUids]);
    rows.push(...updated.rows);
    rowCount += updated.rowCount || updated.rows.length;
  }
  return { rows, rowCount };
}

async function settleClaims(claims: ClaimHandle[], status: 'outcome_unknown' | 'failed', errorCode: string) {
  if (!claims.length) return;
  await withTransaction(async client => {
    for (const claim of claims) {
      await completeOperation(client, {
        operationId: claim.operationId,
        claimToken: claim.claimToken,
        generation: claim.generation,
        status,
        errorCode,
      });
    }
  }, { retries: 2 }).catch(err => console.warn(`Mail action claims could not be marked ${status}:`, err.message));
}

/** Ask for a provider readback after an uncertain mutation; never retry it. */
function requestProviderReadback(plans: ProviderPlan[], imapManager: ConversationImapManager | null) {
  const syncFolderOnDemand = imapManager?.syncFolderOnDemand;
  if (!imapManager || !syncFolderOnDemand) return;
  const targets = new Map<string, ResyncTarget>();
  for (const plan of plans) {
    for (const row of plan.rows) {
      const account = plan.accounts.get(row.account_id);
      if (!account) continue;
      targets.set(`${row.account_id}\u0000${row.folder}`, { account, folder: row.folder });
      const destination = plan.destinations.get(row.id);
      if (destination) targets.set(`${row.account_id}\u0000${destination.path}`, { account, folder: destination.path });
    }
  }
  for (const target of targets.values()) {
    syncFolderOnDemand(target.account, target.folder).catch((err: Error) => console.warn('Mail action readback failed:', err.message));
  }
}

/**
 * Phase 1: one short transaction that locks the account (advisory), then the
 * conversation and message rows in ingest order, and commits a durable claim per
 * message. No provider call happens here.
 */
async function claimProviderPlans(input: {
  userId: string;
  items: BulkConversationSelector[];
  scope: string;
  action: string;
  copyId?: string | null;
  logicalMessageId?: string | null;
  targetFolder?: string | null;
}): Promise<ProviderPlan[]> {
  const { userId, items, scope, action, targetFolder } = input;
  const sorted = [...items].sort((a, b) => a.conversationId.localeCompare(b.conversationId));
  const plans: ProviderPlan[] = [];
  // Two selectors can resolve the same physical message; it is claimed once.
  const claimsByMessage = new Map<string, ClaimHandle>();
  try {
    await withTransaction(async client => {
      await lockAccountsForConversations(client, userId, sorted.map(item => item.conversationId));
      for (const item of sorted) {
        const resolved = await resolvePhysicalIds(client, {
          userId, conversationId: item.conversationId, scope,
          copyId: item.copyId || input.copyId,
          logicalMessageId: item.logicalMessageId || input.logicalMessageId,
        });
        const destinations = new Map<string, { path: string; special_use?: string | null }>();
        if (action === 'archive') {
          const archiveDestinations = await resolveArchiveDestinations(client, resolved.rows, userId);
          for (const row of resolved.rows) {
            const destination = archiveDestinations.get(row.id);
            if (destination) destinations.set(row.id, destination);
          }
        } else {
          if (!targetFolder) throw Object.assign(new Error('targetFolder required'), { statusCode: 400 });
          for (const row of resolved.rows) {
            const destination = await resolveMoveDestination(client, row.account_id, targetFolder);
            if (!destination) throw Object.assign(new Error(`Destination folder not found for account: ${targetFolder}`), { statusCode: 409 });
            destinations.set(row.id, destination);
          }
        }
        const accounts = new Map<string, Record<string, unknown>>();
        for (const accountId of [...new Set(resolved.rows.map(row => row.account_id))]) {
          const account = await client.query('SELECT * FROM email_accounts WHERE id = $1 AND user_id = $2', [accountId, userId]);
          if (!account.rows[0]) throw Object.assign(new Error('Account not found'), { statusCode: 404 });
          accounts.set(accountId, account.rows[0]);
        }
        const claims: ClaimHandle[] = [];
        for (const row of resolved.rows) {
          let claim = claimsByMessage.get(row.id);
          if (!claim) {
            claim = await claimMessage(client, {
              userId, accountId: row.account_id, messageId: row.id, action,
              payload: {
                conversationId: resolved.canonicalConversationId,
                scope,
                copyId: item.copyId || input.copyId || null,
                logicalMessageId: item.logicalMessageId || input.logicalMessageId || null,
                action,
                targetFolder: targetFolder || null,
                // Present so the mail visibility fence trigger fires for this
                // durable move/delete intent before the provider request starts.
                destinationFolderId: destinations.get(row.id)?.path ?? null,
              },
            });
            claimsByMessage.set(row.id, claim);
          }
          claims.push(claim);
        }
        plans.push({ canonicalConversationId: resolved.canonicalConversationId, selected: resolved.selected, rows: resolved.rows, destinations, accounts, claims, provider: null, result: { rows: [], rowCount: 0 }, mutatedRows: [] });
      }
    }, { serializable: true, lockTimeoutMs: 5000, lockWaitMs: 15000, retries: 2 });
  } catch (err) {
    const expiredOperationId = (err as { expiredOperationId?: string | null }).expiredOperationId;
    if (expiredOperationId) await parkExpiredClaim(expiredOperationId);
    throw err;
  }
  return plans;
}

/** Phase 2: provider I/O, outside every transaction. */
async function runProviderPhase(plan: ProviderPlan, imapManager: ConversationImapManager): Promise<void> {
  const groups = new Map<string, { accountId: string; fromFolder: string; destination: string; rows: ConversationRow[] }>();
  for (const row of plan.rows) {
    const destination = plan.destinations.get(row.id);
    if (!destination) continue;
    const key = `${row.account_id}\u0000${row.folder}\u0000${destination.path}`;
    let group = groups.get(key);
    if (!group) {
      group = { accountId: row.account_id, fromFolder: row.folder, destination: destination.path, rows: [] };
      groups.set(key, group);
    }
    group.rows.push(row);
  }
  const moved: MovedConversationRow[] = [];
  const resync: ResyncTarget[] = [];
  for (const group of groups.values()) {
    const account = plan.accounts.get(group.accountId);
    if (!account) throw Object.assign(new Error('Account not found'), { statusCode: 404 });
    const bulkMoveMessages = imapManager.bulkMoveMessages;
    if (!bulkMoveMessages) throw new TypeError('imapManager.bulkMoveMessages is not a function');
    const result = await bulkMoveMessages(account, group.rows.map(row => row.uid), group.fromFolder, group.destination);
    const succeeded = Array.isArray(result.succeeded) ? new Set(result.succeeded.map(String)) : null;
    const missing = group.rows.filter(row => !succeeded?.has(String(row.uid)));
    if (!succeeded || missing.length > 0) {
      // An answer without a complete succeeded list means the provider may have
      // applied some moves. Never guess and never retry: park the claim.
      throw Object.assign(new Error('Provider move outcome is unknown'), { statusCode: 502, outcomeUnknown: true });
    }
    for (const row of group.rows) {
      const newUid = result.uidMap?.get(Number(row.uid)) || null;
      if (newUid == null) resync.push({ account, folder: group.destination });
      moved.push({ ...row, destinationFolder: group.destination, newUid });
    }
  }
  plan.provider = { moved, resync };
}

/** Phase 3: short transaction that revalidates ownership, identity and generation, then applies the local writes. */
async function applyProviderPlan(client: DbClient, plan: ProviderPlan, { userId, action, targetFolder, completedClaims }: { userId: string; action: string; targetFolder?: string | null; completedClaims: Set<string> }): Promise<void> {
  // Same order as the claim transaction: conversation, then messages, then claims.
  const owned = await client.query<{ id: string }>('SELECT id FROM conversations WHERE id = $1 AND user_id = $2 FOR UPDATE', [plan.canonicalConversationId, userId]);
  if (!owned.rows[0]) throw Object.assign(new Error('Conversation not found or not owned by user'), { statusCode: 404 });

  const current = await client.query<ConversationRow>(
    `SELECT m.id, m.account_id, m.conversation_id, m.folder, m.uid, m.is_read, m.is_starred
       FROM messages m
       JOIN email_accounts a ON a.id = m.account_id AND a.user_id = $1
      WHERE m.id = ANY($2::uuid[])
      ORDER BY m.id
      FOR UPDATE`,
    [userId, plan.rows.map(row => row.id)],
  );
  const currentById = new Map(current.rows.map(row => [row.id, row]));
  const rows: ConversationRow[] = [];
  for (const row of plan.rows) {
    const fresh = currentById.get(row.id);
    if (!fresh || fresh.account_id !== row.account_id || fresh.conversation_id !== plan.canonicalConversationId) {
      throw Object.assign(new Error('The message changed while the provider action ran; a folder readback will reconcile it'), { statusCode: 409 });
    }
    rows.push({ ...row, ...fresh });
  }

  const lockedClaims = await client.query<{ id: string; claim_token: string | null; generation: string | number; status: string }>(
    'SELECT id, claim_token, generation, status FROM provider_operations WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE',
    [plan.claims.map(claim => claim.operationId)],
  );
  const lockedClaimsById = new Map(lockedClaims.rows.map(row => [row.id, row]));
  for (const claim of plan.claims) {
    if (completedClaims.has(claim.operationId)) continue;
    const row = lockedClaimsById.get(claim.operationId);
    if (!row || row.status !== 'in_flight' || row.claim_token !== claim.claimToken || Number(row.generation) !== claim.generation) {
      throw Object.assign(new Error('Mail action claim is no longer owned by this request'), { statusCode: 409 });
    }
  }

  if (!plan.provider) throw new Error('Provider result missing');
  const result = action === 'archive'
    ? await applyArchiveProviderWrites(client, plan.destinations, plan.provider.moved)
    : await applyMoveProviderWrites(client, targetFolder || '', plan.provider.moved);

  await client.query(
    `UPDATE conversations c SET
       logical_message_count = COALESCE((SELECT COUNT(DISTINCT m.logical_message_id) FROM messages m WHERE m.conversation_id = c.id AND m.is_deleted = false), 0),
       copy_count = COALESCE((SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id AND m.is_deleted = false), 0),
       unread_count = COALESCE((SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id AND m.is_deleted = false AND NOT m.is_read), 0),
       last_message_at = (SELECT MAX(m.date) FROM messages m WHERE m.conversation_id = c.id AND m.is_deleted = false),
       updated_at = NOW()
     WHERE c.id = $1 AND c.user_id = $2`,
    [plan.canonicalConversationId, userId],
  );

  for (const claim of plan.claims) {
    if (completedClaims.has(claim.operationId)) continue;
    const completed = await completeOperation(client as Parameters<typeof completeOperation>[0], {
      operationId: claim.operationId,
      claimToken: claim.claimToken,
      generation: claim.generation,
      status: 'committed',
      result: { action, affectedIds: result.rows.map(row => row.id) },
    });
    if (!completed) throw Object.assign(new Error('Mail action claim was lost before commit'), { statusCode: 409 });
    completedClaims.add(claim.operationId);
  }

  plan.result = result;
  plan.mutatedRows = result.rows.map(row => ({ ...resolvedRowFor(rows, row.id), ...row }));
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Wait out a claim held by a live owner, outside any transaction. An expired
 * claim is never retried: its provider outcome is unknown and it was parked for
 * a readback by claimProviderPlans.
 */
async function claimProviderPlansWithWait(input: Parameters<typeof claimProviderPlans>[0]): Promise<ProviderPlan[]> {
  const deadline = Date.now() + 10000;
  for (let attempt = 0; ; attempt++) {
    try {
      return await claimProviderPlans(input);
    } catch (err) {
      const busy = err as { statusCode?: number; expiredOperationId?: string | null };
      if (busy.statusCode !== 409 || busy.expiredOperationId || Date.now() >= deadline) throw err;
      await sleep(Math.min(250, 25 * 2 ** attempt));
    }
  }
}

/** Run a provider-performing action through claim → provider → guarded final transaction. */
async function executeProviderAction(input: {
  userId: string;
  items: BulkConversationSelector[];
  scope: string;
  action: string;
  copyId?: string | null;
  logicalMessageId?: string | null;
  targetFolder?: string | null;
  imapManager: ConversationImapManager;
}): Promise<Array<{ conversationId: string; selectedCopyId: string; affectedIds: string[]; affectedCount: number }>> {
  const plans = await claimProviderPlansWithWait(input);
  try {
    for (const plan of plans) await runProviderPhase(plan, input.imapManager);
  } catch (caught) {
    const err = caught as { statusCode?: number; outcomeUnknown?: boolean };
    // A reported error from the provider is uncertain unless it happened before
    // any call (a missing account or method). Uncertainty is parked, never retried.
    const definite = err.statusCode === 404 || caught instanceof TypeError;
    const status = definite ? 'failed' : 'outcome_unknown';
    await settleClaims(plans.flatMap(plan => plan.claims), status, definite ? 'provider_failed' : 'provider_outcome_unknown');
    if (!definite) requestProviderReadback(plans, input.imapManager);
    throw caught;
  }

  let results;
  try {
    results = await withTransaction(async client => {
      await lockAccountsForPlans(client, input.userId, plans);
      // Shared claims are completed once; the set is per attempt so a retry
      // starts from the rolled-back state again.
      const completedClaims = new Set<string>();
      for (const plan of plans) {
        await applyProviderPlan(client, plan, { userId: input.userId, action: input.action, targetFolder: input.targetFolder, completedClaims });
      }
      return plans.map(plan => ({
        conversationId: plan.canonicalConversationId,
        selectedCopyId: plan.selected.id,
        affectedIds: plan.result.rows.map(row => row.id),
        affectedCount: plan.result.rowCount ?? plan.result.rows.length,
      }));
    }, { serializable: true, lockTimeoutMs: 5000, lockWaitMs: 15000, retries: 3 });
  } catch (caught) {
    // The provider mutation already happened; the local commit is uncertain.
    await settleClaims(plans.flatMap(plan => plan.claims), 'outcome_unknown', 'local_commit_failed');
    requestProviderReadback(plans, input.imapManager);
    throw caught;
  }

  for (const plan of plans) {
    updateFolderCountsForAction(plan.mutatedRows, input.action, input.imapManager, input.userId);
    broadcastMessageFlagsForAction(plan.mutatedRows, input.action, input.imapManager, input.userId);
    for (const item of plan.provider?.resync ?? []) resyncFolderOnDemand(input.imapManager, item.account, item.folder, 'CE action resync failed:');
  }
  return results;
}

export async function applyConversationAction({
  userId,
  conversationId,
  scope = 'THIS_COPY',
  copyId = null,
  logicalMessageId = null,
  action,
  isRead = undefined,
  isStarred = undefined,
  targetFolder = undefined,
  imapManager = null,
}: {
  userId?: string | null;
  conversationId?: string | null;
  scope?: string;
  copyId?: string | null;
  logicalMessageId?: string | null;
  action: string;
  isRead?: boolean;
  isStarred?: boolean;
  targetFolder?: string | null;
  imapManager?: ConversationImapManager | null;
}) {
  if (!userId) throw Object.assign(new Error('userId is required'), { statusCode: 400 });
  if (!conversationId) throw Object.assign(new Error('conversationId is required'), { statusCode: 400 });
  assertScope(scope);
  if (!['archive', 'move', 'delete', 'read', 'star'].includes(action)) {
    throw Object.assign(new Error(`Unsupported conversation action: ${action}`), { statusCode: 400 });
  }
  if (action === 'move' && !targetFolder) {
    throw Object.assign(new Error('targetFolder required'), { statusCode: 400 });
  }

  if (performsProviderIo(action, imapManager)) {
    const [result] = await executeProviderAction({
      userId, items: [{ conversationId, copyId, logicalMessageId }], scope, action,
      copyId, logicalMessageId, targetFolder, imapManager,
    });
    return {
      ok: true,
      action,
      scope,
      conversationId: result.conversationId,
      selectedCopyId: result.selectedCopyId,
      affectedIds: result.affectedIds,
      affectedCount: result.affectedCount,
    };
  }

  return withTransaction(async client => {
    const resolved = await resolvePhysicalIds(client, {
      userId, conversationId, scope, copyId, logicalMessageId,
    });
    const ids = resolved.rows.map(row => row.id);
    let result: ActionResult;

    if (action === 'read') {
      result = await client.query<ActionRow>('UPDATE messages SET is_read = $1, read_changed_at = NOW() WHERE id = ANY($2::uuid[]) RETURNING id, is_read', [!!isRead, ids]);
    } else if (action === 'star') {
      result = await client.query<ActionRow>('UPDATE messages SET is_starred = $1, star_changed_at = NOW() WHERE id = ANY($2::uuid[]) RETURNING id, is_starred', [!!isStarred, ids]);
    } else if (action === 'delete') {
      result = await client.query<ActionRow>(`UPDATE messages SET is_deleted = true WHERE id = ANY($1::uuid[]) RETURNING id`, [ids]);
    } else if (action === 'archive') {
      result = await archiveRows(client, resolved.rows, userId, imapManager);
    } else if (action === 'move' && targetFolder) {
      const destinations = new Map();
      for (const row of resolved.rows) {
        const destination = await resolveMoveDestination(client, row.account_id, targetFolder);
        if (!destination) throw Object.assign(new Error(`Destination folder not found for account: ${targetFolder}`), { statusCode: 409 });
        destinations.set(row.id, destination);
      }
      const providerResult = await movePhysicalRowsWithProvider(client, resolved.rows, destinations, imapManager);
      const movedRows: ActionRow[] = [];
      let movedRowCount = 0;
      const deleteIds: string[] = [];
      const updateIds: string[] = [];
      const updateUids: (number | string)[] = [];
      for (const row of providerResult.moved) {
        if (row.newUid == null) {
          deleteIds.push(row.id);
        } else {
          updateIds.push(row.id);
          updateUids.push(row.newUid);
        }
      }

      if (deleteIds.length > 0) {
        await client.query('DELETE FROM messages WHERE id = ANY($1::uuid[])', [deleteIds]);
        for (const id of deleteIds) {
          movedRows.push({ id, folder: targetFolder, needsResync: true });
        }
        movedRowCount += deleteIds.length;
      }

      if (updateIds.length > 0) {
        const updated = await client.query<ActionRow>('UPDATE messages AS m SET folder = $1, uid = v.uid FROM unnest($2::uuid[], $3::bigint[]) AS v(id, uid) WHERE m.id = v.id RETURNING m.id, m.folder', [targetFolder, updateIds, updateUids]);
        movedRows.push(...updated.rows);
        movedRowCount += updated.rowCount || updated.rows.length;
      }
      result = { rows: movedRows, rowCount: movedRowCount };
      for (const item of providerResult.resync) resyncFolderOnDemand(imapManager, item.account, item.folder, 'CE move resync failed:');
    } else {
      throw Object.assign(new Error(`Unsupported conversation action: ${action}`), { statusCode: 400 });
    }

    // Recompute aggregates for every affected conversation, including the source
    // conversation when a copy is moved/deleted and any destination is external.
    await client.query(
      `UPDATE conversations c SET
         logical_message_count = COALESCE((SELECT COUNT(DISTINCT m.logical_message_id) FROM messages m WHERE m.conversation_id = c.id AND m.is_deleted = false), 0),
         copy_count = COALESCE((SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id AND m.is_deleted = false), 0),
         unread_count = COALESCE((SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id AND m.is_deleted = false AND NOT m.is_read), 0),
         last_message_at = (SELECT MAX(m.date) FROM messages m WHERE m.conversation_id = c.id AND m.is_deleted = false),
         updated_at = NOW()
       WHERE c.id = $1 AND c.user_id = $2`,
      [resolved.canonicalConversationId, userId],
    );

    const mutatedRows = result.rows.map(row => ({ ...resolvedRowFor(resolved.rows, row.id), ...row }));
    updateFolderCountsForAction(mutatedRows, action, imapManager, userId);
    broadcastMessageFlagsForAction(mutatedRows, action, imapManager, userId);
    return {
      ok: true,
      action,
      scope,
      conversationId: resolved.canonicalConversationId,
      selectedCopyId: resolved.selected.id,
      affectedIds: mutatedRows.map(row => row.id),
      affectedCount: result.rowCount,
    };
  }, { serializable: true });
}

interface BulkConversationSelector {
  conversationId: string;
  copyId?: string | null;
  logicalMessageId?: string | null;
}

interface BulkConversationActionInput {
  userId: string;
  /** Whole-conversation selectors; used when `items` is not supplied. */
  conversationIds?: string[] | null;
  /** Per-row selectors for copy/logical-message scopes. */
  items?: BulkConversationSelector[] | null;
  scope: string;
  action: string;
  /** Fallback selector applied to items that do not carry their own. */
  copyId?: string | null;
  logicalMessageId?: string | null;
  isRead?: boolean;
  isStarred?: boolean;
  targetFolder?: string | null;
  imapManager?: ConversationImapManager | null;
}

export interface ConversationImapManager {
  broadcast?(payload: unknown, userId?: string): void;
  bulkMoveMessages?(account: unknown, uids: unknown[], src: string, dest: string): Promise<{
    succeeded?: Array<string | number>;
    uidMap?: Map<number, number> | null;
    [key: string]: unknown;
  }>;
  syncFolderOnDemand?(account: unknown, folder: string): Promise<unknown>;
}

/**
 * Dispatch a best-effort folder resync through an optional manager capability.
 * A manager that lacks the method fails the same way the direct call would.
 */
function resyncFolderOnDemand(imapManager: ConversationImapManager | null, account: unknown, folder: string, warning: string) {
  if (!imapManager) return;
  const syncFolderOnDemand = imapManager.syncFolderOnDemand;
  if (!syncFolderOnDemand) throw new TypeError('imapManager.syncFolderOnDemand is not a function');
  syncFolderOnDemand(account, folder)?.catch((err: Error) => console.warn(warning, err.message));
}

export async function applyBulkConversationAction({ userId, conversationIds = null, items = null, scope, action, ...options }: BulkConversationActionInput) {
  const {
    imapManager = null,
  } = options;
  const normalizedItems = Array.isArray(items)
    ? items.filter(item => item && item.conversationId).map(item => ({
      conversationId: String(item.conversationId),
      copyId: item.copyId || null,
      logicalMessageId: item.logicalMessageId || null,
    }))
    : normalizeIds(conversationIds).map(conversationId => ({ conversationId, copyId: null, logicalMessageId: null }));
  if (!normalizedItems.length) throw Object.assign(new Error('conversationIds or items required'), { statusCode: 400 });
  if (normalizedItems.length > MAX_BULK_CONVERSATION_ITEMS) {
    throw Object.assign(new Error(`Too many items — maximum ${MAX_BULK_CONVERSATION_ITEMS} per request`), { statusCode: 400 });
  }
  assertScope(scope);
  if (scope !== 'WHOLE_CONVERSATION' && normalizedItems.some(item => !item.copyId && !item.logicalMessageId)) {
    throw Object.assign(new Error(`Bulk scope ${scope} requires copyId or logicalMessageId selectors`), { statusCode: 400 });
  }
  if (!['archive', 'move', 'delete', 'read', 'star'].includes(action)) {
    throw Object.assign(new Error(`Unsupported conversation action: ${action}`), { statusCode: 400 });
  }
  if (performsProviderIo(action, imapManager)) {
    const results = await executeProviderAction({
      userId, items: normalizedItems, scope, action,
      copyId: options.copyId, logicalMessageId: options.logicalMessageId,
      targetFolder: options.targetFolder, imapManager,
    });
    return {
      ok: true,
      action,
      scope,
      conversationIds: normalizedItems.map(item => item.conversationId),
      affectedIds: results.flatMap(result => result.affectedIds),
      affectedCount: results.reduce((sum, result) => sum + result.affectedCount, 0),
    };
  }
  return withTransaction(async client => {
    const results: Array<{
      conversationId: string;
      selectedCopyId: string;
      affectedIds: string[];
      affectedCount: number;
    }> = [];
    // Resolve/lock in deterministic conversation UUID order while retaining each
    // caller-selected physical/logical selector. This prevents a bulk action from
    // silently falling back to the globally latest copy.
    for (const item of [...normalizedItems].sort((a, b) => a.conversationId.localeCompare(b.conversationId))) {
      const resolved = await resolvePhysicalIds(client, {
        userId, conversationId: item.conversationId, scope,
        copyId: item.copyId || options.copyId,
        logicalMessageId: item.logicalMessageId || options.logicalMessageId,
      });
      const physicalIds = resolved.rows.map(row => row.id);
      let result: ActionResult;
      const previousRows = resolved.rows.map(row => ({ ...row }));
      if (action === 'read') result = await client.query<ActionRow>('UPDATE messages SET is_read = $1, read_changed_at = NOW() WHERE id = ANY($2::uuid[]) RETURNING id', [!!options.isRead, physicalIds]);
      else if (action === 'star') result = await client.query<ActionRow>('UPDATE messages SET is_starred = $1, star_changed_at = NOW() WHERE id = ANY($2::uuid[]) RETURNING id', [!!options.isStarred, physicalIds]);
      else if (action === 'delete') result = await client.query<ActionRow>('UPDATE messages SET is_deleted = true WHERE id = ANY($1::uuid[]) RETURNING id', [physicalIds]);
      else if (action === 'archive') result = await archiveRows(client, resolved.rows, userId, imapManager);
      else {
        if (!options.targetFolder) throw Object.assign(new Error('targetFolder required'), { statusCode: 400 });
        const destinations = new Map();
        for (const row of resolved.rows) {
          const destination = await resolveMoveDestination(client, row.account_id, options.targetFolder);
          if (!destination) throw Object.assign(new Error(`Destination folder not found for account: ${options.targetFolder}`), { statusCode: 409 });
          destinations.set(row.id, destination);
        }
        const providerResult = await movePhysicalRowsWithProvider(client, resolved.rows, destinations, imapManager);
        const movedRows: ActionRow[] = [];
        let movedRowCount = 0;
        const deleteIds: string[] = [];
        const updateIds: string[] = [];
        const updateUids: (number | string)[] = [];
        for (const row of providerResult.moved) {
          if (row.newUid == null) {
            deleteIds.push(row.id);
          } else {
            updateIds.push(row.id);
            updateUids.push(row.newUid);
          }
        }

        if (deleteIds.length > 0) {
          await client.query('DELETE FROM messages WHERE id = ANY($1::uuid[])', [deleteIds]);
          for (const id of deleteIds) {
            movedRows.push({ id });
          }
          movedRowCount += deleteIds.length;
        }

        if (updateIds.length > 0) {
          const updated = await client.query<ActionRow>('UPDATE messages AS m SET folder = $1, uid = v.uid FROM unnest($2::uuid[], $3::bigint[]) AS v(id, uid) WHERE m.id = v.id RETURNING m.id', [options.targetFolder, updateIds, updateUids]);
          movedRows.push(...updated.rows);
          movedRowCount += updated.rowCount || updated.rows.length;
        }
        result = { rows: movedRows, rowCount: movedRowCount };
        for (const item of providerResult.resync) resyncFolderOnDemand(imapManager, item.account, item.folder, 'CE bulk move resync failed:');
      }
      await client.query(`UPDATE conversations c SET logical_message_count = COALESCE((SELECT COUNT(DISTINCT m.logical_message_id) FROM messages m WHERE m.conversation_id = c.id AND NOT m.is_deleted),0), copy_count = COALESCE((SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id AND NOT m.is_deleted),0), unread_count = COALESCE((SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id AND NOT m.is_deleted AND NOT m.is_read),0), last_message_at = (SELECT MAX(m.date) FROM messages m WHERE m.conversation_id = c.id AND NOT m.is_deleted), updated_at = NOW() WHERE c.id = $1 AND c.user_id = $2`, [resolved.canonicalConversationId, userId]);
      updateFolderCountsForAction(result.rows.map(row => ({ ...resolvedRowFor(previousRows, row.id), ...row })), action, imapManager, userId);
      results.push({ conversationId: resolved.canonicalConversationId, selectedCopyId: resolved.selected.id, affectedIds: result.rows.map(row => row.id), affectedCount: result.rows.length });
    }
    return { ok: true, action, scope, conversationIds: normalizedItems.map(item => item.conversationId), affectedIds: results.flatMap(result => result.affectedIds), affectedCount: results.reduce((sum, result) => sum + result.affectedCount, 0) };
  }, { serializable: true });
}
