import { joinName, splitName } from './names';

/** One row of the PostgreSQL object tree. */
export interface PgNode {
  /** folder: a list of objects; schema; table (opens its rows); routine (opens its source); item: nothing below it */
  kind: 'folder' | 'schema' | 'table' | 'routine' | 'item';
  label: string;
  detail?: string;
  icon: string;
  /** which list a folder holds */
  list?: string;
  schema?: string;
  /** table as the drivers name it: with the schema unless that is public */
  table?: string;
  oid?: string;
}

type Run = (sql: string) => Promise<Record<string, unknown>[]>;

const q = (s: string) => "'" + s.replace(/'/g, "''") + "'";
const folder = (label: string, icon: string, at: Partial<PgNode> = {}): PgNode => ({ kind: 'folder', label, icon, list: label, ...at });

export const databaseFolders = (): PgNode[] => [
  folder('Casts', 'arrow-swap'), folder('Catalogs', 'library'), folder('Event Triggers', 'zap'), folder('Extensions', 'extensions'),
  folder('Foreign Data Wrappers', 'plug'), folder('Languages', 'code'), folder('Publications', 'broadcast'), folder('Schemas', 'symbol-namespace'), folder('Subscriptions', 'rss'),
];

const schemaFolders = (schema: string): PgNode[] =>
  ([['Tables', 'table'], ['Views', 'eye'], ['Materialized Views', 'layers'], ['Foreign Tables', 'link-external'], ['Functions', 'symbol-function'], ['Procedures', 'gear'], ['Trigger Functions', 'zap'],
    ['Aggregates', 'symbol-operator'], ['Sequences', 'list-ordered'], ['Types', 'symbol-enum'], ['Domains', 'symbol-ruler']] as const).map(([l, i]) => folder(l, i, { schema }));

const tableFolders = (schema: string, table: string): PgNode[] =>
  ([['Columns', 'symbol-field'], ['Constraints', 'key'], ['Indexes', 'list-tree'], ['Triggers', 'zap'], ['Partitions', 'split-horizontal']] as const).map(([l, i]) => folder(l, i, { schema, table }));

/** the lists that belong to a whole database: name and a short detail */
const DATABASE: Record<string, [sql: string, icon: string]> = {
  Casts: [`SELECT format_type(castsource, NULL) || ' → ' || format_type(casttarget, NULL) AS n, CASE castcontext WHEN 'i' THEN 'implicit' WHEN 'a' THEN 'assignment' ELSE 'explicit' END AS d FROM pg_cast ORDER BY 1`, 'arrow-swap'],
  'Event Triggers': ['SELECT evtname AS n, evtevent AS d FROM pg_event_trigger ORDER BY 1', 'zap'],
  Extensions: ['SELECT extname AS n, extversion AS d FROM pg_extension ORDER BY 1', 'extensions'],
  'Foreign Data Wrappers': ['SELECT w.fdwname AS n, (SELECT string_agg(s.srvname, \', \' ORDER BY s.srvname) FROM pg_foreign_server s WHERE s.srvfdw = w.oid) AS d FROM pg_foreign_data_wrapper w ORDER BY 1', 'plug'],
  Languages: ["SELECT lanname AS n, CASE WHEN lanpltrusted THEN 'trusted' ELSE '' END AS d FROM pg_language ORDER BY 1", 'code'],
  Publications: ["SELECT pubname AS n, CASE WHEN puballtables THEN 'all tables' ELSE '' END AS d FROM pg_publication ORDER BY 1", 'broadcast'],
  // only these columns: the connection text holds a password and is closed to ordinary users
  Subscriptions: ["SELECT subname AS n, CASE WHEN subenabled THEN 'enabled' ELSE 'disabled' END AS d FROM pg_subscription WHERE subdbid = (SELECT oid FROM pg_database WHERE datname = current_database()) ORDER BY 1", 'rss'],
};

const SYSTEM = "(n.nspname IN ('pg_catalog', 'information_schema') OR n.nspname = 'pg_toast')";

/** Rows below `n`, or below the database itself. Reads the catalogs directly, so objects without permission are listed too. */
export async function pgChildren(run: Run, n?: PgNode): Promise<PgNode[]> {
  if (!n) return databaseFolders();
  if (n.kind === 'schema') return schemaFolders(n.schema!);
  if (n.kind === 'table') {
    const p = splitName(n.table!);
    return tableFolders(p.length > 1 ? p[0] : 'public', n.table!);
  }
  if (n.kind !== 'folder') return [];
  const s = (v: unknown) => (v === null || v === undefined ? undefined : String(v));
  const items = async (sql: string, icon: string, extra?: (r: Record<string, unknown>) => Partial<PgNode>): Promise<PgNode[]> =>
    (await run(sql)).map((r) => ({ kind: 'item', label: String(r.n), detail: s(r.d) || undefined, icon, ...extra?.(r) }));

  if (n.schema === undefined) {
    if (n.list === 'Schemas' || n.list === 'Catalogs') {
      const where = n.list === 'Catalogs' ? SYSTEM : `NOT ${SYSTEM} AND n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp%'`;
      return items(
        `SELECT n.nspname AS n, CASE WHEN has_schema_privilege(n.oid, 'USAGE') THEN '' ELSE 'no permission' END AS d FROM pg_namespace n WHERE ${where} ORDER BY n.nspname <> 'public', 1`,
        'symbol-namespace',
        (r) => ({ kind: 'schema', schema: String(r.n) }),
      );
    }
    const [sql, icon] = DATABASE[n.list ?? ''] ?? [];
    return sql ? items(sql, icon!) : [];
  }

  const ns = `n.nspname = ${q(n.schema)}`;
  if (n.table !== undefined) {
    const at = `${ns} AND c.relname = ${q(splitName(n.table).slice(-1)[0])}`;
    const of = 'JOIN pg_namespace n ON n.oid = c.relnamespace';
    switch (n.list) {
      case 'Columns':
        return items(
          `SELECT a.attname AS n, format_type(a.atttypid, a.atttypmod) || CASE WHEN a.attnotnull THEN ' NOT NULL' ELSE '' END AS d,
           EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary AND a.attnum = ANY (i.indkey)) AS pk
           FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid ${of} WHERE ${at} AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
          'symbol-field',
          (r) => (r.pk ? { icon: 'key' } : {}),
        );
      case 'Constraints':
        return items(`SELECT k.conname AS n, pg_get_constraintdef(k.oid) AS d FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid ${of} WHERE ${at} ORDER BY k.contype <> 'p', 1`, 'key');
      case 'Indexes':
        return items(`SELECT i.relname AS n, pg_get_indexdef(i.oid) AS d FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_class c ON c.oid = x.indrelid ${of} WHERE ${at} ORDER BY 1`, 'list-tree');
      case 'Triggers':
        return items(`SELECT t.tgname AS n, pg_get_triggerdef(t.oid) AS d FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid ${of} WHERE ${at} AND NOT t.tgisinternal ORDER BY 1`, 'zap');
      case 'Partitions':
        return items(
          `SELECT pn.nspname AS s, pc.relname AS n, pg_get_expr(pc.relpartbound, pc.oid) AS d FROM pg_inherits h JOIN pg_class c ON c.oid = h.inhparent ${of}
           JOIN pg_class pc ON pc.oid = h.inhrelid JOIN pg_namespace pn ON pn.oid = pc.relnamespace WHERE pc.relispartition AND ${at} ORDER BY 2`,
          'table',
          (r) => ({ kind: 'table', table: tableName(String(r.s), String(r.n)) }),
        );
    }
    return [];
  }

  const schema = n.schema;
  const relations = (kinds: string, icon: string, more = '') =>
    items(
      `SELECT c.relname AS n, CASE WHEN has_table_privilege(c.oid, 'SELECT') THEN '' ELSE 'no permission' END AS d FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${ns} AND c.relkind IN (${kinds}) ${more} ORDER BY 1`,
      icon,
      (r) => ({ kind: 'table', table: tableName(schema, String(r.n)) }),
    );
  const routines = (where: string, icon: string, source = true) =>
    items(
      `SELECT f.oid::text AS o, f.proname || '(' || pg_get_function_identity_arguments(f.oid) || ')' AS n, pg_get_function_result(f.oid) AS d FROM pg_proc f JOIN pg_namespace n ON n.oid = f.pronamespace WHERE ${ns} AND ${where} ORDER BY 2`,
      icon,
      (r) => (source ? { kind: 'routine', oid: String(r.o) } : {}),
    );
  const trigger = "f.prorettype IN ('trigger'::regtype, 'event_trigger'::regtype)";
  switch (n.list) {
    case 'Tables':
      return relations("'r', 'p'", 'table', 'AND NOT c.relispartition');
    case 'Views':
      return relations("'v'", 'eye');
    case 'Materialized Views':
      return relations("'m'", 'layers');
    case 'Foreign Tables':
      return relations("'f'", 'link-external');
    case 'Functions':
      return routines(`f.prokind IN ('f', 'w') AND NOT ${trigger}`, 'symbol-function');
    case 'Procedures':
      return routines("f.prokind = 'p'", 'gear');
    case 'Trigger Functions':
      return routines(`f.prokind = 'f' AND ${trigger}`, 'zap');
    case 'Aggregates':
      return routines("f.prokind = 'a'", 'symbol-operator', false);
    case 'Sequences':
      return items(`SELECT c.relname AS n, '' AS d FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${ns} AND c.relkind = 'S' ORDER BY 1`, 'list-ordered');
    case 'Types':
      return items(
        `SELECT t.typname AS n, CASE t.typtype WHEN 'e' THEN 'enum: ' || (SELECT string_agg(e.enumlabel, ', ' ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = t.oid) WHEN 'c' THEN 'composite' WHEN 'r' THEN 'range' ELSE 'base' END AS d
         FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace LEFT JOIN pg_class c ON c.oid = t.typrelid
         WHERE ${ns} AND t.typtype IN ('e', 'c', 'r', 'b') AND (t.typrelid = 0 OR c.relkind = 'c') AND NOT EXISTS (SELECT 1 FROM pg_type b WHERE b.typarray = t.oid) ORDER BY 1`,
        'symbol-enum',
      );
    case 'Domains':
      return items(`SELECT t.typname AS n, format_type(t.typbasetype, t.typtypmod) AS d FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE ${ns} AND t.typtype = 'd' ORDER BY 1`, 'symbol-ruler');
  }
  return [];
}

export const tableName = (schema: string, name: string) => (schema === 'public' ? joinName(name) : joinName(schema, name));
