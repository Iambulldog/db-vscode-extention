import type { Driver } from './drivers';
import { DbType } from './types';

/** One session on the server. */
export interface Process {
  id: string;
  user: string;
  from: string;
  database: string;
  state: string;
  /** how long it has been in this state */
  seconds: number;
  /** runs nothing now */
  idle: boolean;
  /** age of its open transaction */
  transaction?: number;
  /** ids of the sessions it waits for */
  waitsFor: string[];
  sql: string;
  /** part of the server itself, so it is left alone */
  system: boolean;
  /** tells this session, and this statement, from a later one with the same id */
  session: string;
  run: string;
}

export interface ProcessList {
  list: Process[];
  /** what could not be read, for example without the right to */
  note?: string;
}

export const hasProcesses = (t: DbType) => t === 'mysql' || t === 'mariadb' || t === 'postgres' || t === 'sqlserver';
/** SQL Server can only end a whole session */
export const canStopQuery = (t: DbType) => t !== 'sqlserver';

type Row = Record<string, unknown>;
const text = (v: unknown) => (v === null || v === undefined ? '' : String(v)).trim();
const secs = (v: unknown) => Math.max(0, Math.round(Number(v) || 0));
const low = (r: Row): Row => Object.fromEntries(Object.entries(r).map(([k, v]) => [k.toLowerCase(), v]));

const MY_WAITS = [
  `SELECT r.trx_mysql_thread_id AS w, b.trx_mysql_thread_id AS b FROM performance_schema.data_lock_waits l
   JOIN information_schema.INNODB_TRX r ON r.trx_id = l.REQUESTING_ENGINE_TRANSACTION_ID
   JOIN information_schema.INNODB_TRX b ON b.trx_id = l.BLOCKING_ENGINE_TRANSACTION_ID`,
  // MariaDB and MySQL 5.7
  `SELECT r.trx_mysql_thread_id AS w, b.trx_mysql_thread_id AS b FROM information_schema.INNODB_LOCK_WAITS l
   JOIN information_schema.INNODB_TRX r ON r.trx_id = l.requesting_trx_id JOIN information_schema.INNODB_TRX b ON b.trx_id = l.blocking_trx_id`,
];
/** an ALTER or DROP waits until everyone who uses the table is done */
const MY_TABLE_WAITS = `SELECT DISTINCT pt.PROCESSLIST_ID AS w, gt.PROCESSLIST_ID AS b FROM performance_schema.metadata_locks p
   JOIN performance_schema.metadata_locks g ON g.OBJECT_TYPE = p.OBJECT_TYPE AND g.OBJECT_SCHEMA = p.OBJECT_SCHEMA AND g.OBJECT_NAME = p.OBJECT_NAME
     AND g.LOCK_STATUS = 'GRANTED' AND g.OWNER_THREAD_ID <> p.OWNER_THREAD_ID
   JOIN performance_schema.threads pt ON pt.THREAD_ID = p.OWNER_THREAD_ID JOIN performance_schema.threads gt ON gt.THREAD_ID = g.OWNER_THREAD_ID
   WHERE p.OBJECT_TYPE = 'TABLE' AND p.LOCK_STATUS = 'PENDING' AND p.LOCK_TYPE = 'EXCLUSIVE' AND gt.PROCESSLIST_ID IS NOT NULL`;

const PG = `SELECT pid, usename, COALESCE(client_addr::text, 'local') AS addr, application_name AS app, datname, state, wait_event_type AS we, query,
   EXTRACT(EPOCH FROM clock_timestamp() - CASE WHEN state = 'active' THEN query_start ELSE state_change END) AS secs,
   EXTRACT(EPOCH FROM clock_timestamp() - xact_start) AS xact, array_to_string(pg_blocking_pids(pid), ',') AS waits,
   backend_start::text AS born, query_start::text AS began
   FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()`;

// 1900-01-01 stands for "not yet", and the seconds since then do not fit in a number of SQL Server
const MS = `SELECT s.session_id AS id, s.login_name AS usr, s.host_name AS host, s.program_name AS app, DB_NAME(s.database_id) AS db,
   COALESCE(r.status, s.status) AS st, r.command AS cmd, r.wait_type AS wt, r.blocking_session_id AS b,
   CASE WHEN r.session_id IS NULL THEN DATEDIFF(SECOND, CASE WHEN s.last_request_end_time > '20000101' THEN s.last_request_end_time END, GETDATE()) ELSE r.total_elapsed_time / 1000 END AS secs,
   (SELECT MAX(DATEDIFF(SECOND, CASE WHEN a.transaction_begin_time > '20000101' THEN a.transaction_begin_time END, GETDATE())) FROM sys.dm_tran_session_transactions x JOIN sys.dm_tran_active_transactions a ON a.transaction_id = x.transaction_id WHERE x.session_id = s.session_id) AS xact,
   t.text AS q, CONVERT(varchar(33), s.login_time, 126) AS born, CONVERT(varchar(33), r.start_time, 126) AS began, CASE WHEN r.session_id IS NULL THEN 1 ELSE 0 END AS idle
   FROM sys.dm_exec_sessions s LEFT JOIN sys.dm_exec_requests r ON r.session_id = s.session_id
   OUTER APPLY (SELECT TOP 1 k.most_recent_sql_handle AS h FROM sys.dm_exec_connections k WHERE k.session_id = s.session_id) c
   OUTER APPLY sys.dm_exec_sql_text(COALESCE(r.sql_handle, c.h)) t
   WHERE s.is_user_process = 1 AND s.session_id <> @@SPID`;

export async function listProcesses(driver: Driver, type: DbType): Promise<ProcessList> {
  const ask = async (sql: string) => (await driver.query(sql)).rows.map(low);
  if (type === 'postgres') {
    const rows = await ask(PG);
    const hidden = rows.some((r) => r.state === null || /^<insufficient privilege>$/.test(text(r.query)));
    return {
      note: hidden ? 'Your user may not see what other users run. The role pg_read_all_stats allows it.' : undefined,
      list: rows.map((r) => ({
        id: text(r.pid), user: text(r.usename), from: [text(r.addr), text(r.app)].filter(Boolean).join(' · '), database: text(r.datname),
        state: text(r.state) + (r.we === 'Lock' ? ', waiting for a lock' : ''), seconds: secs(r.secs), idle: !!r.state && r.state !== 'active',
        transaction: r.xact === null ? undefined : secs(r.xact), waitsFor: text(r.waits).split(',').filter((x) => x && x !== '0'), sql: text(r.query), system: false,
        session: text(r.born), run: text(r.began),
      })),
    };
  }
  if (type === 'sqlserver') {
    return {
      list: (await ask(MS)).map((r) => ({
        id: text(r.id), user: text(r.usr), from: [text(r.host), text(r.app)].filter(Boolean).join(' · '), database: text(r.db),
        state: [text(r.st), text(r.cmd), text(r.wt)].filter(Boolean).join(', '), seconds: secs(r.secs), idle: !!r.idle,
        transaction: r.xact === null ? undefined : secs(r.xact), waitsFor: Number(r.b) > 0 ? [text(r.b)] : [], sql: text(r.q), system: false,
        session: text(r.born), run: text(r.began),
      })),
    };
  }
  if (type !== 'mysql' && type !== 'mariadb') throw new Error('The list of sessions is available for MySQL, MariaDB, PostgreSQL and SQL Server.');
  const rows = await ask('SELECT ID, USER, HOST, DB, COMMAND, TIME, STATE, INFO FROM information_schema.PROCESSLIST WHERE ID <> CONNECTION_ID()');
  // these need more rights than the list itself
  const maybe = (sql: string) => ask(sql).catch(() => undefined);
  const trx = await maybe('SELECT trx_mysql_thread_id AS id, TIMESTAMPDIFF(SECOND, trx_started, NOW()) AS s FROM information_schema.INNODB_TRX');
  let waits: Row[] | undefined;
  for (const q of type === 'mariadb' ? [...MY_WAITS].reverse() : MY_WAITS) if ((waits = await maybe(q))) break;
  const tables = await maybe(MY_TABLE_WAITS);
  const ages = new Map((trx ?? []).map((r) => [text(r.id), secs(r.s)]));
  const all = [...(waits ?? []), ...(tables ?? [])];
  return {
    note: trx && waits ? undefined : 'Your user may not see open transactions and who waits for whom. The PROCESS right allows it.',
    list: rows.map((r) => {
      const id = text(r.id);
      const command = text(r.command);
      return {
        id, user: text(r.user), from: text(r.host), database: text(r.db), state: [command, text(r.state)].filter(Boolean).join(', '), seconds: secs(r.time),
        idle: command === 'Sleep', transaction: ages.get(id), waitsFor: [...new Set(all.filter((w) => text(w.w) === id).map((w) => text(w.b)))], sql: text(r.info),
        system: /^(system user|event_scheduler)$/.test(text(r.user)) || /^(Daemon|Binlog Dump)/.test(command),
        session: text(r.user) + text(r.host), run: '',
      };
    }),
  };
}

/** Stop the statement of a session, or end the session, if it is still the one that was shown. */
export async function endProcess(driver: Driver, type: DbType, shown: Process, what: 'stop' | 'end'): Promise<void> {
  if (!/^\d+$/.test(shown.id) || shown.system || (what === 'stop' && !canStopQuery(type))) throw new Error('This cannot be stopped here.');
  const now = (await listProcesses(driver, type)).list.find((p) => p.id === shown.id);
  if (!now || now.session !== shown.session) throw new Error('This session has already ended.');
  if (what === 'stop' && (now.idle || now.run !== shown.run || now.sql !== shown.sql)) throw new Error('This query has already finished, so nothing was stopped.');
  if (type === 'postgres') {
    const r = await driver.query(`SELECT ${what === 'stop' ? 'pg_cancel_backend' : 'pg_terminate_backend'}(${shown.id}) AS ok`);
    if (r.rows[0]?.ok !== true) throw new Error('This session has already ended.');
  } else await driver.query(`KILL ${what === 'stop' ? 'QUERY ' : ''}${shown.id}`);
}
