/**
 * Table structure for the MySQL / MariaDB table editor: read it from SHOW CREATE TABLE,
 * and turn an edited copy into one ALTER TABLE statement. No VS Code or network code here.
 */

export interface ColumnModel {
  /** name in the database now; undefined for a column that is being added */
  orig?: string;
  name: string;
  /** base type with its arguments, e.g. varchar(255), without UNSIGNED / ZEROFILL */
  type: string;
  pk: boolean;
  nn: boolean;
  uq: boolean;
  unsigned: boolean;
  zerofill: boolean;
  ai: boolean;
  /** VIRTUAL or STORED for a generated column; `def` then holds the expression */
  generated: '' | 'VIRTUAL' | 'STORED';
  /** default as SQL text ('a', 0, NULL, CURRENT_TIMESTAMP ON UPDATE ...), empty for none */
  def: string;
  charset: string;
  collation: string;
  comment: string;
  invisible: boolean;
  /** PostgreSQL: ALWAYS or BY DEFAULT for an identity column */
  identity?: string;
  /** PostgreSQL: the type to create it with when its numbers come from a sequence of its own */
  serial?: string;
  /** why this column cannot be changed here (it uses an option this editor would lose) */
  locked?: string;
}

export type ItemKind = 'index' | 'unique' | 'fulltext' | 'spatial' | 'fk' | 'check' | 'exclude';
export const ACTIONS = ['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL', 'SET DEFAULT'] as const;

/** An index, foreign key or check. Unique indexes of one column belong to the column (UQ) and are not listed. */
export interface Item {
  /** name in the database now; undefined for one that is being added */
  orig?: string;
  name: string;
  kind: ItemKind;
  /** how the server writes it */
  def?: string;
  /** for one that is added in the page */
  columns?: string[];
  ref?: string;
  refColumns?: string[];
  onDelete?: string;
  onUpdate?: string;
  /** PostgreSQL: a plain index, not a constraint */
  plain?: boolean;
}

export interface TableModel {
  name: string;
  engine: string;
  charset: string;
  collation: string;
  comment: string;
  columns: ColumnModel[];
  /** undefined: leave them as they are */
  items?: Item[];
}

export interface LoadedTable {
  model: TableModel;
  /** primary key columns in key order */
  pk: string[];
  /** the primary key uses column prefixes, so it must not be rebuilt */
  pkPrefix: boolean;
  /** column -> names of its single-column unique indexes */
  unique: Record<string, string[]>;
  indexNames: string[];
  /** SHOW CREATE TABLE text, to notice that the table changed in the meantime */
  ddl: string;
}

export const ident = (n: string) => '`' + n.replace(/`/g, '``') + '`';
export const str = (s: string) => "'" + s.replace(/\\/g, '\\\\').replace(/'/g, "''") + "'";

const isText = (type: string) => /^(char|varchar|tinytext|text|mediumtext|longtext|enum|set)\b/i.test(type);
const isNumber = (type: string) => /^(tinyint|smallint|mediumint|int|integer|bigint|decimal|dec|numeric|fixed|float|double|real)\b/i.test(type);

/** Words, quoted text, (groups) and version comments of one column line. undefined when the text is not balanced. */
export function tokens(text: string): string[] | undefined {
  const out: string[] = [];
  let i = 0;
  const quoted = (from: number): number => {
    const q = text[from];
    let j = from + 1;
    while (j < text.length) {
      if (text[j] === '\\' && q !== '`') j += 2;
      else if (text[j] === q && text[j + 1] === q) j += 2;
      else if (text[j] === q) return j + 1;
      else j++;
    }
    return -1;
  };
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i);
      if (end < 0) return undefined;
      out.push(text.slice(i, end + 2));
      i = end + 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const end = quoted(i);
      if (end < 0) return undefined;
      out.push(text.slice(i, end));
      i = end;
      continue;
    }
    if (ch === ')') return undefined;
    if (ch === '(') {
      let depth = 0;
      let j = i;
      while (j < text.length) {
        if (text[j] === "'" || text[j] === '"' || text[j] === '`') {
          j = quoted(j);
          if (j < 0) return undefined;
          continue;
        }
        // a comment inside an expression could hide the closing bracket
        if ((text[j] === '/' && text[j + 1] === '*') || text[j] === '#' || /^--(\s|$)/.test(text.slice(j, j + 3))) return undefined;
        if (text[j] === '(') depth++;
        if (text[j] === ')' && --depth === 0) break;
        j++;
      }
      if (j >= text.length) return undefined;
      out.push(text.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    let j = i;
    while (j < text.length && !/[\s()'"`]/.test(text[j]) && !(text[j] === '/' && text[j + 1] === '*')) j++;
    out.push(text.slice(i, j));
    i = j;
  }
  return out;
}

const NOW = /^(current_timestamp|now|localtime|localtimestamp)$/i;

/** One column line of SHOW CREATE TABLE, after the name. */
function parseColumn(name: string, rest: string): ColumnModel {
  const c: ColumnModel = {
    orig: name, name, type: '', pk: false, nn: false, uq: false, unsigned: false, zerofill: false, ai: false,
    generated: '', def: '', charset: '', collation: '', comment: '', invisible: false,
  };
  const t = tokens(rest);
  if (!t || !t.length) return { ...c, type: rest, locked: 'Its definition could not be read.' };
  let i = 0;
  c.type = t[i++];
  if (t[i]?.startsWith('(')) c.type += t[i++];
  const unknown: string[] = [];
  let onUpdate = '';
  /** CURRENT_TIMESTAMP with its optional (precision) */
  const moment = () => {
    let v = t[i++] ?? '';
    if (t[i]?.startsWith('(')) v += t[i++];
    return v;
  };
  while (i < t.length) {
    const w = t[i].toUpperCase();
    const next = t[i + 1]?.toUpperCase();
    if (w === 'UNSIGNED') (c.unsigned = true), i++;
    else if (w === 'ZEROFILL') (c.zerofill = true), i++;
    else if (w === 'CHARACTER' && next === 'SET') (c.charset = t[i + 2] ?? ''), (i += 3);
    else if (w === 'COLLATE') (c.collation = t[i + 1] ?? ''), (i += 2);
    else if (w === 'NOT' && next === 'NULL') (c.nn = true), (i += 2);
    else if (w === 'NULL') i++;
    else if (w === 'AUTO_INCREMENT') (c.ai = true), i++;
    else if (w === 'INVISIBLE' || /^\/\*!\d+ INVISIBLE \*\/$/.test(w)) (c.invisible = true), i++;
    else if (w === 'COMMENT') i += 2; // the real text comes from information_schema
    else if (w === 'ON' && next === 'UPDATE') {
      i += 2;
      onUpdate = moment();
    } else if (w === 'DEFAULT') {
      i++;
      const first = t[i] ?? '';
      if (NOW.test(first)) c.def = moment();
      else if (/^[bxn_]\w*$/i.test(first) && t[i + 1]?.startsWith("'")) (c.def = first + t[i + 1]), (i += 2);
      else if (/^\w+$/.test(first) && t[i + 1]?.startsWith('(')) (c.def = first + t[i + 1]), (i += 2);
      else (c.def = first), i++;
    } else if (w === 'GENERATED' && next === 'ALWAYS' && t[i + 2]?.toUpperCase() === 'AS' && t[i + 3]?.startsWith('(')) {
      c.def = t[i + 3].slice(1, -1);
      i += 4;
      const kind = t[i]?.toUpperCase();
      c.generated = kind === 'STORED' || kind === 'PERSISTENT' ? 'STORED' : 'VIRTUAL';
      if (kind === 'STORED' || kind === 'PERSISTENT' || kind === 'VIRTUAL') i++;
    } else unknown.push(t[i++]);
  }
  if (onUpdate) c.def = (c.def ? c.def + ' ' : '') + 'ON UPDATE ' + onUpdate;
  if (unknown.length) c.locked = `It uses an option this editor cannot keep: ${unknown.join(' ').slice(0, 120)}`;
  return c;
}

export interface ColumnFacts {
  name: string;
  charset?: string;
  collation?: string;
  comment?: string;
}

export function parseTable(
  ddl: string,
  facts: ColumnFacts[],
  table: { name: string; engine: string; charset: string; collation: string; comment: string },
): LoadedTable {
  const key = (n: string) => n.toLowerCase();
  const byName = new Map(facts.map((f) => [key(f.name), f]));
  const columns: ColumnModel[] = [];
  let pk: string[] = [];
  let pkPrefix = false;
  const unique: Record<string, string[]> = {};
  const indexNames: string[] = [];
  const items: Item[] = [];
  for (const raw of ddl.split('\n').slice(1)) {
    if (/^\)/.test(raw)) break;
    const line = raw.trim().replace(/,$/, '');
    const col = /^`((?:[^`]|``)+)`\s+([\s\S]*)$/.exec(line);
    if (col) {
      const c = parseColumn(col[1].replace(/``/g, '`'), col[2]);
      const f = byName.get(key(c.name));
      if (f) {
        c.charset = f.charset ?? '';
        c.collation = f.collation ?? '';
        c.comment = f.comment ?? '';
      }
      columns.push(c);
      continue;
    }
    const con = /^CONSTRAINT\s+`((?:[^`]|``)+)`\s+(FOREIGN KEY|CHECK)\b/i.exec(line);
    if (con) {
      const n = con[1].replace(/``/g, '`');
      items.push({ orig: n, name: n, kind: /^C/i.test(con[2]) ? 'check' : 'fk', def: line });
      continue;
    }
    const idx = /^(PRIMARY|UNIQUE|FULLTEXT|SPATIAL)?\s*KEY\s*(?:`((?:[^`]|``)+)`)?\s*(\([\s\S]*)$/i.exec(line);
    if (!idx) continue;
    const name = idx[2]?.replace(/``/g, '`');
    if (name) indexNames.push(name);
    const kind = (idx[1] ?? '').toUpperCase();
    const group = tokens(idx[3])?.[0] ?? '()';
    const inner = group.slice(1, -1);
    const names = [...inner.matchAll(/`((?:[^`]|``)+)`/g)].map((m) => m[1].replace(/``/g, '`'));
    const plain = inner === names.map(ident).join(',');
    if (kind === 'PRIMARY') {
      pk = names;
      pkPrefix = !plain;
    } else if (kind === 'UNIQUE' && names.length === 1 && plain && name) (unique[names[0]] ??= []).push(name);
    else if (name) items.push({ orig: name, name, kind: kind ? (kind.toLowerCase() as ItemKind) : 'index', def: line });
  }
  if (!columns.length) throw new Error('The structure of this table could not be read.');
  // a wrongly read column list would produce a wrong ALTER, so both sources must agree
  if (columns.length !== facts.length || columns.some((c) => !byName.has(key(c.name)))) {
    throw new Error('The structure of this table could not be read reliably. Use an ALTER TABLE script instead.');
  }
  for (const c of columns) {
    c.pk = pk.includes(c.name);
    c.uq = !!unique[c.name]?.length;
  }
  return { model: { ...table, columns, items }, pk, pkPrefix, unique, indexNames, ddl };
}

const bad = (c: { name: string }, why: string) => new Error(`Column "${c.name}": ${why}`);

/** Accept a type name with plain arguments only; anything else could smuggle in other clauses. */
function checkType(c: ColumnModel): string {
  const type = c.type.trim();
  const t = tokens(type);
  if (!t || !/^[a-z]\w*$/i.test(t[0] ?? '') || t.length > 2) throw bad(c, `"${type.slice(0, 60)}" is not a valid data type.`);
  if (t[1]) {
    const isList = /^(enum|set)$/i.test(t[0]);
    const inner = t[1].slice(1, -1).trim();
    const ok = isList
      ? /^'(?:[^'\\]|''|\\.)*'(?:\s*,\s*'(?:[^'\\]|''|\\.)*')*$/s.test(inner)
      : /^\d+(\s*,\s*\d+)?$/.test(inner);
    if (!ok) throw bad(c, `"${type.slice(0, 60)}" is not a valid data type.`);
  }
  if (!t[1] && /^(varchar|varbinary|enum|set)$/i.test(t[0])) throw bad(c, `${t[0].toUpperCase()} needs a length or values, for example VARCHAR(255).`);
  return type;
}

/** Default clause from what was typed. Plain words in a text column are quoted for the user. */
function defaultClause(c: ColumnModel): string {
  let text = c.def.trim();
  if (!text) return '';
  let upd = '';
  const m = /(?:^|\s)ON\s+UPDATE\s+((?:current_timestamp|now|localtime|localtimestamp)(?:\s*\(\s*\d?\s*\))?)$/i.exec(text);
  if (m) {
    upd = ` ON UPDATE ${m[1]}`;
    text = text.slice(0, m.index).trim();
    if (!text) return upd;
  }
  const t = tokens(text);
  const one = t?.length === 1 ? t[0] : undefined;
  const ok =
    (one !== undefined &&
      (/^'/.test(one) || /^\(/.test(one) || /^[+-]?(\d+(\.\d*)?|\.\d+)(e[+-]?\d+)?$/i.test(one) || /^(null|true|false)$/i.test(one) || NOW.test(one))) ||
    (t?.length === 2 && NOW.test(t[0]) && /^\(\s*\d?\s*\)$/.test(t[1])) ||
    (t?.length === 2 && /^[bxn]$|^_\w+$/i.test(t[0]) && t[1].startsWith("'")) ||
    // a function default as MariaDB lists it, e.g. uuid()
    (t?.length === 2 && /^\w+$/.test(t[0]) && t[1].startsWith('('));
  if (ok) return ` DEFAULT ${text}${upd}`;
  if (isText(c.type)) return ` DEFAULT ${str(c.def.trim())}`;
  if (/^(date|datetime|timestamp|time|year)\b/i.test(c.type) && /^[\d:. -]+$/.test(text)) return ` DEFAULT ${str(text)}${upd}`;
  throw bad(c, `"${text.slice(0, 60)}" is not a valid default. Put an expression in brackets, for example (UUID()).`);
}

const word = (c: ColumnModel, v: string, what: string) => {
  if (!/^\w+$/.test(v)) throw bad(c, `"${v.slice(0, 40)}" is not a valid ${what}.`);
  return v;
};

export function columnDefinition(c: ColumnModel): string {
  const type = checkType(c);
  let s = `${ident(c.name)} ${type}`;
  if ((c.unsigned || c.zerofill) && !isNumber(type)) throw bad(c, 'UN and ZF are only for number types.');
  if (c.unsigned) s += ' UNSIGNED';
  if (c.zerofill) s += ' ZEROFILL';
  if (isText(type)) {
    if (c.charset) s += ` CHARACTER SET ${word(c, c.charset, 'character set')}`;
    if (c.collation) s += ` COLLATE ${word(c, c.collation, 'collation')}`;
  }
  if (c.generated) {
    const t = tokens(`(${c.def.trim()})`);
    if (!c.def.trim() || t?.length !== 1) throw bad(c, 'a generated column needs a complete expression in Default / Expression.');
    if (c.ai) throw bad(c, 'a generated column cannot be auto increment.');
    s += ` GENERATED ALWAYS AS (${c.def.trim()}) ${c.generated === 'STORED' ? 'STORED' : 'VIRTUAL'}`;
    if (c.nn) s += ' NOT NULL';
  } else {
    if (c.ai && c.def.trim()) throw bad(c, 'an auto increment column cannot have a default.');
    if ((c.nn || c.pk) && /^null$/i.test(c.def.trim())) throw bad(c, 'a NOT NULL column cannot have NULL as its default.');
    s += c.nn || c.pk ? ' NOT NULL' : ' NULL';
    s += defaultClause(c);
    if (c.ai) s += ' AUTO_INCREMENT';
  }
  if (c.invisible) s += ' INVISIBLE';
  if (c.comment) s += ` COMMENT ${str(c.comment)}`;
  return s;
}

/** Positions (in `seq`) of a longest increasing run: the columns that can stay where they are. */
function longestIncreasing(seq: number[]): Set<number> {
  const len = seq.map(() => 1);
  const prev = seq.map(() => -1);
  let best = -1;
  for (let i = 0; i < seq.length; i++) {
    for (let j = 0; j < i; j++) if (seq[j] < seq[i] && len[j] + 1 > len[i]) (len[i] = len[j] + 1), (prev[i] = j);
    if (best < 0 || len[i] > len[best]) best = i;
  }
  const keep = new Set<number>();
  for (let i = best; i >= 0; i = prev[i]) keep.add(i);
  return keep;
}

const NAME_BAD = /[\u0000-\u001f\u007f]/;
export function checkName(what: string, n: string) {
  if (!n.trim()) throw new Error(`${what} needs a name.`);
  if (n.length > 64) throw new Error(`${what} "${n.slice(0, 20)}…" is longer than 64 characters.`);
  if (NAME_BAD.test(n) || n !== n.trimEnd()) throw new Error(`${what} "${n.slice(0, 40)}" has a line break, a control character or a space at the end.`);
}

const FIELDS = ['name', 'type', 'nn', 'unsigned', 'zerofill', 'ai', 'generated', 'def', 'charset', 'collation', 'comment', 'invisible'] as const;

/** What is added must be complete, use columns of the table and have a free name. Returns the items with their names. */
export function newItems(want: TableModel, taken: Set<string>, table: string, most: number): Item[] {
  const out: Item[] = [];
  for (const x of want.items ?? []) {
    if (x.orig !== undefined || x.def !== undefined) continue;
    const what = x.kind === 'fk' ? 'foreign key' : 'index';
    const label = x.name.trim() ? `${what} "${x.name.trim().slice(0, 60)}"` : `new ${what}`;
    const columns = x.columns ?? [];
    const refColumns = x.refColumns ?? [];
    if (!columns.length) throw new Error(`Choose the columns of the ${label}.`);
    if (new Set(columns).size !== columns.length) throw new Error(`The ${label} names a column twice.`);
    const strange = columns.find((c) => !want.columns.some((w) => w.name === c));
    if (strange !== undefined) throw new Error(`The ${label} uses column "${strange.slice(0, 60)}", which is not in the table.`);
    if (x.kind === 'fk') {
      if (!x.ref) throw new Error(`Choose the table that the ${label} refers to.`);
      if (refColumns.length !== columns.length) throw new Error(`The ${label} needs as many referenced columns as columns (${columns.length}).`);
      for (const a of [x.onDelete, x.onUpdate]) if (a && !(ACTIONS as readonly string[]).includes(a)) throw new Error('The page sent an unexpected value.');
    }
    let name = x.name.trim();
    if (name) {
      checkName(what === 'index' ? 'An index' : 'A foreign key', name);
      if (taken.has(name.toLowerCase())) throw new Error(`The name "${name}" is already used in this table. To replace it, delete the old one and press Apply first.`);
    } else {
      const base = `${x.kind === 'fk' ? 'fk' : x.kind === 'unique' ? 'uq' : 'idx'}_${table}_${columns.join('_')}`.replace(/[^\p{L}\p{N}_]/gu, '_').slice(0, most - 4);
      name = base;
      for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${base}_${i}`;
    }
    taken.add(name.toLowerCase());
    out.push({ ...x, name, columns, refColumns });
  }
  return out;
}

const KEYWORD: Partial<Record<ItemKind, string>> = { index: 'INDEX', unique: 'UNIQUE INDEX', fulltext: 'FULLTEXT INDEX', spatial: 'SPATIAL INDEX' };

export interface AlterPlan {
  /** undefined when nothing changed */
  sql?: string;
  dropped: string[];
  renamedTo?: string;
}

/** One ALTER TABLE that turns the loaded table into `want`. Throws a readable error when something is not valid. */
export function buildAlter(db: string, was: LoadedTable, want: TableModel): AlterPlan {
  const old = new Map(was.model.columns.map((c) => [c.orig!, c]));
  const cols = want.columns;
  if (!cols.length) throw new Error('A table needs at least one column.');
  checkName('The table', want.name);
  const names = new Set<string>();
  const origs = new Set<string>();
  for (const c of cols) {
    checkName('A column', c.name);
    const k = c.name.toLowerCase();
    if (names.has(k)) throw new Error(`There are two columns named "${c.name}".`);
    names.add(k);
    if (c.orig !== undefined) {
      if (!old.has(c.orig) || origs.has(c.orig)) throw new Error('The edited table does not match the loaded one. Reload and try again.');
      origs.add(c.orig);
    }
  }
  if (cols.filter((c) => c.ai).length > 1) throw new Error('Only one column can be auto increment.');

  const clauses: string[] = [];
  const dropped = was.model.columns.filter((c) => !origs.has(c.orig!)).map((c) => c.orig!);
  for (const d of dropped) clauses.push(`DROP COLUMN ${ident(d)}`);

  // indexes, foreign keys and checks: a foreign key goes first, it may need the index
  const items = was.model.items ?? [];
  const keeps = new Set((want.items ?? items).filter((x) => x.orig !== undefined).map((x) => x.orig!));
  const going = items.filter((x) => !keeps.has(x.orig!)).sort((a, b) => Number(b.kind === 'fk') - Number(a.kind === 'fk'));
  for (const x of going) clauses.push(`DROP ${x.kind === 'fk' ? 'FOREIGN KEY' : x.kind === 'check' ? 'CONSTRAINT' : 'INDEX'} ${ident(x.orig!)}`);

  // unique indexes that go away
  const added: string[] = [];
  const taken = new Set([...was.indexNames, ...items.map((x) => x.name)].map((n) => n.toLowerCase()));
  for (const c of cols) {
    const before = c.orig !== undefined && old.get(c.orig)!.uq;
    if (before && !c.uq) for (const n of was.unique[c.orig!] ?? []) clauses.push(`DROP INDEX ${ident(n)}`);
    if (!before && c.uq) {
      let n = `${c.name.slice(0, 54)}_UNIQUE`;
      for (let i = 2; taken.has(n.toLowerCase()); i++) n = `${c.name.slice(0, 50)}_UNIQUE${i}`;
      taken.add(n.toLowerCase());
      added.push(`ADD UNIQUE INDEX ${ident(n)} (${ident(c.name)})`);
    }
  }

  // primary key, compared by the names the columns have now in the database
  const kept = was.pk.map((p) => cols.find((c) => c.orig === p && c.pk)).filter((c): c is ColumnModel => !!c);
  const pkNow = [...kept, ...cols.filter((c) => c.pk && !kept.includes(c))];
  const samePk = pkNow.length === was.pk.length && pkNow.every((c, i) => c.orig === was.pk[i]);
  if (!samePk) {
    if (was.pkPrefix) throw new Error('This primary key uses only part of a column, so it cannot be changed here. Use an ALTER TABLE script.');
    if (was.pk.length) clauses.push('DROP PRIMARY KEY');
    if (pkNow.length) added.push(`ADD PRIMARY KEY (${pkNow.map((c) => ident(c.name)).join(', ')})`);
  }

  const order = was.model.columns.map((c) => c.orig!);
  const existing = cols.filter((c) => c.orig !== undefined);
  const stay = longestIncreasing(existing.map((c) => order.indexOf(c.orig!)));
  let prev: ColumnModel | undefined;
  for (const c of cols) {
    const place = prev ? `AFTER ${ident(prev.name)}` : 'FIRST';
    prev = c;
    if (c.orig === undefined) {
      clauses.push(`ADD COLUMN ${columnDefinition(c)} ${place}`);
      continue;
    }
    const o = old.get(c.orig)!;
    const moved = !stay.has(existing.indexOf(c));
    const changed = FIELDS.some((f) => c[f] !== o[f]) || (c.pk && !o.pk && !o.nn);
    if (!moved && !changed) continue;
    if (o.locked) throw bad(o, `it cannot be changed or moved here. ${o.locked}`);
    const def = columnDefinition(c);
    clauses.push((c.name === o.name ? 'MODIFY COLUMN ' : `CHANGE COLUMN ${ident(c.orig)} `) + def + (moved ? ' ' + place : ''));
  }
  clauses.push(...added);
  for (const x of want.items ?? []) if (x.orig === undefined && x.def !== undefined) clauses.push(`ADD ${x.def}`);
  for (const x of newItems(want, taken, want.name, 64)) {
    const list = x.columns!.map(ident).join(', ');
    if (x.kind === 'fk') clauses.push(`ADD CONSTRAINT ${ident(x.name)} FOREIGN KEY (${list}) REFERENCES ${ident(x.ref!)} (${x.refColumns!.map(ident).join(', ')})${x.onDelete ? ` ON DELETE ${x.onDelete}` : ''}${x.onUpdate ? ` ON UPDATE ${x.onUpdate}` : ''}`);
    else if (KEYWORD[x.kind]) clauses.push(`ADD ${KEYWORD[x.kind]} ${ident(x.name)} (${list})`);
    else throw new Error('The page sent an unexpected value.');
  }

  const opt = (v: string, what: string) => {
    if (!/^\w+$/.test(v)) throw new Error(`"${v.slice(0, 40)}" is not a valid ${what}.`);
    return v;
  };
  const m = was.model;
  if (want.engine !== m.engine) clauses.push(`ENGINE = ${opt(want.engine, 'engine')}`);
  if (want.charset !== m.charset || want.collation !== m.collation) {
    clauses.push(`DEFAULT CHARACTER SET ${opt(want.charset, 'character set')}${want.collation ? ` COLLATE ${opt(want.collation, 'collation')}` : ''}`);
  }
  if (want.comment !== m.comment) clauses.push(`COMMENT = ${str(want.comment)}`);
  const renamedTo = want.name !== m.name ? want.name : undefined;
  if (renamedTo) clauses.push(`RENAME TO ${ident(db)}.${ident(renamedTo)}`);

  if (!clauses.length) return { dropped };
  return { sql: `ALTER TABLE ${ident(db)}.${ident(m.name)}\n  ${clauses.join(',\n  ')}`, dropped, renamedTo };
}

/** The page is only a messenger: keep the expected fields with the expected types, refuse the rest. */
export function readModel(x: unknown): TableModel {
  const o = x as Record<string, unknown>;
  const s = (v: unknown) => {
    if (typeof v !== 'string' || v.length > 100_000) throw new Error('The page sent an unexpected value.');
    return v;
  };
  if (!o || !Array.isArray(o.columns) || o.columns.length > 5000) throw new Error('The page sent an unexpected value.');
  const names = (v: unknown) => {
    if (!Array.isArray(v) || v.length > 100) throw new Error('The page sent an unexpected value.');
    return v.map(s);
  };
  if (o.items !== undefined && (!Array.isArray(o.items) || o.items.length > 5000)) throw new Error('The page sent an unexpected value.');
  return {
    // `def` is only for what the server wrote, so the page cannot send it
    items: (o.items as Record<string, unknown>[] | undefined)?.map((i): Item => {
      if (i.orig !== undefined) return { orig: s(i.orig), name: s(i.orig), kind: 'index' };
      if (!['index', 'unique', 'fulltext', 'spatial', 'fk'].includes(i.kind as string)) throw new Error('The page sent an unexpected value.');
      return { name: s(i.name), kind: i.kind as ItemKind, columns: names(i.columns), ref: i.ref ? s(i.ref) : undefined, refColumns: names(i.refColumns ?? []), onDelete: i.onDelete ? s(i.onDelete) : undefined, onUpdate: i.onUpdate ? s(i.onUpdate) : undefined };
    }),
    name: s(o.name), engine: s(o.engine), charset: s(o.charset), collation: s(o.collation), comment: s(o.comment),
    columns: (o.columns as Record<string, unknown>[]).map((c) => ({
      orig: c.orig === undefined ? undefined : s(c.orig),
      name: s(c.name), type: s(c.type),
      pk: !!c.pk, nn: !!c.nn, uq: !!c.uq, unsigned: !!c.unsigned, zerofill: !!c.zerofill, ai: !!c.ai, invisible: !!c.invisible,
      generated: c.generated === 'STORED' ? 'STORED' as const : c.generated === 'VIRTUAL' ? 'VIRTUAL' as const : '' as const,
      def: s(c.def), charset: s(c.charset), collation: s(c.collation), comment: s(c.comment),
    })),
  };
}
