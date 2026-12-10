import { query, withTransaction } from '../../db.js';
import type { PoolClient } from 'pg';
import { gmailFolderPathByLabelId, gmailLabelIdForPath } from './gmailMailSync.js';
import { gmailMoveIntent, gmailMoveMutationAdapter } from './gmailMailMutations.js';
import { googleApiFetch } from './googleApiClient.js';
import { runProviderMutation } from '../../providerMutationService.js';
import type { GoogleConfig } from '../../providerAuthService.js';
import { primaryFolderPathForGmailLabels } from './gmailLabels.js';

/**
 * Move and archive one Gmail API message, and re-home its local row.
 *
 * This is the single implementation behind every Gmail move — the bulk routes, spam
 * and ham, trash and the snooze wakeup — because the parts that matter (which label
 * the message leaves, which it enters, and what the local row then is) must not be
 * written twice.
 *
 * The property worth naming is the opposite of Graph's: a Gmail move **keeps the
 * message's identity**. Adding and removing labels does not re-identify the message,
 * so `provider_message_id` and the derived `uid` are untouched and only `folder` and
 * the stored label set change. That is also why the move is declared idempotent on
 * the mutation layer: re-applying a label change converges.
 */

export type MoveGmailMessageResult = { moved: true; folder: string } | { moved: false; code?: string };

/** The stored label set with one label added and others removed, in one statement. */
async function updateStoredLabels(client: PoolClient, input: {
  accountId: string;
  resourceId: string;
  addLabelIds: readonly string[];
  removeLabelIds: readonly string[];
  folder: string | null;
  /** The local path the message is leaving, so its label membership goes with it. */
  sourcePath?: string | null;
}): Promise<number> {
  if (input.folder === null) {
    // Gmail archive removes INBOX, not the remote message. Preserve the local identity
    // and mark the virtual All Mail/Archive state explicitly.
    const archived = await client.query(
      `UPDATE messages SET is_archived = true, provider_labels = (
         SELECT array_agg(DISTINCT label ORDER BY label)
           FROM unnest(COALESCE(provider_labels, '{}'::text[]) || $3::text[]) AS label
          WHERE NOT (label = ANY($4::text[]))
       ), synced_at = NOW()
       WHERE id = $1 AND account_id = $2`,
      [input.resourceId, input.accountId, [...input.addLabelIds], [...input.removeLabelIds]],
    );
    return archived.rowCount ?? 0;
  }
  const folder = input.folder;
  const updated = await client.query(
    `UPDATE messages
        SET folder = $3,
            provider_labels = (
              SELECT array_agg(DISTINCT label ORDER BY label)
                FROM unnest(COALESCE(provider_labels, '{}'::text[]) || $4::text[]) AS label
               WHERE NOT (label = ANY($5::text[]))
            ),
            synced_at = NOW()
      WHERE id = $1 AND account_id = $2`,
    [input.resourceId, input.accountId, folder, [...input.addLabelIds], [...input.removeLabelIds]],
  );
  if (updated.rowCount) {
    await client.query('UPDATE messages SET is_archived = false WHERE id = $1 AND account_id = $2', [input.resourceId, input.accountId]);
    // Keep label memberships in step with the label change: folder counts and
    // mailbox reads join message_labels, so a stale source row would keep counting
    // the message in the folder it just left. Unrelated labels are untouched.
    if (input.sourcePath && input.sourcePath !== folder) {
      await client.query('DELETE FROM message_labels WHERE message_id = $1 AND account_id = $2 AND folder_path = $3',
        [input.resourceId, input.accountId, input.sourcePath]);
    }
    for (const labelId of input.addLabelIds) {
      await client.query(`INSERT INTO message_labels(message_id, account_id, label_id, folder_path)
        VALUES($1,$2,$3,$4) ON CONFLICT(message_id,label_id) DO NOTHING`,
        [input.resourceId, input.accountId, labelId, folder]);
    }
  }
  return updated.rowCount ?? 0;
}

/**
 * Move one Gmail message to the label a local folder path projects onto.
 *
 * `sourcePath` is the local folder the message is leaving. It is resolved to the
 * label that folder projects from and removed in the same call, which is what makes
 * a move on Gmail a move rather than a copy: without it the message would simply
 * gain the destination label and stay where it was. Archiving does **not** come
 * through here — it names no destination — and uses {@link archiveGmailMessage}.
 */
export async function moveGmailMessageToLabel(input: {
  userId: string;
  accountId: string;
  connectionId: string;
  config: GoogleConfig;
  /** The local `messages.id`. */
  resourceId: string;
  providerMessageId: string;
  destinationPath: string;
  /** The local folder being left, when there is one. */
  sourcePath?: string | null;
  /**
   * The label id of each local path when a caller already resolved them for a
   * batch. Missing means this call resolves each path it needs.
   */
  labelIdsByPath?: ReadonlyMap<string, string>;
  /**
   * A caller that retries can pass a stable value so a replay answers from the
   * mutation journal instead of re-sending a label change that may already have
   * applied (and could undo a later edit). Defaults to now.
   */
  intentAt?: string;
  /**
   * Runs in the same transaction as the local move projection, so a caller's
   * bookkeeping cannot commit separately from the row it describes: either both
   * land or neither does.
   */
  onProjected?: (client: PoolClient, updated: number) => Promise<void>;
}): Promise<MoveGmailMessageResult> {
  const labelIdForPath = async (path: string): Promise<string | null> =>
    input.labelIdsByPath
      ? input.labelIdsByPath.get(path) ?? null
      : gmailLabelIdForPath({ connectionId: input.connectionId, accountId: input.accountId, path });
  const destinationLabelId = await labelIdForPath(input.destinationPath);
  // The destination label failing to resolve is NOT the message being gone: callers
  // distinguish a ghost (the provider answered RESOURCE_NOT_FOUND about the message
  // itself) from an unresolvable destination, so this failure carries its own code.
  if (!destinationLabelId) return { moved: false, code: 'DESTINATION_NOT_FOUND' };

  const sourceLabelId = input.sourcePath
    ? await labelIdForPath(input.sourcePath)
    : null;
  const removeLabelIds = sourceLabelId && sourceLabelId !== destinationLabelId ? [sourceLabelId] : [];
  const addLabelIds = [destinationLabelId];

  const payload = {
    providerMessageId: input.providerMessageId,
    addLabelIds,
    removeLabelIds,
    intentAt: input.intentAt ?? new Date().toISOString(),
  };
  const result = await runProviderMutation(
    {
      userId: input.userId,
      channel: 'web',
      operation: 'update',
      accountId: input.accountId,
      resourceId: input.resourceId,
      ...gmailMoveIntent(payload),
      payload,
      retry: { delaySeconds: 300 },
    },
    gmailMoveMutationAdapter({
      api: {
        userId: input.userId,
        connectionId: input.connectionId,
        config: input.config,
      },
    }),
  );
  if (result.status !== 'confirmed' && result.status !== 'accepted') {
    return { moved: false, ...(result.code ? { code: result.code } : {}) };
  }

  const updated = await withTransaction(async client => {
    const projected = await updateStoredLabels(client, {
      accountId: input.accountId,
      resourceId: input.resourceId,
      addLabelIds,
      removeLabelIds,
      folder: input.destinationPath,
      sourcePath: input.sourcePath ?? null,
    });
    if (projected > 0 && input.onProjected) await input.onProjected(client, projected);
    return projected;
  });
  if (updated === 0) {
    // A concurrent sync removed the row; the destination's next thread re-read
    // re-ingests it, so this is a warning rather than a failure.
    console.warn(`Gmail move: the local row ${input.resourceId} was gone before it could be re-homed`);
  }
  return { moved: true, folder: input.destinationPath };
}

export type GmailMoveState = {
  inSource: boolean;
  inDestination: boolean;
  sourceLabelId: string;
  destinationLabelId: string;
};

/**
 * Which side of a move a Gmail message is actually on, read from the provider.
 *
 * A move whose outcome is unknown may already have applied, and its journal entry
 * then replays the unknown outcome instead of calling Gmail again. This read is the
 * reconciliation that decides whether the move took effect, so the caller can
 * complete the wakeup or retry the label change with provider state as evidence
 * rather than blindly.
 */
export async function gmailMessageMoveState(input: {
  userId: string;
  accountId: string;
  connectionId: string;
  config: GoogleConfig;
  providerMessageId: string;
  sourcePath: string;
  destinationPath: string;
}): Promise<GmailMoveState | null> {
  const sourceLabelId = await gmailLabelIdForPath({ connectionId: input.connectionId, accountId: input.accountId, path: input.sourcePath });
  const destinationLabelId = await gmailLabelIdForPath({ connectionId: input.connectionId, accountId: input.accountId, path: input.destinationPath });
  if (!sourceLabelId || !destinationLabelId) return null;
  const message = await googleApiFetch<{ labelIds?: string[] }>(
    { userId: input.userId, connectionId: input.connectionId, config: input.config },
    `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(input.providerMessageId)}?format=minimal`,
  );
  const labels = Array.isArray(message.labelIds) ? message.labelIds : [];
  return {
    inSource: labels.includes(sourceLabelId),
    inDestination: labels.includes(destinationLabelId),
    sourceLabelId,
    destinationLabelId,
  };
}

export type ArchiveGmailMessageResult = { archived: true; folder: string | null } | { archived: false; code?: string };

/**
 * Archive one Gmail message: remove `INBOX`, and nothing else.
 *
 * Gmail has no Archive label and no "move to Archive" — archiving *is* leaving the
 * inbox, and the message keeps every other label it has. So the local row is not
 * filed anywhere new: its folder becomes the first of its remaining labels that is a
 * mailbox, or the row is removed when no label is one, which is the same archived
 * state the ingest path models. Inventing an "Archive" folder here would give the
 * application a place Gmail does not have.
 */
export async function archiveGmailMessage(input: {
  userId: string;
  accountId: string;
  connectionId: string;
  config: GoogleConfig;
  resourceId: string;
  providerMessageId: string;
  /**
   * The label id of each local path when a caller already resolved them for a
   * batch. Missing means this call reads the lookup itself.
   */
  pathByLabelId?: ReadonlyMap<string, string>;
}): Promise<ArchiveGmailMessageResult> {
  const payload = {
    providerMessageId: input.providerMessageId,
    addLabelIds: [] as string[],
    removeLabelIds: ['INBOX'],
    intentAt: new Date().toISOString(),
  };
  const result = await runProviderMutation(
    {
      userId: input.userId,
      channel: 'web',
      operation: 'update',
      accountId: input.accountId,
      resourceId: input.resourceId,
      ...gmailMoveIntent(payload),
      payload,
      retry: { delaySeconds: 300 },
    },
    gmailMoveMutationAdapter({
      api: {
        userId: input.userId,
        connectionId: input.connectionId,
        config: input.config,
      },
    }),
  );
  if (result.status !== 'confirmed' && result.status !== 'accepted') {
    return { archived: false, ...(result.code ? { code: result.code } : {}) };
  }

  const pathByLabelId = input.pathByLabelId ?? await gmailFolderPathByLabelId({ connectionId: input.connectionId, accountId: input.accountId });
  const stored = await query<{ provider_labels: string[] | null }>(
    'SELECT provider_labels FROM messages WHERE id = $1 AND account_id = $2',
    [input.resourceId, input.accountId],
  );
  const labels = (stored.rows[0]?.provider_labels ?? []).filter(label => label !== 'INBOX');
  const folder = stored.rows.length > 0 ? primaryFolderPathForGmailLabels(labels, pathByLabelId) : null;
  await withTransaction(client => updateStoredLabels(client, {
    accountId: input.accountId,
    resourceId: input.resourceId,
    addLabelIds: [],
    removeLabelIds: ['INBOX'],
    folder,
  }));
  return { archived: true, folder };
}
