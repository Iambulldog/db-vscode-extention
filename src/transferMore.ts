import * as sql from 'mssql';
import oracledb = require('oracledb');
import type { Statement } from './dataFormat';
import type { Conflict, Transfer, TransferColumn, TransferTable } from './transfer';

const br = (n: string) => '[' + n.replace(/]/g, ']]') + ']';
const dq = (n: string) => '"' + n.replace(/"/g, '""') + '"';
/** binary values travel as 0x… text in CSV and JSON */
const bytes = (v: unknown) => (typeof v === 'string' && /^0x([0-9a-f]{2})*$/i.test(v) ? Buffer.from(v.slice(2), 'hex') : v);

export class MssqlTransfer implements Transfer {
  readonly dialect = 'mssql';
  readonly conflicts = false;
  private tx?: sql.Transaction;
  private running?: sql.Request;
  constructor(private readonly pool: sql.ConnectionPool) {}

  private request() {
    this.running = this.tx ? new sql.Request(this.tx) : this.pool.request();
    return this.running;
  }
  maxRows(columns: number) {
    return Math.max(1, Math.min(1000, Math.floor(2000 / columns)));
  }
  async enter(db: string) {
    await this.request().batch(`USE ${br(db)}`);
  }
  /** values that JavaScript would round, or move to another time zone, are read as text */
  expr(c: TransferColumn) {
    const n = br(c.name);
    const type = c.type.toLowerCase();
    if (/^(date|datetime|datetime2|smalldatetime|time)$/.test(type)) return `CONVERT(varchar(40), ${n}, 126)`;
    if (type === 'datetimeoffset') return `CONVERT(varchar(40), ${n}, 121)`;
    if (/^(decimal|numeric|bigint)$/.test(type)) return `CONVERT(varchar(60), ${n})`;
    if (/money$/.test(type)) return `CONVERT(varchar(60), ${n}, 2)`;
    if (type === 'xml') return `CONVERT(nvarchar(max), ${n})`;
    if (type === 'sql_variant') return `CONVERT(nvarchar(4000), ${n})`;
    if (type === 'hierarchyid') return `${n}.ToString()`;
    if (/^(geography|geometry|image)$/.test(type)) return `CONVERT(varbinary(max), ${n})`;
    return n;
  }
  async table(quoted: string, db: string): Promise<TransferTable> {
    const r = this.request();
    r.input('t', sql.NVarChar, quoted);
    const c = await r.query(
      `SELECT c.name AS n, ty.name AS t, c.is_identity AS i, CASE WHEN c.is_computed = 1 OR c.system_type_id = 189 THEN 1 ELSE 0 END AS g,
         CASE WHEN ic.column_id IS NULL THEN 0 ELSE 1 END AS k, o.type AS ty
       FROM ${br(db)}.sys.columns c
       JOIN ${br(db)}.sys.objects o ON o.object_id = c.object_id
       JOIN ${br(db)}.sys.types ty ON ty.user_type_id = c.user_type_id
       LEFT JOIN ${br(db)}.sys.indexes ix ON ix.object_id = c.object_id AND ix.is_primary_key = 1
       LEFT JOIN ${br(db)}.sys.index_columns ic ON ic.object_id = ix.object_id AND ic.index_id = ix.index_id AND ic.column_id = c.column_id
       WHERE c.object_id = OBJECT_ID(@t) ORDER BY c.column_id`);
    return {
      columns: c.recordset.map((x) => ({ name: String(x.n), type: String(x.t), key: !!x.k, generated: !!x.g, always: !!x.i })),
      transactional: true,
      view: String(c.recordset[0]?.ty ?? '').trim() === 'V',
    };
  }
  async beginRead() {
    // the default level: SNAPSHOT is off on most servers, so rows written during the export may or may not be included
  }
  async *read(text: string) {
    const r = this.request();
    r.arrayRowMode = true;
    let columns: string[] = [];
    r.on('recordset', (c: unknown) => { columns = (Array.isArray(c) ? c : Object.values(c as object)).map((x: { name: string }) => x.name); });
    const stream = r.toReadableStream({ highWaterMark: 500 });
    void r.query(text).catch(() => undefined); // the stream reports the error
    let rows: unknown[][] = [];
    for await (const x of stream as AsyncIterable<unknown[]>) {
      rows.push(x);
      if (rows.length >= 500) {
        yield { columns, rows };
        rows = [];
      }
    }
    yield { columns, rows };
  }
  async ask(text: string) {
    return ((await this.request().batch(text)).recordset ?? []) as Record<string, unknown>[];
  }
  async beginWrite() {
    const tx = new sql.Transaction(this.pool);
    await tx.begin();
    this.tx = tx;
    await this.request().batch('SET LOCK_TIMEOUT 10000');
  }
  async insert(quoted: string, columns: TransferColumn[], rows: unknown[][], _conflict: Conflict, _keys: string[]) {
    const r = this.request();
    let n = 0;
    const binary = columns.map((c) => /binary|image|geography|geometry/i.test(c.type));
    const list = rows.map((row) => `(${row.map((v, i) => {
      if (v === undefined) return 'DEFAULT';
      const x = binary[i] ? bytes(v) : v;
      const id = `p${n++}`;
      if (binary[i]) r.input(id, sql.VarBinary(sql.MAX), x as never);
      else if (typeof x === 'boolean') r.input(id, sql.Bit, x);
      else r.input(id, sql.NVarChar(sql.MAX), x === null ? null : String(x));
      return `@${id}`;
    }).join(', ')})`);
    const identity = columns.some((c) => c.always);
    const on = (s: string) => (identity ? `SET IDENTITY_INSERT ${quoted} ${s}; ` : '');
    await r.query(`${on('ON')}INSERT INTO ${quoted} (${columns.map((c) => br(c.name)).join(', ')}) VALUES ${list.join(', ')}; ${on('OFF')}`);
  }
  async commit() { await this.tx!.commit(); this.tx = undefined; }
  async rollback() { await this.tx?.rollback(); this.tx = undefined; }
  async afterImport() { /* IDENTITY moves by itself */ }
  async script(statements: AsyncIterable<Statement>, _atOnce: boolean, step: (i: number, line: number) => void) {
    let i = 0;
    for await (const s of statements) {
      step(i++, s.line);
      await this.request().batch(s.sql);
    }
  }
  async cancel() { this.running?.cancel(); }
  async close() { await this.pool.close().catch(() => undefined); }
}

export class OracleTransfer implements Transfer {
  readonly dialect = 'oracle';
  readonly conflicts = false;
  constructor(private readonly c: oracledb.Connection) {}

  maxRows() { return 500; }
  async enter(owner: string) {
    await this.c.execute(`ALTER SESSION SET CURRENT_SCHEMA = ${dq(owner)}`);
  }
  /** one fixed text form for dates, the same in the file and when it is read back */
  static readonly FORMATS = [
    "ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY-MM-DD HH24:MI:SS'",
    "ALTER SESSION SET NLS_TIMESTAMP_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF9'",
    "ALTER SESSION SET NLS_TIMESTAMP_TZ_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF9 TZH:TZM'",
    "ALTER SESSION SET NLS_NUMERIC_CHARACTERS = '.,'",
  ];
  async formats() {
    for (const f of OracleTransfer.FORMATS) await this.c.execute(f);
  }
  expr(c: TransferColumn) {
    const n = dq(c.name);
    if (/^(DATE|TIMESTAMP|INTERVAL)/.test(c.type)) return `TO_CHAR(${n})`;
    if (c.type === 'XMLTYPE') return `XMLSERIALIZE(CONTENT ${n} AS CLOB)`;
    return n;
  }
  async table(_quoted: string, owner: string, name: string): Promise<TransferTable> {
    const q = async (text: string) => (await this.c.execute<Record<string, string>>(text, { o: owner, t: name })).rows ?? [];
    const cols = await q("SELECT column_name AS n, data_type AS t, virtual_column AS g FROM all_tab_cols WHERE owner = :o AND table_name = :t AND hidden_column = 'NO' ORDER BY column_id");
    const keys = await q("SELECT kc.column_name AS n FROM all_constraints k JOIN all_cons_columns kc ON kc.owner = k.owner AND kc.constraint_name = k.constraint_name WHERE k.owner = :o AND k.table_name = :t AND k.constraint_type = 'P'");
    // identity columns exist since 12c
    const ids = await q("SELECT column_name AS n FROM all_tab_identity_cols WHERE owner = :o AND table_name = :t AND generation_type = 'ALWAYS'").catch(() => []);
    const view = await q('SELECT 1 AS n FROM all_views WHERE owner = :o AND view_name = :t');
    return {
      columns: cols.map((c) => ({ name: c.N, type: c.T, key: keys.some((k) => k.N === c.N), generated: c.G === 'YES', always: ids.some((k) => k.N === c.N) })),
      transactional: true,
      view: view.length > 0,
    };
  }
  async beginRead() {
    await this.formats();
    await this.c.execute('SET TRANSACTION READ ONLY');
  }
  async *read(text: string) {
    const r = await this.c.execute(text, [], {
      resultSet: true,
      outFormat: oracledb.OUT_FORMAT_ARRAY,
      fetchArraySize: 500,
      fetchTypeHandler: (m: oracledb.Metadata<unknown>) => (m.dbType === oracledb.DB_TYPE_BLOB ? { type: oracledb.BUFFER } : [oracledb.DB_TYPE_NUMBER, oracledb.DB_TYPE_CLOB, oracledb.DB_TYPE_NCLOB].includes(m.dbType as never) ? { type: oracledb.STRING } : undefined),
    } as oracledb.ExecuteOptions);
    const rs = r.resultSet as oracledb.ResultSet<unknown[]>;
    try {
      const columns = rs.metaData.map((m) => m.name);
      for (;;) {
        const rows = await rs.getRows(500);
        yield { columns, rows };
        if (rows.length < 500) break;
      }
    } finally {
      await rs.close().catch(() => undefined);
    }
  }
  async ask(text: string) {
    return ((await this.c.execute(text)).rows ?? []) as Record<string, unknown>[];
  }
  async beginWrite() { await this.formats(); }
  async insert(quoted: string, columns: TransferColumn[], rows: unknown[][], _conflict: Conflict, _keys: string[]) {
    const binary = columns.map((c) => /BLOB|RAW/.test(c.type));
    const value = (v: unknown, i: number) => (v === null ? null : binary[i] ? bytes(v) : typeof v === 'boolean' ? (v ? '1' : '0') : String(v));
    // rows that leave out the same columns go together
    for (let from = 0; from < rows.length; ) {
      const left = rows[from].map((v) => v === undefined).join();
      let to = from + 1;
      while (to < rows.length && rows[to].map((v) => v === undefined).join() === left) to++;
      const used = columns.map((_, i) => i).filter((i) => rows[from][i] !== undefined);
      const binds = rows.slice(from, to).map((r) => used.map((i) => value(r[i], i)));
      const bindDefs = used.map((i, n) => ({
        type: binary[i] ? oracledb.BUFFER : oracledb.STRING,
        maxSize: binds.reduce((a, b) => Math.max(a, b[n] === null ? 1 : Buffer.isBuffer(b[n]) ? (b[n] as Buffer).length : Buffer.byteLength(String(b[n]))), 1),
      }));
      if (!used.length) throw new Error('A row has no values.');
      await this.c.executeMany(`INSERT INTO ${quoted} (${used.map((i) => dq(columns[i].name)).join(', ')}) VALUES (${used.map((_, n) => `:${n + 1}`).join(', ')})`, binds as never, { bindDefs: bindDefs as never, autoCommit: false });
      from = to;
    }
  }
  async commit() { await this.c.commit(); }
  async rollback() { await this.c.rollback(); }
  async afterImport() { /* sequences are not tied to a column */ }
  async script(statements: AsyncIterable<Statement>, _atOnce: boolean, step: (i: number, line: number) => void) {
    let i = 0;
    for await (const s of statements) {
      step(i++, s.line);
      await this.c.execute(s.sql, [], { autoCommit: true });
    }
  }
  async cancel() { await this.c.break(); }
  async close() { await this.c.close().catch(() => undefined); }
}
