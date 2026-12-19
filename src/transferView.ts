import { once } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import { TextDecoder } from 'util';
import * as vscode from 'vscode';
import { actionLog } from './actionLog';
import { CsvReader, Dialect, csvLine, delimiterOf, jsonRow, jsonValue, parseJsonRows, Piece, ScriptReader, sqlLiteral, Statement } from './dataFormat';
import { Driver } from './drivers';
import { readDump } from './schemaDump';
import { Conflict, Transfer, TransferColumn } from './transfer';
import { OracleTransfer } from './transferMore';
import { ConnectionConfig, nameOf } from './types';

const MAX_WHOLE = 100 * 1024 * 1024;

class Stopped extends Error {
  constructor() {
    super('Stopped by you.');
  }
}

type Progress = (text: string) => void;
type Write = (text: string) => Promise<void>;
type Batch = { columns: string[]; rows: unknown[][] };

const mb = (n: number) => (n < 1048576 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1048576).toFixed(1)} MB`);

/** Show progress with a Cancel button, log the result, and tell the user. */
export async function work(title: string, job: (progress: Progress, token: vscode.CancellationToken) => Promise<string>): Promise<boolean> {
  const t0 = Date.now();
  try {
    const done = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true }, (p, token) =>
      job((message) => p.report({ message }), token));
    actionLog.log(title, done, Date.now() - t0);
    void vscode.window.showInformationMessage(done);
    return true;
  } catch (e) {
    const text = actionLog.mask((e as Error).message);
    actionLog.log(title, text, Date.now() - t0, false);
    void vscode.window.showErrorMessage(text);
    return false;
  }
}

/** Write next to the chosen file and rename at the end, so a failed export never leaves half a file or destroys an old one. */
export async function toFile(target: string, body: (write: Write) => Promise<void>) {
  const part = `${target}.part`;
  const out = fs.createWriteStream(part, { encoding: 'utf8' });
  let failed: Error | undefined;
  out.on('error', (e) => (failed = e));
  try {
    await body(async (text) => {
      if (failed) throw failed;
      if (!out.write(text)) await Promise.race([once(out, 'drain'), once(out, 'close')]);
    });
    out.end();
    if (!out.closed) await once(out, 'close');
    if (failed) throw failed;
    await fs.promises.rename(part, target);
  } catch (e) {
    out.destroy();
    await fs.promises.rm(part, { force: true }).catch(() => undefined);
    throw new Error(`Nothing was exported. ${(failed ?? (e as Error)).message}`);
  }
}

type Format = 'csv' | 'excel' | 'json' | 'sql';

async function askFormat(sql: boolean): Promise<Format | undefined> {
  const items: (vscode.QuickPickItem & { format: Format })[] = [
    { label: 'CSV', description: 'for other programs and for importing here', format: 'csv' },
    { label: 'CSV for Excel', description: 'Excel reads Thai and other languages correctly', format: 'excel' },
    { label: 'JSON', description: 'a list of objects', format: 'json' },
    ...(sql ? [{ label: 'SQL', description: 'INSERT statements', format: 'sql' as const }] : []),
  ];
  return (await vscode.window.showQuickPick(items, { placeHolder: 'File format' }))?.format;
}

export async function askTarget(name: string, ext: string) {
  const uri = await vscode.window.showSaveDialog({ saveLabel: 'Export', filters: { [ext.toUpperCase()]: [ext] }, defaultUri: vscode.Uri.file(`${name.replace(/[^\p{L}\p{N}\p{M}_.-]/gu, '_')}.${ext}`) });
  return uri?.fsPath;
}

const MY_HEAD = `SET NAMES utf8mb4;
SET @OLD_TIME_ZONE = @@TIME_ZONE, TIME_ZONE = '+00:00';
SET @OLD_SQL_MODE = @@SQL_MODE, SQL_MODE = 'NO_AUTO_VALUE_ON_ZERO';
SET @OLD_FOREIGN_KEY_CHECKS = @@FOREIGN_KEY_CHECKS, FOREIGN_KEY_CHECKS = 0;
`;
const MY_END = `
SET FOREIGN_KEY_CHECKS = @OLD_FOREIGN_KEY_CHECKS;
SET SQL_MODE = @OLD_SQL_MODE;
SET TIME_ZONE = @OLD_TIME_ZONE;
`;
const PG_HEAD = "SET client_encoding = 'UTF8';\nSET standard_conforming_strings = on;\nSET check_function_bodies = false;\nSET search_path = '';\nSET timezone = 'UTC';\n";
const HEAD: Record<Dialect, string> = { mysql: MY_HEAD, postgres: PG_HEAD, mssql: 'SET ANSI_NULLS ON;\nSET QUOTED_IDENTIFIER ON;\nSET XACT_ABORT ON;\n', oracle: OracleTransfer.FORMATS.map((f) => f + ';\n').join('') };
const END: Record<Dialect, string> = { mysql: MY_END, postgres: '', mssql: '', oracle: 'COMMIT;\n' };

async function writeRows(batches: AsyncIterable<Batch> | Iterable<Batch>, format: Format, d: Dialect, insertInto: string, write: Write, count: (n: number) => void): Promise<number> {
  let n = 0;
  let open = 0; // size of the INSERT that is being written
  let inside = 0;
  const most = d === 'oracle' ? 1 : d === 'mssql' ? 1000 : Infinity;
  if (format === 'json') await write('[');
  for await (const { columns, rows } of batches) {
    if (n === 0 && (format === 'csv' || format === 'excel')) await write((format === 'excel' ? '\ufeff' : '') + csvLine(columns, d));
    let text = '';
    for (const r of rows) {
      if (format === 'json') text += (n ? ',\n' : '\n') + jsonRow(columns, r, d);
      else if (format === 'sql') {
        const v = `(${r.map((x) => sqlLiteral(x, d)).join(', ')})`;
        if (open && (open + v.length > 500_000 || inside >= most)) {
          text += ';\n';
          open = 0;
          inside = 0;
        }
        text += (open ? ',\n' : insertInto) + v;
        open += v.length;
        inside++;
      } else text += csvLine(r, d);
      n++;
    }
    await write(text);
    count(n);
  }
  if (format === 'json') await write('\n]\n');
  if (open) await write(';\n');
  return n;
}

const q = (d: Dialect, n: string) => (d === 'mysql' ? '`' + n.replace(/`/g, '``') + '`' : d === 'mssql' ? '[' + n.replace(/]/g, ']]') + ']' : '"' + n.replace(/"/g, '""') + '"');

const selectList = (t: Transfer, cols: TransferColumn[]) => cols.map((c) => { const e = t.expr(c); const n = q(t.dialect, c.name); return e === n ? n : `${e} AS ${n}`; }).join(', ');

/** INSERT statements for one table, without the columns the server computes. */
async function writeTableSql(t: Transfer, quoted: string, target: string, db: string, table: string, rest: string, write: Write, count: (n: number) => void) {
  const info = await t.table(quoted, db, table);
  const cols = info.columns.filter((c) => !c.generated);
  const list = cols.map((c) => q(t.dialect, c.name)).join(', ');
  const identity = t.dialect === 'mssql' && cols.some((c) => c.always);
  if (identity) await write(`SET IDENTITY_INSERT ${target} ON;\n`);
  const n = await writeRows(t.read(`SELECT ${selectList(t, cols)} ${rest}`), 'sql', t.dialect, `INSERT INTO ${target} (${list})${t.dialect === 'postgres' && cols.some((c) => c.always) ? ' OVERRIDING SYSTEM VALUE' : ''} VALUES\n`, write, count);
  if (identity) await write(`SET IDENTITY_INSERT ${target} OFF;\n`);
  for (const c of cols) if (c.sequence) await write(`SELECT pg_catalog.setval(${sqlLiteral(c.sequence, 'postgres')}, (SELECT max(${q('postgres', c.name)}) FROM ${target}));\n`);
  return n;
}

async function session<T>(driver: Driver, db: string, token: vscode.CancellationToken | undefined, use: (t: Transfer) => Promise<T>): Promise<T> {
  const t = await driver.transfer!(db);
  const stop = token?.onCancellationRequested(() => void t.cancel().catch(() => undefined));
  try {
    return await use(t);
  } catch (e) {
    // a message that already says what was saved is kept
    if (token?.isCancellationRequested && !(e as Error).message.includes(new Stopped().message)) throw new Stopped();
    throw e;
  } finally {
    stop?.dispose();
    await t.close();
  }
}

export const check = (token: vscode.CancellationToken) => {
  if (token.isCancellationRequested) throw new Stopped();
};

const STAR = /^\s*SELECT\s+\*\s+/i;

export interface ExportSource {
  cfg: ConnectionConfig;
  driver: Driver;
  db: string;
  table: string;
  /** SELECT * FROM table …; the whole table when missing */
  sql?: string;
}

export async function exportTable(s: ExportSource) {
  const name = s.driver.displayName(s.table);
  const format = await askFormat(true);
  if (!format) return;
  const file = await askTarget(name, format === 'excel' ? 'csv' : format);
  if (!file) return;
  const quoted = s.driver.quoteTable(s.table, s.db);
  const sql = s.sql ?? `SELECT * FROM ${quoted}`;
  await work(`Export ${name}`, async (progress, token) => {
    let n = 0;
    await toFile(file, (write) => session(s.driver, s.db, token, async (t) => {
      const count = (x: number) => { check(token); progress(`${x} row(s)`); };
      await t.beginRead(format === 'sql');
      if (format === 'sql') {
        // no database name in the file, so it can be loaded into another one
        const target = t.dialect === 'oracle' ? q('oracle', s.table) : t.dialect === 'mysql' ? q('mysql', s.table) : t.dialect === 'mssql' ? s.driver.quoteTable(s.table) : quoted;
        await write(HEAD[t.dialect]);
        n = await writeTableSql(t, quoted, target, s.db, s.table, sql.replace(STAR, ''), write, count);
        await write(END[t.dialect]);
      } else n = await writeRows(t.read(`SELECT ${selectList(t, (await t.table(quoted, s.db, s.table)).columns)} ${sql.replace(STAR, '')}`), format, t.dialect, '', write, count);
    }));
    return `${n} row(s) exported from "${name}" to ${path.basename(file)}.`;
  });
}

/** Export rows that are already on the screen (any database). */
export async function exportShown(name: string, columns: string[], rows: Record<string, unknown>[], dialect: Dialect) {
  const format = await askFormat(false);
  const file = format && (await askTarget(name, format === 'json' ? 'json' : 'csv'));
  if (!format || !file) return;
  await work(`Export ${name}`, async () => {
    await toFile(file, async (write) => void (await writeRows([{ columns, rows: rows.map((r) => columns.map((c) => r[c])) }], format, dialect, '', write, () => undefined)));
    return `${rows.length} row(s) exported to ${path.basename(file)}.`;
  });
}

/** One database as an SQL file that creates it again. */
export async function exportDatabase(driver: Driver, db: string) {
  const what = await vscode.window.showQuickPick(
    [
      { label: 'Structure and data', structure: true, data: true },
      { label: 'Structure only', structure: true, data: false },
      { label: 'Data only', structure: false, data: true },
    ],
    { placeHolder: `Export "${db}" as SQL` },
  );
  const file = what && (await askTarget(db, 'sql'));
  if (!what || !file) return;
  await work(`Export ${db}`, async (progress, token) => {
    let total = 0;
    let done = '';
    await toFile(file, (write) => session(driver, db, token, async (t) => {
      progress('Reading the structure…');
      await t.enter(db);
      await t.beginRead(true);
      const dump = await readDump(t, db);
      await write(`-- DB Connect export. Not included: ${dump.missing}.\n${HEAD[t.dialect]}\n`);
      if (what.structure) for (const x of dump.before) await write(x + '\n');
      if (what.data) {
        for (const x of dump.tables) {
          check(token);
          progress(x.name);
          total += await writeTableSql(t, x.quoted, x.target, db, x.table, `FROM ${x.quoted}`, write, (n) => { check(token); progress(`${x.name}: ${n} row(s)`); });
          await write('\n');
        }
      }
      if (what.structure) for (const x of dump.after) await write(x + '\n');
      await write(END[t.dialect]);
      done = `${dump.tables.length} table(s)${what.structure ? `, ${dump.objects} view(s), function(s) and other objects` : ''}${what.data ? `, ${total} row(s)` : ''}. Not included: ${dump.missing}.`;
    }));
    return `"${db}" exported to ${path.basename(file)}: ${done}`;
  });
}

async function* textOfFile(file: string): AsyncGenerator<string> {
  const dec = new TextDecoder('utf-8', { fatal: true });
  try {
    for await (const chunk of fs.createReadStream(file, { highWaterMark: 1024 * 1024 })) yield dec.decode(chunk as Buffer, { stream: true });
    yield dec.decode();
  } catch (e) {
    if ((e as { code?: string }).code === 'ERR_ENCODING_INVALID_ENCODED_DATA') throw new Error('The file is not UTF-8 text. In Excel, save it as "CSV UTF-8".');
    throw e;
  }
}

export async function readWhole(file: string) {
  if ((await fs.promises.stat(file)).size > MAX_WHOLE) throw new Error(`The file is larger than ${mb(MAX_WHOLE)}. Split it first.`);
  let text = '';
  for await (const t of textOfFile(file)) text += t;
  return text;
}

async function* csvRows(file: string): AsyncGenerator<(string | null)[]> {
  let reader: CsvReader | undefined;
  let head = '';
  for await (const t of textOfFile(file)) {
    if (reader) {
      yield* reader.push(t);
      continue;
    }
    head += t;
    if (!/[\r\n]/.test(head) && head.length < 1_000_000) continue;
    reader = new CsvReader(delimiterOf(head));
    yield* reader.push(head);
  }
  if (!reader) {
    reader = new CsvReader(delimiterOf(head));
    yield* reader.push(head);
  }
  yield* reader.end();
}

export const pickFile = async (label: string, ext: string[]) =>
  (await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: 'Import', title: label, filters: { [ext.join(', ').toUpperCase()]: ext } }))?.[0]?.fsPath;

/** Returns true when rows were written. */
export async function importTable(cfg: ConnectionConfig, driver: Driver, db: string, table: string): Promise<boolean> {
  const name = driver.displayName(table);
  const file = await pickFile(`Import into ${name}`, ['csv', 'tsv', 'txt', 'json']);
  if (!file) return false;
  const quoted = driver.quoteTable(table, db);
  const isJson = /\.json$/i.test(file);
  let info;
  let header: string[] = [];
  let sample: unknown[][] = [];
  let json: Record<string, unknown>[] = [];
  try {
    info = await session(driver, db, undefined, async (t) => ({ ...(await t.table(quoted, db, table)), conflicts: t.conflicts, oracle: t.dialect === 'oracle' }));
    if (info.view) throw new Error('Rows cannot be imported into a view.');
    if (!info.transactional) throw new Error('The engine of this table cannot undo a failed import, so nothing is imported. InnoDB tables work.');
    if (isJson) {
      json = parseJsonRows(await readWhole(file));
      header = [...new Set(json.flatMap((r) => Object.keys(r)))];
      sample = json.slice(0, 3).map((r) => header.map((h) => r[h]));
    } else {
      for await (const r of csvRows(file)) {
        if (!header.length) header = r.map((h) => (h ?? '').trim());
        else if (sample.push(r) >= 3) break;
      }
    }
    if (!sample.length) throw new Error('The file has no rows.');
  } catch (e) {
    void vscode.window.showErrorMessage(`Nothing was imported. ${actionLog.mask((e as Error).message)}`);
    return false;
  }
  // Oracle never takes numbers for a GENERATED ALWAYS column
  const columns = info.columns.map((c) => (info.oracle && c.always ? { ...c, generated: true } : c));
  const map: { from: number; col: TransferColumn }[] = [];
  const ignored: string[] = [];
  header.forEach((h, from) => {
    const col = columns.find((c) => c.name === h) ?? columns.find((c) => c.name.toLowerCase() === h.toLowerCase());
    if (col && !col.generated && !map.some((m) => m.col === col)) map.push({ from, col });
    else ignored.push(h || `(column ${from + 1})`);
  });
  if (!map.length) {
    void vscode.window.showErrorMessage(`Nothing was imported. No column name in the file matches "${name}". The first line of a CSV file must hold the column names.`);
    return false;
  }
  const keys = columns.filter((c) => c.key).map((c) => c.name);
  const hasKeys = info.conflicts && keys.length > 0 && keys.every((k) => map.some((m) => m.col.name === k));
  let conflict: Conflict = 'stop';
  if (hasKeys) {
    const pick = await vscode.window.showQuickPick(
      [
        { label: 'Stop', description: 'import nothing if a row already exists', conflict: 'stop' as const },
        { label: 'Skip', description: 'keep the rows that already exist', conflict: 'skip' as const },
        { label: 'Update', description: 'replace the values of rows that already exist', conflict: 'update' as const },
      ],
      { placeHolder: `What should happen when a row with the same key already exists in "${name}"?` },
    );
    if (!pick) return false;
    conflict = pick.conflict;
  }
  const missing = columns.filter((c) => !c.generated && !map.some((m) => m.col === c)).map((c) => c.name);
  const preview = sample.map((r) => map.map((m) => { const v = jsonValue(r[m.from], m.col.type); return v === null || v === undefined ? 'NULL' : String(v).slice(0, 30); }).join(' | ')).join('\n');
  const detail = [
    `File: ${path.basename(file)} (${mb((await fs.promises.stat(file)).size)})`,
    `Columns: ${map.map((m) => m.col.name).join(', ')}`,
    ignored.length ? `Ignored in the file: ${ignored.join(', ')}` : '',
    missing.length ? `Not in the file (default value): ${missing.join(', ')}` : '',
    conflict === 'update' ? 'Existing rows will be changed.' : conflict === 'skip' ? 'Existing rows will be kept.' : '',
    `\nFirst rows:\n${preview}`,
    '\nAll rows are imported together. If one fails, nothing is imported.',
  ].filter(Boolean).join('\n');
  if ((await vscode.window.showWarningMessage(`Import into "${name}" on ${nameOf(cfg)}?`, { modal: true, detail }, 'Import')) !== 'Import') return false;

  return work(`Import into ${name}`, (progress, token) => session(driver, db, token, async (t) => {
    const cols = map.map((m) => m.col);
    const most = t.maxRows(cols.length);
    let batch: unknown[][] = [];
    let size = 0;
    let n = 0;
    let committing = false;
    const flush = async () => {
      if (!batch.length) return;
      check(token);
      try {
        await t.insert(quoted, cols, batch, conflict, keys);
      } catch (e) {
        throw new Error(`Rows ${n - batch.length + 1} to ${n} of the file: ${(e as Error).message}`);
      }
      progress(`${n} row(s)`);
      batch = [];
      size = 0;
    };
    const add = async (row: unknown[]) => {
      const width = row.reduce<number>((a, v) => a + (typeof v === 'string' ? v.length : 8), 0);
      if (batch.length >= most || size + width > 1_000_000) await flush();
      batch.push(row);
      size += width;
      n++;
    };
    try {
      await t.beginWrite();
      if (isJson) for (const r of json) await add(map.map((m) => jsonValue(r[header[m.from]], m.col.type)));
      else {
        let first = true;
        for await (const r of csvRows(file)) {
          if (first) {
            first = false;
            continue;
          }
          if (r.length === 1 && r[0] === null && header.length > 1) continue; // an empty line
          if (r.length !== header.length) throw new Error(`Row ${n + 1} has ${r.length} cells, but the first line has ${header.length}.`);
          await add(map.map((m) => r[m.from]));
        }
      }
      await flush();
      check(token);
      committing = true;
      await t.commit();
    } catch (e) {
      if (committing) throw new Error(`It is not known whether the import was saved. Check the table before you try again. ${(e as Error).message}`);
      await t.rollback().catch(() => undefined);
      throw new Error(`Nothing was imported. ${token.isCancellationRequested ? new Stopped().message : (e as Error).message}`);
    }
    await t.afterImport(quoted, cols).catch((e) => actionLog.log(`Number sequence of ${name}`, (e as Error).message, 0, false));
    return conflict === 'stop' ? `${n} row(s) imported into "${name}".` : `${n} row(s) read into "${name}". Rows that already existed were ${conflict === 'skip' ? 'kept' : 'updated'}.`;
  }));
}

/** Run an SQL file. Returns true when it ran to the end or may have changed something. */
export async function importSql(cfg: ConnectionConfig, driver: Driver, db: string, split: (sql: string, fresh: boolean) => Piece[]): Promise<boolean> {
  const file = await pickFile(`Run an SQL file on ${db}`, ['sql']);
  if (!file) return false;
  const pg = cfg.type === 'postgres';
  // the file is read in parts, twice: first to show what it does, then to run it
  async function* statements(read: (bytes: number) => void): AsyncGenerator<Statement> {
    const reader = new ScriptReader(split, cfg.type === 'mysql' || cfg.type === 'mariadb');
    for await (const t of textOfFile(file!)) {
      read(Buffer.byteLength(t));
      yield* reader.push(t);
    }
    yield* reader.end();
  }
  let stat: fs.Stats;
  let total = 0;
  let ownTx = false;
  const danger = { count: 0, first: [] as string[] };
  const other = { count: 0, first: [] as string[] };
  const note = (to: typeof danger, s: string) => {
    if (to.count++ < 5) to.first.push('  ' + s.slice(0, 100).replace(/\s+/g, ' '));
  };
  try {
    stat = await fs.promises.stat(file);
    const read = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Reading ${path.basename(file)}`, cancellable: true }, async (p, token) => {
      let bytes = 0;
      for await (const { sql } of statements((n) => { bytes += n; p.report({ message: `${mb(bytes)} of ${mb(stat.size)}` }); })) {
        if (token.isCancellationRequested) return false;
        if (pg && (/^COPY\s[^;]+\sFROM\s+stdin/i.test(sql.slice(0, 10_000)) || sql.startsWith('\\'))) {
          throw new Error('This file needs the psql program. Make it with "pg_dump --inserts" and remove the lines that start with a backslash, or load it with psql.');
        }
        total++;
        const s = sql.slice(0, 200).replace(/^\/\*!\d*\s*/, '');
        if (/^(DROP|TRUNCATE|DELETE|UPDATE|ALTER)\b/i.test(s)) note(danger, s);
        if (/^(USE|(CREATE|DROP|ALTER)\s+(DATABASE|SCHEMA|USER|LOGIN))\b/i.test(s)) note(other, s);
        if (/^(BEGIN|START\s+TRANSACTION|COMMIT|END|ROLLBACK|ABORT|PREPARE\s+TRANSACTION)\b/i.test(s)) ownTx = true;
      }
      return !token.isCancellationRequested;
    });
    if (!read) return false;
    if (!total) throw new Error('The file has no statements.');
  } catch (e) {
    void vscode.window.showErrorMessage(`Nothing was run. ${actionLog.mask((e as Error).message)}`);
    return false;
  }
  const atOnce = pg && !ownTx;
  const detail = [
    `File: ${path.basename(file)} (${mb(stat.size)}), ${total} statement(s)`,
    danger.count ? `${danger.count} statement(s) change or delete what is there now, for example:\n${danger.first.join('\n')}` : '',
    other.count ? `WARNING: the file names databases or schemas itself, so it can change more than "${db}":\n${other.first.join('\n')}` : '',
    atOnce ? 'If one statement fails, nothing is saved.' : 'If one statement fails, the ones before it stay saved. This cannot be undone.',
  ].filter(Boolean).join('\n\n');
  if ((await vscode.window.showWarningMessage(`Run this file on "${db}" (${nameOf(cfg)})?`, { modal: true, detail }, 'Run')) !== 'Run') return false;
  await work(`Run ${path.basename(file)} on ${db}`, (progress, token) => session(driver, db, token, async (t) => {
    const now = await fs.promises.stat(file);
    if (now.size !== stat.size || now.mtimeMs !== stat.mtimeMs) throw new Error('Nothing was run. The file changed after it was read. Import it again.');
    let at = 0;
    let line = 1;
    let shown = 0;
    try {
      await t.enter(db);
      // a single statement needs no transaction, and some (VACUUM) refuse one
      await t.script(statements(() => check(token)), atOnce && total > 1, (i, l) => {
        check(token);
        at = i;
        line = l;
        if (Date.now() - shown < 200) return;
        shown = Date.now();
        progress(`${i} of ${total} statements`);
      });
    } catch (e) {
      const why = token.isCancellationRequested ? new Stopped().message : (e as Error).message;
      if (atOnce) throw new Error(`Nothing was saved. ${why}`);
      throw new Error(pg ? `The file stopped. Parts it committed itself stay saved. ${why}` : `Stopped at statement ${at + 1} of ${total}, after line ${line}. The ${at} before it stay saved. ${why}`);
    }
    return `${total} statement(s) of ${path.basename(file)} ran on "${db}".`;
  }));
  return true;
}
