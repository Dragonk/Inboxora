import { describe, expect, it } from 'vitest';
import { TransferGate } from './transferGate.js';

describe('attachment transfer admission', () => {
  it('bounds transfers globally and per user, and releases exactly once', () => {
    const gate = new TransferGate(2, 1);
    const first = gate.tryAcquire('user-1');
    expect(first).not.toBeNull();
    // One transfer per user, even while a global slot is free.
    expect(gate.tryAcquire('user-1')).toBeNull();
    const second = gate.tryAcquire('user-2');
    expect(second).not.toBeNull();
    // Global cap reached.
    expect(gate.tryAcquire('user-3')).toBeNull();
    expect(gate.activeCount).toBe(2);
    first!();
    first!(); // idempotent: a finish and a close handler may both release
    expect(gate.activeCount).toBe(1);
    expect(gate.tryAcquire('user-3')).not.toBeNull();
    second!();
  });

  it('refuses invalid limits', () => {
    expect(() => new TransferGate(0)).toThrow(RangeError);
    expect(() => new TransferGate(1, 0)).toThrow(RangeError);
  });
});
