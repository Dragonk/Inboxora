// Real PostgreSQL coverage for the contacts performance indexes (H1, H2, H6).
// The migration is applied to a throwaway schema, then the exact production
// predicates are planned with sequential scans disabled. Requires DB_HOST and
// DB_NAME, like the other PostgreSQL integration suites.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { describe, expect, it } from 'vitest';
import { splitSqlStatements } from '../utils/sqlStatements.js';

const suite = process.env.DB_HOST && process.env.DB_NAME ? describe : describe.skip;

suite('contacts performance indexes (PostgreSQL)', () => {
  it('serves the list order, the per-book count and the lower(primary_email) lookup', async () => {
    const client = new Client({
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT ?? 5432),
      database: process.env.DB_NAME,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
    });
    await client.connect();
    const schema = `contact_indexes_${randomUUID().replaceAll('-', '')}`;
    try {
      await client.query(`CREATE SCHEMA "${schema}"`);
      await client.query(`SET search_path TO "${schema}"`);
      await client.query(`
        CREATE TABLE contacts (
          id uuid PRIMARY KEY,
          user_id uuid NOT NULL,
          address_book_id uuid NOT NULL,
          is_auto boolean NOT NULL DEFAULT false,
          send_count integer NOT NULL DEFAULT 0,
          display_name text,
          primary_email text
        )
      `);
      const owner = '00000000-0000-4000-8000-000000000001';
      const other = '00000000-0000-4000-8000-000000000002';
      const book = '00000000-0000-4000-8000-000000000011';
      const otherBook = '00000000-0000-4000-8000-000000000012';
      await client.query(`
        INSERT INTO contacts (id, user_id, address_book_id, is_auto, send_count, display_name, primary_email)
        SELECT ('00000000-0000-4000-9000-' || lpad(i::text, 12, '0'))::uuid,
               CASE WHEN i % 10 = 0 THEN $2::uuid ELSE $1::uuid END,
               CASE WHEN i % 2 = 0 THEN $3::uuid ELSE $4::uuid END,
               i % 3 = 0,
               i % 100,
               'Person ' || i,
               'person' || i || '@example.test'
          FROM generate_series(1, 2000) AS i
      `, [owner, other, book, otherBook]);

      // Apply the real migration DDL so the index expressions cannot drift
      // from what ships.
      const migration = readFileSync(join(process.cwd(), 'migrations/0183_contact_list_and_lookup_indexes.sql'), 'utf8');
      for (const statement of splitSqlStatements(migration)) await client.query(statement);
      // VACUUM sets the visibility map the index-only count depends on.
      await client.query('VACUUM (ANALYZE) contacts');
      await client.query('SET enable_seqscan = off');
      await client.query('SET enable_bitmapscan = off');

      const plan = async (sql: string, params: unknown[]) =>
        (await client.query<{ 'QUERY PLAN': string }>(`EXPLAIN (COSTS OFF) ${sql}`, params)).rows
          .map(row => row['QUERY PLAN']).join('\n');

      // H1: the ordered page can stop after LIMIT instead of sorting the user's set.
      const listPlan = await plan(
        `SELECT id FROM contacts c
          WHERE c.user_id = $1
          ORDER BY c.is_auto ASC, c.send_count DESC, lower(coalesce(c.display_name, c.primary_email, '')) ASC, c.id ASC
          LIMIT 51`,
        [owner],
      );
      expect(listPlan).toContain('contacts_user_list_order_idx');
      expect(listPlan).not.toContain('Sort');

      // H2: one book's count is answered from the covering index alone.
      const countPlan = await plan(
        'SELECT count(*) FROM contacts c WHERE c.address_book_id = $1 AND c.user_id = $2',
        [book, owner],
      );
      expect(countPlan).toContain('contacts_book_user_count_idx');
      expect(countPlan).toContain('Index Only Scan');

      // H6: the duplicate lookup compares lower(primary_email), so only the
      // expression index matches it.
      const lookupPlan = await plan(
        'SELECT 1 FROM contacts WHERE address_book_id = $1 AND lower(primary_email) = $2 LIMIT 1',
        [book, 'person2@example.test'],
      );
      expect(lookupPlan).toContain('contacts_book_lower_primary_email_idx');
    } finally {
      try {
        await client.query('RESET search_path');
        await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      } finally {
        await client.end();
      }
    }
  });
});
