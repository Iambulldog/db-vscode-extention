import { textOf } from './cellTools';

/** A value kept as the server wrote it, with how it is written in JSON and SQL. */
export class Raw {
  constructor(readonly text: string, readonly kind: 'number' | 'boolean' | 'json') {}
}

export type Dialect = 'mysql' | 'postgres' | 'mssql' | 'oracle';

const asText = (v: unknown, d: Dialect) => (v instanceof Raw ? v.text : Buffer.isBuffer(v) && d === 'postgres' ? '\\x' + v.toString('hex') : textOf(v));

/** NULL is an empty cell and empty text is "", so both come back the same when the file is imported. */
export function csvLine(values: unknown[], d: Dialect): string {
  return values.map((v) => {
    const t = asText(v, d);
    if (t === null) return '';
    return t === '' || /[",;\t\r\n\ufeff]|^\s|\s$/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  }).join(',') + '\r\n';
}

export function jsonRow(columns: string[], values: unknown[], d: Dialect): string {
  const one = (v: unknown): string => {
    if (v === null || v === undefined) return 'null';
    if (v instanceof Raw) return v.kind === 'number' && !/^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(v.text) ? JSON.stringify(v.text) : v.text;
    if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) return String(v);
    if (typeof v === 'object' && !Buffer.isBuffer(v) && !(v instanceof Date) && !('_bsontype' in v)) return JSON.stringify(v);
    return JSON.stringify(asText(v, d));
  };
  return `{${columns.map((c, i) => `${JSON.stringify(c)}: ${one(values[i])}`).join(', ')}}`;
}

export function sqlLiteral(v: unknown, d: Dialect): string {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (v instanceof Raw && v.kind !== 'json' && /^(-?\d+(\.\d+)?(e[+-]?\d+)?|true|false)$/i.test(v.text)) return v.text;
  if (d === 'mysql' && Buffer.isBuffer(v)) return v.length ? `X'${v.toString('hex')}'` : "''";
  if (d === 'mssql' || d === 'oracle') {
    if (typeof v === 'boolean') return v ? '1' : '0';
    if (d === 'mssql') return Buffer.isBuffer(v) ? '0x' + v.toString('hex') : `N'${textOf(v)!.replace(/'/g, "''")}'`;
    if (Buffer.isBuffer(v)) {
      if (v.length > 2000) throw new Error('An Oracle SQL file cannot hold a binary value over 2000 bytes. Export this table as CSV or JSON.');
      return v.length ? `HEXTORAW('${v.toString('hex')}')` : 'NULL';
    }
    const t = textOf(v)!;
    const one = (x: string) => `'${x.replace(/'/g, "''")}'`;
    // a text in a statement can have 4000 bytes at most; characters are not cut in half
    return Buffer.byteLength(t) <= 4000 ? one(t) : (t.match(/[^]{1,900}(?![\udc00-\udfff])/g) ?? []).map((x) => `TO_CLOB(${one(x)})`).join(' || ');
  }
  const t = asText(v, d)!;
  if (d === 'postgres') return `'${t.replace(/'/g, "''")}'`;
  const esc: Record<string, string> = { '\\': '\\\\', "'": "\\'", '\n': '\\n', '\r': '\\r', '\0': '\\0', '\x1a': '\\Z' };
  return `'${t.replace(/[\\'\n\r\0\x1a]/g, (c) => esc[c])}'`;
}

/** Reads CSV piece by piece. An empty cell without quotes is NULL. */
export class CsvReader {
  private row: (string | null)[] = [];
  private cur = '';
  private state: 'start' | 'plain' | 'quoted' | 'after' = 'start';
  private lastCr = false;
  constructor(private readonly delimiter: string) {}

  push(text: string): (string | null)[][] {
    const out: (string | null)[][] = [];
    for (const ch of text) {
      if (this.state === 'quoted') {
        if (ch === '"') this.state = 'after';
        else this.cur += ch;
        continue;
      }
      const cr = this.lastCr;
      this.lastCr = false;
      if (ch === '\n' && cr) continue;
      if (ch === '"' && this.state === 'after') {
        this.cur += '"';
        this.state = 'quoted';
      } else if (ch === '"' && this.state === 'start') this.state = 'quoted';
      else if (ch === this.delimiter) this.cell();
      else if (ch === '\n' || ch === '\r') {
        this.lastCr = ch === '\r';
        this.endRow(out);
      } else if (this.state === 'after') throw new Error('There is text after a closing quote. Check the quotes in the file.');
      else {
        this.cur += ch;
        this.state = 'plain';
      }
    }
    return out;
  }
  end(): (string | null)[][] {
    if (this.state === 'quoted') throw new Error('A quote is not closed at the end of the file.');
    const out: (string | null)[][] = [];
    if (this.row.length || this.state !== 'start') this.endRow(out);
    return out;
  }
  private cell() {
    this.row.push(this.state === 'start' ? null : this.cur);
    this.cur = '';
    this.state = 'start';
  }
  private endRow(out: (string | null)[][]) {
    this.cell();
    out.push(this.row);
    this.row = [];
  }
}

/** The sign between cells, judged from the first line. */
export function delimiterOf(head: string): string {
  const line = head.replace(/"(?:[^"]|"")*"/g, '').split(/\r|\n/)[0];
  return [',', ';', '\t'].map((d) => ({ d, n: line.split(d).length })).sort((a, b) => b.n - a.n)[0].d;
}

type RawJson = { rawJSON(text: string): unknown; isRawJSON?(v: unknown): boolean };
const rawJson = JSON as unknown as Partial<RawJson>;

/** Read a list of objects. A number JavaScript would round stays exactly as written. */
export function parseJsonRows(text: string): Record<string, unknown>[] {
  const revive = (_k: string, v: unknown, ctx?: { source?: string }) =>
    typeof v === 'number' && ctx?.source && rawJson.rawJSON && String(v) !== ctx.source ? rawJson.rawJSON(ctx.source) : v;
  let v: unknown;
  try {
    v = JSON.parse(text, revive as never);
  } catch (e) {
    throw new Error(`The file is not valid JSON: ${(e as Error).message}`);
  }
  if (!Array.isArray(v) || !v.every((x) => x && typeof x === 'object' && !Array.isArray(x))) throw new Error('The file must hold a list of objects: [ { "column": "value" }, … ].');
  return v as Record<string, unknown>[];
}

/** A value from a JSON file, ready to be sent to a column of this type. */
export function jsonValue(v: unknown, type: string): unknown {
  if (v === null || v === undefined || typeof v !== 'object') return v;
  if (rawJson.isRawJSON?.(v)) return (v as { rawJSON: string }).rawJSON;
  return Array.isArray(v) && type.endsWith('[]') ? v : JSON.stringify(v);
}

export interface Piece {
  sql: string;
  /** where the statement ends in the text, with its `;` */
  end: number;
}

export interface Statement {
  /** without comments */
  sql: string;
  /** exactly as in the file, from the end of the statement before */
  raw: string;
  /** the line where `raw` starts */
  line: number;
}

export const linesIn = (text: string) => {
  let n = 0;
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) n++;
  return n;
};

/** one statement has to fit in one string, and the server has to accept it */
const MAX_STATEMENT = 256 * 1024 * 1024;
/** what the splitter may look ahead, so a decision close to the end of a part waits for more text */
const AHEAD = 200;

/** Takes the text of a script in parts and gives its statements, so a file of any size can be read. */
export class ScriptReader {
  private buf = '';
  private line = 1;
  private fresh = true;
  private tried = 0;
  private sign = ';';
  /** `delimiter`: the DELIMITER lines that the mysql program understands */
  constructor(private readonly split: (text: string, fresh: boolean) => Piece[], private readonly delimiter: boolean) {}

  push(text: string): Statement[] {
    this.buf += text;
    if (this.buf.length > MAX_STATEMENT) throw new Error(`The statement that starts after line ${this.line} is larger than 256 MB, or a quote in it is never closed.`);
    // a long statement is not searched again for every small part
    return this.buf.length < this.tried * 2 ? [] : this.run(false);
  }
  end(): Statement[] {
    return this.run(true);
  }

  private take(length: number) {
    const raw = this.buf.slice(0, length);
    if (!raw) return;
    this.line += linesIn(raw);
    this.fresh = raw.endsWith('\n');
    this.buf = this.buf.slice(length);
  }
  private run(final: boolean): Statement[] {
    const out: Statement[] = [];
    for (;;) {
      let m = this.delimiter ? /^[ \t]*DELIMITER[ \t]+(\S+)[ \t]*\r?$/im.exec(this.buf) : null;
      if (m && !final && m.index + m[0].length === this.buf.length) m = null; // the line may go on
      const limit = m ? m.index : this.buf.length;
      const whole = !!m || final;
      const part = this.buf.slice(0, limit);
      let pieces: Piece[] = [];
      if (this.sign === ';') pieces = this.split(part, this.fresh);
      else {
        let from = 0;
        for (let i = part.indexOf(this.sign); i >= 0; i = part.indexOf(this.sign, from)) {
          pieces.push({ sql: part.slice(from, i).trim(), end: i + this.sign.length });
          from = i + this.sign.length;
        }
        if (whole) pieces.push({ sql: part.slice(from).trim(), end: limit });
      }
      if (!whole) pieces = pieces.filter((p) => p.end <= limit - AHEAD);
      let from = 0;
      let line = this.line;
      for (const p of pieces) {
        const raw = part.slice(from, p.end);
        if (p.sql) out.push({ sql: p.sql, raw, line });
        line += linesIn(raw);
        from = p.end;
      }
      this.take(whole ? limit : from);
      if (!m) break;
      this.take(m[0].length);
      this.sign = m[1];
    }
    this.tried = this.buf.length;
    return out;
  }
}
