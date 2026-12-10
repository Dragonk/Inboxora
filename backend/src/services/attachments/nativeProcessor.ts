import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AttachmentProcessingError, FILE_LIMIT, type ProcessingInput, type ProcessingOutput } from './processing.js';

/** No shell, temporary documents or inherited application secrets. The child is
 * owned directly by this request, so cancellation cannot orphan it in a worker. */
export function runNativeProcessor(input: ProcessingInput, signal: AbortSignal): Promise<ProcessingOutput> {
  signal.throwIfAborted();
  if (!['signatures', 'archive-index', 'archive-extract'].includes(input.action) || input.bytes.length > FILE_LIMIT) {
    return Promise.reject(new AttachmentProcessingError('INVALID_INPUT'));
  }
  const options = { action: input.action, entry: input.entry, filename: input.filename, remaining: input.remaining };
  const header = Buffer.from(JSON.stringify(options) + '\n');
  if (header.length > 8192) return Promise.reject(new AttachmentProcessingError('INVALID_INPUT'));
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, LANG: 'C.UTF-8', PYTHONDONTWRITEBYTECODE: '1' };
  for (const key of ['PDF_SIGNATURE_TRUST_ROOTS', 'PDF_SIGNATURE_REVOCATION_DIR', 'PDF_SIGNATURE_ONLINE', 'PDF_SIGNATURE_EUTL', 'PDF_SIGNATURE_EUTL_CACHE']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.ATTACHMENT_PREVIEW_PYTHON || 'python3', ['-B', fileURLToPath(new URL('../../../preview/process.py', import.meta.url))], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let settled = false;
    // The child declares its payload length in the header line, so stdout is
    // written into one exactly sized buffer: no chunk array and no Buffer.concat
    // copy of the whole output at the end.
    let headerBuffer: Buffer | undefined;
    let output: Buffer | undefined;
    let written = 0;
    let meta: Record<string, unknown> | undefined;
    const headerChunks: Buffer[] = []; let headerLength = 0;
    const finish = (error?: Error, result?: ProcessingOutput) => {
      if (settled) return; settled = true; clearTimeout(timer); signal.removeEventListener('abort', abort);
      if (child.exitCode === null) child.kill('SIGKILL');
      headerChunks.length = 0; headerBuffer = undefined; output = undefined;
      if (error) reject(error); else if (result) resolve(result); else reject(new AttachmentProcessingError('CORRUPT'));
    };
    const abort = () => finish(new AttachmentProcessingError('CANCELLED'));
    const timer = setTimeout(() => finish(new AttachmentProcessingError('LIMIT')), 28000);
    signal.addEventListener('abort', abort, { once: true });
    child.stderr.resume();
    child.once('error', () => finish(new AttachmentProcessingError('UNSUPPORTED')));
    child.stdin.on('error', () => { /* exit/error reports the child outcome; never log document bytes */ });
    const accept = (chunk: Buffer) => {
      if (output) {
        if (written + chunk.length > output.length) throw new AttachmentProcessingError('LIMIT');
        chunk.copy(output, written); written += chunk.length; return;
      }
      headerChunks.push(chunk); headerLength += chunk.length;
      if (headerLength > 4 * 1024 * 1024 + 1) throw new AttachmentProcessingError('LIMIT');
      if (!chunk.includes(10)) return;
      const joined = Buffer.concat(headerChunks, headerLength);
      const newline = joined.indexOf(10);
      if (newline < 1 || newline > 4 * 1024 * 1024) throw new AttachmentProcessingError('CORRUPT');
      const parsed: unknown = JSON.parse(joined.subarray(0, newline).toString());
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new AttachmentProcessingError('CORRUPT');
      const record = parsed as Record<string, unknown>;
      if ('error' in record) {
        const allowed = ['LIMIT', 'CORRUPT', 'INVALID_INPUT', 'UNSUPPORTED', 'ENCRYPTED_ZIP'] as const;
        throw new AttachmentProcessingError(allowed.find(value => value === record.error) || 'CORRUPT');
      }
      if (!('byteLength' in record) || !Number.isInteger(record.byteLength) || (record.byteLength as number) < 0
        || newline + 1 + (record.byteLength as number) > FILE_LIMIT + 4 * 1024 * 1024) throw new AttachmentProcessingError('LIMIT');
      meta = record; headerBuffer = joined.subarray(0, newline + 1);
      output = Buffer.allocUnsafe(newline + 1 + (record.byteLength as number));
      if (joined.length > output.length) throw new AttachmentProcessingError('LIMIT');
      joined.copy(output, 0); written = joined.length;
      headerChunks.length = 0;
    };
    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return;
      try { accept(chunk); }
      catch (error) { finish(error instanceof AttachmentProcessingError ? error : new AttachmentProcessingError('CORRUPT')); }
    });
    child.once('close', (code, killedBy) => {
      if (settled) return;
      if (killedBy || code !== 0) return finish(new AttachmentProcessingError(killedBy ? 'LIMIT' : 'CORRUPT'));
      try {
        if (!output || !meta || !headerBuffer || written !== output.length) throw new Error();
        if (input.action === 'archive-extract') {
          return finish(undefined, { bytes: output.subarray(headerBuffer.length), filename: 'filename' in meta && typeof meta.filename === 'string' ? meta.filename : 'attachment' });
        }
        if (!('json' in meta) || !meta.json || typeof meta.json !== 'object' || Array.isArray(meta.json)) throw new Error();
        finish(undefined, { json: meta.json as Record<string, unknown> });
      } catch { finish(new AttachmentProcessingError('CORRUPT')); }
    });
    child.stdin.write(header); child.stdin.end(input.bytes);
  });
}
