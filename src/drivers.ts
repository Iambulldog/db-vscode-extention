import * as mysql from 'mysql2/promise';
import { Client as PgClient, types as pgTypes } from 'pg';
import { Db, MongoClient } from 'mongodb';
import { parseMongoStatement } from './mongoQuery';
import { located } from './docker';
import { openTunnel, Tunnel } from './tunnel';
import { MssqlDriver, OracleDriver, RedisDriver } from './moreDrivers';
import * as tls from 'tls';
import * as net from 'net';
import { withoutChecksum } from './binlogEvents';
import { ReadLog } from './binlogRead';
import { SqlExpr } from './cellTools';
import { MysqlTransfer, PgTransfer, Transfer } from './transfer';
import { BatchError, EditInfo, RowUpdate, refused, sequential, transact, withDeadline } from './batch';
import { readOnlyDriver } from './guard';
import { displayName, splitName } from './names';
import { tableName } from './pgTree';
import { RedisSession } from './redisKeys';
import { ColumnInfo, ConnectionConfig, QueryResult, hostProblem } from './types';

export { BatchError, EditInfo, RowUpdate };

/** Certificate checking for the connection: off only when the user accepted a self-signed one, or the connection is from an older version. */
export const verifyCert = (c: ConnectionConfig) => c.sslAllowSelfSigned === false;
const isLoopback = (h: string) => ['127.0.0.1', 'localhost', '::1'].includes(h);

const CLOSE_MS = 2000;
/** an idle connection that does not answer a short question in this time is taken as broken */
const ALIVE_MS = 10_000;

/** One press of Run. */
export interface Run {
  stopped: boolean;
}
export interface QueryOptions {
  /** the statement only reads a table for the table view, so do not wait long for locks */
  preview?: boolean;
  run?: Run;
}

/** Work in one transaction on its own connection. */
export interface Session {
  rows(sql: string): Promise<Record<string, unknown>[]>;
  /** statements that change rows, sent together; answers how many rows each one matched */
  run(sql: string[]): Promise<number[]>;
}

export interface Driver {
  connect(): Promise<void>;
  /** keepLost: the line failed and the driver is being replaced, so open work must still be reported to the user */
  close(keepLost?: boolean): Promise<void>;
  version(): Promise<string>;
  databases(): Promise<string[]>;
  tables(database: string): Promise<string[]>;
  columns(database: string, table: string): Promise<ColumnInfo[]>;
  query(sql: string, database?: string, opts?: QueryOptions): Promise<QueryResult>;
  /** stop the statement of this run, also when it still waits for its turn */
  cancel?(run?: Run): Promise<void>;
  /** what it is doing now: a query of the user, or a short read for the pages and the sidebar */
  load?(): 'run' | 'read' | undefined;
  /** one identifier (column, schema, database) */
  quoteIdent(name: string): string;
  /** a table as listed by tables(), with its schema, safe to put in a statement */
  quoteTable(table: string, database?: string): string;
  /** readable name of a table for labels and messages */
  displayName(table: string): string;
  /** statement that previews the first rows of a table / collection */
  previewQuery(table: string, limit: number, database?: string): string;
  /** true when updateRows saves everything or nothing */
  readonly atomicBatch: boolean;
  /** how rows of this table can be edited, or why they cannot */
  editInfo(database: string, table: string): Promise<EditInfo>;
  /** save a batch. Throws BatchError; for an atomic driver nothing was saved when it throws */
  updateRows(database: string, table: string, items: RowUpdate[]): Promise<void>;
  /** update one row identified by `key`; returns the number of rows changed */
  updateRow(
    database: string,
    table: string,
    key: Record<string, unknown>,
    changes: Record<string, unknown>,
  ): Promise<number>;
  /** a separate connection for export and import */
  transfer?(database: string): Promise<Transfer>;
  /** delete the rows with these keys: all of them or none */
  deleteRows?(database: string, table: string, keys: Record<string, unknown>[]): Promise<void>;
  /** MySQL, MariaDB, PostgreSQL: do `work` in one transaction, which is kept only with `commit` and when `work` succeeds */
  session?<T>(database: string, commit: boolean, work: (s: Session) => Promise<T>): Promise<T>;
  /** change the structure with one statement, on its own connection (ALTER commits whatever is open on the connection it runs on) */
  runDdl?(database: string, sql: string): Promise<void>;
  /** MySQL and MariaDB: read the binary log, on its own connection */
  binlog?: ReadLog;
  /** Redis only: a separate connection for the key browser */
  redisSession?(database: string): Promise<RedisSession>;
  /** MongoDB only: the database itself, for the document browser */
  mongoDb?(database: string): Promise<Db>;
}

/** one answer inside a session; a line that went silent must not keep rows locked for ever */
const WORK_MS = 120_000;

async function inTransaction<T>(commit: boolean, query: (sql: string) => Promise<unknown>, work: () => Promise<T>): Promise<T> {
  await withDeadline(WORK_MS, query('START TRANSACTION'));
  let r: T;
  try {
    r = await work();
  } catch (e) {
    await withDeadline(5000, query('ROLLBACK')).catch(() => undefined);
    throw e;
  }
  if (!commit) await withDeadline(5000, query('ROLLBACK')).catch(() => undefined);
  else {
    await withDeadline(WORK_MS, query('COMMIT')).catch((e) => {
      if (refused(e)) throw e;
      throw new BatchError('The connection was lost at the end, so it is not known whether the rows were changed. Search again before you repeat it.', [], true);
    });
  }
  return r;
}

class MysqlDriver implements Driver {
  private conn?: mysql.Connection;
  constructor(private readonly cfg: ConnectionConfig) {}

  readonly atomicBatch = true;
  async connect() {
    try {
      await this.open();
    } catch (e) {
      if (/public key retrieval/i.test((e as Error).message)) {
        throw new Error('This server needs a secure connection to log in. Turn on SSL in the connection (and accept a self-signed certificate for a test server).');
      }
      throw e;
    }
  }
  private async open() {
    this.conn = await this.create();
  }
  /** a new connection; the main one and the separate one used for saving from the table are both made here */
  private async create(many = false): Promise<mysql.Connection> {
    const verify = verifyCert(this.cfg);
    const named = this.cfg.tlsServerName; // set when going through a tunnel: the certificate belongs to this name
    // mysql2 skips the name check for an IP address (or checks "localhost"); a trailing dot makes it check the IP against the certificate
    const ip = !named && !this.cfg.socketPath && !!this.cfg.ssl && verify && net.isIP(this.cfg.host) === 4;
    const conn = await mysql.createConnection({
      host: this.cfg.socketPath ? undefined : named || (ip ? this.cfg.host + '.' : this.cfg.host),
      // the socket goes to the real address or local tunnel port while the certificate name is checked against the other name
      ...((named || ip) && !this.cfg.socketPath ? { stream: () => net.connect({ host: this.cfg.host, port: this.cfg.port }) } : {}),
      port: this.cfg.port,
      socketPath: this.cfg.socketPath || undefined,
      user: this.cfg.username,
      password: this.cfg.password,
      database: this.cfg.database || undefined,
      connectTimeout: (this.cfg.connectTimeout ?? 10) * 1000,
      keepAliveInitialDelay: 30_000,
      ssl: this.cfg.ssl ? ({ rejectUnauthorized: verify, verifyIdentity: verify } as never) : undefined,
      multipleStatements: many,
      // password exchange without TLS is only allowed to this computer
      allowPublicKeyRetrieval: !this.cfg.ssl && (isLoopback(this.cfg.host) || !!this.cfg.tlsServerName || !!this.cfg.container),
      // count rows that matched, so a same-value update is not mistaken for a missing row
      flags: ['+FOUND_ROWS'],
      dateStrings: true,
      supportBigNumbers: true,
      bigNumberStrings: true,
    } as never);
    conn.on('error', () => undefined);
    return conn;
  }
  private get c() {
    if (!this.conn) throw new Error('Not connected');
    return this.conn;
  }
  async close() {
    const c = this.conn;
    this.conn = undefined;
    // a line that went silent never answers the goodbye
    if (c) await withDeadline(CLOSE_MS, c.end()).catch(() => c.destroy());
  }
  async version() {
    const [rows] = await this.c.query<mysql.RowDataPacket[]>('SELECT VERSION() AS v');
    return String(rows[0].v);
  }
  async databases() {
    const [rows] = await this.c.query<mysql.RowDataPacket[]>('SHOW DATABASES');
    return rows.map((r) => String(Object.values(r)[0]));
  }
  async tables(db: string) {
    const [rows] = await this.c.query<mysql.RowDataPacket[]>(
      'SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME',
      [db],
    );
    return rows.map((r) => String(r.t));
  }
  async columns(db: string, table: string) {
    const [rows] = await this.c.query<mysql.RowDataPacket[]>(
      `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_KEY AS k
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
      [db, table],
    );
    return rows.map((r) => ({
      name: String(r.name),
      type: String(r.type),
      nullable: r.nullable === 'YES',
      key: r.k ? String(r.k) : undefined,
    }));
  }
  async query(sql: string, database?: string): Promise<QueryResult> {
    const db = database ?? this.cfg.database;
    // always choose the database again: the user's own USE in an earlier statement must not decide this one
    if (db) await this.c.query(`USE ${this.quoteIdent(db)}`);
    const start = Date.now();
    const ro = this.cfg.readOnly && !/^\s*USE\b/i.test(sql);
    if (ro) await this.c.query('START TRANSACTION READ ONLY');
    const [result, fields] = await this.c.query(sql).finally(() => (ro ? this.c.query('ROLLBACK').catch(() => undefined) : undefined));
    const durationMs = Date.now() - start;
    // a USE can be hidden in a version comment: ask the server where it ended up
    const used = /\buse\b/i.test(sql) ? (await this.c.query<mysql.RowDataPacket[]>('SELECT DATABASE() AS d').catch(() => undefined))?.[0][0]?.d ?? undefined : undefined;
    if (Array.isArray(result)) {
      return {
        columns: (fields ?? []).map((f) => f.name),
        rows: result as Record<string, unknown>[],
        durationMs,
        sql,
        database: used,
      };
    }
    return {
      columns: [],
      rows: [],
      affectedRows: (result as mysql.ResultSetHeader).affectedRows,
      durationMs,
      sql,
      database: used,
    };
  }
  async cancel() {
    const id = Number((this.c as unknown as { threadId: number }).threadId);
    const k = await this.create();
    try {
      await k.query(`KILL QUERY ${id}`);
    } finally {
      await withDeadline(3000, k.end()).catch(() => k.destroy());
    }
  }
  quoteTable(t: string, db?: string) {
    return (db ? this.quoteIdent(db) + '.' : '') + this.quoteIdent(t);
  }
  displayName(t: string) {
    return t;
  }
  previewQuery(t: string, limit: number, db?: string) {
    return `SELECT * FROM ${this.quoteTable(t, db)} LIMIT ${limit}`;
  }
  async editInfo(db: string, t: string): Promise<EditInfo> {
    const cols = await this.columns(db, t);
    const keys = cols.filter((c) => c.key === 'PRI');
    if (!keys.length) return { reason: 'This table has no primary key, so a row cannot be identified safely.' };
    const bad = keys.find((k) => /^(float|double|real)/i.test(k.type));
    if (bad) return { reason: `Key column "${bad.name}" is a floating-point number, which cannot be matched exactly.` };
    const [rows] = await this.c.query<mysql.RowDataPacket[]>(
      'SELECT ENGINE AS e FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
      [db, t],
    );
    const engine = String(rows[0]?.e ?? '');
    if (!/^(InnoDB|NDBCLUSTER|RocksDB)$/i.test(engine)) {
      return { reason: `Table engine ${engine || 'unknown'} cannot undo a failed save, so editing is turned off.` };
    }
    return { keys: keys.map((k) => k.name) };
  }
  async updateRows(db: string, t: string, items: RowUpdate[]) {
    await this.write(items, (i, w) => (i.insert ? this.insertRow(db, t, i.changes, w) : this.updateRow(db, t, i.key, i.changes, w)));
  }
  async deleteRows(db: string, t: string, keys: Record<string, unknown>[]) {
    await this.write(keys, async (key, w) => {
      const ks = Object.keys(key);
      const [r] = await w.query(`DELETE FROM ${this.quoteTable(t, db)} WHERE ${ks.map((k) => this.quoteIdent(k) + ' = ?').join(' AND ')}`, ks.map((k) => key[k]));
      return (r as mysql.ResultSetHeader).affectedRows;
    });
  }
  async transfer(): Promise<Transfer> {
    return new MysqlTransfer(await this.create(), () => this.create());
  }
  private async insertRow(db: string, t: string, values: Record<string, unknown>, w: mysql.Connection) {
    const cs = Object.keys(values);
    const [r] = await w.query(`INSERT INTO ${this.quoteTable(t, db)} (${cs.map((c) => this.quoteIdent(c)).join(', ')}) VALUES (${cs.map(() => '?').join(', ')})`, cs.map((c) => values[c]));
    return (r as mysql.ResultSetHeader).affectedRows;
  }
  private async write<T>(items: T[], run: (item: T, w: mysql.Connection) => Promise<number>) {
    // a separate connection: a transaction the user left open on the main one is not touched or committed
    const w = await this.create();
    try {
      // row locks and table locks (LOCK TABLES, FLUSH, ALTER) have separate timers; set both
      await w.query('SET SESSION innodb_lock_wait_timeout = 10, SESSION lock_wait_timeout = 10');
      await transact(items, {
        begin: async () => void (await w.query('START TRANSACTION')),
        run: (i) => run(i, w),
        commit: async () => void (await w.query('COMMIT')),
        rollback: async () => void (await w.query('ROLLBACK')),
      });
    } finally {
      await withDeadline(3000, w.end()).catch(() => w.destroy());
    }
  }
  async runDdl(db: string, sql: string) {
    const w = await this.create();
    try {
      // the texts in the statement are written with backslash escapes, so the server must read them that way
      await w.query("SET SESSION lock_wait_timeout = 10, SESSION sql_mode = REPLACE(@@SESSION.sql_mode, 'NO_BACKSLASH_ESCAPES', '')");
      await w.query(`USE ${this.quoteIdent(db)}`);
      await w.query(sql); // no time limit: rebuilding a large table can take long
    } finally {
      await withDeadline(3000, w.end()).catch(() => w.destroy());
    }
  }
  async session<T>(db: string, commit: boolean, work: (s: Session) => Promise<T>): Promise<T> {
    const w = await this.create(true);
    try {
      // values are written as they were recorded: text with backslash escapes, moments in UTC, also dates of zeros and an automatic number 0
      await w.query(`SET SESSION innodb_lock_wait_timeout = 10, SESSION lock_wait_timeout = 10, SESSION time_zone = '+00:00',
        SESSION sql_mode = CONCAT(REPLACE(REPLACE(REPLACE(@@SESSION.sql_mode, 'NO_BACKSLASH_ESCAPES', ''), 'NO_ZERO_IN_DATE', ''), 'NO_ZERO_DATE', ''), ',NO_AUTO_VALUE_ON_ZERO')`);
      await w.query(`USE ${this.quoteIdent(db)}`);
      return await inTransaction(commit, (sql) => w.query(sql), () => work({
        rows: async (sql) => (await withDeadline(WORK_MS, w.query<mysql.RowDataPacket[]>(sql)))[0],
        run: async (list) => {
          const [r] = await withDeadline(WORK_MS, w.query(list.join('\n')));
          return (Array.isArray(r) ? r : [r]).map((x) => (x as mysql.ResultSetHeader).affectedRows);
        },
      }));
    } finally {
      await withDeadline(3000, w.end()).catch(() => w.destroy());
    }
  }
  binlog: ReadLog = async (from, on, signal) => {
    const w = await this.create();
    const core = (w as unknown as { connection: { addCommand(c: unknown): void; write(b: Buffer): void; _resetSequenceId(): void; _bumpSequenceId(n: number): void } }).connection;
    try {
      // "I understand checksums": the events come as they are in the file. The two names are for old and new servers.
      await w.query("SET @master_binlog_checksum = 'CRC32', @source_binlog_checksum = 'CRC32'");
      const bare = withoutChecksum();
      return await new Promise<'end' | 'stopped'>((resolve, reject) => {
        const stop = () => reject(new Error('Stopped by you.'));
        if (signal?.aborted) return stop();
        signal?.addEventListener('abort', stop, { once: true });
        w.on('error', reject);
        w.on('end', () => reject(new Error('The connection was lost while the binary log was read.')));
        let sent = false;
        let done = false;
        core.addCommand({
          execute(packet: { isError(): boolean; asError(e: string): Error; isEOF(): boolean; buffer: Buffer; offset: number; end: number } | undefined) {
            if (!sent) {
              sent = true;
              const name = Buffer.from(from.file, 'utf8');
              const m = Buffer.alloc(15 + name.length);
              m.writeUIntLE(11 + name.length, 0, 3); // length, then the number of the packet: 0
              m[4] = 0x12; // COM_BINLOG_DUMP
              m.writeUInt32LE(from.pos, 5);
              // 1: answer "end" instead of waiting for new events, 2: MariaDB also sends the statements
              m.writeUInt16LE(3, 9);
              // must differ from the replicas of this server: one with the same number would be disconnected
              m.writeUInt32LE(0x40000000 + Math.floor(Math.random() * 0x3fffffff), 11);
              name.copy(m, 15);
              core._resetSequenceId();
              core._bumpSequenceId(1);
              core.write(m);
              return false;
            }
            if (done || !packet) return false;
            try {
              if (packet.isError()) {
                done = true;
                reject(packet.asError('utf8'));
              } else if (packet.isEOF()) {
                done = true;
                resolve('end');
                // the first byte says that it is an event
              } else if (!on(bare(packet.buffer.subarray(packet.offset + 1, packet.end)))) {
                done = true;
                resolve('stopped');
              }
            } catch (e) {
              done = true;
              reject(e);
            }
            return false;
          },
        });
      });
    } finally {
      const id = (w as unknown as { threadId?: number }).threadId;
      w.destroy(); // a log that is being sent cannot be stopped in another way
      // the server notices that late, and until then it counts as a replica and keeps the files from being deleted
      if (id) {
        await this.query(`KILL ${id}`).catch(() => undefined);
        for (let i = 0; i < 40 && (await this.query(`SELECT ID FROM information_schema.PROCESSLIST WHERE ID = ${id}`).catch(() => undefined))?.rows.length; i++) await new Promise((r) => setTimeout(r, 25));
      }
    }
  };
  async updateRow(db: string, t: string, key: Record<string, unknown>, changes: Record<string, unknown>, conn?: mysql.Connection) {
    const ks = Object.keys(key);
    const cs = Object.keys(changes);
    const sql = `UPDATE ${this.quoteTable(t, db)} SET ${cs.map((c) => this.quoteIdent(c) + ' = ?').join(', ')} WHERE ${ks.map((k) => this.quoteIdent(k) + ' = ?').join(' AND ')}`;
    const [r] = await (conn ?? this.c).query(sql, [...cs.map((c) => changes[c]), ...ks.map((k) => key[k])]);
    return (r as mysql.ResultSetHeader).affectedRows;
  }
  quoteIdent(n: string) {
    return '`' + n.replace(/`/g, '``') + '`';
  }
}

/** Per connection id: databases whose open transaction is gone and the user has not been told. Outlives the driver, which is replaced after a failed health check. */
const lostWork = new Map<string, Set<string>>();

class PostgresDriver implements Driver {
  // one connection per database: a transaction the user left open in one database stays alive when another database is opened
  private readonly clients = new Map<string, PgClient>();
  /** databases whose connection dropped while a transaction was open and the user has not been told yet */
  private readonly lost: Set<string>;
  /** last transaction state of each open connection */
  private readonly status = new WeakMap<PgClient, string>();
  /** the connection whose statement is running */
  private active?: { c: PgClient; name?: string };
  readonly atomicBatch = true;
  constructor(private readonly cfg: ConnectionConfig) {
    this.lost = lostWork.get(cfg.id) ?? new Set();
    lostWork.set(cfg.id, this.lost);
  }

  private get home() {
    return this.cfg.database || 'postgres';
  }
  private async make(database?: string): Promise<PgClient> {
    const client = new PgClient({
      host: this.cfg.socketPath || this.cfg.host,
      port: this.cfg.port,
      user: this.cfg.username,
      password: this.cfg.password,
      database: database || this.cfg.database || 'postgres',
      connectionTimeoutMillis: (this.cfg.connectTimeout ?? 10) * 1000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 30_000,
      ssl: this.cfg.ssl ? { rejectUnauthorized: verifyCert(this.cfg), servername: this.cfg.tlsServerName } : undefined,
      // date, timestamp, timestamptz stay text: no day shift, no lost microseconds
      types: { getTypeParser: ((oid: number, fmt: 'text') => [1082, 1114, 1184].includes(oid) ? (v: string) => v : pgTypes.getTypeParser(oid, fmt)) as never },
    });
    const name = database || this.home;
    // the server tells after every statement whether a transaction is open: I = none, T = open, E = open and failed
    (client as unknown as { connection: { on(e: string, f: (m: { status: string }) => void): void } }).connection.on('readyForQuery', (m) => {
      this.status.set(client, m.status);
    });
    const forget = () => {
      if (this.clients.get(name) !== client) return; // closed on purpose, or already replaced
      this.clients.delete(name);
      // the server dropped the connection: an open transaction is gone, and the user must be told before anything else runs
      if ((this.status.get(client) ?? 'I') !== 'I') this.lost.add(name);
    };
    client.on('error', forget); // the next call opens a new one
    client.on('end', forget);
    await client.connect();
    return client;
  }
  async connect() {
    await this.use();
  }
  private async use(db?: string, warn = false) {
    const name = db || this.home;
    if (warn && this.lost.delete(name)) {
      // said once; the next call connects again
      const e = new Error(
        `The connection to ${name === this.home && !db ? 'the database' : `database "${name}"`} was lost while a transaction was open. The work that was not committed is gone, and this statement was not run. Run it again to reconnect and start over.`,
      ) as Error & { code?: string };
      e.code = 'DBC_TX_LOST';
      throw e;
    }
    const have = this.clients.get(name);
    if (have) return have;
    const c = await this.make(name);
    this.clients.set(name, c);
    return c;
  }
  async close(keepLost = false) {
    const all = [...this.clients.values()];
    if (keepLost) {
      for (const [name, c] of this.clients) if ((this.status.get(c) ?? 'I') !== 'I') this.lost.add(name);
    } else this.lost.clear();
    this.clients.clear();
    await Promise.all(all.map((c) => withDeadline(CLOSE_MS, c.end()).catch(() => (c as unknown as { connection: { stream: net.Socket } }).connection.stream.destroy())));
  }
  async version() {
    const c = await this.use();
    const r = await c.query('SHOW server_version');
    return String(r.rows[0].server_version);
  }
  async databases() {
    const c = await this.use();
    const r = await c.query(
      'SELECT datname FROM pg_database WHERE NOT datistemplate ORDER BY datname',
    );
    return r.rows.map((x) => String(x.datname));
  }
  async tables(db: string) {
    const c = await this.use(db);
    // information_schema hides tables this user has no permission for, so the list could be empty without a reason
    const r = await c.query(
      `SELECT n.nspname AS s, c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
         AND n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp%'
       ORDER BY 1, 2`,
    );
    return r.rows.map((x) => tableName(String(x.s), String(x.t)));
  }
  async columns(db: string, table: string) {
    const c = await this.use(db);
    const [schema, name] = this.parts(table);
    const r = await c.query(
      // a domain is shown as the type below it, which is what matters for reading and writing values
      `SELECT a.attname, CASE WHEN t.typtype = 'd' THEN format_type(t.typbasetype, t.typtypmod) ELSE format_type(a.atttypid, a.atttypmod) END AS type, a.attnotnull,
         EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary AND a.attnum = ANY (i.indkey)) AS pk
       FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_type t ON t.oid = a.atttypid
       WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
      [schema, name],
    );
    return r.rows.map((x) => ({
      name: String(x.attname),
      type: String(x.type),
      nullable: !x.attnotnull,
      key: x.pk ? 'PRI' : undefined,
    }));
  }
  async query(sql: string, database?: string): Promise<QueryResult> {
    // the database is named every time, so the answer never depends on an earlier call
    const c = await this.use(database || this.cfg.database || 'postgres', true);
    const start = Date.now();
    this.active = { c, name: database };
    let r;
    try {
      if (this.cfg.readOnly) {
        await c.query('BEGIN READ ONLY');
        try {
          // the extended protocol takes exactly one statement, so nothing can end the transaction from inside
          r = await c.query({ text: sql, queryMode: 'extended' } as never) as unknown as Awaited<ReturnType<PgClient['query']>>;
          await c.query('COMMIT');
        } catch (e) {
          await c.query('ROLLBACK').catch(() => undefined);
          throw e;
        }
      } else r = await c.query(sql);
    } finally {
      this.active = undefined;
    }
    const last = Array.isArray(r) ? r[r.length - 1] : r;
    return {
      columns: (last.fields ?? []).map((f: { name: string }) => f.name),
      rows: last.rows ?? [],
      affectedRows: last.fields?.length ? undefined : last.rowCount ?? undefined,
      durationMs: Date.now() - start,
      sql,
    };
  }
  async cancel() {
    const a = this.active;
    if (!a) return;
    const k = await this.make(a.name);
    try {
      await k.query('SELECT pg_cancel_backend($1)', [(a.c as unknown as { processID: number }).processID]);
    } finally {
      await k.end().catch(() => undefined);
    }
  }
  /** [schema, table]; a table listed without a schema lives in public */
  private parts(t: string): [string, string] {
    const p = splitName(t);
    return p.length > 1 ? [p[0], p[1]] : ['public', p[0]];
  }
  quoteTable(t: string) {
    return this.parts(t).map((x) => this.quoteIdent(x)).join('.');
  }
  displayName(t: string) {
    return displayName(t);
  }
  previewQuery(t: string, limit: number) {
    return `SELECT * FROM ${this.quoteTable(t)} LIMIT ${limit}`;
  }
  async editInfo(db: string, t: string): Promise<EditInfo> {
    const keys = (await this.columns(db, t)).filter((c) => c.key === 'PRI');
    if (!keys.length) return { reason: 'This table has no primary key, so a row cannot be identified safely.' };
    const bad = keys.find((k) => /^(real|double precision)$/i.test(k.type));
    if (bad) return { reason: `Key column "${bad.name}" is a floating-point number, which cannot be matched exactly.` };
    return { keys: keys.map((k) => k.name) };
  }
  async updateRows(db: string, t: string, items: RowUpdate[]) {
    await this.write(db, items, (i, w) => (i.insert ? this.insertRow(t, i.changes, w) : this.updateRow(db, t, i.key, i.changes, w)));
  }
  async deleteRows(db: string, t: string, keys: Record<string, unknown>[]) {
    await this.write(db, keys, async (key, w) => {
      const ks = Object.keys(key);
      const r = await w.query(`DELETE FROM ${this.quoteTable(t)} WHERE ${ks.map((k, i) => `${this.quoteIdent(k)} = $${i + 1}`).join(' AND ')}`, ks.map((k) => key[k]));
      return r.rowCount ?? 0;
    });
  }
  async runDdl(db: string, sql: string) {
    const w = await this.make(db);
    try {
      await w.query('BEGIN');
      // a table that waits for this lock blocks everyone behind it, so do not wait long
      await w.query("SET LOCAL lock_timeout = '10s'");
      await w.query(sql);
      await w.query('COMMIT');
    } finally {
      // an open transaction ends with the connection
      await w.end().catch(() => undefined);
    }
  }
  async session<T>(db: string, commit: boolean, work: (s: Session) => Promise<T>): Promise<T> {
    const w = await this.make(db);
    try {
      await w.query("SET lock_timeout = '10s'; SET DateStyle = 'ISO, YMD'; SET IntervalStyle = 'postgres'; SET extra_float_digits = 3; SET bytea_output = 'hex'; SET standard_conforming_strings = on");
      return await inTransaction(commit, (sql) => w.query(sql), () => work({
        rows: async (sql) => (await withDeadline(WORK_MS, w.query(sql))).rows,
        run: async (list) => {
          const r = (await withDeadline(WORK_MS, w.query(list.join('\n')))) as unknown as { rowCount: number | null } | { rowCount: number | null }[];
          return (Array.isArray(r) ? r : [r]).map((x) => x.rowCount ?? 0);
        },
      }));
    } finally {
      // an open transaction ends with the connection
      await withDeadline(3000, w.end()).catch(() => (w as unknown as { connection: { stream: net.Socket } }).connection.stream.destroy());
    }
  }
  async transfer(db: string): Promise<Transfer> {
    return new PgTransfer(await this.make(db), () => this.make(db));
  }
  private async insertRow(t: string, values: Record<string, unknown>, w: PgClient) {
    const cs = Object.keys(values);
    const params: unknown[] = [];
    const list = cs.map((c) => { const v = values[c]; return v instanceof SqlExpr ? v.sql : `$${params.push(v)}`; });
    const r = await w.query(`INSERT INTO ${this.quoteTable(t)} (${cs.map((c) => this.quoteIdent(c)).join(', ')}) VALUES (${list.join(', ')})`, params);
    return r.rowCount ?? 0;
  }
  private async write<T>(db: string, items: T[], run: (item: T, w: PgClient) => Promise<number>) {
    // a separate connection: a transaction the user left open on the main one is not touched or committed
    const w = await this.make(db);
    try {
      await transact(items, {
        begin: async () => {
          await w.query('BEGIN');
          await w.query("SET LOCAL lock_timeout = '10s'");
        },
        run: (i) => run(i, w),
        commit: async () => void (await w.query('COMMIT')),
        rollback: async () => void (await w.query('ROLLBACK')),
      });
    } finally {
      await w.end().catch(() => undefined);
    }
  }
  async updateRow(db: string, t: string, key: Record<string, unknown>, changes: Record<string, unknown>, client?: PgClient) {
    const c = client ?? (await this.use(db));
    const ks = Object.keys(key);
    const cs = Object.keys(changes);
    const params: unknown[] = [];
    const put = (v: unknown) => (v instanceof SqlExpr ? v.sql : `$${params.push(v)}`);
    const sql = `UPDATE ${this.quoteTable(t)} SET ${cs.map((x) => `${this.quoteIdent(x)} = ${put(changes[x])}`).join(', ')} WHERE ${ks.map((x) => `${this.quoteIdent(x)} = ${put(key[x])}`).join(' AND ')}`;
    const r = await c.query(sql, params);
    return r.rowCount ?? 0;
  }
  quoteIdent(n: string) {
    return '"' + n.replace(/"/g, '""') + '"';
  }
}

class MongoDriver implements Driver {
  private client?: MongoClient;
  private stop?: AbortController;
  readonly atomicBatch = false;
  constructor(private readonly cfg: ConnectionConfig) {}

  async connect() {
    const legacy = !this.cfg.authSource && !!this.cfg.database && this.cfg.database !== 'admin';
    try {
      await this.attempt(this.cfg.authSource || this.cfg.database || 'admin');
    } catch (e) {
      // an older connection used the Database field as the login database; try 'admin' once if that login fails
      if (!legacy || !(/auth/i.test((e as Error).message) || (e as { code?: number }).code === 18)) throw e;
      await this.client?.close().catch(() => undefined);
      this.client = undefined;
      await this.attempt('admin');
    }
  }
  private async attempt(authSource: string) {
    const c = this.cfg;
    const timeout = (c.connectTimeout ?? 10) * 1000;
    const auth = c.username ? { username: c.username, password: c.password ?? '' } : undefined;
    this.client = new MongoClient(`mongodb://${encodeURIComponent(c.host)}:${c.port}`, {
      auth,
      // connections saved before the Auth database field existed used the Database field
      authSource,
      tls: c.ssl || undefined,
      tlsAllowInvalidCertificates: c.ssl && !verifyCert(c) ? true : undefined,
      ...(c.ssl && c.tlsServerName
        ? { checkServerIdentity: (_h: string, cert: tls.PeerCertificate) => tls.checkServerIdentity(c.tlsServerName!, cert) }
        : {}),
      directConnection: true,
      serverSelectionTimeoutMS: timeout,
      connectTimeoutMS: timeout,
    });
    await this.client.connect();
    await this.client.db('admin').command({ ping: 1 });
  }
  private get c() {
    if (!this.client) throw new Error('Not connected');
    return this.client;
  }
  async close() {
    await this.client?.close().catch(() => undefined);
    this.client = undefined;
  }
  async mongoDb(db: string) {
    return this.c.db(db);
  }
  async version() {
    const r = await this.c.db('admin').command({ buildInfo: 1 });
    return String(r.version);
  }
  async databases() {
    const r = await this.c.db('admin').admin().listDatabases({ nameOnly: true });
    return r.databases.map((d) => d.name).sort();
  }
  async tables(db: string) {
    const cols = await this.c.db(db).listCollections({}, { nameOnly: true }).toArray();
    return cols.map((x) => x.name).sort();
  }
  async columns(db: string, table: string): Promise<ColumnInfo[]> {
    const docs = await this.c.db(db).collection(table).find({}).limit(20).toArray();
    const types = new Map<string, Set<string>>();
    for (const d of docs) {
      for (const [k, v] of Object.entries(d)) {
        const t =
          v === null ? 'null'
          : Array.isArray(v) ? 'array'
          : v instanceof Date ? 'date'
          : typeof v === 'object' ? ((v as { _bsontype?: string })._bsontype ?? 'object').toLowerCase()
          : typeof v;
        if (!types.has(k)) types.set(k, new Set());
        types.get(k)!.add(t);
      }
    }
    if (!types.has('_id')) types.set('_id', new Set(['objectid']));
    return [...types.entries()]
      .sort(([a], [b]) => (a === '_id' ? -1 : b === '_id' ? 1 : a.localeCompare(b)))
      .map(([name, t]) => ({
        name,
        type: [...t].join(' | '),
        nullable: name !== '_id',
        key: name === '_id' ? 'PRI' : undefined,
      }));
  }
  async query(text: string, database?: string): Promise<QueryResult> {
    const start = Date.now();
    const db = this.c.db(database || this.cfg.database || 'test');
    const stmt = parseMongoStatement(text);
    const { signal } = (this.stop = new AbortController());
    const done = (rows: Record<string, unknown>[], affectedRows?: number): QueryResult => {
      const cols: string[] = [];
      for (const r of rows.slice(0, 200)) for (const k of Object.keys(r)) if (!cols.includes(k)) cols.push(k);
      return { columns: cols, rows, affectedRows, durationMs: Date.now() - start, sql: text };
    };
    const asRows = (v: unknown): Record<string, unknown>[] =>
      Array.isArray(v)
        ? v.map((x) => (x && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : { value: x }))
        : v && typeof v === 'object' ? [v as Record<string, unknown>] : [{ value: v }];

    if (stmt.collection === null) {
      return done(asRows(await db.command(stmt.args[0] as Record<string, unknown>, { signal })));
    }
    const col = db.collection(stmt.collection);
    const [a, b] = stmt.args as Record<string, unknown>[];
    switch (stmt.method) {
      case 'find':
      case 'findOne': {
        let cur = col.find(a ?? {}, { ...(b ? { projection: b } : {}), signal });
        let lim = stmt.method === 'findOne' ? 1 : 0;
        for (const ch of stmt.chain) {
          const arg = ch.args[0];
          if (ch.name === 'limit') lim = Number(arg);
          else if (ch.name === 'skip') cur = cur.skip(Number(arg));
          else if (ch.name === 'sort') cur = cur.sort(arg as Record<string, 1 | -1>);
          else if (ch.name === 'project') cur = cur.project(arg as Record<string, unknown>);
          else throw new Error(`Unsupported cursor method: ${ch.name}`);
        }
        cur = cur.limit(lim || 100);
        return done(await cur.toArray());
      }
      case 'aggregate':
        return done(await col.aggregate(stmt.args[0] as Record<string, unknown>[], { signal }).toArray());
      case 'countDocuments':
      case 'count':
        return done([{ count: await col.countDocuments(a ?? {}, { signal }) }]);
      case 'distinct':
        return done(asRows(await col.distinct(String(stmt.args[0]), (stmt.args[1] as Record<string, unknown>) ?? {})));
      case 'insertOne': {
        const r = await col.insertOne(a);
        return done([{ insertedId: r.insertedId }], 1);
      }
      case 'insertMany': {
        const r = await col.insertMany(stmt.args[0] as Record<string, unknown>[]);
        return done([], r.insertedCount);
      }
      case 'updateOne':
      case 'updateMany': {
        const r = await col[stmt.method](a, b, (stmt.args[2] as object) ?? {});
        return done([{ matched: r.matchedCount, modified: r.modifiedCount, upsertedId: r.upsertedId }], r.modifiedCount);
      }
      case 'replaceOne': {
        const r = await col.replaceOne(a, b);
        return done([{ matched: r.matchedCount, modified: r.modifiedCount }], r.modifiedCount);
      }
      case 'deleteOne':
      case 'deleteMany': {
        const r = await col[stmt.method](a ?? {});
        return done([], r.deletedCount);
      }
      default:
        throw new Error(`Unsupported method: ${stmt.method}`);
    }
  }
  async cancel() {
    this.stop?.abort(new Error('Stopped by you.'));
  }
  quoteTable(t: string) {
    return t;
  }
  displayName(t: string) {
    return t;
  }
  previewQuery(t: string, limit: number) {
    return `db.getCollection(${JSON.stringify(t)}).find({}).limit(${limit})`;
  }
  async editInfo(): Promise<EditInfo> {
    return { keys: ['_id'] };
  }
  async updateRows(db: string, t: string, items: RowUpdate[]) {
    await sequential(items, (i) => this.updateRow(db, t, i.key, i.changes));
  }
  async updateRow(db: string, t: string, key: Record<string, unknown>, changes: Record<string, unknown>) {
    // $setField treats names literally, so "a.b" and "$x" do not hit another field
    const input = Object.entries(changes).reduce<unknown>(
      (doc, [field, value]) => ({ $setField: { field: { $literal: field }, input: doc, value: this.typed(field, value) } }), '$$ROOT');
    const r = await this.c.db(db).collection(t).updateOne({ _id: key._id as never }, [{ $replaceWith: input as never }]);
    return r.matchedCount;
  }
  /** a whole number keeps the number type (int, long, double, decimal) the field has now */
  private typed(field: string, value: unknown): unknown {
    if (typeof value !== 'number' || !Number.isInteger(value)) return { $literal: value };
    const cur = { $type: { $getField: { field: { $literal: field }, input: '$$ROOT' } } };
    const lit = { $literal: value };
    return {
      $switch: {
        branches: [
          { case: { $eq: [cur, 'long'] }, then: { $toLong: lit } },
          { case: { $eq: [cur, 'double'] }, then: { $toDouble: lit } },
          { case: { $eq: [cur, 'decimal'] }, then: { $toDecimal: lit } },
          { case: { $eq: [cur, 'int'] }, then: { $cond: [{ $and: [{ $gte: [lit, -2147483648] }, { $lte: [lit, 2147483647] }] }, { $toInt: lit }, { $toLong: lit }] } },
        ],
        default: lit,
      },
    };
  }
  quoteIdent(n: string) {
    return n;
  }
}

/** Driver that opens an SSH tunnel first and points the inner driver at its local port. */
class TunneledDriver implements Driver {
  private tunnel?: Tunnel;
  private inner?: Driver;
  private readonly plain: Driver;
  constructor(private readonly cfg: ConnectionConfig) {
    this.plain = createPlainDriver(cfg);
  }
  private get d() {
    if (!this.inner) throw new Error('Not connected');
    return this.inner;
  }
  async connect() {
    this.tunnel = await openTunnel(this.cfg);
    try {
      this.inner = createPlainDriver({
        ...this.cfg,
        host: '127.0.0.1',
        port: this.tunnel.port,
        socketPath: undefined,
        tlsServerName: this.cfg.host,
        ssh: undefined,
      });
      await this.inner.connect();
    } catch (e) {
      await this.close(true);
      throw e;
    }
  }
  async close(keepLost = false) {
    await this.inner?.close(keepLost).catch(() => undefined);
    this.inner = undefined;
    await this.tunnel?.close().catch(() => undefined);
    this.tunnel = undefined;
  }
  version() { return this.d.version(); }
  databases() { return this.d.databases(); }
  tables(db: string) { return this.d.tables(db); }
  columns(db: string, t: string) { return this.d.columns(db, t); }
  query(sql: string, db?: string, opts?: QueryOptions) { return this.d.query(sql, db, opts); }
  async cancel() { await this.d.cancel?.(); }
  quoteIdent(n: string) { return this.plain.quoteIdent(n); }
  quoteTable(t: string, db?: string) { return this.plain.quoteTable(t, db); }
  displayName(t: string) { return this.plain.displayName(t); }
  previewQuery(t: string, l: number, db?: string) { return this.plain.previewQuery(t, l, db); }
  get atomicBatch() { return this.plain.atomicBatch; }
  editInfo(db: string, t: string) { return this.d.editInfo(db, t); }
  updateRows(db: string, t: string, items: RowUpdate[]) { return this.d.updateRows(db, t, items); }
  updateRow(db: string, t: string, k: Record<string, unknown>, c: Record<string, unknown>) { return this.d.updateRow(db, t, k, c); }
  async transfer(db: string) {
    if (!this.d.transfer) throw new Error('This database has no export or import here.');
    return this.d.transfer(db);
  }
  async deleteRows(db: string, t: string, keys: Record<string, unknown>[]) {
    if (!this.d.deleteRows) throw new Error('Rows of this database cannot be deleted here.');
    await this.d.deleteRows(db, t, keys);
  }
  async runDdl(db: string, sql: string) {
    if (!this.d.runDdl) throw new Error('This database cannot be changed here.');
    await this.d.runDdl(db, sql);
  }
  binlog: ReadLog = async (...a) => {
    if (!this.d.binlog) throw new Error('This database has no binary log.');
    return this.d.binlog(...a);
  };
  async redisSession(db: string) {
    if (!this.d.redisSession) throw new Error('This is not a Redis connection.');
    return this.d.redisSession(db);
  }
  async mongoDb(db: string) {
    if (!this.d.mongoDb) throw new Error('This is not a MongoDB connection.');
    return this.d.mongoDb(db);
  }
}

function createPlainDriver(cfg: ConnectionConfig): Driver {
  switch (cfg.type) {
    case 'postgres':
      return new PostgresDriver(cfg);
    case 'mongodb':
      return new MongoDriver(cfg);
    case 'sqlserver':
      return new MssqlDriver(cfg);
    case 'oracle':
      return new OracleDriver(cfg);
    case 'redis':
      return new RedisDriver(cfg);
    default:
      return new MysqlDriver(cfg);
  }
}

/** One connection holds one current database, so calls must not overlap. */
function serialize(d: Driver): Driver {
  let tail: Promise<unknown> = Promise.resolve();
  let now: Run | undefined;
  let runs = 0;
  let reads = 0;
  const queued = new Set(['version', 'databases', 'tables', 'columns', 'query', 'editInfo', 'updateRow', 'updateRows', 'deleteRows']);
  return new Proxy(d, {
    get(target, prop) {
      if (prop === 'load') return () => (runs ? 'run' : reads ? 'read' : undefined);
      const v = Reflect.get(target, prop, target);
      if (typeof v !== 'function') return v;
      if (prop === 'cancel') {
        return async (run?: Run) => {
          if (run) run.stopped = true;
          // another statement may be running here; only the one that was meant is stopped
          if (run && now === run) await v.call(target);
        };
      }
      // its own connection, so nothing waits for it; but the driver must not be closed meanwhile
      if (prop === 'runDdl' || prop === 'binlog') {
        return async (...args: unknown[]) => {
          reads++;
          try {
            return await v.apply(target, args);
          } finally {
            reads--;
          }
        };
      }
      if (!queued.has(String(prop))) return v.bind(target);
      return (...args: unknown[]) => {
        const mine = prop === 'query' ? (args[2] as QueryOptions | undefined)?.run : undefined;
        if (mine) runs++;
        else if (prop !== 'version') reads++;
        const run = tail.then(async () => {
          if (mine?.stopped) throw new Error('Stopped by you.');
          now = mine;
          try {
            return await v.apply(target, args);
          } finally {
            now = undefined;
          }
        });
        tail = run.catch(() => undefined).then(() => {
          if (mine) runs--;
          else if (prop !== 'version') reads--;
        });
        return run;
      };
    },
  });
}

export function createDriver(cfg: ConnectionConfig): Driver {
  const bad = hostProblem(cfg.host) || (cfg.ssh?.enabled ? hostProblem(cfg.ssh.host) : undefined);
  if (bad) throw new Error(bad);
  const d = serialize(cfg.ssh?.enabled ? new TunneledDriver(cfg) : createPlainDriver(cfg));
  return cfg.readOnly ? readOnlyDriver(d, cfg) : d;
}

/** Add a plain hint to a certificate error, so the user knows which setting to change. */
export function tlsHint(cfg: ConnectionConfig, e: unknown): Error {
  const err = e instanceof Error ? e : new Error(String(e));
  if (!cfg.ssl) return err;
  if (cfg.sslAllowSelfSigned === false && /self[- ]signed|unable to (verify|get local issuer)|certificate (has expired|verify failed)|unknown ca|UNABLE_TO_VERIFY|DEPTH_ZERO/i.test(err.message)) {
    err.message += '\n\nHint: the server certificate is not trusted. For a test server, edit the connection and tick "Accept a self-signed certificate".';
  } else if (/altnames|hostname\/ip does not match|Hostname\/IP|does not match certificate|ERR_TLS_CERT_ALTNAME/i.test(err.message)) {
    err.message += '\n\nHint: the certificate was made for a different name. Connect with the name written in the certificate instead of the address you used.';
  }
  return err;
}

/** extra connections of one saved connection, used by the sidebar and the pages while a query runs on the first one */
const LANES = ['#2', '#3', '#4'];
/** an extra connection that was not used for this long is closed */
const IDLE_MS = 5 * 60_000;

/** Keeps the open drivers: one per connection id, and extra ones for reading while that one is busy. */
export class DriverPool {
  private drivers = new Map<string, Promise<Driver>>();
  private readOnly = new Map<string, boolean>();
  private idle = new Map<string, NodeJS.Timeout>();

  async get(cfg: ConnectionConfig): Promise<Driver> {
    // read-only can be turned on in another window: a driver that may write must not stay in use
    if (this.drivers.has(cfg.id) && this.readOnly.get(cfg.id) !== !!cfg.readOnly) await this.close(cfg.id, true);
    const old = this.drivers.get(cfg.id);
    // a connection the server closed must be replaced, not reused
    // 25P02: the connection is fine, the user's transaction has failed and waits for ROLLBACK. Replacing it would run the next statement outside the transaction
    const alive = (d: Driver) => {
      const load = d.load?.();
      // its query shows soon enough whether the line works; asking now would only wait for it
      return load === 'run' ? Promise.resolve('') : withDeadline(load ? 3 * ALIVE_MS : ALIVE_MS, d.version());
    };
    if (old && !(await old.then(alive).then(() => true, (e) => (e as { code?: string }).code === '25P02')) && this.drivers.get(cfg.id) === old) await this.closeOne(cfg.id, true);
    let p = this.drivers.get(cfg.id);
    if (!p) {
      p = (async () => {
        const d = createDriver(await located(cfg));
        try {
          await d.connect();
        } catch (e) {
          throw tlsHint(cfg, e);
        }
        return d;
      })();
      p.catch(() => { if (this.drivers.get(cfg.id) === p) this.drivers.delete(cfg.id); });
      this.drivers.set(cfg.id, p);
      this.readOnly.set(cfg.id, !!cfg.readOnly);
    }
    return p;
  }

  private async load(id: string) {
    return (await this.drivers.get(id)?.catch(() => undefined))?.load?.();
  }

  /**
   * For reading: a connection on which no query of the user runs, so that lists and tables do not wait for it.
   * An extra connection is closed when it was not used for some time: do not keep the driver, ask again.
   * `apart`: never the first one, where a transaction of the user may be open.
   */
  async browse(cfg: ConnectionConfig, apart = false): Promise<Driver> {
    if (!apart && (await this.load(cfg.id)) !== 'run') return this.get(cfg);
    let id = cfg.id + LANES[0];
    for (const lane of LANES) {
      if ((await this.load(cfg.id + lane)) === 'run') continue;
      id = cfg.id + lane;
      break;
    }
    this.closeLater(id);
    return this.get({ ...cfg, id });
  }

  private closeLater(id: string) {
    clearTimeout(this.idle.get(id));
    const timer = setTimeout(async () => {
      if (await this.load(id)) this.closeLater(id);
      else await this.close(id);
    }, IDLE_MS);
    timer.unref();
    this.idle.set(id, timer);
  }

  /** The sidebar could not use its connection. Those on which a query of the user runs go on. */
  async drop(id: string) {
    const all = [id, ...LANES.map((l) => id + l)].filter((x) => this.drivers.has(x));
    await Promise.all(all.map(async (x) => { if ((await this.load(x)) !== 'run') await this.closeOne(x, true); }));
  }

  async close(id: string, keepLost = false) {
    await Promise.all([id, ...LANES.map((l) => id + l)].map((x) => this.closeOne(x, keepLost)));
  }

  private async closeOne(id: string, keepLost: boolean) {
    clearTimeout(this.idle.get(id));
    this.idle.delete(id);
    const p = this.drivers.get(id);
    this.drivers.delete(id);
    if (p) await (await p.catch(() => undefined))?.close(keepLost);
  }

  has(id: string) {
    return this.drivers.has(id);
  }

  async closeAll() {
    await Promise.all([...this.drivers.keys()].map((id) => this.close(id)));
  }
}

export async function testConnection(cfg: ConnectionConfig): Promise<string> {
  const d = createDriver(await located(cfg));
  try {
    await d.connect();
    return await d.version();
  } catch (e) {
    throw tlsHint(cfg, e);
  } finally {
    await d.close(true); // only a test: what another connection still has to report stays
  }
}
