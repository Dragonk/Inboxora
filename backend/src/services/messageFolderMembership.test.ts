import { describe, expect, it } from 'vitest';
import { messageFolderMembershipSetSql, messageFolderMembershipSql } from './messageFolderMembership.js';

describe('folder membership', () => {
  it('uses an ordered folder branch plus a scoped semi-join for the mail list', () => {
    for (const scope of [{ accountIdParam: 1 }, { accountIdsParam: 1 }, { userIdParam: 1 }]) {
      const sql = messageFolderMembershipSql(scope, 2);
      expect(sql).toContain('EXISTS (');
      expect(sql).toContain('ml.account_id = m.account_id AND ml.message_id = m.id');
      expect(sql).toContain('ml.folder_path = $2');
      expect(sql).toContain('m.folder = $2');
      expect(sql).not.toContain('UNION');
      expect(sql).not.toMatch(/\(\s*m\.account_id,\s*m\.id\s*\)\s*IN/);
    }
    expect(messageFolderMembershipSql({ accountIdParam: 1 })).toContain("m.folder = 'INBOX'");
    const userSql = messageFolderMembershipSql({ userIdParam: 3 });
    expect(userSql).toContain('user_id = $3 AND enabled = true');
    // Both branches carry the authorized account scope, not only the outer query.
    expect(userSql.match(/user_id = \$3 AND enabled = true/g)).toHaveLength(2);
  });

  it('keeps the whole-set union for count and aggregate callers', () => {
    const sql = messageFolderMembershipSetSql({ accountIdsParam: 1 }, 2);
    expect(sql).toContain('(m.account_id, m.id) IN (');
    expect(sql).toContain('UNION');
    expect(sql).toContain('direct.folder = $2');
    expect(sql).toContain('ml.folder_path = $2');
    expect(sql.match(/account_id = ANY\(\$1::uuid\[\]\)/g)).toHaveLength(2);
    expect(messageFolderMembershipSetSql({ userIdParam: 3 })).toContain('user_id = $3 AND enabled = true');
  });

  it('rejects invalid parameter indexes instead of accepting SQL fragments', () => {
    for (const index of [0, -1, 1.5, Infinity, NaN]) {
      expect(() => messageFolderMembershipSql({ accountIdParam: index })).toThrow('Invalid mailbox query parameter');
      expect(() => messageFolderMembershipSql({ accountIdsParam: 1 }, index)).toThrow('Invalid mailbox query parameter');
      expect(() => messageFolderMembershipSetSql({ userIdParam: index })).toThrow('Invalid mailbox query parameter');
    }
  });
});
