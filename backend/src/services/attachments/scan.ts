import { createConnection } from 'node:net';
import { createHash, type Hash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import type { Request, Response } from 'express';

export type ScanStatus = 'clean' | 'disabled';
export class AttachmentScanError extends Error {
  constructor(public code: 'INFECTED' | 'SCAN_UNAVAILABLE' | 'SCAN_LIMIT') { super(code); }
}
export interface ScanConfig { host: string; port: number; timeout: number }
export function scanConfiguration(env: NodeJS.ProcessEnv = process.env): ScanConfig | null {
  if (!env.ATTACHMENT_CLAMAV_HOST) return null;
  const port = Number(env.ATTACHMENT_CLAMAV_PORT || 3310);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new AttachmentScanError('SCAN_UNAVAILABLE');
  return { host: env.ATTACHMENT_CLAMAV_HOST, port, timeout: 15000 };
}
const SCAN_LIMIT_BYTES = 50 * 1024 * 1024;
const cleanCache = new Map<string, number>();
let active = 0;

function cacheKey(config: ScanConfig): Hash {
  return createHash('sha256').update(JSON.stringify([config.host, config.port]));
}
function cached(key: string): boolean {
  return (cleanCache.get(key) || 0) > Date.now();
}
function remember(key: string): void {
  // Brief digest-only reuse avoids rescanning the same chip and preview concurrently.
  for (const [digest, expires] of cleanCache) if (expires < Date.now()) cleanCache.delete(digest);
  if (cleanCache.size >= 256) cleanCache.delete(cleanCache.keys().next().value!);
  cleanCache.set(key, Date.now() + 30000);
}

/** Submit a byte source to the configured daemon. The source is streamed, never
 * retained: the caller may be feeding a file or an IMAP part through this. */
async function scanSource(source: AsyncIterable<Uint8Array>, signal: AbortSignal, config: ScanConfig, key: string): Promise<ScanStatus> {
  if (active >= 2) throw new AttachmentScanError('SCAN_UNAVAILABLE');
  active++;
  try {
    await new Promise<void>((resolve, reject) => {
      const socket = createConnection({ host: config.host, port: config.port });
      let response = ''; let settled = false; let submitted = false;
      const finish = (error?: Error) => {
        if (settled) return; settled = true; clearTimeout(timer); signal.removeEventListener('abort', abort); socket.destroy();
        if (error) reject(error); else resolve();
      };
      const abort = () => finish(Object.assign(new Error('Cancelled'), { name: 'AbortError' }));
      const timer = setTimeout(() => finish(new AttachmentScanError('SCAN_UNAVAILABLE')), config.timeout);
      signal.addEventListener('abort', abort, { once: true });
      socket.on('error', () => finish(new AttachmentScanError('SCAN_UNAVAILABLE')));
      socket.on('close', () => { if (!settled) finish(new AttachmentScanError('SCAN_UNAVAILABLE')); });
      socket.on('data', chunk => {
        response += chunk.toString('utf8');
        if (response.length > 2048) return finish(new AttachmentScanError('SCAN_UNAVAILABLE'));
        if (!response.includes('\0')) return;
        const answer = response.slice(0, response.indexOf('\0'));
        if (answer === 'stream: OK') finish(submitted ? undefined : new AttachmentScanError('SCAN_UNAVAILABLE'));
        else if (/ FOUND$/.test(answer)) finish(new AttachmentScanError(/Heuristics\.(Limits|Encrypted)/.test(answer) ? 'SCAN_LIMIT' : 'INFECTED'));
        else finish(/limit exceeded/i.test(answer) ? new AttachmentScanError('SCAN_LIMIT') : new AttachmentScanError('SCAN_UNAVAILABLE'));
      });
      const write = (data: Uint8Array) => new Promise<void>((done, fail) => socket.write(data, error => error ? fail(error) : done()));
      socket.once('connect', () => {
        void (async () => {
          await write(Buffer.from('zINSTREAM\0'));
          let total = 0;
          for await (const bytes of source) {
            signal.throwIfAborted();
            for (let offset = 0; offset < bytes.length && !settled; offset += 65536) {
              const chunk = bytes.subarray(offset, offset + 65536);
              total += chunk.length;
              if (total > SCAN_LIMIT_BYTES) throw new AttachmentScanError('SCAN_LIMIT');
              const length = Buffer.alloc(4); length.writeUInt32BE(chunk.length); await write(length); await write(chunk);
            }
          }
          if (!settled) { submitted = true; await write(Buffer.alloc(4)); }
        })().catch(() => finish(new AttachmentScanError('SCAN_UNAVAILABLE')));
      });
    });
    signal.throwIfAborted();
    remember(key);
    return 'clean';
  } finally { active--; }
}

/** Only a configured internal daemon receives bytes. No caller-supplied scanner address or file path. */
export async function scanAttachment(bytes: Uint8Array, signal: AbortSignal, config = scanConfiguration()): Promise<ScanStatus> {
  signal.throwIfAborted();
  if (!config) return 'disabled';
  if (bytes.length > SCAN_LIMIT_BYTES) throw new AttachmentScanError('SCAN_LIMIT');
  const key = cacheKey(config).update(bytes).digest('hex');
  if (cached(key)) return 'clean';
  async function* one() { yield bytes; }
  return scanSource(one(), signal, config, key);
}

/** Scan a spooled file without materialising it. The digest is computed over the
 * file once; a clean file already in the short cache is not submitted again. */
export async function scanAttachmentFile(path: string, size: number, signal: AbortSignal, config = scanConfiguration()): Promise<ScanStatus> {
  signal.throwIfAborted();
  if (!config) return 'disabled';
  if (size > SCAN_LIMIT_BYTES) throw new AttachmentScanError('SCAN_LIMIT');
  const hash = cacheKey(config);
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  const key = hash.digest('hex');
  if (cached(key)) return 'clean';
  return scanSource(createReadStream(path) as AsyncIterable<Buffer>, signal, config, key);
}

/** Shared CSRF/scan envelope for previews. Nothing is written before `scan`
 * resolves; an unverified attachment therefore has no bytes on the wire. */
async function approve(req: Request, res: Response, size: number, scan: (signal: AbortSignal) => Promise<ScanStatus>): Promise<boolean> {
  res.set('Cache-Control', 'private, no-store'); res.set('X-Content-Type-Options', 'nosniff');
  if (size > SCAN_LIMIT_BYTES) { res.status(413).json({ code: 'LIMIT' }); return false; }
  if (req.query.preview === undefined) return true;
  if (req.query.preview !== '1' || req.get('X-Requested-With') !== 'MailFlow') { res.status(403).json({ code: 'CSRF' }); return false; }
  const controller = new AbortController(); const abort = () => controller.abort();
  req.once('aborted', abort); res.once('close', abort);
  try {
    const status = await scan(controller.signal);
    res.set('X-Attachment-Scan', status);
    return true;
  } catch (error) {
    if (!res.destroyed) res.status(error instanceof AttachmentScanError && error.code === 'INFECTED' ? 422 : 503).json({ code: error instanceof AttachmentScanError ? error.code : 'SCAN_UNAVAILABLE' });
    return false;
  } finally { req.off('aborted', abort); res.off('close', abort); }
}

/** Ownership must have been checked before this helper. Download remains a separate, inert response. */
export function approveAttachmentPreview(req: Request, res: Response, bytes: Uint8Array): Promise<boolean> {
  return approve(req, res, bytes.byteLength, signal => scanAttachment(bytes, signal));
}

/** The preview contract for a spooled attachment: scan the file, and only then
 * may the caller stream it (the file stays available for a Range response). */
export function approveAttachmentFilePreview(req: Request, res: Response, path: string, size: number): Promise<boolean> {
  return approve(req, res, size, signal => scanAttachmentFile(path, size, signal));
}
