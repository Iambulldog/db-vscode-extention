import type * as mysql from 'mysql2/promise';
import type { Client as PgClient } from 'pg';
import { SqlExpr } from './cellTools';
import { Dialect, Raw, Statement } from './dataFormat';

export interface TransferColumn {
  name: string;
  type: string;
  key: boolean;
  /** the server computes it, so it cannot be written */
  generated: boolean;
  /** numbers the server normally refuses to take: GENERATED ALWAYS AS IDENTITY, or IDENTITY in SQL Server */
  always?: boolean;
  /** PostgreSQL: the sequence that numbers this column */
  sequence?: string;
}

export interface TransferTable {
  columns: TransferColumn[];
  /** a failed import can be undone */
  transactional: boolean;
  view: boolean;
}

export type Conflict = 'stop' | 'skip' | 'update';

/** A connection of its own for export and import, so neither the sidebar nor an open transaction of the user is touched. */
export interface Transfer {
  readonly dialect: Dialect;
  /** an import can skip or update rows that already exist */
  readonly conflicts: boolean;
  /** make this the current database */
  enter(db: string): Promise<void>;
  /** how a column is read, so that its value comes back exactly */
  expr(column: TransferColumn): string;
  /** rows in one INSERT */
  maxRows(columns: number): number;
  table(quoted: string, db: string, name: string): Promise<TransferTable>;
  /** start a read that sees one fixed state of the data; utc: timestamps in UTC, as the SQL file says */
  beginRead(utc: boolean): Promise<void>;
  read(sql: string): AsyncGenerator<{ columns: string[]; rows: unknown[][] }>;
  ask(sql: string): Promise<Record<string, unknown>[]>;
  beginWrite(): Promise<void>;
  insert(quoted: string, columns: TransferColumn[], rows: unknown[][], conflict: Conflict, keys: string[]): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  /** move the sequences past the imported numbers */
  afterImport(quoted: string, columns: TransferColumn[]): Promise<void>;
  /** run the statements of a file; `step` is called before each one. `atOnce`: save all or nothing, where the server can */
  script(statements: AsyncIterable<Statement>, atOnce: boolean, step: (i: number, line: number) => void): Promise<void>;
  /** stop the statement that is running */
  cancel(): Promise<void>;
  close(): Promise<void>;
}

const my = (n: string) => '`' + n.replace(/`/g, '``') + '`';
const pq = (n: string) => '"' + n.replace(/"/g, '""') + '"';

export class MysqlTransfer implements Transfer {
  readonly dialect = 'mysql';
  readonly conflicts = true;
  expr(c: TransferColumn) { return my(c.name); }
  maxRows(n: number) { return Math.min(500, Math.floor(60_000 / n)); }
  async enter(db: string) { await this.c.query(`USE ${my(db)}`); }
  constructor(private readonly c: mysql.Connection, private readonly other: () => Promise<mysql.Connection>) {}

  async table(_quoted: string, db: string, name: string): Promise<TransferTable> {
    const [cols] = await this.c.query<mysql.RowDataPacket[]>(
      'SELECT COLUMN_NAME AS n, COLUMN_TYPE AS t, COLUMN_KEY AS k, GENERATION_EXPRESSION AS g FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION', [db, name]);
    const [t] = await this.c.query<mysql.RowDataPacket[]>('SELECT ENGINE AS e, TABLE_TYPE AS ty FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?', [db, name]);
    return {
      columns: cols.map((c) => ({ name: String(c.n), type: String(c.t), key: c.k === 'PRI', generated: !!String(c.g ?? '') })),
      transactional: /^(InnoDB|NDBCLUSTER|RocksDB)$/i.test(String(t[0]?.e ?? '')),
      view: /VIEW/i.test(String(t[0]?.ty ?? '')),
    };
  }
  async beginRead(utc: boolean) {
    if (utc) await this.c.query("SET SESSION time_zone = '+00:00'");
    await this.c.query('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await this.c.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
  }
  async *read(sql: string) {
    let columns: string[] = [];
    const typeCast = (f: { type: string; buffer(): Buffer | null; string(enc?: string): string | null }, next: () => unknown) => {
      if (f.type === 'GEOMETRY') return f.buffer();
      if (f.type !== 'JSON') return next();
      const t = f.string('utf8');
      return t === null ? null : new Raw(t, 'json');
    };
    // the plain connection below the promise one can stream
    const raw = (this.c as unknown as { connection: { query(o: object): { on(e: string, f: (x: { name: string }[]) => void): unknown; stream(o: object): AsyncIterable<unknown[]> & { destroy(): void } } } }).connection;
    const q = raw.query({ sql, rowsAsArray: true, typeCast });
    q.on('fields', (f) => { if (f) columns = f.map((x) => x.name); });
    let rows: unknown[][] = [];
    for await (const r of q.stream({ highWaterMark: 500 })) {
      rows.push(r);
      if (rows.length >= 500) {
        yield { columns, rows };
        rows = [];
      }
    }
    yield { columns, rows };
  }
  async ask(sql: string) {
    const [r] = await this.c.query<mysql.RowDataPacket[]>(sql);
    return r;
  }
  async beginWrite() {
    // strict: a value that does not fit is an error, not silently cut
    await this.c.query("SET SESSION innodb_lock_wait_timeout = 10, SESSION lock_wait_timeout = 10, SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',STRICT_ALL_TABLES')");
    await this.c.query('START TRANSACTION');
  }
  async insert(quoted: string, columns: TransferColumn[], rows: unknown[][], conflict: Conflict, keys: string[]) {
    const binary = columns.map((c) => /blob|binary|^bit|geom|point|polygon|linestring/i.test(c.type));
    const params: unknown[] = [];
    const list = rows.map((r) => `(${r.map((v, i) => {
      if (v === undefined) return 'DEFAULT';
      params.push(binary[i] && typeof v === 'string' && /^0x([0-9a-f]{2})*$/i.test(v) ? Buffer.from(v.slice(2), 'hex') : v);
      return '?';
    }).join(', ')})`);
    const names = columns.map((c) => my(c.name));
    const end = conflict === 'update'
      ? ` ON DUPLICATE KEY UPDATE ${names.map((n) => `${n} = VALUES(${n})`).join(', ')}`
      // not INSERT IGNORE: that would also hide values that do not fit
      : conflict === 'skip' ? ` ON DUPLICATE KEY UPDATE ${my(keys[0])} = ${quoted}.${my(keys[0])}` : '';
    await this.c.query(`INSERT INTO ${quoted} (${names.join(', ')}) VALUES ${list.join(', ')}${end}`, params);
  }
  async commit() { await this.c.query('COMMIT'); }
  async rollback() { await this.c.query('ROLLBACK'); }
  async afterImport() { /* AUTO_INCREMENT moves by itself */ }
  async script(statements: AsyncIterable<Statement>, _atOnce: boolean, step: (i: number, line: number) => void) {
    let i = 0;
    for await (const s of statements) {
      step(i++, s.line);
      await this.c.query(s.sql);
    }
  }
  async cancel() {
    const k = await this.other();
    try {
      await k.query(`KILL QUERY ${Number((this.c as unknown as { threadId: number }).threadId)}`);
    } finally {
      await k.end().catch(() => undefined);
    }
  }
  async close() {
    this.c.destroy();
  }
}

/** PostgreSQL types that JSON can hold without loss */
const PG_KIND: Record<number, 'number' | 'boolean' | 'json'> = { 16: 'boolean', 21: 'number', 23: 'number', 26: 'number', 700: 'number', 701: 'number', 114: 'json', 3802: 'json' };
/** every value as the server writes it: nothing is rounded or moved to another time zone */
const PG_TEXT = { getTypeParser: (oid: number) => (v: string) => { const k = PG_KIND[oid]; return k ? new Raw(k === 'boolean' ? (v === 't' ? 'true' : 'false') : v, k) : v; } };

export class PgTransfer implements Transfer {
  readonly dialect = 'postgres';
  readonly conflicts = true;
  expr(c: TransferColumn) { return pq(c.name); }
  maxRows(n: number) { return Math.min(500, Math.floor(60_000 / n)); }
  async enter() { /* the connection is made to that database */ }
  private status = 'I';
  constructor(private readonly c: PgClient, private readonly other: () => Promise<PgClient>) {
    (c as unknown as { connection: { on(e: string, f: (m: { status: string }) => void): void } }).connection.on('readyForQuery', (m) => { this.status = m.status; });
  }

  async table(quoted: string): Promise<TransferTable> {
    const cols = await this.c.query(
      `SELECT a.attname AS n, format_type(a.atttypid, a.atttypmod) AS t, a.attgenerated <> '' AS g, a.attidentity = 'a' AS always,
         EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = a.attrelid AND i.indisprimary AND a.attnum = ANY (i.indkey)) AS k,
         pg_get_serial_sequence($1, a.attname) AS s
       FROM pg_attribute a WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, [quoted]);
    const kind = await this.c.query('SELECT relkind AS k FROM pg_class WHERE oid = $1::regclass', [quoted]);
    return {
      columns: cols.rows.map((c) => ({ name: c.n, type: c.t, key: c.k, generated: c.g, always: c.always, sequence: c.s ?? undefined })),
      transactional: true,
      view: /[vm]/.test(kind.rows[0]?.k ?? ''),
    };
  }
  async beginRead(utc: boolean) {
    await this.c.query("SET bytea_output = 'hex'; SET datestyle = 'ISO'; SET extra_float_digits = 1");
    if (utc) await this.c.query("SET timezone = 'UTC'");
    await this.c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  }
  async *read(sql: string) {
    await this.c.query(`DECLARE dbc_export NO SCROLL CURSOR FOR ${sql}`);
    for (;;) {
      const r = await this.c.query({ text: 'FETCH 500 FROM dbc_export', rowMode: 'array', types: PG_TEXT as never });
      yield { columns: r.fields.map((f) => f.name), rows: r.rows as unknown[][] };
      if (r.rows.length < 500) break;
    }
    await this.c.query('CLOSE dbc_export');
  }
  async ask(sql: string) {
    return (await this.c.query(sql)).rows;
  }
  async beginWrite() {
    await this.c.query('BEGIN');
    await this.c.query("SET LOCAL lock_timeout = '10s'");
  }
  async insert(quoted: string, columns: TransferColumn[], rows: unknown[][], conflict: Conflict, keys: string[]) {
    const params: unknown[] = [];
    const list = rows.map((r) => `(${r.map((v) => (v === undefined ? 'DEFAULT' : v instanceof SqlExpr ? v.sql : `$${params.push(v)}`)).join(', ')})`);
    const names = columns.map((c) => pq(c.name));
    const rest = columns.filter((c) => !keys.includes(c.name)).map((c) => `${pq(c.name)} = EXCLUDED.${pq(c.name)}`);
    const end = conflict === 'update' && rest.length ? ` ON CONFLICT (${keys.map(pq).join(', ')}) DO UPDATE SET ${rest.join(', ')}` : conflict === 'stop' ? '' : ' ON CONFLICT DO NOTHING';
    await this.c.query(`INSERT INTO ${quoted} (${names.join(', ')})${columns.some((c) => c.always) ? ' OVERRIDING SYSTEM VALUE' : ''} VALUES ${list.join(', ')}${end}`, params);
  }
  async commit() { await this.c.query('COMMIT'); }
  async rollback() { await this.c.query('ROLLBACK'); }
  async afterImport(quoted: string, columns: TransferColumn[]) {
    for (const c of columns) {
      if (!c.sequence) continue;
      await this.c.query(`SELECT setval($1::regclass, m) FROM (SELECT max(${pq(c.name)})::bigint AS m FROM ${quoted}) x WHERE m > (SELECT last_value FROM ${c.sequence})`, [c.sequence]);
    }
  }
  async script(statements: AsyncIterable<Statement>, atOnce: boolean, step: (i: number, line: number) => void) {
    let text = '';
    let line = 1;
    let i = 0;
    const send = async () => {
      if (!text) return;
      step(i, line);
      try {
        await this.c.query(text);
      } catch (e) {
        let left = Number((e as { position?: string }).position);
        if (left) {
          // the server counts characters, not the units of a JavaScript string
          let at = line;
          for (const c of text) {
            if (!--left) break;
            if (c === '\n') at++;
          }
          (e as Error).message += ` (line ${at} of the file)`;
        }
        throw e;
      }
      text = '';
    };
    if (atOnce) await this.c.query('BEGIN');
    for await (const s of statements) {
      if (!text) line = s.line;
      text += s.raw;
      i++;
      // in one transaction, many statements can travel together
      if (!atOnce || text.length > 500_000) await send();
    }
    await send();
    if (atOnce) await this.c.query('COMMIT');
    if (this.status !== 'I') {
      await this.c.query('ROLLBACK');
      throw new Error('The file starts a transaction but never ends it with COMMIT, so that part was not saved.');
    }
  }
  async cancel() {
    const pid = Number((this.c as unknown as { processID: number }).processID);
    const k = await this.other();
    try {
      await k.query('SELECT pg_cancel_backend($1)', [pid]);
    } finally {
      await k.end().catch(() => undefined);
    }
  }
  async close() {
    await this.c.end().catch(() => undefined);
  }
}
