import * as sql from 'mssql';
import oracledb = require('oracledb');
import { createClient } from 'redis';
import type { Driver } from './drivers';
import { ColumnInfo, ConnectionConfig, QueryResult } from './types';

/* ───────────────────────── SQL Server ───────────────────────── */

const br = (n: string) => '[' + n.replace(/]/g, ']]') + ']';

/** [db].[schema].[table]; a table without a schema lives in dbo */
const mssqlFull = (db: string, t: string) => {
  const parts = t.split('.');
  return [db, parts.length > 1 ? parts[0] : 'dbo', parts[parts.length - 1]].map(br).join('.');
};

export class MssqlDriver implements Driver {
  private pool?: sql.ConnectionPool;
  constructor(private readonly cfg: ConnectionConfig) {}

  async connect() {
    const c = this.cfg;
    const timeout = (c.connectTimeout ?? 10) * 1000;
    this.pool = await new sql.ConnectionPool({
      server: c.host,
      port: c.port,
      user: c.username || undefined,
      password: c.password,
      database: c.database || undefined,
      connectionTimeout: timeout,
      requestTimeout: 0,
      pool: { max: 1, min: 1 },
      options: { encrypt: !!c.ssl, trustServerCertificate: true },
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
    return r.recordset.map((x) => (x.sch === 'dbo' ? String(x.tbl) : `${x.sch}.${x.tbl}`));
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
  async query(text: string, database?: string): Promise<QueryResult> {
    const start = Date.now();
    const r = await this.p.request().query((database ? `USE ${br(database)};\n` : '') + text);
    const rs = r.recordset;
    const durationMs = Date.now() - start;
    if (rs && rs.columns && Object.keys(rs.columns).length) {
      return { columns: Object.keys(rs.columns), rows: [...rs] as Record<string, unknown>[], durationMs, sql: text };
    }
    const affected = (r.rowsAffected ?? []).reduce((a, b) => a + b, 0);
    return { columns: [], rows: [], affectedRows: affected, durationMs, sql: text };
  }
  previewQuery(t: string, limit: number) {
    return `SELECT TOP ${limit} * FROM ${this.quoteIdent(t)}`;
  }
  quoteIdent(n: string) {
    return n.split('.').map(br).join('.');
  }
  async editInfo(db: string, t: string) {
    const keys = (await this.columns(db, t)).filter((c) => c.key === 'PRI').map((c) => c.name);
    return keys.length ? keys : null;
  }
  async updateRow(db: string, t: string, key: Record<string, unknown>, changes: Record<string, unknown>) {
    const ks = Object.keys(key);
    const cs = Object.keys(changes);
    const req = this.p.request();
    cs.forEach((c, i) => req.input(`c${i}`, changes[c] as never));
    ks.forEach((k, i) => req.input(`k${i}`, key[k] as never));
    const stmt = `UPDATE ${mssqlFull(db, t)} SET ${cs.map((c, i) => `${br(c)} = @c${i}`).join(', ')} WHERE ${ks.map((k, i) => `${br(k)} = @k${i}`).join(' AND ')}`;
    const r = await req.query(stmt);
    return (r.rowsAffected ?? []).reduce((a, b) => a + b, 0);
  }
}

/* ───────────────────────── Oracle (thin mode, no client needed) ───────────────────────── */

oracledb.outFormat = oracledb.OUT_FORMAT_OBJECT;
oracledb.fetchAsString = [oracledb.CLOB];

const dq = (n: string) => '"' + n.replace(/"/g, '""') + '"';

export class OracleDriver implements Driver {
  private conn?: oracledb.Connection;
  constructor(private readonly cfg: ConnectionConfig) {}

  async connect() {
    const c = this.cfg;
    if (!c.database) throw new Error('Oracle needs the service name in the Database field (for example XEPDB1 or FREEPDB1).');
    this.conn = await oracledb.getConnection({
      user: c.username,
      password: c.password,
      connectString: `${c.ssl ? 'tcps://' : ''}${c.host}:${c.port}/${c.database}`,
      connectTimeout: c.connectTimeout ?? 10,
    } as oracledb.ConnectionAttributes);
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
    return this.c.oracleServerVersionString ?? String(this.c.oracleServerVersion);
  }
  async databases() {
    // In Oracle a "database" in the tree is a schema (user)
    const r = await this.c.execute<{ USERNAME: string }>('SELECT username FROM all_users ORDER BY username');
    const names = (r.rows ?? []).map((x) => x.USERNAME);
    const me = this.cfg.username.toUpperCase();
    return [...names.filter((n) => n === me), ...names.filter((n) => n !== me)];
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
  async query(text: string, schema?: string): Promise<QueryResult> {
    if (schema) await this.c.execute(`ALTER SESSION SET CURRENT_SCHEMA = ${dq(schema)}`);
    const start = Date.now();
    const r = await this.c.execute(text.replace(/;\s*$/, ''), [], { autoCommit: true, maxRows: 1000 });
    const durationMs = Date.now() - start;
    if (r.metaData?.length) {
      return {
        columns: r.metaData.map((m) => m.name),
        rows: (r.rows ?? []) as Record<string, unknown>[],
        durationMs,
        sql: text,
      };
    }
    return { columns: [], rows: [], affectedRows: r.rowsAffected ?? 0, durationMs, sql: text };
  }
  previewQuery(t: string, limit: number) {
    return `SELECT * FROM ${dq(t)} FETCH FIRST ${limit} ROWS ONLY`;
  }
  quoteIdent(n: string) {
    return dq(n);
  }
  async editInfo(owner: string, t: string) {
    const keys = (await this.columns(owner, t)).filter((c) => c.key === 'PRI').map((c) => c.name);
    return keys.length ? keys : null;
  }
  async updateRow(owner: string, t: string, key: Record<string, unknown>, changes: Record<string, unknown>) {
    const ks = Object.keys(key);
    const cs = Object.keys(changes);
    const binds: Record<string, unknown> = {};
    cs.forEach((c, i) => (binds[`c${i}`] = changes[c]));
    ks.forEach((k, i) => (binds[`k${i}`] = key[k]));
    const stmt = `UPDATE ${dq(owner)}.${dq(t)} SET ${cs.map((c, i) => `${dq(c)} = :c${i}`).join(', ')} WHERE ${ks.map((k, i) => `${dq(k)} = :k${i}`).join(' AND ')}`;
    const r = await this.c.execute(stmt, binds as oracledb.BindParameters, { autoCommit: true });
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
        cur += n === 'n' ? '\n' : n === 't' ? '\t' : n;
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
  private client?: { sendCommand(a: string[]): Promise<unknown>; quit(): Promise<unknown> };
  private db = -1;
  constructor(private readonly cfg: ConnectionConfig) {}

  async connect() {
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
        ...(c.ssl ? { tls: true, rejectUnauthorized: false } : {}),
      } as never,
    });
    client.on('error', () => undefined);
    await client.connect();
    this.client = client as unknown as RedisDriver['client'];
    this.db = -1;
    await this.select(c.database || '0');
  }
  private get r() {
    if (!this.client) throw new Error('Not connected');
    return this.client;
  }
  private send(args: string[]): Promise<Reply> {
    return this.r.sendCommand(args);
  }
  private async select(db?: string) {
    const n = Number(db ?? 0);
    if (!Number.isInteger(n) || n < 0) throw new Error(`Invalid database index: ${db}`);
    if (n !== this.db) {
      await this.send(['SELECT', String(n)]);
      this.db = n;
    }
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
  async editInfo(db: string, key: string) {
    await this.select(db);
    const type = String(await this.send(['TYPE', key]));
    return type === 'string' ? ['key'] : type === 'hash' ? ['field'] : null;
  }
  async updateRow(db: string, key: string, k: Record<string, unknown>, changes: Record<string, unknown>) {
    await this.select(db);
    const value = String(changes.value);
    if ('field' in k) await this.send(['HSET', key, String(k.field), value]);
    else await this.send(['SET', key, value, 'KEEPTTL']);
    return 1;
  }
}
