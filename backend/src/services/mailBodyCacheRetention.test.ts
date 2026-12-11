import type { PoolClient } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { BODY_CACHE_RETENTION_BATCH, expireMailBodyCache } from './mailBodyCacheRetention.js';

const cursor = { ts: '2026-01-02 03:04:05.123456+00', id: '11111111-2222-3333-4444-555555555555' };

function fakeClient(expiry: { evicted: number; logical_bytes: string; cursor_ts: string | null; cursor_id: string | null } =
  { evicted: 0, logical_bytes: '0', cursor_ts: null, cursor_id: null }) {
  const query = vi.fn(async (sql: string, _params?: unknown[]) => {
    if (sql.includes('FROM system_settings')) return { rows: [], rowCount: 0 };
    return { rows: [expiry], rowCount: 1 };
  });
  return { client: { query } as unknown as PoolClient, query };
}

describe('mail body cache retention cursor', () => {
  it('starts at the beginning of the index when no cursor is set', async () => {
    const { client, query } = fakeClient();
    await expireMailBodyCache(client);
    const [sql, params] = query.mock.calls.find(([text]) => String(text).includes('WITH candidates'))!;
    expect(String(sql)).not.toContain('$3::timestamptz');
    expect(params).toEqual([30, BODY_CACHE_RETENTION_BATCH]);
  });

  it('resumes after the cursor tuple only when the cursor is set', async () => {
    const { client, query } = fakeClient();
    await expireMailBodyCache(client, cursor);
    const [sql, params] = query.mock.calls.find(([text]) => String(text).includes('WITH candidates'))!;
    expect(String(sql)).toContain('AND (GREATEST(m.body_cache_refreshed_at,m.body_last_opened_at),m.id) > ($3::timestamptz,$4::uuid)');
    expect(params).toEqual([30, BODY_CACHE_RETENTION_BATCH, cursor.ts, cursor.id]);
  });

  it('advances to the key of the last evicted row on a full batch', async () => {
    const { client } = fakeClient({ evicted: BODY_CACHE_RETENTION_BATCH, logical_bytes: '42', cursor_ts: cursor.ts, cursor_id: cursor.id });
    expect(await expireMailBodyCache(client)).toEqual({ evicted: BODY_CACHE_RETENTION_BATCH, logicalBytes: 42, cursor });
  });

  it('wraps the cursor to NULL when the batch is short', async () => {
    const { client } = fakeClient({ evicted: BODY_CACHE_RETENTION_BATCH - 1, logical_bytes: '42', cursor_ts: cursor.ts, cursor_id: cursor.id });
    expect(await expireMailBodyCache(client)).toEqual({ evicted: BODY_CACHE_RETENTION_BATCH - 1, logicalBytes: 42, cursor: null });
  });

  it('does not scan when retention is disabled', async () => {
    const query = vi.fn(async (sql: string) => sql.includes('FROM system_settings')
      ? { rows: [{ key: 'mail_body_cache_days', value: '0' }], rowCount: 1 } : { rows: [], rowCount: 0 });
    expect(await expireMailBodyCache({ query } as unknown as PoolClient, cursor)).toEqual({ evicted: 0, logicalBytes: 0, cursor: null });
    expect(query).toHaveBeenCalledTimes(1);
  });
});
