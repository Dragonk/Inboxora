import { describe, expect, it, vi } from 'vitest';
import type { PoolClient } from 'pg';
import { applyGmailMailLabels } from './gmailMailSync.js';

/**
 * The label apply without PostgreSQL: the client records every statement and
 * answers the projection read, so the test can assert what was *written*, not
 * just the returned totals.
 */
function fakeClient(stored: Array<Record<string, unknown>>, answers: Record<string, { rows: Record<string, unknown>[]; rowCount?: number }> = {}) {
  const queries: Array<{ sql: string; params?: unknown[] }> = [];
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      if (sql.includes('DISTINCT ON (ic.remote_id)')) return { rows: stored, rowCount: stored.length };
      for (const [marker, answer] of Object.entries(answers)) {
        if (sql.includes(marker)) return { rows: answer.rows, rowCount: answer.rowCount ?? answer.rows.length };
      }
      return { rows: [], rowCount: 0 };
    }),
  } as unknown as PoolClient;
  return { client, queries };
}

const context = { userId: 'user-1', connectionId: 'connection-1', accountId: 'account-1' };
const writes = (queries: Array<{ sql: string; params?: unknown[] }>) => queries.filter(entry => /\b(INSERT INTO|UPDATE |DELETE FROM)\b/.test(entry.sql));

describe('Gmail label apply batching', () => {
  it('writes nothing when every label matches the stored projection', async () => {
    const stored = [{
      collection_id: 'collection-1', remote_id: 'INBOX', local_folder_id: 'folder-1', folder_id: 'folder-1',
      path: 'INBOX', name: 'Inbox', delimiter: '/', special_use: '\\Inbox', total_count: 3, unread_count: 1,
    }];
    const folders = new Map([['INBOX', { path: 'INBOX', name: 'Inbox', delimiter: '/', specialUse: '\\Inbox', totalCount: 3, unreadCount: 1 }]]);
    const { client, queries } = fakeClient(stored);

    const totals = await applyGmailMailLabels(client, context, folders, { complete: true });

    expect(totals).toMatchObject({ created: 0, updated: 0, renamed: 0, deleted: 0, relocatedMessages: 0, pendingDeletedLabels: [] });
    expect(writes(queries)).toEqual([]);
  });

  it('creates a whole snapshot with one folder upsert and one link insert', async () => {
    const { client, queries } = fakeClient([], {
      'INSERT INTO folders': { rows: [{ id: 'folder-work', path: 'Work' }, { id: 'folder-private', path: 'Private' }] },
    });
    const folders = new Map([
      ['Label_1', { path: 'Work', name: 'Work', delimiter: '/', specialUse: null, totalCount: 0, unreadCount: 0 }],
      ['Label_2', { path: 'Private', name: 'Private', delimiter: '/', specialUse: null, totalCount: 0, unreadCount: 0 }],
    ]);

    const totals = await applyGmailMailLabels(client, context, folders, { complete: true });

    expect(totals).toMatchObject({ created: 2, updated: 0, renamed: 0 });
    const written = writes(queries);
    // The two set-based writes plus the folder-count aggregate a create triggers.
    expect(written).toHaveLength(3);
    expect(written[0]!.sql).toContain('INSERT INTO folders');
    expect(written[0]!.sql).toContain('unnest(');
    expect(written[0]!.params?.[1]).toEqual(['Work', 'Private']);
    expect(written[1]!.sql).toContain('INSERT INTO integration_collections');
    expect(written[1]!.params?.[4]).toEqual(['folder-work', 'folder-private']);
    expect(written[2]!.sql).toContain('WITH visible AS MATERIALIZED');
  });

  it('moves a renamed label with one statement per affected table, not per message', async () => {
    const stored = [{
      collection_id: 'collection-1', remote_id: 'Label_1', local_folder_id: 'folder-1', folder_id: 'folder-1',
      path: 'Work', name: 'Work', delimiter: '/', special_use: null, total_count: 0, unread_count: 0,
    }];
    const { client, queries } = fakeClient(stored, {
      'UPDATE messages SET folder': { rows: [], rowCount: 40 },
    });
    const folders = new Map([
      ['Label_1', { path: 'Business', name: 'Business', delimiter: '/', specialUse: null, totalCount: 0, unreadCount: 0 }],
    ]);

    const totals = await applyGmailMailLabels(client, context, folders, { complete: true });

    expect(totals).toMatchObject({ renamed: 1, relocatedMessages: 40 });
    const moved = queries.filter(entry => entry.sql.includes('UPDATE messages SET folder'));
    expect(moved).toHaveLength(1);
    expect(moved[0]!.params).toEqual(['account-1', 'Business', 'Work']);
    expect(queries.filter(entry => entry.sql.includes('UPDATE message_labels'))).toHaveLength(1);
    // One folder path update, one conflicting-path cleanup, one link touch.
    expect(queries.filter(entry => entry.sql.startsWith('UPDATE folders'))).toHaveLength(1);
    expect(queries.filter(entry => entry.sql.startsWith('DELETE FROM folders'))).toHaveLength(1);
  });
});
