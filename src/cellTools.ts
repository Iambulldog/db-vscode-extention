/** An SQL expression typed by the user (NOW(), price * 2), written into the statement instead of a value. */
export class SqlExpr {
  constructor(readonly sql: string) {}
  /** mysql2 writes an object with this method as it is */
  toSqlString() {
    return this.sql;
  }
}

/** Accept one expression only: it must not be able to end the statement, hide its WHERE or add another column. */
export function sqlExpr(text: string): SqlExpr {
  const t = text.trim();
  if (!t) throw new Error('Type a function or expression, for example NOW().');
  if (t.length > 2000) throw new Error('The expression is too long.');
  if (/^default$/i.test(t)) return new SqlExpr('DEFAULT');
  if (t.includes('\\')) throw new Error('An expression cannot contain a backslash.');
  let depth = 0;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (c === "'" || c === '"' || c === '`') {
      const end = t.indexOf(c, i + 1); // a doubled quote reads as two strings side by side, which is the same here
      if (end < 0) throw new Error('A quote in the expression is not closed.');
      i = end;
    } else if (c === '(') depth++;
    else if (c === ')') {
      if (--depth < 0) throw new Error('The parentheses in the expression do not match.');
    } else if (c === ',' && depth === 0) throw new Error('Only one value can be set. Put text in quotes.');
    else if (c === ';' || c === '#' || c === '$' || t.startsWith('--', i) || t.startsWith('/*', i)) {
      throw new Error('An expression cannot contain comments, ";", "#" or "$".');
    }
  }
  if (depth) throw new Error('The parentheses in the expression do not match.');
  return new SqlExpr(`(${t})`);
}

/** The text of a value, as the grid shows it (binary as hex). */
export function textOf(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  if (Buffer.isBuffer(v)) return '0x' + v.toString('hex');
  if (typeof v === 'object' && typeof (v as { _bsontype?: string })._bsontype !== 'string') return JSON.stringify(v);
  return String(v);
}

export interface CopyStyle {
  names?: boolean;
  quoted?: boolean;
  tabs?: boolean;
}

export const COPY_STYLES: Record<string, CopyStyle> = {
  row: { quoted: true },
  rowNames: { quoted: true, names: true },
  rowPlain: {},
  rowNamesPlain: { names: true },
  rowNamesTabs: { names: true, tabs: true },
  rowTabs: { tabs: true },
};

/** backslash: MySQL reads a backslash inside quotes as an escape */
export const quote = (t: string | null, backslash: boolean) => (t === null ? 'NULL' : `'${(backslash ? t.replace(/\\/g, '\\\\') : t).replace(/'/g, "''")}'`);

export function formatRows(columns: string[], rows: (string | null)[][], s: CopyStyle, backslash: boolean): string {
  const sep = s.tabs ? '\t' : ', ';
  // a tab or line break inside a value would look like a new cell or row
  const one = (t: string | null) => (s.quoted ? quote(t, backslash) : t === null ? 'NULL' : s.tabs ? t.replace(/[\t\r\n]+/g, ' ') : t);
  return [...(s.names ? [(s.tabs ? '' : '# ') + columns.join(sep)] : []), ...rows.map((r) => r.map(one).join(sep))].join('\n');
}

/** Read one copied row: 'a', 'b', NULL (also with tabs), or plain text separated by tabs. */
export function parseRow(text: string, backslash: boolean): (string | null)[] {
  const t = text.replace(/^# [^\n]*\n/, '').replace(/\r?\n$/, '');
  const item = /\s*(?:(NULL)|'((?:[^'\\]|''|\\[^])*)')[ ]*(,|\t|\n|$)/iy;
  const out: (string | null)[] = [];
  let pos = 0;
  while (pos <= t.length) {
    item.lastIndex = pos;
    const m = item.exec(t);
    if (!m) break;
    const body = m[2]?.replace(/''/g, "'");
    out.push(m[1] ? null : backslash ? body.replace(/\\([^])/g, '$1') : body);
    pos = item.lastIndex;
    if (m[3] === '\n' || m[3] === '') return out;
  }
  return t.split(/\r?\n/)[0].split('\t');
}
