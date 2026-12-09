import { describe, expect, it, vi } from 'vitest';
import { repairExistingGraphLegacyMessageBindings, runGraphLegacyMessageBindingRepair } from './graphLegacyMessageBindingRepair.js';

describe('repairExistingGraphLegacyMessageBindings', () => {
  it('binds an existing local legacy/native pair in a bounded, resumable pass', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [{ id: '00000000-0000-0000-0000-000000000010', message_id: '<x@test>', from_email: 'a@test', date: new Date('2026-09-23T10:00:00Z') }] })
      .mockResolvedValueOnce({ rows: [{ id: '00000000-0000-0000-0000-000000000020', provider_message_id: 'graph-1' }] })
      .mockResolvedValueOnce({ rows: [{ id: '00000000-0000-0000-0000-000000000010' }] })
      .mockResolvedValueOnce({ rows: [{ legacy_message_id: '00000000-0000-0000-0000-000000000010' }] });
    const result = await repairExistingGraphLegacyMessageBindings({ query } as never, {
      userId: 'user-1', accountId: 'account-1', connectionId: 'connection-1', limit: 1,
    });
    expect(result).toEqual({ bound: 1, needsReview: 0, missingNative: 0, failed: 0, scanned: 1, checkpoint: '00000000-0000-0000-0000-000000000010' });
    expect(String(query.mock.calls[0]?.[0])).toContain('a.provider_connection_id = $3');
    expect(String(query.mock.calls[0]?.[0])).toContain('LIMIT $5');
  });

  it('records ambiguous native candidates for review and never chooses either provider id', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [{ id: 'legacy-1', message_id: '<x@test>', from_email: 'a@test', date: new Date() }] })
      .mockResolvedValueOnce({ rows: [{ id: 'native-1', provider_message_id: 'graph-1' }, { id: 'native-2', provider_message_id: 'graph-2' }] })
      .mockResolvedValueOnce({ rows: [] });
    const result = await repairExistingGraphLegacyMessageBindings({ query } as never, {
      userId: 'user-1', accountId: 'account-1', connectionId: 'connection-1',
    });
    expect(result).toMatchObject({ bound: 0, needsReview: 1, missingNative: 0, failed: 0, checkpoint: 'legacy-1' });
    expect(String(query.mock.calls[2]?.[0])).toContain("'needs_review'");
  });
});

describe('runGraphLegacyMessageBindingRepair', () => {
  interface StateOverrides {
    status?: string;
    generation?: number;
    transportGeneration?: number;
    checkpoint?: string | null;
    legacyRows?: unknown[];
  }

  function stateClient(overrides: StateOverrides = {}) {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const query = vi.fn(async (sql: string, params: unknown[] = []) => {
      const text = String(sql);
      calls.push({ sql: text, params });
      if (text.includes('transport_generation')) {
        return {
          rows: [{
            checkpoint: overrides.checkpoint ?? null,
            status: overrides.status ?? 'pending',
            generation: overrides.generation ?? 1,
            transport_generation: overrides.transportGeneration ?? 1,
          }],
        };
      }
      if (text.includes('INSERT INTO graph_legacy_message_binding_repair_state')) {
        return { rows: [{ checkpoint: overrides.checkpoint ?? null }] };
      }
      if (text.includes('FROM messages m')) return { rows: overrides.legacyRows ?? [] };
      return { rows: [] };
    });
    return { query, calls };
  }

  it('skips a completed pass for the same transport generation instead of scanning again', async () => {
    const client = stateClient({ status: 'complete', generation: 2, transportGeneration: 2, checkpoint: '00000000-0000-0000-0000-000000000010' });
    const result = await runGraphLegacyMessageBindingRepair(client as never, {
      userId: 'user-1', accountId: 'account-1', connectionId: 'connection-1',
    });
    expect(result).toEqual({ bound: 0, needsReview: 0, missingNative: 0, failed: 0, scanned: 0, checkpoint: '00000000-0000-0000-0000-000000000010' });
    // Only the state read: no message scan and no state write.
    expect(client.calls).toHaveLength(1);
  });

  it('re-opens a completed pass after a transport cutover bumps the generation', async () => {
    const client = stateClient({ status: 'complete', generation: 1, transportGeneration: 2 });
    const result = await runGraphLegacyMessageBindingRepair(client as never, {
      userId: 'user-1', accountId: 'account-1', connectionId: 'connection-1',
    });
    expect(result.scanned).toBe(0);
    expect(client.calls.some(call => call.sql.includes('FROM messages m'))).toBe(true);
    const update = client.calls.find(call => call.sql.includes('UPDATE graph_legacy_message_binding_repair_state'));
    expect(update?.params[3]).toBe('complete');
    expect(update?.params[9]).toBe(2);
  });

  it('records completion with a NULL checkpoint and the generation when no legacy rows exist', async () => {
    const client = stateClient({ status: 'pending', generation: 1, transportGeneration: 3, checkpoint: null, legacyRows: [] });
    await runGraphLegacyMessageBindingRepair(client as never, {
      userId: 'user-1', accountId: 'account-1', connectionId: 'connection-1',
    });
    const update = client.calls.find(call => call.sql.includes('UPDATE graph_legacy_message_binding_repair_state'));
    expect(update?.params[2]).toBeNull();
    expect(update?.params[3]).toBe('complete');
    expect(update?.params[9]).toBe(3);
  });
});
