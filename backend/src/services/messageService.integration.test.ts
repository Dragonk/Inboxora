import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool } from './db.js';
import { listMessages, decodeMailListCursor } from './messageService.js';
import type { MailListCursor } from './messageService.js';

const enabled = Boolean(process.env.DB_HOST && process.env.DB_NAME);
if (enabled && (!['localhost', '127.0.0.1'].includes(process.env.DB_HOST ?? '') || !process.env.DB_NAME?.endsWith('_test'))) {
  throw new Error('Mail list keyset tests require an explicitly configured localhost test database');
}
const suite = enabled ? describe : describe.skip;

suite('mail list keyset pagination on PostgreSQL', () => {
  const userId = randomUUID();
  const accountA = randomUUID();
  const accountB = randomUUID();
  let nextUid = 1;

  async function message(accountId: string, thread: string, date: string | null): Promise<string> {
    const id = randomUUID();
    await pool.query(`INSERT INTO messages(id,account_id,uid,folder,message_id,thread_id,is_read,subject,date,snippet)
      VALUES($1,$2,$3,'INBOX',$4,$5,false,'Synthetic keyset',$6,'')`,
    [id, accountId, nextUid++, `<${id}@example.test>`, thread, date]);
    return id;
  }

  async function readThreadPages(limit: number) {
    const threads: string[] = [];
    let cursor: MailListCursor | null = null;
    let total: number | undefined;
    for (let guard = 0; guard < 50; guard += 1) {
      const page = await listMessages({ userId, threaded: true, limit, cursor });
      if (total === undefined) total = page.total;
      for (const row of page.messages) threads.push(String(row.thread_id));
      if (!page.hasMore) return { threads, total };
      expect(page.nextCursor).toBeTruthy();
      cursor = decodeMailListCursor(page.nextCursor, 'thread');
    }
    throw new Error('Thread pages did not terminate');
  }

  async function readFlatPages(limit: number) {
    const ids: string[] = [];
    let cursor: MailListCursor | null = null;
    for (let guard = 0; guard < 50; guard += 1) {
      const page = await listMessages({ userId, limit, cursor });
      ids.push(...page.messages.map(row => String(row.id)));
      if (!page.hasMore) return ids;
      expect(page.nextCursor).toBeTruthy();
      cursor = decodeMailListCursor(page.nextCursor, 'flat');
    }
    throw new Error('Flat pages did not terminate');
  }

  beforeAll(async () => {
    await pool.query('INSERT INTO users(id,username,password_hash) VALUES($1,$2,$3)', [userId, `keyset-${userId}`, 'unused']);
    for (const [id, address] of [[accountA, 'a@example.test'], [accountB, 'b@example.test']] as const) {
      await pool.query(`INSERT INTO email_accounts(id,user_id,name,email_address,protocol,include_in_unified_inbox)
        VALUES($1,$2,'Synthetic',$3,'imap',true)`, [id, userId, address]);
    }
    // Equal MAX(date) across accounts and thread keys, a NULL date, and dates
    // that differ only in the microsecond digit.
    await message(accountA, 'shared', '2026-01-02T10:00:00.123456Z');
    await message(accountB, 'shared', '2026-01-02T10:00:00.123456Z');
    await message(accountA, 'equal-a', '2026-01-03T10:00:00.000000Z');
    await message(accountA, 'equal-b', '2026-01-03T10:00:00.000000Z');
    await message(accountA, 'microsecond', '2026-01-02T10:00:00.123457Z');
    await message(accountB, 'older', '2026-01-01T10:00:00.000000Z');
    await message(accountA, 'null-thread', null);
    // A second copy in the same thread: the thread must still be one page entry.
    await message(accountA, 'shared', '2026-01-02T10:00:00.123456Z');
  });

  afterAll(async () => {
    await pool.query('DELETE FROM users WHERE id = $1', [userId]);
    await pool.end();
  });

  it('concatenates threaded keyset pages into the full thread list', async () => {
    const full = await listMessages({ userId, threaded: true, limit: 500 });
    const fullThreads = full.messages.map(row => String(row.thread_id));
    expect(full.total).toBe(fullThreads.length);
    expect(fullThreads).toHaveLength(7);
    // Both accounts keep their own thread even with the same thread_key.
    expect(fullThreads.filter(thread => thread.endsWith(':shared'))).toHaveLength(2);

    for (const limit of [1, 2, 3]) {
      const { threads, total } = await readThreadPages(limit);
      // Pages are selected by (MAX(date), account, thread) but each page is
      // displayed by its representative (date, id), so equal-date threads can
      // swap order between a single big page and concatenated pages. The keyset
      // contract is no gap and no duplicate: the multiset must be identical.
      expect([...threads].sort()).toEqual([...fullThreads].sort());
      expect(new Set(threads).size).toBe(threads.length);
      expect(total).toBe(fullThreads.length);
    }
  });

  it('concatenates flat keyset pages into the full message list', async () => {
    const full = await listMessages({ userId, limit: 500 });
    const fullIds = full.messages.map(row => String(row.id));
    expect(fullIds).toHaveLength(8);

    for (const limit of [1, 2, 3]) {
      expect(await readFlatPages(limit)).toEqual(fullIds);
    }
  });
});
