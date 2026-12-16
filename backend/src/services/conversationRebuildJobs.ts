import { randomUUID } from 'crypto';
import { query } from './db.js';
import { REBUILD_JOB_BATCH, rebuildConversationCopies } from './conversationRebuild.js';
import type { RebuildCursor } from './conversationRebuild.js';
import { toAppError } from '../utils/errors.js';

/**
 * Rebuild jobs, kept in this process.
 *
 * One job runs at a time per process: two rebuilds of the same user would fight
 * over the same advisory lock and pool connections for no throughput. The chain
 * (rather than a rejection) keeps the public start API unchanged: a second
 * request is queued and reports `queued` until its turn.
 *
 * A job is never evicted from this map while it is queued or running. The old
 * size-based eviction could delete the entry of a running job, after which the
 * job wrote its result into an orphaned object and `GET` reported nothing.
 */
interface RebuildJob {
  jobId: string;
  userId?: string;
  accountId: string | null;
  force: boolean;
  status: 'queued' | 'running' | 'complete' | 'failed' | 'cancelled';
  createdAt: number;
  result: Record<string, unknown> | null;
  error: string | null;
}

const jobs = new Map<string, RebuildJob>();
const MAX_JOBS = 100;
const JOB_TTL_MS = 60 * 60 * 1000;
/** The tail of the per-process job chain; always settles. */
let activeJob: Promise<void> = Promise.resolve();

function evictFinishedJobs() {
  for (const [jobId, job] of jobs) {
    if (jobs.size <= MAX_JOBS) return;
    if (job.status === 'queued' || job.status === 'running') continue;
    jobs.delete(jobId);
  }
}

function isTerminal(job: RebuildJob): boolean {
  return job.status === 'complete' || job.status === 'failed' || job.status === 'cancelled';
}

export function startConversationRebuildJob({ userId, accountId = null, limit = REBUILD_JOB_BATCH, dryRun = true, force = false }: { userId?: string; accountId?: string | null; limit?: number; dryRun?: boolean; force?: boolean } = {}) {
  const jobId = randomUUID();
  const job: RebuildJob = { jobId, userId, accountId, force, status: 'queued', createdAt: Date.now(), result: null, error: null };
  jobs.set(jobId, job);
  evictFinishedJobs();
  const run = async () => {
    if (!jobs.has(jobId)) return;
    job.status = 'running';
    const isCancelled = () => job.status === 'cancelled';
    try {
      let cursorResult: Awaited<ReturnType<typeof rebuildConversationCopies>> | null = null;
      let totalScanned = 0;
      let totalUpdated = 0;
      let totalWouldChange = 0;
      let totalFailed = 0;
      let batches = 0;
      // Account is the CE identity boundary. An all-account request orchestrates
      // independent account rebuilds instead of replaying one cross-account stream.
      const scopes = accountId
        ? [accountId]
        : (await query<{ id: string }>('SELECT id FROM email_accounts WHERE user_id = $1 ORDER BY id', [userId])).rows.map(row => row.id);
      for (const scopeAccountId of scopes) {
        let cursor: RebuildCursor | null = null;
        do {
          cursorResult = await rebuildConversationCopies({ userId, accountId: scopeAccountId, limit, dryRun, cursor, force: force && cursor === null });
          totalScanned += cursorResult.scanned || 0;
          totalUpdated += cursorResult.updated || 0;
          totalWouldChange += cursorResult.wouldChange || 0;
          totalFailed += cursorResult.failed || 0;
          batches += 1;
          cursor = cursorResult.next;
          // `failed` is cumulative across batches, not just the last one: a clean
          // final batch must not make earlier rejected rows look successful.
          job.result = { ...cursorResult, scanned: totalScanned, updated: totalUpdated, would_change: totalWouldChange, changed: totalUpdated, failed: totalFailed, batches, accounts: scopes.length };
        } while (!cursorResult.complete && !isCancelled());
        if (isCancelled()) break;
      }
      if (!cursorResult) job.result = { scanned: 0, updated: 0, would_change: 0, changed: 0, batches: 0, accounts: 0, complete: true, dryRun };
      if (isCancelled()) return;
      job.status = 'complete';
      await recordConversationRebuildAudit({ userId, jobId, action: 'completed', details: { accountId, dryRun, result: job.result } });
    } catch (caught) {
      const error = toAppError(caught);
      job.error = error.message;
      job.status = 'failed';
      await recordConversationRebuildAudit({ userId, jobId, action: 'failed', details: { accountId, dryRun, error: error.message } }).catch(() => {});
    }
  };
  // Chain instead of running immediately: one job per process, in start order.
  activeJob = activeJob.then(run, run);
  return { jobId, status: 'queued' as const };
}

export function getConversationRebuildJob({ userId, jobId }: { userId: string | undefined; jobId: string | string[] }) {
  const job = jobs.get(Array.isArray(jobId) ? jobId[0] : jobId);
  if (!job || job.userId !== userId) return null;
  // A running job stays visible regardless of age; only a finished one expires.
  if (isTerminal(job) && Date.now() - job.createdAt > JOB_TTL_MS) return null;
  return { jobId: job.jobId, status: job.status, result: job.result, error: job.error };
}

export async function recordConversationRebuildAudit({ userId, jobId, action, details = {} }: { userId: string | undefined; jobId: string; action: string; details?: Record<string, unknown> }) {
  await query('INSERT INTO conversation_rebuild_audit (user_id, job_id, action, details) VALUES ($1,$2,$3,$4::jsonb)', [userId, jobId, action, JSON.stringify(details)]);
}
