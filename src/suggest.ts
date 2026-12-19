/** A word the SQL box can offer. `insert` is the text that is typed (quoted when the name needs it). */
export interface Suggestion {
  label: string;
  insert: string;
  kind: 'column' | 'table' | 'keyword' | 'operator';
  detail?: string;
}

export interface Assist {
  columns: { name: string; type: string; insert: string }[];
  tables: { name: string; insert: string }[];
  mongo?: boolean;
}

/**
 * What to offer at `caret`. This function is copied into the page as text (toString),
 * so it must not use anything outside its own body.
 */
export function suggest(text: string, caret: number, assist: Assist, asked: boolean): { from: number; items: Suggestion[] } {
  const before = text.slice(0, caret);
  const none = { from: caret, items: [] as Suggestion[] };

  // inside quoted text or a comment nothing is offered; `name is treated as the start of a name
  let open = '';
  let openAt = 0;
  for (let i = 0; i < before.length; i++) {
    const ch = before[i];
    if (open) {
      if (open === '--') {
        if (ch === '\n') open = '';
      } else if (open === '/*') {
        if (ch === '*' && before[i + 1] === '/') (open = ''), i++;
      } else if (ch === '\\' && open !== '`') i++;
      else if (ch === open) open = '';
    } else if (ch === "'" || ch === '"' || ch === '`') (open = ch), (openAt = i);
    else if (!assist.mongo && ch === '-' && before[i + 1] === '-') open = '--';
    else if (ch === '/' && before[i + 1] === '*') (open = '/*'), i++;
  }
  const inName = open === '`';
  if (open && !inName && !(assist.mongo && open === '"')) return none;

  const word = open ? before.slice(openAt + 1) : (/[\w$\u0080-\uffff]*$/.exec(before) as RegExpExecArray)[0];
  const from = open && inName ? openAt : caret - word.length;
  if (/^\d/.test(word)) return none;
  const low = word.toLowerCase();

  const K = (list: string[], kind: 'keyword' | 'operator' = 'keyword'): Suggestion[] => list.map((x) => ({ label: x, insert: x, kind }));
  const columns: Suggestion[] = assist.columns.map((c) => ({ label: c.name, insert: open === '"' ? c.name : c.insert, kind: 'column', detail: c.type }));
  const tables: Suggestion[] = assist.tables.map((t) => ({ label: t.name, insert: t.insert, kind: 'table' }));

  let groups: Suggestion[][];
  let contextual = false;
  if (assist.mongo) {
    groups = [columns, K(['$eq', '$ne', '$gt', '$gte', '$lt', '$lte', '$in', '$nin', '$and', '$or', '$exists', '$regex', 'find', 'limit', 'skip', 'sort', 'countDocuments', 'aggregate', 'distinct', 'ObjectId', 'ISODate'])];
  } else {
    // text before the word, without quoted values, so their content is not read as keywords
    const head = before.slice(0, from).replace(/'(?:[^'\\]|\\.|'')*'/g, "''").replace(/--.*$/gm, '').toUpperCase();
    const tail = /([A-Z_]+|[=<>(,.]|\S)\s*$/.exec(head);
    const last = tail ? tail[1] : '';
    const spaced = /\s$/.test(head);
    // the clause the caret is in
    const found = head.replace(/`[^`]*`|"[^"]*"/g, 'X').match(/\b(SELECT|FROM|JOIN|WHERE|ON|HAVING|SET|UPDATE|INTO|LIMIT|ORDER BY|GROUP BY)\b/g);
    const clause = found ? found[found.length - 1] : '';

    const clauses = K(['WHERE', 'ORDER BY', 'GROUP BY', 'HAVING', 'LIMIT', 'OFFSET', 'INNER JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'ON', 'AS', 'UNION']);
    const logic = K(['AND', 'OR', 'NOT', 'IN', 'LIKE', 'BETWEEN', 'IS NULL', 'IS NOT NULL', 'EXISTS']);
    const compare = K(['=', '<>', '>', '>=', '<', '<='], 'operator');
    const funcs = K(['COUNT(*)', 'SUM(', 'AVG(', 'MIN(', 'MAX(', 'NOW()', 'DATE(', 'COALESCE(', 'CONCAT(', 'LOWER(', 'UPPER(', 'DISTINCT', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'NULL']);
    const starts = K(['SELECT', 'INSERT INTO', 'UPDATE', 'DELETE FROM', 'SET', 'VALUES', 'SHOW', 'EXPLAIN', 'FROM']);
    const order = K(['ASC', 'DESC']);

    const wantsColumn = /^(WHERE|AND|OR|NOT|BY|SELECT|DISTINCT|ON|SET|HAVING|,|\(|\.)$/.test(last) && !/^(FROM|JOIN|LIMIT|UPDATE|INTO)$/.test(clause);
    if (/^(FROM|JOIN|UPDATE|INTO)$/.test(last) || (last === '.' && /^(FROM|JOIN|UPDATE|INTO)$/.test(clause)) || (last === ',' && clause === 'FROM')) {
      groups = [tables];
      contextual = true;
    } else if (last === '.') {
      groups = [columns];
      contextual = true;
    } else if (!head.trim()) groups = [starts];
    else if (wantsColumn) {
      groups = [columns, funcs, logic, starts];
      contextual = true;
    } else if (clause === 'FROM' || clause === 'JOIN') {
      groups = [clauses, tables, columns, logic];
      contextual = spaced;
    } else if (clause === 'ORDER BY') {
      groups = [order, K(['LIMIT', 'OFFSET']), columns];
      contextual = spaced;
    } else if (clause === 'LIMIT') groups = [K(['OFFSET'])];
    else if (clause === 'WHERE' || clause === 'ON' || clause === 'HAVING') {
      const value = /^[=<>]$/.test(last) || /^(LIKE|IN|BETWEEN|IS)$/.test(last);
      // after `column ` come operators; after a finished comparison come AND, ORDER BY...
      const bare = assist.columns.some((c) => c.name.toUpperCase() === last) || /[`"]$/.test(last);
      const compared = /(=|<|>|\bLIKE|\bIN|\bBETWEEN|\bIS)\s*(NOT\s+)?[`"]?[\w$]+[`"]?\s*$/.test(head);
      groups = value ? [funcs, columns] : bare && !compared ? [compare, logic, clauses] : [logic, clauses, columns, funcs];
      contextual = spaced && !value;
    } else groups = [columns, clauses, funcs, logic, starts, tables];
  }

  if (!low && !asked && !contextual) return none;
  const first: Suggestion[] = [];
  const rest: Suggestion[] = [];
  const seen = new Set<string>();
  // a word typed on purpose may belong to another group, so every group is searched, the fitting ones first
  for (const g of groups) {
    for (const s of g) {
      const l = s.label.toLowerCase();
      const id = s.kind + l;
      if (seen.has(id) || (inName && s.kind !== 'column' && s.kind !== 'table')) continue;
      if (!low || l.startsWith(low)) first.push(s);
      else if (low.length > 1 && l.includes(low) && s.kind !== 'keyword') rest.push(s);
      else continue;
      seen.add(id);
    }
  }
  const items = [...first, ...rest];
  // nothing left to complete
  if (items.length === 1 && items[0].insert === text.slice(from, caret)) return none;
  return { from, items: items.slice(0, 50) };
}
