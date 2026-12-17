import { query, withTransaction } from './db.js';
import { claimConversationIngestFailures } from './conversationIngestFailures.js';
import { resolveOwnIdentityAddresses } from './conversationIngestEnvelope.js';
import { _upsertConversationCopyWithClient, conversationSerializeKey } from './conversationPersistence.js';
import { providerIdentityForCopy } from './conversationProviderEnvelope.js';
import { toAppError } from '../utils/errors.js';

export async function retryConversationIngestFailures({ userId = null, limit = 25 }: Parameters<typeof claimConversationIngestFailures>[0] = {}) {
  const failures = await claimConversationIngestFailures({ userId, limit });
  const results = [];
  for (const failure of failures) {
    try {
      const owner = await query<{ account_id: string }>(
        `SELECT m.account_id FROM messages m JOIN email_accounts a ON a.id = m.account_id WHERE m.id = $1 AND a.user_id = $2`,
        [failure.message_row_id, failure.user_id],
      );
      if (owner.rows.length !== 1) throw new Error('Message row no longer exists');
      const serializeKey = conversationSerializeKey(failure.user_id, owner.rows[0].account_id);
      // P1-18: The retry path must use the SAME transaction client for identity
      // resolution, provider decision, and persistence. The previous implementation
      // used a pool-level query() to load the message row (outside any transaction),
      // then called upsertConversationCopy() which started its own transaction.
      // That created a TOCTOU gap: the message row could be deleted/modified between
      // the pool-level SELECT and the transactional FOR UPDATE inside upsert.
      //
      // Now we wrap the entire flow in a single serializable transaction:
      //   1. SELECT the message row FOR UPDATE (same client)
      //   2. resolveOwnIdentityAddresses with the same client
      //   3. _upsertConversationCopyWithClient with the same client
      // This mirrors the pattern used by conversationRebuild.js.
      const result = await withTransaction(async client => {
        const row = await client.query(
          `SELECT m.*, a.user_id, a.email_address, a.imap_host, a.protocol
             FROM messages m
             JOIN email_accounts a ON a.id = m.account_id
            WHERE m.id = $1 AND a.user_id = $2
            FOR UPDATE OF m`,
          [failure.message_row_id, failure.user_id],
        );
        if (row.rows.length !== 1) throw new Error('Message row no longer exists');
        const account = row.rows[0];
        const identities = await resolveOwnIdentityAddresses(client, account.account_id, account);
        const persistResult = await _upsertConversationCopyWithClient(client, row.rows[0], {
          identities,
          provider: providerIdentityForCopy(row.rows[0], row.rows[0]),
          userId: failure.user_id,
          // A rebuild repairs provisional legacy assignments; an ordinary
          // ingest retry must preserve them. The checkpoint already passed the
          // row, so the retry has to reach the same verdict the rebuild would.
          repairExisting: failure.operation === 'conversation-rebuild',
        });
        await client.query(
          // Only the claimed failure: an ordinary retry must not resolve a
          // rebuild failure that still needs the repair mode.
          'UPDATE conversation_ingest_failures SET resolved_at = NOW(), updated_at = NOW() WHERE id = $1 AND user_id = $2',
          [failure.id, failure.user_id],
        );
        return persistResult;
      }, { serializable: true, serializeKey });
      results.push({ id: failure.id, resolved: true, ...result });
    } catch (caught) {
      const error = toAppError(caught);
      results.push({ id: failure.id, resolved: false, error: error.message });
    }
  }
  return results;
}
