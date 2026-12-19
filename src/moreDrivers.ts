import * as sql from 'mssql';
import oracledb = require('oracledb');
import { RESP_TYPES, createClient } from 'redis';
import type { Driver, QueryOptions } from './drivers';
import { EditInfo, RowUpdate, sequential, transact, withDeadline } from './batch';
import { displayName, joinName, splitName } from './names';
import { RedisSession } from './redisKeys';
import { MssqlTransfer, OracleTransfer } from './transferMore';
import { ColumnInfo, ConnectionConfig, QueryResult } from './types';

const verify = (c: ConnectionConfig) => c.sslAllowSelfSigned === false;

/* ───────────────────────── SQL Server ───────────────────────── */

const br = (n: string) => '[' + n.replace(/]/g, ']]') + ']';

/** [schema, table]; a table listed without a schema lives in dbo */
const mssqlParts = (t: string): [string, string] => {
  const p = splitName(t);
  return p.length > 1 ? [p[0], p[1]] : ['dbo', p[0]];
};
/** [db].[schema].[table] */
const mssqlFull = (db: string, t: string) => [db, ...mssqlParts(t)].map(br).join('.');
/** column types whose value comes back rounded or cut, so they cannot be matched or saved exactly */
const MSSQL_INEXACT = /^(decimal|numeric|money|smallmoney|float|real)$/i;
const MSSQL_TIME = /^(date|datetime|datetime2|datetimeoffset|smalldatetime|time|timestamp)$/i;

export class MssqlDriver implements Driver {
  private pool?: sql.ConnectionPool;
  readonly atomicBatch = true;
  constructor(private readonly cfg: ConnectionConfig) {}

  async connect() {
    this.pool = await this.makePool();
  }
  private makePool(): Promise<sql.ConnectionPool> {
    const c = this.cfg;
    const timeout = (c.connectTimeout ?? 10) * 1000;
    return new sql.ConnectionPool({
      server: c.host,
      port: c.port,
      user: c.username || undefined,
      password: c.password,
      database: c.database || undefined,
      connectionTimeout: timeout,
      requestTimeout: 0,
      pool: { max: 1, min: 1 },
      options: {
        encrypt: !!c.ssl,
        // older connections never checked the certificate; new ones do unless the user accepted a self-signed one
        trustServerCertificate: c.ssl ? !verify(c) : false,
        ...(c.tlsServerName ? { serverName: c.tlsServerName } : {}),
      },
    }).connect();
  }
  private get p() {
    if (!this.pool) throw new Error('Not connected');
    return this.pool;
  }
  async close() {
    await this.pool?.close().catch(() => undefined);
    this.pool = undefined;
  }
  async version() {
    const r = await this.p.request().query("SELECT CAST(SERVERPROPERTY('ProductVersion') AS varchar(50)) AS v, CAST(SERVERPROPERTY('Edition') AS varchar(100)) AS e");
    return `${r.recordset[0].v} (${r.recordset[0].e})`;
  }
  async databases() {
    const r = await this.p.request().query('SELECT name FROM sys.databases ORDER BY name');
    return r.recordset.map((x) => String(x.name));
  }
  async tables(db: string) {
    const r = await this.p.request().query(
      `SELECT s.name AS sch, t.name AS tbl FROM ${br(db)}.sys.tables t
       JOIN ${br(db)}.sys.schemas s ON s.schema_id = t.schema_id ORDER BY s.name, t.name`,
    );
    return r.recordset.map((x) => (x.sch === 'dbo' ? joinName(String(x.tbl)) : joinName(String(x.sch), String(x.tbl))));
  }
  async columns(db: string, table: string): Promise<ColumnInfo[]> {
    const req = this.p.request();
    req.input('name', sql.NVarChar, mssqlFull(db, table));
    const r = await req.query(
      `SELECT c.name, ty.name AS type, c.is_nullable AS nullable,
         CASE WHEN ic.column_id IS NOT NULL THEN 'PRI' END AS k
       FROM ${br(db)}.sys.columns c
       JOIN ${br(db)}.sys.types ty ON ty.user_type_id = c.user_type_id
       LEFT JOIN ${br(db)}.sys.indexes i ON i.object_id = c.object_id AND i.is_primary_key = 1
       LEFT JOIN ${br(db)}.sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.column_id = c.column_id
       WHERE c.object_id = OBJECT_ID(@name) ORDER BY c.column_id`,
    );
    return r.recordset.map((x) => ({
      name: String(x.name),
      type: String(x.type),
      nullable: !!x.nullable,
      key: x.k ?? undefined,
    }));
  }
  private running?: sql.Request;
  async cancel() {
    this.running?.cancel();
  }
  async query(text: string, database?: string, opts?: QueryOptions): Promise<QueryResult> {
    const start = Date.now();
    const db = database ?? this.cfg.database;
    // always choose the database again: a USE typed earlier, or a connection that was dropped and reopened, must not decide this one
    if (db) await this.p.request().batch(`USE ${br(db)}`);
    // Opening a table must not hang on a lock. No transaction here: the pool has one connection, so a rollback would
    // also undo a transaction the user left open. Calls are queued per connection, so nothing runs in between.
    const before = opts?.preview ? Number((await this.p.request().batch('SELECT @@LOCK_TIMEOUT AS t')).recordset?.[0]?.t ?? -1) : 0;
    let r: sql.IResult<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    let now: string | undefined;
    try {
      if (opts?.preview) await this.p.request().batch('SET LOCK_TIMEOUT 10000');
      r = await (this.running = this.p.request()).batch(text);
      // a USE can sit anywhere in a batch: ask the server where it ended up
      if (!opts?.preview && /\buse\b/i.test(text)) now = (await this.p.request().batch('SELECT DB_NAME() AS d').catch(() => undefined))?.recordset?.[0]?.d;
    } finally {
      this.running = undefined;
      if (opts?.preview) await this.p.request().batch(`SET LOCK_TIMEOUT ${before}`).catch(() => undefined);
    }
    const rs = r.recordset;
    const durationMs = Date.now() - start;
    if (rs && rs.columns && Object.keys(rs.columns).length) {
      return { columns: Object.keys(rs.columns), rows: [...rs] as Record<string, unknown>[], durationMs, sql: text, database: now };
    }
    const affected = (r.rowsAffected ?? []).reduce((a, b) => a + b, 0);
    return { columns: [], rows: [], affectedRows: affected, durationMs, sql: text, database: now };
  }
  quoteTable(t: string, db?: string) {
    return (db ? [db, ...mssqlParts(t)] : mssqlParts(t)).map(br).join('.');
  }
  displayName(t: string) {
    return displayName(t);
  }
  previewQuery(t: string, limit: number, db?: string) {
    return `SELECT TOP ${limit} * FROM ${this.quoteTable(t, db)}`;
  }
  quoteIdent(n: string) {
    return br(n);
  }
  async editInfo(db: string, t: string): Promise<EditInfo> {
    const cols = await this.columns(db, t);
    const keys = cols.filter((c) => c.key === 'PRI');
    if (!keys.length) return { reason: 'This table has no primary key, so a row cannot be identified safely.' };
    const bad = keys.find((k) => MSSQL_INEXACT.test(k.type) || MSSQL_TIME.test(k.type));
    if (bad) return { reason: `Key column "${bad.name}" (${bad.type}) cannot be read back exactly, so a row could be matched wrongly.` };
    const req = this.p.request();
    req.input('name', sql.NVarChar, mssqlFull(db, t));
    const r = await req.query(
      `SELECT name FROM ${br(db)}.sys.columns WHERE object_id = OBJECT_ID(@name)
         AND (is_computed = 1 OR is_identity = 1 OR system_type_id = 189)`,
    );
    const locked = new Set<string>(r.recordset.map((x) => String(x.name)));
    for (const c of cols) if (MSSQL_INEXACT.test(c.type)) locked.add(c.name); // the value shown may be rounded
    return { keys: keys.map((k) => k.name), locked: [...locked] };
  }
  async updateRows(db: string, t: string, items: RowUpdate[]) {
    // a separate connection: a transaction the user left open on the main one is not touched or committed
    const pool = await this.makePool();
    const tx = new sql.Transaction(pool);
    let ok = false;
    try {
      await transact(items, {
        begin: async () => {
          await tx.begin();
          await new sql.Request(tx).batch('SET LOCK_TIMEOUT 10000');
        },
        run: (i) => (i.insert ? this.insertRow(db, t, i.changes, tx) : this.updateRow(db, t, i.key, i.changes, tx)),
        commit: async () => void (await tx.commit()),
        rollback: async () => void (await tx.rollback()),
      });
      ok = true;
    } finally {
      // a running statement refuses ROLLBACK and pool.close() waits for it forever: cut the connection, the server then rolls back
      if (!ok) (tx as unknown as { _acquiredConnection?: { close(): void } })._acquiredConnection?.close();
      await withDeadline(3000, pool.close()).catch(() => undefined);
    }
  }
  async transfer() {
    return new MssqlTransfer(await this.makePool());
  }
  private async insertRow(db: string, t: string, values: Record<string, unknown>, tx: sql.Transaction) {
    const cs = Object.keys(values);
    const req = new sql.Request(tx);
    cs.forEach((c, i) => req.input(`c${i}`, values[c] as never));
    const r = await req.query(`SET NOCOUNT ON; INSERT INTO ${mssqlFull(db, t)} (${cs.map(br).join(', ')}) VALUES (${cs.map((_, i) => `@c${i}`).join(', ')}); SELECT @@ROWCOUNT AS n`);
    const sets = r.recordsets as unknown as { n: number }[][];
    return Number(sets[sets.length - 1][0].n);
  }
  async updateRow(db: string, t: string, key: Record<string, unknown>, changes: Record<string, unknown>, tx?: sql.Transaction) {
    const ks = Object.keys(key);
    const cs = Object.keys(changes);
    const req = tx ? new sql.Request(tx) : this.p.request();
    cs.forEach((c, i) => req.input(`c${i}`, changes[c] as never));
    ks.forEach((k, i) => req.input(`k${i}`, key[k] as never));
    const stmt = `UPDATE ${mssqlFull(db, t)} SET ${cs.map((c, i) => `${br(c)} = @c${i}`).join(', ')} WHERE ${ks.map((k, i) => `${br(k)} = @k${i}`).join(' AND ')}`;
    // @@ROWCOUNT counts only this UPDATE, not rows written by triggers
    const r = await req.query(`SET NOCOUNT ON; ${stmt}; SELECT @@ROWCOUNT AS n`);
    const sets = r.recordsets as unknown as { n: number }[][];
    return Number(sets[sets.length - 1][0].n);
  }
}

/* ───────────────────────── Oracle (thin mode, no client needed) ───────────────────────── */

oracledb.outFormat = oracledb.OUT_FORMAT_OBJECT;
oracledb.fetchAsString = [oracledb.CLOB, oracledb.NUMBER]; // text keeps every digit

const dq = (n: string) => '"' + n.replace(/"/g, '""') + '"';

/** Oracle types that are read as a JavaScript date or a rounded number, so a key of that type cannot be matched exactly */
const ORA_INEXACT = /^(DATE|TIMESTAMP.*|FLOAT|BINARY_FLOAT|BINARY_DOUBLE|INTERVAL.*)$/i;

export class OracleDriver implements Driver {
  private conn?: oracledb.Connection;
  readonly atomicBatch = true;
  private me = '';
  constructor(private readonly cfg: ConnectionConfig) {}

  async connect() {
    if (!this.cfg.database) throw new Error('Oracle needs the service name in the Database field (for example XEPDB1 or FREEPDB1).');
    this.conn = await this.create();
    this.me = String(((await this.conn.execute<{ U: string }>('SELECT USER AS u FROM dual')).rows ?? [])[0]?.U ?? this.cfg.username.toUpperCase());
  }
  private async create(): Promise<oracledb.Connection> {
    const c = this.cfg;
    const conn = await oracledb.getConnection({
      user: c.username,
      password: c.password,
      connectString: `${c.ssl ? 'tcps://' : ''}${c.host}:${c.port}/${c.database}`,
      connectTimeout: c.connectTimeout ?? 10,
    } as oracledb.ConnectionAttributes);
    await conn.execute("ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY-MM-DD HH24:MI:SS' NLS_TIMESTAMP_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF' NLS_NUMERIC_CHARACTERS = '.,'");
    return conn;
  }
  private get c() {
    if (!this.conn) throw new Error('Not connected');
    return this.conn;
  }
  async close() {
    await this.conn?.close().catch(() => undefined);
    this.conn = undefined;
  }
  async version() {
    await this.c.ping(); // the version is cached, so ask the server if it is still there
    return this.c.oracleServerVersionString ?? String(this.c.oracleServerVersion);
  }
  async databases() {
    // In Oracle a "database" in the tree is a schema (user)
    const r = await this.c.execute<{ USERNAME: string }>('SELECT username FROM all_users ORDER BY username');
    const names = (r.rows ?? []).map((x) => x.USERNAME);
    return [...names.filter((n) => n === this.me), ...names.filter((n) => n !== this.me)];
  }
  async tables(owner: string) {
    const r = await this.c.execute<{ TABLE_NAME: string }>(
      'SELECT table_name FROM all_tables WHERE owner = :o ORDER BY table_name',
      { o: owner },
    );
    return (r.rows ?? []).map((x) => x.TABLE_NAME);
  }
  async columns(owner: string, table: string): Promise<ColumnInfo[]> {
    const r = await this.c.execute<{ COLUMN_NAME: string; DATA_TYPE: string; NULLABLE: string; K: string | null }>(
      `SELECT c.column_name, c.data_type, c.nullable,
         (SELECT 'PRI' FROM all_constraints k
            JOIN all_cons_columns kc ON kc.constraint_name = k.constraint_name AND kc.owner = k.owner
           WHERE k.constraint_type = 'P' AND k.owner = c.owner AND k.table_name = c.table_name
             AND kc.column_name = c.column_name AND ROWNUM = 1) AS k
       FROM all_tab_columns c WHERE c.owner = :o AND c.table_name = :t ORDER BY c.column_id`,
      { o: owner, t: table },
    );
    return (r.rows ?? []).map((x) => ({
      name: x.COLUMN_NAME,
      type: x.DATA_TYPE,
      nullable: x.NULLABLE === 'Y',
      key: x.K ?? undefined,
    }));
  }
  async cancel() {
    await this.c.break();
  }
  async query(text: string, schema?: string): Promise<QueryResult> {
    // the service name is usually not a schema (an older connection used the Database field as a prefill), unless a user of that name really exists
    let owner = this.me;
    if (schema) {
      if (schema !== this.cfg.database) owner = schema;
      else {
        const u = await this.c.execute<{ N: number }>('SELECT 1 AS n FROM all_users WHERE username = :n', { n: schema });
        if (u.rows?.length) owner = schema;
      }
    }
    await this.c.execute(`ALTER SESSION SET CURRENT_SCHEMA = ${dq(owner)}`);
    const start = Date.now();
    if (this.cfg.readOnly) await this.c.execute('SET TRANSACTION READ ONLY');
    const r = await this.c.execute((/^\s*(begin|declare|create\s+(or\s+replace\s+)?(\w+\s+)?(function|procedure|package|trigger|type))\b/i.test(text) ? text : text.replace(/;\s*$/, '')), [], { autoCommit: !this.cfg.readOnly, maxRows: 1000 }).finally(() => (this.cfg.readOnly ? this.c.rollback().catch(() => undefined) : undefined));
    const durationMs = Date.now() - start;
    if (r.metaData?.length) {
      return {
        columns: r.metaData.map((m) => m.name),
        rows: (r.rows ?? []) as Record<string, unknown>[],
        durationMs,
        sql: text,
      };
    }
    const notice = await this.compileProblems(text, owner);
    return { columns: [], rows: [], affectedRows: r.rowsAffected ?? 0, durationMs, sql: text, ...(notice ? { notice } : {}) };
  }
  /** A procedure with errors is still created (INVALID), and the server says nothing; ask for the errors. */
  private async compileProblems(text: string, owner: string): Promise<string | undefined> {
    const m = /^\s*create\s+(?:or\s+replace\s+)?(?:(?:non)?editionable\s+)?(function|procedure|package(?:\s+body)?|trigger|type(?:\s+body)?)\s+(?:("(?:[^"]|"")+"|[\w$#]+)\s*\.\s*)?("(?:[^"]|"")+"|[\w$#]+)/i.exec(text);
    if (!m) return undefined;
    const id = (x: string) => (x.startsWith('"') ? x.slice(1, -1).replace(/""/g, '"') : x.toUpperCase());
    try {
      const r = await this.c.execute<{ LINE: number; TEXT: string }>(
        `SELECT line, text FROM all_errors WHERE owner = :o AND name = :n AND type = :t AND attribute = 'ERROR' ORDER BY sequence FETCH FIRST 3 ROWS ONLY`,
        { o: m[2] ? id(m[2]) : owner, n: id(m[3]), t: m[1].toUpperCase().replace(/\s+/g, ' ') },
      );
      const rows = r.rows ?? [];
      if (!rows.length) return undefined;
      return `${m[1].toUpperCase()} ${id(m[3])} was created but has errors and is INVALID: ` + rows.map((x) => `line ${x.LINE}: ${String(x.TEXT).trim()}`).join(' | ');
    } catch {
      return undefined; // no right to read the errors: say nothing rather than guess
    }
  }
  quoteTable(t: string, owner?: string) {
    return (owner ? dq(owner) + '.' : '') + dq(t);
  }
  displayName(t: string) {
    return t;
  }
  previewQuery(t: string, limit: number, owner?: string) {
    return `SELECT * FROM ${this.quoteTable(t, owner)} FETCH FIRST ${limit} ROWS ONLY`;
  }
  quoteIdent(n: string) {
    return dq(n);
  }
  async editInfo(owner: string, t: string): Promise<EditInfo> {
    const keys = (await this.columns(owner, t)).filter((c) => c.key === 'PRI');
    if (!keys.length) return { reason: 'This table has no primary key, so a row cannot be identified safely.' };
    const bad = keys.find((k) => ORA_INEXACT.test(k.type));
    if (bad) return { reason: `Key column "${bad.name}" (${bad.type}) cannot be read back exactly, so a row could be matched wrongly.` };
    return { keys: keys.map((k) => k.name) };
  }
  async transfer() {
    return new OracleTransfer(await this.create());
  }
  async updateRows(owner: string, t: string, items: RowUpdate[]) {
    // a separate connection: a transaction the user left open on the main one is not touched or committed
    const w = await this.create();
    let ok = false;
    try {
      w.callTimeout = 15000;
      await transact(items, {
        begin: async () => undefined, // Oracle opens a transaction with the first change
        run: async (i) => {
          // wait for a lock 5 seconds at most, on the table and then on the row, instead of hanging
          await w.execute(`LOCK TABLE ${this.quoteTable(t, owner)} IN ROW EXCLUSIVE MODE WAIT 5`);
          if (i.insert) {
            const cs = Object.keys(i.changes);
            const values: Record<string, unknown> = {};
            cs.forEach((c, n) => (values[`c${n}`] = i.changes[c]));
            const r = await w.execute(`INSERT INTO ${this.quoteTable(t, owner)} (${cs.map(dq).join(', ')}) VALUES (${cs.map((_, n) => `:c${n}`).join(', ')})`, values as oracledb.BindParameters, { autoCommit: false });
            return r.rowsAffected ?? 0;
          }
          const ks = Object.keys(i.key);
          const b: Record<string, unknown> = {};
          ks.forEach((k, n) => (b[`k${n}`] = i.key[k]));
          await w.execute(`SELECT 1 FROM ${this.quoteTable(t, owner)} WHERE ${ks.map((k, n) => `${dq(k)} = :k${n}`).join(' AND ')} FOR UPDATE WAIT 5`, b as oracledb.BindParameters);
          return this.updateRow(owner, t, i.key, i.changes, false, w);
        },
        commit: async () => void (await w.commit()),
        rollback: async () => void (await w.rollback()),
      });
      ok = true;
    } finally {
      // if a call is stuck, break it first so that close() does not wait for it
      if (!ok) await withDeadline(2000, Promise.resolve((w as unknown as { break?: () => Promise<void> }).break?.())).catch(() => undefined);
      await withDeadline(3000, w.close()).catch(() => undefined);
    }
  }
  async updateRow(owner: string, t: string, key: Record<string, unknown>, changes: Record<string, unknown>, autoCommit = true, conn?: oracledb.Connection) {
    const ks = Object.keys(key);
    const cs = Object.keys(changes);
    const binds: Record<string, unknown> = {};
    cs.forEach((c, i) => (binds[`c${i}`] = changes[c]));
    ks.forEach((k, i) => (binds[`k${i}`] = key[k]));
    const stmt = `UPDATE ${this.quoteTable(t, owner)} SET ${cs.map((c, i) => `${dq(c)} = :c${i}`).join(', ')} WHERE ${ks.map((k, i) => `${dq(k)} = :k${i}`).join(' AND ')}`;
    const r = await (conn ?? this.c).execute(stmt, binds as oracledb.BindParameters, { autoCommit });
    return r.rowsAffected ?? 0;
  }
}

/* ───────────────────────── Redis ───────────────────────── */

/** Split a command line into arguments, honouring "double" and 'single' quotes. */
export function tokenize(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q: string | null = null;
  let has = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '\\' && i + 1 < line.length) {
        const n = line[++i];
        if (n === 'u') {
          cur += String.fromCharCode(parseInt(line.slice(i + 1, i + 5), 16));
          i += 4;
        } else cur += ({ n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' } as Record<string, string>)[n] ?? n;
      } else if (ch === q) q = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      q = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (cur || has) out.push(cur);
      cur = '';
      has = false;
    } else cur += ch;
  }
  if (q) throw new Error('Unbalanced quotes in command');
  if (cur || has) out.push(cur);
  return out;
}

type Reply = unknown;
const pairs = (flat: Reply): [string, string][] => {
  const a = (Array.isArray(flat) ? flat : []) as string[];
  const out: [string, string][] = [];
  for (let i = 0; i + 1 < a.length; i += 2) out.push([String(a[i]), String(a[i + 1])]);
  return out;
};
const show = (v: unknown): unknown =>
  v === null || v === undefined ? null : typeof v === 'object' ? JSON.stringify(v) : v;

export class RedisDriver implements Driver {
  readonly atomicBatch = false;
  private client?: { sendCommand(a: string[]): Promise<unknown>; quit(): Promise<unknown>; destroy(): void };
  constructor(private readonly cfg: ConnectionConfig) {}

  async connect() {
    this.client = await this.makeClient();
    await this.select(this.cfg.database || '0');
  }
  private async makeClient(): Promise<NonNullable<RedisDriver['client']>> {
    const c = this.cfg;
    const client = createClient({
      RESP: 2,
      username: c.username || undefined,
      password: c.password || undefined,
      socket: {
        host: c.host,
        port: c.port,
        connectTimeout: (c.connectTimeout ?? 10) * 1000,
        reconnectStrategy: false,
        ...(c.ssl ? { tls: true, rejectUnauthorized: verify(c), ...(c.tlsServerName ? { servername: c.tlsServerName } : {}) } : {}),
      } as never,
    });
    client.on('error', () => undefined);
    await client.connect();
    return client as unknown as NonNullable<RedisDriver['client']>;
  }
  async redisSession(db: string): Promise<RedisSession> {
    const c = await this.makeClient();
    const send = (a: string[]) => c.sendCommand(a);
    try {
      await this.select(db, send);
    } catch (e) {
      await c.quit().catch(() => undefined);
      throw e;
    }
    const bytes = (c as unknown as { withTypeMapping(m: object): { sendCommand(a: never): Promise<unknown> } }).withTypeMapping({ [RESP_TYPES.BLOB_STRING]: Buffer });
    const raw = (a: (string | Buffer)[]) => bytes.sendCommand(a as never) as Promise<unknown>;
    return { send, raw, close: async () => void (await c.quit().catch(() => undefined)) };
  }
  private get r() {
    if (!this.client) throw new Error('Not connected');
    return this.client;
  }
  private send(args: string[]): Promise<Reply> {
    return this.r.sendCommand(args);
  }
  /** always sent: a SELECT the user typed earlier, or a reconnect, must not decide which database this statement uses */
  private async select(db?: string, send: (a: string[]) => Promise<Reply> = (a) => this.send(a)) {
    const n = Number(db ?? 0);
    if (!Number.isInteger(n) || n < 0) throw new Error(`Invalid database index: ${db}`);
    await send(['SELECT', String(n)]);
  }
  async close() {
    await this.client?.quit().catch(() => undefined);
    this.client = undefined;
  }
  async version() {
    const info = String(await this.send(['INFO', 'server']));
    return /redis_version:(\S+)/.exec(info)?.[1] ?? 'unknown';
  }
  async databases() {
    const info = String(await this.send(['INFO', 'keyspace']));
    const dbs = [...info.matchAll(/^db(\d+):/gm)].map((m) => m[1]);
    return dbs.length ? dbs : ['0'];
  }
  async tables(db: string) {
    await this.select(db);
    const keys: string[] = [];
    let cursor = '0';
    do {
      const [next, batch] = (await this.send(['SCAN', cursor, 'COUNT', '500'])) as [string, string[]];
      cursor = String(next);
      keys.push(...batch);
    } while (cursor !== '0' && keys.length < 2000);
    return [...new Set(keys)].sort();
  }
  async columns(db: string, key: string): Promise<ColumnInfo[]> {
    await this.select(db);
    const type = String(await this.send(['TYPE', key]));
    const cols: Record<string, string[]> = {
      string: ['key', 'value'],
      hash: ['field', 'value'],
      list: ['index', 'value'],
      set: ['value'],
      zset: ['member', 'score'],
      stream: ['id', 'fields'],
    };
    return (cols[type] ?? ['value']).map((n, i) => ({
      name: n,
      type: type === 'string' && n === 'value' ? 'string' : type,
      nullable: true,
      key: i === 0 && (type === 'string' || type === 'hash') ? 'PRI' : undefined,
    }));
  }
  previewQuery(key: string, limit: number) {
    return `PREVIEW ${JSON.stringify(key)} ${limit}`;
  }
  private async preview(key: string, limit: number): Promise<Record<string, unknown>[]> {
    const type = String(await this.send(['TYPE', key]));
    const ttl = Number(await this.send(['TTL', key]));
    const n = String(limit - 1);
    switch (type) {
      case 'none':
        return [{ result: '(key does not exist)' }];
      case 'string':
        return [{ key, value: await this.send(['GET', key]), ttl: ttl < 0 ? null : ttl }];
      case 'hash':
        return pairs(await this.send(['HGETALL', key])).slice(0, limit).map(([field, value]) => ({ field, value }));
      case 'list':
        return ((await this.send(['LRANGE', key, '0', n])) as string[]).map((value, index) => ({ index, value }));
      case 'set':
        return ((await this.send(['SMEMBERS', key])) as string[]).slice(0, limit).map((value) => ({ value }));
      case 'zset':
        return pairs(await this.send(['ZRANGE', key, '0', n, 'WITHSCORES'])).map(([member, score]) => ({ member, score }));
      case 'stream':
        return ((await this.send(['XRANGE', key, '-', '+', 'COUNT', String(limit)])) as [string, string[]][]).map(([id, f]) => ({
          id,
          fields: JSON.stringify(Object.fromEntries(pairs(f))),
        }));
      default:
        return [{ type, result: '(unsupported type)' }];
    }
  }
  /** Redis cannot stop one command, so the connection is closed; the next action opens a new one */
  async cancel() {
    this.client?.destroy();
  }
  async query(text: string, database?: string): Promise<QueryResult> {
    const start = Date.now();
    await this.select(database ?? this.cfg.database ?? '0');
    const args = tokenize(text.trim());
    if (!args.length) throw new Error('Empty command');
    let rows: Record<string, unknown>[];
    if (args[0].toUpperCase() === 'PREVIEW' && args[1]) {
      rows = await this.preview(args[1], Number(args[2]) || 100);
    } else {
      const res = await this.send(args);
      if (res === null || res === undefined) rows = [{ result: '(nil)' }];
      else if (Array.isArray(res)) rows = res.length ? res.map((v, i) => ({ index: i, value: show(v) })) : [{ result: '(empty list)' }];
      else if (typeof res === 'object') rows = Object.entries(res as object).map(([k, v]) => ({ key: k, value: show(v) }));
      else rows = [{ result: res }];
    }
    const cols: string[] = [];
    for (const r of rows) for (const k of Object.keys(r)) if (!cols.includes(k)) cols.push(k);
    return { columns: cols, rows, durationMs: Date.now() - start, sql: text };
  }
  quoteIdent(n: string) {
    return n;
  }
  quoteTable(t: string) {
    return t;
  }
  displayName(t: string) {
    return t;
  }
  async editInfo(db: string, key: string): Promise<EditInfo> {
    await this.select(db);
    const type = String(await this.send(['TYPE', key]));
    if (type === 'string') return { keys: ['key'], columns: ['value'] };
    if (type === 'hash') return { keys: ['field'], columns: ['value'] };
    return { reason: type === 'none' ? 'This key no longer exists.' : `Only string keys and hash fields can be edited (this key is a ${type}).` };
  }
  async updateRows(db: string, key: string, items: RowUpdate[]) {
    // a separate connection: a MULTI the user left open on the main one would swallow these commands
    const w = await this.makeClient();
    try {
      const send = (a: string[]) => w.sendCommand(a) as Promise<Reply>;
      await this.select(db, send);
      await sequential(
        items,
        (i) => this.updateRow(db, key, i.key, i.changes, send),
        (i, n) => `Key or field ${i + 1} was not found or has changed (${n} matched). It may have been deleted, renamed or changed to another type by someone else.`,
      );
    } finally {
      await w.quit().catch(() => undefined);
    }
  }
  async updateRow(db: string, key: string, k: Record<string, unknown>, changes: Record<string, unknown>, sender?: (a: string[]) => Promise<Reply>) {
    const send = sender ?? ((a: string[]) => this.send(a));
    if (!sender) await this.select(db);
    if (changes.value === null || changes.value === undefined) throw new Error('Redis has no NULL. Delete the key or field instead.');
    const value = String(changes.value);
    const type = String(await send(['TYPE', key]));
    if ('field' in k) {
      if (type !== 'hash' || !Number(await send(['HEXISTS', key, String(k.field)]))) return 0;
      await send(['HSET', key, String(k.field), value]);
      return 1;
    }
    if (type !== 'string') return 0;
    return (await send(['SET', key, value, 'XX', 'KEEPTTL'])) === null ? 0 : 1;
  }
}
