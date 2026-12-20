import * as zlib from 'zlib';

/**
 * Reads the events of a MySQL or MariaDB binary log. Nothing here talks to a server.
 * Values become text, as the server would print them; binary values become 0x…
 */

export interface ColumnShape {
  /** MySQL column type number, after ENUM and SET were told apart from text */
  type: number;
  meta: number;
  unsigned?: boolean;
  name?: string;
}

export interface TableMap {
  db: string;
  table: string;
  columns: ColumnShape[];
}

/** What information_schema says about a column now. */
export interface KnownColumn {
  name: string;
  /** COLUMN_TYPE, such as `enum('a','b')` */
  type: string;
  charset?: string | null;
  key?: boolean;
}

export type Cell = string | null;

export type BinlogEvent =
  | { kind: 'rotate'; file: string; pos: number }
  | { kind: 'query'; db: string; sql: string; thread: number }
  | { kind: 'sql'; sql: string }
  | { kind: 'gtid'; gtid: string }
  | { kind: 'commit' }
  | { kind: 'map'; id: string; map: TableMap }
  | { kind: 'rows'; id: string; op: 'insert' | 'update' | 'delete'; read(known?: KnownColumn[]): { before?: (Cell | undefined)[]; after?: (Cell | undefined)[] }[] }
  | { kind: 'inner'; events: { header: EventHeader; event: BinlogEvent }[] }
  | { kind: 'unreadable'; why: string }
  | { kind: 'other' };

export interface EventHeader {
  /** seconds since 1970 */
  at: number;
  type: number;
  size: number;
  /** position after this event */
  end: number;
}

export const HEADER = 19;
export const headerOf = (b: Buffer): EventHeader => ({ at: b.readUInt32LE(0), type: b[4], size: b.readUInt32LE(9), end: b.readUInt32LE(13) });

function crc32(b: Buffer): number {
  let c = ~0;
  for (const x of b) {
    c ^= x;
    for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return ~c >>> 0;
}

/** Cuts the checksum off the events of one reading. The first event of every file says whether its events have one. */
export function withoutChecksum(): (event: Buffer) => Buffer {
  let on = false;
  return (b) => {
    const cut = b.subarray(0, b.length - 4);
    if (b[4] === 15) {
      on = b[b.length - 5] === 1;
      return cut;
    }
    // the server makes some of these itself, before it sent the first event of a file
    if (b[4] === 4) return b.length > HEADER + 12 && crc32(cut) === b.readUInt32LE(b.length - 4) ? cut : b;
    return on ? cut : b;
  };
}

class Reader {
  at = 0;
  constructor(readonly b: Buffer) {}
  get left() { return this.b.length - this.at; }
  take(n: number) {
    if (n < 0 || this.at + n > this.b.length) throw new Error('The event is shorter than expected.');
    this.at += n;
    return this.b.subarray(this.at - n, this.at);
  }
  u(n: number) { return this.take(n).readUIntLE(0, n); }
  i(n: number) { return this.take(n).readIntLE(0, n); }
  be(n: number) { return this.take(n).readUIntBE(0, n); }
  /** length as MySQL packs it */
  len(): number {
    const f = this.u(1);
    return f < 251 ? f : f === 252 ? this.u(2) : f === 253 ? this.u(3) : Number(this.take(8).readBigUInt64LE());
  }
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');
const bit = (b: Buffer, i: number) => (b[i >> 3] >> (i & 7)) & 1;
const count = (b: Buffer, n: number) => { let c = 0; for (let i = 0; i < n; i++) c += bit(b, i); return c; };

/** parts of a second, stored in 0 to 3 bytes */
const fraction = (v: number, digits: number) => (digits ? '.' + pad(digits % 2 ? Math.floor(v / 10) : v, digits) : '');
const fracBytes = (digits: number) => Math.ceil(digits / 2);

const DIG = [0, 1, 1, 2, 2, 3, 3, 4, 4, 4];
export function decimal(r: { take(n: number): Buffer }, precision: number, scale: number): string {
  const whole = precision - scale;
  const size = Math.floor(whole / 9) * 4 + DIG[whole % 9] + Math.floor(scale / 9) * 4 + DIG[scale % 9];
  const b = Buffer.from(r.take(size));
  const negative = !(b[0] & 0x80);
  b[0] ^= 0x80;
  if (negative) for (let i = 0; i < b.length; i++) b[i] ^= 0xff;
  let at = 0;
  const part = (digits: number) => {
    const n = DIG[digits];
    const v = n ? b.readUIntBE(at, n) : 0;
    at += n;
    return digits ? pad(v, digits) : '';
  };
  let left = part(whole % 9);
  for (let i = 0; i < Math.floor(whole / 9); i++) left += part(9);
  let right = '';
  for (let i = 0; i < Math.floor(scale / 9); i++) right += part(9);
  right += part(scale % 9);
  return (negative ? '-' : '') + (left.replace(/^0+/, '') || '0') + (scale ? '.' + right : '');
}

const floatText = (b: Buffer) => {
  const v = b.readFloatLE(0);
  // the shortest text that gives the same number again
  for (let p = 1; p < 10; p++) if (Math.fround(Number(v.toPrecision(p))) === v) return String(Number(v.toPrecision(p)));
  return String(v);
};

/** 5 bytes: year and month, day, hour, minute, second */
function dateTime2(b: Buffer) {
  const v = b.readUIntBE(0, 5) - 0x8000000000;
  const ym = Math.floor(v / 2 ** 22);
  return `${pad(Math.floor(ym / 13), 4)}-${pad(ym % 13)}-${pad(Math.floor(v / 2 ** 17) % 32)} ${pad(Math.floor(v / 2 ** 12) % 32)}:${pad(Math.floor(v / 64) % 64)}:${pad(v % 64)}`;
}
function packedTime(v: bigint, digits: number, date: boolean) {
  const negative = v < 0n;
  const a = negative ? -v : v;
  const us = Number(a & 0xffffffn);
  const t = Number(a >> 24n);
  const clock = `${pad(date ? (t >> 12) & 31 : (t >> 12) & 1023)}:${pad((t >> 6) & 63)}:${pad(t & 63)}.${pad(us, 6)}`;
  if (!date) return (negative ? '-' : '') + clock;
  const ymd = Math.floor(t / 2 ** 17);
  const ym = ymd >> 5;
  return `${pad(Math.floor(ym / 13), 4)}-${pad(ym % 13)}-${pad(ymd & 31)}${digits ? ' ' + clock : ''}`;
}

/** The binary form of a JSON column. Numbers are copied as text, so none is rounded. */
export function jsonText(b: Buffer): string {
  if (!b.length) return 'null';
  const str = (at: number) => {
    const r = new Reader(b);
    r.at = at;
    let n = 0;
    for (let s = 0; ; s += 7) {
      const x = r.u(1);
      n += (x & 127) * 2 ** s;
      if (!(x & 128)) break;
    }
    return r.take(n);
  };
  const literal = (v: number) => (v === 0 ? 'null' : v === 1 ? 'true' : 'false');
  const value = (type: number, at: number): string => {
    switch (type) {
      case 0: case 1: case 2: case 3: {
        const big = type & 1;
        const w = big ? 4 : 2;
        const num = (p: number) => b.readUIntLE(p, w);
        const n = num(at);
        const object = type < 2;
        let p = at + 2 * w;
        const keys: string[] = [];
        if (object) {
          for (let i = 0; i < n; i++, p += w + 2) {
            const k = at + num(p);
            keys.push(b.subarray(k, k + b.readUInt16LE(p + w)).toString('utf8'));
          }
        }
        const out: string[] = [];
        for (let i = 0; i < n; i++, p += 1 + w) {
          const t = b[p];
          const inline = t === 4 || t === 5 || t === 6 || (big && (t === 7 || t === 8));
          const v = value(t, inline ? p + 1 : at + num(p + 1));
          out.push(object ? `${JSON.stringify(keys[i])}: ${v}` : v);
        }
        return object ? `{${out.join(', ')}}` : `[${out.join(', ')}]`;
      }
      case 4: return literal(b[at]);
      case 5: return String(b.readInt16LE(at));
      case 6: return String(b.readUInt16LE(at));
      case 7: return String(b.readInt32LE(at));
      case 8: return String(b.readUInt32LE(at));
      case 9: return String(b.readBigInt64LE(at));
      case 10: return String(b.readBigUInt64LE(at));
      case 11: {
        const s = String(b.readDoubleLE(at));
        return /^-?\d+$/.test(s) ? s + '.0' : s;
      }
      case 12: return JSON.stringify(str(at).toString('utf8'));
      case 15: {
        const t = b[at];
        const d = str(at + 1);
        if (t === 246) return decimal(new Reader(d.subarray(2)), d[0], d[1]);
        if (t === 7 || t === 10 || t === 12) return JSON.stringify(packedTime(d.readBigInt64LE(0), t === 10 ? 0 : 6, true));
        if (t === 11) return JSON.stringify(packedTime(d.readBigInt64LE(0), 6, false));
        return JSON.stringify(`base64:type${t}:${d.toString('base64')}`);
      }
      default: throw new Error(`JSON value of type ${type} is not known.`);
    }
  };
  return value(b[0], 1);
}

const ENCODINGS: Record<string, string> = {
  latin1: 'windows-1252', tis620: 'windows-874', cp1251: 'windows-1251', cp1250: 'windows-1250', cp1256: 'windows-1256', cp1257: 'windows-1257', latin2: 'iso-8859-2', latin5: 'windows-1254', greek: 'iso-8859-7',
  koi8r: 'koi8-r', koi8u: 'koi8-u', gbk: 'gbk', gb2312: 'gbk', gb18030: 'gb18030', big5: 'big5', sjis: 'shift_jis', cp932: 'shift_jis', ujis: 'euc-jp', eucjpms: 'euc-jp', euckr: 'euc-kr', ucs2: 'utf-16be', utf16: 'utf-16be', utf16le: 'utf-16le',
};
/** text in such a character set is kept as 0x…, as binary values are */
export const hexCharset = (cs: string | null) => !cs || !(/^(utf8|utf8mb3|utf8mb4|ascii)$/.test(cs) || ENCODINGS[cs]);
const hex = (b: Buffer) => '0x' + b.toString('hex');
function textOf(b: Buffer, known?: KnownColumn): string {
  const cs = known?.charset ?? (known ? 'binary' : 'utf8mb4');
  if (/^(utf8|utf8mb3|utf8mb4|ascii)$/.test(cs)) {
    const s = b.toString('utf8');
    // without knowing the column, bytes that are no text are shown as they are
    return known || Buffer.from(s, 'utf8').equals(b) ? s : hex(b);
  }
  return ENCODINGS[cs] ? new TextDecoder(ENCODINGS[cs]).decode(b) : hex(b);
}

/** the words of enum('a','it''s') */
const words = (type: string) => [...type.matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1].replace(/''/g, "'"));

function cell(r: Reader, c: ColumnShape, known?: KnownColumn): Cell {
  const unsigned = c.unsigned ?? /unsigned|zerofill/i.test(known?.type ?? '');
  const int = (n: number) => String(unsigned ? r.u(n) : r.i(n));
  switch (c.type) {
    case 1: return int(1);
    case 2: return int(2);
    case 9: return int(3);
    case 3: return int(4);
    case 8: {
      const b = r.take(8);
      return String(unsigned ? b.readBigUInt64LE() : b.readBigInt64LE());
    }
    case 4: return floatText(r.take(4));
    case 5: return String(r.take(8).readDoubleLE());
    case 6: return null;
    case 13: {
      const y = r.u(1);
      return y ? String(1900 + y) : '0000';
    }
    case 10: case 14: {
      const v = r.u(3);
      return `${pad(v >> 9, 4)}-${pad((v >> 5) & 15)}-${pad(v & 31)}`;
    }
    case 11: {
      const v = r.i(3);
      const a = Math.abs(v);
      return `${v < 0 ? '-' : ''}${pad(Math.floor(a / 10000))}:${pad(Math.floor(a / 100) % 100)}:${pad(a % 100)}`;
    }
    case 12: {
      const s = String(r.take(8).readBigUInt64LE()).padStart(14, '0');
      return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)} ${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}`;
    }
    // a TIMESTAMP is a moment; it is written in UTC
    case 7: case 17: {
      const s = c.type === 7 ? r.u(4) : r.be(4);
      const f = c.type === 17 && c.meta ? fraction(r.be(fracBytes(c.meta)), c.meta) : '';
      return s ? new Date(s * 1000).toISOString().slice(0, 19).replace('T', ' ') + f : '0000-00-00 00:00:00' + f;
    }
    case 18: {
      const d = dateTime2(r.take(5));
      return d + (c.meta ? fraction(r.be(fracBytes(c.meta)), c.meta) : '');
    }
    case 19: {
      const n = fracBytes(c.meta);
      const size = 3 + n;
      const v = r.be(size) - 2 ** (size * 8 - 1);
      const a = Math.abs(v);
      const f = n ? a % 2 ** (n * 8) : 0;
      const t = Math.floor(a / 2 ** (n * 8));
      return `${v < 0 ? '-' : ''}${pad((t >> 12) & 1023)}:${pad((t >> 6) & 63)}:${pad(t & 63)}${c.meta ? fraction(f, c.meta) : ''}`;
    }
    case 246: return decimal(r, c.meta >> 8, c.meta & 255);
    case 16: {
      const n = Math.ceil(((c.meta >> 8) * 8 + (c.meta & 255)) / 8);
      return String(BigInt('0x' + (r.take(n).toString('hex') || '0')));
    }
    case 247: {
      const v = r.u(c.meta || 1);
      const w = known && /^enum/i.test(known.type) ? words(known.type) : [];
      return v === 0 ? '' : w[v - 1] ?? String(v);
    }
    case 248: {
      const v = [...r.take(c.meta || 1)].reduce((a, x, i) => a | (BigInt(x) << BigInt(8 * i)), 0n);
      const w = known && /^set/i.test(known.type) ? words(known.type) : [];
      return w.length ? w.filter((_x, i) => (v >> BigInt(i)) & 1n).join(',') : String(v);
    }
    case 15: case 253: case 254: return textOf(r.take(r.u(c.meta > 255 ? 2 : 1)), known);
    case 245: return jsonText(r.take(r.u(c.meta)));
    case 249: case 250: case 251: case 252: return textOf(r.take(r.u(c.meta)), known);
    case 242: case 255: return hex(r.take(r.u(c.meta)));
    default: throw new Error(`Column type ${c.type} is not known.`);
  }
}

function tableMap(r: Reader): { id: string; map: TableMap } {
  const id = r.take(6).toString('hex');
  r.take(2);
  const db = r.take(r.u(1)).toString('utf8');
  r.take(1);
  const table = r.take(r.u(1)).toString('utf8');
  r.take(1);
  const n = r.len();
  const types = r.take(n);
  const meta = new Reader(r.take(r.len()));
  const columns = [...types].map((type): ColumnShape => {
    if ([4, 5, 249, 250, 251, 252, 245, 242, 255, 17, 18, 19].includes(type)) return { type, meta: meta.u(1) };
    if (type === 15 || type === 16) {
      const b = meta.take(2);
      return { type, meta: type === 16 ? (b[1] << 8) | b[0] : b.readUInt16LE(0) };
    }
    if (type === 246) return { type, meta: meta.be(2) };
    if (type === 253 || type === 254) {
      const [a, b] = meta.take(2);
      if (a === 247 || a === 248) return { type: a, meta: b };
      // a CHAR longer than 255 bytes keeps two bits of its length in the type
      return (a & 0x30) !== 0x30 ? { type: 254, meta: b | (((a & 0x30) ^ 0x30) << 4) } : { type: 254, meta: b };
    }
    return { type, meta: 0 };
  });
  r.take((n + 7) >> 3); // which columns may be NULL
  // further details, of which the server sends as much as binlog_row_metadata says
  while (r.left >= 2) {
    const kind = r.u(1);
    const size = r.len();
    if (size > r.left) break;
    const x = new Reader(r.take(size));
    if (kind === 1) {
      const numeric = columns.filter((c) => [1, 2, 3, 4, 5, 8, 9, 246].includes(c.type));
      numeric.forEach((c, i) => { c.unsigned = !!(x.b[i >> 3] & (128 >> (i & 7))); });
    } else if (kind === 4) {
      for (const c of columns) if (x.left) c.name = x.take(x.len()).toString('utf8');
    }
  }
  return { id, map: { db, table, columns } };
}

/** MariaDB: one byte of kind and length size, the length, then zlib data */
function unpackMaria(b: Buffer) {
  const n = b[0] & 7;
  return zlib.inflateSync(b.subarray(1 + n));
}

function rowsEvent(type: number, r: Reader, maps: Map<string, TableMap>): BinlogEvent {
  const packed = type >= 166 && type <= 171;
  const op = [23, 30, 166, 169].includes(type) ? 'insert' : [25, 32, 168, 171].includes(type) ? 'delete' : 'update';
  const id = r.take(6).toString('hex');
  r.take(2);
  if ((type >= 30 && type <= 32) || type >= 169) r.take(r.u(2) - 2);
  const n = r.len();
  const have = r.take((n + 7) >> 3);
  const after = op === 'update' ? r.take((n + 7) >> 3) : have;
  const body = r.take(r.left);
  return {
    kind: 'rows', id, op,
    read(known) {
      const map = maps.get(id);
      if (!map || map.columns.length !== n) throw new Error('The description of the table is missing.');
      const d = new Reader(packed ? unpackMaria(body) : body);
      const image = (present: Buffer) => {
        const nulls = d.take((count(present, n) + 7) >> 3);
        let i = 0;
        return map.columns.map((c, at) => {
          if (!bit(present, at)) return undefined;
          return bit(nulls, i++) ? null : cell(d, c, known?.length === n ? known[at] : undefined);
        });
      };
      const out: { before?: (Cell | undefined)[]; after?: (Cell | undefined)[] }[] = [];
      while (d.left) {
        if (op === 'insert') out.push({ after: image(have) });
        else if (op === 'delete') out.push({ before: image(have) });
        else {
          const before = image(have);
          out.push({ before, after: image(after) });
        }
      }
      return out;
    },
  };
}

/** One event without its checksum. `maps` remembers the tables that row events refer to. */
export function parseEvent(b: Buffer, maps: Map<string, TableMap>): { header: EventHeader; event: BinlogEvent } {
  const header = headerOf(b);
  const r = new Reader(b.subarray(HEADER));
  const is = (event: BinlogEvent) => ({ header, event });
  switch (header.type) {
    case 4: {
      const pos = Number(r.take(8).readBigUInt64LE());
      return is({ kind: 'rotate', file: r.take(r.left).toString('utf8').replace(/\0.*$/s, ''), pos });
    }
    case 2: case 165: {
      const thread = r.u(4);
      r.take(4);
      const n = r.u(1);
      r.take(2);
      r.take(r.u(2));
      const db = r.take(n).toString('utf8');
      r.take(1);
      const rest = r.take(r.left);
      return is({ kind: 'query', db, thread, sql: (header.type === 165 ? unpackMaria(rest) : rest).toString('utf8') });
    }
    case 16: return is({ kind: 'commit' });
    case 29: return is({ kind: 'sql', sql: r.take(r.left).subarray(1).toString('utf8') });
    case 160: return is({ kind: 'sql', sql: r.take(r.left).toString('utf8') });
    case 33: {
      r.take(1);
      const u = r.take(16).toString('hex');
      const gno = String(r.take(8).readBigInt64LE());
      return is({ kind: 'gtid', gtid: `${u.slice(0, 8)}-${u.slice(8, 12)}-${u.slice(12, 16)}-${u.slice(16, 20)}-${u.slice(20)}:${gno}` });
    }
    case 19: {
      const { id, map } = tableMap(r);
      maps.set(id, map);
      return is({ kind: 'map', id, map });
    }
    case 23: case 24: case 25: case 30: case 31: case 32: case 166: case 167: case 168: case 169: case 170: case 171:
      return is(rowsEvent(header.type, r, maps));
    case 39: return is({ kind: 'unreadable', why: 'A change of a part of a JSON value (binlog_row_value_options = PARTIAL_JSON) cannot be shown.' });
    case 40: {
      let size = 0;
      let method = 0;
      let data = Buffer.alloc(0);
      for (;;) {
        const field = r.len();
        if (!field) break;
        const v = new Reader(r.take(r.len()));
        if (field === 2) method = v.len();
        else if (field === 3) size = v.len();
      }
      data = r.take(r.left) as Buffer<ArrayBuffer>;
      if (method === 0) {
        const unzstd = (zlib as unknown as { zstdDecompressSync?(b: Buffer, o: object): Buffer }).zstdDecompressSync;
        if (!unzstd) return is({ kind: 'unreadable', why: 'This transaction is compressed, and this version of VS Code is too old to unpack it.' });
        data = unzstd(data, { maxOutputLength: Math.max(size, 1) }) as Buffer<ArrayBuffer>;
      }
      const events: { header: EventHeader; event: BinlogEvent }[] = [];
      for (let at = 0; at + HEADER <= data.length;) {
        const n = data.readUInt32LE(at + 9);
        if (n < HEADER || at + n > data.length) throw new Error('A compressed transaction is damaged.');
        events.push(parseEvent(data.subarray(at, at + n), maps));
        at += n;
      }
      return is({ kind: 'inner', events });
    }
    default: return is({ kind: 'other' });
  }
}
