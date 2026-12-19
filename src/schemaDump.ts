import { sqlLiteral } from './dataFormat';
import type { Transfer } from './transfer';

/** What a whole database consists of, in the order it has to be created again. */
export interface Dump {
  before: string[];
  tables: { name: string; table: string; quoted: string; target: string }[];
  after: string[];
  /** other objects, for the summary */
  objects: number;
  missing: string;
}

type Row = Record<string, unknown>;
const s = (v: unknown) => String(v ?? '');
const my = (n: string) => '`' + n.replace(/`/g, '``') + '`';
const br = (n: string) => '[' + n.replace(/]/g, ']]') + ']';
const dq = (n: string) => '"' + n.replace(/"/g, '""') + '"';

/** Order by dependency: what `needs` names comes first. A circle keeps the given order. */
export function inOrder<T>(list: T[], name: (x: T) => string, needs: (x: T, other: T) => boolean): T[] {
  const out: T[] = [];
  const seen = new Set<string>();
  const visit = (x: T) => {
    if (seen.has(name(x))) return;
    seen.add(name(x));
    for (const o of list) if (o !== x && needs(x, o)) visit(o);
    out.push(x);
  };
  list.forEach(visit);
  return out;
}

/** A referenced table is filled before the table that refers to it. */
const byReference = (tables: Dump['tables'], refs: Row[]) => {
  const pairs = new Set(refs.map((r) => `${s(r.a)}\n${s(r.b)}`));
  return inOrder(tables, (t) => t.quoted, (t, o) => pairs.has(`${t.target}\n${o.target}`));
};

export async function readDump(t: Transfer, db: string): Promise<Dump> {
  switch (t.dialect) {
    case 'mysql': return mysqlDump(t, db);
    case 'postgres': return pgDump(t);
    case 'mssql': return mssqlDump(t, db);
    default: return oracleDump(t, db);
  }
}

/* ───────────── MySQL, MariaDB ───────────── */

/** the person who made it may not exist on the other server */
export const noDefiner = (text: string) => text.replace(/ DEFINER=(`(?:[^`]|``)*`|'[^']*')@(`(?:[^`]|``)*`|'[^']*')/, '');
/** ends with a sign that the body does not use */
const myBlock = (text: string) => {
  let sign = '$$';
  while (text.includes(sign)) sign += '$';
  return `DELIMITER ${sign}\n${text}${sign}\nDELIMITER ;\n`;
};

async function mysqlDump(t: Transfer, db: string): Promise<Dump> {
  const here = sqlLiteral(db, 'mysql');
  const list = await t.ask(`SELECT TABLE_NAME AS n, TABLE_TYPE AS ty FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${here} ORDER BY TABLE_NAME`);
  const create = async (kind: string, name: string, column: RegExp) => {
    const row = (await t.ask(`SHOW CREATE ${kind} ${my(name)}`))[0] ?? {};
    const key = Object.keys(row).find((k) => column.test(k));
    const text = key && row[key];
    if (!text) throw new Error(`You have no permission to read the source of ${kind.toLowerCase()} "${name}".`);
    return noDefiner(s(text));
  };
  const tables = list.filter((x) => x.ty === 'BASE TABLE').map((x) => ({ name: s(x.n), table: s(x.n), quoted: my(s(x.n)), target: my(s(x.n)) }));
  const before: string[] = [];
  for (const x of tables) before.push((await create('TABLE', x.name, /^Create Table$/i)) + ';\n');
  const views: { name: string; sql: string }[] = [];
  for (const x of list.filter((l) => l.ty === 'VIEW')) views.push({ name: s(x.n), sql: await create('VIEW', s(x.n), /^Create View$/i) });
  const after: string[] = [];
  for (const r of await t.ask(`SELECT ROUTINE_NAME AS n, ROUTINE_TYPE AS ty FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ${here} AND ROUTINE_TYPE IN ('FUNCTION', 'PROCEDURE') ORDER BY ROUTINE_TYPE, ROUTINE_NAME`)) {
    after.push(myBlock(await create(s(r.ty), s(r.n), /^Create (Function|Procedure)$/i)));
  }
  for (const v of inOrder(views, (x) => x.name, (x, o) => x.sql.includes(my(o.name)))) after.push(v.sql + ';\n');
  for (const r of await t.ask(`SELECT TRIGGER_NAME AS n FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ${here} ORDER BY EVENT_OBJECT_TABLE, ACTION_TIMING, EVENT_MANIPULATION, ACTION_ORDER`)) {
    after.push(myBlock(await create('TRIGGER', s(r.n), /^SQL Original Statement$/i)));
  }
  for (const r of await t.ask(`SELECT EVENT_NAME AS n FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ${here} ORDER BY EVENT_NAME`)) after.push(myBlock(await create('EVENT', s(r.n), /^Create Event$/i)));
  return { before, tables, after, objects: after.length, missing: 'users and permissions' };
}

/* ───────────── PostgreSQL ───────────── */

async function pgDump(t: Transfer): Promise<Dump> {
  // names then come back with their schema
  await t.ask("SET search_path = ''");
  const mine = "n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'";
  const own = (cls: string, oid: string) => `NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = '${cls}'::regclass AND d.objid = ${oid} AND d.deptype = 'e')`;
  const before: string[] = [];
  const after: string[] = [];
  const add = (to: string[], rows: Row[]) => rows.forEach((r) => to.push(s(r.d) + ';\n'));

  add(before, await t.ask(`SELECT format('CREATE SCHEMA IF NOT EXISTS %I', n.nspname) AS d FROM pg_namespace n WHERE ${mine} AND ${own('pg_namespace', 'n.oid')} ORDER BY 1`));
  add(before, await t.ask("SELECT format('CREATE EXTENSION IF NOT EXISTS %I WITH SCHEMA %I', e.extname, n.nspname) AS d FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname <> 'plpgsql' ORDER BY e.oid"));
  add(before, await t.ask(
    `SELECT CASE ty.typtype
        WHEN 'e' THEN format('CREATE TYPE %I.%I AS ENUM (%s)', n.nspname, ty.typname, (SELECT string_agg(quote_literal(enumlabel), ', ' ORDER BY enumsortorder) FROM pg_enum WHERE enumtypid = ty.oid))
        WHEN 'd' THEN format('CREATE DOMAIN %I.%I AS %s%s%s%s', n.nspname, ty.typname, format_type(ty.typbasetype, ty.typtypmod),
          coalesce(' DEFAULT ' || ty.typdefault, ''), CASE WHEN ty.typnotnull THEN ' NOT NULL' ELSE '' END,
          coalesce((SELECT string_agg(format(' CONSTRAINT %I %s', conname, pg_get_constraintdef(oid)), '' ORDER BY conname) FROM pg_constraint WHERE contypid = ty.oid AND contype = 'c'), ''))
        ELSE format('CREATE TYPE %I.%I AS (%s)', n.nspname, ty.typname, (SELECT string_agg(format('%I %s', attname, format_type(atttypid, atttypmod)), ', ' ORDER BY attnum) FROM pg_attribute WHERE attrelid = ty.typrelid AND attnum > 0 AND NOT attisdropped)) END AS d
     FROM pg_type ty JOIN pg_namespace n ON n.oid = ty.typnamespace LEFT JOIN pg_class c ON c.oid = ty.typrelid
     WHERE ${mine} AND ${own('pg_type', 'ty.oid')} AND (ty.typtype IN ('e', 'd') OR (ty.typtype = 'c' AND c.relkind = 'c')) ORDER BY ty.oid`));
  // sequences of identity columns are made together with the column
  const sequences = `FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_sequence q ON q.seqrelid = c.oid
     WHERE ${mine} AND ${own('pg_class', 'c.oid')} AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.classid = 'pg_class'::regclass AND d.deptype = 'i')`;
  add(before, await t.ask(`SELECT format('CREATE SEQUENCE %I.%I AS %s INCREMENT %s MINVALUE %s MAXVALUE %s START %s CACHE %s%s', n.nspname, c.relname, format_type(q.seqtypid, NULL), q.seqincrement, q.seqmin, q.seqmax, q.seqstart, q.seqcache, CASE WHEN q.seqcycle THEN ' CYCLE' ELSE '' END) AS d ${sequences} ORDER BY c.oid`));

  const rel = await t.ask(
    `SELECT c.oid::text AS oid, n.nspname AS s, c.relname AS n, format('%I.%I', n.nspname, c.relname) AS q, c.relispartition AS part, c.relpersistence = 'u' AS unlogged,
       CASE WHEN c.relkind = 'p' THEN pg_get_partkeydef(c.oid) END AS by, pg_get_expr(c.relpartbound, c.oid) AS bound, p.parent, p.pq, EXISTS (SELECT 1 FROM pg_foreign_table f WHERE f.ftrelid = c.oid) AS f
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     LEFT JOIN LATERAL (SELECT i.inhparent::text AS parent, format('%I.%I', pn.nspname, pc.relname) AS pq FROM pg_inherits i JOIN pg_class pc ON pc.oid = i.inhparent JOIN pg_namespace pn ON pn.oid = pc.relnamespace WHERE i.inhrelid = c.oid ORDER BY i.inhseqno LIMIT 1) p ON true
     WHERE c.relkind IN ('r', 'p') AND ${mine} AND ${own('pg_class', 'c.oid')} ORDER BY n.nspname, c.relname`);
  const plainChild = rel.find((r) => r.parent && !r.part);
  if (plainChild) throw new Error(`Table ${s(plainChild.q)} uses table inheritance (INHERITS), which this export does not support. Use pg_dump.`);
  const columns = new Map<string, string[]>();
  for (const c of await t.ask(
    `SELECT a.attrelid::text AS r, format('%I %s%s%s%s', a.attname, format_type(a.atttypid, a.atttypmod),
       CASE WHEN a.attcollation <> ty.typcollation AND a.attcollation <> 0 THEN (SELECT format(' COLLATE %I.%I', cn.nspname, co.collname) FROM pg_collation co JOIN pg_namespace cn ON cn.oid = co.collnamespace WHERE co.oid = a.attcollation) ELSE '' END,
       CASE WHEN a.attgenerated = 's' THEN ' GENERATED ALWAYS AS (' || pg_get_expr(ad.adbin, ad.adrelid) || ') STORED' WHEN a.attgenerated = 'v' THEN ' GENERATED ALWAYS AS (' || pg_get_expr(ad.adbin, ad.adrelid) || ') VIRTUAL'
            WHEN a.attidentity = 'a' THEN ' GENERATED ALWAYS AS IDENTITY' WHEN a.attidentity = 'd' THEN ' GENERATED BY DEFAULT AS IDENTITY' ELSE '' END,
       CASE WHEN a.attnotnull THEN ' NOT NULL' ELSE '' END) AS d
     FROM pg_attribute a JOIN pg_type ty ON ty.oid = a.atttypid JOIN pg_class c ON c.oid = a.attrelid LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
     WHERE c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attrelid, a.attnum`)) {
    columns.set(s(c.r), [...(columns.get(s(c.r)) ?? []), s(c.d)]);
  }
  for (const r of inOrder(rel, (x) => s(x.oid), (x, o) => x.parent === o.oid)) {
    const head = `CREATE ${r.unlogged ? 'UNLOGGED ' : ''}TABLE ${s(r.q)}`;
    const by = r.by ? ` PARTITION BY ${s(r.by)}` : '';
    before.push(r.part ? `${head} PARTITION OF ${s(r.pq)} ${s(r.bound)}${by};\n` : `${head} (\n  ${(columns.get(s(r.oid)) ?? []).join(',\n  ')}\n)${by};\n`);
  }
  add(before, await t.ask(
    `SELECT format('ALTER SEQUENCE %I.%I OWNED BY %I.%I.%I', sn.nspname, sc.relname, n.nspname, c.relname, a.attname) AS d FROM pg_depend d JOIN pg_class sc ON sc.oid = d.objid AND sc.relkind = 'S' JOIN pg_namespace sn ON sn.oid = sc.relnamespace
       JOIN pg_class c ON c.oid = d.refobjid JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = d.refobjsubid
     WHERE d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass AND d.deptype = 'a' AND ${mine} ORDER BY sc.oid`));

  // functions after the tables they may name, defaults after the functions they may call
  const functions = await t.ask(`SELECT pg_get_functiondef(p.oid) AS d FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.prokind IN ('f', 'p') AND ${mine} AND ${own('pg_proc', 'p.oid')} ORDER BY p.oid`);
  add(before, functions);
  add(before, await t.ask(
    `SELECT format('ALTER TABLE ONLY %I.%I ALTER COLUMN %I SET DEFAULT %s', n.nspname, c.relname, a.attname, pg_get_expr(ad.adbin, ad.adrelid)) AS d FROM pg_attrdef ad JOIN pg_class c ON c.oid = ad.adrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ad.adnum WHERE c.relkind IN ('r', 'p') AND a.attgenerated = '' AND ${mine} AND ${own('pg_class', 'c.oid')} ORDER BY c.oid, a.attnum`));

  const constraint = (types: string) => t.ask(
    `SELECT format('ALTER TABLE %I.%I ADD CONSTRAINT %I %s', n.nspname, c.relname, k.conname, pg_get_constraintdef(k.oid)) AS d FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE k.contype IN (${types}) AND k.conparentid = 0 AND k.conislocal AND c.relkind IN ('r', 'p') AND ${mine} AND ${own('pg_class', 'c.oid')} ORDER BY k.contype = 'c', k.contype = 'u', k.oid`);
  add(after, await constraint("'p', 'u', 'x', 'c'"));
  add(after, await constraint("'f'"));
  for (const r of await t.ask(
    `SELECT pg_get_indexdef(i.indexrelid) AS d FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p') AND ${mine} AND ${own('pg_class', 'c.oid')} AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = i.indexrelid AND k.contype IN ('p', 'u', 'x'))
       AND NOT EXISTS (SELECT 1 FROM pg_inherits h WHERE h.inhrelid = i.indexrelid) ORDER BY i.indexrelid`)) after.push(s(r.d).replace(/ ON ONLY /, ' ON ') + ';\n');
  const views = await t.ask(
    `SELECT format('CREATE %s %I.%I AS%s%s', CASE c.relkind WHEN 'm' THEN 'MATERIALIZED VIEW' ELSE 'VIEW' END, n.nspname, c.relname, chr(10), rtrim(pg_get_viewdef(c.oid), ';')) AS d, c.oid::text AS oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('v', 'm') AND ${mine} AND ${own('pg_class', 'c.oid')} ORDER BY c.oid`);
  const needs = new Set((await t.ask(
    "SELECT DISTINCT r.ev_class::text AS a, d.refobjid::text AS b FROM pg_rewrite r JOIN pg_depend d ON d.classid = 'pg_rewrite'::regclass AND d.objid = r.oid AND d.refclassid = 'pg_class'::regclass WHERE d.refobjid <> r.ev_class")).map((x) => `${s(x.a)} ${s(x.b)}`));
  add(after, inOrder(views, (v) => s(v.oid), (v, o) => needs.has(`${s(v.oid)} ${s(o.oid)}`)));
  add(after, await t.ask(
    `SELECT pg_get_indexdef(i.indexrelid) AS d FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = 'm' AND ${mine} AND ${own('pg_class', 'c.oid')} ORDER BY 1`));
  const triggers = await t.ask(
    `SELECT pg_get_triggerdef(g.oid) AS d FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE NOT g.tgisinternal AND g.tgparentid = 0 AND ${mine} AND ${own('pg_class', 'c.oid')} ORDER BY g.oid`);
  add(after, triggers);
  // sequences no column owns; the others are set after the rows of their table
  for (const q of await t.ask(`SELECT format('%I.%I', n.nspname, c.relname) AS q ${sequences} AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.classid = 'pg_class'::regclass AND d.deptype = 'a')`)) {
    const v = (await t.ask(`SELECT last_value AS v, is_called AS c FROM ${s(q.q)}`))[0];
    after.push(`SELECT pg_catalog.setval(${sqlLiteral(s(q.q), 'postgres')}, ${s(v.v)}, ${v.c ? 'true' : 'false'});\n`);
  }
  const refs = await t.ask(
    "SELECT format('%I.%I', n.nspname, c.relname) AS a, format('%I.%I', fn.nspname, f.relname) AS b FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_class f ON f.oid = k.confrelid JOIN pg_namespace fn ON fn.oid = f.relnamespace WHERE k.contype = 'f'");
  const tables = rel.filter((r) => !r.part).map((r) => ({ name: `${s(r.s)}.${s(r.n)}`, table: s(r.n), quoted: s(r.q), target: s(r.q) }));
  return { before, tables: byReference(tables, refs), after, objects: functions.length + views.length + triggers.length, missing: 'owners, permissions, row security, comments, rules, aggregates, foreign tables and publications' };
}

/* ───────────── SQL Server ───────────── */

async function mssqlDump(t: Transfer, db: string): Promise<Dump> {
  const name = (x: Row) => `${br(s(x.s))}.${br(s(x.t))}`;
  const cols = await t.ask(
    `SELECT s.name AS s, t.name AS t, c.name AS n, TYPE_NAME(c.system_type_id) AS ty, ty.name AS uty, ty.is_assembly_type AS clr, c.max_length AS len, c.precision AS p, c.scale AS sc, c.is_nullable AS nul, c.is_identity AS idn,
       CONVERT(varchar(40), ic.seed_value) AS seed, CONVERT(varchar(40), ic.increment_value) AS inc, cc.definition AS comp, cc.is_persisted AS pers, d.name AS dn, d.definition AS def,
       CASE WHEN c.collation_name <> CONVERT(sysname, DATABASEPROPERTYEX(DB_NAME(), 'Collation')) THEN c.collation_name END AS coll
     FROM sys.tables t JOIN sys.schemas s ON s.schema_id = t.schema_id JOIN sys.columns c ON c.object_id = t.object_id JOIN sys.types ty ON ty.user_type_id = c.user_type_id
     LEFT JOIN sys.identity_columns ic ON ic.object_id = c.object_id AND ic.column_id = c.column_id LEFT JOIN sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
     LEFT JOIN sys.default_constraints d ON d.object_id = c.default_object_id WHERE t.is_ms_shipped = 0 ORDER BY s.name, t.name, c.column_id`);
  const type = (c: Row) => {
    if (c.clr) return s(c.uty);
    const ty = s(c.ty);
    const len = Number(c.len);
    if (/^n(var)?char$/.test(ty)) return `${ty}(${len < 0 ? 'max' : len / 2})`;
    if (/^(var)?(char|binary)$/.test(ty)) return `${ty}(${len < 0 ? 'max' : len})`;
    if (/^(decimal|numeric)$/.test(ty)) return `${ty}(${s(c.p)}, ${s(c.sc)})`;
    if (/^(datetime2|datetimeoffset|time)$/.test(ty)) return `${ty}(${s(c.sc)})`;
    return ty === 'float' ? `float(${s(c.p)})` : ty === 'timestamp' ? 'rowversion' : ty;
  };
  const groups = new Map<string, Row[]>();
  for (const c of cols) groups.set(name(c), [...(groups.get(name(c)) ?? []), c]);
  const before: string[] = [];
  for (const r of await t.ask("SELECT name AS n FROM sys.schemas WHERE schema_id BETWEEN 5 AND 16383 ORDER BY name")) before.push(`GO\nCREATE SCHEMA ${br(s(r.n))}\nGO\n`);
  for (const [q, list] of groups) {
    before.push(`CREATE TABLE ${q} (\n  ${list.map((c) => c.comp
      ? `${br(s(c.n))} AS ${s(c.comp)}${c.pers ? ' PERSISTED' : ''}`
      : `${br(s(c.n))} ${type(c)}${c.coll ? ` COLLATE ${s(c.coll)}` : ''}${c.idn ? ` IDENTITY(${s(c.seed)}, ${s(c.inc)})` : ''}${c.nul ? ' NULL' : ' NOT NULL'}${c.def ? ` CONSTRAINT ${br(s(c.dn))} DEFAULT ${s(c.def)}` : ''}`).join(',\n  ')}\n);\n`);
  }
  const after: string[] = [];
  const ix = new Map<string, Row[]>();
  for (const r of await t.ask(
    `SELECT s.name AS s, t.name AS t, i.name AS i, i.type AS ity, i.is_unique AS u, i.is_primary_key AS pk, i.is_unique_constraint AS uc, i.filter_definition AS f, c.name AS c, ic.is_descending_key AS de, ic.is_included_column AS inc
     FROM sys.indexes i JOIN sys.tables t ON t.object_id = i.object_id JOIN sys.schemas s ON s.schema_id = t.schema_id JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
     WHERE i.type IN (1, 2) AND t.is_ms_shipped = 0 ORDER BY s.name, t.name, i.is_primary_key DESC, i.index_id, ic.is_included_column, ic.key_ordinal, ic.index_column_id`)) {
    const k = `${name(r)}${br(s(r.i))}`;
    ix.set(k, [...(ix.get(k) ?? []), r]);
  }
  for (const list of ix.values()) {
    const r = list[0];
    const keys = list.filter((c) => !c.inc).map((c) => br(s(c.c)) + (c.de ? ' DESC' : '')).join(', ');
    const inc = list.filter((c) => c.inc).map((c) => br(s(c.c))).join(', ');
    const kind = Number(r.ity) === 1 ? 'CLUSTERED' : 'NONCLUSTERED';
    after.push(r.pk || r.uc
      ? `ALTER TABLE ${name(r)} ADD CONSTRAINT ${br(s(r.i))} ${r.pk ? 'PRIMARY KEY' : 'UNIQUE'} ${kind} (${keys});\n`
      : `CREATE ${r.u ? 'UNIQUE ' : ''}${kind} INDEX ${br(s(r.i))} ON ${name(r)} (${keys})${inc ? ` INCLUDE (${inc})` : ''}${r.f ? ` WHERE ${s(r.f)}` : ''};\n`);
  }
  for (const r of await t.ask('SELECT s.name AS s, t.name AS t, k.name AS n, k.definition AS d FROM sys.check_constraints k JOIN sys.tables t ON t.object_id = k.parent_object_id JOIN sys.schemas s ON s.schema_id = t.schema_id ORDER BY k.object_id')) {
    after.push(`ALTER TABLE ${name(r)} ADD CONSTRAINT ${br(s(r.n))} CHECK ${s(r.d)};\n`);
  }
  const fk = new Map<string, Row[]>();
  for (const r of await t.ask(
    `SELECT s.name AS s, t.name AS t, k.name AS n, rs.name AS rs, rt.name AS rt, c.name AS c, rc.name AS rc, REPLACE(k.delete_referential_action_desc, '_', ' ') AS del, REPLACE(k.update_referential_action_desc, '_', ' ') AS upd
     FROM sys.foreign_keys k JOIN sys.tables t ON t.object_id = k.parent_object_id JOIN sys.schemas s ON s.schema_id = t.schema_id JOIN sys.tables rt ON rt.object_id = k.referenced_object_id JOIN sys.schemas rs ON rs.schema_id = rt.schema_id
     JOIN sys.foreign_key_columns fc ON fc.constraint_object_id = k.object_id JOIN sys.columns c ON c.object_id = fc.parent_object_id AND c.column_id = fc.parent_column_id JOIN sys.columns rc ON rc.object_id = fc.referenced_object_id AND rc.column_id = fc.referenced_column_id
     ORDER BY k.object_id, fc.constraint_column_id`)) {
    const k = `${name(r)}${br(s(r.n))}`;
    fk.set(k, [...(fk.get(k) ?? []), r]);
  }
  const refs: Row[] = [];
  for (const list of fk.values()) {
    const r = list[0];
    const to = `${br(s(r.rs))}.${br(s(r.rt))}`;
    refs.push({ a: name(r), b: to });
    after.push(`ALTER TABLE ${name(r)} ADD CONSTRAINT ${br(s(r.n))} FOREIGN KEY (${list.map((c) => br(s(c.c))).join(', ')}) REFERENCES ${to} (${list.map((c) => br(s(c.rc))).join(', ')}) ON DELETE ${s(r.del)} ON UPDATE ${s(r.upd)};\n`);
  }
  const modules = await t.ask('SELECT o.name AS n, m.definition AS d FROM sys.sql_modules m JOIN sys.objects o ON o.object_id = m.object_id WHERE o.is_ms_shipped = 0 ORDER BY o.create_date, o.object_id');
  for (const m of modules) {
    if (!m.d) throw new Error(`The source of "${s(m.n)}" is encrypted or you have no permission to read it.`);
    after.push(`GO\n${s(m.d).trim()}\nGO\n`);
  }
  const tables = [...groups].map(([target, l]) => ({ name: `${s(l[0].s)}.${s(l[0].t)}`, table: s(l[0].t), quoted: `${br(db)}.${target}`, target }));
  return { before, tables: byReference(tables, refs), after, objects: modules.length, missing: 'users, permissions, sequences, synonyms, user-defined types, partitions and special indexes (columnstore, XML, spatial, full-text)' };
}

/* ───────────── Oracle ───────────── */

async function oracleDump(t: Transfer, owner: string): Promise<Dump> {
  const o = sqlLiteral(owner, 'oracle');
  const param = (n: string, v: string) => `DBMS_METADATA.SET_TRANSFORM_PARAM(DBMS_METADATA.SESSION_TRANSFORM, '${n}', ${v});`;
  await t.ask(`BEGIN ${param('SQLTERMINATOR', 'TRUE')} ${param('SEGMENT_ATTRIBUTES', 'FALSE')} ${param('REF_CONSTRAINTS', 'FALSE')} ${param('EMIT_SCHEMA', 'FALSE')} END;`);
  const ddl = async (kind: string, names: string) => (await t.ask(`SELECT DBMS_METADATA.GET_DDL('${kind}', n, ${o}) AS D FROM (${names})`)).map((r) => s(r.D).trim() + '\n');
  const object = (kind: string) => `SELECT object_name AS n FROM all_objects WHERE owner = ${o} AND object_type = '${kind}' AND generated = 'N' AND object_name NOT LIKE 'BIN$%' ORDER BY object_id`;
  const list = (await t.ask(`SELECT table_name AS N FROM all_tables WHERE owner = ${o} AND nested = 'NO' AND secondary = 'N' AND iot_name IS NULL AND table_name NOT LIKE 'BIN$%' AND table_name NOT IN (SELECT mview_name FROM all_mviews WHERE owner = ${o}) AND table_name NOT LIKE 'MLOG$%' ORDER BY table_name`)).map((r) => s(r.N));
  const before = [...(await ddl('TYPE', object('TYPE'))), ...(await ddl('SEQUENCE', `SELECT sequence_name AS n FROM all_sequences WHERE sequence_owner = ${o} AND sequence_name NOT LIKE 'ISEQ$$%'`))];
  // the numbers have to be written by the file, which an ALWAYS column refuses
  for (const n of list) before.push(...(await ddl('TABLE', `SELECT ${sqlLiteral(n, 'oracle')} AS n FROM dual`)).map((d) => d.replace(/GENERATED ALWAYS AS IDENTITY/g, 'GENERATED BY DEFAULT AS IDENTITY')));
  const after = await ddl('INDEX', `SELECT index_name AS n FROM all_indexes i WHERE owner = ${o} AND table_owner = ${o} AND index_type <> 'LOB' AND table_name NOT LIKE 'BIN$%' AND table_name NOT IN (SELECT mview_name FROM all_mviews WHERE owner = ${o}) AND NOT EXISTS (SELECT 1 FROM all_constraints k WHERE k.owner = i.owner AND k.index_name = i.index_name AND k.constraint_type IN ('P', 'U'))`);
  after.push(...(await ddl('REF_CONSTRAINT', `SELECT constraint_name AS n FROM all_constraints WHERE owner = ${o} AND constraint_type = 'R' AND table_name NOT LIKE 'BIN$%'`)));
  const code: string[] = [];
  for (const k of ['FUNCTION', 'VIEW', 'MATERIALIZED VIEW', 'PACKAGE', 'PROCEDURE', 'TRIGGER']) code.push(...(await ddl(k.replace(' ', '_'), object(k))));
  const refs = await t.ask(`SELECT k.table_name AS A, r.table_name AS B FROM all_constraints k JOIN all_constraints r ON r.owner = k.r_owner AND r.constraint_name = k.r_constraint_name WHERE k.owner = ${o} AND k.constraint_type = 'R'`);
  const tables = list.map((n) => ({ name: n, table: n, quoted: `${dq(owner)}.${dq(n)}`, target: dq(n) }));
  return { before, tables: byReference(tables, refs.map((r) => ({ a: dq(s(r.A)), b: dq(s(r.B)) }))), after: [...after, ...code], objects: code.length, missing: 'users, permissions, synonyms, jobs and comments' };
}
