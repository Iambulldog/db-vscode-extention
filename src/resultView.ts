import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as vscode from 'vscode';
import { WIDTHS_CSS, WIDTHS_JS } from './columnWidths';
import { actionLog } from './actionLog';
import { CELL_MENU_CSS, CELL_MENU_HTML, cellMenuScript } from './cellMenu';
import { COPY_STYLES, formatRows, parseRow, quote, textOf } from './cellTools';
import { Assist, suggest } from './suggest';
import type { Sort } from './tableQuery';
import { PRODUCTION_CSS } from './structureView';
import { ConnectionConfig, QueryResult, nameOf } from './types';

let panel: vscode.WebviewPanel | undefined;
let listener: vscode.Disposable | undefined;

/** Describes a result that came from one table and can be edited cell by cell. */
export interface EditContext {
  /** columns that identify a row (never editable) */
  keys: string[];
  /** when set, only these columns can be edited */
  columns?: string[];
  /** columns that stay read-only (their value cannot be saved exactly) */
  locked?: string[];
  /** a cell can be set to an SQL expression */
  expressions?: boolean;
  /** rows can be added, with values for these columns */
  insert?: string[];
  /** rows can be deleted */
  remove?: boolean;
}

export interface ResultBlock {
  result?: QueryResult;
  error?: string;
  sql: string;
  edit?: EditContext;
  /** why this result cannot be edited, shown above the grid */
  readOnlyReason?: string;
}

export interface CellEdit {
  /** a number after the last row stands for a new row */
  row: number;
  col: number;
  /** null means SET NULL */
  value: string | null;
  /** value is an SQL expression, not text */
  fn?: boolean;
}

/** Resolves with the edits that were written, so the grid can mark them as saved. */
export type ApplyHandler = (block: number, edits: CellEdit[]) => Promise<CellEdit[] | void>;

/** The editable statement above a table, with the names it can suggest. */
export interface SqlBox {
  sql: string;
  assist: Assist;
  /** where the user was working, so typing continues there */
  focus?: 'sql' | 'search';
  /** search and sorting by a click on a column name; missing when the database does not support it here */
  find?: { term: string; column: string; columns: string[]; sort?: Sort };
  run(request: RunRequest): Promise<void>;
}

export interface RunRequest {
  sql: string;
  /** text to search for, and the column ('' = all) */
  term: string;
  column: string;
  /** the column name that was clicked */
  sort?: string;
}

export interface GridExtras {
  /** MySQL: a backslash inside quotes is an escape */
  backslash?: boolean;
  /** shown above the result when it is production or read-only */
  connection?: ConnectionConfig;
  stop?(): Promise<void>;
  /** foreign keys: the columns that lead to a row of another table */
  links?: { name: string; columns: string[]; to: string }[];
  follow?(link: string, row: number): Promise<void>;
  /** return to the table this one was opened from */
  back?: { label: string; open(): Promise<unknown> };
  remove?(block: number, rows: number[]): Promise<void>;
  export?(block: number): Promise<void>;
}

/** the row copied last, so pasting it keeps NULL and line breaks exactly */
let copied: { text: string; cells: (string | null)[] } | undefined;
const MAX_FILE = 1_000_000;
/** new rows that can be added in one save */
export const NEW_ROWS = 1000;

interface CellMessage {
  op?: string;
  block: number;
  rows: number[];
  row: number;
  col: number;
  edits: CellEdit[];
  style?: string;
}

/** Work of the right-click menu that needs the clipboard, a file or the database. */
async function cellAction(m: CellMessage, blocks: ResultBlock[], view: vscode.Webview, more: GridExtras) {
  const res = blocks[m.block]?.result;
  if (!res || !Array.isArray(m.rows) || !Array.isArray(m.edits) || !m.rows.length || !m.rows.every((r) => Number.isInteger(r) && (res.rows[r] || (r >= 0 && !!blocks[m.block].edit?.insert && r < res.rows.length + NEW_ROWS)))) return;
  const note = (text: string) => void view.postMessage({ type: 'note', text });
  const fill = (cells: CellEdit[]) => void view.postMessage({ type: 'fill', block: m.block, cells });
  const change = (row: number, col: number) => m.edits.find((e) => e.row === row && e.col === col);
  // copy what the grid shows, so changes that are not saved yet are included
  const value = (row: number, col: number) => {
    const e = change(row, col);
    return e ? e.value : textOf(res.rows[row]?.[res.columns[col]]);
  };
  const rows = [...new Set(m.rows)].sort((a, b) => a - b);
  if (m.op === 'remove') return blocks[m.block].edit?.remove ? more.remove?.(m.block, rows) : undefined;
  if (m.op === 'copy') {
    const style = m.style && Object.prototype.hasOwnProperty.call(COPY_STYLES, m.style) ? COPY_STYLES[m.style] : undefined;
    if (style) {
      const cells = rows.map((r) => res.columns.map((_, c) => value(r, c)));
      const text = formatRows(res.columns, cells, style, !!more.backslash);
      await vscode.env.clipboard.writeText(text);
      copied = cells.length === 1 ? { text, cells: cells[0] } : undefined;
      return note(`${rows.length} row(s) copied.`);
    }
    if (res.columns[m.col] === undefined) return;
    const v = value(m.row, m.col);
    await vscode.env.clipboard.writeText(m.style === 'valueQuoted' ? quote(v, !!more.backslash) : v ?? 'NULL');
    return note('Value copied.');
  }
  if (m.op === 'pasteRow') {
    const text = await vscode.env.clipboard.readText();
    if (!text) return note('The clipboard is empty.');
    const cells = copied && copied.text === text ? copied.cells : parseRow(text, !!more.backslash);
    if (cells.length !== res.columns.length) return note(`The copied row has ${cells.length} value(s), but this table has ${res.columns.length} columns. Nothing was pasted.`);
    return fill(cells.map((v, col) => ({ row: m.row, col, value: v })));
  }
  if (res.columns[m.col] === undefined) return;
  if (m.op === 'paste') return fill([{ row: m.row, col: m.col, value: await vscode.env.clipboard.readText() }]);
  if (m.op === 'load') {
    const uri = (await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: 'Load' }))?.[0];
    if (!uri) return;
    if ((await fs.stat(uri.fsPath)).size > MAX_FILE) throw new Error('The file is larger than 1 MB, so it was not loaded.');
    const data = await fs.readFile(uri.fsPath);
    const text = data.toString('utf8');
    if (text.includes('\0') || !Buffer.from(text, 'utf8').equals(data)) throw new Error('The file is not UTF-8 text, so it was not loaded.');
    return fill([{ row: m.row, col: m.col, value: text }]);
  }
  if (m.op === 'save') {
    const raw = res.rows[m.row]?.[res.columns[m.col]];
    const binary = !change(m.row, m.col) && Buffer.isBuffer(raw);
    const v = value(m.row, m.col);
    if (v === null) return note('The value is NULL, so there is nothing to save.');
    const uri = await vscode.window.showSaveDialog({ saveLabel: 'Save', defaultUri: vscode.Uri.file(`${res.columns[m.col].replace(/[^\w.-]/g, '_')}.${binary ? 'bin' : 'txt'}`) });
    if (!uri) return;
    await fs.writeFile(uri.fsPath, binary ? (raw as Buffer) : v);
    return note('Value saved to the file.');
  }
}

export function showResults(title: string, blocks: ResultBlock[], onApply?: ApplyHandler, box?: SqlBox, more: GridExtras = {}) {
  if (!panel) {
    panel = vscode.window.createWebviewPanel(
      'dbConnect.results',
      title,
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      { enableScripts: true },
    );
    panel.iconPath = new vscode.ThemeIcon('table');
    panel.onDidDispose(() => {
      panel = undefined;
      listener?.dispose();
    });
  } else {
    panel.title = title;
    panel.reveal(undefined, true);
  }
  listener?.dispose();
  const view = panel.webview;
  listener = view.onDidReceiveMessage(async (m: { type: string; block: number; edits: CellEdit[]; sql?: unknown; term?: unknown; column?: unknown; sort?: unknown; link?: unknown; row?: unknown }) => {
    if (m?.type === 'stop') return void more.stop?.();
    if (m?.type === 'follow' || m?.type === 'back') {
      try {
        if (m.type === 'back') await more.back?.open();
        else if (typeof m.link === 'string' && Number.isInteger(m.row)) await more.follow?.(m.link, m.row as number);
      } catch (e) {
        void view.postMessage({ type: 'note', text: actionLog.mask((e as Error).message) });
      } finally {
        void view.postMessage({ type: 'idle' });
      }
      return;
    }
    if (m?.type === 'run' && box) {
      try {
        const text = (v: unknown, max: number) => (typeof v === 'string' && v.length <= max ? v : '');
        const sql = text(m.sql, 1_000_000);
        if (sql.trim()) await box.run({ sql, term: text(m.term, 1000), column: text(m.column, 1000), sort: text(m.sort, 1000) || undefined });
      } catch (e) {
        void view.postMessage({ type: 'note', text: actionLog.mask((e as Error).message) });
      } finally {
        void view.postMessage({ type: 'idle' });
      }
      return;
    }
    if (m?.type === 'cell' || m?.type === 'export') {
      try {
        if (m.type === 'cell') await cellAction(m as unknown as CellMessage, blocks, view, more);
        else if (blocks[m.block]?.result?.columns.length) await more.export?.(m.block);
      } catch (e) {
        void vscode.window.showErrorMessage(actionLog.mask((e as Error).message));
      }
      return;
    }
    if (m?.type !== 'apply' || !onApply) return;
    const valid =
      Number.isInteger(m.block) && m.block >= 0 && Array.isArray(m.edits) && m.edits.length <= 100000 &&
      m.edits.every((e) => e && Number.isInteger(e.row) && e.row >= 0 && Number.isInteger(e.col) && e.col >= 0 &&
        (e.value === null || (typeof e.value === 'string' && e.value.length <= 1_000_000)));
    if (!valid) return void view.postMessage({ type: 'idle' });
    try {
      const saved = await onApply(m.block, m.edits);
      if (saved && saved.length) void view.postMessage({ type: 'committed', block: m.block, edits: saved });
    } finally {
      void view.postMessage({ type: 'idle' });
    }
  });
  const nonce = crypto.randomBytes(16).toString('hex');
  view.html = render(blocks, view.cspSource, nonce, box, more);
}

/** Cells holding plain text / numbers / booleans can be edited; dates, binary and nested values cannot. */
function editable(v: unknown) {
  return v === null || v === undefined || ['string', 'number', 'boolean'].includes(typeof v);
}

function esc(s: string) {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function cell(v: unknown): string {
  if (v === null || v === undefined) return '<span class="null">NULL</span>';
  if (v instanceof Date) return esc(v.toISOString());
  if (Buffer.isBuffer(v)) return `<span class="null">(binary ${v.length} bytes)</span>`;
  if (typeof v === 'object' && typeof (v as { _bsontype?: string })._bsontype === 'string') return esc(String(v)); // ObjectId, Long, Decimal128
  if (typeof v === 'object') return esc(JSON.stringify(v));
  return esc(String(v));
}

/** a cell of a new row that was not filled in: the database uses its default */
const UNSET_HTML = '<span class="null">default</span>';

/** Safe inside a script element: "<" could otherwise close it. */
const json = (v: unknown) => JSON.stringify(v).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

function render(blocks: ResultBlock[], csp: string, nonce: string, box?: SqlBox, more: GridExtras = {}) {
  const conn = more.connection;
  const body = blocks
    .map((b, bi) => {
      const shown = actionLog.mask(b.sql);
      const head = box && blocks.length === 1 ? '' : `<div class="sql">${esc(shown.length > 300 ? shown.slice(0, 300) + '…' : shown)}</div>`;
      if (b.error) return `<section>${head}<div class="error">${esc(actionLog.mask(b.error))}</div></section>`;
      const r = b.result!;
      if (!r.columns.length) {
        return `<section>${head}<div class="meta">${r.affectedRows ?? 0} row(s) affected · ${r.durationMs} ms</div></section>`;
      }
      const find = box?.find;
      const th = r.columns
        .map((c) => {
          if (!find) return `<th>${esc(c)}</th>`;
          const on = find.sort?.column === c ? (find.sort.desc ? 'descending' : 'ascending') : 'none';
          return `<th class="sort" tabindex="0" aria-sort="${on}" title="Click to sort">${esc(c)}</th>`;
        })
        .join('');
      const ed = b.edit;
      const canEdit = (c: string) => !!ed && !ed.keys.includes(c) && !ed.locked?.includes(c) && (!ed.columns || ed.columns.includes(c));
      // only a column of one key is marked; the menu offers every key
      const linked = (row: Record<string, unknown>, c: string) => {
        const l = bi ? undefined : more.links?.find((x) => x.columns.includes(c));
        return l && l.columns.every((x) => row[x] !== null && row[x] !== undefined) ? ` data-fk="${esc(l.name)}" title="Open the row in ${esc(l.to)}: click ↗"` : '';
      };
      const rows = r.rows
        .map(
          (row, i) =>
            `<tr><td class="idx">${i + 1}</td>${r.columns
              .map((c, ci) =>
                canEdit(c) && editable(row[c])
                  ? `<td class="ed" data-r="${i}" data-c="${ci}" data-null="${row[c] == null ? 1 : 0}"${linked(row, c)}>${cell(row[c])}</td>`
                  : `<td${linked(row, c)}>${cell(row[c])}</td>`,
              )
              .join('')}</tr>`,
        )
        .join('');
      const blank = ed?.insert
        ? `<tr class="new"><td class="idx" title="New row">+</td>${r.columns
            .map((c, ci) => (ed.insert!.includes(c) ? `<td class="ed" data-new="1" data-r="${r.rows.length}" data-c="${ci}">${UNSET_HTML}</td>` : '<td></td>'))
            .join('')}</tr>`
        : '';
      const bar = b.readOnlyReason
        ? `<div class="bar ro">🔒 Read-only: ${esc(b.readOnlyReason)}</div>`
        : ed
        ? `<div class="bar" data-b="${bi}"><span class="hint">Double-click a cell to edit · right-click for more · nothing is saved until you confirm</span>
            ${ed.insert ? '<button class="addrow">Add row</button>' : ''}<button class="apply primary" hidden></button><button class="discard" hidden>Discard</button></div>`
        : '';
      return `<section data-b="${bi}">${head}<div class="meta">${r.rows.length} row(s) · ${r.durationMs} ms <button class="export" title="Save these rows to a file">Export…</button></div>${bar}
        <div class="grid"><table><thead><tr><th class="idx">#</th>${th}</tr></thead><tbody>${rows}${blank}</tbody></table></div></section>`;
    })
    .join('');
  return `<!DOCTYPE html><html><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${csp} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 8px 12px; }
  section { margin-bottom: 20px; }
  .sql { font-family: var(--vscode-editor-font-family); font-size: 12px; opacity: .75; white-space: pre-wrap; margin-bottom: 4px; }
  .meta { font-size: 12px; opacity: .8; margin-bottom: 6px; } .meta button { margin-left: 8px; padding: 1px 9px; font-size: 11px; }
  .error { color: var(--vscode-errorForeground); background: var(--vscode-inputValidation-errorBackground); padding: 8px; border-radius: 4px; white-space: pre-wrap; }
  .grid { overflow: auto; max-height: 75vh; border: 1px solid var(--vscode-panel-border); }
  table { border-collapse: collapse; font-family: var(--vscode-editor-font-family); font-size: 12px; }
  th, td { border: 1px solid var(--vscode-panel-border); padding: 4px 8px; text-align: left; white-space: nowrap; max-width: 420px; overflow: hidden; text-overflow: ellipsis; }
  th { position: sticky; top: 0; background: var(--vscode-editorGroupHeader-tabsBackground); font-weight: 600; }
  tr:nth-child(even) td { background: var(--vscode-list-hoverBackground); }
  .idx { opacity: .5; text-align: right; }
  .null { opacity: .45; font-style: italic; }
  .bar { display: flex; gap: 8px; align-items: center; margin-bottom: 6px; min-height: 24px; }
  .ro { font-size: 12px; opacity: .85; padding: 4px 8px; border-left: 3px solid var(--vscode-editorWarning-foreground, orange); background: var(--vscode-list-hoverBackground); }
  .hint { font-size: 11px; opacity: .55; margin-right: auto; }
  button { border: 1px solid var(--vscode-button-border, transparent); border-radius: 3px; padding: 3px 12px; cursor: pointer;
           background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  button[hidden] { display: none; }
  button:disabled { opacity: .5; cursor: default; }
  th.sort { cursor: pointer; } th.sort:hover, th.sort:focus-visible { text-decoration: underline; }
  th[aria-sort=ascending]::after { content: ' ▲'; font-size: 9px; } th[aria-sort=descending]::after { content: ' ▼'; font-size: 9px; }
  #find { display: flex; gap: 8px; margin-top: 8px; } #find input { flex: 0 1 340px; } #find select { max-width: 200px; }
  #find input, #find select { font: inherit; font-size: 12px; padding: 3px 7px; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); border-radius: 3px; }
  td[data-fk] { position: relative; padding-right: 24px; }
  td[data-fk]::after { content: '↗'; position: absolute; right: 0; top: 0; bottom: 0; width: 20px; display: grid; place-items: center; cursor: pointer; opacity: .55; color: var(--vscode-textLink-foreground); }
  td[data-fk]:hover::after { opacity: 1; } td[data-fk]:has(input)::after { display: none; }
  #back { margin-bottom: 8px; }${WIDTHS_CSS}
  tr.new td { border-top-style: dashed; }
  td.ed { cursor: cell; }
  td.dirty { background: var(--vscode-diffEditor-insertedTextBackground, rgba(80,200,120,.25)) !important; outline: 1px solid var(--vscode-focusBorder); }
  td input { width: 100%; box-sizing: border-box; font: inherit; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-focusBorder); }
  #box { position: relative; margin-bottom: 10px; }
  #sql { width: 100%; box-sizing: border-box; resize: vertical; min-height: 54px; padding: 7px 9px; font-family: var(--vscode-editor-font-family); font-size: 13px; line-height: 18px; tab-size: 2;
         color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); border-radius: 3px; }
  #sql:focus { outline: 1px solid var(--vscode-focusBorder); }
  #tools { display: flex; gap: 8px; align-items: center; margin-top: 4px; }
${SUGGEST_CSS}
${CELL_MENU_CSS}${conn?.production ? PRODUCTION_CSS : ''}
  .conn { font-size: 12px; margin: 4px 0 8px; } .conn.prod { color: var(--vscode-errorForeground); font-weight: 600; }
</style></head><body>${conn && (conn.production || conn.readOnly) ? `<div class="conn${conn.production ? ' prod' : ''}">${esc(nameOf(conn))}${conn.readOnly ? ' · read-only' : ''}</div>` : ''}${more.back ? `<button id="back">← ${esc(more.back.label)}</button>` : ''}${box ? `<div id="box"><textarea id="sql" spellcheck="false" autocomplete="off" aria-label="Statement">${'\n'}${esc(box.sql)}</textarea>
<div id="tools"><button id="run" class="primary">Run</button><button id="stop" hidden>Stop</button><span class="hint" id="boxhint">${BOX_HINT}</span></div>${box.find ? findBar(box.find) : ''}</div>` : ''}${body || '<p>No statements.</p>'}${CELL_MENU_HTML}
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const UNSET_HTML = ${json(UNSET_HTML)};
  const NULL_HTML = '<span class="null">NULL</span>';
  const pending = new Map(); // block -> Map("r|c" -> {value, td})
  const sec = (el) => el.closest('section');
  const refresh = (s) => {
    const all = [...(pending.get(s.dataset.b) || new Map()).values()], n = all.length;
    const added = new Set(all.filter((x) => x.isNew).map((x) => x.row)).size, edits = all.filter((x) => !x.isNew).length;
    const a = s.querySelector('.apply'), d = s.querySelector('.discard');
    if (!a) return;
    a.hidden = d.hidden = n === 0;
    a.textContent = 'Apply ' + [edits && edits + ' change' + (edits === 1 ? '' : 's'), added && added + ' new row' + (added === 1 ? '' : 's')].filter(Boolean).join(' + ') + '…';
  };
  const setCell = (td, value) => { // value null => NULL, undefined => not filled in
    if (value === undefined) td.innerHTML = UNSET_HTML; else if (value === null) td.innerHTML = NULL_HTML; else td.textContent = value;
  };
  const original = (td) => {
    if (td.dataset.new) return undefined;
    if (!('orig' in td.dataset)) td.dataset.orig = td.dataset.null === '1' ? '@@NULL@@' : td.textContent;
    return td.dataset.orig === '@@NULL@@' ? null : td.dataset.orig;
  };
  const record = (td, value, fn) => {
    const s = sec(td); const b = s.dataset.b;
    if (!pending.has(b)) pending.set(b, new Map());
    const key = td.dataset.r + '|' + td.dataset.c;
    if (!fn && value === original(td)) { pending.get(b).delete(key); td.classList.remove('dirty'); }
    else { pending.get(b).set(key, { row: +td.dataset.r, col: +td.dataset.c, value, ...(fn ? { fn: true } : {}), isNew: !!td.dataset.new }); td.classList.add('dirty'); }
    setCell(td, value); td.classList.toggle('fn', !!fn);
    if (fn) td.dataset.fn = value; else delete td.dataset.fn;
    if (value === undefined) delete td.dataset.cur; else td.dataset.cur = value === null ? '@@NULL@@' : value;
    // a new row was started: offer the next one
    const tr = td.parentElement;
    if (td.dataset.new && value !== undefined && !tr.nextElementSibling) {
      const next = tr.cloneNode(true);
      next.querySelectorAll('td.ed').forEach((x) => { x.className = 'ed'; x.dataset.r = +td.dataset.r + 1; delete x.dataset.cur; delete x.dataset.fn; setCell(x, undefined); });
      tr.after(next);
    }
    refresh(s);
  };
  const current = (td) => 'cur' in td.dataset ? (td.dataset.cur === '@@NULL@@' ? null : td.dataset.cur) : original(td);
  const startEdit = (td) => {
    if (!td || td.querySelector('input')) return;
    const cur = current(td);
    // a one-line box would drop the line breaks
    if (td.dataset.fn || (cur != null && /[\\r\\n]/.test(cur))) return openEditor(td, !!td.dataset.fn);
    const input = document.createElement('input');
    input.value = cur == null ? '' : cur;
    td.textContent = ''; td.appendChild(input); input.focus(); input.select();
    let done = false;
    const finish = (save) => {
      if (done) return; done = true;
      // an empty box over a NULL cell means nothing was typed
      if (save && !(cur == null && input.value === '')) record(td, input.value); else setCell(td, cur);
    };
    input.addEventListener('keydown', (k) => { if (k.key === 'Enter') finish(true); else if (k.key === 'Escape') finish(false);
      else if (k.key === 'Tab') {
        k.preventDefault(); finish(true);
        const all = [...td.parentElement.querySelectorAll('td.ed')], next = all[all.indexOf(td) + (k.shiftKey ? -1 : 1)];
        if (next) startEdit(next);
      } });
    input.addEventListener('blur', () => finish(true));
    input.finish = finish;
  };
  const leave = (m) => {
    if ([...pending.values()].some((x) => x.size)) return note('You have changes that are not saved. Apply or discard them first.');
    document.querySelectorAll('button').forEach((x) => x.disabled = true);
    vscode.postMessage(m);
  };
  const follow = (td, link) => leave({ type: 'follow', link, row: td.parentElement.rowIndex - 1 });
  // the arrow is drawn by the style sheet, so the text of the cell stays its value
  const onArrow = (e) => { const td = e.target.closest && e.target.closest('td[data-fk]'); return td && !td.querySelector('input') && e.clientX > td.getBoundingClientRect().right - 22 ? td : null; };
  const backButton = document.getElementById('back'); if (backButton) backButton.onclick = () => leave({ type: 'back' });
  document.addEventListener('dblclick', (e) => { if (!onArrow(e)) startEdit(e.target.closest && e.target.closest('td.ed')); });
  document.addEventListener('click', (e) => {
    const s = e.target.closest && e.target.closest('section'); if (!s) return;
    const b = s.dataset.b, arrow = onArrow(e);
    if (arrow) return follow(arrow, arrow.dataset.fk);
    if (e.target.classList.contains('export')) return vscode.postMessage({ type: 'export', block: +b });
    if (e.target.classList.contains('addrow')) {
      // the last row is always an empty one
      const tr = s.querySelector('tbody tr.new:last-child'), td = tr && tr.querySelector('td.ed'); if (!td) return;
      tr.scrollIntoView({ block: 'nearest' }); startEdit(td);
    } else if (e.target.classList.contains('apply')) {
      const edits = editsOf(b);
      if (!edits.length) return;
      document.querySelectorAll('button').forEach((x) => x.disabled = true);
      vscode.postMessage({ type: 'apply', block: +b, edits });
    } else if (e.target.classList.contains('discard')) {
      s.querySelectorAll('td.dirty').forEach((td) => { setCell(td, original(td)); td.classList.remove('dirty', 'fn'); delete td.dataset.cur; delete td.dataset.fn; });
      [...s.querySelectorAll('tr.new')].slice(1).forEach((tr) => tr.remove());
      pending.delete(b); refresh(s);
    }
  });
  window.addEventListener('message', (e) => {
    if (e.data.type === 'idle') document.querySelectorAll('button').forEach((x) => x.disabled = false);
    if (e.data.type === 'committed') {
      const s = document.querySelector('section[data-b="' + e.data.block + '"]'); if (!s) return;
      const map = pending.get(String(e.data.block));
      for (const c of e.data.edits) {
        const td = s.querySelector('td.ed[data-r="' + c.row + '"][data-c="' + c.col + '"]'); if (!td) continue;
        td.dataset.orig = c.value === null ? '@@NULL@@' : c.value;
        td.dataset.null = c.value === null ? '1' : '0';
        delete td.dataset.cur; delete td.dataset.fn; td.classList.remove('dirty', 'fn');
        if (map) map.delete(c.row + '|' + c.col);
      }
      refresh(s);
    }
  });
${cellMenuScript(json(blocks.map((b, i) => ({ fn: !!b.edit?.expressions, remove: !!b.edit?.remove, links: i ? [] : (more.links ?? []).map((l) => ({ ...l, at: l.columns.map((c) => b.result?.columns.indexOf(c) ?? -1) })) }))))}
${WIDTHS_JS}
</script>${box ? `<script nonce="${nonce}">${boxScript(box)}</script>` : ''}</body></html>`;
}

const findBar = (f: NonNullable<SqlBox['find']>) => `<div id="find" role="search"><input id="term" placeholder="Search the whole table" aria-label="Search" maxlength="1000" value="${esc(f.term)}">
<select id="incol" aria-label="Search in"><option value="">All columns</option>${f.columns.map((c) => `<option value="${esc(c)}"${c === f.column ? ' selected' : ''}>${esc(c)}</option>`).join('')}</select>
<button id="dofind">Search</button>${f.term ? '<button id="unfind">Clear search</button>' : ''}</div>`;

const BOX_HINT = 'Cmd/Ctrl+Enter runs · Ctrl+Space or Alt+Space suggests · Tab accepts';

/** Text boxes with suggestions, shared by the pages. */
export const SUGGEST_CSS = `
  .pop { position: absolute; z-index: 5; min-width: 240px; max-width: 460px; max-height: 210px; overflow: auto; font-family: var(--vscode-editor-font-family); font-size: 12px;
         background: var(--vscode-editorSuggestWidget-background); color: var(--vscode-editorSuggestWidget-foreground); border: 1px solid var(--vscode-editorSuggestWidget-border, var(--vscode-panel-border)); box-shadow: 0 2px 8px var(--vscode-widget-shadow, rgba(0,0,0,.35)); }
  .pop div { display: flex; gap: 16px; padding: 3px 8px; cursor: pointer; white-space: nowrap; }
  .pop div[aria-selected=true] { background: var(--vscode-editorSuggestWidget-selectedBackground); color: var(--vscode-editorSuggestWidget-selectedForeground, inherit); }
  .pop span { margin-left: auto; opacity: .65; overflow: hidden; text-overflow: ellipsis; }`;

/** Defines attachSuggest(box, names, onRun, oneLine): suggestions below the caret, Cmd/Ctrl+Enter runs (also Enter when oneLine). */
export function suggestScript() {
  return `
const suggest = ${suggest.toString()};
const attachSuggest = (ta, ASSIST, onRun, oneLine) => {
  const pop = document.createElement('div'); pop.className = 'pop'; pop.setAttribute('role', 'listbox'); pop.hidden = true; ta.after(pop);
  let list = { from: 0, items: [] }, at = 0, moved = false;
  const fit = () => { if (ta.offsetHeight > 260 || !ta.offsetHeight) return; ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight + 2, 260) + 'px'; };
  // where the caret is on screen: measured with a copy of the text in a hidden element
  const place = () => {
    const m = document.createElement('div'), cs = getComputedStyle(ta);
    for (const p of ['fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'tabSize', 'paddingTop', 'paddingLeft', 'paddingRight', 'borderTopWidth', 'borderLeftWidth']) m.style[p] = cs[p];
    Object.assign(m.style, { position: 'absolute', visibility: 'hidden', whiteSpace: 'pre-wrap', overflowWrap: 'break-word', boxSizing: 'border-box', top: '0', left: '0', width: ta.clientWidth + 'px' });
    m.textContent = ta.value.slice(0, list.from);
    const s = document.createElement('span'); s.textContent = ta.value.slice(list.from) || '.'; m.append(s);
    ta.parentElement.append(m);
    const r = s.getClientRects()[0], b = m.getBoundingClientRect(); const x = r.left - b.left, y = r.top - b.top; m.remove();
    pop.style.left = Math.max(0, Math.min(x, ta.clientWidth - pop.offsetWidth)) + 'px';
    pop.style.top = y - ta.scrollTop + 21 + 'px';
  };
  const close = () => { pop.hidden = true; list.items = []; };
  const mark = () => [...pop.children].forEach((d, i) => { d.setAttribute('aria-selected', i === at); if (i === at) d.scrollIntoView({ block: 'nearest' }); });
  const open = (asked) => {
    if (ta.selectionStart !== ta.selectionEnd) return close();
    list = suggest(ta.value, ta.selectionStart, ASSIST, asked); at = 0; moved = false;
    if (!list.items.length) return close();
    pop.replaceChildren(...list.items.map((s, i) => {
      const d = document.createElement('div'); d.setAttribute('role', 'option'); d.append(s.label);
      const k = document.createElement('span'); k.textContent = s.detail || s.kind; d.append(k);
      d.onmousedown = (e) => { e.preventDefault(); at = i; accept(); };
      return d;
    }));
    pop.hidden = false; place(); mark();
  };
  const accept = () => {
    const s = list.items[at]; if (!s) return;
    const next = ta.value[ta.selectionEnd] || '';
    ta.setSelectionRange(list.from, ta.selectionEnd);
    const text = s.insert + (/[(.]$/.test(s.insert) || /\\s/.test(next) || ASSIST.mongo ? '' : ' ');
    // insertText keeps undo working
    if (!document.execCommand('insertText', false, text)) ta.setRangeText(text, ta.selectionStart, ta.selectionEnd, 'end');
    close(); fit();
  };
  ta.addEventListener('input', (e) => { fit(); if (!e.isComposing) { if (e.inputType && e.inputType.startsWith('delete') && !/[\\w$]$/.test(ta.value.slice(0, ta.selectionStart))) close(); else open(false); } });
  ta.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && onRun) { e.preventDefault(); close(); return onRun(); }
    if (e.code === 'Space' && (e.ctrlKey || e.altKey)) { e.preventDefault(); return open(true); }
    if (!pop.hidden) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); const n = list.items.length; at = (at + (e.key === 'ArrowDown' ? 1 : -1) + n) % n; moved = true; return mark(); }
      if (e.key === 'Tab' && !e.shiftKey) { e.preventDefault(); return accept(); }
      // Enter stays a new line unless something was typed or chosen
      if (e.key === 'Enter' && (moved || ta.selectionStart > list.from)) { e.preventDefault(); return accept(); }
      if (e.key === 'Escape') { e.preventDefault(); return close(); }
      if (['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Enter'].includes(e.key)) close();
    }
    if (oneLine && e.key === 'Enter' && !e.shiftKey && onRun) { e.preventDefault(); onRun(); }
  });
  ta.addEventListener('blur', close); ta.addEventListener('scroll', close); ta.addEventListener('mousedown', close);
  fit();
};
`;
}

function boxScript(box: SqlBox) {
  return `
(() => {
  ${suggestScript()}
  const ta = document.getElementById('sql'), hint = document.getElementById('boxhint');
  const term = document.getElementById('term'), incol = document.getElementById('incol');
  const run = (sort) => {
    if (document.getElementById('run').disabled) return;
    if (document.querySelector('td.dirty')) { hint.textContent = 'You have changes that are not saved. Apply or discard them first.'; return; }
    if (!ta.value.trim()) return;
    hint.textContent = 'Running…';
    document.querySelectorAll('button').forEach((b) => b.disabled = true);
    stop.hidden = false; stop.disabled = false;
    vscode.postMessage({ type: 'run', sql: ta.value, term: term ? term.value : '', column: incol ? incol.value : '', sort });
  };
  const stop = document.getElementById('stop');
  stop.onclick = () => { stop.disabled = true; vscode.postMessage({ type: 'stop' }); };
  document.getElementById('run').onclick = () => run();
  attachSuggest(ta, ${json(box.assist)}, () => run());
  if (term) {
    document.getElementById('dofind').onclick = () => run();
    term.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); run(); } });
    incol.onchange = () => { if (term.value) run(); };
    const un = document.getElementById('unfind'); if (un) un.onclick = () => { term.value = ''; run(); };
    for (const th of document.querySelectorAll('th.sort')) {
      th.onclick = () => run(th.textContent);
      th.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); run(th.textContent); } };
    }
  }
  window.addEventListener('message', (e) => { if (e.data.type !== 'idle') return; stop.hidden = true; hint.textContent = ${json(BOX_HINT)}; });
  ${box.focus === 'sql' ? 'ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);' : box.focus === 'search' ? 'if (term) { term.focus(); term.select(); }' : ''}
})();`;
}
