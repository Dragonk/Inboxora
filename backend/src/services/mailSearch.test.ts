import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// searchMail opens a DB handle and talks to providers; these tests only
// inspect the SQL it builds, so both boundaries are stubbed.
const dbQuery = vi.hoisted(() => vi.fn());
vi.mock('./db.js', () => ({ query: dbQuery }));
vi.mock('./mailSearchRemote.js', () => ({
  remoteSearchFolders: vi.fn(async () => []),
  searchRemoteAccount: vi.fn(async () => ({ rowIds: [], truncated: false })),
  waitForRemoteSearch: vi.fn(async (run: () => Promise<unknown>) => run()),
}));

import { searchMail, freeTextTermCondition, FTS_BODY_CHAR_CAP } from './mailSearch.js';

const USER = '11111111-1111-1111-1111-111111111111';
const ACCOUNT = '22222222-2222-2222-2222-222222222222';

function migration(name: string) {
  return readFileSync(join(process.cwd(), 'migrations', name), 'utf8');
}

/** Index definitions that back the free-text arms, from every migration that owns one. */
function searchIndexDefinitions() {
  return [
    migration('0008_search_indexes.sql'),
    migration('0180_mail_search_predicate_indexes.sql'),
  ].join('\n');
}

/** Split the single OR expression into its arms, without the surrounding parentheses. */
function conditionArms(condition: string) {
  return condition.trim().replace(/^\(/, '').replace(/\)$/, '').split(/\n\s*OR\s*/).map(arm => arm.trim());
}

function armExpression(arm: string) {
  const like = arm.indexOf(' ILIKE $');
  if (like >= 0) return arm.slice(0, like);
  const fts = arm.indexOf(' @@ ');
  if (fts >= 0) return arm.slice(0, fts);
  throw new Error(`Unrecognized search arm: ${arm}`);
}

beforeEach(() => { dbQuery.mockReset(); });

describe('freeTextTermCondition index support', () => {
  it('keeps all ten positive-term arms and each one has a matching GIN index', () => {
    const arms = conditionArms(freeTextTermCondition(3, 4));
    expect(arms).toHaveLength(10);
    const indexes = searchIndexDefinitions();
    for (const arm of arms) {
      // The migration defines indexes without the outer `m.` alias.
      const expression = armExpression(arm).replaceAll('m.', '');
      const escaped = expression.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // Match the actual index definition, not any occurrence in the file text:
      // a bare `snippet` would otherwise be satisfied by the search_vector index.
      const re = arm.includes(' @@ ')
        ? new RegExp(`USING\\s+GIN\\s*\\(\\s*${escaped}\\s*\\)`)
        : new RegExp(`USING\\s+GIN\\s*\\(\\s*\\(?${escaped}\\)?\\s+gin_trgm_ops`);
      expect(indexes, `no index supports search arm: ${arm}`).toMatch(re);
    }
  });

  it('pins the exact arm expressions, so dropping an ILIKE arm for FTS-only fails here', () => {
    const expressions = conditionArms(freeTextTermCondition(3, 4)).map(armExpression);
    expect(expressions).toEqual([
      'm.from_name',
      'm.from_email',
      'm.subject',
      'm.to_addresses::text',
      'm.cc_addresses::text',
      'm.snippet',
      'm.body_text',
      `regexp_replace(LEFT(coalesce(m.body_html,''), ${FTS_BODY_CHAR_CAP}), '<[^>]*>', ' ', 'g')`,
      'm.search_vector',
      `to_tsvector('english', LEFT(coalesce(m.body_text,''), ${FTS_BODY_CHAR_CAP}))`,
    ]);
  });
});

describe('searchMail SQL scope', () => {
  const captureSql = async (input: Record<string, unknown>, access?: Parameters<typeof searchMail>[2]) => {
    dbQuery.mockClear();
    dbQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM email_accounts')) return { rows: [{ id: ACCOUNT, user_id: USER, include_in_unified_inbox: true, mail_transport: 'imap_smtp' }] };
      // One trash-path read for the whole request; the predicate itself unnests it.
      if (sql.includes('FROM folders')) return { rows: [{ account_id: ACCOUNT, path: 'Trash' }] };
      return { rows: [] };
    });
    await searchMail(USER, { accountId: ACCOUNT, ...input }, access);
    const call = dbQuery.mock.calls.find(([sql]) => String(sql).includes('FROM messages m'));
    if (!call) throw new Error('searchMail did not run a local search');
    return { sql: String(call[0]), params: call[1] as unknown[] };
  };

  it('keeps account, soft-delete, folder and trash scope in the single local branch', async () => {
    const { sql, params } = await captureSql({ q: 'invoice', folder: 'INBOX' });
    expect(sql).toContain('m.account_id = ANY($1)');
    expect(sql).toContain('m.is_deleted = false');
    expect(sql).toContain('m.folder = $4');
    expect(params[3]).toBe('INBOX');
    // A folder-scoped search does not need the trash anti-join.
    expect(sql).not.toContain('NOT EXISTS (');

    const allFolders = await captureSql({ q: 'invoice' });
    expect(allFolders.sql).toContain('m.account_id = ANY($1)');
    expect(allFolders.sql).toContain('m.is_deleted = false');
    expect(allFolders.sql).toContain('NOT EXISTS (');
    expect(allFolders.sql).toContain('unnest(');
    // The trash folder list is resolved once, not scanned inside the predicate.
    expect(allFolders.sql).not.toContain('FROM folders');
    expect(dbQuery.mock.calls.filter(([sql]) => String(sql).includes('FROM folders'))).toHaveLength(1);
  });

  it('keeps the server-owned folder access restriction in the same branch', async () => {
    const { sql, params } = await captureSql({ q: 'invoice' }, { accounts: [ACCOUNT], folders: [{ accountId: ACCOUNT, path: 'INBOX' }] });
    expect(sql).toContain('m.account_id = ANY($1)');
    expect(sql).toContain('unnest(');
    expect(params).toContainEqual([ACCOUNT]);
    expect(params).toContainEqual(['INBOX']);
  });

  it('keeps negation as an anti-join over the exact old predicate and the body-not-null rule', async () => {
    const { sql } = await captureSql({ q: 'invoice -excluded' });
    const positive = freeTextTermCondition(2, 3);
    const negated = freeTextTermCondition(4, 5);
    expect(sql).toContain(positive);
    expect(sql).toContain(`(NOT COALESCE((${negated}), false) AND (m.body_text IS NOT NULL OR m.body_html IS NOT NULL))`);
    // Negated terms must never be capped: the ILIKE body arm reads the full column.
    expect(negated).toContain('m.body_text ILIKE $4');
    expect(negated).not.toContain(`LEFT(coalesce(m.body_text,''), ${FTS_BODY_CHAR_CAP}) ILIKE`);
  });
});
