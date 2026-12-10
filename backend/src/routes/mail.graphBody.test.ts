// The reading half of the Graph adapter, asserted at the route: a native message's
// body and attachments come from Microsoft Graph, the result is cached in the same
// columns the IMAP path uses, and an IMAP account is untouched.

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';

const sanitizer = vi.hoisted(() => ({ blockRemoteImages: vi.fn() }));
const parserStats = vi.hoisted(() => ({ written: 0 }));

// Count how much HTML the streaming plain-text extractor feeds to the parser. A
// bounded read must stop after a small prefix instead of parsing the whole body.
vi.mock('htmlparser2', async (importOriginal) => {
  const actual = await importOriginal<typeof import('htmlparser2')>();
  class CountingParser extends actual.Parser {
    write(chunk: string): void { parserStats.written += chunk.length; super.write(chunk); }
  }
  return { ...actual, Parser: CountingParser };
});

vi.mock('../services/emailSanitizer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/emailSanitizer.js')>();
  return {
    ...actual,
    blockRemoteImages: (html: string | null | undefined) => {
      sanitizer.blockRemoteImages(html);
      return actual.blockRemoteImages(html);
    },
  };
});

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  fetchGraphMessageBody: vi.fn(),
  fetchGraphMessageHeaders: vi.fn(),
  fetchGraphAttachments: vi.fn(),
  collectGraphInlineImages: vi.fn(),
  streamGraphAttachmentBytes: vi.fn(),
  noteUserActivity: vi.fn(),
  fetchMessageBody: vi.fn(),
  fetchAttachment: vi.fn(),
  immutableIdsEnabled: vi.fn(),
  scan: vi.fn(),
  ghost: vi.fn(),
}));

vi.mock('../services/db.js', () => ({ query: mocks.query, withTransaction: vi.fn() }));
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (req: { headers: Record<string, string>; session?: { userId?: string } }, _res: unknown, next: () => void) => { req.session = { userId: 'user-1' }; next(); },
}));
vi.mock('../index.js', () => ({
  imapManager: {
    noteUserActivity: mocks.noteUserActivity,
    fetchMessageBody: mocks.fetchMessageBody,
    fetchAttachment: mocks.fetchAttachment,
    broadcast: vi.fn(),
    setFlag: vi.fn(),
    _resolveFlagPush: vi.fn(),
    _enqueueFlagPush: vi.fn(),
    pluginFacade: {},
  },
}));
vi.mock('../services/providers/microsoft/graphPendingMessageRemovals.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/providers/microsoft/graphPendingMessageRemovals.js')>()),
  scheduleGraphGhostRemoval: mocks.ghost,
}));
vi.mock('../services/providers/microsoft/graphMessageIdType.js', () => ({
  immutableIdsEnabled: mocks.immutableIdsEnabled,
}));
vi.mock('../services/attachments/scan.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../services/attachments/scan.js')>();
  return { ...original, approveAttachmentFilePreview: mocks.scan };
});

vi.mock('../services/providerAuthService.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/providerAuthService.js')>()),
  microsoftConfigFromEnv: () => ({ clientId: 'client-1', clientSecret: 'secret-1', redirectUri: 'https://x/cb', tenantId: 'common' }),
  isMicrosoftConfigured: () => true,
}));
vi.mock('../services/providers/microsoft/graphMailBody.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/providers/microsoft/graphMailBody.js')>();
  return {
    ...actual,
    fetchGraphMessageBody: mocks.fetchGraphMessageBody,
    fetchGraphMessageHeaders: mocks.fetchGraphMessageHeaders,
    fetchGraphAttachments: mocks.fetchGraphAttachments,
    collectGraphInlineImages: mocks.collectGraphInlineImages,
    streamGraphAttachmentBytes: mocks.streamGraphAttachmentBytes,
  };
});

import express from 'express';
import mailRoutes, { hasHttpImgSources, resetBodyServeCachesForTests } from './mail.js';
import type { Server } from 'node:http';
import { listeningPort } from '../test/net.js';

const MESSAGE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ACCOUNT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

/** Compression method of each entry, read from the ZIP central directory. */
function zipCentralMethods(zip: Buffer): number[] {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) throw new Error('Not a zip');
  const count = zip.readUInt16LE(end + 10);
  let offset = zip.readUInt32LE(end + 16);
  const methods: number[] = [];
  for (let index = 0; index < count; index++) {
    if (zip.readUInt32LE(offset) !== 0x02014b50) throw new Error('Bad central directory');
    methods.push(zip.readUInt16LE(offset + 10));
    offset += 46 + zip.readUInt16LE(offset + 28) + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
  }
  return methods;
}

function messageRow(overrides: Record<string, unknown> = {}) {
  return {
    id: MESSAGE_ID,
    account_id: ACCOUNT_ID,
    uid: 42,
    folder: 'INBOX',
    provider_message_id: 'AAMkAD-1',
    message_id: null,
    is_read: false,
    is_starred: false,
    attachments: JSON.stringify([{ part: 'att-1', filename: 'plan.pdf', type: 'application/pdf', size: 11 }]),
    body_html: null,
    body_text: null,
    ...overrides,
  };
}

let server: Server;
let base = '';

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/mail', mailRoutes);
  await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
  base = `http://127.0.0.1:${listeningPort(server)}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  sanitizer.blockRemoteImages.mockReset();
  parserStats.written = 0;
  resetBodyServeCachesForTests();
  mocks.query.mockResolvedValue({ rows: [], rowCount: 0 });
  mocks.immutableIdsEnabled.mockResolvedValue(true);
  mocks.ghost.mockReset();
  mocks.collectGraphInlineImages.mockResolvedValue([]);
});

describe('a Graph message body is read from the provider and cached', () => {
  it('fetches, sanitises, caches and returns the HTML with its attachments', async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [messageRow()], rowCount: 1 })                       // message lookup
      .mockResolvedValueOnce({ rows: [{ id: ACCOUNT_ID, user_id: 'user-1', mail_transport: 'microsoft_graph', provider_connection_id: 'connection-1' }], rowCount: 1 }); // account lookup
    mocks.fetchGraphMessageBody.mockResolvedValue({ contentType: 'html', content: '<p>Quarterly <b>plan</b></p>' });
    mocks.fetchGraphAttachments.mockResolvedValue([
      { id: 'att-1', name: 'plan.pdf', contentType: 'application/pdf', size: 11 },
      { id: 'inline-1', name: 'logo.png', contentType: 'image/png', isInline: true, contentId: 'logo@x' },
    ]);

    const response = await fetch(`${base}/api/mail/messages/${MESSAGE_ID}/body`);
    expect(response.status).toBe(200);
    const payload = await response.json() as { html: string; attachments: Array<{ part: string }> };
    expect(payload.html).toContain('Quarterly');
    expect(payload.html).not.toContain('<script');
    // The inline image is not offered as a file to download.
    expect(payload.attachments.map(attachment => attachment.part)).toEqual(['att-1']);
    expect(mocks.fetchGraphMessageBody.mock.calls[0][0]).toMatchObject({ immutableIds: true });
    expect(mocks.fetchGraphAttachments.mock.calls[0][0]).toMatchObject({ immutableIds: true });

    // The body is cached in the same columns the IMAP path writes.
    const cache = mocks.query.mock.calls.find(([sql]) => String(sql).includes('SET body_html = $1'));
    expect(cache).toBeDefined();
    expect(String(cache?.[1]?.[0])).toContain('Quarterly');
    expect(JSON.parse(String(cache?.[1]?.[2]))).toHaveLength(1);
    expect(cache?.[1]?.[5]).toBe(true);
    expect(mocks.noteUserActivity).not.toHaveBeenCalled();
  });

  it('passes immutable IDs when fetching Graph headers', async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [messageRow()], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: ACCOUNT_ID, user_id: 'user-1', mail_transport: 'microsoft_graph', provider_connection_id: 'connection-1' }], rowCount: 1 });
    mocks.fetchGraphMessageHeaders.mockResolvedValue('X-Test: yes\\r\\n');

    const response = await fetch(`${base}/api/mail/messages/${MESSAGE_ID}/headers`);
    expect(response.status).toBe(200);
    expect(mocks.fetchGraphMessageHeaders).toHaveBeenCalledWith(expect.objectContaining({ immutableIds: true }), 'AAMkAD-1');
  });

  it('returns a fetched Graph body when attachment metadata fails, without caching an empty list', async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [messageRow()], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: ACCOUNT_ID, user_id: 'user-1', mail_transport: 'microsoft_graph', provider_connection_id: 'connection-1' }], rowCount: 1 });
    const { GraphApiError } = await import('../services/providers/microsoft/graphApiClient.js');
    mocks.fetchGraphMessageBody.mockResolvedValue({ contentType: 'text', content: 'available body' });
    mocks.fetchGraphAttachments.mockRejectedValue(new GraphApiError({ code: 'RATE_LIMITED', message: 'slow down', status: 429, retryable: true }));

    const response = await fetch(`${base}/api/mail/messages/${MESSAGE_ID}/body`);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      text: 'available body', attachments: [expect.objectContaining({ part: 'att-1', filename: 'plan.pdf' })], attachmentsIncomplete: true,
      attachmentError: { code: 'RATE_LIMITED', retryable: true },
    });
    const cache = mocks.query.mock.calls.find(([sql]) => String(sql).includes('SET body_html = $1'));
    expect(cache?.[1]?.[2]).toBeNull();
    // A later read must fetch attachment metadata again rather than treating this
    // body-only cache as proof that the message has no attachments.
    expect(cache?.[1]?.[5]).toBe(false);
    expect(mocks.fetchMessageBody).not.toHaveBeenCalled();
  });

  it('re-fetches attachment metadata on a later open when cached Graph body is incomplete', async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [messageRow({ body_text: 'cached body', mail_transport: 'microsoft_graph', graph_attachment_metadata_complete: false })], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: ACCOUNT_ID, user_id: 'user-1', mail_transport: 'microsoft_graph', provider_connection_id: 'connection-1' }], rowCount: 1 });
    mocks.fetchGraphMessageBody.mockResolvedValue({ contentType: 'text', content: 'fresh body' });
    mocks.fetchGraphAttachments.mockResolvedValue([{ id: 'att-2', name: 'later.pdf', contentType: 'application/pdf', size: 12 }]);

    const response = await fetch(`${base}/api/mail/messages/${MESSAGE_ID}/body`);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ text: 'fresh body', attachmentsIncomplete: false });
    expect(mocks.fetchGraphAttachments).toHaveBeenCalledTimes(1);
    const cache = mocks.query.mock.calls.find(([sql]) => String(sql).includes('graph_attachment_metadata_complete = CASE'));
    expect(cache?.[1]?.[5]).toBe(true);
  });

  it('reuses a complete prefetched Graph body but still loads attachment metadata on open', async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [messageRow({ body_text: 'warm body', mail_transport: 'microsoft_graph', graph_reader_body_complete: true, graph_attachment_metadata_complete: false })], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: ACCOUNT_ID, user_id: 'user-1', mail_transport: 'microsoft_graph', provider_connection_id: 'connection-1' }], rowCount: 1 });
    mocks.fetchGraphAttachments.mockResolvedValue([{ id: 'att-2', name: 'later.pdf', contentType: 'application/pdf', size: 12 }]);
    const response = await fetch(`${base}/api/mail/messages/${MESSAGE_ID}/body`);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ text: 'warm body', attachmentsIncomplete: false });
    expect(mocks.fetchGraphMessageBody).not.toHaveBeenCalled();
    expect(mocks.fetchGraphAttachments).toHaveBeenCalledTimes(1);
  });

  it('does not fall through to IMAP for a Graph account', async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [messageRow()], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: ACCOUNT_ID, user_id: 'user-1', mail_transport: 'microsoft_graph', provider_connection_id: 'connection-1' }], rowCount: 1 });
    mocks.fetchGraphMessageBody.mockResolvedValue({ contentType: 'text', content: 'plain body' });
    mocks.fetchGraphAttachments.mockResolvedValue([]);

    const response = await fetch(`${base}/api/mail/messages/${MESSAGE_ID}/body`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ text: 'plain body', html: null });
    expect(mocks.fetchMessageBody).not.toHaveBeenCalled();
    expect(mocks.noteUserActivity).not.toHaveBeenCalled();
  });

  it('leaves an IMAP account on the IMAP path', async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [messageRow({ provider_message_id: null })], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: ACCOUNT_ID, mail_transport: 'imap_smtp' }], rowCount: 1 });
    mocks.fetchMessageBody.mockResolvedValue({ html: '<p>from imap</p>', text: 'from imap', attachments: [] });

    const response = await fetch(`${base}/api/mail/messages/${MESSAGE_ID}/body`);
    expect(response.status).toBe(200);
    expect(mocks.fetchMessageBody).toHaveBeenCalled();
    expect(mocks.fetchGraphMessageBody).not.toHaveBeenCalled();
  });

  it('reports a missing message as gone rather than as a server error', async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [messageRow()], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: ACCOUNT_ID, user_id: 'user-1', mail_transport: 'microsoft_graph', provider_connection_id: 'connection-1' }], rowCount: 1 });
    const { GraphApiError } = await import('../services/providers/microsoft/graphApiClient.js');
    mocks.fetchGraphMessageBody.mockRejectedValue(new GraphApiError({ code: 'RESOURCE_NOT_FOUND', message: 'gone', status: 404 }));
    mocks.fetchGraphAttachments.mockResolvedValue([]);

    const response = await fetch(`${base}/api/mail/messages/${MESSAGE_ID}/body`);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
    // The provider just proved the message is gone, so the ghost row is handed
    // to the durable reconciliation instead of lingering unread forever.
    expect(mocks.ghost).toHaveBeenCalledWith({
      connectionId: 'connection-1',
      accountId: ACCOUNT_ID,
      providerMessageId: 'AAMkAD-1',
      folderPath: 'INBOX',
    });
  });
});

describe('a Graph attachment downloads by its provider id', () => {
  it('streams the decoded bytes with the stored metadata', async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [messageRow()], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: ACCOUNT_ID, user_id: 'user-1', mail_transport: 'microsoft_graph', provider_connection_id: 'connection-1' }], rowCount: 1 });
    mocks.streamGraphAttachmentBytes.mockImplementation(async function* () { yield Buffer.from('hello world', 'utf8'); });

    const response = await fetch(`${base}/api/mail/messages/${MESSAGE_ID}/attachments/att-1`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/pdf');
    expect(response.headers.get('content-disposition')).toContain('plan.pdf');
    expect(await response.text()).toBe('hello world');
    expect(mocks.fetchAttachment).not.toHaveBeenCalled();
    // The size ceiling the IMAP path enforces is applied to the Graph stream too.
    expect(mocks.streamGraphAttachmentBytes).toHaveBeenCalledWith(expect.objectContaining({ immutableIds: true }), 'AAMkAD-1', 'att-1', 50 * 1024 * 1024);
  });

  it('does not emit a preview byte before the scan verdict', async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [messageRow()], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: ACCOUNT_ID, user_id: 'user-1', mail_transport: 'microsoft_graph', provider_connection_id: 'connection-1' }], rowCount: 1 });
    mocks.streamGraphAttachmentBytes.mockImplementation(async function* () { yield Buffer.from('preview bytes', 'utf8'); });
    let verdict!: (clean: boolean) => void;
    const scanned = new Promise<boolean>(resolve => { verdict = resolve; });
    mocks.scan.mockImplementationOnce(async () => scanned);

    const responsePromise = fetch(`${base}/api/mail/messages/${MESSAGE_ID}/attachments/att-1?preview=1`, {
      headers: { 'X-Requested-With': 'MailFlow' },
    });
    let settled = false; responsePromise.then(() => { settled = true; }, () => { settled = true; });
    await vi.waitFor(() => expect(mocks.scan).toHaveBeenCalledTimes(1));
    // A response (headers or bytes) before the verdict would mean the route
    // wrote ahead of the scan.
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(settled).toBe(false);
    verdict(true);
    const response = await responsePromise;
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('preview bytes');
  });

  it('serves a Range only for the scanned preview file', async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [messageRow()], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: ACCOUNT_ID, user_id: 'user-1', mail_transport: 'microsoft_graph', provider_connection_id: 'connection-1' }], rowCount: 1 });
    mocks.streamGraphAttachmentBytes.mockImplementation(async function* () { yield Buffer.from('preview bytes', 'utf8'); });
    let verdict!: (clean: boolean) => void;
    const scanned = new Promise<boolean>(resolve => { verdict = resolve; });
    mocks.scan.mockImplementationOnce(async () => scanned);

    const responsePromise = fetch(`${base}/api/mail/messages/${MESSAGE_ID}/attachments/att-1?preview=1`, {
      headers: { 'X-Requested-With': 'MailFlow', Range: 'bytes=0-6' },
    });
    let settled = false; responsePromise.then(() => { settled = true; }, () => { settled = true; });
    await vi.waitFor(() => expect(mocks.scan).toHaveBeenCalledTimes(1));
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(settled).toBe(false);
    verdict(true);
    const response = await responsePromise;
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe('bytes 0-6/13');
    expect(await response.text()).toBe('preview');
  });

  it('answers not found for a part the message does not have', async () => {
    mocks.query.mockResolvedValueOnce({ rows: [messageRow()], rowCount: 1 });
    const response = await fetch(`${base}/api/mail/messages/${MESSAGE_ID}/attachments/att-9`);
    expect(response.status).toBe(404);
    expect(mocks.streamGraphAttachmentBytes).not.toHaveBeenCalled();
  });
});

describe('the attachment zip asks the provider for each file', () => {
  it('bundles the Graph attachments without touching IMAP', async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [messageRow()], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: ACCOUNT_ID, user_id: 'user-1', mail_transport: 'microsoft_graph', provider_connection_id: 'connection-1' }], rowCount: 1 });
    mocks.streamGraphAttachmentBytes.mockImplementation(async function* () { yield Buffer.from('hello world', 'utf8'); });

    const response = await fetch(`${base}/api/mail/messages/${MESSAGE_ID}/attachments.zip`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('zip');
    const body = Buffer.from(await response.arrayBuffer());
    // A zip starts with the local file header signature; that it is non-empty and
    // well-formed is enough here — the naming and archive code is shared with IMAP.
    expect(body.subarray(0, 2).toString('utf8')).toBe('PK');
    expect(mocks.streamGraphAttachmentBytes).toHaveBeenCalledWith(expect.anything(), 'AAMkAD-1', 'att-1', 50 * 1024 * 1024);
    expect(mocks.fetchAttachment).not.toHaveBeenCalled();
  });

  it('streams one part at a time instead of retaining the whole archive', async () => {
    const attachments = [
      { part: 'att-1', filename: 'one.bin', type: 'application/octet-stream', size: 4096 },
      { part: 'att-2', filename: 'two.bin', type: 'application/octet-stream', size: 4096 },
      { part: 'att-3', filename: 'three.bin', type: 'application/octet-stream', size: 4096 },
    ];
    mocks.query
      .mockResolvedValueOnce({ rows: [messageRow({ attachments: JSON.stringify(attachments) })], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: ACCOUNT_ID, user_id: 'user-1', mail_transport: 'microsoft_graph', provider_connection_id: 'connection-1' }], rowCount: 1 });
    // Track provider bytes that are alive at once. The old buffered route held
    // every part (three × 4096 here; up to 150 MB in production) before writing.
    const state = { live: 0, peak: 0, events: [] as string[] };
    mocks.streamGraphAttachmentBytes.mockImplementation(async function* (_api, _messageId, part: string) {
      state.live += 4096; state.peak = Math.max(state.peak, state.live); state.events.push(`open:${part}`);
      try { yield Buffer.alloc(4096, 1); } finally { state.live -= 4096; state.events.push(`close:${part}`); }
    });

    const response = await fetch(`${base}/api/mail/messages/${MESSAGE_ID}/attachments.zip`);
    expect(response.status).toBe(200);
    await response.arrayBuffer();
    expect(state.peak).toBe(4096);
    expect(state.live).toBe(0);
    expect(state.events).toEqual([
      'open:att-1', 'close:att-1', 'open:att-2', 'close:att-2', 'open:att-3', 'close:att-3',
    ]);
  });

  it('destroys the archive and stops fetching when the client aborts', async () => {
    const attachments = [
      { part: 'att-1', filename: 'one.bin', type: 'application/zip', size: 0 },
      { part: 'att-2', filename: 'two.bin', type: 'application/zip', size: 0 },
    ];
    mocks.query
      .mockResolvedValueOnce({ rows: [messageRow({ attachments: JSON.stringify(attachments) })], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: ACCOUNT_ID, user_id: 'user-1', mail_transport: 'microsoft_graph', provider_connection_id: 'connection-1' }], rowCount: 1 });
    let closed = false; let secondOpened = false;
    mocks.streamGraphAttachmentBytes.mockImplementation(async function* (_api, _messageId, part: string) {
      if (part === 'att-2') secondOpened = true;
      try {
        for (let index = 0; index < 10_000; index++) {
          yield Buffer.alloc(64 * 1024, 1);
          await new Promise(resolve => setImmediate(resolve));
        }
      } finally { closed = true; }
    });

    const controller = new AbortController();
    const response = await fetch(`${base}/api/mail/messages/${MESSAGE_ID}/attachments.zip`, { signal: controller.signal });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    await reader.read();
    controller.abort();
    await reader.cancel().catch(() => {});
    await vi.waitFor(() => expect(closed).toBe(true));
    expect(secondOpened).toBe(false);
  });

  it('stores already-compressed payloads instead of deflating them twice', async () => {
    const attachments = [
      { part: 'att-1', filename: 'photo.jpg', type: 'image/jpeg', size: 4096 },
      { part: 'att-2', filename: 'notes.txt', type: 'text/plain', size: 4096 },
    ];
    mocks.query
      .mockResolvedValueOnce({ rows: [messageRow({ attachments: JSON.stringify(attachments) })], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: ACCOUNT_ID, user_id: 'user-1', mail_transport: 'microsoft_graph', provider_connection_id: 'connection-1' }], rowCount: 1 });
    mocks.streamGraphAttachmentBytes.mockImplementation(async function* (_api, _messageId, part: string) {
      yield Buffer.alloc(4096, part === 'att-1' ? 0 : 65);
    });
    const response = await fetch(`${base}/api/mail/messages/${MESSAGE_ID}/attachments.zip`);
    expect(response.status).toBe(200);
    const body = Buffer.from(await response.arrayBuffer());
    // Compression method from each central-directory entry: 0 = store, 8 = deflate.
    expect(zipCentralMethods(body)).toEqual([0, 8]);
  });

  it('refuses a Graph message that carries no provider identity', async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [messageRow({ provider_message_id: null })], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: ACCOUNT_ID, user_id: 'user-1', mail_transport: 'microsoft_graph', provider_connection_id: 'connection-1' }], rowCount: 1 });

    const response = await fetch(`${base}/api/mail/messages/${MESSAGE_ID}/attachments.zip`);
    expect(response.status).toBe(409);
    expect(mocks.streamGraphAttachmentBytes).not.toHaveBeenCalled();
  });
});

// ── hasHttpImgSources ─────────────────────────────────────────────────────
// Linear replacement for /<img[^>]+src=["']http:\/\//i, which was quadratic on
// hostile HTML (`<img` repeated without `>`).  It runs on every mail open to
// decide whether a cached body must be re-fetched.

describe('hasHttpImgSources', () => {
  const legacy = (html: string) => /<img[^>]+src=["']http:\/\//i.test(html);

  it('matches the legacy regex on a deterministic corpus', () => {
    const tokens = ['<img', '<IMG', '<img ', '<image', ' ', 'src=', 'SRC=', 'src="', "src='", '"', "'", 'http://', 'HTTP://', 'https://', '>', 'x', 'a', 'src', '='];
    let state = 0x7ea5;
    const next = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 0x100000000; };
    for (let i = 0; i < 2000; i++) {
      const count = 1 + Math.floor(next() * 30);
      let input = '';
      for (let k = 0; k < count; k++) input += tokens[Math.floor(next() * tokens.length)];
      expect(hasHttpImgSources(input)).toBe(legacy(input));
    }
    for (const input of [
      '<img'.repeat(200),
      '<img'.repeat(100) + ' src="http://x"',
      '<img src="http://x">',
      '<img src="https://x">',
      '<imgsrc="http://x">',
      '<img a>src="http://x"',
      '<img '.repeat(100) + '> src="http://x"',
    ]) {
      expect(hasHttpImgSources(input)).toBe(legacy(input));
    }
  });

  it('scales linearly on repeated <img without >', () => {
    const best = (html: string) => {
      let b = Infinity;
      for (let i = 0; i < 3; i++) { const t = performance.now(); hasHttpImgSources(html); b = Math.min(b, performance.now() - t); }
      return b;
    };
    // 16x the input: linear is ~16x, quadratic is ~256x.
    const smallMs = best('<img'.repeat((64 * 1024) / 4));
    const largeMs = best('<img'.repeat((1024 * 1024) / 4));
    expect(largeMs).toBeLessThan(smallMs * 64 + 250);
    expect(largeMs).toBeLessThan(2000);
  });
});

// ── Body serve path: ETag, memoized blocking, single flight, cid marker ────
describe('the cached body serve path', () => {
  const remoteHtml = '<p>hello</p><img src="https://example.test/pixel.png">';
  const cachedRow = (overrides: Record<string, unknown> = {}) => messageRow({
    body_html: remoteHtml, body_text: 'hello', snippet: 'hello', ...overrides,
  });

  it('answers a matching ETag with 304 before the blocking pass runs', async () => {
    mocks.query.mockResolvedValue({ rows: [cachedRow()], rowCount: 1 });
    const first = await fetch(`${base}/api/mail/messages/${MESSAGE_ID}/body`);
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('private, no-cache');
    const etag = first.headers.get('etag');
    expect(etag).toBeTruthy();
    expect(sanitizer.blockRemoteImages).toHaveBeenCalledTimes(1);

    const second = await fetch(`${base}/api/mail/messages/${MESSAGE_ID}/body`, { headers: { 'If-None-Match': etag! } });
    expect(second.status).toBe(304);
    expect(await second.text()).toBe('');
    // The 304 was decided from the validator, not by serving and discarding a body.
    expect(sanitizer.blockRemoteImages).toHaveBeenCalledTimes(1);
  });

  it('computes the blocked variant once for repeated opens', async () => {
    mocks.query.mockResolvedValue({ rows: [cachedRow()], rowCount: 1 });
    for (let i = 0; i < 3; i++) {
      expect((await fetch(`${base}/api/mail/messages/${MESSAGE_ID}/body`)).status).toBe(200);
    }
    expect(sanitizer.blockRemoteImages).toHaveBeenCalledTimes(1);
  });

  it('shares one provider fetch and cache write between concurrent opens', async () => {
    const account = { id: ACCOUNT_ID, user_id: 'user-1', mail_transport: 'microsoft_graph', provider_connection_id: 'connection-1' };
    mocks.query.mockImplementation(async (sql: unknown) => String(sql).includes('FROM email_accounts WHERE id')
      ? { rows: [account], rowCount: 1 }
      : { rows: [messageRow()], rowCount: 1 });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    mocks.fetchGraphMessageBody.mockImplementation(async () => {
      await gate;
      return { contentType: 'html', content: '<p>shared</p>' };
    });
    mocks.fetchGraphAttachments.mockResolvedValue([]);

    const first = fetch(`${base}/api/mail/messages/${MESSAGE_ID}/body`);
    const second = fetch(`${base}/api/mail/messages/${MESSAGE_ID}/body`);
    await vi.waitFor(() => expect(mocks.fetchGraphMessageBody).toHaveBeenCalledTimes(1));
    release();
    const responses = await Promise.all([first, second]);
    expect(responses.map(response => response.status)).toEqual([200, 200]);
    expect(mocks.fetchGraphMessageBody).toHaveBeenCalledTimes(1);
    const writes = mocks.query.mock.calls.filter(([sql]) => String(sql).includes('graph_reader_body_complete = graph_reader_body_complete OR'));
    expect(writes).toHaveLength(1);
  });

  it('serves the cached body once a cid resolution has been marked unresolved', async () => {
    mocks.query.mockResolvedValue({ rows: [messageRow({
      body_html: '<img src="cid:logo@x">', body_cid_unresolved_at: new Date().toISOString(), snippet: 'logo',
    })], rowCount: 1 });
    const response = await fetch(`${base}/api/mail/messages/${MESSAGE_ID}/body`);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ html: '<img src="cid:logo@x">' });
    expect(mocks.fetchGraphMessageBody).not.toHaveBeenCalled();
    expect(mocks.fetchMessageBody).not.toHaveBeenCalled();
  });

  it('records the cid marker and serves the cache when the provider retry fails', async () => {
    const account = { id: ACCOUNT_ID, user_id: 'user-1', mail_transport: 'microsoft_graph', provider_connection_id: 'connection-1' };
    mocks.query.mockImplementation(async (sql: unknown) => {
      const text = String(sql);
      if (text.includes('FROM email_accounts WHERE id')) return { rows: [account], rowCount: 1 };
      if (text.includes('body_cid_unresolved_at = clock_timestamp()')) return { rows: [], rowCount: 1 };
      return { rows: [messageRow({ body_html: '<img src="cid:logo@x">', snippet: 'logo' })], rowCount: 1 };
    });
    mocks.fetchGraphMessageBody.mockRejectedValue(new Error('provider down'));
    mocks.fetchGraphAttachments.mockResolvedValue([]);

    const response = await fetch(`${base}/api/mail/messages/${MESSAGE_ID}/body`);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ html: '<img src="cid:logo@x">' });
    expect(mocks.query.mock.calls.some(([sql]) => String(sql).includes('body_cid_unresolved_at = clock_timestamp()'))).toBe(true);
  });

  it('omits the plain-text alternative for HTML mail unless the client asks', async () => {
    mocks.query.mockResolvedValue({ rows: [messageRow({ body_html: '<p>html</p>', body_text: 'text version', snippet: 'html' })], rowCount: 1 });
    const plain = await (await fetch(`${base}/api/mail/messages/${MESSAGE_ID}/body`)).json() as Record<string, unknown>;
    expect(plain).toMatchObject({ html: '<p>html</p>' });
    expect(plain).not.toHaveProperty('text');
    const withText = await (await fetch(`${base}/api/mail/messages/${MESSAGE_ID}/body?includeText=1`)).json() as Record<string, unknown>;
    expect(withText).toMatchObject({ html: '<p>html</p>', text: 'text version' });
  });
});

// ── Bounded text reads: the MCP bridge asks for one small window ──────────
describe('bounded text reads', () => {
  const readBody = async (qs = '') => {
    const response = await fetch(`${base}/api/mail/messages/${MESSAGE_ID}/body${qs}`);
    return { response, payload: await response.json() as Record<string, unknown> };
  };

  it('returns exactly the requested text window', async () => {
    const text = 'Hello world, this is a longer body.';
    mocks.query.mockResolvedValue({ rows: [messageRow({ body_html: `<p>${text}</p>`, body_text: null, snippet: 'x' })], rowCount: 1 });

    const { response, payload } = await readBody('?textOnly=1&offset=6&maxCharacters=5');
    expect(response.status).toBe(200);
    expect(payload).toMatchObject({ text: 'world', textOffset: 6, nextTextOffset: 11, totalCharacters: text.length, truncated: true });
    expect(payload).not.toHaveProperty('html');
  });

  it('stops parsing a multi-MB body after the requested window', async () => {
    const huge = `<p>${'A'.repeat(5 * 1024 * 1024)}</p><p>tail</p>`;
    mocks.query.mockResolvedValue({ rows: [messageRow({ body_html: huge, body_text: null, snippet: 'x' })], rowCount: 1 });

    const { response, payload } = await readBody('?textOnly=1&maxCharacters=100');
    expect(response.status).toBe(200);
    expect(payload.text).toBe('A'.repeat(100));
    // One 64 KiB chunk is fed; the remaining ~5 MB is never parsed or sanitized.
    expect(parserStats.written).toBeLessThanOrEqual(64 * 1024);
    expect(parserStats.written).toBeLessThan(huge.length / 50);
    expect(sanitizer.blockRemoteImages).not.toHaveBeenCalled();
    expect(mocks.fetchGraphMessageBody).not.toHaveBeenCalled();
    expect(mocks.fetchMessageBody).not.toHaveBeenCalled();
  });

  it('returns an empty window for an offset beyond the end', async () => {
    mocks.query.mockResolvedValue({ rows: [messageRow({ body_html: '<p>short</p>', body_text: null, snippet: 'x' })], rowCount: 1 });

    const { payload } = await readBody('?textOnly=1&offset=100&maxCharacters=10');
    expect(payload).toMatchObject({ text: '', textOffset: 100, totalCharacters: 5, nextTextOffset: null, truncated: false });
  });

  it('rejects malformed range parameters', async () => {
    for (const qs of ['?textOnly=1&offset=-1', '?textOnly=1&offset=1.5', '?textOnly=1&maxCharacters=abc', '?textOnly=1&maxCharacters=0']) {
      const { response } = await readBody(qs);
      expect(response.status, qs).toBe(400);
    }
  });

  it('clamps an oversized window and offset to their caps', async () => {
    mocks.query.mockResolvedValue({ rows: [messageRow({ body_html: null, body_text: 'B'.repeat(300_000), snippet: 'x' })], rowCount: 1 });

    const { payload } = await readBody('?textOnly=1&maxCharacters=999999999');
    expect(payload.maxCharacters).toBe(200_000);
    expect((payload.text as string)).toHaveLength(200_000);
    expect(payload.nextTextOffset).toBe(200_000);
    expect(payload.totalCharacters).toBe(300_000);

    const far = await readBody('?textOnly=1&offset=99999999999&maxCharacters=10');
    expect(far.payload).toMatchObject({ text: '', textOffset: 10_000_000, totalCharacters: 300_000, nextTextOffset: null });
  });

  it('keeps the owner check: another user cannot read the text', async () => {
    mocks.query.mockResolvedValue({ rows: [], rowCount: 0 });
    const { response } = await readBody('?textOnly=1&maxCharacters=10');
    expect(response.status).toBe(404);
    expect(sanitizer.blockRemoteImages).not.toHaveBeenCalled();
  });

  it('projects only the columns the body route reads', async () => {
    mocks.query.mockResolvedValue({ rows: [messageRow({ body_html: null, body_text: 'hello', snippet: 'x' })], rowCount: 1 });
    await readBody('?textOnly=1&maxCharacters=3');
    const sql = String(mocks.query.mock.calls[0]?.[0]);
    expect(sql).not.toMatch(/m\.\*/);
    expect(sql).toContain('m.body_html');
    expect(sql).toContain('m.sender_email');
    expect(sql).toContain('u.preferences');
    expect(sql).not.toContain('m.spam_score');
  });
});
