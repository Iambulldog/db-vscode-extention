import { BinlogEvent, ColumnShape, EventHeader, KnownColumn, TableMap, parseEvent } from './binlogEvents';
import { Change, HistoryPage, HistoryQuery, wanted, when } from './changes';
import type { Driver } from './drivers';

export interface LogPlace {
  file: string;
  pos: number;
}

/** Gives every event to `on` until it answers false or the log ends. */
export type ReadLog = (from: LogPlace, on: (event: Buffer) => boolean, signal?: AbortSignal) => Promise<'end' | 'stopped'>;

const str = (s: string) => "'" + s.replace(/\\/g, '\\\\').replace(/'/g, "''") + "'";

/** One answer reads at most this much, so a wrong time range does not pull the whole log over the network. */
const MAX_BYTES = 256 * 1048576;

export async function logFiles(driver: Driver): Promise<{ name: string; size: number }[]> {
  return (await driver.query('SHOW BINARY LOGS')).rows.map((r) => ({ name: String(r.Log_name), size: Number(r.File_size) }));
}

/** When a file was begun, in milliseconds. */
export async function startOf(read: ReadLog, file: string, signal?: AbortSignal): Promise<number> {
  let at = 0;
  await read({ file, pos: 4 }, (b) => {
    at = b.readUInt32LE(0);
    return !at; // the first event only names the file and has no time
  }, signal);
  return at * 1000;
}

const KINDS: [RegExp, number[]][] = [
  [/^tinyint|^bool/i, [1]], [/^smallint/i, [2]], [/^mediumint/i, [9]], [/^int|^integer/i, [3]], [/^bigint/i, [8]], [/^float/i, [4]], [/^double|^real/i, [5]], [/^decimal|^numeric/i, [246]],
  [/^year/i, [13]], [/^date$/i, [10, 14]], [/^time(\(|$)/i, [11, 19]], [/^datetime/i, [12, 18]], [/^timestamp/i, [7, 17]], [/^bit/i, [16]], [/^enum/i, [247]], [/^set/i, [248]],
  [/^varchar|^varbinary/i, [15]], [/^char|^binary|^uuid|^inet/i, [254, 253]], [/^json/i, [245, 252]], [/text|blob/i, [249, 250, 251, 252]], [/^vector/i, [242, 252]],
];
const fits = (c: ColumnShape, k: KnownColumn) => {
  const want = KINDS.find(([re]) => re.test(k.type))?.[1] ?? [255];
  return want.includes(c.type);
};

/** Names of the columns of a row event, and whether they are certain. */
function match(map: TableMap, known: KnownColumn[] | undefined): { columns: KnownColumn[] | undefined; names: string[]; sure: boolean } {
  const n = map.columns.length;
  if (map.columns.every((c) => c.name)) {
    const by = new Map((known ?? []).map((k) => [k.name, k]));
    const columns = map.columns.map((c) => by.get(c.name!));
    const all = columns.every((k, i) => k && fits(map.columns[i], k));
    return { columns: all ? (columns as KnownColumn[]) : undefined, names: map.columns.map((c) => c.name!), sure: all };
  }
  if (known?.length === n && map.columns.every((c, i) => fits(c, known[i]))) return { columns: known, names: known.map((k) => k.name), sure: true };
  return { columns: undefined, names: map.columns.map((_c, i) => `column ${i + 1}`), sure: false };
}

async function knownColumns(driver: Driver, db: string, table?: string) {
  const out = new Map<string, KnownColumn[]>();
  const r = await driver.query(
    `SELECT TABLE_NAME AS t, COLUMN_NAME AS c, COLUMN_TYPE AS y, CHARACTER_SET_NAME AS s, COLUMN_KEY AS k FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ${str(db)}${table ? ` AND TABLE_NAME = ${str(table)}` : ''} ORDER BY TABLE_NAME, ORDINAL_POSITION`,
  );
  for (const x of r.rows) {
    const t = String(x.t);
    if (!out.has(t)) out.set(t, []);
    out.get(t)!.push({ name: String(x.c), type: String(x.y), charset: x.s as string | null, key: x.k === 'PRI' });
  }
  return out;
}

const word = (s: string) => new RegExp(`(^|[^\\w$])${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w$])`, 'i');

/** file, position of the beginning of a transaction, and how many of its changes were already given */
const toNext = (p: LogPlace, skip: number) => JSON.stringify([p.file, p.pos, skip]);

export async function readBinlog(driver: Driver, read: ReadLog, q: HistoryQuery, progress: (text: string) => void, signal?: AbortSignal): Promise<HistoryPage> {
  const notes: string[] = [];
  const set = Object.fromEntries((await driver.query("SHOW GLOBAL VARIABLES WHERE Variable_name IN ('log_bin', 'binlog_format', 'binlog_row_image')")).rows.map((r) => [String(r.Variable_name), String(r.Value)]));
  if (set.log_bin !== 'ON') throw new Error('The binary log of this server is off, so changes are not recorded. Right-click the connection and choose "Binary Log / WAL" to see how it is turned on.');
  if (set.binlog_format !== 'ROW' || set.binlog_row_image !== 'FULL') notes.push(`The server records with ${set.binlog_format} and row image ${set.binlog_row_image}, so some values may be missing. Right-click the connection and choose "Binary Log / WAL" to change that.`);
  const files = await logFiles(driver);
  if (!files.length) throw new Error('This server has no binary log files.');
  const known = await knownColumns(driver, q.db, q.table);
  let place: LogPlace;
  let skip = 0;
  if (q.next) {
    const [file, pos, n] = JSON.parse(q.next) as [string, number, number];
    if (!files.some((f) => f.name === file)) throw new Error('This part of the binary log was deleted in the meantime. Search again.');
    place = { file, pos };
    skip = n;
  } else {
    progress('Looking for the right file…');
    // the last file that was begun before the time asked for; times are whole seconds, so the same second is not enough
    let low = 0;
    let high = files.length - 1;
    const first = await startOf(read, files[0].name, signal);
    if (first > q.from) notes.push(`The oldest binary log begins at ${when(first)}. What happened before it cannot be shown.`);
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if ((await startOf(read, files[mid].name, signal)) < q.from) low = mid;
      else high = mid - 1;
    }
    place = { file: files[low].name, pos: 4 };
  }

  const maps = new Map<string, TableMap>();
  const changes: Change[] = [];
  const mentions = q.table ? word(q.table) : undefined;
  let begin = { ...place };
  let inTx = 0;
  let tx = '';
  let thread = 0;
  let sql: string | undefined;
  let bytes = 0;
  let next: string | undefined;
  let unsure = false;
  let moment = false;
  let unreadable: string | undefined;
  let shown = 0;
  let file = place.file;

  /** false: enough */
  const add = (c: Omit<Change, 'id' | 'tx' | 'by' | 'at' | 'db'>, h: EventHeader): boolean => {
    inTx++;
    const by = thread ? `session ${thread}` : undefined;
    if (inTx <= skip || !wanted(q, { ...c, by })) return true;
    if (changes.length >= q.limit) {
      next = toNext(begin, inTx - 1);
      return false;
    }
    changes.push({ ...c, id: `${begin.file}:${begin.pos}:${inTx}`, tx: tx || `${begin.file}:${begin.pos}`, by, at: h.at * 1000, db: q.db, sql: c.sql ?? sql });
    return true;
  };
  const ended = (end: number) => {
    if (end) begin = { file, pos: end };
    inTx = skip = thread = 0;
    tx = '';
    sql = undefined;
  };

  const take = (h: EventHeader, e: BinlogEvent, end: number): boolean => {
    if (h.at * 1000 > q.to && h.at) return false;
    const inRange = h.at * 1000 >= q.from;
    switch (e.kind) {
      case 'gtid': tx = e.gtid; return true;
      case 'sql': sql = e.sql; return true;
      case 'commit': ended(end); return true;
      case 'unreadable': if (inRange) unreadable = e.why; return true;
      case 'inner': {
        for (const x of e.events) if (!take({ ...x.header, at: x.header.at || h.at }, x.event, 0)) return false;
        ended(end);
        return true;
      }
      case 'query': {
        const s = e.sql.trim();
        if (/^(BEGIN|START\s+TRANSACTION|XA\s+START)\b/i.test(s)) {
          thread = e.thread;
          return true;
        }
        if (/^(COMMIT|ROLLBACK|XA)\b/i.test(s) && !/^ROLLBACK\s+TO\b/i.test(s)) {
          ended(end);
          return true;
        }
        if (/^(SAVEPOINT|ROLLBACK|RELEASE)\b/i.test(s)) return true;
        thread = e.thread;
        // names only: not what stands in quotes
        const bare = s.replace(/'(?:[^'\\]|\\.|'')*'/g, "''");
        const ours = (e.db === q.db || word(q.db).test(bare)) && (!mentions || mentions.test(bare));
        // a table that is not written in the log as rows; the names come from the text, so this is a guess to be read by a person
        const go = !ours || !inRange || add({ table: q.table ?? '', op: 'statement', columns: [], key: [], sql: s.slice(0, 20_000) }, h);
        // a structure change is its own transaction
        if (go && !/^(INSERT|UPDATE|DELETE|REPLACE|LOAD)\b/i.test(s)) ended(end);
        return go;
      }
      case 'rows': {
        const map = maps.get(e.id);
        if (!map || map.db !== q.db || (q.table && map.table !== q.table) || !inRange) return true;
        const m = match(map, known.get(map.table));
        if (!m.sure) unsure = true;
        if (map.columns.some((c) => c.type === 7 || c.type === 17)) moment = true;
        const key = (m.columns ?? []).flatMap((k, i) => (k.key ? [i] : []));
        for (const row of e.read(m.columns)) {
          if (!add({ table: map.table, op: e.op, columns: m.names, key, before: row.before, after: row.after, unsure: !m.sure || undefined }, h)) return false;
        }
        return true;
      }
      default: return true;
    }
  };

  await read(place, (b) => {
    const { header, event } = parseEvent(b, maps);
    if (event.kind === 'rotate') {
      file = event.file;
      begin = { file, pos: event.pos };
      return true;
    }
    bytes += b.length;
    if (Date.now() - shown > 500) {
      shown = Date.now();
      progress(`Reading ${file}, ${when(header.at * 1000)} · ${changes.length} change(s) found`);
    }
    if (!take(header, event, header.end)) return false;
    if (bytes > MAX_BYTES && !inTx && (begin.file !== place.file || begin.pos !== place.pos)) {
      next = toNext(begin, 0);
      notes.push(`The log was read up to ${when(header.at * 1000)}. Press "Show more" to go on.`);
      return false;
    }
    return true;
  }, signal);
  if (unreadable) notes.push(unreadable);
  if (moment) notes.push('Values of TIMESTAMP columns are shown in UTC.');
  if (unsure) notes.push('The table looked different when some of these changes were made, so their column names are not known.');
  return { changes, next, notes };
}
