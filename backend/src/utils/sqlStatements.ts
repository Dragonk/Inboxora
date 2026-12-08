/**
 * Split a SQL script into statements without being fooled by a `;` that is not
 * a separator.
 *
 * The migration runner executes `-- no-transaction` migrations statement by
 * statement, and a naive `split(';')` breaks on a semicolon inside a string
 * literal, a quoted identifier, a dollar-quoted body or a comment - exactly the
 * forms a migration may contain. Quoting and comment state is tracked here the
 * same way PostgreSQL's own lexer sees it.
 */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let start = 0;
  let single = false;
  let double = false;
  let lineComment = false;
  let blockDepth = 0;
  let dollarTag: string | null = null;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (lineComment) {
      if (ch === '\n') lineComment = false;
      continue;
    }
    if (blockDepth) {
      if (ch === '/' && next === '*') { blockDepth++; i++; }
      else if (ch === '*' && next === '/') { blockDepth--; i++; }
      continue;
    }
    if (dollarTag) {
      if (sql.startsWith(dollarTag, i)) { i += dollarTag.length - 1; dollarTag = null; }
      continue;
    }
    if (single) {
      if (ch === "'" && next === "'") i++;
      else if (ch === "'") single = false;
      continue;
    }
    if (double) {
      if (ch === '"' && next === '"') i++;
      else if (ch === '"') double = false;
      continue;
    }
    if (ch === '-' && next === '-') { lineComment = true; i++; continue; }
    if (ch === '/' && next === '*') { blockDepth = 1; i++; continue; }
    if (ch === "'") { single = true; continue; }
    if (ch === '"') { double = true; continue; }
    if (ch === '$') {
      const match = sql.slice(i).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/);
      if (match) { dollarTag = match[0]; i += dollarTag.length - 1; continue; }
    }
    if (ch === ';') {
      const statement = sql.slice(start, i).trim();
      if (statement) statements.push(statement);
      start = i + 1;
    }
  }
  if (single || double || dollarTag || blockDepth) throw new Error('Unterminated SQL quote/comment while splitting a migration');
  const tail = sql.slice(start).trim();
  if (tail) statements.push(tail);
  return statements;
}
