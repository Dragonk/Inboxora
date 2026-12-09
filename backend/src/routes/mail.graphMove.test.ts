// Filing a Microsoft Graph message — bulk move and bulk archive — is carried out by
// the provider, and the local row is re-homed onto the identity a Graph move returns.
// The IMAP bulk path is untouched, and the archive route's delete-and-re-insert CTE
// must never see a Graph row: it has no new UID to map, so the row would be deleted
// with nothing put back.

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  pushFlag: vi.fn(),
  query: vi.fn(),
  withTransaction: vi.fn(),
  projectMove: vi.fn<typeof import('../services/providers/microsoft/graphMailContinuity.js').projectGraphMove>(),
  runProviderMutation: vi.fn(),
  graphFolderIdForPath: vi.fn(),
  markAllReadImap: vi.fn(),
  resolveArchiveFolder: vi.fn(),
  resolveTrashFolder: vi.fn(),
  resolveAllTrashPaths: vi.fn(),
  resolveAllDraftsPaths: vi.fn(),
  isAllMailFolder: vi.fn(),
  adjustFolderCounts: vi.fn(),
  broadcast: vi.fn(),
  bulkMoveMessages: vi.fn(),
  _guardMoveUid: vi.fn(),
  _unguardMoveUid: vi.fn(),
  archiveGmailMessage: vi.fn(),
}));

vi.mock('../services/db.js', () => ({ query: mocks.query, withTransaction: mocks.withTransaction }));
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (req: { headers: Record<string, string>; session?: { userId?: string } }, _res: unknown, next: () => void) => { req.session = { userId: 'user-1' }; next(); },
}));
vi.mock('../index.js', () => ({
  imapManager: {
    bulkMoveMessages: mocks.bulkMoveMessages,
    markAllReadImap: mocks.markAllReadImap,
    broadcast: mocks.broadcast,
    _guardMoveUid: mocks._guardMoveUid,
    _unguardMoveUid: mocks._unguardMoveUid,
    syncFolderOnDemand: vi.fn(),
    setFlag: vi.fn(),
    _resolveFlagPush: vi.fn(),
    _enqueueFlagPush: vi.fn(),
    pluginFacade: {},
  },
}));
vi.mock('../services/providerMailFlagWrite.js', async importOriginal => ({ ...await importOriginal<typeof import('../services/providerMailFlagWrite.js')>(), pushProviderMessageFlag: mocks.pushFlag, pushProviderMessageFlags: async (inputs: Array<{messageId:string}>) => Promise.all(inputs.map(async input => ({id:input.messageId,...await mocks.pushFlag(input)}))) }));
vi.mock('../services/providerMutationService.js', () => ({ runProviderMutation: mocks.runProviderMutation }));
// The id form is not what this suite exercises; resolving it through the real service would
// consume the sequenced account/message rows these route tests arrange.
vi.mock('../services/providers/microsoft/graphMessageIdType.js', () => ({ immutableIdsEnabled: vi.fn(async () => true) }));
// SQL and rollback behavior are exercised with PostgreSQL in
// graphMailContinuity.integration.test.ts. These route tests keep the real
// Graph mover and assert its transaction/projector boundary explicitly.
vi.mock('../services/providers/microsoft/graphMailContinuity.js', () => ({
  projectGraphMove: mocks.projectMove,
}));
vi.mock('../services/providers/google/gmailMailMove.js', () => ({
  archiveGmailMessage: mocks.archiveGmailMessage,
  moveGmailMessageToLabel: vi.fn(),
}));
vi.mock('../services/providers/microsoft/graphMailSync.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/providers/microsoft/graphMailSync.js')>();
  return { ...actual, graphFolderIdForPath: mocks.graphFolderIdForPath };
});
vi.mock('../services/providerAuthService.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/providerAuthService.js')>()),
  microsoftConfigFromEnv: () => ({ clientId: 'client-1', clientSecret: 'secret-1', redirectUri: 'https://x/cb', tenantId: 'common' }),
}));
vi.mock('../utils/mailUtils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/mailUtils.js')>();
  return {
    ...actual,
    resolveArchiveFolder: mocks.resolveArchiveFolder,
    resolveTrashFolder: mocks.resolveTrashFolder,
    resolveAllTrashPaths: mocks.resolveAllTrashPaths,
    resolveAllDraftsPaths: mocks.resolveAllDraftsPaths,
    isAllMailFolder: mocks.isAllMailFolder,
    adjustFolderCounts: mocks.adjustFolderCounts,
  };
});

import express from 'express';
import mailRoutes from './mail.js';
import type { Server } from 'node:http';
import { listeningPort } from '../test/net.js';
import { providerUidForGraphMessage } from '../services/providers/microsoft/graphMail.js';

const MESSAGE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ACCOUNT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function messageRow(overrides: Record<string, unknown> = {}) {
  return {
    id: MESSAGE_ID,
    account_id: ACCOUNT_ID,
    uid: 42,
    folder: 'INBOX',
    is_read: false,
    provider_message_id: 'AAMkAD-1',
    folder_mappings: null,
    ...overrides,
  };
}

function graphAccount() {
  return { id: ACCOUNT_ID, user_id: 'user-1', mail_transport: 'microsoft_graph', provider_connection_id: 'connection-1' };
}

let server: Server;
let base = '';

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/mail', mailRoutes);
  await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
  base = `http://127.0.0.1:${listeningPort(server)}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.withTransaction.mockImplementation(async (
    run: (client: { query: typeof mocks.query }) => Promise<unknown>,
  ) => run({ query: mocks.query }));
  mocks.projectMove.mockResolvedValue({
    moved: true, uid: providerUidForGraphMessage('AAMkAD-2'),
  });
  mocks.query.mockResolvedValue({ rows: [], rowCount: 1 });
  mocks.graphFolderIdForPath.mockResolvedValue('graph-archive');
  mocks.resolveArchiveFolder.mockResolvedValue('Archive');
  mocks.resolveTrashFolder.mockResolvedValue('Trash');
  mocks.resolveAllTrashPaths.mockResolvedValue(new Set(['Trash']));
  mocks.resolveAllDraftsPaths.mockResolvedValue(new Set<string>());
  mocks.isAllMailFolder.mockResolvedValue(false);
  mocks.runProviderMutation.mockResolvedValue({ status: 'confirmed', operationId: 'op-1', value: { id: 'AAMkAD-2' }, replayed: false });
  mocks.archiveGmailMessage.mockResolvedValue({ archived: true });
});

function arrangeOwnedMessages(message: Record<string, unknown> = {}) {
  mocks.query
    .mockResolvedValueOnce({ rows: [messageRow(message)], rowCount: 1 })                                  // owned messages
    .mockResolvedValueOnce({ rows: [{ id: 'folder-1' }], rowCount: 1 })                                  // destination exists
    .mockResolvedValueOnce({ rows: [{ ...graphAccount(), mail_transport: 'microsoft_graph' }], rowCount: 1 }); // account
}

const post = (path: string, body: Record<string, unknown>) =>
  fetch(`${base}/api/mail${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

/** Assert that the real mover delegates exactly the canonical identity. */
function expectProjectedMove(targetPath: string, rowId = MESSAGE_ID, sourceId = 'AAMkAD-1') {
  expect(mocks.withTransaction).toHaveBeenCalled();
  expect(mocks.projectMove).toHaveBeenCalledTimes(1);
  expect(mocks.projectMove).toHaveBeenCalledWith({ query: mocks.query }, {
    accountId: ACCOUNT_ID, connectionId: 'connection-1', rowId,
    sourceId, targetId: 'AAMkAD-2', targetPath,
  });
}

describe('bulk-move files a Graph message through the provider', () => {
  it('moves it and re-homes the row onto the returned identity', async () => {
    arrangeOwnedMessages();

    const response = await post('/messages/bulk-move', { ids: [MESSAGE_ID], folder: 'Archive' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, moved: [MESSAGE_ID] });

    const [request, adapter] = mocks.runProviderMutation.mock.calls[0];
    expect(request.payload).toMatchObject({ providerMessageId: 'AAMkAD-1', destinationFolderId: 'graph-archive' });
    expect(adapter).toMatchObject({ resourceType: 'message', idempotent: false });

    expectProjectedMove('Archive');
    expect(mocks.query.mock.calls.some(([sql]) => String(sql).includes('DELETE FROM messages'))).toBe(false);
    // The IMAP bulk move is not involved for a native account.
    expect(mocks.bulkMoveMessages).not.toHaveBeenCalled();
    expect(mocks.broadcast).toHaveBeenCalledWith({ type: 'folder_updated', folder: 'Archive', accountId: ACCOUNT_ID }, 'user-1');
  });

  it('moves a verified legacy alias through its canonical Graph identity and local row only', async () => {
    const canonicalId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    arrangeOwnedMessages({ provider_message_id: null });
    mocks.query.mockResolvedValueOnce({ rows: [{ canonical_message_id: canonicalId, provider_message_id: 'AAMkAD-canonical', status: 'bound' }], rowCount: 1 });

    const response = await post('/messages/bulk-move', { ids: [MESSAGE_ID], folder: 'Archive' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, moved: [canonicalId] });
    const [request] = mocks.runProviderMutation.mock.calls[0];
    expect(request).toMatchObject({ resourceId: canonicalId, payload: { providerMessageId: 'AAMkAD-canonical' } });
    expect(request.resourceId).not.toBe(MESSAGE_ID);
    expectProjectedMove('Archive', canonicalId, 'AAMkAD-canonical');
  });

  it('moves nothing when the destination is not a folder the account discovered', async () => {
    arrangeOwnedMessages();
    mocks.graphFolderIdForPath.mockResolvedValue(null);

    const response = await post('/messages/bulk-move', { ids: [MESSAGE_ID], folder: 'Nowhere' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: false, moved: [], failed: [MESSAGE_ID] });
    expect(mocks.runProviderMutation).not.toHaveBeenCalled();
  });

  it('does not report a move when the provider succeeded but the local projection was not applied', async () => {
    arrangeOwnedMessages();
    mocks.projectMove.mockResolvedValue({ moved: false, uid: null });

    const response = await post('/messages/bulk-move', { ids: [MESSAGE_ID], folder: 'Archive' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: false, moved: [], failed: [MESSAGE_ID] });
    expectProjectedMove('Archive');
    expect(mocks.broadcast).not.toHaveBeenCalled();
    expect(mocks.adjustFolderCounts).not.toHaveBeenCalled();
  });

  it('reports a projection failure alongside a successfully moved Graph message', async () => {
    const secondId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    mocks.query
      .mockResolvedValueOnce({ rows: [messageRow(), messageRow({ id: secondId, provider_message_id: 'AAMkAD-3' })], rowCount: 2 })
      .mockResolvedValueOnce({ rows: [{ id: 'folder-1' }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [graphAccount()], rowCount: 1 });
    mocks.projectMove
      .mockResolvedValueOnce({ moved: false, uid: null })
      .mockResolvedValueOnce({ moved: true, uid: providerUidForGraphMessage('AAMkAD-4') });
    mocks.runProviderMutation
      .mockResolvedValueOnce({ status: 'confirmed', operationId: 'op-1', value: { id: 'AAMkAD-2' }, replayed: false })
      .mockResolvedValueOnce({ status: 'confirmed', operationId: 'op-2', value: { id: 'AAMkAD-4' }, replayed: false });

    const response = await post('/messages/bulk-move', { ids: [MESSAGE_ID, secondId], folder: 'Archive' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: false, moved: [secondId], failed: [MESSAGE_ID] });
    expect(mocks.projectMove).toHaveBeenCalledTimes(2);
    expect(mocks.adjustFolderCounts).toHaveBeenCalledWith(ACCOUNT_ID, 'INBOX', -1, -1);
    expect(mocks.adjustFolderCounts).toHaveBeenCalledWith(ACCOUNT_ID, 'Archive', 1, 1);
  });

  it('reports only the messages the provider confirmed', async () => {
    arrangeOwnedMessages();
    mocks.runProviderMutation.mockResolvedValue({ status: 'permanent', operationId: 'op-1', code: 'OPERATION_FORBIDDEN', replayed: false });

    const response = await post('/messages/bulk-move', { ids: [MESSAGE_ID], folder: 'Archive' });
    expect(await response.json()).toEqual({ ok: false, moved: [], failed: [MESSAGE_ID] });
    // Nothing is re-homed, so the message stays where the user can still see it.
    expect(mocks.query.mock.calls.some(([sql]) => String(sql).includes('provider_message_id = $3'))).toBe(false);
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it('deletes a ghost row and reports it as moved, since no move can ever be confirmed', async () => {
    arrangeOwnedMessages();
    mocks.runProviderMutation.mockResolvedValue({ status: 'permanent', operationId: 'op-1', code: 'RESOURCE_NOT_FOUND', replayed: false });

    const response = await post('/messages/bulk-move', { ids: [MESSAGE_ID], folder: 'Archive' });
    expect(await response.json()).toEqual({ ok: true, moved: [MESSAGE_ID] });
    // The stale row is deleted outright; nothing is re-homed and nothing lands in the destination.
    const removal = mocks.query.mock.calls.find(([sql]) => String(sql).includes('DELETE FROM messages WHERE id = ANY') && !String(sql).includes('RETURNING'));
    expect(removal).toBeDefined();
    expect(removal?.[1]).toEqual([[MESSAGE_ID]]);
    expect(mocks.adjustFolderCounts).toHaveBeenCalledWith(ACCOUNT_ID, 'INBOX', -1, -1);
    expect(mocks.adjustFolderCounts).not.toHaveBeenCalledWith(ACCOUNT_ID, 'Archive', 1, 1);
    expect(mocks.broadcast).toHaveBeenCalledWith({ type: 'folder_updated', folder: 'INBOX', accountId: ACCOUNT_ID }, 'user-1');
    expect(mocks.broadcast).not.toHaveBeenCalledWith({ type: 'folder_updated', folder: 'Archive', accountId: ACCOUNT_ID }, 'user-1');
  });

  it('leaves an IMAP account on the IMAP bulk path', async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [messageRow({ provider_message_id: null })], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: 'folder-1' }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: ACCOUNT_ID, mail_transport: 'imap_smtp' }], rowCount: 1 });
    mocks.bulkMoveMessages.mockResolvedValue({ uidMap: new Map([[42, 77]]), succeeded: [42], failed: [] });

    const response = await post('/messages/bulk-move', { ids: [MESSAGE_ID], folder: 'Archive' });
    expect(response.status).toBe(200);
    expect(mocks.bulkMoveMessages).toHaveBeenCalled();
    expect(mocks.runProviderMutation).not.toHaveBeenCalled();
  });
});

describe('bulk-archive keeps a Graph row out of the re-insert CTE', () => {
  it('archives through the provider and never deletes the row outright', async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [messageRow()], rowCount: 1 })                        // owned messages
      .mockResolvedValueOnce({ rows: [{ ...graphAccount() }], rowCount: 1 });              // account

    const response = await post('/messages/bulk-archive', { ids: [MESSAGE_ID] });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, archived: [MESSAGE_ID], noArchiveFolder: [] });

    const [request] = mocks.runProviderMutation.mock.calls[0];
    expect(request.payload).toMatchObject({ destinationFolderId: 'graph-archive' });
    // The CTE that deletes and re-inserts under a new UID must not see this row: a
    // Graph move has no new IMAP UID, so it would be deleted with nothing put back.
    expect(mocks.query.mock.calls.some(([sql]) => String(sql).includes('DELETE FROM messages WHERE id = ANY'))).toBe(false);
    expect(mocks.query.mock.calls.some(([sql]) => String(sql).includes('RELOCATE_INSERT_COLS') || String(sql).includes('WITH deleted AS'))).toBe(false);
    // The transaction-owned projector, not the route's IMAP CTE, re-homes it.
    expectProjectedMove('Archive');
    expect(mocks.bulkMoveMessages).not.toHaveBeenCalled();
  });

  it('reports an account with no archive folder rather than guessing one', async () => {
    mocks.query.mockResolvedValueOnce({ rows: [messageRow()], rowCount: 1 });
    mocks.resolveArchiveFolder.mockResolvedValue(null);

    const response = await post('/messages/bulk-archive', { ids: [MESSAGE_ID] });
    expect(await response.json()).toEqual({ ok: true, archived: [], noArchiveFolder: [ACCOUNT_ID] });
    expect(mocks.runProviderMutation).not.toHaveBeenCalled();
  });
});

describe('bulk-archive always selects Gmail API before legacy archive mappings', () => {
  it('removes INBOX through Gmail even when an old Archive mapping still resolves', async () => {
    const gmailAccount = { id: ACCOUNT_ID, user_id: 'user-1', mail_transport: 'gmail_api', provider_connection_id: 'connection-1' };
    mocks.query
      .mockResolvedValueOnce({ rows: [messageRow({ provider_message_id: 'gmail-message-1', folder_mappings: { archive: 'Archive' } })], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [gmailAccount], rowCount: 1 });

    const response = await post('/messages/bulk-archive', { ids: [MESSAGE_ID] });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, archived: [MESSAGE_ID], noArchiveFolder: [] });
    expect(mocks.archiveGmailMessage).toHaveBeenCalledWith(expect.objectContaining({
      accountId: ACCOUNT_ID, providerMessageId: 'gmail-message-1',
    }));
    expect(mocks.resolveArchiveFolder).not.toHaveBeenCalled();
    expect(mocks.bulkMoveMessages).not.toHaveBeenCalled();
  });
});

describe('bulk-delete keeps a Graph row out of the re-insert statement too', () => {
  it('moves a Graph message to Trash through the provider and re-homes it', async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [messageRow()], rowCount: 1 })                     // owned messages
      .mockResolvedValueOnce({ rows: [{ ...graphAccount() }], rowCount: 1 });           // account

    const response = await post('/messages/bulk-delete', { ids: [MESSAGE_ID] });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, deleted: [MESSAGE_ID] });

    const [request] = mocks.runProviderMutation.mock.calls[0];
    expect(request.payload).toMatchObject({ providerMessageId: 'AAMkAD-1', destinationFolderId: 'graph-archive' });
    // The CTE would delete the row and re-insert it under an IMAP UID the provider
    // does not have, so it must never see a Graph row.
    expect(mocks.query.mock.calls.some(([sql]) => String(sql).includes('DELETE FROM messages WHERE id = ANY'))).toBe(false);
    expectProjectedMove('Trash');
    expect(mocks.bulkMoveMessages).not.toHaveBeenCalled();
  });

  it('expunges an alias and its canonical row once, using only canonical provider and local identities', async () => {
    const canonicalId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    mocks.query
      .mockResolvedValueOnce({ rows: [
        messageRow({ provider_message_id: null, folder: 'Trash' }),
        messageRow({ id: canonicalId, provider_message_id: 'AAMkAD-canonical', folder: 'Trash' }),
      ], rowCount: 2 })
      .mockResolvedValueOnce({ rows: [{ ...graphAccount() }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ canonical_message_id: canonicalId, provider_message_id: 'AAMkAD-canonical', status: 'bound' }], rowCount: 1 });

    const response = await post('/messages/bulk-delete', { ids: [MESSAGE_ID, canonicalId] });
    expect(response.status).toBe(200);
    expect(mocks.runProviderMutation).toHaveBeenCalledTimes(1);
    expect(mocks.runProviderMutation.mock.calls[0][0]).toMatchObject({
      operation: 'delete', resourceId: canonicalId, payload: { providerMessageId: 'AAMkAD-canonical' },
    });
    const removal = mocks.query.mock.calls.find(([sql]) => String(sql).includes('DELETE FROM messages WHERE id = ANY'));
    expect(removal?.[1]?.[0]).toEqual([canonicalId]);
  });

  it('does not call Graph for a needs-review legacy binding', async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [messageRow({ provider_message_id: null, folder: 'Trash' })], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ ...graphAccount() }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ canonical_message_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', provider_message_id: 'AAMkAD-canonical', status: 'needs_review' }], rowCount: 1 });

    const response = await post('/messages/bulk-delete', { ids: [MESSAGE_ID] });
    expect(response.status).toBe(200);
    expect(mocks.runProviderMutation).not.toHaveBeenCalled();
  });

  it('removes a Graph message that is already in Trash, without the move path', async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [messageRow({ folder: 'Trash' })], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ ...graphAccount() }], rowCount: 1 });

    const response = await post('/messages/bulk-delete', { ids: [MESSAGE_ID] });
    expect(response.status).toBe(200);
    expect(mocks.runProviderMutation.mock.calls[0][0].operation).toBe('delete');
    expect(mocks.bulkMoveMessages).not.toHaveBeenCalled();
    expect(mocks.graphFolderIdForPath).not.toHaveBeenCalled();
  });
});

describe('mark-all-read uses durable per-message outcomes', () => {
  it.each(['microsoft_graph','gmail_api','imap_smtp'])('addresses %s rows individually', async transport => {
    mocks.query.mockResolvedValueOnce({rows:[{...graphAccount(),mail_transport:transport}]}).mockResolvedValueOnce({rows:[messageRow()]});
    mocks.pushFlag.mockResolvedValue({status:'retryable',code:'UPSTREAM_UNAVAILABLE'});
    const response=await post('/mark-all-read',{accountId:ACCOUNT_ID,folder:'INBOX'});
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({updated:[],pending:[MESSAGE_ID],failed:[]});
    expect(mocks.pushFlag).toHaveBeenCalledWith(expect.objectContaining({messageId:MESSAGE_ID,flag:'\\Seen',value:true}));
    expect(mocks.markAllReadImap).not.toHaveBeenCalled();
    expect(mocks.query.mock.calls.some(([sql])=>String(sql).startsWith('UPDATE messages'))).toBe(false);
  });
});
