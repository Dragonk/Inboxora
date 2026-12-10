// `/mail/sync-folder` is requested every time an empty folder opens. The
// provider sync behind it sweeps the whole account, so repeated opens must be
// debounced and two devices must not start two sweeps at once.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  broadcast: vi.fn(),
  syncFolderOnDemand: vi.fn(),
  syncGraphMailFoldersForAccount: vi.fn(),
  syncGraphMailMessagesForAccount: vi.fn(),
  providerIntegrationsEnabled: vi.fn(() => true),
  isMicrosoftConfigured: vi.fn(() => true),
}));

vi.mock('../services/db.js', () => ({ query: mocks.query, withTransaction: vi.fn() }));
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (req: { headers: Record<string, string>; session?: { userId?: string } }, _res: unknown, next: () => void) => { req.session = { userId: 'user-1' }; next(); },
}));
vi.mock('../index.js', () => ({
  imapManager: {
    setFlag: vi.fn(),
    broadcast: mocks.broadcast,
    syncFolderOnDemand: mocks.syncFolderOnDemand,
    _resolveFlagPush: vi.fn(),
    _enqueueFlagPush: vi.fn(),
    pluginFacade: {},
  },
}));
vi.mock('../services/providerSwitches.js', () => ({ providerIntegrationsEnabled: mocks.providerIntegrationsEnabled }));
vi.mock('../services/providerAuthService.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/providerAuthService.js')>()),
  isMicrosoftConfigured: mocks.isMicrosoftConfigured,
  microsoftConfigFromEnv: () => ({ clientId: 'client-1', clientSecret: 'secret-1', redirectUri: 'https://x/cb', tenantId: 'common' }),
}));
vi.mock('../services/providers/microsoft/graphMailSync.js', () => ({
  syncGraphMailFoldersForAccount: mocks.syncGraphMailFoldersForAccount,
  syncGraphMailMessagesForAccount: mocks.syncGraphMailMessagesForAccount,
}));

import express from 'express';
import mailRoutes from './mail.js';
import type { Server } from 'node:http';
import { listeningPort } from '../test/net.js';

const ACCOUNT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CONNECTION_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

let server: Server;
let base = '';

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/mail', mailRoutes);
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()); });
  base = `http://127.0.0.1:${listeningPort(server)}`;
});

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
});

beforeEach(() => {
  mocks.query.mockReset().mockResolvedValue({ rows: [], rowCount: 0 });
  mocks.broadcast.mockReset();
  mocks.syncFolderOnDemand.mockReset().mockResolvedValue(undefined);
  mocks.syncGraphMailFoldersForAccount.mockReset().mockResolvedValue({ accountId: ACCOUNT_ID });
  mocks.syncGraphMailMessagesForAccount.mockReset().mockResolvedValue({ accountId: ACCOUNT_ID });
  mocks.providerIntegrationsEnabled.mockReset().mockReturnValue(true);
  mocks.isMicrosoftConfigured.mockReset().mockReturnValue(true);
});

function syncFolder(folder: string) {
  return fetch(`${base}/api/mail/sync-folder`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ accountId: ACCOUNT_ID, folder }),
  });
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe('POST /api/mail/sync-folder', () => {
  it('sweeps a provider account once when an empty folder is opened repeatedly', async () => {
    mocks.query.mockResolvedValueOnce({
      rows: [{ id: ACCOUNT_ID, user_id: 'user-1', mail_transport: 'microsoft_graph', provider_connection_id: CONNECTION_ID }],
      rowCount: 1,
    });

    const first = await syncFolder('Archive-a');
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true, transport: 'microsoft_graph' });
    await flush();

    const second = await syncFolder('Archive-a');
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ ok: true, skipped: 'recent' });
    await flush();

    expect(mocks.syncGraphMailFoldersForAccount).toHaveBeenCalledTimes(1);
    expect(mocks.syncGraphMailMessagesForAccount).toHaveBeenCalledTimes(1);
  });

  it('joins an in-flight sweep instead of starting a second one for another folder', async () => {
    let release: (() => void) | undefined;
    mocks.syncGraphMailMessagesForAccount.mockImplementation(() => new Promise<void>(resolve => { release = resolve; }));
    mocks.query.mockResolvedValue({
      rows: [{ id: ACCOUNT_ID, user_id: 'user-1', mail_transport: 'microsoft_graph', provider_connection_id: CONNECTION_ID }],
      rowCount: 1,
    });

    const first = await syncFolder('Archive-b');
    expect(first.status).toBe(200);
    await flush();

    const second = await syncFolder('Other-b');
    expect(await second.json()).toEqual({ ok: true, skipped: 'in_flight' });
    expect(mocks.syncGraphMailMessagesForAccount).toHaveBeenCalledTimes(1);

    release?.();
    await flush();
  });
});
