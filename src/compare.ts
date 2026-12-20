import type { Driver } from './drivers';
import { PgTable, buildPgAlter, createPg, dq, dropItem, full, readTables } from './pgTable';
import { displayName } from './names';
import { ColumnModel, Item, LoadedTable, TableModel, buildAlter, ident, parseTable, str } from './tableModel';
import type { DbType } from './types';

/** Tables whose structure could not be read keep the reason. */
export type Tables = Map<string, LoadedTable | string>;

export interface Difference {
  table: string;
  /** same; only in the one to copy from; only in the one to change; different; could not be compared */
  state: 'same' | 'missing' | 'extra' | 'different' | 'unknown';
  lines: string[];
  /** makes the second like the first */
  sql: string[];
  /** has to run after every table is there */
  later: string[];
  /** would delete something, so it is only written as a comment */
  risky: string[];
}

const isMy = (t: DbType) => t === 'mysql' || t === 'mariadb';
export const canCompare = (t: DbType) => isMy(t) || t === 'postgres';

/** The structure of every table of a database. */
export async function readStructure(driver: Driver, type: DbType, db: string, say: (done: number, all: number) => void = () => undefined, stopped: () => boolean = () => false): Promise<Tables> {
  if (type === 'postgres') return driver.session!(db, false, (s) => readTables(s.rows));
  const d = str(db);
  const t = (await driver.query(
    `SELECT t.TABLE_NAME AS n, t.ENGINE AS e, t.TABLE_COLLATION AS co, t.TABLE_COMMENT AS cm, (SELECT c.CHARACTER_SET_NAME FROM information_schema.COLLATIONS c WHERE c.COLLATION_NAME = t.TABLE_COLLATION LIMIT 1) AS cs
     FROM information_schema.TABLES t WHERE t.TABLE_SCHEMA = ${d} AND t.TABLE_TYPE = 'BASE TABLE' ORDER BY t.TABLE_NAME`, db)).rows;
  const cols = new Map<string, { name: string; charset: string; collation: string; comment: string }[]>();
  const s = (v: unknown) => (v === null || v === undefined ? '' : String(v));
  for (const c of (await driver.query(`SELECT TABLE_NAME AS t, COLUMN_NAME AS n, CHARACTER_SET_NAME AS cs, COLLATION_NAME AS co, COLUMN_COMMENT AS cm FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ${d} ORDER BY TABLE_NAME, ORDINAL_POSITION`, db)).rows) {
    const list = cols.get(s(c.t)) ?? [];
    list.push({ name: s(c.n), charset: s(c.cs), collation: s(c.co), comment: s(c.cm) });
    cols.set(s(c.t), list);
  }
  const out: Tables = new Map();
  for (const x of t) {
    if (stopped()) throw new Error('Stopped by you.');
    const name = s(x.n);
    try {
      const ddl = s((await driver.query(`SHOW CREATE TABLE ${ident(db)}.${ident(name)}`, db)).rows[0]?.['Create Table']);
      out.set(name, parseTable(ddl, cols.get(name) ?? [], { name, engine: s(x.e), charset: s(x.cs) || s(x.co).split('_')[0], collation: s(x.co), comment: s(x.cm) }));
    } catch (e) {
      out.set(name, (e as Error).message);
    }
    say(out.size, t.length);
  }
  return out;
}

/** MySQL 8 no longer writes the display width, older ones do: int(11) and int are the same. */
const plainType = (t: string) => t.toLowerCase().replace(/^(tinyint|smallint|mediumint|int|bigint|year)\((\d+)\)$/, (all, ty, n) => (ty === 'tinyint' && n === '1' ? all : ty)).replace(/,\s+/g, ',');
const plainDef = (d: string) => d.replace(/\s+/g, ' ').replace(/\bKEY\b/g, 'INDEX').trim();

const about = (c: ColumnModel) => [c.serial ?? c.type, c.unsigned && 'unsigned', c.nn && 'not null', c.ai && (c.identity ? 'identity' : 'auto increment'), c.generated ? `computed: ${c.def}` : c.def && !c.serial && `default ${c.def}`, c.collation].filter(Boolean).join(', ');

/** What has to happen to `to` so that it is like `from`. Nothing is deleted: that is kept apart. */
export function compareTables(type: DbType, db: string, from: Tables, to: Tables): Difference[] {
  const pg = type === 'postgres';
  const out: Difference[] = [];
  for (const name of [...new Set([...from.keys(), ...to.keys()])].sort((a, b) => a.localeCompare(b))) {
    const a = from.get(name);
    const b = to.get(name);
    const d: Difference = { table: pg ? displayName(name) : name, state: 'same', lines: [], sql: [], later: [], risky: [] };
    out.push(d);
    try {
      if (typeof a === 'string' || typeof b === 'string') throw new Error(typeof a === 'string' ? a : (b as string));
      if (!b) {
        d.state = 'missing';
        d.lines.push(`${a!.model.columns.length} column(s)`);
        if (pg) {
          const c = createPg(a as PgTable);
          d.sql = c.sql;
          d.later = c.later;
        } else d.sql = [a!.ddl.replace(/^CREATE TABLE /, `CREATE TABLE ${ident(db)}.`).replace(/^(\) .*?) AUTO_INCREMENT=\d+/m, '$1')];
      } else if (!a) {
        d.state = 'extra';
        d.lines.push(`${b.model.columns.length} column(s)`);
        d.risky.push(`DROP TABLE ${pg ? full(b as PgTable) : `${ident(db)}.${ident(name)}`}`);
      } else if (pg && (a as PgTable).partition !== (b as PgTable).partition) throw new Error('One of them is partitioned in another way. Such a table has to be made again.');
      else {
        both(pg, db, a, b, d);
        if (d.lines.length) d.state = 'different';
      }
    } catch (e) {
      d.state = 'unknown';
      d.sql = [];
      d.later = [];
      d.risky = [];
      d.lines = [...d.lines, (e as Error).message];
    }
  }
  return out;
}

function both(pg: boolean, db: string, a: LoadedTable, b: LoadedTable, d: Difference) {
  // MySQL column names are the same in upper and lower case
  const key = (n: string) => (pg ? n : n.toLowerCase());
  const at = pg ? full(b as PgTable) : `${ident(db)}.${ident(b.model.name)}`;
  const theirs = new Map(b.model.columns.map((c) => [key(c.name), c]));
  const ours = new Set(a.model.columns.map((c) => key(c.name)));
  const columns = a.model.columns.map((c): ColumnModel => {
    const o = theirs.get(key(c.name));
    if (!o) {
      d.lines.push(`Column "${c.name}" is missing (${about(c)})`);
      return { ...c, orig: undefined };
    }
    // the sequence behind a serial column has its own name in each database
    const serial = !!c.serial && c.serial === o.serial;
    const want: ColumnModel = { ...c, orig: o.orig, type: plainType(c.type) === plainType(o.type) ? o.type : c.type, def: serial ? o.def : c.def, uq: c.uq || o.uq, name: pg ? c.name : c.name };
    const same = (['type', 'nn', 'unsigned', 'zerofill', 'ai', 'identity', 'generated', 'def', 'charset', 'collation', 'comment', 'invisible'] as const).every((f) => (want[f] ?? '') === (o[f] ?? ''));
    if (!same) {
      const [x, y] = [about(want), about(o)];
      d.lines.push(x === y ? `Column "${c.name}" has another comment or option` : `Column "${c.name}": ${y} → ${x}`);
    }
    if (c.uq && !o.uq) d.lines.push(`Column "${c.name}" must be unique`);
    if (o.uq && !c.uq) {
      d.lines.push(`Column "${c.name}" is unique only here`);
      for (const n of b.unique[o.name] ?? []) d.risky.push(pg ? `ALTER TABLE ${at} DROP CONSTRAINT ${dq(n)}` : `ALTER TABLE ${at} DROP INDEX ${ident(n)}`);
    }
    return want;
  });
  // columns that are only here stay behind the one they follow now
  b.model.columns.forEach((c, i) => {
    if (ours.has(key(c.name))) return;
    d.lines.push(`Column "${c.name}" is only here (${about(c)})`);
    d.risky.push(`ALTER TABLE ${at} DROP COLUMN ${pg ? dq(c.name) : ident(c.name)}`);
    const before = i ? b.model.columns[i - 1] : undefined;
    columns.splice(before ? columns.findIndex((x) => x.orig === before.orig) + 1 : 0, 0, { ...c, pk: false });
  });
  const pkA = a.pk.map(key).join('\n');
  const pkB = b.pk.map(key).join('\n');
  if (pkA !== pkB) d.lines.push(`Primary key: (${b.pk.join(', ') || 'none'}) → (${a.pk.join(', ') || 'none'})`);

  const items: Item[] = [];
  const replaced: Item[] = [];
  const left = new Map((b.model.items ?? []).map((x) => [x.name, x]));
  const word = (x: Item) => (x.kind === 'fk' ? 'Foreign key' : x.kind === 'check' ? 'Check' : x.kind === 'exclude' ? 'Constraint' : 'Index');
  for (const x of a.model.items ?? []) {
    const o = left.get(x.name);
    left.delete(x.name);
    if (o && plainDef(o.def ?? '') === plainDef(x.def ?? '') && !!o.plain === !!x.plain) {
      items.push(o);
      continue;
    }
    d.lines.push(o ? `${word(x)} "${x.name}" is different: ${o.def} → ${x.def}` : `${word(x)} "${x.name}" is missing: ${x.def}`);
    if (o) replaced.push(o);
    if (pg && x.kind === 'fk') d.later.push(`ALTER TABLE ${at} ADD CONSTRAINT ${dq(x.name)} ${x.def}`);
    else items.push({ ...x, orig: undefined });
  }
  const drop = (x: Item) => (pg ? dropItem((b as PgTable).schema, at, x) : `ALTER TABLE ${at} DROP ${x.kind === 'fk' ? 'FOREIGN KEY' : x.kind === 'check' ? 'CONSTRAINT' : 'INDEX'} ${ident(x.name)}`);
  for (const x of left.values()) {
    items.push(x);
    d.lines.push(`${word(x)} "${x.name}" is only here: ${x.def}`);
    d.risky.push(drop(x));
  }
  if (a.model.comment !== b.model.comment) d.lines.push('The comment of the table is different');
  if (a.model.engine !== b.model.engine) d.lines.push(`Engine: ${b.model.engine} → ${a.model.engine}`);
  if (a.model.collation !== b.model.collation) d.lines.push(`Collation of new columns: ${b.model.collation} → ${a.model.collation}`);

  // the primary key must come in the order of the other table, which the form does not need to know
  const was = { ...b, model: { ...b.model, items: (b.model.items ?? []).filter((x) => !replaced.includes(x)) } };
  const want: TableModel = { ...a.model, name: b.model.name, columns, items };
  for (const x of replaced) d.sql.push(drop(x));
  const movedPk = pkA !== pkB && [...a.pk].map(key).sort().join('\n') === [...b.pk].map(key).sort().join('\n');
  if (movedPk) {
    const list = a.pk.map(pg ? dq : ident).join(', ');
    d.sql.push(pg ? `ALTER TABLE ${at} DROP CONSTRAINT ${dq((b as PgTable).pkName!)};\nALTER TABLE ${at} ADD PRIMARY KEY (${list})` : `ALTER TABLE ${at} DROP PRIMARY KEY, ADD PRIMARY KEY (${list})`);
  }
  const plan = pg ? buildPgAlter(was as PgTable, want) : buildAlter(db, was, want);
  if (plan.sql) {
    d.sql.push(plan.sql);
    if (!d.lines.length) d.lines.push('The columns are in another order');
  }
}

/** One script for everything. What would delete something is there only as a comment. */
export function scriptOf(type: DbType, list: Difference[], from: string, to: string): string {
  const one = (x: string) => x.trim().replace(/;$/, '') + ';\n';
  const comment = (x: string) => one(x).trimEnd().split('\n').map((l) => `-- ${l}`).join('\n') + '\n';
  // a name with a line break must not end the comment
  const flat = (x: string) => x.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ');
  const out = [`-- Changes "${flat(to)}" so that its tables are like those of "${flat(from)}".\n-- Read it before you run it, and make a backup first. Only tables are compared, not views, functions, triggers or rows.\n`];
  const work = list.filter((d) => d.sql.length || d.later.length);
  const my = isMy(type) && work.length > 0;
  if (my) out.push('SET FOREIGN_KEY_CHECKS = 0;\n');
  if (type === 'postgres' && work.length) {
    out.push('BEGIN;\n');
    const schemas = [...new Set(list.filter((d) => d.state === 'missing').flatMap((d) => /^CREATE TABLE ("(?:[^"]|"")+")\./.exec(d.sql[0])?.[1] ?? []))].filter((x) => x !== '"public"');
    out.push(...schemas.map((x) => `CREATE SCHEMA IF NOT EXISTS ${x};\n`));
  }
  for (const d of [...work.filter((x) => x.state === 'missing'), ...work.filter((x) => x.state !== 'missing')]) if (d.sql.length) out.push(`-- ${flat(d.table)}\n${d.sql.map(one).join('')}`);
  const later = work.flatMap((d) => d.later);
  if (later.length) out.push(`-- Foreign keys, after every table is there\n${later.map(one).join('')}`);
  if (my) out.push('SET FOREIGN_KEY_CHECKS = 1;\n');
  if (type === 'postgres' && work.length) out.push('COMMIT;\n');
  const risky = list.flatMap((d) => d.risky);
  if (risky.length) out.push(`-- Only in "${flat(to)}". These DELETE something, so they do not run: remove the dashes if you want them.\n${risky.map(comment).join('')}`);
  for (const d of list.filter((x) => x.state === 'unknown')) out.push(`-- Not compared: ${flat(d.table)}. ${flat(d.lines.join(' '))}\n`);
  return out.join('\n');
}
