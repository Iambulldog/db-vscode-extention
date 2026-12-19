/** Changes of rows, whatever recorded them: the binary log of MySQL and MariaDB, or our trigger in PostgreSQL. */

export interface Change {
  /** place in the record, to continue from and to find it again */
  id: string;
  /** milliseconds since 1970 */
  at: number;
  /** the transaction it belongs to */
  tx: string;
  /** who, as far as it is known */
  by?: string;
  db: string;
  table: string;
  op: 'insert' | 'update' | 'delete' | 'truncate' | 'statement';
  columns: string[];
  /** positions in `columns` that identify the row */
  key: number[];
  /** undefined: this value was not recorded */
  before?: (string | null | undefined)[];
  after?: (string | null | undefined)[];
  /** the statement, when it was recorded */
  sql?: string;
  /** the table looked different when this was recorded, so the names of the columns are not certain */
  unsure?: boolean;
}

export interface HistoryQuery {
  db: string;
  /** as tables() lists it; undefined: the whole database */
  table?: string;
  from: number;
  to: number;
  limit: number;
  op?: string;
  /** text to look for, in any case of letters */
  find?: string;
  /** only in this column */
  column?: string;
  /** only edits that gave `column` another value */
  changed?: boolean;
  /** the whole value, not a part of it */
  exact?: boolean;
  /** where the last answer ended */
  next?: string;
}

export interface HistoryPage {
  changes: Change[];
  /** set when there may be more */
  next?: string;
  notes: string[];
}

/** Does a change fit the kind and the text that are looked for? */
export function wanted(q: HistoryQuery, c: Pick<Change, 'op' | 'columns' | 'before' | 'after' | 'sql' | 'by' | 'unsure'>): boolean {
  if (q.op && (q.op === 'other' ? c.op !== 'statement' && c.op !== 'truncate' : c.op !== q.op)) return false;
  if (q.changed && q.column) {
    if (c.op !== 'update') return false;
    // where the names of the columns are not known it cannot be told, so it is shown
    const i = c.columns.indexOf(q.column);
    if (!c.unsure && (i < 0 || c.before?.[i] === c.after?.[i])) return false;
  }
  if (!q.find) return true;
  const f = q.find.toLowerCase();
  const hit = (v: string | null | undefined) => typeof v === 'string' && (q.exact ? v.toLowerCase() === f : v.toLowerCase().includes(f));
  // where the names of the columns are not known, every column is looked at
  const here = (v?: (string | null | undefined)[]) => !!v?.some((x, i) => (!q.column || c.unsure || c.columns[i] === q.column) && hit(x));
  return here(c.before) || here(c.after) || (!q.column && (hit(c.by) || (c.op === 'statement' && hit(c.sql))));
}

export const when = (ms: number) => {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

export const sizeText = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(1)} GB`);
