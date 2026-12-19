import { ReadLog, logFiles, startOf } from './binlogRead';
import { sizeText, when } from './changes';
import type { Driver } from './drivers';
import type { DbType } from './types';

/** What a server writes down about changes: the binary log of MySQL and MariaDB, or the WAL of PostgreSQL. */

export interface Fact {
  name: string;
  value: string;
  /** shown in red or green */
  state?: 'good' | 'bad';
  about?: string;
}
export interface LogStatus {
  facts: Fact[];
  /** things to do something about */
  advice: string[];
  /** lines for the configuration file, when something can only be set there */
  config?: string;
}
export interface BinlogStatus extends LogStatus {
  on: boolean;
  files: { name: string; size: number }[];
  rowFormat: boolean;
  /** 0: never deleted */
  keepDays: number;
  readers: number;
}

const str = (s: string) => "'" + s.replace(/\\/g, '\\\\').replace(/'/g, "''") + "'";

/** MySQL 8 can keep a setting after a restart; MariaDB and older servers need the configuration file for that. */
interface Server { maria: boolean; persist: boolean; vars: Record<string, string> }
async function serverOf(driver: Driver): Promise<Server> {
  const r = await driver.query(
    `SHOW GLOBAL VARIABLES WHERE Variable_name IN ('version', 'log_bin', 'binlog_format', 'binlog_row_image', 'binlog_row_value_options', 'binlog_expire_logs_seconds', 'expire_logs_days', 'binlog_expire_logs_auto_purge', 'max_binlog_size', 'log_bin_basename', 'server_id')`,
  );
  const vars = Object.fromEntries(r.rows.map((x) => [String(x.Variable_name).toLowerCase(), String(x.Value)]));
  const maria = /mariadb/i.test(vars.version ?? '');
  return { maria, persist: !maria && parseInt(vars.version, 10) >= 8, vars };
}

export async function binlogStatus(driver: Driver, read?: ReadLog): Promise<BinlogStatus> {
  const s = await serverOf(driver);
  const v = s.vars;
  const on = v.log_bin === 'ON';
  const facts: Fact[] = [{ name: 'Binary log', value: on ? 'On' : 'Off', state: on ? 'good' : 'bad' }];
  const advice: string[] = [];
  const seconds = Number(v.binlog_expire_logs_seconds ?? 0) || Number(v.expire_logs_days ?? 0) * 86400;
  const keepDays = v.binlog_expire_logs_auto_purge === 'OFF' ? 0 : seconds / 86400;
  if (!on) {
    advice.push('Changes are not recorded, so they can be neither shown nor undone from a log. The binary log can only be turned on in the configuration file, followed by a restart of the server.');
    const id = Number(v.server_id) || 1;
    return {
      on, files: [], rowFormat: false, keepDays, readers: 0, facts, advice,
      config: `[mysqld]\nserver_id = ${id}\nlog_bin = binlog\nbinlog_format = ROW\nbinlog_row_image = FULL\n${v.binlog_expire_logs_seconds === undefined ? 'expire_logs_days = 7' : 'binlog_expire_logs_seconds = 604800'}\n`,
    };
  }
  const rowFormat = v.binlog_format === 'ROW' && v.binlog_row_image === 'FULL' && !/PARTIAL_JSON/.test(v.binlog_row_value_options ?? '');
  facts.push({ name: 'Format', value: `${v.binlog_format}, row image ${v.binlog_row_image}`, state: rowFormat ? 'good' : 'bad', about: 'ROW and FULL record the values before and after every change.' });
  if (!rowFormat) advice.push('With this format some changes are recorded without their values, so their history is incomplete.');
  facts.push({ name: 'Kept for', value: keepDays ? `${+keepDays.toFixed(2)} day(s)` : 'Never deleted', about: 'The server deletes older files itself, when it starts a new file.' });
  if (!keepDays) advice.push('Old files are never deleted, so the log grows until the disk is full.');

  let files: { name: string; size: number }[] = [];
  try {
    files = await logFiles(driver);
    facts.push({ name: 'Space used', value: `${sizeText(files.reduce((a, f) => a + f.size, 0))} in ${files.length} file(s)` });
  } catch (e) {
    advice.push(`The files cannot be listed: ${(e as Error).message}`);
  }
  if (files.length && read) {
    try {
      const at = await startOf(read, files[0].name);
      facts.push({ name: 'Goes back to', value: when(at) });
    } catch (e) {
      advice.push(`The log cannot be read, so the history of changes is not available for this user. It needs the right REPLICATION SLAVE. The server says: ${(e as Error).message}`);
    }
  }
  // a server can be told to leave databases out
  let place: Record<string, unknown> | undefined;
  for (const q of ['SHOW BINARY LOG STATUS', 'SHOW MASTER STATUS']) {
    try {
      place = (await driver.query(q)).rows[0];
      break;
    } catch { /* the name depends on the version */ }
  }
  if (place?.Binlog_Do_DB) advice.push(`Only these databases are recorded: ${place.Binlog_Do_DB}`);
  if (place?.Binlog_Ignore_DB) advice.push(`These databases are not recorded: ${place.Binlog_Ignore_DB}`);
  const readers = Number((await driver.query("SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST WHERE COMMAND LIKE 'Binlog Dump%'")).rows[0].n);
  facts.push({ name: 'Replicas connected', value: String(readers), about: 'A replica that is not connected now cannot be seen here.' });
  return { on, files, rowFormat, keepDays, readers, facts, advice };
}

/** What a button does: the statements, and what is lost by it. */
export interface Plan {
  title: string;
  sql: string[];
  detail: string;
  /** for the configuration file, where the server forgets the setting at a restart */
  config?: string;
  button: string;
}

/** Nothing on this page may delete a file. The server deletes expired files when a setting changes or a new file begins, so that is refused while there are any. */
async function refuseLoss(driver: Driver, read: ReadLog, days: number) {
  if (!days) return;
  const files = await logFiles(driver);
  if (files.length < 2) return;
  // the first file can go once the second one was begun before the limit
  const age = (Date.now() - (await startOf(read, files[1].name))) / 86400_000;
  if (age >= days) throw new Error(`Nothing was changed: with ${+days.toFixed(2)} day(s) the server would delete old files of the binary log now. Keep them for ${Math.floor(age) + 1} days or more, or 0 to never delete them.`);
}

export async function planKeep(driver: Driver, read: ReadLog, days: number): Promise<Plan> {
  if (!Number.isInteger(days) || days < 0 || days > 3650) throw new Error('Type a whole number of days from 0 to 3650. 0 means that files are never deleted.');
  const s = await serverOf(driver);
  const inSeconds = s.vars.binlog_expire_logs_seconds !== undefined;
  const name = inSeconds ? 'binlog_expire_logs_seconds' : 'expire_logs_days';
  const value = inSeconds ? days * 86400 : days;
  await refuseLoss(driver, read, days);
  const detail = days ? `No file is deleted now. From now on the server itself deletes files once they are older than ${days} day(s).` : 'The server never deletes files of the binary log by itself. The log grows, so watch the free space of the disk.';
  const auto = s.vars.binlog_expire_logs_auto_purge === 'OFF' && days ? [`SET ${s.persist ? 'PERSIST' : 'GLOBAL'} binlog_expire_logs_auto_purge = ON`] : [];
  return {
    title: days ? `Keep the binary log for ${days} day(s)?` : 'Never delete the binary log?',
    sql: [`SET ${s.persist ? 'PERSIST' : 'GLOBAL'} ${name} = ${value}`, ...auto],
    detail, button: 'Apply', config: s.persist ? undefined : `[mysqld]\n${name} = ${value}\n`,
  };
}

export async function planFormat(driver: Driver): Promise<Plan> {
  const s = await serverOf(driver);
  const set = s.persist ? 'SET PERSIST' : 'SET GLOBAL';
  return {
    title: 'Record every change with its values?',
    sql: [`${set} binlog_format = 'ROW'`, `${set} binlog_row_image = 'FULL'`, ...(/PARTIAL_JSON/.test(s.vars.binlog_row_value_options ?? '') ? [`${set} binlog_row_value_options = ''`] : [])],
    detail: 'From now on the log holds the values before and after every change. It can become larger. Programs that are connected now keep the old format until they connect again. What was recorded before does not change.',
    button: 'Apply', config: s.persist ? undefined : "[mysqld]\nbinlog_format = ROW\nbinlog_row_image = FULL\n",
  };
}

export async function planRotate(driver: Driver, read: ReadLog): Promise<Plan> {
  await refuseLoss(driver, read, (await binlogStatus(driver)).keepDays);
  return { title: 'Start a new file of the binary log?', sql: ['FLUSH BINARY LOGS'], button: 'Start New File', detail: 'The server goes on writing in a new file. No file is deleted.' };
}

export interface Slot { name: string; type: string; database: string; active: boolean; kept: number; state: string }
export interface WalStatus extends LogStatus { slots: Slot[] }

export async function walStatus(driver: Driver): Promise<WalStatus> {
  const advice: string[] = [];
  const facts: Fact[] = [];
  const one = async (sql: string) => (await driver.query(sql)).rows;
  const set = Object.fromEntries((await one("SELECT name, setting, unit FROM pg_settings WHERE name IN ('wal_level', 'archive_mode', 'max_wal_size', 'max_slot_wal_keep_size', 'server_version', 'track_commit_timestamp')")).map((r) => [String(r.name), String(r.setting)]));
  facts.push({ name: 'WAL level', value: set.wal_level, state: set.wal_level === 'minimal' ? 'bad' : undefined, about: 'PostgreSQL always writes WAL. The level says how much is in it.' });
  if (set.wal_level === 'minimal') advice.push('With wal_level = minimal neither replicas nor a recovery to a point in time are possible.');
  const archiving = set.archive_mode !== 'off';
  facts.push({ name: 'Archiving', value: archiving ? `On (${set.archive_mode})` : 'Off', state: archiving ? 'good' : undefined, about: 'Only with an archive can a whole server be brought back to a point in time.' });
  if (!archiving) advice.push('WAL files are not archived, so the server can only be brought back to the time of a backup, not to a moment in between.');
  if (archiving) {
    const a = (await one('SELECT archived_count::text AS n, last_archived_wal AS w, extract(epoch FROM last_archived_time) * 1000 AS t, failed_count::text AS f, last_failed_wal AS fw, extract(epoch FROM last_failed_time) * 1000 AS ft FROM pg_stat_archiver'))[0];
    facts.push({ name: 'Last file archived', value: a.t ? `${a.w}, ${when(Number(a.t))}` : 'None yet' });
    const failing = !!a.ft && (!a.t || Number(a.ft) > Number(a.t));
    if (a.ft) facts.push({ name: 'Last failure', value: `${a.fw}, ${when(Number(a.ft))} (${a.f} in all)`, state: failing ? 'bad' : undefined });
    if (failing) advice.push('Archiving fails now. The server keeps every file until it is archived, so the disk fills up. The reason is in the log of the server.');
  }
  try {
    const w = (await one('SELECT COALESCE(SUM(size), 0)::text AS s, COUNT(*)::int AS n FROM pg_ls_waldir()'))[0];
    facts.push({ name: 'Space used', value: `${sizeText(Number(w.s))} in ${w.n} file(s)`, about: `max_wal_size is ${sizeText(Number(set.max_wal_size) * 1048576)}. It can be more while something holds files back.` });
  } catch {
    facts.push({ name: 'Space used', value: 'Not visible for this user', about: 'It needs the role pg_monitor.' });
  }
  const slots = (await one(
    `SELECT slot_name AS n, slot_type AS t, database AS d, active AS a, to_jsonb(s)->>'wal_status' AS st,
       COALESCE(pg_wal_lsn_diff(CASE WHEN pg_is_in_recovery() THEN pg_last_wal_replay_lsn() ELSE pg_current_wal_lsn() END, restart_lsn), 0)::text AS k
     FROM pg_replication_slots s ORDER BY restart_lsn NULLS LAST`,
  )).map((r): Slot => ({ name: String(r.n), type: String(r.t), database: String(r.d ?? ''), active: r.a === true, kept: Math.max(0, Number(r.k)), state: String(r.st ?? '') }));
  const idle = slots.filter((s) => !s.active);
  if (idle.length) {
    advice.push(`${idle.length === 1 ? `The replication slot "${idle[0].name}" is` : `${idle.length} replication slots are`} not in use, but the server keeps WAL for ${idle.length === 1 ? 'it' : 'them'}: ${sizeText(Math.max(...idle.map((s) => s.kept)))} now, and more with every change. If what used it does not come back, its administrator can remove it with pg_drop_replication_slot.`);
  }
  facts.push({ name: 'Replicas connected', value: String((await one('SELECT COUNT(*)::int AS n FROM pg_stat_replication'))[0].n) });
  advice.push('Never delete files in pg_wal by hand: the server may then not start again.');
  return { facts, advice, slots };
}

export const hasLog = (t: DbType) => t === 'mysql' || t === 'mariadb' || t === 'postgres';
