import type { Driver } from './drivers';
import { joinName, splitName } from './names';
import { tableName } from './pgTree';
import { DbType } from './types';

/** A column, or several together, that name a row of another table. */
export interface ForeignKey {
  name: string;
  columns: string[];
  database: string;
  /** as tables() lists it */
  table: string;
  /** in the order of `columns` */
  target: string[];
}

const isMy = (t: DbType) => t === 'mysql' || t === 'mariadb';
const str = (s: string) => "'" + s.replace(/'/g, "''") + "'";
const myStr = (s: string) => str(s.replace(/\\/g, '\\\\'));
const br = (n: string) => '[' + n.replace(/]/g, ']]') + ']';

export async function foreignKeys(driver: Driver, type: DbType, db: string, table: string): Promise<ForeignKey[]> {
  const p = splitName(table);
  let sql: string;
  if (isMy(type)) {
    sql = `SELECT CONSTRAINT_NAME AS n, COLUMN_NAME AS c, REFERENCED_TABLE_SCHEMA AS d, '' AS s, REFERENCED_TABLE_NAME AS t, REFERENCED_COLUMN_NAME AS r
      FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = ${myStr(db)} AND TABLE_NAME = ${myStr(table)} AND REFERENCED_TABLE_NAME IS NOT NULL ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION`;
  } else if (type === 'postgres') {
    const [schema, name] = p.length > 1 ? p : ['public', p[0]];
    sql = `SELECT k.conname AS n, a.attname AS c, '' AS d, fn.nspname AS s, f.relname AS t, b.attname AS r
      FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_class f ON f.oid = k.confrelid JOIN pg_namespace fn ON fn.oid = f.relnamespace
      CROSS JOIN LATERAL unnest(k.conkey, k.confkey) WITH ORDINALITY AS u(x, y, i)
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = u.x JOIN pg_attribute b ON b.attrelid = f.oid AND b.attnum = u.y
      WHERE k.contype = 'f' AND n.nspname = ${str(schema)} AND c.relname = ${str(name)} ORDER BY k.conname, u.i`;
  } else if (type === 'sqlserver') {
    const sys = `${br(db)}.sys`;
    sql = `SELECT k.name AS n, a.name AS c, '' AS d, s.name AS s, t.name AS t, b.name AS r
      FROM ${sys}.foreign_keys k JOIN ${sys}.foreign_key_columns x ON x.constraint_object_id = k.object_id
      JOIN ${sys}.columns a ON a.object_id = x.parent_object_id AND a.column_id = x.parent_column_id
      JOIN ${sys}.columns b ON b.object_id = x.referenced_object_id AND b.column_id = x.referenced_column_id
      JOIN ${sys}.tables t ON t.object_id = k.referenced_object_id JOIN ${sys}.schemas s ON s.schema_id = t.schema_id
      WHERE k.parent_object_id = OBJECT_ID(N${str(driver.quoteTable(table, db))}) ORDER BY k.name, x.constraint_column_id`;
  } else return [];
  const out = new Map<string, ForeignKey>();
  for (const r of (await driver.query(sql, db)).rows) {
    const name = String(r.n);
    const schema = String(r.s);
    const t = String(r.t);
    if (!out.has(name)) {
      out.set(name, {
        name, columns: [], target: [], database: String(r.d) || db,
        table: isMy(type) ? t : type === 'postgres' ? tableName(schema, t) : schema === 'dbo' ? joinName(t) : joinName(schema, t),
      });
    }
    out.get(name)!.columns.push(String(r.c));
    out.get(name)!.target.push(String(r.r));
  }
  return [...out.values()];
}

const NUMERIC = /^(tiny|small|medium|big)?int|^integer|^decimal|^numeric|^number|^(small)?money/i;

/** A value of the grid as SQL text, or undefined when it cannot be written exactly. */
function literal(type: DbType, v: unknown, columnType: string): string | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : undefined;
  if (typeof v === 'boolean') return type === 'postgres' ? String(v) : v ? '1' : '0';
  if (Buffer.isBuffer(v)) {
    const hex = v.toString('hex');
    return type === 'postgres' ? `decode('${hex}', 'hex')` : type === 'sqlserver' ? `0x${hex}` : `x'${hex}'`;
  }
  if (typeof v !== 'string') return undefined;
  // large numbers arrive as text; compared as text MySQL would round them
  if (NUMERIC.test(columnType) && /^-?\d+(\.\d+)?$/.test(v)) return v;
  return isMy(type) ? myStr(v) : type === 'sqlserver' ? `N${str(v)}` : str(v);
}

/** Can this row be followed: every column of the key has a value? */
export const follows = (k: ForeignKey, row: Record<string, unknown>) => k.columns.every((c) => ['string', 'number', 'boolean'].includes(typeof row[c]) || Buffer.isBuffer(row[c]));

/** The statement that shows the row a foreign key points to. */
export function followSql(driver: Driver, type: DbType, k: ForeignKey, row: Record<string, unknown>, types: Map<string, string>, limit: number): string | undefined {
  const parts = k.columns.map((c, i) => {
    const v = literal(type, row[c], types.get(c) ?? '');
    return v === undefined ? undefined : `${driver.quoteIdent(k.target[i])} = ${v}`;
  });
  if (!parts.length || parts.includes(undefined)) return undefined;
  const from = `FROM ${driver.quoteTable(k.table, k.database)} WHERE ${parts.join(' AND ')}`;
  return type === 'sqlserver' ? `SELECT TOP ${limit} * ${from}` : `SELECT * ${from} LIMIT ${limit}`;
}
