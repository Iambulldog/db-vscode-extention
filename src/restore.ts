import { Change } from './changes';
import type { Driver, Session } from './drivers';
import { hexCharset } from './binlogEvents';

/**
 * Takes chosen changes of rows back. The rows are read as they are now, the changes are undone on that copy, newest first,
 * and what is different at the end becomes one statement per row. Nothing here writes: that is up to `undo`.
 */

/** Values as text; a column that is missing was not recorded. */
export type Row = Record<string, string | null>;

export interface Col {
  name: string;
  key: boolean;
  /** filled in by the server, so it is neither compared nor written */
  generated: boolean;
  /** how a value is written in a statement */
  lit: (v: string) => string;
  /** the same value can be recorded in another form than it is read */
  norm?: (v: string) => string;
}

/** One change to take back, with the table as it is written in a statement. */
export interface Undo {
  id: string;
  op: 'insert' | 'update' | 'delete';
  before?: Row;
  after?: Row;
}

export interface Step {
  table: string;
  kind: 'insert' | 'update' | 'delete';
  key: Row;
  /** what is different: the value now and the value it gets */
  values: { name: string; from?: string | null; to?: string | null }[];
  /** columns with a later value, which stay as they are */
  kept: string[];
  /** columns whose old value was not recorded */
  missing: string[];
  sql: string;
}
export interface Skipped { table: string; key: Row; why: string }
export interface Plan { steps: Step[]; skipped: Skipped[]; /** statements that a script needs around them */ before?: string; after?: string }

/** More at once would hold the rows for too long. */
export const MOST = 10_000;

interface Live { table: string; first?: Row; now?: Row; at: number; kept: Set<string>; undone: boolean; key: Row }

/** `changes` are in the order in which they were made; `current` are the rows as they are now. */
export function planTable(table: string, quote: (n: string) => string, cols: Col[], changes: Undo[], current: Row[], overwrite: boolean, always = false): { steps: (Step & { at: number })[]; skipped: Skipped[] } {
  const keys = cols.filter((c) => c.key).map((c) => c.name);
  const by = new Map(cols.map((c) => [c.name, c]));
  const norm = (n: string, v: string | null) => (v === null ? null : by.get(n)?.norm?.(v) ?? v);
  const same = (n: string, a: string | null | undefined, b: string | null | undefined) => a === b || (typeof a === 'string' && typeof b === 'string' && norm(n, a) === norm(n, b));
  const keyOf = (r: Row) => Object.fromEntries(keys.map((k) => [k, r[k]]));
  const idOf = (r: Row) => JSON.stringify(keys.map((k) => norm(k, r[k])));
  const real = (r: Row) => Object.keys(r).filter((n) => by.has(n) && !by.get(n)!.generated);
  const live = new Map<string, Live>(current.map((r) => [idOf(r), { table, first: r, now: { ...r }, at: 0, kept: new Set<string>(), undone: false, key: keyOf(r) }]));
  const all = new Set(live.values());
  const skipped: Skipped[] = [];
  const skip = (r: Row, why: string) => void skipped.push({ table, key: keyOf(r), why });

  for (let i = changes.length - 1; i >= 0; i--) {
    const c = changes[i];
    const at = changes.length - i;
    const r = (c.op === 'delete' ? c.before : c.after)!;
    const id = idOf(r);
    const x = live.get(id);
    if (c.op === 'delete') {
      if (x) { skip(r, 'A row with this key is there now.'); continue; }
      // a row that was taken away a moment ago by undoing a later change comes back as the same row
      const gone = [...all].find((l) => !l.now && l.first && idOf(l.first) === id);
      const l: Live = gone ?? { table, at, kept: new Set(), undone: true, key: keyOf(r) };
      l.now = { ...r };
      l.at ||= at;
      l.undone = true;
      all.add(l);
      live.set(id, l);
      continue;
    }
    if (!x?.now) { skip(r, 'The row is not there any more.'); continue; }
    if (c.op === 'insert') {
      const later = real(r).filter((n) => !same(n, x.now![n], r[n]));
      if (later.length && !overwrite) { skip(r, `Changed later: ${later.join(', ')}. The row stays.`); continue; }
      x.now = undefined;
      live.delete(id);
    } else {
      const b = c.before!;
      const moved = keys.some((k) => !same(k, b[k], r[k]));
      if (moved && live.has(idOf(b))) { skip(r, 'Another row has the old key now.'); continue; }
      let any = false;
      for (const n of real(r)) {
        if (!(n in b) || same(n, b[n], r[n]) || same(n, x.now[n], b[n])) continue;
        if (!same(n, x.now[n], r[n]) && !overwrite) { x.kept.add(n); continue; }
        x.now[n] = b[n];
        any = true;
      }
      if (moved) { live.delete(id); live.set(idOf(b), x); }
      if (!any && !x.undone) {
        if (!x.kept.size) skip(r, 'The row already has the old values.');
        continue;
      }
    }
    x.undone = true;
    x.at ||= at;
  }

  const val = (n: string, v: string | null | undefined) => (v === null || v === undefined ? 'NULL' : by.get(n)!.lit(v));
  const where = (r: Row) => keys.map((k) => `${quote(k)} = ${val(k, r[k])}`).join(' AND ');
  const steps: (Step & { at: number })[] = [];
  for (const x of all) {
    if (!x.undone) {
      if (x.kept.size) skipped.push({ table, key: x.key, why: `Changed later: ${[...x.kept].join(', ')}. The row stays.` });
      continue;
    }
    const base = { table, at: x.at, kept: [...x.kept], missing: [] as string[] };
    if (x.first && !x.now) {
      steps.push({ ...base, kind: 'delete', key: keyOf(x.first), values: real(x.first).map((n) => ({ name: n, from: x.first![n] })), kept: [], sql: `DELETE FROM ${table} WHERE ${where(x.first)};` });
    } else if (!x.first && x.now) {
      const now = x.now;
      const names = real(now);
      steps.push({
        ...base, kind: 'insert', key: keyOf(now), values: names.map((n) => ({ name: n, to: now[n] })), missing: cols.filter((c) => !c.generated && !(c.name in now)).map((c) => c.name),
        sql: `INSERT INTO ${table} (${names.map(quote).join(', ')})${always ? ' OVERRIDING SYSTEM VALUE' : ''} VALUES (${names.map((n) => val(n, now[n])).join(', ')});`,
      });
    } else if (x.first && x.now) {
      const { first, now } = x;
      const names = real(now).filter((n) => !same(n, first[n], now[n]));
      if (!names.length) continue;
      steps.push({ ...base, kind: 'update', key: keyOf(first), values: names.map((n) => ({ name: n, from: first[n], to: now[n] })), sql: `UPDATE ${table} SET ${names.map((n) => `${quote(n)} = ${val(n, now[n])}`).join(', ')} WHERE ${where(first)};` });
    }
  }
  return { steps, skipped };
}

const NO_KEY = (t: string) => `${t} has no primary key, so a row cannot be identified safely.`;
const parts = <T>(list: T[], n: number) => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, i * n + n));
const merge = (all: { steps: (Step & { at: number })[]; skipped: Skipped[] }[]): Plan => ({
  // newest first: a parent row that was deleted after its children comes back before them
  steps: all.flatMap((x) => x.steps).sort((a, b) => a.at - b.at).map(({ at: _at, ...s }) => s), skipped: all.flatMap((x) => x.skipped),
});
/** the keys that the rows had before and after */
const wanted = (keys: string[], changes: Undo[]) => [...new Map(changes.flatMap((c) => [c.before, c.after]).filter((r): r is Row => !!r).map((r) => [JSON.stringify(keys.map((k) => r[k])), r])).values()];
const inList = (keys: Col[], quote: (n: string) => string, rows: Row[]) => `(${keys.map((k) => quote(k.name)).join(', ')}) IN (${rows.map((r) => `(${keys.map((k) => k.lit(r[k.name]!)).join(', ')})`).join(', ')})`;
/** the place in the whole selection, so that rows of several tables are put back in the right order */
const placed = (all: { steps: (Step & { at: number })[]; skipped: Skipped[] }, places: number[]) => { for (const s of all.steps) s.at = -places[places.length - s.at]; return all; };

export interface Link { child: string; from: string[]; parent: string; to: string[] }

/** PostgreSQL records a row before the rows that are deleted with it, so the rows that come back need their own order. */
export function parentsFirst(steps: Step[], links: Link[]): Step[] {
  if (!links.length) return steps;
  const value = (s: Step, n: string) => s.values.find((v) => v.name === n)?.to;
  const id = (table: string, names: string[], vs: unknown[]) => JSON.stringify([table, names, vs]);
  const inserts = steps.filter((s) => s.kind === 'insert');
  const at = new Map<string, Step>();
  for (const l of links) for (const s of inserts) if (s.table === l.parent) at.set(id(l.parent, l.to, l.to.map((n) => value(s, n))), s);
  const seen = new Set<Step>();
  const order: Step[] = [];
  for (const first of inserts) {
    // no recursion: a list of rows that refer to each other can be long
    const open: { s: Step; done?: boolean }[] = [{ s: first }];
    while (open.length) {
      const { s, done } = open.pop()!;
      if (done) { order.push(s); continue; }
      if (seen.has(s)) continue;
      seen.add(s);
      open.push({ s, done: true });
      for (const l of links) {
        const parent = s.table === l.child ? at.get(id(l.parent, l.to, l.from.map((n) => value(s, n)))) : undefined;
        if (parent && !seen.has(parent)) open.push({ s: parent });
      }
    }
  }
  return steps.map((s) => (s.kind === 'insert' ? order.shift()! : s));
}

const NUMBER = /^-?\d+(\.\d+)?(e[-+]?\d+)?$/i;
const myText = (v: string) => "'" + v.replace(/\\/g, '\\\\').replace(/'/g, "''").replace(/\0/g, '\\0') + "'";
export const myCol = (name: string, type: string, charset: string | null, extra: string, key: boolean): Col & { read: string } => {
  const q = '`' + name.replace(/`/g, '``') + '`';
  const c = { name, key, generated: /\b(VIRTUAL|STORED|PERSISTENT)\b/i.test(extra) };
  if (/^bit/i.test(type)) return { ...c, read: `${q} + 0`, lit: (v) => (/^\d+$/.test(v) ? v : myText(v)) };
  if (/^(float|double|real)/i.test(type)) {
    const f = /^float/i.test(type) ? Math.fround : (n: number) => n;
    return { ...c, read: `${q} + 0e0`, lit: (v) => (NUMBER.test(v) ? v : myText(v)), norm: (v) => String(f(Number(v))) };
  }
  if (/^(tinyint|smallint|mediumint|int|bigint|decimal|numeric|year)/i.test(type)) return { ...c, read: q, lit: (v) => (NUMBER.test(v) ? v : myText(v)), norm: /zerofill/i.test(type) ? (v) => v.replace(/^0+(?=\d)/, '') : undefined };
  if (/^(date|time|datetime|timestamp|enum|set|json)/i.test(type)) return { ...c, read: q, lit: myText };
  if (hexCharset(charset)) {
    const size = Number(/^binary\((\d+)/i.exec(type)?.[1] ?? 0) * 2 + 2;
    // zeros at the end of BINARY are not in the log
    return { ...c, read: `CONCAT('0x', LOWER(HEX(${q})))`, lit: (v) => `x'${v.slice(2)}'`, norm: /^binary/i.test(type) ? (v) => v.padEnd(size, '0') : undefined };
  }
  return { ...c, read: q, lit: myText };
};

async function mysqlPlan(driver: Driver, s: Session, db: string, changes: Change[], overwrite: boolean, lock: string): Promise<Plan> {
  const tables = new Map<string, { undo: Undo[]; places: number[] }>();
  changes.forEach((c, i) => {
    const row = (v: Change['before']) => v && Object.fromEntries(c.columns.flatMap((n, j) => (v[j] === undefined ? [] : [[n, v[j] as string | null]])));
    const t = tables.get(c.table) ?? { undo: [], places: [] };
    t.undo.push({ id: c.id, op: c.op as Undo['op'], before: row(c.before), after: row(c.after) });
    t.places.push(i);
    tables.set(c.table, t);
  });
  const quote = (n: string) => driver.quoteIdent(n);
  const out = [];
  let moments = false;
  for (const [name, { undo, places }] of tables) {
    const engine = String((await s.rows(`SELECT ENGINE AS e FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${myText(db)} AND TABLE_NAME = ${myText(name)}`))[0]?.e ?? '');
    if (!engine) throw new Error(`The table "${name}" does not exist any more.`);
    if (!/^(InnoDB|NDBCLUSTER|RocksDB)$/i.test(engine)) throw new Error(`Table engine ${engine} of ${name} cannot take back a failed change, so nothing is undone from here.`);
    const cols = (await s.rows(`SELECT COLUMN_NAME AS n, COLUMN_TYPE AS y, CHARACTER_SET_NAME AS c, EXTRA AS e, COLUMN_KEY AS k FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ${myText(db)} AND TABLE_NAME = ${myText(name)} ORDER BY ORDINAL_POSITION`))
      .map((r) => { moments ||= /^timestamp/i.test(String(r.y)); return myCol(String(r.n), String(r.y), r.c as string | null, String(r.e ?? ''), r.k === 'PRI'); });
    const keys = cols.filter((c) => c.key);
    if (!keys.length) throw new Error(NO_KEY(name));
    const float = keys.find((c) => c.read.endsWith('0e0'));
    if (float) throw new Error(`Key column "${float.name}" is a floating-point number, which cannot be matched exactly.`);
    altered(name, cols, undo);
    const table = driver.quoteTable(name, db);
    const current: Row[] = [];
    for (const rows of parts(wanted(keys.map((k) => k.name), undo), 500)) {
      const got = await s.rows(`SELECT ${cols.map((c, i) => `CAST(${c.read} AS CHAR) AS c${i}`).join(', ')} FROM ${table} WHERE ${inList(keys, quote, rows)}${lock}`);
      current.push(...got.map((r) => Object.fromEntries(cols.map((c, i) => [c.name, r[`c${i}`] === null ? null : String(r[`c${i}`])]))));
    }
    out.push(placed(planTable(table, quote, cols, undo, current, overwrite), places));
  }
  // moments are recorded in UTC
  return { ...merge(out), ...(moments ? { before: "SET @dbc_zone = @@SESSION.time_zone;\nSET time_zone = '+00:00';", after: 'SET time_zone = @dbc_zone;' } : {}) };
}

function altered(table: string, cols: Col[], undo: Undo[]) {
  const have = new Set(cols.map((c) => c.name));
  for (const u of undo) {
    const gone = Object.keys(u.before ?? u.after ?? {}).find((n) => !have.has(n));
    if (gone !== undefined) throw new Error(`The column "${gone}" of ${table} is gone or has another name since this change was made. Search again, or undo it by hand.`);
    for (const k of cols) if (k.key && [u.before, u.after].some((r) => r && typeof r[k.name] !== 'string')) throw new Error(`The key of a row of ${table} was not recorded, so it cannot be undone.`);
  }
}

const pgText = (v: string) => "'" + v.replace(/'/g, "''") + "'";
async function pgPlan(driver: Driver, s: Session, changes: Change[], overwrite: boolean, lock: string): Promise<Plan> {
  const ids = changes.map((c) => c.id);
  if (!ids.every((i) => /^\d+$/.test(i))) throw new Error('Search again.');
  const place = new Map(ids.map((id, i) => [id, i]));
  const quote = (n: string) => driver.quoteIdent(n);
  const out = [];
  const rels = await s.rows(
    `SELECT h.rel::text AS r, min(h.tbl) AS was, min(n.nspname) AS s, min(c.relname) AS t FROM dbconnect_history.change h LEFT JOIN pg_class c ON c.oid = h.rel LEFT JOIN pg_namespace n ON n.oid = c.relnamespace WHERE h.id IN (${ids.join(', ')}) GROUP BY h.rel`,
  );
  let found = 0;
  for (const rel of rels) {
    if (rel.t === null) throw new Error(`The table "${rel.was}" does not exist any more.`);
    const table = `${quote(String(rel.s))}.${quote(String(rel.t))}`;
    const info = await s.rows(
      `SELECT a.attname AS n, b.typname AS y, b.typcategory AS g, a.attidentity AS i, coalesce(to_jsonb(a) ->> 'attgenerated', '') <> '' AS e, EXISTS (SELECT 1 FROM pg_index x WHERE x.indrelid = a.attrelid AND x.indisprimary AND a.attnum = ANY (x.indkey)) AS k
       FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid JOIN pg_type b ON b.oid = CASE WHEN t.typtype = 'd' THEN t.typbasetype ELSE t.oid END WHERE a.attrelid = ${rel.r} AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
    );
    const cols = info.map((c): Col & { read: string } => ({
      name: String(c.n), key: c.k === true, generated: c.e === true, read: `${quote(String(c.n))}${c.y === 'json' ? '::jsonb' : ''}::text`,
      lit: (v) => (c.g === 'N' && NUMBER.test(v) ? v : pgText(v)),
    }));
    const keys = cols.filter((c) => c.key);
    if (!keys.length) throw new Error(NO_KEY(String(rel.t)));
    const float = info.find((c) => c.k === true && /^float/.test(String(c.y)));
    if (float) throw new Error(`Key column "${float.n}" is a floating-point number, which cannot be matched exactly.`);
    // the server itself turns what was recorded into values of the columns, and writes them as text in one way only
    const image = (a: string) => `jsonb_object(ARRAY[${cols.map((c) => pgText(c.name)).join(', ')}]::text[], ARRAY[${cols.map((c) => `${a}.${c.read}`).join(', ')}]::text[])::text`;
    const undo: Undo[] = [];
    for (const some of parts(ids, 1000)) {
      const rows = await s.rows(
        `SELECT h.id::text AS id, h.op AS op, (SELECT jsonb_agg(k) FROM jsonb_object_keys(coalesce(h.before, h.after)) k)::text AS ks, h.before IS NOT NULL AS hb, h.after IS NOT NULL AS ha, ${image('b')} AS b, ${image('a')} AS a
         FROM dbconnect_history.change h LEFT JOIN LATERAL jsonb_populate_record(NULL::${table}, h.before) b ON true LEFT JOIN LATERAL jsonb_populate_record(NULL::${table}, h.after) a ON true
         WHERE h.rel = ${rel.r} AND h.id IN (${some.join(', ')}) AND h.op IN ('insert', 'update', 'delete') ORDER BY h.id`,
      );
      for (const r of rows) {
        const names = JSON.parse(String(r.ks)) as string[];
        const pick = (t: unknown) => { const o = JSON.parse(String(t)) as Row; return Object.fromEntries(names.map((n) => [n, n in o ? o[n] : null])); };
        undo.push({ id: String(r.id), op: r.op as Undo['op'], before: r.hb ? pick(r.b) : undefined, after: r.ha ? pick(r.a) : undefined });
      }
    }
    altered(String(rel.t), cols, undo);
    found += undo.length;
    const current: Row[] = [];
    for (const rows of parts(wanted(keys.map((k) => k.name), undo), 500)) {
      current.push(...(await s.rows(`SELECT ${image('t')} AS r FROM ${table} t WHERE ${inList(keys, quote, rows)}${lock}`)).map((r) => JSON.parse(String(r.r)) as Row));
    }
    out.push(placed(planTable(table, quote, cols, undo, current, overwrite, info.some((c) => c.i === 'a')), undo.map((u) => place.get(u.id)!)));
  }
  if (found !== ids.length) throw new Error('Some of these changes are not in the history any more. Search again.');
  const p = merge(out);
  const name = new Map(rels.map((r) => [String(r.r), `${quote(String(r.s))}.${quote(String(r.t))}`]));
  const oids = [...name.keys()].join(', ');
  const links = oids && p.steps.filter((x) => x.kind === 'insert').length > 1
    ? await s.rows(`SELECT c.conrelid::text AS a, c.confrelid::text AS b,
         (SELECT json_agg(x.attname ORDER BY k.n) FROM unnest(c.conkey) WITH ORDINALITY k(i, n) JOIN pg_attribute x ON x.attrelid = c.conrelid AND x.attnum = k.i)::text AS f,
         (SELECT json_agg(x.attname ORDER BY k.n) FROM unnest(c.confkey) WITH ORDINALITY k(i, n) JOIN pg_attribute x ON x.attrelid = c.confrelid AND x.attnum = k.i)::text AS t
       FROM pg_constraint c WHERE c.contype = 'f' AND c.conrelid IN (${oids}) AND c.confrelid IN (${oids})`)
    : [];
  return { ...p, steps: parentsFirst(p.steps, links.map((l) => ({ child: name.get(String(l.a))!, from: JSON.parse(String(l.f)), parent: name.get(String(l.b))!, to: JSON.parse(String(l.t)) }))) };
}

const planIn = (driver: Driver, s: Session, db: string, pg: boolean, changes: Change[], overwrite: boolean, lock = '') => (pg ? pgPlan(driver, s, changes, overwrite, lock) : mysqlPlan(driver, s, db, changes, overwrite, lock));

export const canUndo = (c: Change) => ['insert', 'update', 'delete'].includes(c.op) && !c.unsure && c.key.length > 0;

function check(driver: Driver, changes: Change[]) {
  if (!driver.session) throw new Error('This database cannot do that.');
  if (!changes.length) throw new Error('Choose the changes first.');
  if (changes.length > MOST) throw new Error(`At most ${MOST} changes can be undone at once.`);
  if (!changes.every(canUndo)) throw new Error('Some of these changes cannot be undone.');
  return driver.session.bind(driver);
}

/** What undoing would do. Nothing is changed. `changes` are in the order in which they were made. */
export function planUndo(driver: Driver, db: string, pg: boolean, changes: Change[], overwrite: boolean): Promise<Plan> {
  return check(driver, changes)(db, false, (s) => planIn(driver, s, db, pg, changes, overwrite));
}

/** The rows are not as they were when the list was made. */
export class Stale extends Error {}

/** Undoes all of it or nothing, and only if it is still what `seen` showed. */
export function undo(driver: Driver, db: string, pg: boolean, changes: Change[], overwrite: boolean, seen: Plan, progress: (done: number) => void): Promise<void> {
  return check(driver, changes)(db, true, async (s) => {
    const now = await planIn(driver, s, db, pg, changes, overwrite, ' FOR UPDATE');
    if (JSON.stringify(now.steps) !== JSON.stringify(seen.steps)) throw new Stale('The rows were changed since this list was made, so nothing was done. Look at the new list.');
    // a statement that is sent together with others still has its own answer
    let batch: string[] = [];
    let size = 0;
    let done = 0;
    const send = async () => {
      const counts = await s.run(batch);
      const bad = counts.findIndex((n) => n !== 1);
      if (bad >= 0 || counts.length !== batch.length) throw new Error(`A statement matched ${counts[bad] ?? 'no'} rows instead of 1, so nothing was done.`);
      progress((done += batch.length));
      batch = [];
      size = 0;
    };
    for (const x of now.steps) {
      if (batch.length && (batch.length >= 200 || size + x.sql.length > 1_000_000)) await send();
      batch.push(x.sql);
      size += x.sql.length;
    }
    if (batch.length) await send();
  });
}

/** The same as a script for the editor. */
export const scriptOf = (p: Plan, pg: boolean, at: string) =>
  [`-- Undo, made ${at} from the rows as they were then. Look at it before you run it.`, ...(p.before ? [p.before] : []), pg ? 'BEGIN;' : 'START TRANSACTION;', ...p.steps.map((s) => s.sql), 'COMMIT;', ...(p.after ? [p.after] : [])].join('\n') + '\n';
