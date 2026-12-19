import type { Driver } from './drivers';
import { splitName } from './names';
import { DbType } from './types';

/** What one tab of the inspector shows. */
export type TabData =
  | { kind: 'info'; pairs: [string, string][] }
  | { kind: 'grid'; columns: string[]; rows: (string | null)[][]; cut?: boolean }
  | { kind: 'text'; text: string };

type Where = { db: string; table?: string };
type Run = (sql: string) => Promise<Record<string, unknown>[]>;

const ROW_LIMIT = 5000;

/** Quoted text. MySQL also reads a backslash as an escape, the other servers do not. */
const myStr = (s: string) => "'" + s.replace(/\\/g, '\\\\').replace(/'/g, "''") + "'";
const pgStr = (s: string) => "'" + s.replace(/'/g, "''") + "'";

const show = (v: unknown): string | null =>
  v === null || v === undefined ? null
  : v instanceof Date ? v.toISOString()
  : Buffer.isBuffer(v) ? v.toString('utf8')
  : typeof v === 'object' ? JSON.stringify(v)
  : String(v);

export function bytes(v: unknown): string {
  let n = Number(v);
  if (v === null || v === undefined || !Number.isFinite(n)) return '-';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) (n /= 1024), i++;
  return `${i ? n.toFixed(1) : n} ${units[i]}`;
}

/** tab name -> SQL that fills a grid */
function mysqlGrids({ db, table }: Where): Record<string, string> {
  const d = myStr(db);
  const t = table === undefined ? '' : myStr(table);
  const only = (col: string) => (table === undefined ? '' : ` AND ${col} = ${t}`);
  const name = table === undefined ? 'TABLE_NAME AS `Table`, ' : '';
  const privileges = (level: string, from: string, where: string) =>
    `SELECT GRANTEE AS \`User\`, '${level}' AS \`Level\`, PRIVILEGE_TYPE AS \`Privilege\`, IS_GRANTABLE AS \`Can grant\` FROM information_schema.${from} WHERE ${where}`;
  const grants = [
    privileges('Server', 'USER_PRIVILEGES', "PRIVILEGE_TYPE <> 'USAGE'"),
    privileges('Schema', 'SCHEMA_PRIVILEGES', `${d} LIKE TABLE_SCHEMA`),
    ...(table === undefined ? [] : [privileges('Table', 'TABLE_PRIVILEGES', `TABLE_SCHEMA = ${d} AND TABLE_NAME = ${t}`)]),
  ].join(' UNION ALL ') + ' ORDER BY 1, 2, 3';
  const routines = (type: string) =>
    `SELECT ROUTINE_NAME AS \`Name\`, DTD_IDENTIFIER AS \`Returns\`, DEFINER AS \`Definer\`, SECURITY_TYPE AS \`Security\`, CREATED AS \`Created\`, LAST_ALTERED AS \`Changed\`, ROUTINE_COMMENT AS \`Comment\`
     FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ${d} AND ROUTINE_TYPE = '${type}' ORDER BY 1`;
  return {
    Tables: `SELECT TABLE_NAME AS \`Name\`, ENGINE AS \`Engine\`, TABLE_ROWS AS \`Rows (estimate)\`, ROUND(DATA_LENGTH / 1048576, 2) AS \`Data MiB\`, ROUND(INDEX_LENGTH / 1048576, 2) AS \`Index MiB\`,
       AUTO_INCREMENT AS \`Auto increment\`, TABLE_COLLATION AS \`Collation\`, CREATE_TIME AS \`Created\`, UPDATE_TIME AS \`Updated\`, TABLE_COMMENT AS \`Comment\`
       FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${d} AND TABLE_TYPE <> 'VIEW' ORDER BY TABLE_NAME`,
    Columns: `SELECT ${name}COLUMN_NAME AS \`Column\`, COLUMN_TYPE AS \`Type\`, IS_NULLABLE AS \`Nullable\`, COLUMN_KEY AS \`Key\`, COLUMN_DEFAULT AS \`Default\`, EXTRA AS \`Extra\`,
       CHARACTER_SET_NAME AS \`Character set\`, COLLATION_NAME AS \`Collation\`, COLUMN_COMMENT AS \`Comment\`
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ${d}${only('TABLE_NAME')} ORDER BY TABLE_NAME, ORDINAL_POSITION`,
    Indexes: `SELECT ${name}INDEX_NAME AS \`Index\`, IF(NON_UNIQUE = 0, 'YES', 'NO') AS \`Unique\`, SEQ_IN_INDEX AS \`Position\`, COLUMN_NAME AS \`Column\`, SUB_PART AS \`Prefix\`,
       CARDINALITY AS \`Cardinality\`, INDEX_TYPE AS \`Type\`, INDEX_COMMENT AS \`Comment\`
       FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ${d}${only('TABLE_NAME')} ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
    Triggers: `SELECT TRIGGER_NAME AS \`Name\`, EVENT_OBJECT_TABLE AS \`Table\`, ACTION_TIMING AS \`Timing\`, EVENT_MANIPULATION AS \`Event\`, ACTION_STATEMENT AS \`Statement\`, DEFINER AS \`Definer\`, CREATED AS \`Created\`
       FROM information_schema.TRIGGERS WHERE EVENT_OBJECT_SCHEMA = ${d}${only('EVENT_OBJECT_TABLE')} ORDER BY EVENT_OBJECT_TABLE, TRIGGER_NAME`,
    'Foreign keys': `SELECT k.CONSTRAINT_NAME AS \`Name\`, k.COLUMN_NAME AS \`Column\`, k.REFERENCED_TABLE_SCHEMA AS \`Referenced schema\`, k.REFERENCED_TABLE_NAME AS \`Referenced table\`, k.REFERENCED_COLUMN_NAME AS \`Referenced column\`,
       r.UPDATE_RULE AS \`On update\`, r.DELETE_RULE AS \`On delete\`
       FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r
         ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND r.TABLE_NAME = k.TABLE_NAME
       WHERE k.TABLE_SCHEMA = ${d} AND k.TABLE_NAME = ${t} AND k.REFERENCED_TABLE_NAME IS NOT NULL ORDER BY k.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
    Partitions: `SELECT PARTITION_NAME AS \`Partition\`, SUBPARTITION_NAME AS \`Subpartition\`, PARTITION_METHOD AS \`Method\`, PARTITION_EXPRESSION AS \`Expression\`, PARTITION_DESCRIPTION AS \`Values\`,
       TABLE_ROWS AS \`Rows (estimate)\`, ROUND((DATA_LENGTH + INDEX_LENGTH) / 1048576, 2) AS \`Size MiB\`
       FROM information_schema.PARTITIONS WHERE TABLE_SCHEMA = ${d} AND TABLE_NAME = ${t} AND PARTITION_NAME IS NOT NULL ORDER BY PARTITION_ORDINAL_POSITION, SUBPARTITION_ORDINAL_POSITION`,
    Views: `SELECT TABLE_NAME AS \`Name\`, IS_UPDATABLE AS \`Updatable\`, DEFINER AS \`Definer\`, SECURITY_TYPE AS \`Security\`, VIEW_DEFINITION AS \`Definition\`
       FROM information_schema.VIEWS WHERE TABLE_SCHEMA = ${d} ORDER BY TABLE_NAME`,
    'Stored Procedures': routines('PROCEDURE'),
    Functions: routines('FUNCTION'),
    Grants: grants,
    Events: `SELECT EVENT_NAME AS \`Name\`, STATUS AS \`Status\`, EVENT_TYPE AS \`Type\`, EXECUTE_AT AS \`Runs at\`, INTERVAL_VALUE AS \`Every\`, INTERVAL_FIELD AS \`Unit\`, LAST_EXECUTED AS \`Last run\`, EVENT_DEFINITION AS \`Statement\`
       FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ${d} ORDER BY EVENT_NAME`,
  };
}

const PG_USER = `NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp%'`;

function pgGrids({ table }: Where): Record<string, string> {
  const p = table === undefined ? [] : splitName(table);
  const [schema, name] = p.length > 1 ? p : ['public', p[0] ?? ''];
  const one = table !== undefined;
  /** condition on the namespace alias n and class alias c */
  const at = one ? `n.nspname = ${pgStr(schema)} AND c.relname = ${pgStr(name)}` : `n.nspname ${PG_USER}`;
  const lead = one ? '' : 'n.nspname AS "Schema", c.relname AS "Table", ';
  const routines = (kind: string) =>
    `SELECT n.nspname AS "Schema", f.proname AS "Name", pg_get_function_arguments(f.oid) AS "Arguments", pg_get_function_result(f.oid) AS "Returns", l.lanname AS "Language", pg_get_userbyid(f.proowner) AS "Owner"
     FROM pg_proc f JOIN pg_namespace n ON n.oid = f.pronamespace JOIN pg_language l ON l.oid = f.prolang
     WHERE f.prokind = '${kind}' AND n.nspname ${PG_USER} ORDER BY 1, 2`;
  return {
    Tables: `SELECT n.nspname AS "Schema", c.relname AS "Name", GREATEST(c.reltuples, 0)::bigint AS "Rows (estimate)", pg_size_pretty(pg_table_size(c.oid)) AS "Data", pg_size_pretty(pg_indexes_size(c.oid)) AS "Indexes",
       pg_get_userbyid(c.relowner) AS "Owner", obj_description(c.oid, 'pg_class') AS "Comment"
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r', 'p') AND ${at} ORDER BY 1, 2`,
    Columns: `SELECT ${lead}a.attname AS "Column", format_type(a.atttypid, a.atttypmod) AS "Type", CASE WHEN a.attnotnull THEN 'NO' ELSE 'YES' END AS "Nullable",
       pg_get_expr(d.adbin, d.adrelid) AS "Default", co.collname AS "Collation", col_description(c.oid, a.attnum) AS "Comment"
       FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       LEFT JOIN pg_collation co ON co.oid = a.attcollation AND co.collname <> 'default'
       WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND ${at} ORDER BY n.nspname, c.relname, a.attnum`,
    Indexes: `SELECT ${lead}i.relname AS "Index", CASE WHEN x.indisprimary THEN 'YES' ELSE 'NO' END AS "Primary", CASE WHEN x.indisunique THEN 'YES' ELSE 'NO' END AS "Unique", pg_size_pretty(pg_relation_size(i.oid)) AS "Size", pg_get_indexdef(i.oid) AS "Definition"
       FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_class c ON c.oid = x.indrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${at} ORDER BY n.nspname, c.relname, i.relname`,
    Triggers: `SELECT ${lead}t.tgname AS "Name", pg_get_triggerdef(t.oid) AS "Definition"
       FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE NOT t.tgisinternal AND ${at} ORDER BY n.nspname, c.relname, t.tgname`,
    'Foreign keys': `SELECT k.conname AS "Name", pg_get_constraintdef(k.oid) AS "Definition"
       FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE k.contype = 'f' AND ${at} ORDER BY 1`,
    Partitions: `SELECT pn.nspname AS "Schema", pc.relname AS "Partition", pg_get_expr(pc.relpartbound, pc.oid) AS "Values", GREATEST(pc.reltuples, 0)::bigint AS "Rows (estimate)"
       FROM pg_inherits h JOIN pg_class c ON c.oid = h.inhparent JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_class pc ON pc.oid = h.inhrelid JOIN pg_namespace pn ON pn.oid = pc.relnamespace
       WHERE pc.relispartition AND ${at} ORDER BY 1, 2`,
    Views: `SELECT n.nspname AS "Schema", c.relname AS "Name", CASE c.relkind WHEN 'm' THEN 'YES' ELSE 'NO' END AS "Materialized", pg_get_userbyid(c.relowner) AS "Owner", pg_get_viewdef(c.oid) AS "Definition"
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('v', 'm') AND ${at} ORDER BY 1, 2`,
    'Stored Procedures': routines('p'),
    Functions: routines('f'),
    Grants: one
      ? `SELECT grantee AS "User", privilege_type AS "Privilege", is_grantable AS "Can grant", grantor AS "Granted by" FROM information_schema.role_table_grants
         WHERE table_schema = ${pgStr(schema)} AND table_name = ${pgStr(name)} ORDER BY 1, 2`
      : `SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS "User", a.privilege_type AS "Privilege", CASE WHEN a.is_grantable THEN 'YES' ELSE 'NO' END AS "Can grant"
         FROM pg_database b, LATERAL aclexplode(COALESCE(b.datacl, acldefault('d', b.datdba))) a WHERE b.datname = current_database() ORDER BY 1, 2`,
  };
}

const SCHEMA_TABS = ['Info', 'Tables', 'Columns', 'Indexes', 'Triggers', 'Views', 'Stored Procedures', 'Functions', 'Grants'];
const TABLE_TABS = ['Info', 'Columns', 'Indexes', 'Triggers', 'Foreign keys', 'Partitions', 'Grants'];

const isMy = (t: DbType) => t === 'mysql' || t === 'mariadb';

/** Only tabs that can be filled for this kind of server. */
export function tabsFor(type: DbType, forTable: boolean): string[] {
  if (isMy(type)) return forTable ? [...TABLE_TABS, 'DDL'] : [...SCHEMA_TABS, 'Events'];
  if (type === 'postgres') return forTable ? TABLE_TABS : SCHEMA_TABS;
  return forTable ? ['Info', 'Columns'] : ['Info', 'Tables'];
}

export async function loadTab(driver: Driver, type: DbType, at: Where, tab: string): Promise<TabData> {
  if (!tabsFor(type, at.table !== undefined).includes(tab)) throw new Error('This tab does not exist.');
  const run: Run = async (sql) => (await driver.query(sql, at.db)).rows;
  if (tab === 'Info') return { kind: 'info', pairs: await info(driver, type, at, run) };
  if (tab === 'DDL') {
    const row = (await run(`SHOW CREATE TABLE ${driver.quoteTable(at.table!, at.db)}`))[0] ?? {};
    return { kind: 'text', text: show(row['Create Table'] ?? row['Create View']) ?? '' };
  }
  const sql = (isMy(type) ? mysqlGrids(at) : type === 'postgres' ? pgGrids(at) : {})[tab];
  if (sql) {
    const r = await driver.query(`${sql} LIMIT ${ROW_LIMIT + 1}`, at.db);
    return {
      kind: 'grid',
      columns: r.columns,
      rows: r.rows.slice(0, ROW_LIMIT).map((row) => r.columns.map((c) => show(row[c]))),
      cut: r.rows.length > ROW_LIMIT,
    };
  }
  if (at.table === undefined) {
    const names = await driver.tables(at.db);
    return { kind: 'grid', columns: ['Name'], rows: names.slice(0, ROW_LIMIT).map((n) => [driver.displayName(n)]), cut: names.length > ROW_LIMIT };
  }
  const cols = await driver.columns(at.db, at.table);
  return { kind: 'grid', columns: ['Column', 'Type', 'Nullable', 'Key'], rows: cols.map((c) => [c.name, c.type, c.nullable ? 'YES' : 'NO', c.key ?? '']) };
}

async function info(driver: Driver, type: DbType, at: Where, run: Run): Promise<[string, string][]> {
  const text = (v: unknown) => show(v) || '-';
  if (isMy(type)) {
    const d = myStr(at.db);
    if (at.table === undefined) {
      const s = (await run(`SELECT DEFAULT_CHARACTER_SET_NAME AS cs, DEFAULT_COLLATION_NAME AS co FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ${d}`))[0] ?? {};
      const t = (await run(`SELECT SUM(TABLE_TYPE <> 'VIEW') AS n, SUM(TABLE_TYPE = 'VIEW') AS v, SUM(DATA_LENGTH + INDEX_LENGTH) AS b FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${d}`))[0] ?? {};
      return [
        ['Default collation', text(s.co)], ['Default character set', text(s.cs)],
        ['Table count', show(t.n) ?? '0'], ['View count', show(t.v) ?? '0'], ['Database size (rough estimate)', bytes(t.b ?? 0)],
      ];
    }
    const t = (await run(
      `SELECT TABLE_TYPE AS ty, ENGINE AS e, ROW_FORMAT AS rf, TABLE_ROWS AS r, DATA_LENGTH AS d, INDEX_LENGTH AS i, DATA_FREE AS f, AUTO_INCREMENT AS ai, TABLE_COLLATION AS co, CREATE_TIME AS c, UPDATE_TIME AS u, TABLE_COMMENT AS cm,
       (SELECT COUNT(*) FROM information_schema.COLUMNS k WHERE k.TABLE_SCHEMA = ${d} AND k.TABLE_NAME = ${myStr(at.table)}) AS n
       FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${d} AND TABLE_NAME = ${myStr(at.table)}`,
    ))[0];
    if (!t) throw new Error('This table does not exist any more.');
    if (t.ty === 'VIEW') return [['Type', 'View'], ['Column count', text(t.n)]];
    return [
      ['Engine', text(t.e)], ['Row format', text(t.rf)], ['Column count', text(t.n)], ['Rows (estimate)', text(t.r)],
      ['Data size', bytes(t.d)], ['Index size', bytes(t.i)], ['Free space', bytes(t.f)], ['Next auto increment', text(t.ai)],
      ['Collation', text(t.co)], ['Created', text(t.c)], ['Updated', text(t.u)], ['Comment', text(t.cm)],
    ];
  }
  if (type === 'postgres') {
    if (at.table === undefined) {
      const r = (await run(
        `SELECT pg_encoding_to_char(b.encoding) AS e, b.datcollate AS co, b.datctype AS ct, pg_get_userbyid(b.datdba) AS o, pg_size_pretty(pg_database_size(b.oid)) AS s,
         (SELECT COUNT(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r', 'p') AND n.nspname ${PG_USER}) AS n
         FROM pg_database b WHERE b.datname = current_database()`,
      ))[0];
      return [['Encoding', text(r.e)], ['Collation', text(r.co)], ['Character type', text(r.ct)], ['Owner', text(r.o)], ['Table count', text(r.n)], ['Database size', text(r.s)]];
    }
    const p = splitName(at.table);
    const [schema, name] = p.length > 1 ? p : ['public', p[0]];
    const r = (await run(
      `SELECT c.relkind AS k, pg_get_userbyid(c.relowner) AS o, GREATEST(c.reltuples, 0)::bigint AS r, pg_size_pretty(pg_table_size(c.oid)) AS d, pg_size_pretty(pg_indexes_size(c.oid)) AS i, c.relnatts AS n, obj_description(c.oid, 'pg_class') AS cm
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ${pgStr(schema)} AND c.relname = ${pgStr(name)}`,
    ))[0];
    if (!r) throw new Error('This table does not exist any more.');
    const kinds: Record<string, string> = { r: 'Table', p: 'Partitioned table', v: 'View', m: 'Materialized view', f: 'Foreign table' };
    return [
      ['Type', kinds[String(r.k)] ?? text(r.k)], ['Schema', schema], ['Owner', text(r.o)], ['Rows (estimate)', text(r.r)],
      ['Data size', text(r.d)], ['Index size', text(r.i)], ['Comment', text(r.cm)],
    ];
  }
  if (at.table === undefined) return [['Table count', String((await driver.tables(at.db)).length)]];
  const pairs: [string, string][] = [['Column count', String((await driver.columns(at.db, at.table)).length)]];
  if (type === 'sqlserver' || type === 'oracle') {
    try {
      const r = await driver.query(`SELECT COUNT(*) AS total_rows FROM ${driver.quoteTable(at.table, at.db)}`, at.db, { preview: true });
      pairs.push(['Row count', text(Object.values(r.rows[0] ?? {})[0])]);
    } catch { /* the count is optional */ }
  }
  return pairs;
}
