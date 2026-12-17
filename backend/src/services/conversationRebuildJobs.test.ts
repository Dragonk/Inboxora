import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./db.js', () => ({ query: vi.fn(async () => ({ rows: [] })) }));
vi.mock('./conversationRebuild.js', () => ({
  REBUILD_JOB_BATCH: 25,
  rebuildConversationCopies: vi.fn(),
}));

import { getConversationRebuildJob, startConversationRebuildJob } from './conversationRebuildJobs.js';
import { rebuildConversationCopies as __mock_rebuild } from './conversationRebuild.js';

const rebuild = vi.mocked(__mock_rebuild);

const batchResult = { scanned: 0, updated: 0, wouldChange: 0, changed: 0, failed: 0, complete: true, next: null, dryRun: true, batches: 1, totalScanned: 0, totalUpdated: 0 };

describe('conversation rebuild jobs', () => {
  beforeEach(() => {
    rebuild.mockReset();
    rebuild.mockResolvedValue(batchResult);
  });

  it('runs one job per process: a second job stays queued until the first finishes', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    rebuild.mockImplementationOnce(async () => { await gate; return batchResult; });

    const first = startConversationRebuildJob({ userId: 'u1', accountId: 'a1', dryRun: true });
    await vi.waitFor(() => expect(rebuild).toHaveBeenCalledTimes(1));
    const second = startConversationRebuildJob({ userId: 'u1', accountId: 'a1', dryRun: true });
    // The second job has not started while the first is running.
    expect(rebuild).toHaveBeenCalledTimes(1);
    expect(getConversationRebuildJob({ userId: 'u1', jobId: second.jobId })).toMatchObject({ status: 'queued' });

    release();
    await vi.waitFor(() => expect(getConversationRebuildJob({ userId: 'u1', jobId: first.jobId })?.status).toBe('complete'));
    await vi.waitFor(() => expect(getConversationRebuildJob({ userId: 'u1', jobId: second.jobId })?.status).toBe('complete'));
  });

  it('never evicts a running job from the status map', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    rebuild.mockImplementationOnce(async () => { await gate; return batchResult; });

    const running = startConversationRebuildJob({ userId: 'u1', accountId: 'a1', dryRun: true });
    await vi.waitFor(() => expect(rebuild).toHaveBeenCalledTimes(1));
    // Overflow the 100-entry map with queued jobs. Size-based eviction used to
    // delete the oldest entry, which was the running job.
    let last = running;
    for (let index = 0; index < 105; index++) last = startConversationRebuildJob({ userId: 'u1', accountId: 'a1', dryRun: true });
    expect(getConversationRebuildJob({ userId: 'u1', jobId: running.jobId })).toMatchObject({ status: 'running' });

    release();
    await vi.waitFor(() => expect(getConversationRebuildJob({ userId: 'u1', jobId: last.jobId })?.status).toBe('complete'));
  });

  it('does not report a running job as expired when it exceeds the TTL', async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    rebuild.mockImplementationOnce(async () => { await gate; return batchResult; });
    const running = startConversationRebuildJob({ userId: 'u1', accountId: 'a1', dryRun: true });
    await vi.waitFor(() => expect(rebuild).toHaveBeenCalledTimes(1));
    clock.mockReturnValue(now + 2 * 60 * 60 * 1000);
    expect(getConversationRebuildJob({ userId: 'u1', jobId: running.jobId })).toMatchObject({ status: 'running' });
    // Back to real time before the job finishes: only a finished job expires.
    clock.mockRestore();
    release();
    await vi.waitFor(() => expect(getConversationRebuildJob({ userId: 'u1', jobId: running.jobId })?.status).toBe('complete'));
  });
});
