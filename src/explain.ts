import type { Driver } from './drivers';
import { bare, effectOf } from './guard';
import type { DbType } from './types';

/** One step of a plan. The steps below it (a greater depth) feed it. */
export interface Step {
  depth: number;
  what: string;
  on?: string;
  index?: string;
  /** rows the server expects, and rows that really came (only after a measured run) */
  rows?: number;
  actual?: number;
  /** time until this step was ready, with the steps below it */
  ms?: number;
  notes: string[];
  /** what usually makes a query slow */
  bad: string[];
}
export interface Plan {
  steps: Step[];
  /** the answer of the server as it came */
  text: string;
  ms?: number;
}

type Row = Record<string, unknown>;
/** a table smaller than this is read quickly in any way */
const MANY = 1000;
const num = (v: unknown) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? undefined : Number(v));
const isMy = (t: DbType) => t === 'mysql' || t === 'mariadb';
export const hasExplain = (t: DbType) => isMy(t) || t === 'postgres';

/** Why this statement has no plan, or undefined. */
export function noPlan(type: DbType, sql: string): string | undefined {
  if (!hasExplain(type)) return 'Explain is available for MySQL, MariaDB and PostgreSQL. For MongoDB use Explain in the document browser.';
  const t = bare(sql, type).replace(/^[\s(]+/, '');
  if (/^(EXPLAIN|ANALY[SZ]E|DESCRIBE|DESC)\b/i.test(t)) return 'Choose the query itself, without EXPLAIN in front of it.';
  return /^(SELECT|WITH|INSERT|UPDATE|DELETE|REPLACE|MERGE|TABLE|VALUES)\b/i.test(t) ? undefined : 'Only SELECT, INSERT, UPDATE and DELETE have a plan.';
}

/** Measuring runs the statement, so it is only for those that read. */
export const canMeasure = (type: DbType, sql: string) => !effectOf(type, sql).write && /^[\s(]*(SELECT|WITH|TABLE|VALUES)\b/i.test(bare(sql, type));

/** Ask the server how it runs a statement. With `measure` the statement runs, for a minute at most, and everything it might change is taken back. */
export async function explain(driver: Driver, type: DbType, db: string, sql: string, measure: boolean): Promise<Plan> {
  const why = noPlan(type, sql);
  if (why) throw new Error(why);
  if (measure && !canMeasure(type, sql)) throw new Error('This statement changes data, so it is not run to measure it.');
  if (!driver.session) throw new Error('This database cannot explain a statement here.');
  // a line break ends a comment at the end of the statement
  const text = sql.trim().replace(/;\s*$/, '') + '\n';
  return driver.session(db, false, async (s) => {
    if (type === 'postgres') {
      if (measure) {
        await s.rows('SET TRANSACTION READ ONLY');
        await s.rows("SET LOCAL statement_timeout = '60s'");
      }
      const r = await s.rows(`EXPLAIN (FORMAT JSON${measure ? ', ANALYZE, BUFFERS' : ''}) ${text}`);
      return readPg(Object.values(r[0] ?? {})[0]);
    }
    if (measure) {
      await s.rows('ROLLBACK');
      await s.rows(type === 'mysql' ? 'SET SESSION max_execution_time = 60000' : 'SET SESSION max_statement_time = 60');
      await s.rows('START TRANSACTION READ ONLY');
      if (type === 'mariadb') return readMy(await s.rows(`ANALYZE ${text}`));
      try {
        return readTree(String(Object.values((await s.rows(`EXPLAIN ANALYZE ${text}`))[0] ?? {})[0] ?? ''));
      } catch (e) {
        if ((e as { errno?: number }).errno === 1064) throw new Error('This server cannot measure a query. It needs MySQL 8.0.18 or later.');
        throw e;
      }
    }
    return readMy(await s.rows(`EXPLAIN ${text}`));
  });
}

const off = (rows: number | undefined, actual: number | undefined) =>
  rows !== undefined && actual !== undefined && Math.max(rows, actual) >= MANY && (Math.max(rows, actual) + 1) / (Math.min(rows, actual) + 1) >= 10
    ? ['The server expected a very different number of rows. Its statistics may be old: run ANALYZE on the table.']
    : [];

/* ───────────── PostgreSQL ───────────── */

export function readPg(answer: unknown): Plan {
  const all = (typeof answer === 'string' ? JSON.parse(answer) : answer) as Row[];
  const top = all?.[0];
  if (!top?.Plan) throw new Error('The answer of the server could not be read.');
  const steps: Step[] = [];
  const s = (v: unknown) => (Array.isArray(v) ? v.join(', ') : String(v));
  const visit = (p: Row, depth: number) => {
    const loops = num(p['Actual Loops']) ?? 1;
    const actual = num(p['Actual Rows']);
    const step: Step = {
      depth,
      what: [p['Parent Relationship'] === 'InitPlan' || p['Parent Relationship'] === 'SubPlan' ? `${s(p['Subplan Name'] ?? 'Subquery')}:` : '', p['Join Type'] && p['Join Type'] !== 'Inner' ? s(p['Join Type']) : '', s(p['Node Type'])].filter(Boolean).join(' '),
      on: p['Relation Name'] ? s(p['Relation Name']) + (p.Alias && p.Alias !== p['Relation Name'] ? ` (${s(p.Alias)})` : '') : undefined,
      index: p['Index Name'] ? s(p['Index Name']) : undefined,
      rows: num(p['Plan Rows']),
      actual: actual === undefined ? undefined : Math.round(actual * loops),
      ms: p['Actual Total Time'] === undefined ? undefined : Number(p['Actual Total Time']) * loops,
      notes: [],
      bad: [],
    };
    for (const k of ['Index Cond', 'Hash Cond', 'Merge Cond', 'Join Filter', 'Filter', 'Sort Key', 'Group Key']) if (p[k] !== undefined) step.notes.push(`${k}: ${s(p[k])}`);
    const removed = (num(p['Rows Removed by Filter']) ?? 0) * loops;
    if (removed) step.notes.push(`${Math.round(removed)} row(s) read and thrown away by the filter`);
    if (p['Node Type'] === 'Seq Scan') (removed >= MANY || (step.actual ?? step.rows ?? 0) >= MANY || (num(p['Total Cost']) ?? 0) >= MANY ? step.bad : step.notes).push('Reads the whole table');
    else if (removed >= 10 * MANY) step.bad.push('Reads far more rows than it keeps');
    if (p['Sort Space Type'] === 'Disk') step.bad.push(`Sorts on disk (${s(p['Sort Space Used'])} kB), not in memory`);
    if ((num(p['Hash Batches']) ?? 1) > 1) step.bad.push('The hash table did not fit in memory');
    if (p['Actual Loops'] === 0) step.notes.push('Never ran');
    else step.bad.push(...off(step.rows, actual));
    steps.push(step);
    for (const c of (p.Plans as Row[] | undefined) ?? []) visit(c, depth + 1);
  };
  visit(top.Plan as Row, 0);
  return { steps, text: JSON.stringify(all, null, 2), ms: num(top['Execution Time']) };
}

/* ───────────── MySQL, MariaDB ───────────── */

const ACCESS: Record<string, string> = {
  all: 'Read the whole table', index: 'Read the whole index', range: 'Part of an index', ref: 'Look up in an index', eq_ref: 'Look up one row in an index', const: 'One row', system: 'One row',
  ref_or_null: 'Look up in an index, with NULL', fulltext: 'Full-text index', index_merge: 'Several indexes together', unique_subquery: 'Look up in an index', index_subquery: 'Look up in an index', hash_all: 'Read the whole table into a hash',
};

/** The table form, which every version has. */
export function readMy(rows: Row[]): Plan {
  const low = rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k.toLowerCase(), v])) as Row);
  const ids = low.map((r) => num(r.id) ?? 0);
  const first = Math.min(...ids.filter(Boolean), Infinity);
  const steps = low.map((r, i): Step => {
    const type = String(r.type ?? '').toLowerCase();
    const extra = String(r.extra ?? '');
    const n = num(r.rows);
    const counted = num(r.r_rows);
    // for a sorted table MariaDB counts what comes out of the sort, not what was read
    const sorted = /Using filesort/i.test(extra);
    const step: Step = {
      depth: ids[i] > first ? 1 : 0,
      what: ACCESS[type] ?? (type || String(r.select_type ?? '')),
      on: r.table ? String(r.table) : undefined,
      index: r.key ? String(r.key) : undefined,
      rows: n,
      actual: counted === undefined || sorted ? undefined : Math.round(counted),
      notes: [],
      bad: [],
    };
    if (r.select_type && !/^SIMPLE$/i.test(String(r.select_type))) step.notes.push(String(r.select_type));
    if (/^(all|hash_all)$/.test(type)) (n !== undefined && n >= MANY ? step.bad : step.notes).push(r.possible_keys ? 'No index was good enough' : 'No index fits');
    if (type === 'index' && n !== undefined && n >= MANY) step.bad.push('Reads every entry of the index');
    const kept = num(r.filtered);
    if (kept !== undefined && kept < 100) step.notes.push(`about ${kept}% of the rows are kept`);
    for (const x of extra.split(/;\s*/).filter(Boolean)) {
      if (/^Using filesort$/i.test(x)) step.bad.push('Sorts the rows (Using filesort)');
      else if (/^Using temporary$/i.test(x)) step.bad.push('Keeps rows in a temporary table (Using temporary)');
      else if (/join buffer/i.test(x)) step.bad.push(`Joins without an index (${x})`);
      else step.notes.push(x);
    }
    if (sorted && counted !== undefined) step.notes.push(`${Math.round(counted)} row(s) came out of the sort`);
    step.bad.push(...off(n, step.actual));
    return step;
  });
  const keys = Object.keys(rows[0] ?? {});
  return { steps, text: [keys.join('\t'), ...rows.map((r) => keys.map((k) => String(r[k] ?? 'NULL')).join('\t'))].join('\n') };
}

/** The tree that EXPLAIN ANALYZE of MySQL answers. */
export function readTree(text: string): Plan {
  const steps: Step[] = [];
  for (const line of text.split('\n')) {
    const m = /^(\s*)-> (.*)$/.exec(line);
    if (!m) {
      if (line.trim() && steps.length) steps[steps.length - 1].notes.push(line.trim());
      continue;
    }
    let what = m[2];
    const cost = /\s+\(cost=\S+ rows=([\d.e+]+)\)/i.exec(what);
    const act = /\s+\(actual time=([\d.e+-]+?)\.\.([\d.e+-]+) rows=([\d.e+]+) loops=(\d+)\)/i.exec(what);
    const never = /\s+\(never executed\)/.test(what);
    for (const x of [cost?.[0], act?.[0], ' (never executed)']) if (x) what = what.replace(x, '');
    const loops = num(act?.[4]) ?? 1;
    const rows = num(cost?.[1]);
    const actual = num(act?.[3]);
    const on = /\b(?:scan|lookup|search) on (<\w+>|\S+)(?: using (\S+))?/i.exec(what);
    const step: Step = {
      depth: Math.round(m[1].length / 4), what: what.trim(), on: on?.[1], index: on?.[2], rows,
      actual: actual === undefined ? undefined : Math.round(actual * loops), ms: act ? Number(act[2]) * loops : undefined, notes: never ? ['Never ran'] : [], bad: [],
    };
    if (/^Table scan on (?!<)/i.test(what)) ((step.actual ?? rows ?? 0) >= MANY ? step.bad : step.notes).push('Reads the whole table');
    step.bad.push(...off(rows, actual));
    steps.push(step);
  }
  if (!steps.length) throw new Error('The answer of the server could not be read.');
  return { steps, text, ms: steps[0].ms };
}
