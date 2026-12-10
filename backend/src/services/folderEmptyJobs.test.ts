import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  deleteGraphMessagePermanently: vi.fn(),
  deleteGmailMessagePermanently: vi.fn(),
  broadcast: vi.fn(),
}));

vi.mock('./db.js', () => ({ query: mocks.query }));
vi.mock('./providers/microsoft/graphMailMove.js', () => ({ deleteGraphMessagePermanently: mocks.deleteGraphMessagePermanently }));
vi.mock('./providers/google/gmailMailMutations.js', () => ({ deleteGmailMessagePermanently: mocks.deleteGmailMessagePermanently }));
vi.mock('./providers/microsoft/graphMessageIdType.js', () => ({ immutableIdsEnabled: vi.fn(async () => false) }));
vi.mock('./providerAuthService.js', () => ({ microsoftConfigFromEnv: () => ({}), googleConfigFromEnv: () => ({}) }));

import { resumeEmptyFolderJobs } from './folderEmptyJobs.js';
import type { ImapManager } from './imapManager.js';

const JOB_ID = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CURSOR = '00000000-0000-4000-8000-000000000001';
const MSG_2 = '00000000-0000-4000-8000-000000000002';
const MSG_3 = '00000000-0000-4000-8000-000000000003';

const JOB = {
  id: JOB_ID, user_id: 'user-1', account_id: ACCOUNT_ID, folder: 'Archive',
  state: 'running' as const, cursor: CURSOR, attempted: 2, removed: 2, refused: 0, error: null,
};

const manager = { broadcast: mocks.broadcast } as unknown as ImapManager;

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.deleteGraphMessagePermanently.mockResolvedValue({ deleted: true });
  mocks.query.mockImplementation(async (sql: string, params?: unknown[]) => {
    if (sql.includes('FROM mail_folder_empty_jobs j')) {
      return { rows: [{ ...JOB, account_row_id: ACCOUNT_ID, mail_transport: 'microsoft_graph', provider_connection_id: 'connection-1', folder_mappings: null }] };
    }
    if (sql.includes('UPDATE mail_folder_empty_jobs') && sql.includes('RETURNING *')) return { rows: [{ ...JOB }] };
    if (sql.includes('SELECT id, provider_message_id FROM messages')) {
      // The durable cursor is the resume point: the first page starts after it,
      // and once the page's last id is committed the next page is empty.
      if (params?.[2] !== CURSOR) return { rows: [] };
      return { rows: [{ id: MSG_2, provider_message_id: 'provider-2' }, { id: MSG_3, provider_message_id: 'provider-3' }] };
    }
    return { rows: [] };
  });
});

describe('resumeEmptyFolderJobs', () => {
  it('resumes an interrupted sweep from its cursor and deletes only confirmed rows', async () => {
    await resumeEmptyFolderJobs(manager);

    await vi.waitFor(() => {
      expect(mocks.broadcast).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'folder_emptied', accountId: ACCOUNT_ID, folder: 'Archive', ok: true, removed: 4, refused: 0 }),
        'user-1',
      );
    });

    // Never re-visits what the cursor already committed.
    expect(mocks.query).toHaveBeenCalledWith(expect.stringContaining('id > $3::uuid'), [ACCOUNT_ID, 'Archive', CURSOR, 50]);
    expect(mocks.deleteGraphMessagePermanently).toHaveBeenCalledTimes(2);
    expect(mocks.deleteGraphMessagePermanently.mock.calls.map(([input]) => (input as { resourceId: string }).resourceId).sort())
      .toEqual([MSG_2, MSG_3]);
    expect(mocks.query).toHaveBeenCalledWith('DELETE FROM messages WHERE id = ANY($1::uuid[]) AND account_id = $2', [[MSG_2, MSG_3], ACCOUNT_ID]);
  });

  it('keeps refused rows and reports the folder as not fully emptied', async () => {
    mocks.deleteGraphMessagePermanently.mockResolvedValue({ deleted: false, code: 'RATE_LIMITED' });

    await resumeEmptyFolderJobs(manager);

    await vi.waitFor(() => {
      expect(mocks.broadcast).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'folder_emptied', ok: false, removed: 2, refused: 2 }),
        'user-1',
      );
    });
    expect(mocks.query).not.toHaveBeenCalledWith(expect.stringContaining('DELETE FROM messages WHERE id = ANY'), expect.anything());
  });
});
