import { describe, expect, it } from 'vitest';
import { searchFolderAccessCondition, searchFolderCondition } from './mailSearchAccess.js';

describe('searchFolderCondition', () => {
  it('matches the legacy storage folder only when the message is not native Gmail', () => {
    const sql = searchFolderCondition(3);
    expect(sql).toContain("m.folder = $3");
    // Native Gmail membership is its labels, not the stored folder coordinate.
    expect(sql).toContain("a.mail_transport='gmail_api'");
    expect(sql).toContain('message_labels sfl');
    expect(sql).toContain('sfl.folder_path = $3');
    expect(sql).toContain('NOT COALESCE(');
  });

  it('uses both parameters for a fuzzy match', () => {
    const sql = searchFolderCondition(2, true, 5);
    expect(sql).toContain('m.folder ILIKE $2');
    expect(sql).toContain('m.folder ILIKE $5');
    expect(sql).toContain('sfl.folder_path ILIKE $2');
    expect(sql).toContain('sfl.folder_path ILIKE $5');
  });

  it('refuses a fuzzy condition without the nested parameter', () => {
    expect(() => searchFolderCondition(1, true)).toThrow(/fuzzy folder condition/);
  });

  it('refuses an invalid parameter index', () => {
    for (const index of [0, -1, 1.5, Number.NaN]) {
      expect(() => searchFolderCondition(index)).toThrow(/Invalid SQL parameter index/);
    }
  });
});

describe('searchFolderAccessCondition', () => {
  it('is a no-op for a null restriction and otherwise matches exact account/folder pairs', () => {
    const sql = searchFolderAccessCondition(4, 5);
    expect(sql).toContain('$4::uuid[] IS NULL');
    // The restriction is already parsed into parallel arrays; one unnest joins it.
    expect(sql).toContain('unnest($4::uuid[], $5::text[])');
    expect(sql).toContain('af.account_id=m.account_id');
    expect(sql).toContain('m.folder=af.path');
    expect(sql).toContain('message_labels sfa');
    expect(sql).toContain('sfa.folder_path=af.path');
    expect(sql).not.toContain('jsonb');
  });

  it('refuses an invalid parameter index', () => {
    expect(() => searchFolderAccessCondition(0, 1)).toThrow(/Invalid SQL parameter index/);
    expect(() => searchFolderAccessCondition(1, 0)).toThrow(/Invalid SQL parameter index/);
  });
});
