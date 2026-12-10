import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fetchMailFolderDeltaPage,
  fetchMailFolderSnapshot,
  fetchMailFolders,
  fetchGraphMessageLocation,
  fetchMessagesDeltaPage,
  fetchWellKnownFolderIds,
  graphFolderPathMap,
  localFolderForGraphFolder,
  localMessageForGraphMessage,
  providerUidForGraphMessage,
} from './graphMail.js';
import type { GraphMailFolder } from './graphMail.js';

const tokenMock = vi.hoisted(() => vi.fn(async () => ({
  accessToken: 'graph-token-1', expiresAt: new Date(Date.now() + 3600_000), generation: 1, refreshed: false, scopes: [],
})));

vi.mock('../../providerTokenService.js', () => ({ getMicrosoftAccessToken: tokenMock }));
vi.mock('../../providerAuthService.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../providerAuthService.js')>()),
  microsoftConfigFromEnv: () => ({ clientId: 'client-1', clientSecret: 'secret-1', redirectUri: 'https://x/cb', tenantId: 'common' }),
}));

const OPTIONS = { userId: 'user-1', connectionId: 'connection-1' };

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

afterEach(() => {
  vi.unstubAllGlobals();
  tokenMock.mockClear();
});

describe('mapping a Graph folder onto the local folder model', () => {
  it('gives a well-known folder its canonical local path and special use', () => {
    // The role comes from the id the alias resolved to, never from the display name: v1.0 does not return a
    // `wellKnownName` property at all (GRAPH-01).
    const inbox = localFolderForGraphFolder({ id: 'AAA', displayName: 'Skrzynka odbiorcza' }, null, 'inbox');
    expect(inbox).toMatchObject({ path: 'INBOX', name: 'Skrzynka odbiorcza', specialUse: '\\Inbox' });

    expect(localFolderForGraphFolder({ id: 'B', displayName: 'Deleted Items' }, null, 'deleteditems').path).toBe('Trash');
    expect(localFolderForGraphFolder({ id: 'C', displayName: 'Junk Email' }, null, 'junkemail')).toMatchObject({ path: 'Spam', specialUse: '\\Junk' });
    expect(localFolderForGraphFolder({ id: 'D', displayName: 'Sent Items' }, null, 'sentitems').specialUse).toBe('\\Sent');
    expect(localFolderForGraphFolder({ id: 'E', displayName: 'Drafts' }, null, 'drafts').specialUse).toBe('\\Drafts');
    expect(localFolderForGraphFolder({ id: 'F', displayName: 'Archive' }, null, 'archive').specialUse).toBe('\\Archive');
  });

  it('keeps the canonical path when a well-known folder is renamed', () => {
    // This is why the well-known role is read separately from the display name: the
    // application compares `folder` to INBOX, and a renamed Inbox must keep working.
    const renamed = localFolderForGraphFolder({ id: 'AAA', displayName: 'Poczta' }, null, 'inbox');
    expect(renamed.path).toBe('INBOX');
    expect(renamed.name).toBe('Poczta');
  });

  it('derives a nested path for an ordinary folder and leaves special use empty', () => {
    expect(localFolderForGraphFolder({ id: 'X', displayName: 'Projects' }, 'Work')).toMatchObject({
      path: 'Work/Projects', name: 'Projects', specialUse: null, delimiter: '/',
    });
  });

  it('carries the provider counts and clamps a negative or absent one', () => {
    expect(localFolderForGraphFolder({ id: 'X', displayName: 'X', totalItemCount: 12, unreadItemCount: 3 }, null))
      .toMatchObject({ totalCount: 12, unreadCount: 3 });
    expect(localFolderForGraphFolder({ id: 'X', displayName: 'X', totalItemCount: -1 }, null)).toMatchObject({ totalCount: 0, unreadCount: 0 });
  });

  it('falls back to the id when a folder has no display name', () => {
    expect(localFolderForGraphFolder({ id: 'AAA', displayName: '   ' }, null).name).toBe('AAA');
  });
});

describe('mapping a whole folder tree', () => {
  const folders: GraphMailFolder[] = [
    { id: 'inbox', displayName: 'Inbox', childFolderCount: 1 },
    { id: 'work', displayName: 'Work', parentFolderId: 'inbox', childFolderCount: 1 },
    { id: 'projects', displayName: 'Projects', parentFolderId: 'work' },
    { id: 'sent', displayName: 'Sent Items' },
    { id: 'orphan', displayName: 'Orphan', parentFolderId: 'missing-parent' },
  ];
  const wellKnown = new Map([['inbox', 'inbox'], ['sent', 'sentitems']]);

  it('resolves parents before children, even when the listing is not ordered that way', () => {
    const mapped = graphFolderPathMap(folders, wellKnown);
    expect(mapped.get('projects')?.path).toBe('INBOX/Work/Projects');
    expect(mapped.get('work')?.path).toBe('INBOX/Work');
    expect(mapped.get('sent')?.path).toBe('Sent');
  });

  it('treats a folder whose parent is absent from the listing as a root', () => {
    expect(graphFolderPathMap(folders, wellKnown).get('orphan')?.path).toBe('Orphan');
  });

  it('breaks a parent cycle instead of recursing for ever', () => {
    const cyclic: GraphMailFolder[] = [
      { id: 'a', displayName: 'A', parentFolderId: 'b' },
      { id: 'b', displayName: 'B', parentFolderId: 'a' },
    ];
    const mapped = graphFolderPathMap(cyclic);
    expect(mapped.size).toBe(2);
    // The first folder visited closes the cycle, so it becomes the root and the
    // second nests under it. The exact shape is arbitrary but deterministic, which
    // is what matters: a malformed tree yields paths rather than a hang.
    expect(mapped.get('a')?.path).toBe('B/A');
    expect(mapped.get('b')?.path).toBe('B');
  });

  it('serves a repeated listing from the same stable path, so a sync is idempotent', () => {
    const first = graphFolderPathMap(folders).get('projects')?.path;
    const second = graphFolderPathMap(folders).get('projects')?.path;
    expect(second).toBe(first);
  });
});

describe('reading the folder tree from Graph', () => {
  it('walks the top level, follows @odata.nextLink and descends into childFolders', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(String(url));
      if (String(url).includes('/childFolders')) {
        return jsonResponse({ value: [{ id: 'inbox', displayName: 'Inbox', wellKnownName: 'inbox', childFolderCount: 0 }] });
      }
      if (String(url).includes('page=2')) {
        return jsonResponse({ value: [{ id: 'sent', displayName: 'Sent Items', wellKnownName: 'sentitems' }] });
      }
      return jsonResponse({
        value: [{ id: 'root', displayName: 'Root', childFolderCount: 1 }],
        '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders?page=2',
      });
    }));

    const folders = await fetchMailFolders(OPTIONS);
    expect(folders.map(folder => folder.id)).toEqual(['root', 'sent', 'inbox']);
    expect(urls.some(url => url.includes('select='))).toBe(true);
    expect(urls.some(url => url.includes('/me/mailFolders/root/childFolders'))).toBe(true);
  });

  it('stops at the folder budget rather than following an endless tree', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      value: [{ id: 'a', displayName: 'A' }, { id: 'b', displayName: 'B' }, { id: 'c', displayName: 'C' }],
    })));
    const folders = await fetchMailFolders(OPTIONS, { maxFolders: 2 });
    expect(folders).toHaveLength(2);
  });

  it('ignores a folder Graph returned without an id', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ value: [{ displayName: 'No id' }, { id: 'ok', displayName: 'OK' }] })));
    await expect(fetchMailFolders(OPTIONS)).resolves.toEqual([{ id: 'ok', displayName: 'OK' }]);
  });

  it('reports a snapshot cut short by the folder budget as incomplete', async () => {
    // GRAPH-06: a prefix must never be treated as "these are all the folders", because the caller retracts the
    // links of the folders a complete snapshot does not list.
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      value: [{ id: 'a', displayName: 'A' }, { id: 'b', displayName: 'B' }, { id: 'c', displayName: 'C' }],
    })));
    const snapshot = await fetchMailFolderSnapshot(OPTIONS, { maxFolders: 2 });
    expect(snapshot.folders).toHaveLength(2);
    expect(snapshot.complete).toBe(false);
  });

  it('reports a full walk as complete', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ value: [{ id: 'a', displayName: 'A' }] })));
    const snapshot = await fetchMailFolderSnapshot(OPTIONS);
    expect(snapshot.folders).toHaveLength(1);
    expect(snapshot.complete).toBe(true);
  });

  it('never selects the beta-only wellKnownName property from the v1.0 endpoint', async () => {
    // GRAPH-01: `wellKnownName` is a beta `mailFolder` property. Asking the v1.0 endpoint for it is a contract
    // violation that can fail the entire listing, which is what stopped Microsoft mail from syncing at all.
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(String(url));
      return jsonResponse({ value: [] });
    }));
    await fetchMailFolders(OPTIONS);
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.every(url => !url.includes('wellKnownName'))).toBe(true);
  });
});

describe('resolving well-known folder aliases to real ids', () => {
  const batchRequests = (init?: RequestInit) =>
    (JSON.parse(String(init?.body)) as { requests: Array<{ id: string; url: string }> }).requests;
  const aliasOf = (url: string) => /\/me\/mailFolders\/([^/?]+)/.exec(url)?.[1] ?? '';

  it('resolves every alias through one v1.0 JSON batch and maps it to the returned id', async () => {
    const urls: string[] = [];
    const batches: Array<Array<{ id: string; url: string }>> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      urls.push(String(url));
      const requests = batchRequests(init);
      batches.push(requests);
      return jsonResponse({
        responses: requests.map(request => ({ id: request.id, status: 200, body: { id: `id-${aliasOf(request.url)}` } })),
      });
    }));
    const byId = await fetchWellKnownFolderIds(OPTIONS);
    expect(byId.get('id-inbox')).toBe('inbox');
    expect(byId.get('id-sentitems')).toBe('sentitems');
    expect(byId.get('id-deleteditems')).toBe('deleteditems');
    // One round trip for the whole role map, not eight.
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('/$batch');
    expect(batches[0]).toHaveLength(8);
    expect(batches[0]!.every(request => request.url.includes('/me/mailFolders/'))).toBe(true);
    // v1.0 accepts the alias in the path; it does not accept the property in `$select`.
    expect(batches[0]!.every(request => !request.url.includes('wellKnownName'))).toBe(true);
  });

  it('skips an alias this mailbox does not have, but rethrows any other failure', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => jsonResponse({
      responses: batchRequests(init).map(request =>
        aliasOf(request.url) === 'archive'
          ? { id: request.id, status: 404, body: { error: { code: 'ErrorItemNotFound', message: 'no archive' } } }
          : { id: request.id, status: 200, body: { id: `id-${aliasOf(request.url)}` } }),
    })));
    const byId = await fetchWellKnownFolderIds(OPTIONS);
    expect(byId.has('id-archive')).toBe(false);
    expect(byId.get('id-inbox')).toBe('inbox');

    // A 500 is not "this mailbox has no Inbox": an incomplete role map must not be treated as a complete one.
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => jsonResponse({
      responses: batchRequests(init).map(request => ({ id: request.id, status: 500, body: { error: { code: 'InternalServerError', message: 'boom' } } })),
    })));
    await expect(fetchWellKnownFolderIds(OPTIONS)).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
  });
});

describe('reading a folder delta page', () => {
  it('starts at the delta endpoint with selected fields and a page-size preference', async () => {
    const urls: string[] = [];
    const prefers: Array<string | null> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      urls.push(String(url));
      prefers.push(new Headers(init?.headers).get('prefer'));
      return jsonResponse({ value: [{ id: 'inbox' }], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/delta?$deltatoken=1' });
    }));
    const page = await fetchMailFolderDeltaPage(OPTIONS);
    expect(urls[0]).toContain('/me/mailFolders/delta');
    expect(urls[0]).toContain('select=');
    expect(prefers[0]).toContain('odata.maxpagesize=100');
    expect(page.folders).toEqual([{ id: 'inbox' }]);
    expect(page.deltaLink).toContain('$deltatoken=1');
  });

  it('follows the opaque continuation and the stored cursor as-is', async () => {
    const seen: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      seen.push(String(url));
      return jsonResponse({ value: [] });
    }));
    await fetchMailFolderDeltaPage(OPTIONS, { nextLink: 'https://graph.microsoft.com/v1.0/me/mailFolders/delta?$skiptoken=2' });
    await fetchMailFolderDeltaPage(OPTIONS, { deltaLink: 'https://graph.microsoft.com/v1.0/me/mailFolders/delta?$deltatoken=stored' });
    expect(seen).toEqual([
      'https://graph.microsoft.com/v1.0/me/mailFolders/delta?$skiptoken=2',
      'https://graph.microsoft.com/v1.0/me/mailFolders/delta?$deltatoken=stored',
    ]);
  });

  it('rejects a malformed delta page instead of treating it as an empty one', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ value: [{ displayName: 'no id' }] })));
    await expect(fetchMailFolderDeltaPage(OPTIONS)).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
  });
});

describe('projecting a Graph message onto the local row', () => {
  const message = {
    id: 'AAMkAD-graph-1',
    internetMessageId: '<abc@contoso.test>',
    conversationId: 'conv-1',
    subject: 'Quarterly plan',
    bodyPreview: 'Here is the plan…',
    receivedDateTime: '2026-03-04T09:15:00Z',
    isRead: true,
    isDraft: false,
    hasAttachments: true,
    flag: { flagStatus: 'flagged' },
    from: { emailAddress: { name: 'Ada Lovelace', address: 'ada@contoso.test' } },
    toRecipients: [{ emailAddress: { address: 'sam@contoso.test' } }, { emailAddress: { address: '' } }],
    ccRecipients: [{ emailAddress: { name: 'Grace', address: 'grace@contoso.test' } }],
    bccRecipients: [{ emailAddress: { address: 'hidden@contoso.test' } }],
    replyTo: [{ emailAddress: { address: 'replies@contoso.test' } }],
    changeKey: 'change-1',
  };

  it('maps the fields the local list reads', () => {
    const local = localMessageForGraphMessage(message);
    expect(local).toMatchObject({
      providerMessageId: 'AAMkAD-graph-1',
      // The RFC header is metadata, not identity.
      messageId: '<abc@contoso.test>',
      threadId: 'conv-1',
      subject: 'Quarterly plan',
      fromName: 'Ada Lovelace',
      fromEmail: 'ada@contoso.test',
      snippet: 'Here is the plan…',
      isRead: true,
      isStarred: true,
      hasAttachments: true,
      isDraft: false,
    });
    expect(local?.date?.toISOString()).toBe('2026-03-04T09:15:00.000Z');
    // A recipient without an address is dropped rather than stored as blank.
    expect(local?.toAddresses).toEqual([{ name: null, address: 'sam@contoso.test' }]);
    expect(local?.ccAddresses).toEqual([{ name: 'Grace', address: 'grace@contoso.test' }]);
    expect(local?.bccAddresses).toEqual([{ name: null, address: 'hidden@contoso.test' }]);
    expect(local?.replyTo).toEqual([{ name: null, address: 'replies@contoso.test' }]);
  });

  it('normalizes List-Unsubscribe headers without inventing absent metadata', () => {
    const local = localMessageForGraphMessage({
      ...message,
      internetMessageHeaders: [
        { name: 'List-Unsubscribe', value: ' <https://unsubscribe.example/token> ' },
        { name: 'LIST-UNSUBSCRIBE-POST', value: ' List-Unsubscribe=One-Click ' },
      ],
    });
    expect(local).toMatchObject({
      listUnsubscribe: '<https://unsubscribe.example/token>',
      listUnsubscribePost: 'List-Unsubscribe=One-Click',
      parsedHeadersComplete: true,
    });
    expect(localMessageForGraphMessage(message)).toMatchObject({
      listUnsubscribe: null, listUnsubscribePost: null, parsedHeadersComplete: false,
    });
  });

  it('treats anything other than a flagged status as unstarred', () => {
    expect(localMessageForGraphMessage({ ...message, flag: { flagStatus: 'notFlagged' } })?.isStarred).toBe(false);
    expect(localMessageForGraphMessage({ ...message, flag: null })?.isStarred).toBe(false);
  });

  it('falls back to the sent date when the received date is absent', () => {
    const local = localMessageForGraphMessage({ ...message, receivedDateTime: null, sentDateTime: '2026-03-01T08:00:00Z' });
    expect(local?.date?.toISOString()).toBe('2026-03-01T08:00:00.000Z');
  });

  it('returns null for a delta deletion entry and for a message with no id', () => {
    expect(localMessageForGraphMessage({ id: 'gone', '@removed': { reason: 'deleted' } })).toBeNull();
    expect(localMessageForGraphMessage({ id: '' })).toBeNull();
  });
});

describe('the compatibility uid a Graph message gets', () => {
  it('is stable for one id and different between ids', () => {
    const first = providerUidForGraphMessage('AAMkAD-graph-1');
    expect(providerUidForGraphMessage('AAMkAD-graph-1')).toBe(first);
    expect(providerUidForGraphMessage('AAMkAD-graph-2')).not.toBe(first);
  });

  it('is a positive 63-bit number, so it fits the BIGINT column', () => {
    const uid = providerUidForGraphMessage('AAMkAD-graph-1');
    expect(BigInt(uid) > 0n).toBe(true);
    expect(BigInt(uid) < (1n << 63n)).toBe(true);
  });

  it('offers a different number for the next attempt, for a collision', () => {
    expect(providerUidForGraphMessage('AAMkAD-graph-1', 1)).not.toBe(providerUidForGraphMessage('AAMkAD-graph-1'));
  });
});

describe('checking the current Graph message location', () => {
  it('returns the message id and parent folder for a successful lookup', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      jsonResponse({ id: 'message-1', parentFolderId: 'folder-1' }),
    ));

    await expect(fetchGraphMessageLocation(OPTIONS, 'message-1'))
      .resolves.toEqual({ id: 'message-1', parentFolderId: 'folder-1' });
  });

  it('returns null only for a real Graph 404', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(JSON.stringify({
        error: { code: 'ErrorItemNotFound', message: 'gone' },
      }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      }),
    ));

    await expect(fetchGraphMessageLocation(OPTIONS, 'message-1'))
      .resolves.toBeNull();
  });

  it('rejects a successful response that has no valid message id', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      jsonResponse({ parentFolderId: 'folder-1' }),
    ));

    await expect(fetchGraphMessageLocation(OPTIONS, 'message-1'))
      .rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
        status: 502,
      });
  });
});

describe('reading a message delta page', () => {
  it('asks the folder delta endpoint with selected fields and a page-size preference', async () => {
    const urls: string[] = [];
    const requestHeaders: Headers[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      urls.push(String(url));
      requestHeaders.push(new Headers(init?.headers));
      return jsonResponse({ value: [{ id: 'm1' }], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/delta?token=1' });
    }));

    const page = await fetchMessagesDeltaPage(OPTIONS, { folderId: 'graph-inbox' });
    expect(page.messages).toEqual([{ id: 'm1' }]);
    expect(page.deltaLink).toBe('https://graph.microsoft.com/v1.0/delta?token=1');
    expect(urls[0]).toContain('/me/mailFolders/graph-inbox/messages/delta');
    expect(urls[0]).toContain('select=');
    expect(urls[0]).not.toContain('$top=');
    expect(urls[0]).not.toContain('%24top=');
    expect(requestHeaders[0]?.get('prefer')).toContain('odata.maxpagesize=200');
  });

  it('follows opaque next and delta links and repeats the page-size preference', async () => {
    const seen: string[] = [];
    const prefers: Array<string | null> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      seen.push(String(url));
      prefers.push(new Headers(init?.headers).get('prefer'));
      return jsonResponse({ value: [] });
    }));

    await fetchMessagesDeltaPage(OPTIONS, { folderId: 'f', nextLink: 'https://graph.microsoft.com/v1.0/next?page=2' });
    await fetchMessagesDeltaPage(OPTIONS, { folderId: 'f', deltaLink: 'https://graph.microsoft.com/v1.0/delta?token=stored' });
    expect(seen).toEqual([
      'https://graph.microsoft.com/v1.0/next?page=2',
      'https://graph.microsoft.com/v1.0/delta?token=stored',
    ]);
    expect(prefers).toEqual([
      expect.stringContaining('odata.maxpagesize=200'),
      expect.stringContaining('odata.maxpagesize=200'),
    ]);
  });

  it('uses an injected page size only as a Prefer header', async () => {
    let seenUrl = '';
    let seenPrefer: string | null = null;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      seenUrl = String(url);
      seenPrefer = new Headers(init?.headers).get('prefer');
      return jsonResponse({ value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/delta?token=done' });
    }));

    await fetchMessagesDeltaPage(OPTIONS, { folderId: 'f', top: 17 });
    expect(seenUrl).not.toContain('$top=');
    expect(seenUrl).not.toContain('%24top=');
    expect(seenPrefer).toContain('odata.maxpagesize=17');
  });
});
