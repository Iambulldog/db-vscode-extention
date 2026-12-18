import { EJSON } from 'bson';

/** Convert a relaxed, shell-style literal ({a: 1, b: ObjectId("..")}) into strict EJSON text. */
export function relaxedToJson(src: string): string {
  let out = '';
  let i = 0;
  const n = src.length;
  const isIdStart = (c: string) => /[A-Za-z_$]/.test(c);
  const isId = (c: string) => /[A-Za-z0-9_$]/.test(c);
  while (i < n) {
    const ch = src[i];
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      let s = '';
      while (j < n && src[j] !== ch) {
        if (src[j] === '\\' && j + 1 < n) {
          s += src[j] === '\\' && src[j + 1] === "'" ? "'" : src[j] + src[j + 1];
          j += 2;
        } else {
          s += src[j] === '"' ? '\\"' : src[j];
          j++;
        }
      }
      if (j >= n) throw new Error('Unterminated string');
      out += `"${s}"`;
      i = j + 1;
    } else if (ch === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') i++;
    } else if (isIdStart(ch)) {
      let j = i;
      while (j < n && isId(src[j])) j++;
      const word = src.slice(i, j);
      let k = j;
      while (/\s/.test(src[k] ?? '')) k++;
      if (src[k] === ':') {
        out += JSON.stringify(word); // unquoted key
        i = j;
      } else if (src[k] === '(' && /^(ObjectId|ISODate|Date|NumberLong|NumberInt|NumberDecimal|UUID)$/.test(word)) {
        let depth = 0;
        let e = k;
        for (; e < n; e++) {
          if (src[e] === '(') depth++;
          else if (src[e] === ')' && --depth === 0) break;
        }
        const inner = src.slice(k + 1, e).trim();
        const arg = inner ? JSON.parse(relaxedToJson(inner)) : undefined;
        switch (word) {
          case 'ObjectId':
            out += JSON.stringify({ $oid: arg });
            break;
          case 'ISODate':
          case 'Date':
            out += JSON.stringify({ $date: arg ?? new Date().toISOString() });
            break;
          case 'NumberLong':
            out += JSON.stringify({ $numberLong: String(arg) });
            break;
          case 'NumberInt':
            out += String(Number(arg));
            break;
          case 'NumberDecimal':
            out += JSON.stringify({ $numberDecimal: String(arg) });
            break;
          case 'UUID':
            out += JSON.stringify({ $uuid: arg });
            break;
        }
        i = e + 1;
      } else {
        out += word; // true/false/null/NaN...
        i = j;
      }
    } else if (ch === ',') {
      let k = i + 1;
      while (/\s/.test(src[k] ?? '')) k++;
      if (src[k] !== '}' && src[k] !== ']') out += ',';
      i++;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

export function parseRelaxed(src: string): unknown {
  return EJSON.parse(relaxedToJson(src), { relaxed: true });
}

/** Split on commas that are not nested in brackets or strings. */
export function splitArgs(src: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let cur = '';
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      cur += c;
      if (c === '\\') cur += src[++i] ?? '';
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    if (c === ',' && depth === 0) {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  if (cur.trim()) out.push(cur);
  return out.map((s) => s.trim());
}

export interface ParsedCall {
  /** null for a raw command document */
  collection: string | null;
  method: string;
  args: unknown[];
  chain: { name: string; args: unknown[] }[];
}

/** Read `name(args)` starting at pos; returns null if not at a call. */
function readCall(src: string, pos: number): { name: string; args: string; end: number } | null {
  const m = /^\s*\.?\s*([A-Za-z_$][\w$]*)\s*\(/.exec(src.slice(pos));
  if (!m) return null;
  const start = pos + m[0].length;
  let depth = 1;
  let quote: string | null = null;
  let i = start;
  for (; i < src.length && depth > 0; i++) {
    const c = src[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '(') depth++;
    else if (c === ')') depth--;
  }
  if (depth) throw new Error('Unbalanced parentheses');
  return { name: m[1], args: src.slice(start, i - 1), end: i };
}

/** Read a quoted string with the usual escapes (\\n, \\", \\uXXXX ...) starting at src[pos]. */
function readQuoted(src: string, pos: number): { value: string; end: number } | null {
  const q = src[pos];
  if (q !== '"' && q !== "'") return null;
  let out = '';
  for (let i = pos + 1; i < src.length; i++) {
    const c = src[i];
    if (c === q) return { value: out, end: i + 1 };
    if (c !== '\\') { out += c; continue; }
    const n = src[++i];
    if (n === undefined) return null;
    const simple: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', '0': '\0' };
    if (n === 'u' && /^[0-9a-fA-F]{4}/.test(src.slice(i + 1, i + 5))) { out += String.fromCharCode(parseInt(src.slice(i + 1, i + 5), 16)); i += 4; }
    else if (n === 'x' && /^[0-9a-fA-F]{2}/.test(src.slice(i + 1, i + 3))) { out += String.fromCharCode(parseInt(src.slice(i + 1, i + 3), 16)); i += 2; }
    else out += simple[n] ?? n;
  }
  return null;
}

export function parseMongoStatement(text: string): ParsedCall {
  const src = text.trim().replace(/;$/, '');
  if (src.startsWith('{')) {
    return { collection: null, method: 'command', args: [parseRelaxed(src)], chain: [] };
  }
  const head = /^db\s*\.\s*/.exec(src);
  if (!head) throw new Error('Expected db.<collection>.<method>(...) or a JSON command document');
  let pos = head[0].length;
  let collection: string;
  const gc = /^getCollection\s*\(\s*/.exec(src.slice(pos));
  const quoted = gc ? readQuoted(src, pos + gc[0].length) : null;
  const close = quoted ? /^\s*\)/.exec(src.slice(quoted.end)) : null;
  if (gc && quoted && close) {
    collection = quoted.value;
    pos = quoted.end + close[0].length;
  } else {
    const m = /^([A-Za-z_$][\w$-]*)/.exec(src.slice(pos));
    if (!m) throw new Error('Missing collection name');
    collection = m[1];
    pos += m[0].length;
  }
  const calls: { name: string; args: unknown[] }[] = [];
  while (pos < src.length) {
    const c = readCall(src, pos);
    if (!c) throw new Error(`Cannot parse near: ${src.slice(pos, pos + 30)}`);
    calls.push({ name: c.name, args: splitArgs(c.args).map(parseRelaxed) });
    pos = c.end;
  }
  if (!calls.length) throw new Error('Missing method call');
  return { collection, method: calls[0].name, args: calls[0].args, chain: calls.slice(1) };
}
