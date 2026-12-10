// Real PostgreSQL tests for Microsoft Graph mail folder discovery (P07b). The
// provider is faked at the HTTP boundary; the folder projection, the collection
// link, the lease and the sync-state bookkeeping are real.
//
// Run with:
//   DB_HOST=localhost DB_PORT=5432 DB_NAME=mailflow_test DB_USER=… DB_PASSWORD=… \
//     npx vitest run src/services/providers/microsoft/graphMailSync.integration.test.ts

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'crypto';
import type { PoolClient } from 'pg';
import { pool } from '../../db.js';
import { drainMailFlagReadbacks, enqueueMailFlagIntent } from '../../mailFlagState.js';
import {
  MICROSOFT_GRANT_AUDIENCE,
  MICROSOFT_ISSUER,
  storeOAuthGrant,
  upsertProviderConnection,
} from '../../providerAuthService.js';
import { acquireSyncLease, ensureSyncState } from '../../syncCoordinator.js';
import { reconcileGraphMailVisibility, graphFolderIdForPath, listGraphFolderTargets, syncGraphMailFolders, syncGraphMailFoldersForAccount, syncGraphMailMessagesForAccount } from './graphMailSync.js';
import { graphFlagIntent } from './graphMailMutations.js';
import { persistConversationCopiesForRows, persistConversationCopyForRow } from '../../conversationRowIngest.js';

const hasPg = process.env.DB_HOST && process.env.DB_NAME;
const describeOrSkip = hasPg ? describe : describe.skip;

const USER_ID = '00000000-0000-0000-0000-0000000004b1';
const ACCOUNT_ID = '00000000-0000-0000-0000-0000000004b2';
const COMPARE_ACCOUNT_ID = '00000000-0000-0000-0000-0000000004b3';
const CONFIG = { clientId: 'client-1', clientSecret: 'secret-1', redirectUri: 'https://x/cb', providerRedirectUri: 'https://x/oauth/provider/microsoft/callback', tenantId: 'common' };
const originalKey = process.env.ENCRYPTION_KEY;

function json(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, headers: new Headers(), json: async () => body } as Response;
}

/**
 * A single-page folder tree, served for every folder request in a run.
 *
 * The fixtures carry `wellKnownName` to say which folder plays which role, but v1.0 does not return that
 * property (GRAPH-01) — the adapter resolves each role from `GET /me/mailFolders/{alias}` inside one JSON
 * `$batch` instead. The fake therefore answers the batch from the fixture and serves the positional pages to
 * the tree walk. The first delta round is the complete folder list; later rounds are derived from the same
 * fixtures unless a case passes explicit `delta` pages (needed to express a provider-side deletion).
 */
function fakeFolders(
  pages: Array<unknown | (() => Response)>,
  options: { delta?: Array<unknown | (() => Response)> } = {},
): { fetchImpl: typeof fetch; urls: string[] } {
  const urls: string[] = [];
  let index = 0;
  let deltaIndex = 0;
  const aliasIds = new Map<string, string>();
  const collect = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    const folder = value as { id?: string; wellKnownName?: string | null };
    if (folder.id && folder.wellKnownName) aliasIds.set(folder.wellKnownName.toLowerCase(), folder.id);
  };
  for (const page of pages) {
    if (typeof page === 'function') continue;
    const value = (page as { value?: unknown[] }).value;
    if (Array.isArray(value)) value.forEach(collect);
  }
  const listedFolders = () => pages
    .filter((page): page is { value: unknown[] } => typeof page !== 'function' && Array.isArray((page as { value?: unknown[] })?.value))
    .flatMap(page => page.value);
  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    urls.push(String(url));
    const target = String(url);
    const path = new URL(target).pathname;
    if (path.endsWith('/$batch')) {
      const requests = (JSON.parse(String(init?.body)) as { requests: Array<{ id: string; url: string }> }).requests;
      return json({
        responses: requests.map(request => {
          const alias = /\/me\/mailFolders\/([^/?]+)/.exec(request.url)?.[1]?.toLowerCase() ?? '';
          const id = aliasIds.get(alias);
          return id
            ? { id: request.id, status: 200, body: { id } }
            : { id: request.id, status: 404, body: { error: { code: 'ErrorItemNotFound', message: 'not found' } } };
        }),
      });
    }
    if (path.endsWith('/me/mailFolders/delta')) {
      if (options.delta?.length) {
        const page = options.delta[Math.min(deltaIndex, options.delta.length - 1)];
        deltaIndex += 1;
        return typeof page === 'function' ? page() : json(page);
      }
      return json({
        value: listedFolders(),
        '@odata.deltaLink': `https://graph.microsoft.com/v1.0/me/mailFolders/delta?$deltatoken=${deltaIndex++}`,
      });
    }
    const aliasMatch = /\/me\/mailFolders\/([^/]+)$/.exec(path);
    if (aliasMatch && !path.endsWith('/childFolders')) {
      const id = aliasIds.get(decodeURIComponent(aliasMatch[1]).toLowerCase());
      return id ? json({ id }) : new Response('not found', { status: 404 });
    }
    const page = pages[Math.min(index, pages.length - 1)];
    index += 1;
    return typeof page === 'function' ? (page as () => Response)() : json(page);
  };
  return { fetchImpl: fetchImpl as unknown as typeof fetch, urls };
}

async function autocommit<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try { return await fn(client); } finally { client.release(); }
}

async function inTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function seedConnection(): Promise<string> {
  return inTransaction(async client => {
    const connectionId = await upsertProviderConnection(client, {
      userId: USER_ID, provider: 'microsoft', issuer: MICROSOFT_ISSUER, subject: 'ms-sub-mail',
    });
    await storeOAuthGrant(client, {
      connectionId,
      audience: MICROSOFT_GRANT_AUDIENCE,
      accessToken: 'graph-access-valid',
      refreshToken: 'graph-refresh-1',
      expiresAt: new Date(Date.now() + 3600_000),
      scopes: ['https://graph.microsoft.com/Mail.ReadWrite'],
      clientIdAtIssue: CONFIG.clientId,
    });
    await client.query(
      `INSERT INTO email_accounts (id, user_id, name, email_address, protocol, imap_host, mail_transport, provider_connection_id)
       VALUES ($1, $2, 'Outlook', 'sam@contoso.test', 'imap', 'outlook.office365.com', 'microsoft_graph', $3)
       ON CONFLICT (id) DO UPDATE SET provider_connection_id = EXCLUDED.provider_connection_id, mail_transport = 'microsoft_graph'`,
      [ACCOUNT_ID, USER_ID, connectionId],
    );
    return connectionId;
  });
}

async function storedFolders(): Promise<Array<{ path: string; name: string; special_use: string | null }>> {
  const result = await autocommit(client => client.query<{ path: string; name: string; special_use: string | null }>(
    'SELECT path, name, special_use FROM folders WHERE account_id = $1 ORDER BY path', [ACCOUNT_ID],
  ));
  return result.rows;
}

const TREE = {
  value: [
    { id: 'graph-inbox', displayName: 'Inbox', wellKnownName: 'inbox', childFolderCount: 1 },
    { id: 'graph-sent', displayName: 'Sent Items', wellKnownName: 'sentitems', childFolderCount: 0 },
  ],
};

const CHILDREN = {
  value: [{ id: 'graph-work', displayName: 'Work', parentFolderId: 'graph-inbox', childFolderCount: 1 }],
};

const WORK_CHILDREN = {
  value: [{ id: 'graph-projects', displayName: 'Projects', parentFolderId: 'graph-work', childFolderCount: 0 }],
};

describeOrSkip('Microsoft Graph mail folder discovery (PostgreSQL)', () => {
  beforeAll(async () => {
    process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
    await autocommit(client => client.query(
      `INSERT INTO users (id, username) VALUES ($1, 'graph-mail-user') ON CONFLICT (id) DO NOTHING`,
      [USER_ID],
    ));
  });

  afterAll(async () => {
    await autocommit(client => client.query('DELETE FROM users WHERE id = $1', [USER_ID]));
    if (originalKey === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = originalKey;
  });

  beforeEach(async () => {
    await autocommit(async client => {
      // Cascades to folders and messages; the connection goes first so nothing
      // re-links an account to it.
      await client.query('DELETE FROM provider_connections WHERE user_id = $1', [USER_ID]);
      await client.query('DELETE FROM email_accounts WHERE user_id = $1', [USER_ID]);
    });
  });

  it('projects the folder tree into the local model and links each folder to its Graph id', async () => {
    const connectionId = await seedConnection();
    const provider = fakeFolders([TREE, CHILDREN, WORK_CHILDREN]);

    const results = await syncGraphMailFolders({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: provider.fetchImpl });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ accountId: ACCOUNT_ID, folders: 4, created: 4, updated: 0, renamed: 0 });
    // One `$batch` resolves the well-known roles; the folder delta follows.
    expect(provider.urls[0]).toContain('/$batch');
    expect(provider.urls[1]).toContain('/me/mailFolders/delta');

    // The well-known folders keep the canonical local paths the rest of the
    // application compares against; the ordinary ones derive a nested path.
    expect(await storedFolders()).toEqual([
      { path: 'INBOX', name: 'Inbox', special_use: '\\Inbox' },
      { path: 'INBOX/Work', name: 'Work', special_use: null },
      { path: 'INBOX/Work/Projects', name: 'Projects', special_use: null },
      { path: 'Sent', name: 'Sent Items', special_use: '\\Sent' },
    ]);

    const links = await autocommit(client => client.query<{ remote_id: string; local_folder_id: string | null }>(
      `SELECT remote_id, local_folder_id FROM integration_collections
        WHERE connection_id = $1 AND kind = 'mail_folder' ORDER BY remote_id`, [connectionId],
    ));
    expect(links.rows.map(row => row.remote_id)).toEqual(['graph-inbox', 'graph-projects', 'graph-sent', 'graph-work']);
    for (const row of links.rows) expect(row.local_folder_id).not.toBeNull();

    const state = await autocommit(client => client.query<{ last_success_at: Date | null; last_error_code: string | null; coverage: string }>(
      `SELECT last_success_at, last_error_code, coverage FROM sync_states WHERE user_id = $1 AND feature = 'mail' AND coverage = 'folders'`, [USER_ID],
    ));
    expect(state.rows[0]?.last_success_at).not.toBeNull();
    expect(state.rows[0]?.last_error_code).toBeNull();
  });

  it('is idempotent: a second run updates the same rows instead of duplicating them', async () => {
    const connectionId = await seedConnection();
    await syncGraphMailFolders({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeFolders([TREE, CHILDREN, WORK_CHILDREN]).fetchImpl });
    const first = await storedFolders();

    // The delta reports the same folders with the same names and parents: no structural change, so the
    // tree is not walked and no link is rewritten.
    const second = await syncGraphMailFolders({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeFolders([TREE, CHILDREN, WORK_CHILDREN]).fetchImpl });
    expect(second[0]).toMatchObject({ created: 0, updated: 0, renamed: 0 });
    expect(await storedFolders()).toEqual(first);
  });

  it('retracts the link of a folder a complete snapshot no longer lists', async () => {
    // GRAPH-06: a folder deleted at the provider stayed a target, kept being synchronised and answered 404,
    // which ended the whole mailbox's run. A complete snapshot now retracts the links it does not list.
    const connectionId = await seedConnection();
    await syncGraphMailFolders({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeFolders([FLAT_TREE]).fetchImpl });
    const before = await autocommit(client => client.query<{ remote_id: string; enabled: boolean }>(
      "SELECT remote_id, enabled FROM integration_collections WHERE user_id = $1 AND kind = 'mail_folder' ORDER BY remote_id", [USER_ID],
    ));
    expect(before.rows).toEqual([
      { remote_id: 'graph-inbox', enabled: true },
      { remote_id: 'graph-sent', enabled: true },
    ]);

    // The provider no longer has Sent Items: the delta reports it as removed, which is a structural
    // change, so the authoritative tree is read and the vanished link is retracted.
    const reduced = { value: [FLAT_TREE.value[0]] };
    const result = await syncGraphMailFolders({
      userId: USER_ID, connectionId, config: CONFIG,
      fetchImpl: fakeFolders([reduced], {
        delta: [{ value: [{ id: 'graph-sent', '@removed': { reason: 'deleted' } }], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/delta?$deltatoken=removed' }],
      }).fetchImpl,
    });
    expect(result[0]).toMatchObject({ retracted: 1 });

    const after = await autocommit(client => client.query<{ remote_id: string; enabled: boolean }>(
      "SELECT remote_id, enabled FROM integration_collections WHERE user_id = $1 AND kind = 'mail_folder' ORDER BY remote_id", [USER_ID],
    ));
    // The vanished folder is no longer a target; the one that still exists is untouched.
    expect(after.rows).toEqual([
      { remote_id: 'graph-inbox', enabled: true },
      { remote_id: 'graph-sent', enabled: false },
    ]);
  });

  it('reads the folder delta without walking the tree when nothing structural changed', async () => {
    const connectionId = await seedConnection();
    await syncGraphMailFolders({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeFolders([TREE, CHILDREN, WORK_CHILDREN]).fetchImpl });

    // A delta that only refreshes a counter: no tree request may be made.
    const provider = fakeFolders([TREE], {
      delta: [{
        value: [{ id: 'graph-inbox', displayName: 'Inbox', wellKnownName: 'inbox', totalItemCount: 9, unreadItemCount: 3 }],
        '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/delta?$deltatoken=counts',
      }],
    });
    const result = await syncGraphMailFolders({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: provider.fetchImpl });
    expect(result[0]).toMatchObject({ created: 0, updated: 0, renamed: 0 });
    // Exactly one folder request besides the role-map batch: the delta. No tree walk.
    expect(provider.urls.filter(url => !url.endsWith('/$batch'))).toEqual([expect.stringContaining('/mailFolders/delta')]);
    const counts = await autocommit(client => client.query<{ total_count: number; unread_count: number }>(
      "SELECT total_count, unread_count FROM folders WHERE account_id = $1 AND path = 'INBOX'", [ACCOUNT_ID],
    ));
    expect(counts.rows[0]).toEqual({ total_count: 9, unread_count: 3 });
  });

  it('resolves the well-known folder ids once for the whole connection', async () => {
    const connectionId = await seedConnection();
    // A second mailbox under the same connection: the role map belongs to the connection, not the account.
    await autocommit(client => client.query(
      `INSERT INTO email_accounts (id, user_id, name, email_address, protocol, imap_host, mail_transport, provider_connection_id)
       VALUES ($1, $2, 'Second', 'second@contoso.test', 'imap', 'outlook.office365.com', 'microsoft_graph', $3)
       ON CONFLICT (id) DO NOTHING`,
      [COMPARE_ACCOUNT_ID, USER_ID, connectionId],
    ));
    const provider = fakeFolders([TREE, CHILDREN, WORK_CHILDREN]);
    await syncGraphMailFolders({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: provider.fetchImpl });
    // One JSON `$batch` for the role map, whatever the number of accounts.
    expect(provider.urls.filter(url => url.endsWith('/$batch'))).toHaveLength(1);
  });

  it('syncs INBOX first, whatever the provider id order', async () => {
    const connectionId = await seedConnection();
    const tree = {
      value: [
        { id: 'aaa-archive', displayName: 'Archive', wellKnownName: 'archive', childFolderCount: 0 },
        { id: 'zzz-inbox', displayName: 'Inbox', wellKnownName: 'inbox', childFolderCount: 0 },
      ],
    };
    await syncGraphMailFolders({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeFolders([tree]).fetchImpl });
    const targets = await inTransaction(client => listGraphFolderTargets(client, { connectionId, accountId: ACCOUNT_ID }));
    expect(targets.map(target => target.folderPath)).toEqual(['INBOX', 'Archive']);
  });

  it('moves a renamed folder and its messages instead of orphaning them', async () => {
    const connectionId = await seedConnection();
    await syncGraphMailFolders({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeFolders([TREE, CHILDREN, WORK_CHILDREN]).fetchImpl });

    // A message sits under the folder that is about to be renamed.
    await autocommit(client => client.query(
      `INSERT INTO messages (account_id, uid, folder, subject) VALUES ($1, 1, 'INBOX/Work/Projects', 'Quarterly plan')`,
      [ACCOUNT_ID],
    ));

    const renamed = {
      ...TREE,
      value: [TREE.value[0], TREE.value[1]],
    };
    const renamedChildren = { value: [{ id: 'graph-work', displayName: 'Work', parentFolderId: 'graph-inbox', childFolderCount: 1 }] };
    const renamedGrandchildren = { value: [{ id: 'graph-projects', displayName: 'Programmes', parentFolderId: 'graph-work', childFolderCount: 0 }] };

    const result = await syncGraphMailFolders({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeFolders([renamed, renamedChildren, renamedGrandchildren]).fetchImpl });
    expect(result[0]).toMatchObject({ renamed: 1, relocatedMessages: 1 });

    expect((await storedFolders()).map(row => row.path)).toEqual(['INBOX', 'INBOX/Work', 'INBOX/Work/Programmes', 'Sent']);
    const message = await autocommit(client => client.query<{ folder: string }>('SELECT folder FROM messages WHERE account_id = $1', [ACCOUNT_ID]));
    expect(message.rows[0]?.folder).toBe('INBOX/Work/Programmes');
  });

  it('applies a large snapshot in chunks, commits each chunk independently and keeps a rename correct', async () => {
    const connectionId = await seedConnection();
    const tree = (workName: string, extra: Array<Record<string, unknown>> = []) => ({
      value: [
        { id: 'graph-inbox', displayName: 'Inbox', wellKnownName: 'inbox', childFolderCount: 0 },
        { id: 'graph-sent', displayName: 'Sent Items', wellKnownName: 'sentitems', childFolderCount: 0 },
        { id: 'graph-work', displayName: workName, childFolderCount: 0 },
        ...Array.from({ length: 120 }, (_, index) => ({
          id: `graph-extra-${index}`, displayName: `Extra ${String(index).padStart(3, '0')}`, childFolderCount: 0,
        })),
        ...extra,
      ],
    });
    await syncGraphMailFolders({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeFolders([tree('Work')]).fetchImpl });
    await autocommit(client => client.query(
      `INSERT INTO messages (account_id, uid, folder, subject) VALUES ($1, 1, 'Work', 'Quarterly plan')`,
      [ACCOUNT_ID],
    ));
    const before = await autocommit(client => client.query<{ cursor: string | null }>(
      `SELECT cursor FROM sync_states WHERE user_id = $1 AND feature = 'mail' AND coverage = 'folders'`, [USER_ID],
    ));

    // A trigger fails the folder that sorts last, so the chunks before it have already committed.
    // It is scoped to this test's account so concurrent suites on the shared database are untouched.
    await autocommit(client => client.query(
      `CREATE FUNCTION graph_chunk_fail() RETURNS trigger AS $$
       BEGIN IF NEW.account_id = '${ACCOUNT_ID}' AND NEW.path = 'zz-Fail' THEN RAISE EXCEPTION 'chunk failure'; END IF; RETURN NEW; END; $$ LANGUAGE plpgsql`,
    ));
    await autocommit(client => client.query(
      'CREATE TRIGGER graph_chunk_fail BEFORE INSERT OR UPDATE ON folders FOR EACH ROW EXECUTE FUNCTION graph_chunk_fail()',
    ));
    try {
      await expect(syncGraphMailFolders({
        userId: USER_ID, connectionId, config: CONFIG, folderApplyChunk: 40,
        fetchImpl: fakeFolders([tree('Work Renamed', [
          { id: 'graph-early', displayName: 'AAA Early', childFolderCount: 0 },
          { id: 'graph-fail', displayName: 'zz-Fail', childFolderCount: 0 },
        ])]).fetchImpl,
      })).rejects.toThrow();
    } finally {
      await autocommit(client => client.query('DROP TRIGGER IF EXISTS graph_chunk_fail ON folders'));
      await autocommit(client => client.query('DROP FUNCTION IF EXISTS graph_chunk_fail()'));
    }

    // The committed chunks survive; the cursor is only stored after the last one.
    const partial = await autocommit(client => client.query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM folders WHERE account_id = $1', [ACCOUNT_ID],
    ));
    expect(Number(partial.rows[0]?.count)).toBeGreaterThan(123);
    expect(Number(partial.rows[0]?.count)).toBeLessThan(125);
    const afterFailure = await autocommit(client => client.query<{ cursor: string | null; last_error_code: string | null }>(
      `SELECT cursor, last_error_code FROM sync_states WHERE user_id = $1 AND feature = 'mail' AND coverage = 'folders'`, [USER_ID],
    ));
    expect(afterFailure.rows[0]?.cursor).toBe(before.rows[0]?.cursor ?? null);
    expect(afterFailure.rows[0]?.last_error_code).toBeTruthy();

    // A retry finishes the snapshot, and the rename moved the message with its folder.
    await syncGraphMailFolders({ userId: USER_ID, connectionId, config: CONFIG, folderApplyChunk: 40, fetchImpl: fakeFolders([tree('Work Renamed')]).fetchImpl });
    expect((await storedFolders()).some(row => row.path === 'Work Renamed')).toBe(true);
    const message = await autocommit(client => client.query<{ folder: string }>('SELECT folder FROM messages WHERE account_id = $1', [ACCOUNT_ID]));
    expect(message.rows[0]?.folder).toBe('Work Renamed');
  });

  it('keeps a renamed well-known folder on its canonical path', async () => {
    const connectionId = await seedConnection();
    await syncGraphMailFolders({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeFolders([TREE, CHILDREN, WORK_CHILDREN]).fetchImpl });

    const renamedInbox = {
      value: [
        { id: 'graph-inbox', displayName: 'Poczta', wellKnownName: 'inbox', childFolderCount: 1 },
        { id: 'graph-sent', displayName: 'Sent Items', wellKnownName: 'sentitems', childFolderCount: 0 },
      ],
    };
    await syncGraphMailFolders({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeFolders([renamedInbox, CHILDREN, WORK_CHILDREN]).fetchImpl });

    // The display name follows the provider; the path the application compares
    // against does not, so every INBOX assumption keeps working.
    const inbox = (await storedFolders()).find(row => row.special_use === '\\Inbox');
    expect(inbox).toMatchObject({ path: 'INBOX', name: 'Poczta' });
  });

  it('records the failure and keeps the error code when the provider refuses the call', async () => {
    const connectionId = await seedConnection();
    // A 403 rather than a 401: `graphGet` retries a 401 once through the token
    // service, which is a different path and not the one under test here.
    const forbidden = fakeFolders([], { delta: [() => json({ error: { code: 'ErrorAccessDenied', message: 'no mailbox' } }, 403)] });

    await expect(syncGraphMailFolders({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: forbidden.fetchImpl }))
      .rejects.toMatchObject({ code: 'INSUFFICIENT_SCOPES' });

    expect(await storedFolders()).toEqual([]);
    const state = await autocommit(client => client.query<{ last_error_code: string | null; last_success_at: Date | null }>(
      `SELECT last_error_code, last_success_at FROM sync_states WHERE user_id = $1 AND feature = 'mail' AND coverage = 'folders'`, [USER_ID],
    ));
    expect(state.rows[0]?.last_error_code).toBe('INSUFFICIENT_SCOPES');
  });

  it('refuses a second concurrent run through the sync lease', async () => {
    const connectionId = await seedConnection();
    // Hold the lease the way another worker would, then let this run try.
    await inTransaction(async client => {
      const syncStateId = await ensureSyncState(client, {
        userId: USER_ID, connectionId, accountId: ACCOUNT_ID, feature: 'mail', coverage: 'folders',
      });
      await acquireSyncLease(client, { syncStateId, owner: 'other-worker', leaseSeconds: 300 });
    });

    await expect(syncGraphMailFoldersForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: fakeFolders([TREE]).fetchImpl,
    })).rejects.toMatchObject({ code: 'SYNC_ALREADY_RUNNING' });
  });

  it('is a no-op for a connection with no Graph mail account', async () => {
    const connectionId = await inTransaction(async client => upsertProviderConnection(client, {
      userId: USER_ID, provider: 'microsoft', issuer: MICROSOFT_ISSUER, subject: 'ms-sub-no-mail',
    }));
    await expect(syncGraphMailFolders({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeFolders([TREE]).fetchImpl }))
      .resolves.toEqual([]);
  });
});

// ── Message metadata sync (P07b, second slice) ───────────────────────────────

const FLAT_TREE = {
  value: [
    { id: 'graph-inbox', displayName: 'Inbox', wellKnownName: 'inbox', childFolderCount: 0 },
    { id: 'graph-sent', displayName: 'Sent Items', wellKnownName: 'sentitems', childFolderCount: 0 },
  ],
};

const DELTA_INBOX = 'https://graph.microsoft.com/v1.0/me/mailFolders/graph-inbox/messages/delta?$deltatoken=inbox';
const DELTA_SENT = 'https://graph.microsoft.com/v1.0/me/mailFolders/graph-sent/messages/delta?$deltatoken=sent';

function graphMessage(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    internetMessageId: `<${id}@contoso.test>`,
    conversationId: `conv-${id}`,
    subject: `Subject ${id}`,
    bodyPreview: `Preview ${id}`,
    receivedDateTime: '2026-03-04T09:15:00Z',
    isRead: false,
    flag: { flagStatus: 'notFlagged' },
    from: { emailAddress: { name: 'Ada Lovelace', address: 'ada@contoso.test' } },
    toRecipients: [{ emailAddress: { address: 'sam@contoso.test' } }],
    ccRecipients: [],
    replyTo: [],
    ...overrides,
  };
}

/** Serve the folder tree once, then a scripted sequence of message delta pages. */
function fakeMailProvider(script: {
  inbox?: unknown[]; sent?: unknown[]; lookup?: Record<string, unknown | null>;
  idTranslations?: Record<string, string>;
  conversionError?: { status: number; code: string };
}) {
  const urls: string[] = [];
  const inbox = [...(script.inbox ?? [])];
  const sent = [...(script.sent ?? [])];
  const current = new Map<string, Record<string, unknown>>();
  for (const [pages, parent] of [[script.inbox ?? [], 'graph-inbox'], [script.sent ?? [], 'graph-sent']] as const) {
    for (const page of pages) {
      if (!page || typeof page !== 'object') continue;
      const values = (page as { value?: unknown }).value;
      if (!Array.isArray(values)) continue;
      for (const value of values) {
        if (value && typeof value === 'object' && typeof value.id === 'string' && !value['@removed']) {
          current.set(value.id, { parentFolderId: parent, ...value });
        }
      }
    }
  }
  const immutable = (id: string): string => id.startsWith('R::') ? id.slice(3) : script.idTranslations?.[id] ?? `I::${id}`;
  const rest = (id: string): string => {
    const candidates = Object.entries(script.idTranslations ?? {}).filter(([, stable]) => stable === id).map(([key]) => key);
    return candidates.find(key => script.lookup?.[key] !== null && (script.lookup?.[key] !== undefined || current.has(key)))
      ?? candidates[0] ?? (id.startsWith('I::') ? id.slice(3) : `R::${id}`);
  };
  const messageResult = (rawId: string, prefer: string): { status: number; body: unknown } => {
    const id = decodeURIComponent(rawId);
    const isStable = id.startsWith('I::') || Object.values(script.idTranslations ?? {}).includes(id);
    const key = isStable ? rest(id) : id;
    let value: unknown = Object.prototype.hasOwnProperty.call(script.lookup ?? {}, key)
      ? script.lookup?.[key] : current.get(key) ?? graphMessage(key, { parentFolderId: 'graph-inbox' });
    if (value === null) return { status: 404, body: { error: { code: 'ErrorItemNotFound', message: 'Message not found' } } };
    if (value && typeof value === 'object') {
      // The input stable ID is already the identity validated by conversion.
      value = { ...value, id: prefer.includes('ImmutableId') ? (isStable ? id : key) : key };
    }
    return { status: 200, body: value };
  };
  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    const target = String(url); urls.push(target);
    if (target.endsWith('/$batch') && String(init?.method ?? '').toUpperCase() === 'POST') {
      const body = JSON.parse(String(init?.body)) as { requests: Array<{ id: string; url: string; headers?: Record<string, string> }> };
      // Record the sub-request targets too: tests assert on which Graph resources were addressed.
      for (const request of body.requests) urls.push(request.url);
      return json({ responses: body.requests.map(request => {
        const match = /^\/me\/messages\/([^?]+)/.exec(request.url);
        if (!match) return { id: request.id, status: 501, headers: {}, body: { error: { code: 'NotSupported' } } };
        const result = messageResult(match[1]!, request.headers?.Prefer ?? '');
        return { id: request.id, status: result.status, headers: {}, body: result.body };
      }) });
    }
    if (target.includes('/translateExchangeIds')) {
      if (script.conversionError) return json({ error: { code: script.conversionError.code, message: 'cannot convert' } }, script.conversionError.status);
      const body = JSON.parse(String(init?.body)) as { inputIds: string[]; sourceIdType: string; targetIdType: string };
      return json({ value: body.inputIds.map(sourceId => ({ sourceId,
        targetId: body.sourceIdType === 'restId' ? immutable(sourceId) : rest(sourceId),
      })) });
    }
    if (target.includes('/childFolders')) return json({ value: [] });
    if (target.includes('/messages/delta')) {
      const next = target.includes('graph-inbox') ? inbox.shift() : sent.shift();
      return json(next ?? { value: [], '@odata.deltaLink': target.includes('graph-inbox') ? `${DELTA_INBOX}-empty` : `${DELTA_SENT}-empty` });
    }
    if (target.includes('/me/messages?')) {
      const filter = new URL(target).searchParams.get('$filter') ?? '';
      const messageId = filter.match(/internetMessageId eq '(.+)'/)?.[1]?.replace(/''/g, "'") ?? '';
      return json({ value: Object.values(script.lookup ?? {}).filter(value =>
        value !== null && typeof value === 'object' && 'internetMessageId' in value && value.internetMessageId === messageId,
      ) });
    }
    if (target.includes('/me/messages/')) {
      const rawId = new URL(target).pathname.split('/me/messages/')[1] ?? '';
      const result = messageResult(rawId, new Headers(init?.headers).get('prefer') ?? '');
      return json(result.body, result.status);
    }
    return json(FLAT_TREE);
  };
  return { fetchImpl: fetchImpl as unknown as typeof fetch, urls };
}

async function storedMessages(): Promise<Array<{ provider_message_id: string; folder: string; subject: string | null; thread_id: string | null; is_read: boolean; is_starred: boolean; from_email: string | null }>> {
  const result = await autocommit(client => client.query<{ provider_message_id: string; folder: string; subject: string | null; thread_id: string | null; is_read: boolean; is_starred: boolean; from_email: string | null }>(
    'SELECT provider_message_id, folder, subject, thread_id, is_read, is_starred, from_email FROM messages WHERE account_id = $1 ORDER BY provider_message_id',
    [ACCOUNT_ID],
  ));
  return result.rows;
}

async function discoverFolders(connectionId: string): Promise<void> {
  await syncGraphMailFolders({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeFolders([FLAT_TREE]).fetchImpl });
}


async function forcePendingRemovalsDue(): Promise<void> {
  await autocommit(client => client.query(
    `UPDATE graph_pending_message_removals
        SET verify_after = NOW() - INTERVAL '1 second',
            claimed_at = NULL
      WHERE account_id = $1`,
    [ACCOUNT_ID],
  ));
}

async function pendingRemovals(): Promise<Array<{
  provider_message_id: string;
  attempts: number;
  last_error_code: string | null;
}>> {
  const result = await autocommit(client => client.query<{
    provider_message_id: string;
    attempts: number;
    last_error_code: string | null;
  }>(
    `SELECT provider_message_id, attempts, last_error_code
       FROM graph_pending_message_removals
      WHERE account_id = $1
      ORDER BY provider_message_id`,
    [ACCOUNT_ID],
  ));
  return result.rows;
}

describeOrSkip('Microsoft Graph mail message sync (PostgreSQL)', () => {
  // This suite is separate from the folder one, so it establishes the same owner
  // and the same clean slate rather than depending on a sibling suite's hooks.
  beforeAll(async () => {
    if (!process.env.ENCRYPTION_KEY) process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
    await autocommit(client => client.query(
      `INSERT INTO users (id, username) VALUES ($1, 'graph-mail-message-user') ON CONFLICT (id) DO NOTHING`,
      [USER_ID],
    ));
  });

  beforeEach(async () => {
    await autocommit(async client => {
      await client.query('DELETE FROM provider_connections WHERE user_id = $1', [USER_ID]);
      await client.query('DELETE FROM email_accounts WHERE user_id = $1', [USER_ID]);
    });
  });

  it('ingests a baseline into the local message list with the provider identity', async () => {
    const connectionId = await seedConnection();
    await discoverFolders(connectionId);

    const provider = fakeMailProvider({
      inbox: [{ value: [graphMessage('m1'), graphMessage('m2', { isRead: true, flag: { flagStatus: 'flagged' } })], '@odata.deltaLink': DELTA_INBOX }],
    });
    const result = await syncGraphMailMessagesForAccount({ userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: provider.fetchImpl });

    // Both folders are baselines on the first run: neither has a cursor yet.
    expect(result).toMatchObject({ accountId: ACCOUNT_ID, folders: 2, created: 2, deleted: 0, fullSyncFolders: 2 });
    const messages = await storedMessages();
    expect(messages.map(row => row.provider_message_id)).toEqual(['m1', 'm2']);
    expect(messages[0]).toMatchObject({ folder: 'INBOX', subject: 'Subject m1', thread_id: 'conv-m1', is_read: false, is_starred: false, from_email: 'ada@contoso.test' });
    expect(messages[1]).toMatchObject({ is_read: true, is_starred: true });
    expect(provider.urls.some(url => url.includes('top='))).toBe(false);

    // The cursor is stored per folder, so the next run is incremental.
    const cursors = await autocommit(client => client.query<{ cursor: string | null }>(
      "SELECT cursor FROM sync_states WHERE user_id = $1 AND feature = 'mail' AND coverage = 'messages' ORDER BY cursor", [USER_ID],
    ));
    expect(cursors.rows.map(row => row.cursor)).toContain(DELTA_INBOX);
  });

  it('applies a delta change without deleting local mail from an ambiguous tombstone, and re-sends the stored cursor', async () => {
    const connectionId = await seedConnection();
    await discoverFolders(connectionId);
    await syncGraphMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG,
      fetchImpl: fakeMailProvider({ inbox: [{ value: [graphMessage('m1'), graphMessage('m2')], '@odata.deltaLink': DELTA_INBOX }] }).fetchImpl,
    });

    const delta = fakeMailProvider({
      inbox: [{ value: [graphMessage('m1', { subject: 'Renamed' }), { id: 'm2', '@removed': { reason: 'deleted' } }], '@odata.deltaLink': `${DELTA_INBOX}-2` }],
    });
    const result = await syncGraphMailMessagesForAccount({ userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: delta.fetchImpl });

    expect(result).toMatchObject({ created: 0, updated: 1, deleted: 0, skipped: 1, fullSyncFolders: 0 });
    const messages = await storedMessages();
    expect(messages.map(row => row.provider_message_id)).toEqual(['m1', 'm2']);
    expect(messages.find(row => row.provider_message_id === 'm1')?.subject).toBe('Renamed');
    // The stored delta link is what the run resumes from, not the folder's first page.
    expect(delta.urls.some(url => url.includes('inbox') && url.includes('deltatoken'))).toBe(true);
  });

  it('keeps and relocates a tombstoned message when its mutable Graph id changed', async () => {
    const connectionId = await seedConnection();
    await discoverFolders(connectionId);

    await syncGraphMailMessagesForAccount({
      userId: USER_ID,
      connectionId,
      accountId: ACCOUNT_ID,
      config: CONFIG,
      fetchImpl: fakeMailProvider({
        inbox: [{
          value: [graphMessage('old-id', {
            internetMessageId: '<read-test@contoso.test>',
          })],
          '@odata.deltaLink': DELTA_INBOX,
        }],
      }).fetchImpl,
    });

    const tombstone = fakeMailProvider({
      inbox: [{
        value: [{
          id: 'old-id',
          '@removed': { reason: 'deleted' },
        }],
        '@odata.deltaLink': `${DELTA_INBOX}-read`,
      }],
    });

    const first = await syncGraphMailMessagesForAccount({
      userId: USER_ID,
      connectionId,
      accountId: ACCOUNT_ID,
      config: CONFIG,
      fetchImpl: tombstone.fetchImpl,
    });

    // The delta that first sees the tombstone is never destructive and never
    // performs the provider lookup synchronously.
    expect(first.deleted).toBe(0);
    expect((await storedMessages()).some(row => row.provider_message_id === 'old-id')).toBe(true);
    expect(await pendingRemovals()).toEqual([
      expect.objectContaining({
        provider_message_id: 'old-id',
        attempts: 0,
      }),
    ]);
    expect(tombstone.urls.some(url => url.includes('/me/messages/old-id'))).toBe(false);

    await forcePendingRemovalsDue();

    const verifier = fakeMailProvider({
      inbox: [{
        value: [],
        '@odata.deltaLink': `${DELTA_INBOX}-verified`,
      }],
      idTranslations: { 'old-id': 'I::same-object', 'new-id': 'I::same-object' },
      lookup: {
        'old-id': null,
        'new-id': graphMessage('new-id', {
          internetMessageId: '<read-test@contoso.test>',
          parentFolderId: 'graph-inbox',
          isRead: true,
        }),
      },
    });

    const second = await syncGraphMailMessagesForAccount({
      userId: USER_ID,
      connectionId,
      accountId: ACCOUNT_ID,
      config: CONFIG,
      fetchImpl: verifier.fetchImpl,
    });

    expect(second.deleted).toBe(0);

    const messages = await storedMessages();
    expect(messages.some(row => row.provider_message_id === 'old-id')).toBe(false);
    expect(messages.some(row => row.provider_message_id === 'new-id' && row.folder === 'INBOX')).toBe(true);
    expect(await pendingRemovals()).toEqual([]);

    expect(verifier.urls.some(url => decodeURIComponent(url).includes('/me/messages/I::same-object'))).toBe(true);
    expect(verifier.urls.some(url => url.includes('/me/translateExchangeIds'))).toBe(true);
    expect(verifier.urls.some(url => url.includes('/me/messages?'))).toBe(false);
  });

  it('never deletes a message when its identity format cannot be verified', async () => {
    const connectionId = await seedConnection();
    await discoverFolders(connectionId);

    await syncGraphMailMessagesForAccount({
      userId: USER_ID,
      connectionId,
      accountId: ACCOUNT_ID,
      config: CONFIG,
      fetchImpl: fakeMailProvider({
        inbox: [{
          value: [graphMessage('m1'), graphMessage('m2')],
          '@odata.deltaLink': DELTA_INBOX,
        }],
      }).fetchImpl,
    });

    const tombstone = fakeMailProvider({
      inbox: [{
        value: [{ id: 'm2', '@removed': { reason: 'deleted' } }],
        '@odata.deltaLink': `${DELTA_INBOX}-deleted`,
      }],
    });

    const observed = await syncGraphMailMessagesForAccount({
      userId: USER_ID,
      connectionId,
      accountId: ACCOUNT_ID,
      config: CONFIG,
      fetchImpl: tombstone.fetchImpl,
    });

    expect(observed.deleted).toBe(0);
    expect((await storedMessages()).map(row => row.provider_message_id))
      .toEqual(['m1', 'm2']);

    await forcePendingRemovalsDue();

    const missing = () => fakeMailProvider({
      conversionError: { status: 400, code: "ErrorInvalidIdMalformed" },
      inbox: [{
        value: [],
        '@odata.deltaLink': `${DELTA_INBOX}-verify`,
      }],
      lookup: {
        m2: null,
      },
    });

    for (let attempt = 0; attempt < 3; attempt++) {
      const provider = missing();

      const result = await syncGraphMailMessagesForAccount({
        userId: USER_ID,
        connectionId,
        accountId: ACCOUNT_ID,
        config: CONFIG,
        fetchImpl: provider.fetchImpl,
      });

      expect(result.deleted).toBe(0);
      expect((await storedMessages()).map(row => row.provider_message_id))
        .toEqual(['m1', 'm2']);

      expect(await pendingRemovals()).toEqual([
        expect.objectContaining({
          provider_message_id: 'm2',
          last_error_code: 'INTERNAL_ERROR',
        }),
      ]);

      await forcePendingRemovalsDue();
    }
  });
  it('deletes an immutable-id message after delayed Graph 404 confirmation', async () => {
    const connectionId = await seedConnection();

    await autocommit(client => client.query(
      `UPDATE provider_connections
          SET immutable_message_ids_at = NOW()
        WHERE id = $1`,
      [connectionId],
    ));

    await discoverFolders(connectionId);

    await syncGraphMailMessagesForAccount({
      userId: USER_ID,
      connectionId,
      accountId: ACCOUNT_ID,
      config: CONFIG,
      fetchImpl: fakeMailProvider({
        inbox: [{
          value: [graphMessage('immutable-m1'), graphMessage('immutable-m2')],
          '@odata.deltaLink': DELTA_INBOX,
        }],
      }).fetchImpl,
    });

    await syncGraphMailMessagesForAccount({
      userId: USER_ID,
      connectionId,
      accountId: ACCOUNT_ID,
      config: CONFIG,
      fetchImpl: fakeMailProvider({
        inbox: [{
          value: [{
            id: 'immutable-m2',
            '@removed': { reason: 'deleted' },
          }],
          '@odata.deltaLink': `${DELTA_INBOX}-immutable-delete`,
        }],
      }).fetchImpl,
    });

    expect((await storedMessages()).map(row => row.provider_message_id))
      .toEqual(['immutable-m1', 'immutable-m2']);

    await forcePendingRemovalsDue();

    const verifier = fakeMailProvider({
      inbox: [{
        value: [],
        '@odata.deltaLink': `${DELTA_INBOX}-immutable-verified`,
      }],
      lookup: {
        'immutable-m2': null,
      },
    });

    const result = await syncGraphMailMessagesForAccount({
      userId: USER_ID,
      connectionId,
      accountId: ACCOUNT_ID,
      config: CONFIG,
      fetchImpl: verifier.fetchImpl,
    });

    expect(result.deleted).toBe(1);
    expect((await storedMessages()).map(row => row.provider_message_id))
      .toEqual(['immutable-m1']);
    expect(await pendingRemovals()).toEqual([]);
  });

  it('reconciles more than ten pending removals with one conversion round and batched GETs', async () => {
    const connectionId = await seedConnection();
    await discoverFolders(connectionId);
    const ids = Array.from({ length: 25 }, (_, index) => `bulk-${index}`);

    await syncGraphMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG,
      fetchImpl: fakeMailProvider({
        inbox: [{ value: ids.map(id => graphMessage(id)), '@odata.deltaLink': DELTA_INBOX }],
      }).fetchImpl,
    });

    await syncGraphMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG,
      fetchImpl: fakeMailProvider({
        inbox: [{
          value: ids.map(id => ({ id, '@removed': { reason: 'deleted' } })),
          '@odata.deltaLink': `${DELTA_INBOX}-bulk-deleted`,
        }],
      }).fetchImpl,
    });
    expect(await pendingRemovals()).toHaveLength(25);

    await forcePendingRemovalsDue();

    const verifier = fakeMailProvider({
      inbox: [{ value: [], '@odata.deltaLink': `${DELTA_INBOX}-bulk-verified` }],
      lookup: Object.fromEntries(ids.map(id => [id, null])),
    });
    const result = await syncGraphMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: verifier.fetchImpl,
    });

    // The old ten-row cap would have left fifteen candidates for a later run.
    expect(result.deleted).toBe(25);
    expect(await storedMessages()).toEqual([]);
    expect(await pendingRemovals()).toEqual([]);
    // One batch conversion for every stored id, then batched GETs (20 + 5), not 25 round trips.
    expect(verifier.urls.filter(url => url.includes('/translateExchangeIds'))).toHaveLength(1);
    expect(verifier.urls.filter(url => url.endsWith('/$batch'))).toHaveLength(2);
  });

  it('keeps synchronising the other folders when one folder answers 404', async () => {
    // GRAPH-06: a folder the provider no longer has must not end the account's run — every other folder still
    // synchronises, the failure is counted, and the dead collection stops being a target.
    const connectionId = await seedConnection();
    await discoverFolders(connectionId);

    const fetchImpl = async (url: string): Promise<Response> => {
      const target = String(url);
      if (target.includes('/childFolders')) return json({ value: [] });
      if (target.includes('/messages/delta')) {
        if (target.includes('graph-inbox')) return json({ error: { code: 'ErrorItemNotFound', message: 'The folder was not found.' } }, 404);
        return json({ value: [graphMessage('m2')], '@odata.deltaLink': DELTA_SENT });
      }
      return json(FLAT_TREE);
    };

    const result = await syncGraphMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: fetchImpl as never,
    });
    expect(result.failedFolders).toBe(1);
    expect((await storedMessages()).map(row => [row.provider_message_id, row.folder])).toEqual([['m2', 'Sent']]);

    const inbox = await autocommit(client => client.query<{ enabled: boolean }>(
      "SELECT enabled FROM integration_collections WHERE user_id = $1 AND remote_id = 'graph-inbox' AND kind = 'mail_folder'", [USER_ID],
    ));
    expect(inbox.rows[0]?.enabled).toBe(false);
  });

  it('keeps a message that moved to another folder, whichever delta is applied first', async () => {
    // GRAPH-05: a folder-scoped delta reports `@removed` for a message that moved out of the folder, not only
    // for one that was deleted. Deleting by account and provider id alone removed the message the destination
    // folder had already re-homed, whichever delta happened to run first.
    const connectionId = await seedConnection();
    await discoverFolders(connectionId);
    await syncGraphMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG,
      fetchImpl: fakeMailProvider({
        inbox: [{ value: [graphMessage('m1')], '@odata.deltaLink': DELTA_INBOX }],
        sent: [{ value: [], '@odata.deltaLink': DELTA_SENT }],
      }).fetchImpl,
    });
    expect((await storedMessages()).map(row => [row.provider_message_id, row.folder])).toEqual([['m1', 'INBOX']]);

    // Destination first: the row already sits in Sent when the source folder reports it removed.
    await autocommit(client => client.query(
      "UPDATE messages SET folder = 'Sent' WHERE account_id = $1 AND provider_message_id = 'm1'", [ACCOUNT_ID],
    ));
    await syncGraphMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG,
      fetchImpl: fakeMailProvider({
        inbox: [{ value: [{ id: 'm1', '@removed': { reason: 'deleted' } }], '@odata.deltaLink': `${DELTA_INBOX}-2` }],
        sent: [{ value: [], '@odata.deltaLink': DELTA_SENT }],
      }).fetchImpl,
    });
    expect((await storedMessages()).map(row => [row.provider_message_id, row.folder])).toEqual([['m1', 'Sent']]);

    // Source first: the source removes it and the destination lists it again.
    await autocommit(client => client.query(
      "UPDATE messages SET folder = 'INBOX' WHERE account_id = $1 AND provider_message_id = 'm1'", [ACCOUNT_ID],
    ));
    await syncGraphMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG,
      fetchImpl: fakeMailProvider({
        inbox: [{ value: [{ id: 'm1', '@removed': { reason: 'deleted' } }], '@odata.deltaLink': `${DELTA_INBOX}-3` }],
        sent: [{ value: [graphMessage('m1')], '@odata.deltaLink': `${DELTA_SENT}-2` }],
      }).fetchImpl,
    });
    expect((await storedMessages()).map(row => [row.provider_message_id, row.folder])).toEqual([['m1', 'Sent']]);
  });

  it('refuses to apply a page after another worker took the lease over', async () => {
    // SYNC-03: the network request happens outside the writing transaction, so a run can lose its lease while
    // it is waiting for a page. The fence re-checks the generation inside the transaction that would write the
    // page, so the superseded worker cannot commit over the newer run's projection.
    const connectionId = await seedConnection();
    await discoverFolders(connectionId);
    const collection = await autocommit(client => client.query<{ id: string }>(
      `SELECT ic.id FROM integration_collections ic
        WHERE ic.user_id = $1 AND ic.connection_id = $2 AND ic.remote_id = 'graph-inbox'`,
      [USER_ID, connectionId],
    ));
    const syncStateId = await inTransaction(client => ensureSyncState(client, {
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, feature: 'mail',
      collectionId: collection.rows[0]!.id, coverage: 'messages',
    }));

    let superseded = false;
    const base = fakeMailProvider({ inbox: [{ value: [graphMessage('m1')], '@odata.deltaLink': DELTA_INBOX }] });
    const fetchImpl = async (url: string): Promise<Response> => {
      if (!superseded && String(url).includes('/messages/delta')) {
        superseded = true;
        // Another worker takes over while this run is waiting on the network.
        await autocommit(client => client.query(
          "UPDATE sync_states SET lease_expires_at = NOW() - interval '1 second' WHERE id = $1", [syncStateId],
        ));
        await inTransaction(client => acquireSyncLease(client, { syncStateId, owner: 'other-worker', leaseSeconds: 300 }));
      }
      return base.fetchImpl(url as never);
    };

    await expect(syncGraphMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: fetchImpl as never,
    })).rejects.toMatchObject({ code: 'SYNC_LEASE_LOST' });

    // The page was never applied: no message row exists for the superseded run.
    expect(await storedMessages()).toHaveLength(0);
  });

  it('does not reconcile deletions when a baseline stops at the page cap', async () => {
    // SYNC-04: a capped run read only a prefix of the folder. Reconciling against that prefix deletes every
    // message on the pages that were not read yet, and storing a cursor would skip them for ever.
    const connectionId = await seedConnection();
    await discoverFolders(connectionId);
    await syncGraphMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG,
      fetchImpl: fakeMailProvider({ inbox: [{ value: [graphMessage('m1'), graphMessage('m2')], '@odata.deltaLink': DELTA_INBOX }] }).fetchImpl,
    });
    expect((await storedMessages()).map(row => row.provider_message_id)).toEqual(['m1', 'm2']);

    // Force a baseline and cap it at one page: page 1 names only m1 and promises a second page that names m2.
    await autocommit(client => client.query(
      "UPDATE sync_states SET cursor = NULL WHERE user_id = $1 AND feature = 'mail' AND coverage = 'messages'",
      [USER_ID],
    ));
    const capped = fakeMailProvider({ inbox: [
      { value: [graphMessage('m1')], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/graph-inbox/messages/delta?$skiptoken=page-2' },
      { value: [graphMessage('m2')], '@odata.deltaLink': `${DELTA_INBOX}-2` },
    ] });
    const result = await syncGraphMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: capped.fetchImpl, maxPages: 1,
    });

    expect(result.incompleteFolders).toBe(1);
    // The unread page must not be mistaken for "these messages are gone".
    expect((await storedMessages()).map(row => row.provider_message_id)).toEqual(['m1', 'm2']);

    // The durable continuation resumes at page 2 rather than replaying page 1 forever after a worker restart.
    const resumed = await syncGraphMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: capped.fetchImpl,
    });
    expect(resumed.incompleteFolders).toBe(0);
    expect((await storedMessages()).map(row => row.provider_message_id)).toEqual(['m1', 'm2']);
    const checkpoint = await autocommit(client => client.query<{ page_checkpoint: string | null }>(
      "SELECT page_checkpoint FROM sync_states WHERE user_id = $1 AND feature = 'mail' AND coverage = 'messages' LIMIT 1", [USER_ID],
    ));
    expect(checkpoint.rows[0]?.page_checkpoint).toBeNull();
  });

  it('never treats omission from a rebuilt baseline as a message deletion', async () => {
    const connectionId = await seedConnection();
    await discoverFolders(connectionId);

    // Initial state: both messages already exist locally.
    await syncGraphMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG,
      fetchImpl: fakeMailProvider({
        inbox: [{
          value: [graphMessage('old'), graphMessage('fresh'), graphMessage('stale')],
          '@odata.deltaLink': DELTA_INBOX,
        }],
      }).fetchImpl,
    });

    // Force a new full baseline.
    await autocommit(client => client.query(
      "UPDATE sync_states SET cursor = NULL, page_checkpoint = NULL WHERE user_id = $1 AND feature = 'mail' AND coverage = 'messages'",
      [USER_ID],
    ));

    let refreshedDuringBaseline = false;

    const fetchImpl = async (url: string): Promise<Response> => {
      const target = String(url);

      if (target.includes('/childFolders')) {
        return json({ value: [] });
      }

      if (target.includes('graph-inbox') && target.includes('/messages/delta')) {
        if (!refreshedDuringBaseline) {
          refreshedDuringBaseline = true;

          // Simulate a new push/delta observation happening AFTER the historical
          // baseline started. The historical baseline response itself intentionally
          // does not contain this fresh message.
          await autocommit(client => client.query(
            "UPDATE messages SET synced_at = NOW() WHERE account_id = $1 AND provider_message_id = 'fresh'",
            [ACCOUNT_ID],
          ));
        }

        return json({
          value: [graphMessage('old')],
          '@odata.deltaLink': `${DELTA_INBOX}-baseline`,
        });
      }

      if (target.includes('graph-sent') && target.includes('/messages/delta')) {
        return json({
          value: [],
          '@odata.deltaLink': DELTA_SENT,
        });
      }

      return json(FLAT_TREE);
    };

    const result = await syncGraphMailMessagesForAccount({
      userId: USER_ID,
      connectionId,
      accountId: ACCOUNT_ID,
      config: CONFIG,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(result.fullSyncFolders).toBeGreaterThan(0);

    // Production regression: neither a freshly observed message nor an older
    // local message may disappear merely because a rebuilt historical baseline
    // omitted it. Provider deletions are driven only by explicit @removed events.
    expect((await storedMessages()).map(row => row.provider_message_id)).toEqual([
      'fresh',
      'old',
      'stale',
    ]);
  });

  it('does not revert a flag the user just changed', async () => {
    const connectionId = await seedConnection();
    await discoverFolders(connectionId);
    await syncGraphMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG,
      fetchImpl: fakeMailProvider({ inbox: [{ value: [graphMessage('m1')], '@odata.deltaLink': DELTA_INBOX }] }).fetchImpl,
    });
    // The user marks it read locally; the server answer that arrives next still says unread.
    await autocommit(client => client.query("UPDATE messages SET is_read = true, is_starred = true, read_changed_at = NOW(), star_changed_at = NOW() WHERE account_id = $1 AND provider_message_id = 'm1'", [ACCOUNT_ID]));

    await syncGraphMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG,
      fetchImpl: fakeMailProvider({ inbox: [{ value: [graphMessage('m1', { isRead: false })], '@odata.deltaLink': `${DELTA_INBOX}-2` }] }).fetchImpl,
    });

    expect((await storedMessages())[0]).toMatchObject({ is_read: true, is_starred: true });
    const obligations = await autocommit(client => client.query(
      'SELECT r.message_id FROM mail_flag_readbacks r JOIN messages m ON m.id = r.message_id WHERE m.account_id = $1', [ACCOUNT_ID],
    ));
    expect(obligations.rows).toHaveLength(1);
    // A later empty delta cannot supply the consumed flag again. The persisted
    // obligation is drained independently, including by a fresh worker process.
    await autocommit(client => client.query("UPDATE messages SET read_changed_at = NOW() - interval '1 minute', star_changed_at = NOW() - interval '1 minute' WHERE account_id = $1", [ACCOUNT_ID]));
    await syncGraphMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG,
      fetchImpl: fakeMailProvider({ inbox: [{ value: [], '@odata.deltaLink': `${DELTA_INBOX}-3` }] }).fetchImpl,
    });
    await autocommit(client => client.query('UPDATE mail_flag_readbacks SET next_attempt_at = NOW() WHERE message_id = $1', [obligations.rows[0].message_id]));
    let reads = 0;
    await drainMailFlagReadbacks({
      manager: { setFlag: async () => {}, _resolveFlagPush() {}, _enqueueFlagPush() {}, readMessageFlags: async () => null },
      read: async () => { reads += 1; return { isRead: false, isStarred: false }; },
    }, 25, ACCOUNT_ID);
    expect(reads).toBe(1);
    expect((await storedMessages())[0]).toMatchObject({ is_read: false, is_starred: false });
    expect((await autocommit(client => client.query('SELECT * FROM mail_flag_readbacks WHERE message_id = $1', [obligations.rows[0].message_id]))).rows).toEqual([]);
  });

  it('preserves durable pending read and star intents after the local-wins window expires', async () => {
    const connectionId = await seedConnection();
    await discoverFolders(connectionId);
    const provider = fakeMailProvider({ inbox: [{ value: [graphMessage('m1')], '@odata.deltaLink': DELTA_INBOX }] });
    await syncGraphMailMessagesForAccount({ userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: provider.fetchImpl });
    const row = (await autocommit(client => client.query<{ id: string }>('SELECT id FROM messages WHERE account_id = $1', [ACCOUNT_ID]))).rows[0];
    for (const flag of ['\\Seen', '\\Flagged']) {
      await enqueueMailFlagIntent({ userId: USER_ID, accountId: ACCOUNT_ID, messageId: row.id, flag, value: true });
    }
    await autocommit(client => client.query("UPDATE messages SET is_read=true,is_starred=true,read_changed_at=NOW()-interval '1 minute',star_changed_at=NOW()-interval '1 minute' WHERE id=$1", [row.id]));
    await syncGraphMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG,
      fetchImpl: fakeMailProvider({ inbox: [{ value: [graphMessage('m1')], '@odata.deltaLink': `${DELTA_INBOX}-pending` }] }).fetchImpl,
    });
    expect((await storedMessages())[0]).toMatchObject({ is_read: true, is_starred: true });
    expect((await autocommit(client => client.query('SELECT * FROM mail_flag_readbacks WHERE message_id = $1', [row.id]))).rows).toHaveLength(1);
  });


  it.each([true, false])('repairs hidden Graph mail only after a current physical message read (deleted=%s)', async deleted => {
    const connectionId = await seedConnection();
    await discoverFolders(connectionId);
    await syncGraphMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG,
      fetchImpl: fakeMailProvider({ inbox: [{ value: [graphMessage('m1')], '@odata.deltaLink': DELTA_INBOX }] }).fetchImpl,
    });
    await autocommit(client => client.query('UPDATE messages SET is_deleted = $2, is_archived = true WHERE account_id = $1', [ACCOUNT_ID, deleted]));
    const urls: string[] = [];
    const fetchImpl = async (url: string): Promise<Response> => {
      urls.push(url);
      return json(graphMessage('m1', { parentFolderId: 'graph-inbox', isRead: true, flag: { flagStatus: 'flagged' } }));
    };
    expect(await reconcileGraphMailVisibility({ userId: USER_ID, accountId: ACCOUNT_ID, connectionId, config: CONFIG, fetchImpl })).toBe(1);
    const current = await autocommit(client => client.query('SELECT is_deleted, is_archived, is_read, is_starred FROM messages WHERE account_id = $1', [ACCOUNT_ID]));
    expect(current.rows).toEqual([{ is_deleted: false, is_archived: false, is_read: true, is_starred: true }]);
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('/me/messages/m1');
  });


  it('bounds hidden Graph recovery and continues with the remaining identities', async () => {
    const connectionId = await seedConnection();
    await discoverFolders(connectionId);
    await autocommit(client => client.query(
      `INSERT INTO messages (account_id,uid,folder,provider_message_id,is_deleted)
       SELECT $1,n,'INBOX','hidden-'||n,true FROM generate_series(1,25) n`, [ACCOUNT_ID],
    ));
    let calls = 0;
    const fetchImpl = async (url: string): Promise<Response> => {
      calls += 1;
      const id = new URL(url).pathname.split('/').at(-1);
      if (!id) throw new Error('Missing synthetic provider identity');
      return json(graphMessage(id, { parentFolderId: 'graph-inbox' }));
    };
    const input = { userId: USER_ID, accountId: ACCOUNT_ID, connectionId, config: CONFIG, fetchImpl };
    expect(await reconcileGraphMailVisibility(input)).toBe(20);
    expect(calls).toBe(20);
    expect(await reconcileGraphMailVisibility(input)).toBe(5);
    expect(calls).toBe(25);
    const remaining = await autocommit(client => client.query('SELECT id FROM messages WHERE account_id=$1 AND is_deleted', [ACCOUNT_ID]));
    expect(remaining.rows).toEqual([]);
  });

  it.each(['unavailable', 'malformed'] as const)('isolates a %s Graph visibility candidate and still syncs new mail', async failure => {
    const connectionId = await seedConnection();
    await discoverFolders(connectionId);
    await pool.query(`INSERT INTO messages(id,account_id,uid,folder,provider_message_id,is_deleted)
      VALUES ('10000000-0000-4000-8000-000000000001',$1,1,'INBOX','bad',true),
             ('20000000-0000-4000-8000-000000000001',$1,2,'INBOX','good',true)`, [ACCOUNT_ID]);
    const normal = fakeMailProvider({ inbox: [{ value: [graphMessage('fresh')], '@odata.deltaLink': DELTA_INBOX }] });
    const recoveryCalls: string[] = [];
    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
      const path = new URL(url).pathname;
      if (path.endsWith('/bad') || path.endsWith('/good')) {
        recoveryCalls.push(path);
        if (path.endsWith('/bad')) return failure === 'unavailable'
          ? json({ error: { message: 'Synthetic unavailable item' } }, 500) : json({ id: 'bad' });
        return json(graphMessage('good', { parentFolderId: 'graph-inbox' }));
      }
      return normal.fetchImpl(url, init);
    };
    const input = { userId: USER_ID, accountId: ACCOUNT_ID, connectionId, config: CONFIG, fetchImpl };
    expect(await syncGraphMailMessagesForAccount(input)).toMatchObject({ created: 1, failedFolders: 0 });
    expect(recoveryCalls).toEqual(['/v1.0/me/messages/bad', '/v1.0/me/messages/good']);
    expect(await reconcileGraphMailVisibility(input)).toBe(0);
    expect(recoveryCalls).toHaveLength(2);
    const rows = (await pool.query(`SELECT provider_message_id,is_deleted,
      provider_visibility_checked_at IS NOT NULL AS checked FROM messages
      WHERE account_id=$1 ORDER BY provider_message_id`, [ACCOUNT_ID])).rows;
    expect(rows).toContainEqual({ provider_message_id: 'bad', is_deleted: true, checked: true });
    expect(rows).toContainEqual({ provider_message_id: 'good', is_deleted: false, checked: true });
    expect(rows).toContainEqual({ provider_message_id: 'fresh', is_deleted: false, checked: false });
  });

  it('stops the Graph recovery slice on throttling without consuming the remaining candidates', async () => {
    const connectionId = await seedConnection();
    await discoverFolders(connectionId);
    await pool.query(`INSERT INTO messages(account_id,uid,folder,provider_message_id,is_deleted)
      VALUES($1,1,'INBOX','hidden-one',true),($1,2,'INBOX','hidden-two',true)`, [ACCOUNT_ID]);
    const fetchImpl = vi.fn(async () => json({ error: { code: 'TooManyRequests' } }, 429));
    expect(await reconcileGraphMailVisibility({ userId: USER_ID, accountId: ACCOUNT_ID, connectionId, config: CONFIG, fetchImpl })).toBe(0);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect((await pool.query(`SELECT COUNT(*)::int AS checked FROM messages
      WHERE account_id=$1 AND is_deleted AND provider_visibility_checked_at IS NOT NULL`, [ACCOUNT_ID])).rows).toEqual([{ checked: 1 }]);
  });

  it('does not hide an account authorization failure as an isolated Graph recovery error', async () => {
    const connectionId = await seedConnection();
    await discoverFolders(connectionId);
    await pool.query(`INSERT INTO messages(account_id,uid,folder,provider_message_id,is_deleted)
      VALUES($1,1,'INBOX','hidden',true)`, [ACCOUNT_ID]);
    const fetchImpl = vi.fn(async () => json({ error: { code: 'ErrorAccessDenied' } }, 403));
    await expect(reconcileGraphMailVisibility({ userId: USER_ID, accountId: ACCOUNT_ID, connectionId, config: CONFIG, fetchImpl }))
      .rejects.toMatchObject({ code: 'INSUFFICIENT_SCOPES' });
    expect((await pool.query(`SELECT is_deleted,provider_visibility_checked_at FROM messages WHERE account_id=$1`, [ACCOUNT_ID])).rows)
      .toEqual([{ is_deleted: true, provider_visibility_checked_at: null }]);
  });

  it.each(['local-change', 'delete-journal', 'missing'] as const)('does not resurrect hidden Graph mail after %s', async kind => {
    const connectionId = await seedConnection();
    await discoverFolders(connectionId);
    await syncGraphMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG,
      fetchImpl: fakeMailProvider({ inbox: [{ value: [graphMessage('m1')], '@odata.deltaLink': DELTA_INBOX }] }).fetchImpl,
    });
    await autocommit(client => client.query('UPDATE messages SET is_deleted = true WHERE account_id = $1', [ACCOUNT_ID]));
    let calls = 0;
    const fetchImpl = async (): Promise<Response> => {
      calls += 1;
      if (kind === 'local-change') await autocommit(client => client.query("UPDATE messages SET folder = 'Sent' WHERE account_id = $1", [ACCOUNT_ID]));
      if (kind === 'delete-journal') await autocommit(client => client.query(
        `INSERT INTO provider_operations (user_id, account_id, resource_type, resource_id, operation, status)
         SELECT $1, account_id, 'message', id, 'delete', 'in_flight' FROM messages WHERE account_id = $2`, [USER_ID, ACCOUNT_ID],
      ));
      return kind === 'missing' ? json({ error: { code: 'ErrorItemNotFound' } }, 404)
        : json(graphMessage('m1', { parentFolderId: 'graph-inbox' }));
    };
    expect(await reconcileGraphMailVisibility({ userId: USER_ID, accountId: ACCOUNT_ID, connectionId, config: CONFIG, fetchImpl })).toBe(0);
    const current = await autocommit(client => client.query('SELECT is_deleted, folder FROM messages WHERE account_id = $1', [ACCOUNT_ID]));
    expect(current.rows[0]).toEqual({ is_deleted: true, folder: kind === 'local-change' ? 'Sent' : 'INBOX' });
    if (kind === 'missing') {
      expect(await reconcileGraphMailVisibility({ userId: USER_ID, accountId: ACCOUNT_ID, connectionId, config: CONFIG, fetchImpl })).toBe(0);
      expect(calls).toBe(1);
    }
  });


  it('waits for an uncommitted delete journal and rejects its stale visibility snapshot', async () => {
    const connectionId = await seedConnection();
    await discoverFolders(connectionId);
    await syncGraphMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG,
      fetchImpl: fakeMailProvider({ inbox: [{ value: [graphMessage('m1')], '@odata.deltaLink': DELTA_INBOX }] }).fetchImpl,
    });
    await autocommit(client => client.query('UPDATE messages SET is_deleted=true WHERE account_id=$1', [ACCOUNT_ID]));
    const journal = await pool.connect();
    let releaseStarted = () => {};
    const started = new Promise<void>(resolve => { releaseStarted = resolve; });
    let repair: Promise<number> | undefined;
    try {
      await journal.query('BEGIN');
      const pid = (await journal.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      repair = reconcileGraphMailVisibility({ userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG,
        fetchImpl: async () => {
          await journal.query(`INSERT INTO provider_operations(user_id,account_id,resource_type,resource_id,operation,status)
            SELECT $1,account_id,'message',id,'delete','in_flight' FROM messages WHERE account_id=$2`, [USER_ID, ACCOUNT_ID]);
          releaseStarted();
          return json(graphMessage('m1', { parentFolderId: 'graph-inbox' }));
        },
      });
      await Promise.race([started, repair.then(() => { throw new Error('Recovery completed before journal insert'); })]);
      await vi.waitFor(async () => {
        const blocked = await pool.query<{ waiting: boolean }>(
          'SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))) AS waiting', [pid],
        );
        expect(blocked.rows[0].waiting).toBe(true);
      }, { timeout: 5000, interval: 20 });
      await journal.query('COMMIT');
      expect(await repair).toBe(0);
      const row = await autocommit(client => client.query('SELECT is_deleted FROM messages WHERE account_id=$1', [ACCOUNT_ID]));
      expect(row.rows[0]?.is_deleted).toBe(true);
    } finally {
      await journal.query('ROLLBACK');
      journal.release();
      if (repair) await repair;
    }
  });

  it('rebuilds the folder when Graph rejects the delta token without deleting omitted local mail', async () => {
    const connectionId = await seedConnection();
    await discoverFolders(connectionId);
    await syncGraphMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG,
      fetchImpl: fakeMailProvider({ inbox: [{ value: [graphMessage('m1'), graphMessage('m2')], '@odata.deltaLink': DELTA_INBOX }] }).fetchImpl,
    });

    let rejectedInboxCursor = false;
    const rebuildingProvider = fakeMailProvider({
      inbox: [{
        value: [graphMessage('m1')],
        '@odata.deltaLink': `${DELTA_INBOX}-rebuilt`,
      }],
      sent: [{
        value: [],
        '@odata.deltaLink': `${DELTA_SENT}-rebuilt`,
      }],
    });
    const rebuilding = async (url: string, init?: RequestInit): Promise<Response> => {
      // Expire only the saved INBOX cursor; Sent keeps its own page and cursor.
      if (String(url) === DELTA_INBOX && !rejectedInboxCursor) {
        rejectedInboxCursor = true;
        return json({ error: { code: 'syncStateNotFound', message: 'expired' } }, 410);
      }
      return rebuildingProvider.fetchImpl(url, init);
    };
    const result = await syncGraphMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: rebuilding as unknown as typeof fetch,
    });

    // A lost delta token does not make absence from the rebuilt enumeration a
    // deletion signal. m2 remains until Graph emits an explicit @removed event.
    expect(rejectedInboxCursor).toBe(true);
    expect(result).toMatchObject({
      deleted: 0, fullSyncFolders: 1, failedFolders: 0, incompleteFolders: 0,
    });
    const stored = await storedMessages();
    expect(stored.map(row => row.provider_message_id)).toEqual(['m1', 'm2']);
    expect(stored.every(row => row.folder === 'INBOX')).toBe(true);
  });

  it('is idempotent: re-reading the same baseline changes nothing', async () => {
    const connectionId = await seedConnection();
    await discoverFolders(connectionId);
    const page = { value: [graphMessage('m1'), graphMessage('m2')] };
    await syncGraphMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG,
      fetchImpl: fakeMailProvider({ inbox: [{ ...page, '@odata.deltaLink': DELTA_INBOX }] }).fetchImpl,
    });
    const before = await storedMessages();

    // An empty delta page, which is what a refresh with no changes returns.
    const second = await syncGraphMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG,
      fetchImpl: fakeMailProvider({ inbox: [{ value: [], '@odata.deltaLink': `${DELTA_INBOX}-2` }] }).fetchImpl,
    });
    expect(second).toMatchObject({ created: 0, updated: 0, deleted: 0 });
    expect(await storedMessages()).toEqual(before);
  });
});

// ── Drain of scheduled flag mutations (P07b, third slice) ────────────────────

/** Records every request so the PATCH can be asserted, not only its effect. */
function fakeRecordingProvider(deltaPages: unknown[]) {
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  const pages = [...deltaPages];
  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    const target = String(url);
    calls.push({
      url: target,
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
    });
    if (target.includes('/messages/delta')) return json(pages.shift() ?? { value: [], '@odata.deltaLink': `${DELTA_INBOX}-empty` });
    if (target.includes('/childFolders')) return json({ value: [] });
    if (target.includes('/me/messages/')) return json({ id: 'm1' });
    return json(FLAT_TREE);
  };
  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls };
}

describeOrSkip('Microsoft Graph mail flag mutations (PostgreSQL)', () => {
  beforeAll(async () => {
    if (!process.env.ENCRYPTION_KEY) process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
    await autocommit(client => client.query(
      `INSERT INTO users (id, username) VALUES ($1, 'graph-mail-mutation-user') ON CONFLICT (id) DO NOTHING`,
      [USER_ID],
    ));
  });

  beforeEach(async () => {
    await autocommit(async client => {
      await client.query('DELETE FROM provider_operations WHERE user_id = $1', [USER_ID]);
      await client.query('DELETE FROM provider_connections WHERE user_id = $1', [USER_ID]);
      await client.query('DELETE FROM email_accounts WHERE user_id = $1', [USER_ID]);
    });
  });

  it('does not blindly replay a legacy scheduled flag from a delta sync', async () => {
    const connectionId = await seedConnection();
    await discoverFolders(connectionId);
    // A baseline so a local message with the provider identity exists.
    await syncGraphMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG,
      fetchImpl: fakeMailProvider({ inbox: [{ value: [graphMessage('m1')], '@odata.deltaLink': DELTA_INBOX }] }).fetchImpl,
    });
    const local = await autocommit(client => client.query<{ id: string }>(
      "SELECT id FROM messages WHERE account_id = $1 AND provider_message_id = 'm1'", [ACCOUNT_ID],
    ));
    const localMessageId = local.rows[0].id;

    // What a `retryable` outcome leaves behind: a pending row carrying its adapter
    // parameters. Before this slice nothing could read it, so the change was lost.
    const write = { providerMessageId: 'm1', flag: '\\Seen', value: true, intentAt: '2026-03-04T09:00:00.000Z' };
    const intent = graphFlagIntent({ messageId: localMessageId, write });
    await autocommit(client => client.query(
      `INSERT INTO provider_operations (user_id, account_id, resource_type, operation, resource_id, idempotency_key, payload_hash, payload, status)
       VALUES ($1,$2,'message','update',$3,$4,$5,$6::jsonb,'pending')`,
      [USER_ID, ACCOUNT_ID, localMessageId, intent.idempotencyKey, intent.payloadHash, JSON.stringify(write)],
    ));

    const provider = fakeRecordingProvider([{ value: [], '@odata.deltaLink': `${DELTA_INBOX}-2` }]);
    await syncGraphMailMessagesForAccount({ userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: provider.fetchImpl });

    const operation = await autocommit(client => client.query<{ status: string; result: unknown }>(
      'SELECT status, result FROM provider_operations WHERE idempotency_key = $1', [intent.idempotencyKey],
    ));
    // The durable flag worker imports legacy records and verifies current truth.
    // A sync must never turn an old journal payload into a fresh user intent.
    expect(operation.rows[0]?.status).toBe('pending');
    expect(provider.calls.filter(call => call.method === 'PATCH')).toEqual([]);
  });

  it('leaves a pending row the journal cannot re-run rather than dropping it', async () => {
    const connectionId = await seedConnection();
    await discoverFolders(connectionId);
    await autocommit(client => client.query(
      `INSERT INTO provider_operations (user_id, account_id, resource_type, operation, idempotency_key, payload_hash, payload, status)
       VALUES ($1,$2,'message','update','no-payload-key','hash','{}'::jsonb,'pending')`,
      [USER_ID, ACCOUNT_ID],
    ));

    const provider = fakeRecordingProvider([{ value: [], '@odata.deltaLink': DELTA_INBOX }]);
    await syncGraphMailMessagesForAccount({ userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: provider.fetchImpl });

    // Honest and visible: a row with no adapter parameters stays pending for a human.
    const operation = await autocommit(client => client.query<{ status: string }>(
      "SELECT status FROM provider_operations WHERE idempotency_key = 'no-payload-key'",
    ));
    expect(operation.rows[0]?.status).toBe('pending');
  });
});

describeOrSkip('resolving a local folder path back to its Graph folder id (PostgreSQL)', () => {
  beforeAll(async () => {
    if (!process.env.ENCRYPTION_KEY) process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
    await autocommit(client => client.query(
      `INSERT INTO users (id, username) VALUES ($1, 'graph-mail-path-user') ON CONFLICT (id) DO NOTHING`,
      [USER_ID],
    ));
  });

  beforeEach(async () => {
    await autocommit(async client => {
      await client.query('DELETE FROM provider_connections WHERE user_id = $1', [USER_ID]);
      await client.query('DELETE FROM email_accounts WHERE user_id = $1', [USER_ID]);
    });
  });

  it('reads the collection link backwards, and refuses a path it never discovered', async () => {
    const connectionId = await seedConnection();
    await syncGraphMailFolders({ userId: USER_ID, connectionId, config: CONFIG, fetchImpl: fakeFolders([TREE, CHILDREN, WORK_CHILDREN]).fetchImpl });

    // A move addresses the destination by the provider's folder id, so the local
    // path a route holds has to resolve through the link the folder slice created.
    await expect(graphFolderIdForPath({ connectionId, accountId: ACCOUNT_ID, path: 'INBOX/Work/Projects' }))
      .resolves.toBe('graph-projects');
    await expect(graphFolderIdForPath({ connectionId, accountId: ACCOUNT_ID, path: 'Trash' })).resolves.toBeNull();
    await expect(graphFolderIdForPath({ connectionId, accountId: ACCOUNT_ID, path: 'INBOX' })).resolves.toBe('graph-inbox');
  });
});

/** The conversation-engine state a page produces, comparable across two accounts. */
async function conversationProjection(accountId: string) {
  const result = await autocommit(client => client.query<{
    message_id: string; canonical_message_id: string | null; parent_canonical: string | null;
    conversation_members: string[] | null; conversation_copies: number | null;
    conversation_logical: number | null; conversation_unread: number | null;
  }>(
    `SELECT m.message_id,
            lm.canonical_message_id,
            parent.canonical_message_id AS parent_canonical,
            members.members AS conversation_members,
            c.copy_count::int AS conversation_copies,
            c.logical_message_count::int AS conversation_logical,
            c.unread_count::int AS conversation_unread
       FROM messages m
       LEFT JOIN logical_messages lm ON lm.id = m.logical_message_id
       LEFT JOIN logical_messages parent ON parent.id = lm.parent_logical_message_id
       LEFT JOIN conversations c ON c.id = lm.conversation_id
       LEFT JOIN LATERAL (
         SELECT array_agg(copy.message_id ORDER BY copy.message_id) AS members
           FROM messages copy
          WHERE copy.conversation_id = c.id AND copy.account_id = $1
       ) members ON TRUE
      WHERE m.account_id = $1
      ORDER BY m.message_id`,
    [accountId],
  ));
  return result.rows;
}

/** One small reply thread, so parent links and grouping are both exercised. */
async function seedConversationThread(accountId: string): Promise<string[]> {
  const definitions = [
    { messageId: '<thread-1@example.test>', inReplyTo: null, subject: 'Quarterly plan', date: '2026-03-01T09:00:00Z', body: 'first' },
    { messageId: '<thread-2@example.test>', inReplyTo: '<thread-1@example.test>', subject: 'Re: Quarterly plan', date: '2026-03-01T10:00:00Z', body: 'second' },
    { messageId: '<thread-3@example.test>', inReplyTo: '<thread-2@example.test>', subject: 'Re: Quarterly plan', date: '2026-03-01T11:00:00Z', body: 'third' },
  ];
  const ids: string[] = [];
  for (const [index, definition] of definitions.entries()) {
    const id = crypto.randomUUID();
    await autocommit(client => client.query(
      `INSERT INTO messages (id, account_id, uid, folder, message_id, in_reply_to, subject, from_email, to_addresses, date, body_text, is_read)
       VALUES ($1,$2,$3,'INBOX',$4,$5,$6,'ada@contoso.test',$7::jsonb,$8::timestamptz,$9,false)`,
      [id, accountId, 9000 + index, definition.messageId, definition.inReplyTo, definition.subject,
        JSON.stringify([{ name: null, address: 'sam@contoso.test' }]), definition.date, definition.body],
    ));
    ids.push(id);
  }
  return ids;
}

// The conversation projection runs after each page's transaction, and Graph's
// `conversationId` is strong evidence — the property that makes it correct to group on.
// Asserted on the real database, because the identity rule lives in a mapper but the
// grouping is the engine's behaviour.
describeOrSkip('Graph conversations on PostgreSQL', () => {
  beforeAll(async () => {
    if (!process.env.ENCRYPTION_KEY) process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
    await autocommit(client => client.query(
      `INSERT INTO users (id, username) VALUES ($1, 'graph-mail-conversation-user') ON CONFLICT (id) DO NOTHING`,
      [USER_ID],
    ));
  });

  beforeEach(async () => {
    await autocommit(async client => {
      await client.query('DELETE FROM provider_connections WHERE user_id = $1', [USER_ID]);
      await client.query('DELETE FROM email_accounts WHERE user_id = $1', [USER_ID]);
    });
  });

  it('groups two messages that share a conversation id, and keeps a third apart', async () => {
    const connectionId = await seedConnection();
    await discoverFolders(connectionId);
    await syncGraphMailMessagesForAccount({
      userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG,
      fetchImpl: fakeMailProvider({
        inbox: [{
          value: [
            graphMessage('c-1', { conversationId: 'conv-shared' }),
            graphMessage('c-2', { conversationId: 'conv-shared' }),
            graphMessage('c-3', { conversationId: 'conv-other' }),
          ],
          '@odata.deltaLink': DELTA_INBOX,
        }],
      }).fetchImpl,
    });

    // The projection ran: every message carries the provider thread id the mapping
    // derived, which is the part the mapper alone could not prove.
    const threads = await autocommit(client => client.query<{ provider_thread_id: string | null }>(
      'SELECT DISTINCT provider_thread_id FROM messages WHERE account_id = $1', [ACCOUNT_ID],
    ));
    expect(threads.rows.map(row => row.provider_thread_id).sort()).toEqual(['conv-other', 'conv-shared']);

    // And the engine grouped on it: two messages in one conversation, one in another.
    const conversations = await autocommit(client => client.query<{ copy_count: number }>(
      'SELECT copy_count FROM conversations WHERE account_id = $1 ORDER BY copy_count DESC', [ACCOUNT_ID],
    ));
    expect(conversations.rows.map(row => Number(row.copy_count))).toEqual([2, 1]);
  });

  it('projects a page in one transaction with the same final rows and copies as the per-row loop', async () => {
    const connectionId = await seedConnection();
    await autocommit(client => client.query(
      `INSERT INTO email_accounts (id, user_id, name, email_address, protocol, imap_host, mail_transport, provider_connection_id)
       VALUES ($1,$2,'Outlook compare','sam@contoso.test','imap','outlook.office365.com','microsoft_graph',$3)`,
      [COMPARE_ACCOUNT_ID, USER_ID, connectionId],
    ));
    const accountFor = (id: string) => ({
      id, user_id: USER_ID, imap_host: 'outlook.office365.com',
      mail_transport: 'microsoft_graph', provider_connection_id: connectionId, folder_mappings: {},
    });
    const batched = await seedConversationThread(ACCOUNT_ID);
    const oneByOne = await seedConversationThread(COMPARE_ACCOUNT_ID);

    await persistConversationCopiesForRows(batched, accountFor(ACCOUNT_ID));
    for (const rowId of oneByOne) await persistConversationCopyForRow(rowId, accountFor(COMPARE_ACCOUNT_ID));

    const batchRows = await conversationProjection(ACCOUNT_ID);
    expect(batchRows).toEqual(await conversationProjection(COMPARE_ACCOUNT_ID));
    expect(batchRows).toHaveLength(3);
    // All three replies share one conversation and one root logical message.
    expect(batchRows.every(row => row.conversation_members?.length === 3)).toBe(true);
    const logical = await autocommit(client => client.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM logical_messages WHERE account_id = $1', [ACCOUNT_ID],
    ));
    expect(logical.rows[0]?.count).toBe(3);
  });

  it('runs durable legacy binding recovery after empty deltas in bounded resumable slices', async () => {
    const connectionId = await seedConnection();
    await discoverFolders(connectionId);
    await autocommit(async client => {
      // DA-10 starts from a current cursor: an empty incremental delta cannot reconcile existing native rows away.
      const collections = await client.query<{ id: string }>(
        "SELECT id FROM integration_collections WHERE connection_id = $1 AND kind = 'mail_folder' AND enabled = true", [connectionId],
      );
      for (const collection of collections.rows) {
        const syncStateId = await ensureSyncState(client, {
          userId: USER_ID, connectionId, accountId: ACCOUNT_ID, feature: 'mail', collectionId: collection.id, coverage: 'messages',
        });
        await client.query('UPDATE sync_states SET cursor = $2 WHERE id = $1', [syncStateId, `${DELTA_INBOX}-${collection.id}`]);
      }
      for (const [legacyId, nativeId, providerId, uid] of [
        ['00000000-0000-0000-0000-0000000004c1', '00000000-0000-0000-0000-0000000004d1', 'legacy-native-1', 7001],
        ['00000000-0000-0000-0000-0000000004c2', '00000000-0000-0000-0000-0000000004d2', 'legacy-native-2', 7002],
      ] as const) {
        await client.query(`INSERT INTO messages (id, account_id, uid, folder, message_id, from_email, date, subject, is_read) VALUES ($1,$2,$3,'INBOX',$4,'legacy@example.test',$5::timestamptz,'legacy',false)`, [legacyId, ACCOUNT_ID, uid, `<${providerId}@test>`, '2026-09-23T12:00:00Z']);
        await client.query(`INSERT INTO messages (id, account_id, uid, folder, provider_message_id, message_id, from_email, date, subject, is_read) VALUES ($1,$2,$3,'INBOX',$4,$5,'legacy@example.test',$6::timestamptz,'native',false)`, [nativeId, ACCOUNT_ID, uid + 100, providerId, `<${providerId}@test>`, '2026-09-23T12:00:00Z']);
      }
    });
    const empty = fakeMailProvider({ inbox: [{ value: [], '@odata.deltaLink': DELTA_INBOX }] });
    await syncGraphMailMessagesForAccount({ userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: empty.fetchImpl, legacyBindingRepairLimit: 1 });
    let state = await autocommit(client => client.query<{ checkpoint: string; bound_count: number; status: string }>('SELECT checkpoint, bound_count, status FROM graph_legacy_message_binding_repair_state WHERE account_id = $1 AND connection_id = $2', [ACCOUNT_ID, connectionId]));
    expect(state.rows[0]).toMatchObject({ checkpoint: '00000000-0000-0000-0000-0000000004c1', bound_count: 1, status: 'pending' });
    await syncGraphMailMessagesForAccount({ userId: USER_ID, connectionId, accountId: ACCOUNT_ID, config: CONFIG, fetchImpl: empty.fetchImpl, legacyBindingRepairLimit: 1 });
    state = await autocommit(client => client.query<{ checkpoint: string; bound_count: number; status: string }>('SELECT checkpoint, bound_count, status FROM graph_legacy_message_binding_repair_state WHERE account_id = $1 AND connection_id = $2', [ACCOUNT_ID, connectionId]));
    expect(state.rows[0]).toMatchObject({ checkpoint: '00000000-0000-0000-0000-0000000004c2', bound_count: 2, status: 'pending' });
    const bindings = await autocommit(client => client.query('SELECT legacy_message_id FROM graph_legacy_message_bindings WHERE account_id = $1 ORDER BY legacy_message_id', [ACCOUNT_ID]));
    expect(bindings.rows).toHaveLength(2);
  });
});
