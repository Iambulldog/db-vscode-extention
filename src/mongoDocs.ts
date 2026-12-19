import { BSON, Collection, Document } from 'mongodb';
import { relaxedToJson } from './mongoQuery';

const { EJSON } = BSON;

/** One value of a document as the page shows it. */
export interface ValueNode {
  type: string;
  /** text of a simple value */
  text?: string;
  /** fields of an object, or entries of an array */
  children?: [name: string, node: ValueNode][];
}

/** Numbers keep their BSON type (Int32, Long, Double), so saving a document does not change the type of untouched values. */
export const TYPED = { promoteValues: false, promoteLongs: false, bsonRegExp: true } as const;

const bsonType = (v: unknown): string | undefined => (v as { _bsontype?: string } | null)?._bsontype;

export function typeOf(v: unknown): string {
  if (v === null) return 'Null';
  if (v === undefined) return 'Undefined';
  if (Array.isArray(v)) return 'Array';
  if (v instanceof Date) return 'Date';
  const b = bsonType(v);
  if (b) return ({ BSONRegExp: 'Regex' } as Record<string, string>)[b] ?? b;
  if (v instanceof Uint8Array) return 'Binary';
  if (typeof v === 'object') return 'Object';
  return ({ string: 'String', boolean: 'Boolean', number: Number.isInteger(v) ? 'Int32' : 'Double', bigint: 'Long' } as Record<string, string>)[typeof v] ?? typeof v;
}

const iso = (d: Date) => (Number.isNaN(d.getTime()) ? 'Invalid date' : d.toISOString());

const LONG_TEXT = 5000;
const MANY = 1000;

export function toNode(v: unknown): ValueNode {
  const type = typeOf(v);
  if (type === 'Array' || type === 'Object') {
    const all = Object.entries(v as object);
    const children = all.slice(0, MANY).map(([k, x]): [string, ValueNode] => [k, toNode(x)]);
    if (all.length > MANY) children.push(['…', { type: '', text: `${all.length - MANY} more, open Edit to see everything` }]);
    return { type, children };
  }
  let text = type === 'Date' ? iso(v as Date) : type === 'Binary' ? `${(v as { length(): number }).length?.() ?? ''} bytes` : v !== null && typeof v === 'object' && !['ObjectId', 'Int32', 'Long', 'Double', 'Decimal128', 'UUID'].includes(type) ? EJSON.stringify(v, { relaxed: true }) : String(v);
  if (text.length > LONG_TEXT) text = text.slice(0, LONG_TEXT) + '…';
  return { type, text };
}

/** Plain JSON values where the type is clear from the text, {"$number..."} where it is not. */
function toJson(v: unknown): unknown {
  switch (typeOf(v)) {
    case 'Array':
      return (v as unknown[]).map(toJson);
    case 'Object':
      return Object.fromEntries(Object.entries(v as object).map(([k, x]) => [k, toJson(x)]));
    case 'Int32':
      return Number((v as { valueOf(): number }).valueOf());
    case 'Double': {
      const n = Number((v as { valueOf(): number }).valueOf());
      return Number.isFinite(n) && !Number.isInteger(n) ? n : EJSON.serialize(v as object, { relaxed: false });
    }
    case 'String': case 'Boolean': case 'Null':
      return v;
    case 'Undefined':
      return { $undefined: true };
    case 'Date': {
      const d = v as Date;
      const y = d.getUTCFullYear();
      return y >= 1970 && y <= 9999 ? { $date: d.toISOString() } : EJSON.serialize(d as never, { relaxed: false });
    }
    default:
      return EJSON.serialize(v as object, { relaxed: false });
  }
}

export const docText = (doc: unknown) => JSON.stringify(toJson(doc), null, 2);

/** Read text typed by the user: JSON, or shell style such as { a: ObjectId("...") }. */
export function parseText(text: string, what = 'text'): unknown {
  const t = text.trim();
  // a long whole number would be rounded silently while reading
  const bare = t.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""');
  const big = /(?<![\w.])-?\d{16,}(?![\w.])/.exec(bare);
  if (big && !Number.isSafeInteger(Number(big[0]))) throw new Error(`${big[0]} is too large for a plain number. Write NumberLong("${big[0]}").`);
  try {
    return EJSON.parse(relaxedToJson(t), { relaxed: false });
  } catch (e) {
    throw new Error(`The ${what} is not valid: ${(e as Error).message}`);
  }
}

const isPlain = (v: unknown): v is Document => typeOf(v) === 'Object';

export function parseObject(text: string, what: string): Document {
  if (!text.trim()) return {};
  const v = parseText(text, what);
  if (!isPlain(v)) throw new Error(`The ${what} must be an object, for example { field: "value" }.`);
  return v;
}

const same = (a: unknown, b: unknown) => EJSON.stringify({ v: a }, { relaxed: false }) === EJSON.stringify({ v: b }, { relaxed: false });

/** Save an edited document: only fields that changed are written, and only while they still hold what the user saw. */
export async function saveDocument(col: Collection, was: Document, now: Document): Promise<boolean> {
  if (!same(was._id, now._id)) throw new Error('The _id of a document cannot be changed. Clone the document instead.');
  const set: Document = {};
  const unset: Document = {};
  const filter: Document = { _id: was._id };
  const has = (d: Document, k: string) => Object.prototype.hasOwnProperty.call(d, k);
  for (const k of new Set([...Object.keys(was), ...Object.keys(now)])) {
    if (has(was, k) === has(now, k) && same(was[k], now[k])) continue;
    if (!k || k.includes('.') || k.startsWith('$')) throw new Error(`Field "${k}" has a dot, a leading $ or no name, so it cannot be changed here.`);
    // $eq with null also matches a missing field, and the type must be the same too
    filter[k] = has(was, k) ? { $eq: was[k], $exists: true } : { $exists: false };
    if (has(now, k)) set[k] = now[k];
    else unset[k] = '';
  }
  if (!Object.keys(set).length && !Object.keys(unset).length) return false;
  const r = await col.updateOne(filter, { ...(Object.keys(set).length ? { $set: set } : {}), ...(Object.keys(unset).length ? { $unset: unset } : {}) });
  if (r.matchedCount !== 1) throw new Error('Someone changed or deleted this document in the meantime, so nothing was saved. Refresh and try again.');
  return true;
}

export function parseDocuments(text: string): Document[] {
  const v = parseText(text, 'document');
  const list = Array.isArray(v) ? v : [v];
  if (!list.length || !list.every(isPlain)) throw new Error('Type one document { ... } or a list of documents [ { ... }, { ... } ].');
  return list;
}

export function parsePipeline(text: string): { stages: Document[]; writes: boolean } {
  const v = text.trim() ? parseText(text, 'pipeline') : [];
  if (!Array.isArray(v) || !v.every(isPlain)) throw new Error('A pipeline is a list of stages, for example [ { $match: { } } ].');
  return { stages: v, writes: v.some((s) => '$out' in s || '$merge' in s) };
}

export function parseUpdate(text: string): Document | Document[] {
  const v = parseText(text, 'update');
  if (Array.isArray(v) && v.length && v.every(isPlain)) return v;
  if (isPlain(v) && Object.keys(v).length && Object.keys(v).every((k) => k.startsWith('$'))) return v;
  throw new Error('An update needs operators, for example { $set: { status: "done" } }.');
}

export interface FieldFacts {
  path: string;
  /** how many documents have this field */
  count: number;
  types: [type: string, count: number][];
  samples: string[];
}

/** Which fields appear in a sample of documents, with their types. */
export function analyze(docs: Document[], maxFields = 1000): FieldFacts[] {
  const out = new Map<string, { in: Set<number>; types: Map<string, number>; samples: Set<string> }>();
  const visit = (v: unknown, path: string, doc: number, depth: number) => {
    const type = typeOf(v);
    if (path) {
      let f = out.get(path);
      if (!f) {
        if (out.size >= maxFields) return;
        out.set(path, (f = { in: new Set(), types: new Map(), samples: new Set() }));
      }
      f.in.add(doc);
      f.types.set(type, (f.types.get(type) ?? 0) + 1);
      if (type !== 'Object' && type !== 'Array' && type !== 'Null' && f.samples.size < 5) f.samples.add((toNode(v).text ?? '').slice(0, 60));
    }
    if (depth > 6) return;
    if (type === 'Object') for (const [k, x] of Object.entries(v as object)) visit(x, path ? `${path}.${k}` : k, doc, depth + 1);
    // objects inside a list are reached with the same path in a query
    else if (type === 'Array') for (const x of (v as unknown[]).slice(0, 50)) if (typeOf(x) === 'Object') for (const [k, y] of Object.entries(x as object)) visit(y, `${path}.${k}`, doc, depth + 1);
  };
  docs.forEach((d, i) => visit(d, '', i, 0));
  return [...out].map(([path, f]) => ({ path, count: f.in.size, types: [...f.types].sort((a, b) => b[1] - a[1]), samples: [...f.samples] }));
}
