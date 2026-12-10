import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  query: vi.fn<(...args: unknown[]) => Promise<{ rows: Record<string,unknown>[]; rowCount: number }>>(),
  release: vi.fn(),
  connect: vi.fn(),
  repair: vi.fn(),
}));
vi.mock('./db.js', () => ({ pool: { connect: mocks.connect }, query: vi.fn() }));
vi.mock('./conversationHeaderRepair.js', () => ({ repairConversationHeadersWithClient: mocks.repair }));
vi.mock('./conversationPersistence.js', () => ({ conversationSerializeKey: vi.fn() }));
import { startStorageMaintenance, stopStorageMaintenance } from './storageMaintenance.js';
describe('storage worker startup wiring',()=>{
  const source=readFileSync(new URL('../index.ts',import.meta.url),'utf8');
  it('loads dotenv before the new service can initialize the DB pool',()=>{
    expect(source).toContain("import 'dotenv/config'");
    expect(source).toContain("from './services/storageMaintenance.js'");
    expect(source.indexOf("import 'dotenv/config'")).toBeLessThan(source.indexOf("from './services/storageMaintenance.js'"));
  });
  it('starts after migrations and the HTTP listener, and stops on graceful shutdown',()=>{
    const listen=source.indexOf('httpServer.listen(PORT');
    expect(listen).toBeGreaterThanOrEqual(0);
    expect(source).toContain('await runMigrations(');
    expect(source).toContain('  startStorageMaintenance();');
    expect(source.indexOf('await runMigrations(')).toBeLessThan(listen);
    expect(source.indexOf('  startStorageMaintenance();')).toBeGreaterThan(listen);
    expect(source).toContain('await stopStorageMaintenance();');
  });
});


it('pausing data repair leaves the independent privacy-log retention scheduler active', () => {
  const source = readFileSync(new URL('./storageMaintenance.ts', import.meta.url), 'utf8');
  expect(source).toContain("const repairEnabled = env.STORAGE_MAINTENANCE_ENABLED !== 'false'");
  expect(source).toContain('repairEnabled ? runStorageMaintenancePass() : runOperationalRetentionPass()');
});

it('the scheduled paused-worker tick executes bounded auth retention without header repair', async () => {
  vi.useFakeTimers();
  mocks.connect.mockReset().mockResolvedValue({ query: mocks.query, release: mocks.release });
  mocks.query.mockReset().mockImplementation(async (sql) => ({
    rows: String(sql).includes('pg_try_advisory_lock') ? [{ locked: true }] : [], rowCount: 0,
  }));
  mocks.repair.mockClear(); mocks.release.mockClear();
  try {
    startStorageMaintenance({ NODE_ENV: 'production', STORAGE_MAINTENANCE_ENABLED: 'false' });
    expect(mocks.connect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.connect).toHaveBeenCalledTimes(1);
    const calls = mocks.query.mock.calls.map(([sql]) => String(sql));
    expect(calls.some(sql => sql.includes('DELETE FROM auth_events') && sql.includes('LIMIT $5'))).toBe(true);
    expect(calls.some(sql => sql.includes('TRUNCATE TABLE'))).toBe(false);
    expect(mocks.repair).not.toHaveBeenCalled();
    expect(mocks.release).toHaveBeenCalledWith(true);
  } finally {
    await stopStorageMaintenance();
    vi.useRealTimers();
  }
});

it('pruning operational history purges dead unresolved failures with excessive attempts', () => {
  const source = readFileSync(new URL('./storageMaintenance.ts', import.meta.url), 'utf8');
  expect(source).toContain('resolved_at IS NULL AND attempts >= 50');
  expect(source).toContain('created_at < NOW() - $3 * INTERVAL \'1 day\'');
});

it('prunes only terminal deferred rule rows and never uncertain or actively leased work', () => {
  const source = readFileSync(new URL('./storageMaintenance.ts', import.meta.url), 'utf8');
  const prune = source.slice(source.indexOf('deleted_deferred AS'), source.indexOf('), updated_outbox AS'));
  expect(prune).toContain("dispatch_state IN ('completed', 'refused')");
  expect(prune).toContain('lease_expires_at IS NULL OR lease_expires_at < NOW()');
  expect(prune).toContain("updated_at < NOW() - $6 * INTERVAL '1 day'");
  expect(prune).toContain('LIMIT $5 FOR UPDATE SKIP LOCKED');
  // outcome_unknown is operator evidence for a possibly submitted action and
  // must never be age-pruned, so the prune predicate cannot mention it.
  const predicate = prune.replace(/--[^\n]*/g, '');
  expect(predicate).not.toContain('outcome_unknown');
  expect(source).toContain('PROVIDER_RULE_DEFERRED_TERMINAL_DAYS');
});

it('prunes only terminal provider-operation rows that no durable obligation references', () => {
  const source = readFileSync(new URL('./storageMaintenance.ts', import.meta.url), 'utf8');
  expect(source).toContain('PROVIDER_OPERATION_TERMINAL_DAYS = 90');
  const prune = source.slice(source.indexOf('DELETE FROM provider_operations op'), source.indexOf('return result.rowCount'));
  expect(prune).toContain("candidate.status IN ('committed', 'accepted_pending', 'failed', 'cancelled')");
  expect(prune).toContain("candidate.updated_at < NOW() - $1 * INTERVAL '1 day'");
  expect(prune).toContain('candidate.expires_at IS NOT NULL AND candidate.expires_at < NOW()');
  expect(prune).toContain("intent.status IN ('pending', 'writing', 'readback')");
  expect(prune).toContain('mail_flag_readbacks');
  expect(prune).toContain('graph_pending_message_removals');
  expect(prune).toContain("receipt.state = 'pending'");
  expect(prune).toContain('LIMIT $2');
  expect(prune).toContain('FOR UPDATE SKIP LOCKED');
  // Unresolved states are never candidates: the allowlist is the only status
  // predicate on the journal row itself.
  expect(prune).not.toMatch(/candidate\.status[^\n]*'(pending|in_flight|outcome_unknown|conflict)'/);
  expect(source).toContain('pruned_provider_operations');
});

it('readStorageMaintenanceStatus queries detailed breakdown for messages and ingest failures', () => {
  const source = readFileSync(new URL('./storageMaintenance.ts', import.meta.url), 'utf8');
  expect(source).toContain("pg_relation_size('messages')::text AS messages_heap_bytes");
  expect(source).toContain("pg_indexes_size('messages')::text AS messages_index_bytes");
  expect(source).toContain("pg_total_relation_size('conversation_ingest_failures')::text AS ingest_failures_bytes");
  expect(source).toContain("(SELECT count(*)::text FROM conversation_ingest_failures WHERE resolved_at IS NULL) AS ingest_failures_unresolved_count");
});

it('storageMaintenanceStatus calculates delta and exposes detailed relation sizes', () => {
  const source = readFileSync(new URL('../scripts/storageMaintenanceStatus.ts', import.meta.url), 'utf8');
  expect(source).toContain('database_delta_bytes: before === undefined ? null : (BigInt(current) - BigInt(String(before))).toString()');
  expect(source).toContain('database_delta_since_sweep_bytes: afterSweep === undefined ? null : (BigInt(current) - BigInt(String(afterSweep))).toString()');
  expect(source).toContain('messages_heap_mib');
  expect(source).toContain('messages_index_mib');
  expect(source).toContain('messages_toast_mib');
  expect(source).toContain('ingest_failures_mib');
  expect(source).toContain('ingest_failures_unresolved_count');
});
