// Baseline dedupe (audit C1, first slice) without PostgreSQL: the Gmail API is a
// fake listing/thread pair, the durable seen set is in memory, and the real page
// runner decides what to fetch. The scenarios are the ones the durable query
// exists for: a thread shared by two labels and All Mail, a budget that duplicates
// used to exhaust, and a thread only partially seen.

import { describe, expect, it } from 'vitest';
import { gmailBaselinePageThreads, gmailBaselineThreadAlreadySeen, runGmailBaselinePage } from './gmailMailSync.js';
import type { GmailMessageListEntry, GmailThread } from './gmailMail.js';

/** The shape a thread GET returns: every message of the thread. */
function thread(threadId: string, messageIds: string[]): GmailThread {
  return { id: threadId, messages: messageIds.map(id => ({ id, threadId })) };
}

/** The Gmail API boundary: list entries in, one counted thread fetch each. */
function fakeGmailApi(threadsById: ReadonlyMap<string, GmailThread>) {
  const fetched: string[] = [];
  const fetchThread = async (threadId: string): Promise<GmailThread | null> => {
    fetched.push(threadId);
    return threadsById.get(threadId) ?? null;
  };
  return { fetched, fetchThread };
}

/**
 * The durable parts of the run: `gmail_baseline_seen` starts empty, the bounded
 * lookup answers only from it per page, and applying a thread records exactly the
 * message ids the thread GET returned (as `recordGmailBaselineSeen` does).
 */
function baselineStore() {
  const seen = new Set<string>();
  const queriedIds: string[][] = [];
  const applied: string[] = [];
  return {
    seen,
    queriedIds,
    applied,
    loadSeenProviderMessageIds: async (providerMessageIds: readonly string[]): Promise<ReadonlySet<string>> => {
      queriedIds.push([...providerMessageIds]);
      return new Set(providerMessageIds.filter(id => seen.has(id)));
    },
    applyThread: async (fetched: GmailThread): Promise<void> => {
      applied.push(fetched.id);
      for (const message of fetched.messages ?? []) if (message.id) seen.add(message.id);
    },
  };
}

const entry = (id: string | null, threadId: string | null): GmailMessageListEntry => ({ id, threadId });

describe('Gmail baseline page dedupe', () => {
  it('fetches a thread once when two labels and All Mail all list it', async () => {
    const api = fakeGmailApi(new Map([['t1', thread('t1', ['m1'])]]));
    const store = baselineStore();
    const pages: GmailMessageListEntry[][] = [
      [entry('m1', 't1')], // INBOX
      [entry('m1', 't1')], // Work
      [entry('m1', 't1')], // All Mail
    ];

    let budget = 10;
    for (const messages of pages) {
      const outcome = await runGmailBaselinePage({
        messages,
        // The per-page set is reset between pages, exactly as runBaseline does.
        processedThreadIds: new Set<string>(),
        budget,
        ...store,
        fetchThread: api.fetchThread,
      });
      expect(outcome.pageComplete).toBe(true);
      budget = outcome.budget;
    }

    expect(api.fetched).toEqual(['t1']);
    expect(store.applied).toEqual(['t1']);
    // One bounded query per page, carrying only that page's message ids.
    expect(store.queriedIds).toEqual([['m1'], ['m1'], ['m1']]);
  });

  it('spends the budget only on fetches, so duplicates no longer starve unique threads', async () => {
    const api = fakeGmailApi(new Map([
      ['t1', thread('t1', ['m1'])],
      ['t2', thread('t2', ['m2'])],
      ['t3', thread('t3', ['m3'])],
    ]));
    const store = baselineStore();

    // First label: two unique threads consume two of the three units.
    const first = await runGmailBaselinePage({
      messages: [entry('m1', 't1'), entry('m2', 't2')],
      processedThreadIds: new Set<string>(),
      budget: 3,
      ...store,
      fetchThread: api.fetchThread,
    });
    expect(first).toEqual({ budget: 1, pageComplete: true });

    // Second label repeats both threads and adds a third. The repeated ones are
    // skipped for free, so the last unit reaches t3 instead of being burned on t1.
    const second = await runGmailBaselinePage({
      messages: [entry('m1', 't1'), entry('m2', 't2'), entry('m3', 't3')],
      processedThreadIds: new Set<string>(),
      budget: first.budget,
      ...store,
      fetchThread: api.fetchThread,
    });
    expect(second).toEqual({ budget: 0, pageComplete: true });
    expect(api.fetched).toEqual(['t1', 't2', 't3']);
  });

  it('still fetches a thread when only some of its listed messages were seen', async () => {
    const api = fakeGmailApi(new Map([['t1', thread('t1', ['m1', 'm2'])]]));
    const store = baselineStore();
    store.seen.add('m1');

    const outcome = await runGmailBaselinePage({
      messages: [entry('m1', 't1'), entry('m2', 't1')],
      processedThreadIds: new Set<string>(),
      budget: 5,
      ...store,
      fetchThread: api.fetchThread,
    });

    expect(outcome).toEqual({ budget: 4, pageComplete: true });
    expect(api.fetched).toEqual(['t1']);
  });

  it('skips a fully seen thread without spending budget', async () => {
    const api = fakeGmailApi(new Map([['t1', thread('t1', ['m1'])]]));
    const store = baselineStore();
    store.seen.add('m1');

    const outcome = await runGmailBaselinePage({
      messages: [entry('m1', 't1')],
      processedThreadIds: new Set<string>(),
      budget: 0,
      ...store,
      fetchThread: api.fetchThread,
    });

    expect(outcome).toEqual({ budget: 0, pageComplete: true });
    expect(api.fetched).toEqual([]);
  });

  it('does not prove a thread seen when the page omitted one message id', () => {
    const [threadEntry] = gmailBaselinePageThreads([entry('m1', 't1'), entry(null, 't1')]);
    expect(threadEntry).toEqual({ threadId: 't1', messageIds: ['m1'], identified: false });
    expect(gmailBaselineThreadAlreadySeen(threadEntry!, new Set(['m1']))).toBe(false);
  });
});
