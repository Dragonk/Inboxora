// Unit proof for the page-level conversation projection: one SERIALIZABLE
// transaction per page under the per-account serialize key, one SAVEPOINT per
// row, and a failed row rolled back alone while the rest of the page commits.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  withTransaction: vi.fn(),
  query: vi.fn(),
  upsert: vi.fn(),
  recordFailure: vi.fn(),
  recordDiagnostic: vi.fn(),
}));

vi.mock('./db.js', async importOriginal => {
  const original = await importOriginal<typeof import('./db.js')>();
  return { ...original, query: mocks.query, withTransaction: mocks.withTransaction };
});
vi.mock('./conversationPersistence.js', () => ({
  _upsertConversationCopyWithClient: mocks.upsert,
  conversationSerializeKey: (userId: string, accountId: string) => `inboxora:conversation:${userId}:${accountId}`,
}));
vi.mock('./conversationIngestFailures.js', () => ({ recordConversationIngestFailure: mocks.recordFailure }));
vi.mock('./diagnosticsRing.js', () => ({ recordReplyDiagnostic: mocks.recordDiagnostic }));

import { persistConversationCopiesForRows } from './conversationRowIngest.js';

class FakeClient {
  statements: string[] = [];
  async query(text: string, params: unknown[] = []): Promise<{ rows: unknown[]; rowCount: number }> {
    const sql = String(text);
    this.statements.push(sql);
    if (sql.includes('SELECT m.*, a.user_id')) {
      return {
        rows: [{
          id: params[0], account_id: params[1], user_id: params[2],
          message_id: `<${String(params[0])}@example.test>`, subject: 'Subject',
          from_email: 'ada@example.test', date: new Date('2026-03-01T09:00:00Z'),
          in_reply_to: null, thread_references: null, body_text: 'body',
        }],
        rowCount: 1,
      };
    }
    if (sql.includes('SELECT a.user_id, a.email_address')) {
      return { rows: [{ user_id: 'user-1', email_address: 'me@example.test', aliases: [] }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }
}

const account = { id: 'account-1', user_id: 'user-1', mail_transport: 'microsoft_graph' };

describe('conversation page projection', () => {
  let client: FakeClient;
  beforeEach(() => {
    client = new FakeClient();
    mocks.withTransaction.mockReset();
    mocks.query.mockReset();
    mocks.upsert.mockReset();
    mocks.recordFailure.mockReset();
    mocks.recordFailure.mockResolvedValue(undefined);
    mocks.recordDiagnostic.mockReset();
    mocks.withTransaction.mockImplementation(async (run: (client: FakeClient) => Promise<unknown>) => run(client));
    mocks.upsert.mockImplementation(async (_client: unknown, copy: { id: string }) => ({ logicalMessageId: `logical-${copy.id}` }));
  });

  it('projects a page in one transaction, isolating a failed row with a savepoint', async () => {
    mocks.upsert.mockImplementation(async (_client: unknown, copy: { id: string }) => {
      if (copy.id === 'bad') throw new Error('synthetic row failure');
      return { logicalMessageId: `logical-${copy.id}` };
    });

    await persistConversationCopiesForRows(['good-1', 'bad', 'good-2'], account);

    expect(mocks.withTransaction).toHaveBeenCalledTimes(1);
    expect(mocks.withTransaction.mock.calls[0]?.[1]).toEqual({
      serializable: true, serializeKey: 'inboxora:conversation:user-1:account-1',
    });
    expect(client.statements.filter(sql => sql.startsWith('SAVEPOINT'))).toHaveLength(3);
    expect(client.statements.filter(sql => sql.startsWith('ROLLBACK TO SAVEPOINT'))).toHaveLength(1);
    expect(client.statements.filter(sql => sql.startsWith('RELEASE SAVEPOINT'))).toHaveLength(2);
    // The row after the failure still ran: the page is not lost.
    expect(mocks.upsert).toHaveBeenCalledTimes(3);
    expect(mocks.recordFailure).toHaveBeenCalledTimes(1);
    expect(mocks.recordFailure.mock.calls[0]?.[0]).toMatchObject({
      userId: 'user-1', accountId: 'account-1', messageRowId: 'bad', operation: 'imap-ingest',
    });
  });

  it('falls back to one row at a time when the page transaction cannot commit', async () => {
    mocks.withTransaction.mockRejectedValueOnce(new Error('could not serialize access'));

    await persistConversationCopiesForRows(['good-1', 'good-2'], account);

    // One failed page transaction, then the two single-row transactions.
    expect(mocks.withTransaction).toHaveBeenCalledTimes(3);
    expect(mocks.upsert).toHaveBeenCalledTimes(2);
    expect(mocks.recordFailure).not.toHaveBeenCalled();
  });
});
