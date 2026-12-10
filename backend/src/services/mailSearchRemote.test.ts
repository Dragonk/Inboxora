import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const graph = vi.hoisted(() => vi.fn());
const gmail = vi.hoisted(() => vi.fn());
const dbQuery = vi.hoisted(() => vi.fn());

vi.mock('./db.js', () => ({ query: dbQuery }));
vi.mock('./providerSwitches.js', () => ({ providerIntegrationsEnabled: () => true }));
vi.mock('./providers/microsoft/graphMailSearch.js', () => ({ ingestGraphMailSearch: graph }));
vi.mock('./providers/google/gmailMailSearch.js', () => ({ ingestGmailMailSearch: gmail }));
vi.mock('./mailSearchRemoteQuery.js', () => ({ graphSearchQuery: (value: string) => value }));

import { remoteSearchFolders, resetRemoteSearchState, searchRemoteAccount, waitForRemoteSearch } from './mailSearchRemote.js';

const ACCOUNT = { id: 'account-1', user_id: 'user-1', mail_transport: 'microsoft_graph', provider_connection_id: 'connection-1' };
const INPUT = { query: 'invoice', folders: null, maxResults: 10 };
const graphResult = (rowIds: string[], truncated = false) => ({
  accountId: 'account-1', hits: rowIds.length, created: 0, updated: 0, skipped: 0, unresolvedFolders: 0, rowIds, truncated,
});

beforeEach(() => {
  resetRemoteSearchState();
  graph.mockReset();
  gmail.mockReset();
  dbQuery.mockReset();
});
afterEach(() => vi.useRealTimers());

describe('shared provider search coordinator', () => {
  it('reuses one ordered id list for a larger page when the provider answer was complete', async () => {
    graph.mockResolvedValue(graphResult(['m2', 'm1']));

    expect((await searchRemoteAccount(ACCOUNT, INPUT)).rowIds).toEqual(['m2', 'm1']);
    expect((await searchRemoteAccount(ACCOUNT, { ...INPUT, maxResults: 500 })).rowIds).toEqual(['m2', 'm1']);
    // maxResults is not part of the cache key: pagination does not restart the search.
    expect(graph).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent requests for the same query onto one provider call', async () => {
    let finish!: (value: ReturnType<typeof graphResult>) => void;
    graph.mockImplementation(() => new Promise(resolve => { finish = resolve; }));

    const first = searchRemoteAccount(ACCOUNT, INPUT);
    const second = searchRemoteAccount(ACCOUNT, { ...INPUT, maxResults: 100 });
    finish(graphResult(['m1']));

    expect((await first).rowIds).toEqual(['m1']);
    // The wider request chains after the narrower run instead of racing it.
    expect((await second).rowIds).toEqual(['m1']);
    expect(graph).toHaveBeenCalledTimes(1);
  });

  it('keeps working after the request deadline and serves the result to the next request', async () => {
    vi.useFakeTimers();
    let finish!: (value: ReturnType<typeof graphResult>) => void;
    graph.mockImplementation(() => new Promise(resolve => { finish = resolve; }));

    const bounded = waitForRemoteSearch(() => searchRemoteAccount(ACCOUNT, INPUT), Date.now() + 300);
    await vi.advanceTimersByTimeAsync(300);
    expect(await bounded).toMatchObject({ rowIds: [], pending: true, retryable: true });

    finish(graphResult(['late-match']));
    await vi.advanceTimersByTimeAsync(0);

    expect((await searchRemoteAccount(ACCOUNT, INPUT)).rowIds).toEqual(['late-match']);
    expect(graph).toHaveBeenCalledTimes(1);
  });

  it('starts a wider run when the previous answer was truncated', async () => {
    graph.mockResolvedValueOnce(graphResult(['m1'], true)).mockResolvedValueOnce(graphResult(['m1', 'm2'], false));

    await searchRemoteAccount(ACCOUNT, INPUT);
    expect((await searchRemoteAccount(ACCOUNT, { ...INPUT, maxResults: 200 })).rowIds).toEqual(['m1', 'm2']);
    expect(graph).toHaveBeenCalledTimes(2);
  });
});

describe('folder resolution cache', () => {
  it('reads the folder list once per account across searches', async () => {
    dbQuery.mockResolvedValue({ rows: [{ path: 'INBOX' }, { path: 'Sent' }] });

    await remoteSearchFolders('account-1', 'inbox', true, null);
    await remoteSearchFolders('account-1', 'sent', true, null);
    await remoteSearchFolders('account-1', null, false, [{ accountId: 'account-1', path: 'Sent' }]);

    expect(dbQuery).toHaveBeenCalledTimes(1);
    expect(dbQuery).toHaveBeenCalledWith(expect.stringContaining('FROM folders'), ['account-1']);
  });

  it('does not query folders when there is neither a scope nor a restriction', async () => {
    expect(await remoteSearchFolders('account-1', null, false, null)).toBeNull();
    expect(dbQuery).not.toHaveBeenCalled();
  });
});
