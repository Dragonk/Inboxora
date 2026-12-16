import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { query } from './db.js';
import { upsertConversationCopy } from './conversationPersistence.js';

/**
 * Provider identity and parent-edge integrity on the real persistence path.
 *
 * `messages_provider_identity_key` is UNIQUE (account_id, provider_message_id),
 * which is only a valid model for the native transports. Gmail over IMAP returns
 * the same X-GM-MSGID for every folder/label copy of one message, so writing it
 * made the second copy's whole projection transaction fail with 23505.
 *
 * Run against a migrated test database:
 *   DB_HOST=127.0.0.1 DB_PORT=55432 DB_NAME=<db> DB_USER=mailflow_test DB_PASSWORD=mailflow_test \
 *     npx vitest run src/services/conversationImapIdentity.integration.test.ts
 */

const hasPg = process.env.DB_HOST && process.env.DB_NAME;
const describeOrSkip = hasPg ? describe : describe.skip;

const userId = randomUUID();
let uid = 0;

async function createAccount(mailTransport: string, host = 'imap.gmail.com'): Promise<string> {
  const id = randomUUID();
  await query(
    `INSERT INTO email_accounts(id,user_id,name,email_address,protocol,imap_host,mail_transport)
     VALUES($1,$2,'Gmail','me@gmail.example','imap',$3,$4)`,
    [id, userId, host, mailTransport],
  );
  return id;
}

async function insertCopy(accountId: string, folder: string, messageId: string): Promise<Record<string, unknown>> {
  uid += 1;
  return (await query(
    `INSERT INTO messages(account_id, uid, folder, message_id, subject, from_email, to_addresses, date, snippet, is_read)
     VALUES($1,$2,$3,$4,'Synthetic subject','sender@example.test','[{"address":"me@gmail.example"}]','2026-01-01T00:00:00Z'::timestamptz,'Synthetic snippet',false)
     RETURNING *`,
    [accountId, uid, folder, messageId],
  )).rows[0];
}

beforeAll(async () => {
  if (!hasPg) return;
  await query('INSERT INTO users(id, username, password_hash) VALUES($1,$2,$3)', [userId, `imap-identity-${userId}`, 'unused']);
});

afterAll(async () => {
  if (!hasPg) return;
  await query('DELETE FROM users WHERE id=$1', [userId]);
});

describeOrSkip('Gmail IMAP provider identity (PostgreSQL)', () => {
  it('projects two folder copies that share X-GM-MSGID without a unique violation', async () => {
    const accountId = await createAccount('imap_smtp');
    const messageId = `<self-sent-${randomUUID()}@gmail.example>`;
    const inbox = await insertCopy(accountId, 'INBOX', messageId);
    const sent = await insertCopy(accountId, '[Gmail]/Sent Mail', messageId);

    const provider = {
      provider: 'gmail', isStrong: true, source: 'persisted-provider-thread',
      providerThreadId: 'gmail-thread-1', providerMessageId: 'gmail-message-1',
      namespace: `gmail:${accountId}:imap.gmail.com`,
    };
    const first = await upsertConversationCopy(inbox, { userId, identities: ['me@gmail.example'], provider });
    // The second copy used to abort here: duplicate key value violates unique
    // constraint "messages_provider_identity_key".
    const second = await upsertConversationCopy(sent, { userId, identities: ['me@gmail.example'], provider });

    expect(first.conversationId).toBeTruthy();
    expect(second.conversationId).toBe(first.conversationId);
    expect(second.logicalMessageId).toBe(first.logicalMessageId);
    const stored = await query<{ conversation_id: string | null; logical_message_id: string | null; provider_message_id: string | null }>(
      'SELECT conversation_id, logical_message_id, provider_message_id FROM messages WHERE account_id=$1 ORDER BY folder',
      [accountId],
    );
    expect(stored.rows).toHaveLength(2);
    for (const row of stored.rows) {
      expect(row.conversation_id).toBe(first.conversationId);
      expect(row.logical_message_id).toBe(first.logicalMessageId);
      // IMAP has no per-mailbox provider identity: it stays NULL.
      expect(row.provider_message_id).toBeNull();
    }
  });

  it('still stores the provider identity for a native Gmail API account', async () => {
    const accountId = await createAccount('gmail_api');
    const copy = await insertCopy(accountId, 'INBOX', `<native-${randomUUID()}@gmail.example>`);

    await upsertConversationCopy(copy, {
      userId,
      identities: ['me@gmail.example'],
      provider: {
        provider: 'gmail', isStrong: true, source: 'provider-thread-id',
        providerThreadId: 'native-thread-1', providerMessageId: 'native-message-1',
        namespace: `gmail:${accountId}:imap.gmail.com`,
      },
    });

    const stored = await query<{ provider_message_id: string | null }>('SELECT provider_message_id FROM messages WHERE id=$1', [copy.id]);
    expect(stored.rows[0].provider_message_id).toBe('native-message-1');
  });

  it('does not create a cross-conversation parent edge when the provider thread wins', async () => {
    const accountId = await createAccount('imap_smtp', 'imap.example.test');
    const parent = await insertCopy(accountId, 'INBOX', `<parent-${randomUUID()}@example.test>`);
    const parentResult = await upsertConversationCopy(parent, { userId, identities: ['me@gmail.example'] });

    // A provider thread that already maps to a different conversation.
    const otherConversation = randomUUID();
    await query(
      `INSERT INTO conversations(id,user_id,account_id,kind,canonical_subject)
       VALUES($1,$2,$3,'provider_thread','Other')`,
      [otherConversation, userId, accountId],
    );
    await query(
      `INSERT INTO provider_thread_mappings(user_id,account_id,provider,provider_thread_id,conversation_id)
       VALUES($1,$2,'gmail','thread-other',$3)`,
      [userId, accountId, otherConversation],
    );

    const replyRow = await insertCopy(accountId, 'INBOX', `<reply-${randomUUID()}@example.test>`);
    await query('UPDATE messages SET in_reply_to=$1 WHERE id=$2', [
      String((await query('SELECT message_id FROM messages WHERE id=$1', [parent.id])).rows[0].message_id),
      replyRow.id,
    ]);
    const reply = await upsertConversationCopy(replyRow, {
      userId,
      identities: ['me@gmail.example'],
      provider: {
        provider: 'gmail', isStrong: true, source: 'persisted-provider-thread',
        providerThreadId: 'thread-other', providerMessageId: 'provider-reply',
        namespace: `gmail:${accountId}:imap.example.test`,
      },
    });

    expect(reply.conversationId).toBe(otherConversation);
    expect(reply.conversationId).not.toBe(parentResult.conversationId);
    const edge = await query<{ parent_logical_message_id: string | null }>(
      'SELECT parent_logical_message_id FROM logical_messages WHERE id=$1',
      [reply.logicalMessageId],
    );
    // The RFC parent lives in another conversation: the edge is not written.
    expect(edge.rows[0].parent_logical_message_id).toBeNull();
    const cross = await query(
      `SELECT 1 FROM logical_messages child
         JOIN logical_messages parent ON parent.id = child.parent_logical_message_id
        WHERE child.user_id=$1 AND child.account_id=$2
          AND child.conversation_id IS DISTINCT FROM parent.conversation_id LIMIT 1`,
      [userId, accountId],
    );
    expect(cross.rows).toHaveLength(0);
  });

  it('moves only the provider key of a moved subtree, keeping the key of the surviving conversation', async () => {
    const accountId = await createAccount('imap_smtp', 'imap.gmail.com');
    const gmailProvider = (thread: string) => ({
      provider: 'gmail', isStrong: true, source: 'persisted-provider-thread',
      providerThreadId: thread, providerMessageId: null,
      namespace: `gmail:${accountId}:imap.gmail.com`,
    });

    // Y owns the surviving conversation A under key ty.
    const yRow = await insertCopy(accountId, 'INBOX', `<y-${randomUUID()}@gmail.example>`);
    const y = await upsertConversationCopy(yRow, { userId, identities: ['me@gmail.example'], provider: gmailProvider('ty') });

    // X is a reply to Y (so it lands in A) and references a missing P under key tx.
    const xRow = await insertCopy(accountId, 'INBOX', `<x-${randomUUID()}@gmail.example>`);
    const pId = `<p-${randomUUID()}@gmail.example>`;
    const yMessageId = String((await query('SELECT message_id FROM messages WHERE id=$1', [yRow.id])).rows[0].message_id);
    await query('UPDATE messages SET in_reply_to=$1, thread_references=$2 WHERE id=$3', [
      yMessageId,
      `${pId} ${yMessageId}`,
      xRow.id,
    ]);
    const x = await upsertConversationCopy(xRow, { userId, identities: ['me@gmail.example'], provider: gmailProvider('tx') });
    expect(x.conversationId).toBe(y.conversationId);

    // P arrives in its own conversation B: X is reconciled into B while Y stays in A.
    const pRow = await insertCopy(accountId, 'INBOX', pId);
    const p = await upsertConversationCopy(pRow, { userId, identities: ['me@gmail.example'], provider: gmailProvider('tp') });
    expect(p.conversationId).not.toBe(y.conversationId);

    const mappings = await query<{ provider_thread_id: string; conversation_id: string }>(
      'SELECT provider_thread_id, conversation_id FROM provider_thread_mappings WHERE account_id=$1 ORDER BY provider_thread_id',
      [accountId],
    );
    expect(mappings.rows).toEqual([
      // ty still has a message in A, so it must not follow the moved subtree.
      { provider_thread_id: 'tp', conversation_id: p.conversationId },
      { provider_thread_id: 'tx', conversation_id: p.conversationId },
      { provider_thread_id: 'ty', conversation_id: y.conversationId },
    ]);
  });

  it('does not move a provider mapping that another conversation owns', async () => {
    const accountId = await createAccount('imap_smtp', 'imap.gmail.com');
    const gmailProvider = (thread: string) => ({
      provider: 'gmail', isStrong: true, source: 'persisted-provider-thread',
      providerThreadId: thread, providerMessageId: null,
      namespace: `gmail:${accountId}:imap.gmail.com`,
    });

    const yRow = await insertCopy(accountId, 'INBOX', `<y2-${randomUUID()}@gmail.example>`);
    const y = await upsertConversationCopy(yRow, { userId, identities: ['me@gmail.example'], provider: gmailProvider('ty2') });

    const xRow = await insertCopy(accountId, 'INBOX', `<x2-${randomUUID()}@gmail.example>`);
    const pId = `<p2-${randomUUID()}@gmail.example>`;
    const yMessageId = String((await query('SELECT message_id FROM messages WHERE id=$1', [yRow.id])).rows[0].message_id);
    await query('UPDATE messages SET in_reply_to=$1, thread_references=$2 WHERE id=$3', [yMessageId, `${pId} ${yMessageId}`, xRow.id]);
    await upsertConversationCopy(xRow, { userId, identities: ['me@gmail.example'], provider: gmailProvider('tx2') });

    // Another conversation ends up owning the tx2 mapping (Z was processed later).
    const otherConversation = randomUUID();
    await query(
      `INSERT INTO conversations(id,user_id,account_id,kind,canonical_subject)
       VALUES($1,$2,$3,'provider_thread','Other')`,
      [otherConversation, userId, accountId],
    );
    await query(
      "UPDATE provider_thread_mappings SET conversation_id=$1 WHERE account_id=$2 AND provider_thread_id='tx2'",
      [otherConversation, accountId],
    );

    const pRow = await insertCopy(accountId, 'INBOX', pId);
    await upsertConversationCopy(pRow, { userId, identities: ['me@gmail.example'], provider: gmailProvider('tp2') });

    const movedMapping = await query<{ conversation_id: string }>(
      "SELECT conversation_id FROM provider_thread_mappings WHERE account_id=$1 AND provider_thread_id='tx2'",
      [accountId],
    );
    // The subtree moved, but this key was not represented by its source mapping.
    expect(movedMapping.rows[0].conversation_id).toBe(otherConversation);
    const retainedMapping = await query<{ conversation_id: string }>(
      "SELECT conversation_id FROM provider_thread_mappings WHERE account_id=$1 AND provider_thread_id='ty2'",
      [accountId],
    );
    expect(retainedMapping.rows[0].conversation_id).toBe(y.conversationId);
  });
});
