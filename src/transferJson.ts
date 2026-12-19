import * as path from 'path';
import { BSON, Db, Document } from 'mongodb';
import * as vscode from 'vscode';
import { TYPED, docText } from './mongoDocs';
import { RedisSession } from './redisKeys';
import { askTarget, check, pickFile, readWhole, toFile, work } from './transferView';

const { EJSON } = BSON;
const compact = (v: unknown) => JSON.stringify(JSON.parse(docText(v)));

async function readFormat(file: string, format: string): Promise<Record<string, unknown>> {
  let v: Record<string, unknown>;
  try {
    v = JSON.parse((await readWhole(file)).replace(/^\ufeff/, ''));
  } catch (e) {
    throw new Error(`The file could not be read: ${(e as Error).message}`);
  }
  if (v?.format !== format) throw new Error(`This is not a file made by "Export Database" for this kind of database.`);
  return v;
}

/* ───────────── MongoDB ───────────── */

export async function exportMongo(open: () => Promise<Db>, db: string) {
  const file = await askTarget(db, 'json');
  if (!file) return;
  await work(`Export ${db}`, async (progress, token) => {
    const d = await open();
    const list = ((await d.listCollections().toArray()) as Document[]).filter((c) => !String(c.name).startsWith('system.')).sort((a, b) => String(a.name).localeCompare(String(b.name)));
    let total = 0;
    await toFile(file, async (write) => {
      await write(`{"format": "db-connect-mongodb", "version": 1, "collections": [`);
      let first = true;
      for (const c of list) {
        const name = String(c.name);
        const view = c.type === 'view';
        const indexes = view ? [] : (await d.collection(name).listIndexes().toArray()).filter((x) => x.name !== '_id_').map(({ v: _v, ns: _ns, ...rest }) => rest);
        await write(`${first ? '' : ','}\n{"name": ${JSON.stringify(name)}, "options": ${compact(c.options ?? {})}, "indexes": ${JSON.stringify(indexes.map((x) => JSON.parse(docText(x))))}, "documents": [`);
        first = false;
        let n = 0;
        if (!view) {
          for await (const x of d.collection(name).find({}, TYPED)) {
            await write((n++ ? ',\n' : '\n') + compact(x));
            if (n % 500 === 0) {
              check(token);
              progress(`${name}: ${n} document(s)`);
            }
          }
        }
        total += n;
        await write(']}');
        check(token);
      }
      await write('\n]}\n');
    });
    return `"${db}" exported to ${path.basename(file)}: ${list.length} collection(s), ${total} document(s). Not included: users and permissions.`;
  });
}

export async function importMongo(open: () => Promise<Db>, db: string, where: string): Promise<boolean> {
  const file = await pickFile(`Import into ${db}`, ['json']);
  if (!file) return false;
  type Item = { name: string; options: Document; indexes: Document[]; documents: Document[] };
  let list: Item[];
  let existing: Set<string>;
  let d: Db;
  try {
    const v = await readFormat(file, 'db-connect-mongodb');
    list = (EJSON.deserialize({ list: v.collections } as Document, { relaxed: false }) as { list: Item[] }).list;
    if (!Array.isArray(list) || !list.every((c) => c && typeof c.name === 'string' && Array.isArray(c.documents) && Array.isArray(c.indexes))) throw new Error('The file is damaged.');
    d = await open();
    existing = new Set((await d.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
  } catch (e) {
    void vscode.window.showErrorMessage(`Nothing was imported. ${(e as Error).message}`);
    return false;
  }
  const both = list.filter((c) => existing.has(c.name)).map((c) => c.name);
  const detail = [
    `${list.length} collection(s), ${list.reduce((a, c) => a + c.documents.length, 0)} document(s)`,
    both.length ? `These collections already exist, so documents are added to them: ${both.join(', ')}` : '',
    'If one document fails, for example because its _id already exists, what was imported before it stays.',
  ].filter(Boolean).join('\n\n');
  if ((await vscode.window.showWarningMessage(`Import ${path.basename(file)} into "${db}" (${where})?`, { modal: true, detail }, 'Import')) !== 'Import') return false;
  await work(`Import into ${db}`, async (progress, token) => {
    let total = 0;
    let at = '';
    try {
      // views read other collections, so they come last
      for (const c of [...list].sort((a, b) => Number('viewOn' in a.options) - Number('viewOn' in b.options))) {
        at = c.name;
        if (!existing.has(c.name)) await d.createCollection(c.name, c.options);
        if ('viewOn' in c.options) continue;
        for (let i = 0; i < c.documents.length; i += 1000) {
          check(token);
          const part = c.documents.slice(i, i + 1000);
          try {
            await d.collection(c.name).insertMany(part);
          } catch (e) {
            total += Number((e as { insertedCount?: number }).insertedCount ?? 0);
            throw e;
          }
          total += part.length;
          progress(`${c.name}: ${i + part.length} document(s)`);
        }
        for (const { key, ...options } of c.indexes) await d.collection(c.name).createIndex(key, options);
      }
    } catch (e) {
      throw new Error(`The import stopped at collection "${at}" after ${total} document(s), which stay. ${(e as Error).message}`);
    }
    return `${total} document(s) in ${list.length} collection(s) imported into "${db}".`;
  });
  return true;
}

/* ───────────── Redis ───────────── */

/** text, or {"$base64"} for bytes that are not text */
type Text = string | { $base64: string };
interface KeyRecord {
  key: Text;
  type: string;
  /** milliseconds left */
  ttl?: number;
  value?: unknown[];
  dump?: string;
}
const enc = (v: unknown): Text => {
  if (!Buffer.isBuffer(v)) return String(v);
  const t = v.toString('utf8');
  return Buffer.from(t, 'utf8').equals(v) ? t : { $base64: v.toString('base64') };
};
const dec = (v: unknown): string | Buffer => {
  if (typeof v === 'string') return v;
  const b = (v as { $base64?: unknown } | null)?.$base64;
  if (typeof b !== 'string') throw new Error('The file is damaged.');
  return Buffer.from(b, 'base64');
};

async function readRecord(s: RedisSession, key: Buffer): Promise<KeyRecord | undefined> {
  const type = String(await s.raw(['TYPE', key]));
  const ttl = Number(await s.raw(['PTTL', key]));
  if (type === 'none' || ttl === -2) return undefined; // expired meanwhile
  const out: KeyRecord = { key: enc(key), type, ...(ttl >= 0 ? { ttl } : {}) };
  const scan = async (cmd: string, width: number) => {
    // a scan can return an entry twice
    const seen = new Map<string, unknown[]>();
    let cursor = '0';
    do {
      const [next, batch] = (await s.raw([cmd, key, cursor, 'COUNT', '1000'])) as [unknown, unknown[]];
      cursor = String(next);
      for (let i = 0; i < batch.length; i += width) seen.set((batch[i] as Buffer).toString('latin1'), batch.slice(i, i + width).map(enc));
    } while (cursor !== '0');
    return [...seen.values()];
  };
  switch (type) {
    case 'string': {
      const v = await s.raw(['GET', key]);
      if (v === null) return undefined;
      out.value = [enc(v)];
      break;
    }
    case 'hash': out.value = await scan('HSCAN', 2); break;
    case 'zset': out.value = await scan('ZSCAN', 2); break;
    case 'set': out.value = (await scan('SSCAN', 1)).map((x) => x[0]); break;
    case 'list': {
      out.value = [];
      for (let i = 0; ; i += 1000) {
        const part = (await s.raw(['LRANGE', key, String(i), String(i + 999)])) as unknown[];
        for (const x of part) out.value.push(enc(x));
        if (part.length < 1000) break;
      }
      break;
    }
    default: {
      // streams, JSON and other types: the server's own format keeps everything (consumer groups too)
      const v = await s.raw(['DUMP', key]);
      if (!Buffer.isBuffer(v)) return undefined;
      out.dump = v.toString('base64');
    }
  }
  return out;
}

function writeCommands(r: KeyRecord): (string | Buffer)[][] {
  const key = dec(r.key);
  if (r.dump !== undefined) return [['RESTORE', key, '0', Buffer.from(r.dump, 'base64')]];
  const v = r.value ?? [];
  const many = (cmd: string, items: (string | Buffer)[][]) => {
    const out: (string | Buffer)[][] = [];
    for (let i = 0; i < items.length; i += 500) out.push([cmd, key, ...items.slice(i, i + 500).flat()]);
    return out;
  };
  const pair = (x: unknown) => [dec((x as unknown[])[0]), dec((x as unknown[])[1])];
  switch (r.type) {
    case 'string': return [['SET', key, dec(v[0])]];
    case 'hash': return many('HSET', v.map(pair));
    case 'zset': return many('ZADD', v.map((x) => pair(x).reverse()));
    case 'set': return many('SADD', v.map((x) => [dec(x)]));
    case 'list': return many('RPUSH', v.map((x) => [dec(x)]));
  }
  throw new Error(`Keys of type "${r.type}" cannot be imported.`);
}

/** All keys of one Redis database, or only `key`. */
export async function exportRedis(open: () => Promise<RedisSession>, db: string, key?: string) {
  const file = await askTarget(key ?? `redis-${db}`, 'json');
  if (!file) return;
  await work(`Export ${key ?? `Redis database ${db}`}`, async (progress, token) => {
    const s = await open();
    let n = 0;
    try {
      await toFile(file, async (write) => {
        await write('{"format": "db-connect-redis", "version": 1, "keys": [');
        const one = async (k: Buffer) => {
          const r = await readRecord(s, k);
          if (r) await write((n++ ? ',\n' : '\n') + JSON.stringify(r));
        };
        if (key !== undefined) await one(Buffer.from(key, 'utf8'));
        else {
          const seen = new Set<string>();
          let cursor = '0';
          do {
            const [next, keys] = (await s.raw(['SCAN', cursor, 'COUNT', '500'])) as [unknown, Buffer[]];
            cursor = String(next);
            for (const k of keys) {
              const id = k.toString('latin1');
              if (seen.has(id)) continue;
              seen.add(id);
              await one(k);
            }
            check(token);
            progress(`${n} key(s)`);
          } while (cursor !== '0');
        }
        await write('\n]}\n');
        if (!n) throw new Error('There are no keys to export.');
      });
    } finally {
      await s.close();
    }
    return `${n} key(s) exported to ${path.basename(file)}.`;
  });
}

export async function importRedis(open: () => Promise<RedisSession>, db: string, where: string): Promise<boolean> {
  const file = await pickFile(`Import into Redis database ${db}`, ['json']);
  if (!file) return false;
  let s: RedisSession | undefined;
  try {
    let list: KeyRecord[];
    const there = new Set<number>();
    try {
      list = (await readFormat(file, 'db-connect-redis')).keys as KeyRecord[];
      if (!Array.isArray(list) || !list.length) throw new Error('The file has no keys.');
      list.forEach(writeCommands); // a damaged file is found before anything is written
      s = await open();
      for (let i = 0; i < list.length; i++) if (Number(await s.raw(['EXISTS', dec(list[i].key)]))) there.add(i);
    } catch (e) {
      void vscode.window.showErrorMessage(`Nothing was imported. ${(e as Error).message}`);
      return false;
    }
    const detail = `${list.length} key(s) in the file.${there.size ? ` ${there.size} of them already exist here.` : ''}\n\nA time limit continues with the time that was left when the file was made. If one key fails, the ones before it stay.`;
    const buttons = there.size ? ['Keep existing keys', 'Replace existing keys'] : ['Import'];
    const answer = await vscode.window.showWarningMessage(`Import ${path.basename(file)} into Redis database ${db} (${where})?`, { modal: true, detail }, ...buttons);
    if (!answer) return false;
    const replace = answer === 'Replace existing keys';
    const c = s;
    await work(`Import into Redis database ${db}`, async (progress, token) => {
      let n = 0;
      for (let i = 0; i < list.length; i++) {
        if (there.has(i) && !replace) continue;
        check(token);
        const r = list[i];
        const key = dec(r.key);
        try {
          // one step per key: it is complete or not there at all
          await c.raw(['MULTI']);
          if (replace) await c.raw(['DEL', key]);
          for (const cmd of writeCommands(r)) await c.raw(cmd);
          if (r.ttl !== undefined) await c.raw(['PEXPIRE', key, String(Math.max(1, Math.floor(Number(r.ttl))))]);
          const bad = ((await c.raw(['EXEC'])) as unknown[]).find((x) => x instanceof Error);
          if (bad) throw bad;
        } catch (e) {
          await c.raw(['DISCARD']).catch(() => undefined);
          throw new Error(`The import stopped at key "${typeof r.key === 'string' ? r.key.slice(0, 100) : '(binary)'}" after ${n} key(s), which stay. ${(e as Error).message}`);
        }
        if (++n % 200 === 0) progress(`${n} of ${list.length} keys`);
      }
      return `${n} key(s) imported into Redis database ${db}.${there.size && !replace ? ` ${there.size} existing key(s) were kept.` : ''}`;
    });
    return true;
  } finally {
    await s?.close();
  }
}
