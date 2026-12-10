import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runNativeProcessor } from './nativeProcessor.js';

// A stand-in for preview/process.py: the parser under test only cares about the
// stdout protocol (JSON header line, then exactly byteLength bytes).
let directory = '';
let script = '';
let previous: string | undefined;

async function fakeChild(source: string): Promise<void> {
  script = join(directory, 'fake-python');
  await writeFile(script, `#!/bin/sh\ncat >/dev/null\n${source}\n`);
  await chmod(script, 0o755);
  process.env.ATTACHMENT_PREVIEW_PYTHON = script;
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'inboxora-native-test-'));
  previous = process.env.ATTACHMENT_PREVIEW_PYTHON;
});

afterEach(async () => {
  if (previous === undefined) delete process.env.ATTACHMENT_PREVIEW_PYTHON; else process.env.ATTACHMENT_PREVIEW_PYTHON = previous;
  await rm(directory, { recursive: true, force: true });
});

const input = (bytes = Buffer.from('input')) => ({ action: 'archive-extract' as const, bytes: new Uint8Array(bytes), entry: 'inner.txt' });

describe('native processor stdout protocol', () => {
  it('writes the declared payload into one exact buffer', async () => {
    await fakeChild(`printf '{"byteLength":6,"filename":"inner.txt"}'; sleep 0.05; printf '\\n'; printf 'abc'; sleep 0.05; printf 'def'`);
    const result = await runNativeProcessor(input(), new AbortController().signal);
    expect(Buffer.from(result.bytes!).toString()).toBe('abcdef');
    expect(result.filename).toBe('inner.txt');
  });

  it('accepts a large payload delivered in many chunks', async () => {
    await fakeChild(`printf '{"byteLength":102400}'; printf '\\n'; i=0; while [ $i -lt 100 ]; do head -c 1024 /dev/zero | tr '\\0' 'x'; i=$((i+1)); done`);
    const result = await runNativeProcessor(input(), new AbortController().signal);
    expect(result.bytes).toHaveLength(102400);
    expect(result.bytes![0]).toBe('x'.charCodeAt(0));
    expect(result.bytes![102399]).toBe('x'.charCodeAt(0));
  });

  it('maps a declared error and refuses a truncated or overlong payload', async () => {
    await fakeChild(`printf '{"error":"ENCRYPTED_ZIP"}\\n'`);
    await expect(runNativeProcessor(input(), new AbortController().signal)).rejects.toMatchObject({ code: 'ENCRYPTED_ZIP' });
    await fakeChild(`printf '{"byteLength":10}\\nshort'`);
    await expect(runNativeProcessor(input(), new AbortController().signal)).rejects.toMatchObject({ code: 'CORRUPT' });
    await fakeChild(`printf '{"byteLength":2}\\ntoo long'`);
    await expect(runNativeProcessor(input(), new AbortController().signal)).rejects.toMatchObject({ code: 'LIMIT' });
  });

  it('refuses a failed child and an abort', async () => {
    await fakeChild(`printf '{"byteLength":0}\\n'; exit 3`);
    await expect(runNativeProcessor(input(), new AbortController().signal)).rejects.toMatchObject({ code: 'CORRUPT' });
    await fakeChild(`sleep 5`);
    const controller = new AbortController();
    const operation = runNativeProcessor(input(), controller.signal);
    controller.abort();
    await expect(operation).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});
