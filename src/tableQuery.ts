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

interface Clauses {
  /** SELECT * FROM table */
  head: string;
  where: string;
  order: string;
  /** LIMIT and what follows it */
  tail: string;
}

/** Cut a statement that readsWholeRows accepts into its clauses. */
function clauses(sql: string, quotedTable: string, mysql: boolean): Clauses | undefined {
  if (!readsWholeRows(sql, quotedTable, mysql)) return undefined;
  const text = sql.trim().replace(/;\s*$/, '');
  // OFFSET can be a column name in MySQL, where it only follows LIMIT
  const word = mysql ? /(WHERE|ORDER\s+BY|LIMIT|FOR|LOCK)\b/iy : /(WHERE|ORDER\s+BY|LIMIT|OFFSET|FETCH|FOR)\b/iy;
  const at: { kind: number; from: number; to: number }[] = [];
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" || ch === '"' || ch === '`') i = text.indexOf(ch, i + 1);
    else if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (!depth && !/[\w.@]/.test(text[i - 1] ?? ' ')) {
      word.lastIndex = i;
      const m = word.exec(text);
      if (!m) continue;
      const kind = /^W/i.test(m[1]) ? 0 : /^O.*Y$/is.test(m[1]) ? 1 : 2;
      if (kind < 2 || !at.some((a) => a.kind === 2)) at.push({ kind, from: i, to: i + m[0].length });
      i += m[0].length - 1;
    }
  }
  // each clause once and in the usual order
  if (at.some((a, n) => n > 0 && at[n - 1].kind >= a.kind)) return undefined;
  const part = (kind: number, whole = false) => {
    const n = at.findIndex((a) => a.kind === kind);
    return n < 0 ? '' : text.slice(whole ? at[n].from : at[n].to, at[n + 1]?.from).trim();
  };
  return { head: text.slice(0, at[0]?.from).trim(), where: part(0), order: part(1), tail: part(2, true) };
}

const join = (c: Clauses) => [c.head, c.where && `WHERE ${c.where}`, c.order && `ORDER BY ${c.order}`, c.tail].filter(Boolean).join(' ');

export interface Sort {
  column: string;
  desc: boolean;
}

/** The sort order, when it is one plain column. */
export function sortOf(sql: string, quotedTable: string, mysql: boolean): Sort | undefined {
  const m = /^(?:`((?:[^`]|``)+)`|"((?:[^"]|"")+)"|([A-Za-z_]\w*))(?:\s+(ASC|DESC))?$/i.exec(clauses(sql, quotedTable, mysql)?.order ?? '');
  if (!m || (mysql && m[2])) return undefined; // "x" is text in MySQL
  return { column: m[1]?.replace(/``/g, '`') ?? m[2]?.replace(/""/g, '"') ?? (mysql ? m[3] : m[3].toLowerCase()), desc: /^desc$/i.test(m[4] ?? '') };
}

/** Replace the sort order; no `order` removes it. Undefined when the statement is not a plain read of the table. */
export function withOrder(sql: string, quotedTable: string, mysql: boolean, order: string): string | undefined {
  const c = clauses(sql, quotedTable, mysql);
  return c && join({ ...c, order });
}

/** The same rows without LIMIT. */
export function withoutLimit(sql: string, quotedTable: string, mysql: boolean): string | undefined {
  const c = clauses(sql, quotedTable, mysql);
  return c && join({ ...c, tail: '' });
}

/** Add the condition "one of these columns contains the term" (upper and lower case are the same). */
export function withSearch(sql: string, quotedTable: string, mysql: boolean, quotedColumns: string[], term: string): string | undefined {
  const c = clauses(sql, quotedTable, mysql);
  if (!c || !quotedColumns.length) return undefined;
  const plain = term.replace(/[!%_]/g, '!$&').replace(/'/g, "''");
  // "!" is the escape sign, so a backslash in the term stands for itself
  const like = `'%${mysql ? plain.replace(/\\/g, '\\\\') : plain}%' ESCAPE '!'`;
  const any = quotedColumns.map((q) => (mysql ? `CAST(${q} AS CHAR) LIKE ${like}` : `${q}::text ILIKE ${like}`)).join(' OR ');
  return join({ ...c, where: c.where ? `(${c.where}) AND (${any})` : any });
}
