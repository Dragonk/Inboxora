import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { AttachmentByteBudget, AttachmentReadLimitError } from '../attachmentRead.js';
import { appendArchiveEntry, meteredChunks } from './zipStream.js';
import { isAlreadyCompressedType } from './byteStream.js';

async function* chunks(...values: Buffer[]): AsyncGenerator<Buffer> {
  for (const value of values) yield value;
}

describe('streamed ZIP parts stay within one retained part', () => {
  it('releases the in-flight budget after each chunk while the total stays cumulative', async () => {
    const total = new AttachmentByteBudget(100);
    const retained = new AttachmentByteBudget(10);
    let peak = 0;
    for await (const chunk of meteredChunks(chunks(Buffer.alloc(4), Buffer.alloc(6), Buffer.alloc(2)), total, retained)) {
      peak = Math.max(peak, retained.limit - retained.remaining);
      expect(chunk.length).toBeGreaterThan(0);
    }
    expect(peak).toBe(6);
    expect(retained.remaining).toBe(10);
    expect(total.remaining).toBe(100 - 12);
  });

  it('refuses a part that would exceed the cumulative archive budget', async () => {
    const total = new AttachmentByteBudget(5);
    const retained = new AttachmentByteBudget(10);
    const consume = async () => { for await (const _ of meteredChunks(chunks(Buffer.alloc(4), Buffer.alloc(4)), total, retained)) { /* drain */ } };
    await expect(consume()).rejects.toBeInstanceOf(AttachmentReadLimitError);
    // The retained chunk is still returned on the error path.
    expect(retained.remaining).toBe(10);
  });
});

describe('archive entries are consumed before the next part opens', () => {
  class FakeArchive extends EventEmitter {
    appended: Array<{ source: Readable; data: { name: string } }> = [];
    append(source: Readable, data: { name: string }) {
      this.appended.push({ source, data });
      void (async () => {
        for await (const _ of source) { /* consume */ }
        this.emit('entry', data);
      })();
    }
  }

  it('resolves only after the archive consumed the stream', async () => {
    const archive = new FakeArchive();
    let consumed = false;
    async function* source(): AsyncGenerator<Buffer> { try { yield Buffer.alloc(8); } finally { consumed = true; } }
    await appendArchiveEntry(archive as never, Readable.from(source()), { name: 'a.bin' });
    expect(consumed).toBe(true);
    expect(archive.appended[0]?.data.name).toBe('a.bin');
  });

  it('destroys the source when the request aborts', async () => {
    const archive = new FakeArchive();
    // Never emits `entry`; the abort must settle the promise and return the source.
    archive.append = () => {};
    const controller = new AbortController();
    let closed = false;
    const source = Readable.from((async function* (): AsyncGenerator<Buffer> {
      try { yield Buffer.alloc(8); } finally { closed = true; }
    })());
    source.read(); // suspend the generator at its yield
    const operation = appendArchiveEntry(archive as never, source, { name: 'a.bin' }, controller.signal);
    controller.abort();
    await expect(operation).rejects.toThrow('aborted');
    await new Promise(resolve => setImmediate(resolve));
    expect(closed).toBe(true);
  });
});

describe('already-compressed types are stored', () => {
  it.each([
    ['image/jpeg', true], ['image/png', true], ['application/zip', true], ['application/gzip', true],
    ['application/pdf', true], ['video/mp4', true], ['audio/mpeg', true], ['application/octet-stream', false],
    ['text/plain', false], ['application/json', false], ['', false], [undefined, false],
  ])('%s -> %s', (type, expected) => {
    expect(isAlreadyCompressedType(type)).toBe(expected);
  });
});
