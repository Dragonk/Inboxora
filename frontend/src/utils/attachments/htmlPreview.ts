import { decodeText } from './decodeText.ts';
import { HTML_PREVIEW_LIMIT } from './types.ts';

/** Decodes a passive HTML attachment under the tighter HTML preview cap. */
export async function decodeHtmlPreview(blob: Blob, type: string, signal: AbortSignal): Promise<string> {
  if (blob.size > HTML_PREVIEW_LIMIT) throw new Error('LIMIT');
  const decoded = decodeText(new Uint8Array(await blob.arrayBuffer()), type);
  signal.throwIfAborted();
  return decoded.text;
}
