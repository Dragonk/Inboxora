// Statement-level proof for the batched Graph page ingest. The client is a fake
// that records every statement, so the test counts exactly what one page sends
// to PostgreSQL: the page-wide reads and writes are issued once, not per message.
import { describe, expect, it } from 'vitest';
import type { PoolClient } from 'pg';
import { applyGraphMailMessagesPage } from './graphMailSync.js';
import type { GraphMessage } from './graphMail.js';
import { providerUidForGraphMessage } from './graphMail.js';

interface Statement { text: string; params: unknown[] }

class FakeGraphClient {
  statements: Statement[] = [];
  locationRows: Array<Record<string, unknown>> = [];
  uidRows: Array<{ uid: string; provider_message_id: string | null }> = [];
  legacyRows: Array<{ canonical_message_id: string; legacy_message_id: string }> = [];
  private inserted = 0;
  private rowsByProvider = new Map<string, string>();

  async query(text: string, params: unknown[] = []): Promise<{ rows: unknown[]; rowCount: number }> {
    const sql = String(text);
    this.statements.push({ text: sql, params });
    if (sql.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 0 };
    if (sql.includes('requested_id')) return { rows: this.locationRows, rowCount: this.locationRows.length };
    if (sql.includes('uid::text AS uid')) return { rows: this.uidRows, rowCount: this.uidRows.length };
    if (sql.includes('INSERT INTO messages')) {
      const providerId = String(params[3]);
      const existing = this.rowsByProvider.get(providerId);
      if (!existing) {
        this.inserted += 1;
        this.rowsByProvider.set(providerId, `00000000-0000-4000-8000-${String(this.inserted).padStart(12, '0')}`);
      }
      return {
        rows: [{ id: this.rowsByProvider.get(providerId), inserted: !existing, flags_protected: false }],
        rowCount: 1,
      };
    }
    if (sql.includes('legacy_message_id')) return { rows: this.legacyRows, rowCount: this.legacyRows.length };
    if (sql.includes('SELECT id, message_id')) return { rows: [{ id: '00000000-0000-4000-8000-0000000000aa', message_id: null }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  }
}

function graphMessage(id: string, overrides: Partial<GraphMessage> = {}): GraphMessage {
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

const context = { userId: 'user-1', accountId: 'account-1', connectionId: 'connection-1', folderPath: 'INBOX', remoteFolderId: 'graph-inbox' };
const asClient = (client: FakeGraphClient): PoolClient => client as unknown as PoolClient;

describe('batched Graph page ingest', () => {
  it('issues one location read, one UID read, one binding join and one pending-removal delete for a 200-message page', async () => {
    const client = new FakeGraphClient();
    const messages = Array.from({ length: 200 }, (_, index) => graphMessage(`m${index}`));

    const applied = await applyGraphMailMessagesPage(asClient(client), context, messages);

    expect(applied.created).toBe(200);
    const count = (predicate: (statement: Statement) => boolean) => client.statements.filter(predicate).length;
    expect(count(statement => statement.text.includes('requested_id'))).toBe(1);
    expect(count(statement => statement.text.includes('uid::text AS uid'))).toBe(1);
    expect(count(statement => statement.text.includes('legacy_message_id'))).toBe(1);
    expect(count(statement => statement.text.startsWith('DELETE FROM graph_pending_message_removals'))).toBe(1);
    // The ordinary path no longer needs a savepoint or a second headers UPDATE.
    expect(count(statement => /SAVEPOINT/.test(statement.text))).toBe(0);
    expect(count(statement => statement.text.includes('UPDATE messages'))).toBe(0);
    expect(count(statement => statement.text.includes('INSERT INTO messages'))).toBe(200);
    // 1 lock + 1 location + 1 UID + 200 upserts + 1 binding join + 1 delete.
    expect(client.statements).toHaveLength(205);
  });

  it('reserves the next derived UID when the folder already owns the first one', async () => {
    const client = new FakeGraphClient();
    client.uidRows = [{ uid: providerUidForGraphMessage('m1'), provider_message_id: 'another-message' }];

    await applyGraphMailMessagesPage(asClient(client), context, [graphMessage('m1')]);

    const insert = client.statements.find(statement => statement.text.includes('INSERT INTO messages'));
    expect(insert?.params[1]).toBe(providerUidForGraphMessage('m1', 1));
    expect(client.statements.filter(statement => /SAVEPOINT/.test(statement.text))).toHaveLength(0);
  });

  it('re-reads the location of a duplicate identity after the first occurrence was applied', async () => {
    const client = new FakeGraphClient();

    const applied = await applyGraphMailMessagesPage(asClient(client), context, [graphMessage('m1'), graphMessage('m1')]);

    // The page snapshot was consumed by the write, so the second occurrence uses
    // the authoritative per-message read instead of a stale pre-page snapshot.
    expect(client.statements.filter(statement => statement.text.includes('requested_id'))).toHaveLength(2);
    expect(applied.created).toBe(1);
    expect(applied.updated).toBe(1);
  });

  it('clears an earlier live row before a later tombstone re-queues it', async () => {
    const client = new FakeGraphClient();
    const tombstone: GraphMessage = { id: 'm1', '@removed': { reason: 'deleted' } };

    await applyGraphMailMessagesPage(asClient(client), context, [graphMessage('m1'), tombstone]);

    const insert = client.statements.findIndex(statement => statement.text.includes('INSERT INTO messages'));
    const removal = client.statements.findIndex(statement => statement.text.startsWith('DELETE FROM graph_pending_message_removals'));
    const queued = client.statements.findIndex(statement => statement.text.includes('INSERT INTO graph_pending_message_removals'));
    expect(removal).toBeGreaterThan(insert);
    expect(queued).toBeGreaterThan(removal);
  });
});
