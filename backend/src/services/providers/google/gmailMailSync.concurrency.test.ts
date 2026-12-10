// Serialization and maintenance gating (audit C8/C6) without PostgreSQL: the
// per-account queue is exercised directly, because overlapping label and message
// syncs is exactly what the two different leases could not prevent.

import { describe, expect, it } from 'vitest';
import { gmailMaintenanceDue, withGmailAccountLock } from './gmailMailSync.js';

describe('Gmail per-account serialization', () => {
  it('runs label and message work for one account one at a time, in request order', async () => {
    const order: string[] = [];
    const first = withGmailAccountLock('account-a', async () => {
      order.push('label:start');
      await new Promise(resolve => setTimeout(resolve, 10));
      order.push('label:end');
    });
    const second = withGmailAccountLock('account-a', async () => { order.push('message:start'); });
    await Promise.all([first, second]);
    expect(order).toEqual(['label:start', 'label:end', 'message:start']);
  });

  it('does not serialize different accounts', async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const first = withGmailAccountLock('account-a', async () => {
      order.push('a:start');
      await gate;
      order.push('a:end');
    });
    const second = withGmailAccountLock('account-b', async () => { order.push('b:run'); });
    await second;
    expect(order).toEqual(['a:start', 'b:run']);
    release();
    await first;
  });

  it('a failed holder does not block the next one', async () => {
    await expect(withGmailAccountLock('account-c', async () => { throw new Error('failed'); })).rejects.toThrow('failed');
    await expect(withGmailAccountLock('account-c', async () => 'next')).resolves.toBe('next');
  });
});

describe('Gmail maintenance gating', () => {
  it('is due after the interval, and always for an account never seen', () => {
    const last = new Map([['account-a', 1_000]]);
    expect(gmailMaintenanceDue(last, 'account-a', 500, 1_400)).toBe(false);
    expect(gmailMaintenanceDue(last, 'account-a', 500, 1_500)).toBe(true);
    expect(gmailMaintenanceDue(last, 'account-b', 500, 1_000)).toBe(true);
    // An explicit zero interval keeps the old always-run behaviour.
    expect(gmailMaintenanceDue(last, 'account-a', 0, 1_000)).toBe(true);
  });
});
