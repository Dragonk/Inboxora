import { describe, expect, it } from 'vitest';
import { splitSqlStatements } from './sqlStatements.js';

describe('splitSqlStatements', () => {
  it('splits plain statements and drops empty ones', () => {
    expect(splitSqlStatements('SELECT 1; SELECT 2;\n')).toEqual(['SELECT 1', 'SELECT 2']);
  });

  it('does not split on a semicolon inside a literal, an identifier or a dollar body', () => {
    const sql = [
      "INSERT INTO t VALUES ('a;b');",
      'UPDATE "we;ird" SET x = 1;',
      "DO $$ BEGIN RAISE NOTICE 'x;y'; END $$;",
      'SELECT 3;',
    ].join('\n');
    expect(splitSqlStatements(sql)).toEqual([
      "INSERT INTO t VALUES ('a;b')",
      'UPDATE "we;ird" SET x = 1',
      "DO $$ BEGIN RAISE NOTICE 'x;y'; END $$",
      'SELECT 3',
    ]);
  });

  it('ignores separators inside line and block comments', () => {
    expect(splitSqlStatements('-- a; comment\nSELECT 1; /* b; comment */ SELECT 2;'))
      .toEqual(['-- a; comment\nSELECT 1', '/* b; comment */ SELECT 2']);
  });

  it('refuses an unterminated quote instead of emitting a truncated statement', () => {
    expect(() => splitSqlStatements("SELECT 'unterminated;")).toThrow(/Unterminated/);
  });
});
