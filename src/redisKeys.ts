export interface KeyGroup {
  /** next part of the name */
  name: string;
  /** everything up to and including the separator after `name` */
  prefix: string;
  count: number;
}

/**
 * One level of the key tree: `a:b:c` is key `c` in group `b` in group `a`.
 * Copied into the page as text (toString), so it must not use anything outside its own body.
 */
export function groupKeys(keys: string[], prefix: string): { groups: KeyGroup[]; keys: string[] } {
  const groups = new Map<string, KeyGroup>();
  const own: string[] = [];
  for (const k of keys) {
    if (!k.startsWith(prefix)) continue;
    const end = k.indexOf(':', prefix.length);
    if (end < 0) {
      own.push(k);
      continue;
    }
    const name = k.slice(prefix.length, end);
    const g = groups.get(name);
    if (g) g.count++;
    else groups.set(name, { name, prefix: k.slice(0, end + 1), count: 1 });
  }
  return { groups: [...groups.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })), keys: own.sort() };
}

export type Send = (args: string[]) => Promise<unknown>;

/** Sends commands on a connection of its own, so a MULTI left open in a query window is not touched. */
export interface RedisSession {
  send: Send;
  /** text comes back as bytes, and bytes can be sent */
  raw(args: (string | Buffer)[]): Promise<unknown>;
  close(): Promise<void>;
}

export interface KeyDetail {
  key: string;
  type: string;
  /** milliseconds, -1 for no limit */
  ttl: number;
  size: number | null;
  length: number;
  /** [field, value], [index, value], [member, score], [value] or [id, fields], by type */
  items: string[][];
  /** where the next page starts; undefined when everything was read */
  next?: string;
  /** why nothing can be changed except the key as a whole */
  readOnly?: string;
}

/** Bytes that are not text arrive as this character; writing them back would damage the data. */
const BROKEN = '\ufffd';
export const isBinary = (s: string) => s.includes(BROKEN);

const PAGE = 200;
const BIG = 1_000_000;

const flatPairs = (v: unknown): string[][] => {
  const a = (v as unknown[]).map(String);
  const out: string[][] = [];
  for (let i = 0; i + 1 < a.length; i += 2) out.push([a[i], a[i + 1]]);
  return out;
};

export async function scanKeys(send: Send, o: { pattern: string; type: string; cursor: string; max: number }) {
  const text = o.pattern.trim();
  const match = !text ? '' : /[*?[\]]/.test(text) ? text : `*${text.replace(/\\/g, '\\\\')}*`;
  const keys = new Set<string>();
  let cursor = o.cursor;
  do {
    const [next, batch] = (await send(['SCAN', cursor, ...(match ? ['MATCH', match] : []), 'COUNT', '1000', ...(o.type ? ['TYPE', o.type] : [])])) as [string, string[]];
    cursor = String(next);
    for (const k of batch) keys.add(String(k));
  } while (cursor !== '0' && keys.size < o.max);
  return { keys: [...keys], cursor, total: Number(await send(['DBSIZE'])) };
}

export async function keySummary(send: Send, keys: string[]): Promise<Record<string, [type: string, ttl: number, size: number | null]>> {
  const rows = await Promise.all(
    keys.map(async (k) => [k, [String(await send(['TYPE', k])), Number(await send(['PTTL', k])), await memory(send, k)]] as const),
  );
  return Object.fromEntries(rows) as never;
}

const memory = (send: Send, k: string) => send(['MEMORY', 'USAGE', k]).then((v) => (v === null ? null : Number(v)), () => null);

export async function readKey(send: Send, key: string, from?: string, filter = ''): Promise<KeyDetail> {
  const type = String(await send(['TYPE', key]));
  if (type === 'none') throw new Error('This key does not exist any more.');
  const d: KeyDetail = { key, type, ttl: Number(await send(['PTTL', key])), size: await memory(send, key), length: 0, items: [] };
  const n = async (cmd: string) => Number(await send([cmd, key]));
  const scan = async (cmd: string) => {
    let cursor = from ?? '0';
    const match = filter ? ['MATCH', /[*?[\]]/.test(filter) ? filter : `*${filter.replace(/\\/g, '\\\\')}*`] : [];
    const out: unknown[] = [];
    // a filter can return empty pages, so go on until there is something to show
    do {
      const [next, batch] = (await send([cmd, key, cursor, ...match, 'COUNT', String(PAGE)])) as [string, unknown[]];
      cursor = String(next);
      out.push(...batch);
    } while (cursor !== '0' && out.length < PAGE);
    if (cursor !== '0') d.next = cursor;
    return out;
  };
  const start = Number(from ?? 0);
  const range = [String(start), String(start + PAGE - 1)];
  switch (type) {
    case 'string':
      d.length = await n('STRLEN');
      if (d.length > BIG) {
        d.items = [[String(await send(['GETRANGE', key, '0', '9999']))]];
        d.readOnly = 'This value is larger than 1 MB. Only the beginning is shown, and it cannot be edited here.';
      } else d.items = [[String(await send(['GET', key]))]];
      break;
    case 'hash':
      d.length = await n('HLEN');
      d.items = flatPairs(await scan('HSCAN'));
      break;
    case 'set':
      d.length = await n('SCARD');
      d.items = (await scan('SSCAN')).map((v) => [String(v)]);
      break;
    case 'list':
      d.length = await n('LLEN');
      d.items = ((await send(['LRANGE', key, ...range])) as unknown[]).map((v, i) => [String(start + i), String(v)]);
      if (start + PAGE < d.length) d.next = String(start + PAGE);
      break;
    case 'zset':
      d.length = await n('ZCARD');
      d.items = flatPairs(await send(['ZRANGE', key, ...range, 'WITHSCORES']));
      if (start + PAGE < d.length) d.next = String(start + PAGE);
      break;
    case 'stream': {
      d.length = await n('XLEN');
      const rows = (await send(['XRANGE', key, from ?? '-', '+', 'COUNT', String(PAGE + 1)])) as [string, string[]][];
      d.items = rows.slice(0, PAGE).map(([id, f]) => [String(id), JSON.stringify(Object.fromEntries(flatPairs(f)))]);
      if (rows.length > PAGE) d.next = String(rows[PAGE][0]);
      break;
    }
    default:
      d.readOnly = `Keys of type ${type} cannot be shown here.`;
  }
  return d;
}

const CHANGED = 'Someone changed this key in the meantime, so nothing was saved. Refresh and try again.';

/** Check, then write, as one step: when the key changes in between, nothing is written. */
async function guarded(send: Send, key: string, check: () => Promise<string[][]>) {
  await send(['WATCH', key]);
  let commands: string[][];
  try {
    commands = await check();
  } catch (e) {
    await send(['UNWATCH']);
    throw e;
  }
  await send(['MULTI']);
  try {
    for (const c of commands) await send(c);
  } catch (e) {
    await send(['DISCARD']).catch(() => undefined);
    throw e;
  }
  const r = (await send(['EXEC'])) as unknown[] | null;
  if (r === null) throw new Error(CHANGED);
  const bad = r.find((x) => x instanceof Error);
  if (bad) throw bad;
}

const asScore = (s: string) => {
  const t = s.trim();
  if (!/^[+-]?(inf|\d+(\.\d*)?(e[+-]?\d+)?|\.\d+(e[+-]?\d+)?)$/i.test(t)) throw new Error(`"${s.slice(0, 40)}" is not a valid score.`);
  return t;
};

const text = (...v: string[]) => {
  if (v.some(isBinary)) throw new Error('This holds binary data that cannot be shown exactly, so it cannot be changed here.');
};

/** Change one entry (`was` is what the page showed), add one (`was` undefined) or delete one (`now` undefined). */
export async function writeItem(send: Send, key: string, type: string, was?: string[], now?: string[]) {
  text(key, ...(was ?? []), ...(now ?? []));
  await guarded(send, key, async () => {
    if (String(await send(['TYPE', key])) !== type) throw new Error(CHANGED);
    const same = (v: unknown, want: string) => {
      if (v === null || v === undefined || String(v) !== want) throw new Error(CHANGED);
    };
    switch (type) {
      case 'string': {
        if (!was || !now) break;
        same(await send(['GET', key]), was[0]);
        const ttl = Number(await send(['PTTL', key]));
        return [['SET', key, now[0]], ...(ttl > 0 ? [['PEXPIRE', key, String(ttl)]] : [])];
      }
      case 'hash':
        if (was) same(await send(['HGET', key, was[0]]), was[1]);
        if (!now) return [['HDEL', key, was![0]]];
        if (now[0] !== was?.[0] && Number(await send(['HEXISTS', key, now[0]]))) throw new Error(`Field "${now[0]}" already exists.`);
        return [['HSET', key, now[0], now[1]], ...(was && was[0] !== now[0] ? [['HDEL', key, was[0]]] : [])];
      case 'list': {
        if (!was) return [['RPUSH', key, now![1]]];
        same(await send(['LINDEX', key, was[0]]), was[1]);
        if (now) return [['LSET', key, was[0], now[1]]];
        // Redis cannot delete by position: mark the entry with a unique text, then delete that text
        const mark = `dbconnect-delete-${Date.now()}-${Math.random()}`;
        return [['LSET', key, was[0], mark], ['LREM', key, '1', mark]];
      }
      case 'set':
        if (was && !Number(await send(['SISMEMBER', key, was[0]]))) throw new Error(CHANGED);
        if (!now) return [['SREM', key, was![0]]];
        if (now[0] !== was?.[0] && Number(await send(['SISMEMBER', key, now[0]]))) throw new Error('This value is already in the set.');
        // add first: a set that becomes empty is deleted together with its time limit
        return [['SADD', key, now[0]], ...(was && was[0] !== now[0] ? [['SREM', key, was[0]]] : [])];
      case 'zset':
        if (was) same(await send(['ZSCORE', key, was[0]]), was[1]);
        if (!now) return [['ZREM', key, was![0]]];
        if (now[0] !== was?.[0] && (await send(['ZSCORE', key, now[0]])) !== null) throw new Error(`Member "${now[0]}" already exists.`);
        return [['ZADD', key, asScore(now[1]), now[0]], ...(was && was[0] !== now[0] ? [['ZREM', key, was[0]]] : [])];
      case 'stream':
        if (was && !now) return [['XDEL', key, was[0]]];
    }
    throw new Error('This cannot be changed here.');
  });
}

export const NEW_TYPES = ['string', 'hash', 'list', 'set', 'zset'];

export async function createKey(send: Send, key: string, type: string, item: string[], ttlSeconds: number) {
  if (!key) throw new Error('The key needs a name.');
  if (!NEW_TYPES.includes(type)) throw new Error('This type cannot be created here.');
  const commands: Record<string, () => string[]> = {
    string: () => ['SET', key, item[1]],
    hash: () => ['HSET', key, item[0], item[1]],
    list: () => ['RPUSH', key, item[1]],
    set: () => ['SADD', key, item[1]],
    zset: () => ['ZADD', key, asScore(item[1]), item[0]],
  };
  await guarded(send, key, async () => {
    if (Number(await send(['EXISTS', key]))) throw new Error(`Key "${key}" already exists.`);
    return [commands[type](), ...(ttlSeconds > 0 ? [['EXPIRE', key, String(ttlSeconds)]] : [])];
  });
}

export async function renameKey(send: Send, key: string, to: string) {
  text(key);
  if (!to) throw new Error('The key needs a name.');
  if (!Number(await send(['RENAMENX', key, to]))) throw new Error(`Key "${to}" already exists.`);
}

/** 0 removes the limit */
export async function setTtl(send: Send, key: string, seconds: number) {
  text(key);
  if (!Number.isSafeInteger(seconds) || seconds < 0) throw new Error('The time limit must be a whole number of seconds.');
  if (seconds === 0) {
    await send(['PERSIST', key]);
    if (!Number(await send(['EXISTS', key]))) throw new Error('This key does not exist any more.');
  } else if (!Number(await send(['EXPIRE', key, String(seconds)]))) throw new Error('This key does not exist any more.');
}

/** Returns how many keys were really deleted. */
export async function deleteKeys(send: Send, keys: string[]): Promise<number> {
  text(...keys);
  let n = 0;
  for (let i = 0; i < keys.length; i += 500) n += Number(await send(['DEL', ...keys.slice(i, i + 500)]));
  return n;
}
