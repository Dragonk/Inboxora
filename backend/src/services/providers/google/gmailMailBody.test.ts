import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_INLINE_IMAGE_BYTES,
  collectGmailAttachments,
  collectGmailInlineImages,
  embedGmailInlineImages,
  fetchGmailAttachmentBytes,
  fetchGmailMessageContent,
  fetchGmailMessageHeaders,
  localAttachmentsForGmail,
} from './gmailMailBody.js';
import type { GmailMessage } from './gmailMail.js';

const tokenMock = vi.hoisted(() => vi.fn(async () => ({
  accessToken: 'google-token-1', expiresAt: new Date(Date.now() + 3600_000), generation: 1, refreshed: false, scopes: [],
})));

vi.mock('../../providerTokenService.js', () => ({ getGoogleAccessToken: tokenMock }));

const OPTIONS = {
  userId: 'user-1',
  connectionId: 'connection-1',
  config: { clientId: 'client-1', clientSecret: 'secret-1', redirectUri: 'https://inboxora.example/cb' },
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const base64url = (value: string): string => Buffer.from(value).toString('base64url');

/** A message whose HTML body references one inline image, plus one visible file. */
const MESSAGE: GmailMessage = {
  id: 'm1',
  threadId: 't1',
  labelIds: ['INBOX'],
  payload: {
    mimeType: 'multipart/related',
    parts: [
      {
        partId: '0',
        mimeType: 'multipart/alternative',
        parts: [
          { partId: '0.0', mimeType: 'text/plain', body: { size: 12, data: base64url('Hello there\n') } },
          { partId: '0.1', mimeType: 'text/html', body: { size: 40, data: base64url('<p>Hello <img src="cid:logo@1"></p>') } },
        ],
      },
      {
        partId: '1',
        mimeType: 'image/png',
        filename: 'logo.png',
        headers: [
          { name: 'Content-ID', value: '<logo@1>' },
          { name: 'Content-Disposition', value: 'inline; filename="logo.png"' },
        ],
        body: { attachmentId: 'att-logo', size: 2048 },
      },
      {
        partId: '2',
        mimeType: 'application/pdf',
        filename: 'invoice.pdf',
        body: { attachmentId: 'att-pdf', size: 4096 },
      },
    ],
  },
};

afterEach(() => {
  vi.unstubAllGlobals();
  tokenMock.mockClear();
});

describe('reading a Gmail message body and its attachments', () => {
  it('finds the body and lists every downloadable part with its attachment id', () => {
    const attachments = collectGmailAttachments(MESSAGE);
    expect(attachments.map(attachment => [attachment.part, attachment.filename])).toEqual([
      ['att-logo', 'logo.png'],
      ['att-pdf', 'invoice.pdf'],
    ]);
    expect(attachments[0]).toMatchObject({ isInline: true, contentId: 'logo@1', type: 'image/png', size: 2048 });
    expect(attachments[1]).toMatchObject({ isInline: false, contentId: null });

    // The visible list excludes the inline image, exactly as the IMAP path draws the
    // distinction between attachments and inlineImages.
    expect(localAttachmentsForGmail(attachments)).toEqual([
      { part: 'att-pdf', filename: 'invoice.pdf', type: 'application/pdf', size: 4096, encoding: 'base64' },
    ]);
  });

  it('keeps a file whose bytes Gmail returned inline, using its part reference', async () => {
    const message: GmailMessage = {
      id: 'm1',
      payload: { partId: '1', mimeType: 'text/plain', filename: 'note.txt', body: { size: 3, data: base64url('abc') } },
    };
    const attachments = collectGmailAttachments(message);
    expect(attachments).toMatchObject([{ part: 'gmail-part:1', filename: 'note.txt' }]);
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(message)));
    expect((await fetchGmailAttachmentBytes(OPTIONS, 'm1', attachments[0]!.part, 1024)).toString('utf8')).toBe('abc');
  });

  it('keeps an explicit attachment visible even when it has Content-ID', () => {
    const message: GmailMessage = {
      id: 'm-cid',
      payload: {
        mimeType: 'multipart/mixed',
        parts: [{
          partId: '7', mimeType: 'application/pdf', body: { attachmentId: 'pdf-7', size: 2 },
          headers: [{ name: 'Content-ID', value: '<not-inline>' }, { name: 'Content-Disposition', value: 'attachment; filename="report.pdf"' }],
        }],
      },
    };
    expect(localAttachmentsForGmail(collectGmailAttachments(message))).toMatchObject([
      { part: 'pdf-7', filename: 'report.pdf', type: 'application/pdf' },
    ]);
  });

  it('fetches attachment-backed HTML and decodes declared ISO-8859-2 text', async () => {
    const message: GmailMessage = {
      id: 'm-charset',
      payload: {
        mimeType: 'multipart/alternative',
        parts: [
          { partId: '0', mimeType: 'text/plain', headers: [{ name: 'Content-Type', value: 'text/plain; charset=ISO-8859-2' }], body: { attachmentId: 'plain-0', size: 3 } },
          { partId: '1', mimeType: 'text/html', body: { attachmentId: 'html-1', size: 11 } },
          // This must not win over the actual plain-text body merely because it is first in a malformed tree.
          { partId: '2', mimeType: 'text/plain', filename: 'notes.txt', body: { data: base64url('attachment') } },
        ],
      },
    };
    const polish = Buffer.from([0x5a, 0xb3, 0x6f]); // Zło in ISO-8859-2
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('plain-0')) return jsonResponse({ size: polish.length, data: polish.toString('base64url') });
      if (url.includes('html-1')) return jsonResponse({ size: 11, data: base64url('<p>HTML</p>') });
      return jsonResponse(message);
    }));
    await expect(fetchGmailMessageContent(OPTIONS, 'm-charset')).resolves.toMatchObject({ text: 'Zło', html: '<p>HTML</p>' });
  });

  it('recovers legacy Polish bytes when a Gmail part omits charset', async () => {
    const legacy = Buffer.from('5a61bff3b3e62067ea9c6cb9206a619ff1', 'hex');
    const message: GmailMessage = {
      id: 'm-legacy-polish',
      payload: {
        partId: '0', mimeType: 'text/plain',
        headers: [{ name: 'Content-Type', value: 'text/plain' }],
        body: { size: legacy.length, data: legacy.toString('base64url') },
      },
    };
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(message)));
    await expect(fetchGmailMessageContent(OPTIONS, 'm-legacy-polish')).resolves.toMatchObject({
      text: 'Zażółć gęślą jaźń', html: null,
    });
  });

  it('preserves a confirmed empty text body', async () => {
    const message: GmailMessage = { id: 'm-empty', payload: { partId: '0', mimeType: 'text/plain', body: { data: '' } } };
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(message)));
    await expect(fetchGmailMessageContent(OPTIONS, 'm-empty')).resolves.toMatchObject({ complete: true, text: '', html: null, attachments: [] });
  });

  it('reads the HTML and text bodies from one full fetch', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(MESSAGE)));
    const content = await fetchGmailMessageContent(OPTIONS, 'm1');
    expect(content.html).toBe('<p>Hello <img src="cid:logo@1"></p>');
    expect(content.text).toBe('Hello there\n');
    expect(content.attachments).toHaveLength(2);
  });

  it('reports no HTML for a large part Gmail declined to inline', async () => {
    const large: GmailMessage = {
      id: 'm2',
      payload: {
        mimeType: 'multipart/alternative',
        parts: [
          { partId: '0', mimeType: 'text/plain', body: { size: 4, data: base64url('body') } },
          { partId: '1', mimeType: 'text/html', body: { size: 999_999 } },
        ],
      },
    };
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(large)));
    const content = await fetchGmailMessageContent(OPTIONS, 'm2');
    expect(content.html).toBeNull();
    expect(content.text).toBe('body');
  });

  it('replaces a cid reference with the data URI of the inline part', () => {
    const html = '<img src="cid:logo@1"><img src="cid:logo%402">';
    const embedded = embedGmailInlineImages(html, [
      { contentId: 'logo@1', contentType: 'image/png', base64: 'AAAA' },
      { contentId: 'logo@2', contentType: 'image/gif', base64: 'BBBB' },
    ]);
    expect(embedded).toBe('<img src="data:image/png;base64,AAAA"><img src="data:image/gif;base64,BBBB">');
  });

  it('fetches the inline bytes, bounded, and leaves a missing image alone', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(url);
      if (url.includes('att-logo')) return jsonResponse({ size: 4, data: base64url('PNG!') });
      return jsonResponse({ size: 0 });
    }));

    const inline = await collectGmailInlineImages(OPTIONS, 'm1', collectGmailAttachments(MESSAGE));
    expect(urls[0]).toContain('/messages/m1/attachments/att-logo');
    expect(inline).toEqual([{ contentId: 'logo@1', contentType: 'image/png', base64: Buffer.from('PNG!').toString('base64') }]);
  });

  it('refuses an attachment the provider declares above the limit before decoding it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ size: 9_000_000, data: base64url('x') })));
    await expect(fetchGmailAttachmentBytes(OPTIONS, 'm1', 'att-big', 1024))
      .rejects.toMatchObject({ code: 'ATTACHMENT_TOO_LARGE' });
  });

  it('decodes an attachment back to its bytes', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ size: 5, data: base64url('bytes') })));
    expect((await fetchGmailAttachmentBytes(OPTIONS, 'm1', 'att-pdf', 1024)).toString('utf8')).toBe('bytes');
  });

  it('keeps the byte ceiling that bounds inline embedding', async () => {
    const oversized = [{ part: 'att-huge', filename: 'huge.png', type: 'image/png', size: MAX_INLINE_IMAGE_BYTES + 1, isInline: true, contentId: 'huge' }];
    const fetchMock = vi.fn(async () => jsonResponse({ size: 10, data: base64url('x') }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await collectGmailInlineImages(OPTIONS, 'm1', oversized)).toEqual([]);
    // Refused before any download: the declared size was already over the budget.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reuses the fetched MIME tree for part references instead of re-reading the message', async () => {
    const message: GmailMessage = {
      id: 'm1',
      payload: {
        mimeType: 'multipart/mixed',
        parts: [{ partId: '1', mimeType: 'text/plain', filename: 'note.txt', body: { size: 3, data: base64url('abc') } }],
      },
    };
    const fetchMock = vi.fn(async () => jsonResponse(message));
    vi.stubGlobal('fetch', fetchMock);
    const content = await fetchGmailMessageContent(OPTIONS, 'm1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const attachments = collectGmailAttachments({ ...message, payload: content.payload ?? null });
    expect(attachments).toMatchObject([{ part: 'gmail-part:1' }]);
    expect((await fetchGmailAttachmentBytes(OPTIONS, 'm1', attachments[0]!.part, 1024, content.payload)).toString('utf8')).toBe('abc');
    // The whole message was not fetched a second time for the part.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('fetches inline images with bounded concurrency', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(resolve => setTimeout(resolve, 5));
      inFlight--;
      return jsonResponse({ size: 4, data: base64url('PNG!') });
    }));
    const inline = Array.from({ length: 6 }, (_, index) => ({
      part: `att-${index}`, filename: `i${index}.png`, type: 'image/png', size: 4, isInline: true, contentId: `cid-${index}`,
    }));
    const collected = await collectGmailInlineImages(OPTIONS, 'm1', inline);
    expect(collected).toHaveLength(6);
    expect(maxInFlight).toBeGreaterThan(1); // overlapped
    expect(maxInFlight).toBeLessThanOrEqual(3); // but bounded
  });

  it('reads the source headers from the provider and folds them onto one line each', async () => {
    const message: GmailMessage = {
      id: 'm1',
      payload: {
        headers: [
          { name: 'Subject', value: 'Report' },
          { name: 'X-Long', value: 'first\n  second' },
          { name: '', value: 'ignored' },
        ],
      },
    };
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(message)));
    expect(await fetchGmailMessageHeaders(OPTIONS, 'm1')).toBe('Subject: Report\r\nX-Long: first second\r\n');
  });
});
