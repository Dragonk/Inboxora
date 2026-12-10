import type { EmailAccountRow } from './imapManager.js';
import { query } from './db.js';
import { enqueueMailFlagIntent, enqueueMailFlagIntentIfAbsent, enqueueMailFlagIntents, processMailFlagIntent } from './mailFlagState.js';
import type { MailFlagOutcome, MailFlagIntentInput, MailFlagPorts } from './mailFlagState.js';
export interface ImapFlagPort {
    pluginFacade?: unknown;
    setFlag(account: EmailAccountRow, uid: number | string, folder: string, flag: string, value: boolean, expectedUidValidity?: number | string | null): Promise<unknown>;
    _resolveFlagPush?(accountId: string, messageId: string, flag: string): void;
    _enqueueFlagPush?(accountId: string, messageId: string, flag: string, value: boolean): void | Promise<void>;
    readMessageFlags?(account: EmailAccountRow, uid: number | string, folder: string, expectedUidValidity: number | string | null): Promise<{
        isRead: boolean;
        isStarred: boolean;
    } | null>;
    broadcast?(event: {
        type: string;
        accountId: string;
        changes?: Array<{
            id: string;
            is_read: boolean;
            is_starred: boolean;
        }>;
    }, userId?: string): void;
}
export interface FlagWriteOptions {
    userId: string;
    account: EmailAccountRow;
    accountId: string;
    messageId: string;
    providerMessageId?: string | null;
    uid: number | string;
    folder: string;
    flag: string;
    value: boolean;
}
/** Every action, including a same-state click, persists a new generation before provider dispatch. */
export async function pushProviderMessageFlag(options: FlagWriteOptions & {
    manager: ImapFlagPort;
}): Promise<MailFlagOutcome> {
    const intent = await enqueueMailFlagIntent(options);
    if (!intent)
        return { status: 'permanent', code: 'RESOURCE_NOT_FOUND' };
    return processMailFlagIntent(intent.message_id, options.flag, { manager: options.manager }, intent.generation);
}
/** A large bulk action is accepted durably as one transaction. Only a bounded
 * slice is dispatched in the HTTP request; the worker owns the remaining rows.
 * A slow or failed provider never prevents later batch members from being saved. */
export async function pushProviderMessageFlags(inputs: readonly MailFlagIntentInput[], ports: MailFlagPorts,
    options: { immediateLimit?: number; timeBudgetMs?: number } = {}): Promise<Array<MailFlagOutcome & { id: string }>> {
    const intents = await enqueueMailFlagIntents(inputs);
    const outcomes: Array<MailFlagOutcome & { id: string }> = inputs.map((input, index) => ({ id: input.messageId,
        ...(intents[index] ? { status: 'pending' as const } : { status: 'permanent' as const, code: 'RESOURCE_NOT_FOUND' }) }));
    const jobs = new Map<string, { intent: NonNullable<typeof intents[number]>; indices: number[] }>();
    intents.forEach((intent, index) => {
        if (!intent) return;
        const key = `${intent.message_id}:${intent.flag}`;
        const job = jobs.get(key);
        if (job) job.indices.push(index); else jobs.set(key, { intent, indices: [index] });
    });
    const immediateLimit = Math.max(0, Math.min(25, Math.trunc(options.immediateLimit ?? 25)));
    const queue = [...jobs.values()].slice(0, immediateLimit);
    const budgetMs = Math.max(0, Math.min(2000, options.timeBudgetMs ?? 2000));
    const deadline = performance.now() + budgetMs;
    // The deadline bounds calls already started, not just the next loop turn: the
    // signal is handed to the provider call, so a hung Graph/Gmail request is
    // cancelled instead of holding the response for its own 20 s timeout. A
    // cancelled write is left outcome_unknown for readback, never retried.
    const deadlineController = new AbortController();
    const deadlineTimer = setTimeout(() => deadlineController.abort(), budgetMs);
    deadlineTimer.unref?.();
    const batchPorts: MailFlagPorts = {
        ...ports,
        signal: ports.signal ? AbortSignal.any([ports.signal, deadlineController.signal]) : deadlineController.signal,
    };
    const deadlineReached = new Promise<null>(resolve => {
        if (deadlineController.signal.aborted) resolve(null);
        else deadlineController.signal.addEventListener('abort', () => resolve(null), { once: true });
    });
    let next = 0;
    try {
        await Promise.all(Array.from({ length: Math.min(3, queue.length) }, async () => {
            while (next < queue.length && performance.now() < deadline && !ports.shouldStop?.()) {
                const job = queue[next++];
                let result: MailFlagOutcome | null;
                try {
                    result = await Promise.race([
                        processMailFlagIntent(job.intent.message_id, job.intent.flag, batchPorts, job.intent.generation),
                        deadlineReached,
                    ]);
                } catch (error) {
                    // A persisted writing claim remains readback-only after expiry.
                    // Do not replay it or lose the rest of the already-durable batch.
                    console.error('Mail flag batch item requires reconciliation:', error instanceof Error ? error.message : error);
                    result = { status: 'outcome_unknown', code: 'MUTATION_OUTCOME_UNKNOWN' };
                }
                // null means the deadline won the race. The write was started, so its
                // outcome is unknown: report that (never a retryable failure) and leave
                // the durable intent to the worker's readback.
                if (!result) {
                    for (const index of job.indices) outcomes[index] = { id: inputs[index].messageId, status: 'outcome_unknown', code: 'MUTATION_OUTCOME_UNKNOWN' };
                    continue;
                }
                for (const index of job.indices) outcomes[index] = { id: inputs[index].messageId, ...result };
            }
        }));
    } finally {
        clearTimeout(deadlineTimer);
    }
    return outcomes;
}
const nativePort: ImapFlagPort = {
    async setFlag() { throw new Error('Native flag intent cannot dispatch IMAP'); },
    _resolveFlagPush() { },
    _enqueueFlagPush() { throw new Error('Native flag intent must be persisted before dispatch'); },
};
type NativeOptions = Omit<FlagWriteOptions, 'uid' | 'folder'>;
export async function pushGraphMessageFlag(options: NativeOptions): Promise<MailFlagOutcome> {
    return pushProviderMessageFlag({ ...options, uid: 0, folder: '', manager: nativePort });
}
export async function pushGmailMessageFlag(options: NativeOptions): Promise<MailFlagOutcome> {
    return pushProviderMessageFlag({ ...options, uid: 0, folder: '', manager: nativePort });
}
/**
 * Retry the flag intent the journal already holds instead of reserving a new generation.
 *
 * A cleanup retry (the wakeup record could not be deleted after its unread write)
 * must not enqueue again: a new generation would override a later user action such as
 * marking the message read. A terminal row is reported by its settled outcome rather
 * than as pending, so a failed write is not mistaken for durable work. Returns null
 * when no intent exists, so the caller can enqueue only when the earlier write was
 * never persisted.
 */
export async function resumeGmailMessageFlag(options: NativeOptions): Promise<MailFlagOutcome | null> {
    const existing = await query<{ status: string; code: string | null }>(
        'SELECT status, code FROM mail_flag_intents WHERE message_id = $1 AND flag = $2',
        [options.messageId, options.flag],
    );
    const row = existing.rows[0];
    if (!row) return null;
    if (row.status === 'confirmed') return { status: 'confirmed' };
    // A reconciled write is settled successfully: the provider state already
    // matches the intent. Report it as processMailFlagIntent does, not as a
    // permanent rejection, or cleanup would keep the record forever.
    if (row.status === 'reconciled') return { status: 'outcome_unknown', code: row.code ?? 'RECONCILED_PROVIDER_STATE' };
    if (!['pending', 'writing', 'readback'].includes(row.status)) {
        return { status: 'permanent', ...(row.code ? { code: row.code } : {}) };
    }
    return processMailFlagIntent(options.messageId, options.flag, { manager: nativePort });
}
/**
 * Persist the recovery unread write only when the journal has no intent for it,
 * then process it.
 *
 * Recovery must not reserve a newer generation: if a user read committed after
 * the caller's lookup, an upsert would replace it with an unread write. Inserting
 * if absent leaves that row alone and resumes it instead.
 */
export async function recoverGmailMessageFlag(options: NativeOptions): Promise<MailFlagOutcome> {
    const intent = await enqueueMailFlagIntentIfAbsent({
        userId: options.userId,
        accountId: options.accountId,
        messageId: options.messageId,
        flag: options.flag,
        value: options.value,
    });
    if (!intent) return await resumeGmailMessageFlag(options) ?? { status: 'permanent', code: 'RESOURCE_NOT_FOUND' };
    return processMailFlagIntent(intent.message_id, intent.flag, { manager: nativePort }, intent.generation);
}
export function mailFlagResponse(outcomes: Array<MailFlagOutcome & {
    id: string;
}>) {
    return {
        ok: true,
        updated: outcomes.filter(row => row.status === 'confirmed').map(row => row.id),
        pending: outcomes.filter(row => !['confirmed', 'permanent', 'conflict'].includes(row.status)).map(row => row.id),
        failed: outcomes.filter(row => ['permanent', 'conflict'].includes(row.status)).map(row => row.id),
        outcomes,
    };
}
