import { describe, expect, it, vi } from 'vitest';
import { mailFlagAccountConcurrency, runBoundedMailFlagTasks } from './mailFlagState.js';

/** Track how many tasks of one account and of all accounts run at once. */
function observe<T extends { accountId: string; transport?: string | null }>(tasks: readonly T[], delayMs = 2) {
    const activeByAccount = new Map<string, number>();
    const peakByAccount = new Map<string, number>();
    let active = 0;
    let peak = 0;
    const run = vi.fn(async (task: T) => {
        const accountActive = (activeByAccount.get(task.accountId) ?? 0) + 1;
        activeByAccount.set(task.accountId, accountActive);
        peakByAccount.set(task.accountId, Math.max(peakByAccount.get(task.accountId) ?? 0, accountActive));
        active++;
        peak = Math.max(peak, active);
        await new Promise(resolve => setTimeout(resolve, delayMs));
        activeByAccount.set(task.accountId, (activeByAccount.get(task.accountId) ?? 1) - 1);
        active--;
    });
    return { run, peakByAccount, peak: () => peak };
}

describe('bounded mail flag dispatch', () => {
    it('never exceeds the IMAP connection pool for one account', async () => {
        const tasks = Array.from({ length: 10 }, (_, index) => ({ accountId: 'imap-account', transport: 'imap_smtp', index }));
        const observed = observe(tasks);
        await runBoundedMailFlagTasks(tasks, observed.run);
        expect(observed.run).toHaveBeenCalledTimes(10);
        expect(observed.peakByAccount.get('imap-account')).toBe(2);
        expect(observed.peak()).toBeLessThanOrEqual(6);
    });

    it('allows parallel HTTP provider work per account while keeping the global bound', async () => {
        const tasks = Array.from({ length: 12 }, (_, index) => ({ accountId: 'gmail-account', transport: 'gmail_api', index }));
        const observed = observe(tasks);
        await runBoundedMailFlagTasks(tasks, observed.run);
        expect(observed.peakByAccount.get('gmail-account')).toBe(4);
        expect(observed.peak()).toBeLessThanOrEqual(6);
    });

    it('keeps the global bound across several accounts', async () => {
        const tasks = Array.from({ length: 20 }, (_, index) => ({
            accountId: `account-${index % 4}`, transport: 'microsoft_graph', index,
        }));
        const observed = observe(tasks);
        await runBoundedMailFlagTasks(tasks, observed.run);
        expect(observed.peak()).toBeLessThanOrEqual(6);
        for (const peak of observed.peakByAccount.values()) expect(peak).toBeLessThanOrEqual(4);
    });

    it('stops starting tasks when the worker is asked to stop', async () => {
        const run = vi.fn(async () => {});
        await runBoundedMailFlagTasks([{ accountId: 'account', transport: 'gmail_api' }], run, { shouldStop: () => true });
        expect(run).not.toHaveBeenCalled();
    });

    it('propagates a failed task instead of dropping it', async () => {
        const failure = new Error('synthetic dispatch failure');
        await expect(runBoundedMailFlagTasks([
            { accountId: 'a', transport: 'gmail_api' },
            { accountId: 'b', transport: 'gmail_api' },
        ], async task => {
            if (task.accountId === 'b') throw failure;
        })).rejects.toBe(failure);
    });

    it('gives IMAP the tightest per-account cap', () => {
        expect(mailFlagAccountConcurrency('imap_smtp')).toBe(2);
        expect(mailFlagAccountConcurrency(null)).toBe(2);
        expect(mailFlagAccountConcurrency('gmail_api')).toBe(4);
        expect(mailFlagAccountConcurrency('microsoft_graph')).toBe(4);
    });
});
