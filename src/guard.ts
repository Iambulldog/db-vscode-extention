import type { Driver } from './drivers';
import { parseMongoStatement } from './mongoQuery';
import { tokenize } from './moreDrivers';
import { ConnectionConfig, DbType } from './types';

/** What a statement does, judged from its text. When in doubt it counts as writing. */
export interface Effect {
  write: boolean;
  /** why it deserves a second look, for example a DELETE without WHERE */
  danger?: string;
}

/** The statement without the content of strings, quoted names and comments. */
export function bare(sql: string, type: DbType): string {
  const my = type === 'mysql' || type === 'mariadb';
  let out = '';
  let i = 0;
  const until = (close: string, backslash: boolean) => {
    for (i++; i < sql.length; i++) {
      if (backslash && sql[i] === '\\') i++;
      else if (sql[i] === close) {
        if (sql[i + 1] !== close) break;
        i++;
      }
    }
    i++;
  };
  while (i < sql.length) {
    const c = sql[i];
    const two = sql.slice(i, i + 2);
    if ((two === '--' && (!my || /^--(\s|$)/.test(sql.slice(i, i + 3)))) || (my && c === '#')) {
      while (i < sql.length && sql[i] !== '\n') i++;
      out += ' ';
    } else if (two === '/*') {
      const run = my ? /^\/\*M?!\d*/.exec(sql.slice(i, i + 12)) : null;
      if (run) {
        i += run[0].length; // MySQL runs what is inside
        out += ' ';
        continue;
      }
      let depth = 1;
      for (i += 2; i < sql.length && depth; i++) {
        if (sql.startsWith('*/', i)) { depth--; i++; }
        else if ((type === 'postgres' || type === 'sqlserver') && sql.startsWith('/*', i)) { depth++; i++; }
      }
      out += ' ';
    } else if (two === '*/') {
      i += 2;
      out += ' ';
    } else if (c === "'" || c === '"' || (my && c === '`')) {
      until(c, (my && c !== '`') || (type === 'postgres' && c === "'" && /(^|[^\w$])[eE]$/.test(sql.slice(Math.max(0, i - 2), i))));
      out += "''";
    } else if (type === 'sqlserver' && c === '[') {
      until(']', false);
      out += "''";
    } else if (type === 'postgres' && c === '$' && !/[\w$]/.test(sql[i - 1] ?? '')) {
      const tag = /^\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/.exec(sql.slice(i, i + 80))?.[0];
      const end = tag ? sql.indexOf(tag, i + tag.length) : -1;
      if (!tag) { out += c; i++; continue; }
      i = end < 0 ? sql.length : end + tag.length;
      out += "''";
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

const READS = /^(SELECT|WITH|SHOW|EXPLAIN|DESCRIBE|DESC|VALUES|TABLE|USE|HELP)\b/i;
const SESSION = /^(SET|RESET|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|END|ABORT|START\s+TRANSACTION)\b/i;
const CHANGES = /\b(INSERT|UPDATE|DELETE|MERGE|REPLACE|INTO|OPENROWSET|OPENQUERY)\b(?!\s*\()/i;
/** SQL Server needs no semicolon between statements, so one can stand anywhere in the text */
const CHANGES_MS = /\b(INSERT|UPDATE|DELETE|MERGE|INTO|EXEC|EXECUTE|DROP|ALTER|CREATE|TRUNCATE|GRANT|REVOKE|DENY|DBCC|BACKUP|RESTORE|SHUTDOWN|KILL|BULK|RECONFIGURE|WRITETEXT|UPDATETEXT|OPENROWSET|OPENQUERY|OPENDATASOURCE)\b/i;

function writes(text: string, type: DbType): boolean {
  const t = text.replace(/^[\s(]+/, '').replace(/\bFOR\s+(NO\s+KEY\s+)?UPDATE\b/gi, ' ');
  if (!t) return false;
  if (type === 'sqlserver') return CHANGES_MS.test(t) || /\b(OPENROWSET|OPENQUERY)\b/i.test(t) || !/^(SELECT|WITH|USE|SET|BEGIN|COMMIT|ROLLBACK|SAVE|PRINT|DECLARE|IF|WAITFOR)\b/i.test(t);
  if (type === 'oracle' && /^(BEGIN|END)\b/i.test(t)) return true; // a PL/SQL block
  if (SESSION.test(t)) return /^SET\s+(GLOBAL|PERSIST|PERSIST_ONLY|PASSWORD|DEFAULT\s+ROLE)\b|@@(GLOBAL|PERSIST|PERSIST_ONLY)\b/i.test(t);
  if (!READS.test(t)) return true;
  if (/^(EXPLAIN|DESCRIBE|DESC)\b/i.test(t)) return /\bANALY[SZ]E\b/i.test(t) && CHANGES.test(t);
  if (/^(SHOW|USE|HELP)\b/i.test(t)) return false;
  return CHANGES.test(t);
}

/** Words of a statement that can remove more than was meant. */
function dangerOf(text: string, type: DbType): string | undefined {
  let t = text.replace(/\bON\s+(DELETE|UPDATE)\b|\b(DO|KEY|FOR)\s+UPDATE\b/gi, ' ');
  const whole = (part: string) => {
    if (type !== 'sqlserver' && !/^\s*(WITH|DELETE|UPDATE)\b/i.test(part)) return undefined;
    const m = /\b(DELETE|UPDATE)\b(?!\s*\()([\s\S]*)/i.exec(part);
    return m && !/\bWHERE\b/i.test(m[2]) ? `${m[1].toUpperCase()} without WHERE: every row is affected` : undefined;
  };
  for (;;) {
    const m = /\(([^()]*)\)/.exec(t);
    if (!m) break;
    const inside = whole(m[1]);
    if (inside) return inside;
    t = t.slice(0, m.index) + " '' " + t.slice(m.index + m[0].length);
  }
  const word = (type === 'sqlserver' ? /\b(DROP|TRUNCATE)\b/i : /^\s*(DROP|TRUNCATE)\b/i).exec(t)?.[1].toUpperCase();
  if (word) return word === 'DROP' ? 'DROP deletes it with everything in it' : 'TRUNCATE deletes every row';
  if (/^\s*ALTER\b[\s\S]*\bDROP\b/i.test(t)) return 'ALTER … DROP can delete data';
  return whole(t);
}

const MONGO_READS = new Set(['find', 'findOne', 'aggregate', 'countDocuments', 'count', 'distinct']);
const MONGO_COMMANDS = new Set(['find', 'count', 'distinct', 'aggregate', 'explain', 'ping', 'hello', 'ismaster', 'buildinfo', 'dbstats', 'collstats', 'datasize', 'serverstatus', 'hostinfo', 'listcollections', 'listindexes', 'listdatabases', 'listcommands', 'connectionstatus', 'usersinfo', 'rolesinfo', 'currentop', 'replsetgetstatus', 'getparameter', 'getlog', 'top', 'validate']);
const pipelineWrites = (p: unknown) => Array.isArray(p) && p.some((s) => !!s && typeof s === 'object' && ('$out' in s || '$merge' in s));

function mongoCommand(cmd: unknown): boolean {
  const name = cmd && typeof cmd === 'object' ? Object.keys(cmd)[0] ?? '' : '';
  return !MONGO_COMMANDS.has(name.toLowerCase()) || pipelineWrites((cmd as { pipeline?: unknown }).pipeline);
}

const REDIS_READS = new Set(('PREVIEW PING ECHO SELECT INFO DBSIZE TIME LASTSAVE COMMAND EXISTS TYPE TTL PTTL EXPIRETIME PEXPIRETIME KEYS SCAN RANDOMKEY OBJECT DUMP ' +
  'GET MGET GETRANGE SUBSTR STRLEN GETBIT BITCOUNT BITPOS BITFIELD_RO LCS HGET HMGET HGETALL HKEYS HVALS HLEN HEXISTS HSTRLEN HSCAN HRANDFIELD HTTL HPTTL HEXPIRETIME HPEXPIRETIME ' +
  'LRANGE LINDEX LLEN LPOS SMEMBERS SISMEMBER SMISMEMBER SCARD SRANDMEMBER SSCAN SINTER SUNION SDIFF SINTERCARD ' +
  'ZRANGE ZREVRANGE ZRANGEBYSCORE ZREVRANGEBYSCORE ZRANGEBYLEX ZREVRANGEBYLEX ZSCORE ZMSCORE ZCARD ZCOUNT ZLEXCOUNT ZRANK ZREVRANK ZSCAN ZRANDMEMBER ZINTER ZUNION ZDIFF ZINTERCARD ' +
  'XRANGE XREVRANGE XLEN XREAD XINFO XPENDING PFCOUNT GEOPOS GEODIST GEOHASH GEOSEARCH GEORADIUS_RO GEORADIUSBYMEMBER_RO SORT_RO EVAL_RO EVALSHA_RO FCALL_RO ' +
  'WATCH UNWATCH DISCARD ROLE JSON.GET JSON.MGET JSON.TYPE JSON.OBJKEYS JSON.OBJLEN JSON.ARRLEN JSON.STRLEN FT._LIST FT.INFO FT.SEARCH').split(' '));
const REDIS_SUB: Record<string, RegExp> = { CONFIG: /^(GET|HELP)$/, CLIENT: /^(LIST|INFO|ID|GETNAME|HELP)$/, MEMORY: /^(USAGE|STATS|DOCTOR|HELP)$/, SLOWLOG: /^(GET|LEN|HELP)$/, SCRIPT: /^(EXISTS|HELP)$/, ACL: /^(LIST|WHOAMI|CAT|USERS|GETUSER|HELP)$/, CLUSTER: /^(INFO|NODES|SLOTS|SHARDS|MYID|KEYSLOT|HELP)$/, LATENCY: /^(LATEST|HISTORY|DOCTOR|HELP)$/, MODULE: /^(LIST|HELP)$/, PUBSUB: /^\w+$/ };

export function redisWrites(args: readonly (string | Buffer)[]): boolean {
  const [a = '', b = ''] = args.slice(0, 2).map((x) => String(x).toUpperCase());
  return !(REDIS_READS.has(a) || REDIS_SUB[a]?.test(b));
}

export function effectOf(type: DbType, text: string): Effect {
  if (type === 'redis') {
    const args = tokenize(text.trim());
    const name = (args[0] ?? '').toUpperCase();
    if (!name) return { write: false };
    return { write: redisWrites(args), danger: name === 'FLUSHALL' ? 'FLUSHALL deletes every key of every database' : name === 'FLUSHDB' ? 'FLUSHDB deletes every key of this database' : undefined };
  }
  if (type === 'mongodb') {
    let s;
    try {
      s = parseMongoStatement(text);
    } catch {
      return { write: false }; // it cannot run; the error is shown when it is tried
    }
    if (s.collection === null) {
      const name = Object.keys((s.args[0] as object) ?? {})[0] ?? '';
      return { write: mongoCommand(s.args[0]), danger: /^drop/i.test(name) ? `${name} deletes it with everything in it` : undefined };
    }
    const all = /^(deleteMany|updateMany)$/.test(s.method) && !Object.keys((s.args[0] as object) ?? {}).length;
    return { write: !MONGO_READS.has(s.method) || (s.method === 'aggregate' && pipelineWrites(s.args[0])), danger: all ? `${s.method} without a filter: every document is affected` : undefined };
  }
  const parts = bare(text, type).split(';');
  const write = parts.some((p) => writes(p, type));
  return { write, danger: write ? parts.map((p) => dangerOf(p, type)).find(Boolean) : undefined };
}

export class ReadOnlyError extends Error {
  constructor() {
    super('This connection is read-only, so nothing was changed. To allow changes, edit the connection and turn off "Read-only".');
  }
}

/** An object whose named methods refuse to work. `check` can look at the arguments of the others. */
function refusing<T extends object>(target: T, refused: RegExp, check?: (name: string, args: unknown[]) => unknown): T {
  return new Proxy(target, {
    get(t, prop) {
      const v = Reflect.get(t, prop, t);
      if (typeof v !== 'function') return v;
      const name = String(prop);
      return (...args: unknown[]) => {
        if (refused.test(name)) throw new ReadOnlyError();
        return check?.(name, args) ?? v.apply(t, args);
      };
    },
  });
}

/** A driver that only reads. The SQL drivers also ask the server for read-only transactions (see `readOnly` there). */
export function readOnlyDriver(d: Driver, cfg: ConnectionConfig): Driver {
  const no = async () => { throw new ReadOnlyError(); };
  const changed: Partial<Driver> = {
    query: async (sql, db, opts) => {
      if (effectOf(cfg.type, sql).write) throw new ReadOnlyError();
      // the statement already runs in a transaction that is closed after it
      if (cfg.type !== 'mongodb' && cfg.type !== 'redis' && /^\s*(BEGIN|START|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|END|ABORT)\b/i.test(bare(sql, cfg.type))) throw new Error('A read-only connection needs no transaction statements. Run the SELECT alone.');
      return d.query(sql, db, opts);
    },
    // looking is allowed: that transaction is always rolled back
    session: async (db, commit, work) => { if (commit) throw new ReadOnlyError(); return d.session!(db, false, (s) => work({ rows: s.rows, run: no })); },
    updateRows: no, updateRow: no, deleteRows: no, runDdl: no,
    editInfo: async () => ({ reason: 'This connection is read-only. You can change that in its settings.' }),
    transfer: async (db) => refusing(await d.transfer!(db), /^(beginWrite|insert|script|afterImport)$/),
    redisSession: async (db) => {
      const s = await d.redisSession!(db);
      const only = <A extends readonly (string | Buffer)[]>(f: (a: A) => Promise<unknown>) => async (a: A) => {
        if (redisWrites(a)) throw new ReadOnlyError();
        return f(a);
      };
      return { ...s, send: only(s.send), raw: only(s.raw) };
    },
    mongoDb: async (db) => {
      const bad = /^(insert|update|delete|replace|bulkWrite|findOneAnd|drop|rename|create|initialize|remove|set)/;
      const look = (name: string, args: unknown[]) => {
        if (name === 'aggregate' && pipelineWrites(args[0])) throw new ReadOnlyError();
        if (name === 'command' && mongoCommand(args[0])) throw new ReadOnlyError();
      };
      const raw = await d.mongoDb!(db);
      return refusing(raw, bad, (name, args) => {
        look(name, args);
        return name === 'collection' ? refusing(raw.collection(args[0] as string), bad, look) : undefined;
      });
    },
  };
  return new Proxy(d, {
    get(t, prop) {
      const v = Reflect.get(t, prop, t);
      if (v !== undefined && Object.prototype.hasOwnProperty.call(changed, prop)) return changed[prop as keyof Driver];
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
}
