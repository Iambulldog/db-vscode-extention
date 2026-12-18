import * as mysql from 'mysql2/promise';
import { Client as PgClient } from 'pg';
import { MongoClient } from 'mongodb';
import { parseMongoStatement } from './mongoQuery';
import { openTunnel, Tunnel } from './tunnel';
import { MssqlDriver, OracleDriver, RedisDriver } from './moreDrivers';
import { ColumnInfo, ConnectionConfig, QueryResult } from './types';

export interface Driver {
  connect(): Promise<void>;
  close(): Promise<void>;
  version(): Promise<string>;
  databases(): Promise<string[]>;
  tables(database: string): Promise<string[]>;
  columns(database: string, table: string): Promise<ColumnInfo[]>;
  query(sql: string, database?: string): Promise<QueryResult>;
  quoteIdent(name: string): string;
  /** statement that previews the first rows of a table / collection */
  previewQuery(table: string, limit: number): string;
  /** key columns that identify one row, or null when the table cannot be edited safely */
  editInfo(database: string, table: string): Promise<string[] | null>;
  /** update one row identified by `key`; returns the number of rows changed */
  updateRow(
    database: string,
    table: string,
    key: Record<string, unknown>,
    changes: Record<string, unknown>,
  ): Promise<number>;
}

class MysqlDriver implements Driver {
  private conn?: mysql.Connection;
  constructor(private readonly cfg: ConnectionConfig) {}

  async connect() {
    this.conn = await mysql.createConnection({
      host: this.cfg.socketPath ? undefined : this.cfg.host,
      port: this.cfg.port,
      socketPath: this.cfg.socketPath || undefined,
      user: this.cfg.username,
      password: this.cfg.password,
      database: this.cfg.database || undefined,
      connectTimeout: (this.cfg.connectTimeout ?? 10) * 1000,
      ssl: this.cfg.ssl ? { rejectUnauthorized: false } : undefined,
      multipleStatements: false,
      allowPublicKeyRetrieval: true,
      dateStrings: true,
    });
  }
  private get c() {
    if (!this.conn) throw new Error('Not connected');
    return this.conn;
  }
  async close() {
    await this.conn?.end().catch(() => undefined);
    this.conn = undefined;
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
    if (database) await this.c.query(`USE ${this.quoteIdent(database)}`);
    const start = Date.now();
    const [result, fields] = await this.c.query(sql);
    const durationMs = Date.now() - start;
    if (Array.isArray(result)) {
      return {
        columns: (fields ?? []).map((f) => f.name),
        rows: result as Record<string, unknown>[],
        durationMs,
        sql,
      };
    }
    return {
      columns: [],
      rows: [],
      affectedRows: (result as mysql.ResultSetHeader).affectedRows,
      durationMs,
      sql,
    };
  }
  previewQuery(t: string, limit: number) {
    return `SELECT * FROM ${this.quoteIdent(t)} LIMIT ${limit}`;
  }
  async editInfo(db: string, t: string) {
    const keys = (await this.columns(db, t)).filter((c) => c.key === 'PRI').map((c) => c.name);
    return keys.length ? keys : null;
  }
  async updateRow(db: string, t: string, key: Record<string, unknown>, changes: Record<string, unknown>) {
    const ks = Object.keys(key);
    const cs = Object.keys(changes);
    const sql = `UPDATE ${this.quoteIdent(db)}.${this.quoteIdent(t)} SET ${cs.map((c) => this.quoteIdent(c) + ' = ?').join(', ')} WHERE ${ks.map((k) => this.quoteIdent(k) + ' = ?').join(' AND ')}`;
    const [r] = await this.c.query(sql, [...cs.map((c) => changes[c]), ...ks.map((k) => key[k])]);
    return (r as mysql.ResultSetHeader).affectedRows;
  }
  quoteIdent(n: string) {
    return '`' + n.replace(/`/g, '``') + '`';
  }
}

class PostgresDriver implements Driver {
  private client?: PgClient;
  private currentDb?: string;
  constructor(private readonly cfg: ConnectionConfig) {}

  private async open(database?: string) {
    await this.client?.end().catch(() => undefined);
    this.client = new PgClient({
      host: this.cfg.socketPath || this.cfg.host,
      port: this.cfg.port,
      user: this.cfg.username,
      password: this.cfg.password,
      database: database || this.cfg.database || 'postgres',
      connectionTimeoutMillis: (this.cfg.connectTimeout ?? 10) * 1000,
      ssl: this.cfg.ssl ? { rejectUnauthorized: false } : undefined,
    });
    await this.client.connect();
    this.currentDb = database || this.cfg.database || 'postgres';
  }
  connect() {
    return this.open();
  }
  private async use(db?: string) {
    if (db && db !== this.currentDb) await this.open(db);
    if (!this.client) throw new Error('Not connected');
    return this.client;
  }
  async close() {
    await this.client?.end().catch(() => undefined);
    this.client = undefined;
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
    const r = await c.query(
      `SELECT table_schema, table_name FROM information_schema.tables
       WHERE table_schema NOT IN ('pg_catalog','information_schema')
       ORDER BY table_schema, table_name`,
    );
    return r.rows.map((x) =>
      x.table_schema === 'public' ? String(x.table_name) : `${x.table_schema}.${x.table_name}`,
    );
  }
  async columns(db: string, table: string) {
    const c = await this.use(db);
    const [schema, name] = table.includes('.') ? table.split('.', 2) : ['public', table];
    const r = await c.query(
      `SELECT c.column_name, c.data_type, c.is_nullable,
         (SELECT 'PRI' FROM information_schema.key_column_usage k
            JOIN information_schema.table_constraints tc
              ON tc.constraint_name = k.constraint_name AND tc.table_schema = k.table_schema
           WHERE tc.constraint_type = 'PRIMARY KEY' AND k.table_schema = c.table_schema
             AND k.table_name = c.table_name AND k.column_name = c.column_name LIMIT 1) AS k
       FROM information_schema.columns c
       WHERE c.table_schema = $1 AND c.table_name = $2 ORDER BY c.ordinal_position`,
      [schema, name],
    );
    return r.rows.map((x) => ({
      name: String(x.column_name),
      type: String(x.data_type),
      nullable: x.is_nullable === 'YES',
      key: x.k ?? undefined,
    }));
  }
  async query(sql: string, database?: string): Promise<QueryResult> {
    const c = await this.use(database);
    const start = Date.now();
    const r = await c.query(sql);
    const last = Array.isArray(r) ? r[r.length - 1] : r;
    return {
      columns: (last.fields ?? []).map((f: { name: string }) => f.name),
      rows: last.rows ?? [],
      affectedRows: last.fields?.length ? undefined : last.rowCount ?? undefined,
      durationMs: Date.now() - start,
      sql,
    };
  }
  previewQuery(t: string, limit: number) {
    return `SELECT * FROM ${this.quoteIdent(t)} LIMIT ${limit}`;
  }
  async editInfo(db: string, t: string) {
    const keys = (await this.columns(db, t)).filter((c) => c.key === 'PRI').map((c) => c.name);
    return keys.length ? keys : null;
  }
  async updateRow(db: string, t: string, key: Record<string, unknown>, changes: Record<string, unknown>) {
    const c = await this.use(db);
    const ks = Object.keys(key);
    const cs = Object.keys(changes);
    const q = (n: string) => '"' + n.replace(/"/g, '""') + '"';
    const sql = `UPDATE ${this.quoteIdent(t)} SET ${cs.map((x, i) => `${q(x)} = $${i + 1}`).join(', ')} WHERE ${ks.map((x, i) => `${q(x)} = $${cs.length + i + 1}`).join(' AND ')}`;
    const r = await c.query(sql, [...cs.map((x) => changes[x]), ...ks.map((x) => key[x])]);
    return r.rowCount ?? 0;
  }
  quoteIdent(n: string) {
    return n
      .split('.')
      .map((p) => '"' + p.replace(/"/g, '""') + '"')
      .join('.');
  }
}

class MongoDriver implements Driver {
  private client?: MongoClient;
  constructor(private readonly cfg: ConnectionConfig) {}

  async connect() {
    const c = this.cfg;
    const timeout = (c.connectTimeout ?? 10) * 1000;
    const auth = c.username ? { username: c.username, password: c.password ?? '' } : undefined;
    this.client = new MongoClient(`mongodb://${encodeURIComponent(c.host)}:${c.port}`, {
      auth,
      authSource: c.database || 'admin',
      tls: c.ssl || undefined,
      tlsAllowInvalidCertificates: c.ssl || undefined,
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
      return done(asRows(await db.command(stmt.args[0] as Record<string, unknown>)));
    }
    const col = db.collection(stmt.collection);
    const [a, b] = stmt.args as Record<string, unknown>[];
    switch (stmt.method) {
      case 'find':
      case 'findOne': {
        let cur = col.find(a ?? {}, b ? { projection: b } : undefined);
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
        return done(await col.aggregate(stmt.args[0] as Record<string, unknown>[]).toArray());
      case 'countDocuments':
      case 'count':
        return done([{ count: await col.countDocuments(a ?? {}) }]);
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
  previewQuery(t: string, limit: number) {
    return `db.getCollection(${JSON.stringify(t)}).find({}).limit(${limit})`;
  }
  async editInfo() {
    return ['_id'];
  }
  async updateRow(db: string, t: string, key: Record<string, unknown>, changes: Record<string, unknown>) {
    const r = await this.c.db(db).collection(t).updateOne({ _id: key._id as never }, { $set: changes });
    return r.matchedCount;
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
        ssh: undefined,
      });
      await this.inner.connect();
    } catch (e) {
      await this.close();
      throw e;
    }
  }
  async close() {
    await this.inner?.close().catch(() => undefined);
    this.inner = undefined;
    await this.tunnel?.close().catch(() => undefined);
    this.tunnel = undefined;
  }
  version() { return this.d.version(); }
  databases() { return this.d.databases(); }
  tables(db: string) { return this.d.tables(db); }
  columns(db: string, t: string) { return this.d.columns(db, t); }
  query(sql: string, db?: string) { return this.d.query(sql, db); }
  quoteIdent(n: string) { return this.plain.quoteIdent(n); }
  previewQuery(t: string, l: number) { return this.plain.previewQuery(t, l); }
  editInfo(db: string, t: string) { return this.d.editInfo(db, t); }
  updateRow(db: string, t: string, k: Record<string, unknown>, c: Record<string, unknown>) { return this.d.updateRow(db, t, k, c); }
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

export function createDriver(cfg: ConnectionConfig): Driver {
  return cfg.ssh?.enabled ? new TunneledDriver(cfg) : createPlainDriver(cfg);
}

/** Keeps one open driver per connection id. */
export class DriverPool {
  private drivers = new Map<string, Promise<Driver>>();

  get(cfg: ConnectionConfig): Promise<Driver> {
    let p = this.drivers.get(cfg.id);
    if (!p) {
      p = (async () => {
        const d = createDriver(cfg);
        await d.connect();
        return d;
      })();
      p.catch(() => this.drivers.delete(cfg.id));
      this.drivers.set(cfg.id, p);
    }
    return p;
  }

  async close(id: string) {
    const p = this.drivers.get(id);
    this.drivers.delete(id);
    if (p) await (await p.catch(() => undefined))?.close();
  }

  has(id: string) {
    return this.drivers.has(id);
  }

  async closeAll() {
    await Promise.all([...this.drivers.keys()].map((id) => this.close(id)));
  }
}

export async function testConnection(cfg: ConnectionConfig): Promise<string> {
  const d = createDriver(cfg);
  try {
    await d.connect();
    return await d.version();
  } finally {
    await d.close();
  }
}
