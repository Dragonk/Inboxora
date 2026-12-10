import type { Archiver } from 'archiver';
import type { Readable } from 'node:stream';
import { AttachmentByteBudget } from '../attachmentRead.js';

export const ZIP_MAX_FILES = 100;
export const ZIP_MAX_TOTAL_BYTES = 150 * 1024 * 1024; // 150 MB
export const ZIP_MAX_FILE_BYTES = 50 * 1024 * 1024; //  50 MB per file
/** In-flight bytes the ZIP route may hold while streaming one part. The
 * archive is written part by part, so this is a backpressure ceiling, not a
 * second copy of the 150 MB total. */
export const ZIP_MAX_RETAINED_BYTES = 64 * 1024 * 1024;

/**
 * Count each chunk against the cumulative archive budget and the small
 * in-flight budget.
 *
 * The in-flight bytes are returned as soon as the consumer pulls the next
 * chunk (the `finally` of a `yield` runs on resume or return), so a streamed
 * part is never accumulated: the peak is one chunk plus whatever the stream
 * queues for backpressure.
 */
export async function* meteredChunks(
  chunks: AsyncIterable<Buffer>,
  total: AttachmentByteBudget,
  retained: AttachmentByteBudget,
): AsyncGenerator<Buffer> {
  for await (const chunk of chunks) {
    total.consume(chunk.length);
    retained.consume(chunk.length);
    try {
      yield chunk;
    } finally {
      retained.release(chunk.length);
    }
  }
}

/**
 * Append one streamed entry and settle only once archiver has fully consumed
 * its input. The caller can therefore release the part (and open the next one)
 * without ever retaining two attachments.
 */
export function appendArchiveEntry(
  archive: Archiver,
  source: Readable,
  data: { name: string; store?: boolean },
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      archive.off('entry', onEntry);
      archive.off('error', onError);
      archive.off('close', onClose);
      signal?.removeEventListener('abort', onAbort);
    };
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true; cleanup();
      if (error) reject(error); else resolve();
    };
    const onEntry = (entry: { name?: string }) => { if (entry?.name === data.name) settle(); };
    const onError = (error: Error) => { source.destroy(); settle(error); };
    const onClose = () => { source.destroy(); settle(new Error('Archive closed before the entry completed')); };
    // A client that left aborts the request; destroying the source returns the
    // async iterator, which releases the IMAP lock or provider buffer.
    const onAbort = () => { source.destroy(); settle(new Error('Archive aborted')); };
    archive.on('entry', onEntry);
    archive.on('error', onError);
    archive.on('close', onClose);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) { onAbort(); return; }
    archive.append(source, data);
  });
}
