import { describe, expect, it } from 'vitest';
import { decodeBase64Chunks } from './byteStream.js';

async function collect(chunks: AsyncIterable<Buffer>): Promise<Buffer> {
  const parts: Buffer[] = []; let length = 0;
  for await (const chunk of chunks) { parts.push(chunk); length += chunk.length; }
  return Buffer.concat(parts, length);
}

describe('base64 attachment decoding in bounded slices', () => {
  it('decodes standard base64 across slice boundaries', async () => {
    const bytes = Buffer.from('the quick brown fox jumps over the lazy dog');
    expect(await collect(decodeBase64Chunks(bytes.toString('base64'), { sliceBytes: 8 }))).toEqual(bytes);
  });

  it('decodes base64url like the Gmail attachment API', async () => {
    const bytes = Buffer.from([0xfb, 0xff, 0xbf, 0x00, 0x10, 0x20]);
    const urlSafe = bytes.toString('base64url');
    expect(await collect(decodeBase64Chunks(urlSafe, { urlSafe: true, sliceBytes: 4 }))).toEqual(bytes);
  });

  it('returns nothing for an empty payload', async () => {
    expect(await collect(decodeBase64Chunks(''))).toEqual(Buffer.alloc(0));
  });

  it('refuses padding in the middle of the payload', async () => {
    const operation = collect(decodeBase64Chunks('TQ==TQ==', { sliceBytes: 4 }));
    await expect(operation).rejects.toThrow('encoding');
  });
});
