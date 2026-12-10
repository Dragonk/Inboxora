// History-delta resume (audit C4/C5) without PostgreSQL: the checkpoint shape,
// the retry policy and the per-page apply order are exercised with fakes, so a
// regression in "checkpoint only after the deletions" or "never skip a failing
// thread" fails here without needing a mailbox or a database.

import { describe, expect, it } from 'vitest';
import {
  applyGmailHistoryPage,
  isRetryableGmailError,
  parseGmailHistoryCheckpoint,
  retryGmailRequest,
} from './gmailMailSync.js';
import type { GmailThreadApplyTotals } from './gmailMailSync.js';
import { GoogleApiError } from './googleApiClient.js';
import type { GmailThread } from './gmailMail.js';

function googleError(status: number, code: ConstructorParameters<typeof GoogleApiError>[0]['code'], retryAfterSeconds?: number): GoogleApiError {
  return new GoogleApiError({
    code,
    message: `Google API returned ${status}`,
    status,
    retryable: status === 429 || status >= 500,
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
  });
}

function thread(threadId: string, messageIds: string[]): GmailThread {
  return { id: threadId, messages: messageIds.map(id => ({ id, threadId })) };
}

function totals(threadId: string): GmailThreadApplyTotals {
  return { created: 1, updated: 0, deleted: 0, skipped: 0, rowIds: [`row-${threadId}`], insertedRowIds: [`row-${threadId}`] };
}

describe('Gmail history checkpoint', () => {
  it('round-trips the resume position and the parked failure', () => {
    const raw = JSON.stringify({
      kind: 'history',
      startHistoryId: '1000',
      pageToken: 'page-2',
      nextHistoryId: '1002',
      appliedThreadIds: ['t1', 't2'],
      failedThreadId: 't3',
      forceBaseline: true,
    });
    expect(parseGmailHistoryCheckpoint(raw)).toEqual({
      kind: 'history',
      startHistoryId: '1000',
      pageToken: 'page-2',
      nextHistoryId: '1002',
      appliedThreadIds: ['t1', 't2'],
      failedThreadId: 't3',
      forceBaseline: true,
    });
  });

  it('defaults a checkpoint without optional fields to a resumable one', () => {
    expect(parseGmailHistoryCheckpoint(JSON.stringify({ kind: 'history', startHistoryId: '1000' }))).toEqual({
      kind: 'history',
      startHistoryId: '1000',
      pageToken: null,
      nextHistoryId: null,
      appliedThreadIds: [],
      failedThreadId: null,
      forceBaseline: false,
    });
  });

  it('does not mistake a baseline checkpoint for a history one', () => {
    expect(parseGmailHistoryCheckpoint(JSON.stringify({
      targetId: 'label:INBOX', pageToken: null, startHistoryId: '1000', baselineRunId: 'run-1', processedThreadIds: [],
    }))).toBeNull();
    expect(parseGmailHistoryCheckpoint('not json')).toBeNull();
    expect(parseGmailHistoryCheckpoint(null)).toBeNull();
  });
});

describe('Gmail retry policy', () => {
  it('retries a transient Google error with exponential backoff and jitter', async () => {
    const sleeps: number[] = [];
    const delays: number[] = [];
    let calls = 0;
    const result = await retryGmailRequest(async () => {
      calls += 1;
      if (calls < 3) throw googleError(429, 'RATE_LIMITED');
      return 'ok';
    }, {
      attempts: 4,
      baseDelayMs: 100,
      random: () => 0.5,
      sleep: async ms => { sleeps.push(ms); },
      onRetry: (_error, _retry, delayMs) => delays.push(delayMs),
    });

    expect(result).toBe('ok');
    expect(calls).toBe(3);
    // 100ms then 200ms exponential, half fixed and half jittered at 0.5.
    expect(delays).toEqual([75, 150]);
    expect(sleeps).toEqual([75, 150]);
  });

  it('honours a Retry-After hint larger than the exponential delay', async () => {
    const delays: number[] = [];
    let calls = 0;
    await retryGmailRequest(async () => {
      calls += 1;
      if (calls === 1) throw googleError(429, 'RATE_LIMITED', 5);
      return 'ok';
    }, {
      attempts: 3,
      baseDelayMs: 100,
      random: () => 0.5,
      sleep: async () => {},
      onRetry: (_error, _retry, delayMs) => delays.push(delayMs),
    });
    expect(delays).toEqual([3750]);
  });

  it('gives up after the configured attempts', async () => {
    let calls = 0;
    await expect(retryGmailRequest(async () => {
      calls += 1;
      throw googleError(503, 'UPSTREAM_UNAVAILABLE');
    }, { attempts: 3, baseDelayMs: 1, sleep: async () => {} })).rejects.toMatchObject({ status: 503 });
    expect(calls).toBe(3);
  });

  it('does not retry an answer that will not change', async () => {
    let calls = 0;
    await expect(retryGmailRequest(async () => {
      calls += 1;
      throw googleError(404, 'RESOURCE_NOT_FOUND');
    }, { attempts: 4, sleep: async () => {} })).rejects.toMatchObject({ status: 404 });
    expect(calls).toBe(1);
    expect(isRetryableGmailError(googleError(404, 'RESOURCE_NOT_FOUND'))).toBe(false);
    expect(isRetryableGmailError(googleError(500, 'UPSTREAM_UNAVAILABLE'))).toBe(true);
  });
});

describe('Gmail history page apply', () => {
  it('applies threads and deletions, then writes the checkpoint', async () => {
    const events: string[] = [];
    let checkpoint: Parameters<Parameters<typeof applyGmailHistoryPage>[0]['writeCheckpoint']>[0] | null = null;

    const result = await applyGmailHistoryPage({
      pageThreadIds: ['t1'],
      threads: [thread('t1', ['m1'])],
      deletedMessageIds: ['gone-1'],
      appliedThreadIds: [],
      applyThread: async applied => {
        events.push(`apply:${applied.id}`);
        return totals(applied.id);
      },
      deleteMessages: async ids => {
        events.push(`delete:${ids.join(',')}`);
        return ids.length;
      },
      writeCheckpoint: async outcome => {
        events.push('checkpoint');
        checkpoint = outcome;
      },
    });

    expect(events).toEqual(['apply:t1', 'delete:gone-1', 'checkpoint']);
    expect(checkpoint).toEqual({ appliedThreadIds: ['t1'], failure: null, pageSettled: true });
    expect(result).toMatchObject({ created: 1, deleted: 1, pageSettled: true, failure: null });
  });

  it('keeps the threads already applied when one thread fails, and never advances past it', async () => {
    const events: string[] = [];
    let checkpoint: Parameters<Parameters<typeof applyGmailHistoryPage>[0]['writeCheckpoint']>[0] | null = null;

    const result = await applyGmailHistoryPage({
      pageThreadIds: ['t1', 't2'],
      threads: [thread('t1', ['m1']), thread('t2', ['m2'])],
      deletedMessageIds: ['gone-1'],
      appliedThreadIds: [],
      applyThread: async applied => {
        events.push(`apply:${applied.id}`);
        if (applied.id === 't2') throw googleError(400, 'INTERNAL_ERROR');
        return totals(applied.id);
      },
      deleteMessages: async ids => {
        events.push(`delete:${ids.join(',')}`);
        return ids.length;
      },
      writeCheckpoint: async outcome => {
        events.push('checkpoint');
        checkpoint = outcome;
      },
    });

    expect(events).toEqual(['apply:t1', 'apply:t2', 'checkpoint']);
    expect(checkpoint).toMatchObject({
      appliedThreadIds: ['t1'],
      failure: { threadId: 't2', code: 'INTERNAL_ERROR' },
      pageSettled: false,
    });
    expect(result.rowIds).toEqual(['row-t1']);
    expect(result.deleted).toBe(0);
  });

  it('does not apply a page’s deletions until every thread the page named is settled', async () => {
    let deletions = 0;
    let checkpoint: Parameters<Parameters<typeof applyGmailHistoryPage>[0]['writeCheckpoint']>[0] | null = null;

    await applyGmailHistoryPage({
      // t2 was not fetched (budget): the page is not settled even though t1 applied.
      pageThreadIds: ['t1', 't2'],
      threads: [thread('t1', ['m1'])],
      deletedMessageIds: ['gone-1'],
      appliedThreadIds: [],
      applyThread: async applied => totals(applied.id),
      deleteMessages: async ids => { deletions = ids.length; return deletions; },
      writeCheckpoint: async outcome => { checkpoint = outcome; },
    });

    expect(deletions).toBe(0);
    expect(checkpoint).toMatchObject({ appliedThreadIds: ['t1'], pageSettled: false, failure: null });
  });

  it('records a thread that could not be fetched instead of skipping it', async () => {
    let checkpoint: Parameters<Parameters<typeof applyGmailHistoryPage>[0]['writeCheckpoint']>[0] | null = null;

    await applyGmailHistoryPage({
      pageThreadIds: ['t1'],
      threads: [],
      deletedMessageIds: [],
      appliedThreadIds: [],
      fetchFailure: { threadId: 't1', code: 'UPSTREAM_UNAVAILABLE' },
      applyThread: async applied => totals(applied.id),
      deleteMessages: async () => 0,
      writeCheckpoint: async outcome => { checkpoint = outcome; },
    });

    expect(checkpoint).toMatchObject({ failure: { threadId: 't1', code: 'UPSTREAM_UNAVAILABLE' }, pageSettled: false });
  });
});
