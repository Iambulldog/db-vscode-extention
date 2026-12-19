/**
 * Is this statement still "all columns of that one table", only filtered, sorted or limited?
 * Only then does every row of the result stand for one row of the table, so the grid may be edited.
 * When in doubt the answer is no.
 */
export function readsWholeRows(sql: string, quotedTable: string, allowUnqualified: boolean): boolean {
  const text = sql.trim().replace(/;\s*$/, '');
  // backslashes, comments and dollar quotes are read differently by each server
  if (/\\|--|\/\*|#|\$/.test(text)) return false;
  const m = /^SELECT\s+\*\s+FROM\s+/i.exec(text);
  if (!m) return false;
  let rest = text.slice(m[0].length);
  const parts: { name: string; quoted: boolean }[] = [];
  for (;;) {
    const p = /^(?:`((?:[^`]|``)+)`|"((?:[^"]|"")+)"|([A-Za-z_][\w]*))/.exec(rest);
    if (!p) return false;
    parts.push({ name: p[1]?.replace(/``/g, '`') ?? p[2]?.replace(/""/g, '"') ?? p[3], quoted: p[3] === undefined });
    rest = rest.slice(p[0].length);
    if (rest[0] !== '.') break;
    rest = rest.slice(1);
  }
  const want = [...quotedTable.matchAll(/`((?:[^`]|``)+)`|"((?:[^"]|"")+)"/g)].map((x) => x[1]?.replace(/``/g, '`') ?? x[2].replace(/""/g, '"'));
  const target = allowUnqualified && parts.length === 1 ? want.slice(-1) : want;
  const backtick = quotedTable.startsWith('`');
  if (parts.length !== target.length) return false;
  // PostgreSQL turns an unquoted name into lower case
  if (!parts.every((p, i) => (p.quoted || backtick ? p.name : p.name.toLowerCase()) === target[i])) return false;

  if (!rest) return true;
  if (!/^\s+(WHERE|ORDER\s+BY|LIMIT|OFFSET)\b/i.test(rest)) return false;
  // drop quoted text and everything in brackets: what remains is the top level of the statement
  let top = '';
  let depth = 0;
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const end = rest.indexOf(ch, i + 1);
      if (end < 0) return false;
      i = end;
      if (!depth) top += ' ? ';
    } else if (ch === '(') depth++;
    else if (ch === ')') {
      if (--depth < 0) return false;
      top += ' ';
    } else if (!depth) top += ch;
  }
  return depth === 0 && !/;|\b(UNION|INTERSECT|EXCEPT|MINUS|GROUP|HAVING|WINDOW|JOIN|INTO|PROCEDURE|SELECT|FROM)\b/i.test(top);
}
