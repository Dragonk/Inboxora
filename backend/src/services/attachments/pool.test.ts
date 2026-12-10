import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
const { createWorker } = vi.hoisted(() => ({ createWorker: vi.fn() }));
vi.mock('node:worker_threads', () => ({ Worker: class { constructor(...args: unknown[]) { return createWorker(...args); } } }));
import { runAttachmentWorker } from './pool.js';

afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });
describe('worker failures retain their public error category', () => {
  it.each([['ERR_WORKER_OUT_OF_MEMORY', 'LIMIT'], ['OTHER', 'CORRUPT']])('%s returns %s without private diagnostics', async (code, expected) => {
    const worker = Object.assign(new EventEmitter(), { terminate: vi.fn(async () => 1) });
    createWorker.mockReturnValue(worker);
    const operation = runAttachmentWorker({ action: 'probe', bytes: new Uint8Array([1]) }, new AbortController().signal);
    const assertion = expect(operation).rejects.toMatchObject({ code: expected, message: expected });
    worker.emit('error', Object.assign(new Error('private document details'), { code }));
    worker.emit('exit', 1);
    await assertion;
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });
  it('terminates timed-out parsing and returns LIMIT', async () => {
    vi.useFakeTimers();
    const worker = Object.assign(new EventEmitter(), { terminate: vi.fn(async () => 1) });
    createWorker.mockReturnValue(worker);
    const operation = runAttachmentWorker({ action: 'probe', bytes: new Uint8Array([1]) }, new AbortController().signal);
    const assertion = expect(operation).rejects.toMatchObject({ code: 'LIMIT' });
    await vi.advanceTimersByTimeAsync(15000); await assertion;
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });
});
describe('worker input is moved, not cloned, when it owns its buffer', () => {
  it('transfers the input ArrayBuffer', async () => {
    const worker = Object.assign(new EventEmitter(), { terminate: vi.fn(async () => 1) });
    createWorker.mockReturnValue(worker);
    const bytes = new Uint8Array(new ArrayBuffer(64));
    const operation = runAttachmentWorker({ action: 'probe', bytes }, new AbortController().signal);
    const assertion = expect(operation).rejects.toMatchObject({ code: 'CORRUPT' });
    const options = createWorker.mock.calls[0][1] as { transferList?: ArrayBuffer[] };
    expect(options.transferList).toEqual([bytes.buffer]);
    worker.emit('exit', 1);
    await assertion;
  });
  it('does not transfer a view whose buffer may be shared', async () => {
    const worker = Object.assign(new EventEmitter(), { terminate: vi.fn(async () => 1) });
    createWorker.mockReturnValue(worker);
    const bytes = new Uint8Array(new ArrayBuffer(64), 8, 16);
    const operation = runAttachmentWorker({ action: 'probe', bytes }, new AbortController().signal);
    const assertion = expect(operation).rejects.toMatchObject({ code: 'CORRUPT' });
    const options = createWorker.mock.calls[0][1] as { transferList?: ArrayBuffer[] };
    expect(options.transferList).toEqual([]);
    worker.emit('exit', 1);
    await assertion;
  });
  it('transfers the pre-sized upload buffer even when the file is a shorter view', async () => {
    const worker = Object.assign(new EventEmitter(), { terminate: vi.fn(async () => 1) });
    createWorker.mockReturnValue(worker);
    const buffer = new ArrayBuffer(128);
    const bytes = new Uint8Array(buffer, 0, 32);
    const operation = runAttachmentWorker({ action: 'probe', bytes, transferBuffer: buffer }, new AbortController().signal);
    const assertion = expect(operation).rejects.toMatchObject({ code: 'CORRUPT' });
    const options = createWorker.mock.calls[0][1] as { transferList?: ArrayBuffer[]; workerData: Record<string, unknown> };
    expect(options.transferList).toEqual([buffer]);
    // The hint itself is not document data and is not sent to the worker.
    expect(options.workerData).not.toHaveProperty('transferBuffer');
    worker.emit('exit', 1);
    await assertion;
  });
});
