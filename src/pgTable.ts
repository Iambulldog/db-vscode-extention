/**
 * Table structure of PostgreSQL, read from the catalogs, and the statements that turn one into another.
 * The search path must be empty while reading, so that every name comes with its schema.
 */
import { splitName } from './names';
import { tableName } from './pgTree';
import { AlterPlan, ColumnModel, Item, ItemKind, LoadedTable, TableModel, checkName, newItems, tokens } from './tableModel';

type Row = Record<string, unknown>;
type Ask = (sql: string) => Promise<Row[]>;
export const dq = (n: string) => '"' + n.replace(/"/g, '""') + '"';
const lit = (v: string) => (v.includes('\\') ? ' E' : '') + "'" + v.replace(/\\/g, '\\\\').replace(/'/g, "''") + "'";
const s = (v: unknown) => (v === null || v === undefined ? '' : String(v));

export interface PgTable extends LoadedTable {
  schema: string;
  pkName?: string;
  /** PARTITION BY … of a partitioned table */
  partition?: string;
}
export const full = (t: { schema: string; model: { name: string } }, name = t.model.name) => `${dq(t.schema)}.${dq(name)}`;

const KINDS: Record<string, ItemKind> = { u: 'unique', f: 'fk', c: 'check', x: 'exclude' };

/** One table, or every ordinary table of the database. Tables of extensions and partitions are left out of the whole list. */
export async function readTables(ask: Ask, only?: string): Promise<Map<string, PgTable>> {
  await ask("SET LOCAL search_path = ''");
  let which = "n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND NOT c.relispartition AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')";
  if (only !== undefined) {
    const p = splitName(only);
    which = `n.nspname = ${lit(p.length > 1 ? p[0] : 'public')} AND c.relname = ${lit(p[p.length - 1])}`;
  }
  const from = `pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace`;
  const tables = await ask(`SELECT c.oid::text AS oid, n.nspname AS s, c.relname AS n, c.relkind AS k, obj_description(c.oid, 'pg_class') AS cm, CASE WHEN c.relkind = 'p' THEN pg_get_partkeydef(c.oid) END AS by
    FROM ${from} WHERE ${which} AND c.relkind ${only === undefined ? "IN ('r', 'p')" : "IN ('r', 'p', 'v', 'm', 'f')"} ORDER BY n.nspname, c.relname`);
  if (only !== undefined) {
    if (!tables.length) throw new Error('This table does not exist any more, or you may not see it.');
    if (!['r', 'p'].includes(s(tables[0].k))) throw new Error('Only ordinary tables can be edited here, not views or foreign tables.');
  }
  const group = (rows: Row[]) => {
    const m = new Map<string, Row[]>();
    for (const r of rows) m.set(s(r.t), [...(m.get(s(r.t)) ?? []), r]);
    return m;
  };
  const here = `${which} AND c.relkind IN ('r', 'p')`;
  const cols = group(await ask(
    `SELECT a.attrelid::text AS t, a.attname AS n, format_type(a.atttypid, a.atttypmod) AS ty, a.attnotnull AS nn, a.attidentity AS idn, a.attgenerated AS gen, pg_get_expr(d.adbin, d.adrelid) AS def, col_description(a.attrelid, a.attnum) AS cm,
       CASE WHEN a.attcollation <> y.typcollation AND a.attcollation <> 0 THEN (SELECT format('%I.%I', cn.nspname, co.collname) FROM pg_collation co JOIN pg_namespace cn ON cn.oid = co.collnamespace WHERE co.oid = a.attcollation) END AS co,
       CASE a.atttypid WHEN 'int4'::regtype THEN 'serial' WHEN 'int8'::regtype THEN 'bigserial' WHEN 'int2'::regtype THEN 'smallserial' END AS ser,
       EXISTS (SELECT 1 FROM pg_depend o JOIN pg_class q ON q.oid = o.objid AND q.relkind = 'S' WHERE o.classid = 'pg_class'::regclass AND o.refclassid = 'pg_class'::regclass AND o.refobjid = c.oid AND o.refobjsubid = a.attnum AND o.deptype = 'a') AS own
     FROM pg_attribute a JOIN ${from.replace('pg_class c', 'pg_class c ON c.oid = a.attrelid')} JOIN pg_type y ON y.oid = a.atttypid LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE ${here} AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attrelid, a.attnum`));
  const cons = group(await ask(
    `SELECT k.conrelid::text AS t, k.conname AS n, k.contype AS ty, pg_get_constraintdef(k.oid) AS def, k.condeferrable OR NOT k.convalidated AS odd,
       (SELECT json_agg(a.attname ORDER BY x.o) FROM unnest(k.conkey) WITH ORDINALITY x(c, o) JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = x.c) AS cols
     FROM pg_constraint k JOIN ${from.replace('pg_class c', 'pg_class c ON c.oid = k.conrelid')} WHERE ${here} AND k.contype IN ('p', 'u', 'f', 'c', 'x') AND k.conparentid = 0 ORDER BY k.conrelid, k.contype <> 'p', k.conname`));
  const idx = group(await ask(
    `SELECT i.indrelid::text AS t, x.relname AS n, i.indisunique AS u, pg_get_indexdef(i.indexrelid) AS def FROM pg_index i JOIN pg_class x ON x.oid = i.indexrelid JOIN ${from.replace('pg_class c', 'pg_class c ON c.oid = i.indrelid')}
     WHERE ${here} AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = i.indexrelid AND k.contype IN ('p', 'u', 'x')) ORDER BY i.indrelid, x.relname`));

  const out = new Map<string, PgTable>();
  for (const t of tables) {
    const key = s(t.oid);
    const unique: Record<string, string[]> = {};
    const items: Item[] = [];
    let pk: string[] = [];
    let pkName: string | undefined;
    for (const k of cons.get(key) ?? []) {
      const names = (k.cols as string[] | null) ?? [];
      if (k.ty === 'p') (pk = names), (pkName = s(k.n));
      else if (k.ty === 'u' && names.length === 1 && !k.odd && /^UNIQUE \(/.test(s(k.def))) (unique[names[0]] ??= []).push(s(k.n));
      else items.push({ orig: s(k.n), name: s(k.n), kind: KINDS[s(k.ty)], def: s(k.def) });
    }
    for (const i of idx.get(key) ?? []) items.push({ orig: s(i.n), name: s(i.n), kind: i.u ? 'unique' : 'index', def: s(i.def), plain: true });
    const columns = (cols.get(key) ?? []).map((c): ColumnModel => {
      const n = s(c.n);
      const serial = c.own && /^nextval\(/.test(s(c.def)) ? s(c.ser) || undefined : undefined;
      return {
        orig: n, name: n, type: s(c.ty), pk: pk.includes(n), nn: !!c.nn, uq: !!unique[n], unsigned: false, zerofill: false, ai: !!s(c.idn), identity: c.idn === 'a' ? 'ALWAYS' : s(c.idn) ? 'BY DEFAULT' : undefined, serial,
        generated: c.gen === 's' ? 'STORED' : c.gen === 'v' ? 'VIRTUAL' : '', def: s(c.def), charset: '', collation: s(c.co), comment: s(c.cm), invisible: false,
        locked: s(c.gen) ? 'It is computed from other columns.' : undefined,
      };
    });
    const model: TableModel = { name: s(t.n), engine: '', charset: '', collation: '', comment: s(t.cm), columns, items };
    out.set(tableName(s(t.s), s(t.n)), {
      model, pk, pkName, pkPrefix: false, unique, schema: s(t.s), partition: s(t.by) || undefined, ddl: JSON.stringify([model, pk, pkName, unique]),
      indexNames: [pkName ?? '', ...Object.values(unique).flat()].filter(Boolean),
    });
  }
  return out;
}

/* ───────────── statements ───────────── */

const bad = (c: { name: string }, why: string) => new Error(`Column "${c.name}": ${why}`);
export const isText = (t: string) => /^\s*(text|character|char|varchar|bpchar|citext|name)\b/i.test(t);

function checkType(c: ColumnModel): string {
  const t = c.type.trim();
  // names with spaces, a schema or quotes, then (n) or (n, m), then more words (with time zone) and []
  if (!/^(?:[\p{L}_][\p{L}\p{N}_$]*|"(?:[^"]|"")+")(?:[ .]+(?:[\p{L}_][\p{L}\p{N}_$]*|"(?:[^"]|"")+"))*(?:\s*\(\s*\d+\s*(?:,\s*-?\d+\s*)?\))?(?: [a-z ]+)?(?:\s*\[\d*\])*$/iu.test(t)) throw bad(c, `"${t.slice(0, 60)}" is not a valid data type.`);
  return t;
}

const WORDS = /^(null|true|false|current_(date|time|timestamp|user|role|schema|catalog)|localtime|localtimestamp|session_user|user)$/i;
/** One expression; a comma or a semicolon outside of brackets would start something else. */
function defaultOf(c: ColumnModel): string {
  const t = c.def.trim();
  // plain words for a text column are the text itself; a quote, a function call, brackets or a cast make it an expression
  if (isText(c.type) && !/^E?'|^[("\[]|^[\w.]+\(|::/i.test(t) && !WORDS.test(t)) return lit(t).trim();
  const parts = tokens(t);
  let depth = 0;
  const ok = !!parts && parts.every((p) => {
    if (/^['"(`]/.test(p)) return !p.startsWith('`');
    for (const ch of p) {
      if (ch === '[') depth++;
      else if (ch === ']') depth--;
      else if (ch === ';' || (ch === ',' && depth <= 0)) return false;
    }
    return !/--|\/\*|\*\//.test(p);
  });
  if (!ok || depth) throw bad(c, `"${t.slice(0, 60)}" is not a valid default. Write one expression, for example now() or 'text'.`);
  if (/^(date|time|timestamp|uuid|interval)/i.test(c.type) && /^[\d:. +a-f-]+$/i.test(t)) return lit(t).trim();
  return t;
}

const collate = (c: ColumnModel) => {
  if (!c.collation || !isText(c.type)) return '';
  if (!/^(?:\w+|"(?:[^"]|"")+")\.(?:\w+|"(?:[^"]|"")+")$/.test(c.collation)) throw bad(c, 'its collation cannot be used here.');
  return ` COLLATE ${c.collation}`;
};

function definition(c: ColumnModel): string {
  const head = `${dq(c.name)} `;
  const nn = c.nn || c.pk ? ' NOT NULL' : '';
  if (c.serial && !c.ai) return head + c.serial + nn;
  let d = head + checkType(c) + collate(c);
  if (c.generated) return `${d} GENERATED ALWAYS AS (${c.def}) ${c.generated}${nn}`;
  if (c.ai) return `${d} GENERATED ${c.identity === 'ALWAYS' ? 'ALWAYS' : 'BY DEFAULT'} AS IDENTITY${nn}`;
  if (c.def.trim()) d += ` DEFAULT ${defaultOf(c)}`;
  return d + nn;
}

const limit = (what: string, n: string) => {
  checkName(what, n);
  if (Buffer.byteLength(n) > 63) throw new Error(`${what} "${n.slice(0, 20)}…" is longer than 63 bytes, which PostgreSQL would cut off.`);
};

export function addItem(at: string, x: Item): string {
  if (x.def !== undefined) return x.plain ? x.def : `ALTER TABLE ${at} ADD CONSTRAINT ${dq(x.name)} ${x.def}`;
  limit('A name', x.name);
  const list = x.columns!.map(dq).join(', ');
  if (x.kind === 'fk') {
    const p = splitName(x.ref!);
    const to = `${dq(p.length > 1 ? p[0] : 'public')}.${dq(p[p.length - 1])}`;
    return `ALTER TABLE ${at} ADD CONSTRAINT ${dq(x.name)} FOREIGN KEY (${list}) REFERENCES ${to} (${x.refColumns!.map(dq).join(', ')})${x.onDelete ? ` ON DELETE ${x.onDelete}` : ''}${x.onUpdate ? ` ON UPDATE ${x.onUpdate}` : ''}`;
  }
  if (x.kind !== 'index' && x.kind !== 'unique') throw new Error('PostgreSQL has no such index.');
  return `CREATE ${x.kind === 'unique' ? 'UNIQUE ' : ''}INDEX ${dq(x.name)} ON ${at} (${list})`;
}
export const dropItem = (schema: string, at: string, x: Item) => (x.plain ? `DROP INDEX ${dq(schema)}.${dq(x.name)}` : `ALTER TABLE ${at} DROP CONSTRAINT ${dq(x.name)}`);

/** The statements, in one text, that turn the loaded table into `want`. They are meant for one transaction. */
export function buildPgAlter(was: PgTable, want: TableModel): AlterPlan {
  const old = new Map(was.model.columns.map((c) => [c.orig!, c]));
  const cols = want.columns;
  if (!cols.length) throw new Error('A table needs at least one column.');
  limit('The table', want.name);
  const names = new Set<string>();
  const origs = new Set<string>();
  for (const c of cols) {
    limit('A column', c.name);
    if (names.has(c.name)) throw new Error(`There are two columns named "${c.name}".`);
    names.add(c.name);
    if (c.orig === undefined) continue;
    if (!old.has(c.orig) || origs.has(c.orig)) throw new Error('The edited table does not match the loaded one. Reload and try again.');
    origs.add(c.orig);
  }
  const at = full(was);
  const out: string[] = [];
  const items = was.model.items ?? [];
  const keeps = new Set((want.items ?? items).filter((x) => x.orig !== undefined).map((x) => x.orig!));
  for (const x of items) if (!keeps.has(x.orig!)) out.push(dropItem(was.schema, at, x));
  for (const c of cols) if (c.orig !== undefined && old.get(c.orig)!.uq && !c.uq) for (const n of was.unique[c.orig] ?? []) out.push(`ALTER TABLE ${at} DROP CONSTRAINT ${dq(n)}`);
  const kept = was.pk.map((p) => cols.find((c) => c.orig === p && c.pk)).filter((c): c is ColumnModel => !!c);
  const pkNow = [...kept, ...cols.filter((c) => c.pk && !kept.includes(c))];
  const samePk = pkNow.length === was.pk.length && pkNow.every((c, i) => c.orig === was.pk[i]);
  if (!samePk && was.pkName) out.push(`ALTER TABLE ${at} DROP CONSTRAINT ${dq(was.pkName)}`);

  const dropped = was.model.columns.filter((c) => !origs.has(c.orig!)).map((c) => c.orig!);
  if (dropped.length) out.push(`ALTER TABLE ${at}\n  ${dropped.map((d) => `DROP COLUMN ${dq(d)}`).join(',\n  ')}`);
  for (const c of cols) {
    if (c.orig === undefined || c.orig === c.name) continue;
    const o = old.get(c.orig)!;
    if (o.locked) throw bad(o, `it cannot be changed here. ${o.locked}`);
    if (old.has(c.name) && origs.has(c.name)) throw bad(c, 'another column has this name now. Rename that one first and press Apply.');
    out.push(`ALTER TABLE ${at} RENAME COLUMN ${dq(c.orig)} TO ${dq(c.name)}`);
  }

  const alter: string[] = [];
  const comments: string[] = [];
  for (const c of cols) {
    const n = dq(c.name);
    const o = c.orig === undefined ? undefined : old.get(c.orig)!;
    if (c.ai && c.def.trim()) throw bad(c, 'an identity column cannot have a default.');
    if (c.comment !== (o?.comment ?? '')) comments.push(`COMMENT ON COLUMN ${at}.${n} IS ${c.comment ? lit(c.comment).trim() : 'NULL'}`);
    if (!o) {
      alter.push(`ADD COLUMN ${definition(c)}`);
      continue;
    }
    const retyped = c.type.trim() !== o.type || c.collation !== o.collation;
    const changed = retyped || c.def.trim() !== o.def || c.ai !== o.ai || c.nn !== o.nn || c.generated !== o.generated || (c.identity ?? '') !== (o.identity ?? '');
    if (!changed) continue;
    if (o.locked || c.generated !== o.generated) throw bad(o, `it cannot be changed here. ${o.locked ?? 'It would have to be made again.'}`);
    if (o.ai && !c.ai) alter.push(`ALTER COLUMN ${n} DROP IDENTITY`);
    // a default of the old type could not be converted
    const redo = retyped && !!o.def && c.def.trim() !== o.def;
    if ((!c.def.trim() && o.def) || redo) alter.push(`ALTER COLUMN ${n} DROP DEFAULT`);
    if (retyped) {
      const type = checkType(c);
      // without USING the server refuses a value that does not fit, instead of cutting it off
      const using = isText(o.type) && !isText(type) ? ` USING ${n}::${type}` : '';
      alter.push(`ALTER COLUMN ${n} TYPE ${type}${collate(c)}${using}`);
    }
    if (c.def.trim() && c.def.trim() !== o.def) alter.push(`ALTER COLUMN ${n} SET DEFAULT ${defaultOf(c)}`);
    if ((c.nn || c.ai) && !o.nn) alter.push(`ALTER COLUMN ${n} SET NOT NULL`);
    if (!c.nn && !c.ai && !c.pk && o.nn) alter.push(`ALTER COLUMN ${n} DROP NOT NULL`);
    if (c.ai && !o.ai) alter.push(`ALTER COLUMN ${n} ADD GENERATED ${c.identity === 'ALWAYS' ? 'ALWAYS' : 'BY DEFAULT'} AS IDENTITY`);
    else if (c.ai && (c.identity ?? '') !== (o.identity ?? '')) alter.push(`ALTER COLUMN ${n} SET GENERATED ${c.identity === 'ALWAYS' ? 'ALWAYS' : 'BY DEFAULT'}`);
  }
  // a statement of its own: the type and the identity of one column cannot change in the same one
  const order = [/ DROP (IDENTITY|DEFAULT)$/, / TYPE /, / SET NOT NULL$/];
  const first = alter.filter((a) => order.some((r) => r.test(a)) && !a.startsWith('ADD COLUMN'));
  const rest = alter.filter((a) => !first.includes(a));
  const drops = first.filter((a) => order[0].test(a));
  for (const part of [drops, first.filter((a) => !drops.includes(a)), rest]) if (part.length) out.push(`ALTER TABLE ${at}\n  ${part.join(',\n  ')}`);

  const taken = new Set([...was.indexNames, ...items.map((x) => x.name)].map((n) => n.toLowerCase()));
  if (!samePk && pkNow.length) out.push(`ALTER TABLE ${at} ADD PRIMARY KEY (${pkNow.map((c) => dq(c.name)).join(', ')})`);
  for (const c of cols) if (c.uq && !(c.orig !== undefined && old.get(c.orig)!.uq)) out.push(`ALTER TABLE ${at} ADD UNIQUE (${dq(c.name)})`);
  for (const x of (want.items ?? []).filter((i) => i.orig === undefined && i.def !== undefined)) out.push(addItem(at, x));
  for (const x of newItems(want, taken, want.name, 63)) out.push(addItem(at, x));
  if (want.comment !== was.model.comment) comments.unshift(`COMMENT ON TABLE ${at} IS ${want.comment ? lit(want.comment).trim() : 'NULL'}`);
  out.push(...comments);
  const renamedTo = want.name !== was.model.name ? want.name : undefined;
  if (renamedTo) out.push(`ALTER TABLE ${at} RENAME TO ${dq(renamedTo)}`);
  return out.length ? { sql: out.join(';\n'), dropped, renamedTo } : { dropped };
}

/** A whole new table; its foreign keys come apart, because the other tables must be there first. */
export function createPg(t: PgTable): { sql: string[]; later: string[] } {
  const at = full(t);
  const lines = t.model.columns.map(definition);
  if (t.pk.length) lines.push(`${t.pkName ? `CONSTRAINT ${dq(t.pkName)} ` : ''}PRIMARY KEY (${t.pk.map(dq).join(', ')})`);
  for (const [c, names] of Object.entries(t.unique)) for (const n of names) lines.push(`CONSTRAINT ${dq(n)} UNIQUE (${dq(c)})`);
  const items = t.model.items ?? [];
  for (const x of items) if (!x.plain && x.kind !== 'fk') lines.push(`CONSTRAINT ${dq(x.name)} ${x.def}`);
  const sql = [`CREATE TABLE ${at} (\n  ${lines.join(',\n  ')}\n)${t.partition ? ` PARTITION BY ${t.partition}` : ''}`];
  for (const x of items) if (x.plain) sql.push(x.def!);
  if (t.model.comment) sql.push(`COMMENT ON TABLE ${at} IS ${lit(t.model.comment).trim()}`);
  for (const c of t.model.columns) if (c.comment) sql.push(`COMMENT ON COLUMN ${at}.${dq(c.name)} IS ${lit(c.comment).trim()}`);
  return { sql, later: items.filter((x) => x.kind === 'fk').map((x) => addItem(at, x)) };
}
