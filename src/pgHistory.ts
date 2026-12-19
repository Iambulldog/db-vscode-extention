import { Change, HistoryPage, HistoryQuery } from './changes';
import type { Driver } from './drivers';

/**
 * PostgreSQL has no readable record of changes, so a trigger writes one, for the tables that the user chooses.
 * Everything is in one schema of the same database; the tables of the user are not changed.
 */
const SCHEMA = 'dbconnect_history';
const TRIGGER = 'dbconnect_history';

const str = (s: string) => (s.includes('\\') ? ' E' : '') + "'" + s.replace(/\\/g, '\\\\').replace(/'/g, "''") + "'";

/** Names that are often secret; only a proposal. */
export const looksSecret = (column: string) => /pass|pwd|secret|token|salt|otp|api_?key|private_?key|credential|(^|_)(pin|cvv|hash)(_|$)/i.test(column);

const SETUP = `CREATE SCHEMA IF NOT EXISTS ${SCHEMA};
CREATE TABLE IF NOT EXISTS ${SCHEMA}.change (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at timestamptz NOT NULL,
  tx bigint NOT NULL,
  by_user text NOT NULL,
  rel oid NOT NULL,
  sch text NOT NULL,
  tbl text NOT NULL,
  op text NOT NULL,
  before jsonb,
  after jsonb
);
CREATE INDEX IF NOT EXISTS change_rel_at ON ${SCHEMA}.change (rel, at);
CREATE OR REPLACE FUNCTION ${SCHEMA}.record() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $record$
DECLARE
  b jsonb;
  a jsonb;
BEGIN
  IF TG_LEVEL = 'ROW' THEN
    IF TG_OP = 'UPDATE' THEN
      IF OLD *= NEW THEN RETURN NULL; END IF;
    END IF;
    IF TG_OP <> 'INSERT' THEN b := to_jsonb(OLD); END IF;
    IF TG_OP <> 'DELETE' THEN a := to_jsonb(NEW); END IF;
    IF TG_NARGS > 0 THEN
      -- columns that are left out
      FOR i IN 0 .. TG_NARGS - 1 LOOP
        b := b - TG_ARGV[i];
        a := a - TG_ARGV[i];
      END LOOP;
    END IF;
  END IF;
  INSERT INTO ${SCHEMA}.change (at, tx, by_user, rel, sch, tbl, op, before, after)
  VALUES (clock_timestamp(), txid_current(), session_user, TG_RELID, TG_TABLE_SCHEMA, TG_TABLE_NAME, lower(TG_OP), b, a);
  RETURN NULL;
END
$record$;
REVOKE ALL ON FUNCTION ${SCHEMA}.record() FROM PUBLIC;`;

/** The statements that begin to record a table. `left` are the columns whose values are not written down. */
export function turnOnSql(table: string, left: string[]): string {
  return `${SETUP}
CREATE TRIGGER ${TRIGGER} AFTER INSERT OR UPDATE OR DELETE ON ${table}
  FOR EACH ROW EXECUTE FUNCTION ${SCHEMA}.record(${left.map((c) => str(c).trim()).join(', ')});
CREATE TRIGGER ${TRIGGER}_all AFTER TRUNCATE ON ${table}
  FOR EACH STATEMENT EXECUTE FUNCTION ${SCHEMA}.record();`;
}

const family = (oid: string) => `(WITH RECURSIVE f AS (SELECT ${oid}::oid AS o UNION SELECT i.inhrelid FROM pg_inherits i JOIN f ON i.inhparent = f.o) SELECT o FROM f)`;

/** Takes our parts away once nothing uses them. */
const CLEAN = `DO $clean$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM ${SCHEMA}.change) AND NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgfoid = '${SCHEMA}.record()'::regprocedure) THEN
    DROP FUNCTION ${SCHEMA}.record();
    DROP TABLE ${SCHEMA}.change;
    DROP SCHEMA ${SCHEMA};
  END IF;
END
$clean$;`;

export function turnOffSql(table: string, oid: string, forget: boolean): string {
  if (!/^\d+$/.test(oid)) throw new Error('The table was not found.');
  return `DROP TRIGGER IF EXISTS ${TRIGGER} ON ${table};
DROP TRIGGER IF EXISTS ${TRIGGER}_all ON ${table};${forget ? `\nDELETE FROM ${SCHEMA}.change WHERE rel IN ${family(oid)};\n${CLEAN}` : ''}`;
}

export interface PgHistoryState {
  oid: string;
  /** an ordinary or partitioned table; others cannot be recorded */
  possible: boolean;
  on: boolean;
  left: string[];
  /** rows of the table as the server estimates them */
  rows: number;
  /** undefined: the record is not there, or this user may not read it */
  count?: number;
  oldest?: number;
  /** of all tables together */
  bytes?: number;
}

/** `table` is quoted. */
export async function pgHistoryState(driver: Driver, db: string, table: string): Promise<PgHistoryState> {
  const r = (await driver.query(
    `SELECT c.oid::text AS o, c.relkind IN ('r', 'p') AND c.relpersistence <> 't' AND n.nspname <> '${SCHEMA}' AS p, greatest(c.reltuples, 0)::text AS n, t.oid IS NOT NULL AND t.tgenabled <> 'D' AS on,
       encode(t.tgargs, 'hex') AS a,
       to_regclass('${SCHEMA}.change') IS NOT NULL AND has_schema_privilege(to_regnamespace('${SCHEMA}'), 'USAGE') AND has_table_privilege(to_regclass('${SCHEMA}.change'), 'SELECT') AS h
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace LEFT JOIN pg_trigger t ON t.tgrelid = c.oid AND t.tgname = '${TRIGGER}'
     WHERE c.oid = to_regclass(${str(table)})`,
    db,
  )).rows[0];
  if (!r) throw new Error('This table does not exist any more.');
  const state: PgHistoryState = { oid: String(r.o), possible: r.p === true, on: r.on === true, left: r.a ? Buffer.from(String(r.a), 'hex').toString('utf8').split('\0').slice(0, -1) : [], rows: Number(r.n) };
  if (r.h === true) {
    const c = (await driver.query(
      `SELECT COUNT(*)::text AS n, extract(epoch FROM MIN(at)) * 1000 AS t, pg_total_relation_size('${SCHEMA}.change')::text AS b FROM ${SCHEMA}.change WHERE rel IN ${family(state.oid)}`,
      db,
    )).rows[0];
    Object.assign(state, { count: Number(c.n), oldest: c.t === null ? undefined : Number(c.t), bytes: Number(c.b) });
  }
  return state;
}

/** Quoted names of the tables that are recorded now. */
export async function recordedTables(driver: Driver, db: string): Promise<Set<string>> {
  const r = await driver.query(`SELECT n.nspname AS s, c.relname AS t FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE g.tgname = '${TRIGGER}' AND g.tgenabled <> 'D'`, db);
  const id = (v: unknown) => '"' + String(v).replace(/"/g, '""') + '"';
  return new Set(r.rows.map((x) => `${id(x.s)}.${id(x.t)}`));
}

/** Entries of every table that are older than `days`. */
export const oldEntries = (days: number) => {
  if (!Number.isInteger(days) || days < 0 || days > 36500) throw new Error('Type a whole number of days.');
  return `FROM ${SCHEMA}.change WHERE at < now() - interval '${days} days'`;
};

/** `table` is quoted; undefined: every table that is recorded. */
export async function readPgHistory(driver: Driver, q: HistoryQuery, table?: string): Promise<HistoryPage> {
  const there = (await driver.query(`SELECT to_regclass('${SCHEMA}.change') IS NOT NULL AS h`, q.db)).rows[0].h === true;
  if (!there) return { changes: [], notes: table !== undefined ? [] : ['No table of this database is recorded yet. Right-click a table and choose "History of Changes", or choose a table above, to turn it on.'] };
  const text = (c: string) => `(SELECT jsonb_object_agg(key, value) FROM jsonb_each_text(c.${c}))::text`;
  const only = table === undefined ? '' : ` AND c.rel IN ${family(`(SELECT to_regclass(${str(table)}))`)}`;
  if (q.next && !/^\d+$/.test(q.next)) throw new Error('Search again.');
  const same = (v: string) => (q.exact ? `lower(${v}) = lower(${str(q.find!)})` : `strpos(lower(${v}), lower(${str(q.find!)})) > 0`);
  const value = (c: string) => `EXISTS (SELECT 1 FROM jsonb_each_text(c.${c}) v WHERE ${q.column ? `v.key = ${str(q.column)} AND ` : ''}${same('v.value')})`;
  const op = !q.op ? '' : q.op === 'other' ? " AND c.op = 'truncate'" : ` AND c.op = ${str(q.op)}`;
  const changed = q.changed && q.column ? ` AND c.op = 'update' AND (c.before -> ${str(q.column)}) IS DISTINCT FROM (c.after -> ${str(q.column)})` : '';
  const find = q.find ? ` AND (${value('before')} OR ${value('after')}${q.column ? '' : ` OR ${same('c.by_user')}`})` : '';
  const rows = (await driver.query(
    `SELECT c.id::text AS id, extract(epoch FROM c.at) * 1000 AS t, c.tx::text AS tx, c.by_user AS u, c.rel::text AS rel, c.sch AS s, c.tbl AS n, c.op AS op, ${text('before')} AS b, ${text('after')} AS a
     FROM ${SCHEMA}.change c
     WHERE c.at >= to_timestamp(${q.from / 1000}) AND c.at <= to_timestamp(${q.to / 1000})${q.next ? ` AND c.id > ${q.next}` : ''}${only}${op}${changed}${find}
     ORDER BY c.id LIMIT ${q.limit + 1}`,
    q.db,
  )).rows;
  const more = rows.length > q.limit;
  if (more) rows.pop();
  // the order of the columns and the primary key, as they are now
  const now = new Map<string, { name: string; key: boolean }[]>();
  const rels = [...new Set(rows.map((r) => String(r.rel)))];
  if (rels.length) {
    const c = await driver.query(
      `SELECT a.attrelid::text AS r, a.attname AS n, EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = a.attrelid AND i.indisprimary AND a.attnum = ANY (i.indkey)) AS k
       FROM pg_attribute a WHERE a.attrelid IN (${rels.join(', ')}) AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attrelid, a.attnum`,
      q.db,
    );
    for (const x of c.rows) {
      const list = now.get(String(x.r)) ?? [];
      list.push({ name: String(x.n), key: x.k === true });
      now.set(String(x.r), list);
    }
  }
  const changes = rows.map((r): Change => {
    const b = r.b ? (JSON.parse(String(r.b)) as Record<string, string | null>) : undefined;
    const a = r.a ? (JSON.parse(String(r.a)) as Record<string, string | null>) : undefined;
    const known = now.get(String(r.rel)) ?? [];
    const have = new Set([...Object.keys(b ?? {}), ...Object.keys(a ?? {})]);
    const columns = [...known.filter((k) => have.has(k.name)).map((k) => k.name), ...[...have].filter((c) => !known.some((k) => k.name === c))];
    return {
      id: String(r.id), at: Number(r.t), tx: String(r.tx), by: String(r.u), db: q.db, table: r.s === 'public' ? String(r.n) : `${r.s}.${r.n}`, op: r.op as Change['op'], columns,
      key: columns.flatMap((c, i) => (known.find((k) => k.name === c)?.key ? [i] : [])),
      before: b && columns.map((c) => b[c]), after: a && columns.map((c) => a[c]),
    };
  });
  return { changes, next: more ? changes[changes.length - 1].id : undefined, notes: [] };
}
