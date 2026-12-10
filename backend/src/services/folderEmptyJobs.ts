import { randomUUID } from 'node:crypto';
import { query } from './db.js';
import { toAppError } from '../utils/errors.js';
import { mapConcurrent } from '../utils/mapConcurrent.js';
import { deleteGraphMessagePermanently } from './providers/microsoft/graphMailMove.js';
import { deleteGmailMessagePermanently } from './providers/google/gmailMailMutations.js';
import { immutableIdsEnabled } from './providers/microsoft/graphMessageIdType.js';
import { microsoftConfigFromEnv, googleConfigFromEnv } from './providerAuthService.js';
import type { EmailAccountRow, ImapManager } from './imapManager.js';

/**
 * Durable sweep of a native folder.
 *
 * The provider has no "empty this folder" call, so the work is one DELETE per
 * message. Persisting the cursor before the next page means a restart resumes
 * instead of losing the job, and local rows are removed as deletions are
 * confirmed instead of only after the whole folder finished.
 */
const PAGE_SIZE = 50;
const DELETE_CONCURRENCY = 4;
const LEASE_SECONDS = 180;

export interface FolderEmptyJobRow {
  id: string;
  user_id: string;
  account_id: string;
  folder: string;
  state: 'pending' | 'running' | 'completed' | 'failed';
  cursor: string | null;
  attempted: number;
  removed: number;
  refused: number;
  error: string | null;
}

/** Jobs started in this process, so a resume and a fresh request cannot run one twice. */
const runningJobs = new Map<string, Promise<void>>();

interface ResumableJobRow extends FolderEmptyJobRow {
  account_row_id: string;
  mail_transport?: string | null;
  provider_connection_id?: string | null;
  folder_mappings?: EmailAccountRow['folder_mappings'];
  email_address?: string;
}

function asAccount(row: ResumableJobRow): EmailAccountRow {
  return {
    id: row.account_row_id,
    user_id: row.user_id,
    mail_transport: row.mail_transport ?? null,
    provider_connection_id: row.provider_connection_id ?? null,
    folder_mappings: row.folder_mappings ?? null,
    email_address: row.email_address,
  };
}

function folderEmptiedEvent(job: FolderEmptyJobRow, ok: boolean) {
  return {
    type: 'folder_emptied',
    accountId: job.account_id,
    folder: job.folder,
    ok,
    removed: job.removed,
    refused: job.refused,
  };
}

/**
 * Persist a new sweep (or a fresh one after the previous finished) and start it.
 *
 * The unique (account_id, folder) row is the cross-process guard: a second click
 * or device finds the active job instead of starting a second sweep.
 */
export async function startEmptyFolderJob(input: {
  userId: string;
  account: EmailAccountRow;
  folder: string;
  imapManager: ImapManager;
}): Promise<{ job: FolderEmptyJobRow; alreadyRunning: boolean }> {
  const inserted = await query<FolderEmptyJobRow>(
    `INSERT INTO mail_folder_empty_jobs (user_id, account_id, folder)
     VALUES ($1, $2, $3)
     ON CONFLICT (account_id, folder) DO UPDATE
       SET state = 'pending', cursor = NULL, attempted = 0, removed = 0, refused = 0,
           error = NULL, lease_token = NULL, lease_until = NULL, updated_at = NOW()
       WHERE mail_folder_empty_jobs.state IN ('completed', 'failed')
     RETURNING *`,
    [input.userId, input.account.id, input.folder],
  );
  if (!inserted.rows.length) {
    const existing = await query<FolderEmptyJobRow>(
      'SELECT * FROM mail_folder_empty_jobs WHERE account_id = $1 AND folder = $2',
      [input.account.id, input.folder],
    );
    const job = existing.rows[0];
    if (!job) throw new Error('Empty folder job disappeared while starting');
    return { job, alreadyRunning: true };
  }
  const job = inserted.rows[0]!;
  void runEmptyFolderJob(job, input.account, input.imapManager);
  return { job, alreadyRunning: false };
}

/** Resume unfinished sweeps after a restart (their lease expired with the old process). */
export async function resumeEmptyFolderJobs(imapManager: ImapManager): Promise<void> {
  const rows = await query<ResumableJobRow>(
    `SELECT j.id, j.user_id, j.account_id, j.folder, j.state, j.cursor,
            j.attempted, j.removed, j.refused, j.error,
            a.id AS account_row_id, a.mail_transport, a.provider_connection_id,
            a.folder_mappings, a.email_address
       FROM mail_folder_empty_jobs j
       JOIN email_accounts a ON a.id = j.account_id AND a.user_id = j.user_id
      WHERE j.state IN ('pending', 'running')
        AND (j.lease_until IS NULL OR j.lease_until < NOW())
      ORDER BY j.created_at`,
  );
  for (const row of rows.rows) {
    void runEmptyFolderJob(row, asAccount(row), imapManager);
  }
}

type DeleteOutcome = 'removed' | 'refused';

async function deleteProviderMessage(
  job: FolderEmptyJobRow,
  account: EmailAccountRow,
  message: { id: string; provider_message_id: string },
  immutableIds: boolean,
): Promise<DeleteOutcome> {
  try {
    if (account.mail_transport === 'microsoft_graph') {
      if (!account.provider_connection_id) return 'refused';
      const result = await deleteGraphMessagePermanently({
        userId: job.user_id, accountId: account.id, connectionId: account.provider_connection_id,
        config: microsoftConfigFromEnv(), immutableIds,
        resourceId: message.id, providerMessageId: message.provider_message_id,
      });
      // A provider 404 means the message is already gone: the local row is a ghost
      // (this is exactly the crash-after-delete-before-local-cleanup case).
      return result.deleted || result.code === 'RESOURCE_NOT_FOUND' ? 'removed' : 'refused';
    }
    if (!account.provider_connection_id) return 'refused';
    const result = await deleteGmailMessagePermanently({
      userId: job.user_id, accountId: account.id, connectionId: account.provider_connection_id,
      config: googleConfigFromEnv(), resourceId: message.id, providerMessageId: message.provider_message_id,
    });
    return result.deleted || result.code === 'RESOURCE_NOT_FOUND' ? 'removed' : 'refused';
  } catch (caught) {
    // An unconfirmed delete is refused, never retried as if it were safe: the
    // provider journal keeps the uncertainty and the row stays for reconciliation.
    console.error(`empty-folder: provider delete failed for ${message.id}:`, toAppError(caught).message);
    return 'refused';
  }
}

async function runEmptyFolderJob(job: FolderEmptyJobRow, account: EmailAccountRow, imapManager: ImapManager): Promise<void> {
  const existing = runningJobs.get(job.id);
  if (existing) return existing;
  const run = (async () => {
    const token = randomUUID();
    const claimed = await query<FolderEmptyJobRow>(
      `UPDATE mail_folder_empty_jobs
          SET state = 'running', lease_token = $2,
              lease_until = NOW() + make_interval(secs => $3), updated_at = NOW()
        WHERE id = $1 AND state IN ('pending', 'running')
          AND (lease_until IS NULL OR lease_until < NOW())
        RETURNING *`,
      [job.id, token, LEASE_SECONDS],
    );
    const claimedJob = claimed.rows[0];
    if (!claimedJob) return;

    let cursor = claimedJob.cursor;
    let removed = claimedJob.removed;
    let refused = claimedJob.refused;
    let attempted = claimedJob.attempted;
    const immutableIds = account.mail_transport === 'microsoft_graph' && account.provider_connection_id
      ? await immutableIdsEnabled(account.provider_connection_id)
      : false;

    try {
      for (;;) {
        const page = await query<{ id: string; provider_message_id: string }>(
          `SELECT id, provider_message_id FROM messages
            WHERE account_id = $1 AND folder = $2 AND provider_message_id IS NOT NULL
              AND ($3::uuid IS NULL OR id > $3::uuid)
            ORDER BY id
            LIMIT $4`,
          [account.id, job.folder, cursor, PAGE_SIZE],
        );
        if (!page.rows.length) break;
        const outcomes = await mapConcurrent(page.rows, DELETE_CONCURRENCY, message => deleteProviderMessage(claimedJob, account, message, immutableIds));
        const removedIds = page.rows.filter((_message, index) => outcomes[index] === 'removed').map(message => message.id);
        const pageRefused = outcomes.filter(outcome => outcome === 'refused').length;
        // Confirmed deletions disappear locally right away; refused rows stay for
        // the next delta/reconciliation instead of pretending the folder is empty.
        if (removedIds.length) {
          await query('DELETE FROM messages WHERE id = ANY($1::uuid[]) AND account_id = $2', [removedIds, account.id]);
        }
        cursor = page.rows[page.rows.length - 1]!.id;
        removed += removedIds.length;
        refused += pageRefused;
        attempted += page.rows.length;
        await query(
          `UPDATE mail_folder_empty_jobs
              SET cursor = $2, attempted = $3, removed = $4, refused = $5,
                  lease_until = NOW() + make_interval(secs => $6), updated_at = NOW()
            WHERE id = $1 AND lease_token = $7`,
          [job.id, cursor, attempted, removed, refused, LEASE_SECONDS, token],
        );
      }
      const completed: FolderEmptyJobRow = { ...claimedJob, cursor, removed, refused, attempted, state: 'completed' };
      await query(
        `UPDATE mail_folder_empty_jobs
            SET state = 'completed', lease_token = NULL, lease_until = NULL, updated_at = NOW()
          WHERE id = $1 AND lease_token = $2`,
        [job.id, token],
      );
      if (refused === 0) {
        await query('UPDATE folders SET total_count = 0, unread_count = 0 WHERE account_id = $1 AND path = $2', [account.id, job.folder]);
      }
      imapManager.broadcast(folderEmptiedEvent(completed, refused === 0), job.user_id);
      imapManager.broadcast({ type: 'sync_complete', accountId: account.id }, job.user_id);
    } catch (caught) {
      const message = toAppError(caught).message;
      console.error(`Async emptyFolder failed for ${job.folder}:`, message);
      await query(
        `UPDATE mail_folder_empty_jobs
            SET state = 'failed', error = $2, lease_token = NULL, lease_until = NULL, updated_at = NOW()
          WHERE id = $1 AND lease_token = $3`,
        [job.id, message, token],
      ).catch(() => {});
      imapManager.broadcast(folderEmptiedEvent({ ...claimedJob, removed, refused }, false), job.user_id);
    }
  })();
  runningJobs.set(job.id, run);
  try {
    await run;
  } finally {
    runningJobs.delete(job.id);
  }
}
