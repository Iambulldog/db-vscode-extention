import { splitName } from './names';
import { Assist, Suggestion, suggest } from './suggest';
import { DbType } from './types';

/** A table named in a statement. */
export interface TableRef {
  /** schema or database, when it was written */
  schema?: string;
  table: string;
  alias?: string;
}

/** What the editor knows about a database. Both may come from a short memory. */
export interface Names {
  /** as the driver lists them */
  tables(database?: string): Promise<string[]>;
  columns(table: string, database?: string): Promise<{ name: string; type: string }[]>;
  databases(): Promise<string[]>;
  /** a name as it is typed: with quotes only when it needs them */
  ident(name: string): string;
}

export interface Offer extends Suggestion {
  /** what the typed letters are compared with */
  filter: string;
}

const WORDS = /^(where|on|using|join|inner|left|right|full|cross|natural|outer|order|group|having|limit|offset|fetch|union|except|intersect|minus|set|values|select|returning|for|window|as|with|lateral|straight_join|force|use|ignore|partition|default|when|from|into|update|delete|insert)$/i;
const isMy = (t: DbType) => t === 'mysql' || t === 'mariadb';

type Token = { name?: string; sign?: string };

/** Names and signs of a statement, without comments and quoted text. */
function tokens(sql: string, type: DbType): Token[] {
  const out: Token[] = [];
  const re = /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^'\\]|\\.|'')*(?:'|$)|`((?:[^`]|``)*)(?:`|$)|\[((?:[^\]]|\]\])*)(?:\]|$)|"((?:[^"]|"")*)(?:"|$)|([A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*)|[(),.;]|\d[\w.]*|[^\s\w]/g;
  for (const m of sql.matchAll(re)) {
    if (m[1] !== undefined) out.push({ name: m[1].replace(/``/g, '`') });
    else if (m[2] !== undefined && type === 'sqlserver') out.push({ name: m[2].replace(/\]\]/g, ']') });
    else if (m[3] !== undefined) out.push(isMy(type) ? { sign: "'" } : { name: m[3].replace(/""/g, '"') });
    else if (m[4] !== undefined) out.push({ name: m[4], sign: 'word' });
    else if (!/^(--|\/\*)/.test(m[0])) out.push({ sign: m[0][0] });
  }
  return out;
}

/** The tables a statement reads or changes, with their short names. */
export function tablesIn(sql: string, type: DbType): TableRef[] {
  const t = tokens(sql, type);
  const out: TableRef[] = [];
  const isWord = (x: Token | undefined, re: RegExp) => x?.sign === 'word' && re.test(x.name!);
  for (let i = 0; i < t.length; i++) {
    if (!isWord(t[i], /^(from|join|update|into)$/i)) continue;
    const list = /^(from|update)$/i.test(t[i].name!);
    let j = i + 1;
    for (;;) {
      if (isWord(t[j], /^(only|lateral|ignore|low_priority)$/i)) j++;
      if (t[j]?.sign === '(') {
        // a subquery: its own FROM is found by the outer loop; here only what follows it counts
        let depth = 0;
        do {
          if (t[j].sign === '(') depth++;
          else if (t[j].sign === ')') depth--;
          j++;
        } while (j < t.length && depth);
        if (isWord(t[j], /^as$/i)) j++;
        if (t[j]?.name !== undefined && !isWord(t[j], WORDS)) j++;
      } else {
        if (t[j]?.name === undefined || isWord(t[j], WORDS)) break;
        const parts = [t[j++].name!];
        while (t[j]?.sign === '.' && t[j + 1]?.name !== undefined) {
          parts.push(t[j + 1].name!);
          j += 2;
        }
        if (t[j]?.sign === '.') break; // the table is still being typed
        const ref: TableRef = { table: parts[parts.length - 1], schema: parts[parts.length - 2] };
        if (isWord(t[j], /^as$/i)) j++;
        if (t[j]?.name !== undefined && !isWord(t[j], WORDS)) ref.alias = t[j++].name;
        out.push(ref);
      }
      if (!list || t[j]?.sign !== ',') break;
      j++;
    }
  }
  return out;
}

/** Does the text end inside a comment or quoted text? */
function insideText(before: string): boolean {
  let last = '';
  for (const m of before.matchAll(/--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^'\\]|\\.|'')*(?:'|$)|"[^"]*(?:"|$)|`[^`]*(?:`|$)/g)) last = m.index + m[0].length === before.length ? m[0] : '';
  return /^--/.test(last) || (/^\/\*/.test(last) && !/^\/\*[\s\S]*\*\/$/.test(last)) || /^'(?:[^'\\]|\\.|'')*$/.test(last);
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
/** the schema that needs no name in front of a table */
const HOME: Partial<Record<DbType, string>> = { postgres: 'public', sqlserver: 'dbo' };
const schemaOf = (listed: string, type: DbType) => {
  const p = splitName(listed);
  return type === 'postgres' || type === 'sqlserver' ? { schema: p.length > 1 ? p[0] : HOME[type]!, table: p[p.length - 1] } : { schema: undefined, table: listed };
};

const offers = (items: Suggestion[]): Offer[] => items.map((s) => ({ ...s, filter: s.label }));

/**
 * What to offer at `caret` of one statement. `from`: where the word that is replaced starts.
 * asked: the user asked for it, or typed a letter; otherwise only what surely fits is offered.
 */
export async function complete(sql: string, caret: number, type: DbType, names: Names, asked: boolean): Promise<{ from: number; items: Offer[] }> {
  const before = sql.slice(0, caret);
  const word = (/[\w$\u0080-\uffff]*$/.exec(before) as RegExpExecArray)[0];
  const none = { from: caret, items: [] };
  if (type === 'mongodb') return mongo(sql, before, word, caret, names, asked);

  if (insideText(before)) return none;

  const refs = tablesIn(sql, type);
  const all = await names.tables();
  const find = (r: TableRef) => {
    const hits = all.filter((x) => same(schemaOf(x, type).table, r.table));
    if (r.schema !== undefined && !isMy(type) && type !== 'oracle') return hits.find((x) => same(schemaOf(x, type).schema!, r.schema!));
    return hits.find((x) => schemaOf(x, type).schema === HOME[type]) ?? hits[0];
  };
  const columnsOf = async (r: TableRef) => {
    if (isMy(type) && r.schema) return names.columns(r.table, r.schema);
    const t = find(r);
    return t ? names.columns(t) : [];
  };

  // after a dot: the columns of that table, or the tables of that schema or database
  const dot = /(?:`([^`]+)`|"([^"]+)"|\[([^\]]+)\]|([\w$\u0080-\uffff]+))\s*\.\s*$/.exec(before.slice(0, before.length - word.length));
  if (dot) {
    const owner = dot[1] ?? dot[2] ?? dot[3] ?? dot[4];
    const fits = (label: string) => label.toLowerCase().includes(word.toLowerCase());
    const named = refs.find((r) => r.alias && same(r.alias, owner)) ?? refs.find((r) => same(r.table, owner));
    const from = caret - word.length;
    if (named) return { from, items: (await columnsOf(named)).filter((c) => fits(c.name)).map((c) => ({ label: c.name, insert: names.ident(c.name), kind: 'column', detail: c.type, filter: c.name })) };
    const inside = isMy(type)
      ? (await names.databases()).some((d) => same(d, owner)) ? await names.tables(owner) : []
      : all.filter((x) => same(schemaOf(x, type).schema ?? '', owner)).map((x) => schemaOf(x, type).table);
    return { from, items: inside.filter(fits).slice(0, 300).map((t) => ({ label: t, insert: names.ident(t), kind: 'table', filter: t })) };
  }

  const loaded = await Promise.all(refs.slice(0, 12).map(async (r) => ({ owner: r.alias ?? r.table, columns: await columnsOf(r) })));
  const owners = new Map<string, { owner: string; type: string }[]>();
  for (const l of loaded) {
    for (const c of l.columns) {
      const at = owners.get(c.name) ?? [];
      if (!at.some((x) => x.owner === l.owner)) owners.set(c.name, [...at, { owner: l.owner, type: c.type }]);
    }
  }
  const assist: Assist = {
    columns: [...owners].map(([name, at]) => ({ name, type: at.length > 1 ? at.map((x) => x.owner).join(', ') : loaded.length > 1 ? `${at[0].owner} · ${at[0].type}` : at[0].type, insert: names.ident(name) })),
    tables: all.map((x) => {
      const s = schemaOf(x, type);
      const plain = s.schema === undefined || s.schema === HOME[type];
      return { name: plain ? s.table : `${s.schema}.${s.table}`, insert: (plain ? [s.table] : [s.schema!, s.table]).map(names.ident).join('.') };
    }),
  };
  const r = suggest(sql, caret, assist, asked);
  return {
    from: r.from,
    items: r.items.flatMap((s): Offer[] => {
      const at = s.kind === 'column' ? owners.get(s.label) : undefined;
      // in more than one table: the name alone would be refused as ambiguous
      if (at && at.length > 1) return at.map((x) => ({ ...s, label: `${x.owner}.${s.label}`, insert: `${names.ident(x.owner)}.${s.insert}`, detail: x.type, filter: s.label }));
      return offers([s]);
    }),
  };
}

const METHODS = ['find', 'findOne', 'aggregate', 'countDocuments', 'distinct', 'insertOne', 'insertMany', 'updateOne', 'updateMany', 'replaceOne', 'deleteOne', 'deleteMany'];

async function mongo(sql: string, before: string, word: string, caret: number, names: Names, asked: boolean) {
  const from = caret - word.length;
  const fits = (x: string) => x.toLowerCase().includes(word.toLowerCase());
  if (/\bdb\s*\.\s*$/.test(before.slice(0, from))) {
    const list = (await names.tables()).filter(fits).slice(0, 300);
    return { from, items: list.map((t): Offer => ({ label: t, insert: /^[A-Za-z_$][\w$]*$/.test(t) ? t : `getCollection(${JSON.stringify(t)})`, kind: 'table', filter: t })) };
  }
  if (/\bdb\s*\.\s*(getCollection\([^)]*\)|[\w$]+)\s*\.\s*$/.test(before.slice(0, from))) {
    return { from, items: offers(METHODS.filter(fits).map((m) => ({ label: m, insert: m, kind: 'keyword' }))) };
  }
  const col = /\bdb\s*\.\s*(?:getCollection\(\s*(["'])(.*?)\1\s*\)|([\w$]+))/.exec(sql);
  const columns = col ? await names.columns(col[2] ?? col[3]) : [];
  const r = suggest(sql, caret, { mongo: true, tables: [], columns: columns.map((c) => ({ ...c, insert: /^[A-Za-z_$][\w$]*$/.test(c.name) ? c.name : JSON.stringify(c.name) })) }, asked);
  return { from: r.from, items: offers(r.items) };
}
