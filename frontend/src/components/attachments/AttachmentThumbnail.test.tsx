import 'global-jsdom/register';
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

class Observer {
  constructor(private readonly callback: IntersectionObserverCallback) {}
  observe(target: Element) {
    this.callback([{ isIntersecting: true, target } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }
  unobserve() {}
  disconnect() {}
  takeRecords(): IntersectionObserverEntry[] { return []; }
  root = null; rootMargin = ''; thresholds = [];
}
Object.defineProperty(globalThis, 'IntersectionObserver', { configurable: true, writable: true, value: Observer });
Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: () => 'blob:thumbnail' });
Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: () => {} });
Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', { configurable: true, writable: true, value: () => ({ drawImage() {} }) });
Object.defineProperty(HTMLCanvasElement.prototype, 'toBlob', { configurable: true, writable: true, value: (callback: BlobCallback) => callback(new Blob(['png'], { type: 'image/png' })) });

function pngHeader(width: number, height: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(64);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width); view.setUint32(20, height);
  return bytes;
}

const { render, waitFor, cleanup } = await import('@testing-library/react');
const { default: AttachmentThumbnail } = await import('./AttachmentThumbnail.tsx');
const { THUMBNAIL_BYTES_LIMIT } = await import('../../utils/attachments/image.ts');

afterEach(() => cleanup());

test('an attachment above the thumbnail size limit is never downloaded', async () => {
  const requests: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => { requests.push(String(input)); throw new Error('unexpected download'); }) as typeof fetch;
  const { container } = render(<AttachmentThumbnail path="/api/mail/messages/m-large/attachments/1" filename="large.png" type="image/png" size={THUMBNAIL_BYTES_LIMIT + 1} epoch={0}><span>icon</span></AttachmentThumbnail>);
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.deepEqual(requests, []);
  assert.equal(container.querySelector('img'), null);
});

test('a small thumbnail decodes through createImageBitmap at chip size', async () => {
  const png = pngHeader(180, 100);
  globalThis.fetch = (async () => new Response(new Blob([png], { type: 'image/png' }), { status: 200, headers: { 'content-type': 'image/png', 'content-length': String(png.byteLength), 'x-attachment-scan': 'clean' } })) as typeof fetch;
  let options: ImageBitmapOptions | undefined;
  Object.defineProperty(globalThis, 'createImageBitmap', {
    configurable: true, writable: true,
    value: async (_source: ImageBitmapSource, next?: ImageBitmapOptions) => {
      options = next;
      return { width: next?.resizeWidth ?? 1, height: next?.resizeHeight ?? 1, close() {} } as unknown as ImageBitmap;
    },
  });
  const { container } = render(<AttachmentThumbnail path="/api/mail/messages/m-small/attachments/1" filename="small.png" type="image/png" size={1024} epoch={0}><span>icon</span></AttachmentThumbnail>);
  await waitFor(() => assert.ok(options));
  assert.equal(options?.resizeWidth, 48);
  assert.equal(options?.resizeHeight, 27);
  await waitFor(() => assert.ok(container.querySelector('img')));
});
