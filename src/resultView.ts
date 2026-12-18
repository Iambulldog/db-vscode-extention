import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { actionLog } from './actionLog';
import { QueryResult } from './types';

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
  row: number;
  col: number;
  /** null means SET NULL */
  value: string | null;
}

/** Resolves with the edits that were written, so the grid can mark them as saved. */
export type ApplyHandler = (block: number, edits: CellEdit[]) => Promise<CellEdit[] | void>;

export function showResults(title: string, blocks: ResultBlock[], onApply?: ApplyHandler) {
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
  listener = view.onDidReceiveMessage(async (m: { type: string; block: number; edits: CellEdit[] }) => {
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
  view.html = render(blocks, view.cspSource, nonce);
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

function render(blocks: ResultBlock[], csp: string, nonce: string) {
  const body = blocks
    .map((b, bi) => {
      const shown = actionLog.mask(b.sql);
      const head = `<div class="sql">${esc(shown.length > 300 ? shown.slice(0, 300) + '…' : shown)}</div>`;
      if (b.error) return `<section>${head}<div class="error">${esc(actionLog.mask(b.error))}</div></section>`;
      const r = b.result!;
      if (!r.columns.length) {
        return `<section>${head}<div class="meta">${r.affectedRows ?? 0} row(s) affected · ${r.durationMs} ms</div></section>`;
      }
      const th = r.columns.map((c) => `<th>${esc(c)}</th>`).join('');
      const ed = b.edit;
      const canEdit = (c: string) => !!ed && !ed.keys.includes(c) && !ed.locked?.includes(c) && (!ed.columns || ed.columns.includes(c));
      const rows = r.rows
        .map(
          (row, i) =>
            `<tr><td class="idx">${i + 1}</td>${r.columns
              .map((c, ci) =>
                canEdit(c) && editable(row[c])
                  ? `<td class="ed" data-r="${i}" data-c="${ci}" data-null="${row[c] == null ? 1 : 0}">${cell(row[c])}</td>`
                  : `<td>${cell(row[c])}</td>`,
              )
              .join('')}</tr>`,
        )
        .join('');
      const bar = b.readOnlyReason
        ? `<div class="bar ro">🔒 Read-only: ${esc(b.readOnlyReason)}</div>`
        : ed
        ? `<div class="bar" data-b="${bi}"><span class="hint">Double-click a cell to edit · right-click to set NULL · nothing is saved until you confirm</span>
            <button class="apply primary" hidden></button><button class="discard" hidden>Discard</button></div>`
        : '';
      return `<section data-b="${bi}">${head}<div class="meta">${r.rows.length} row(s) · ${r.durationMs} ms</div>${bar}
        <div class="grid"><table><thead><tr><th class="idx">#</th>${th}</tr></thead><tbody>${rows}</tbody></table></div></section>`;
    })
    .join('');
  return `<!DOCTYPE html><html><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${csp} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 8px 12px; }
  section { margin-bottom: 20px; }
  .sql { font-family: var(--vscode-editor-font-family); font-size: 12px; opacity: .75; white-space: pre-wrap; margin-bottom: 4px; }
  .meta { font-size: 12px; opacity: .7; margin-bottom: 6px; }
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
  td.ed { cursor: cell; }
  td.dirty { background: var(--vscode-diffEditor-insertedTextBackground, rgba(80,200,120,.25)) !important; outline: 1px solid var(--vscode-focusBorder); }
  td input { width: 100%; box-sizing: border-box; font: inherit; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-focusBorder); }
</style></head><body>${body || '<p>No statements.</p>'}
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const NULL_HTML = '<span class="null">NULL</span>';
  const pending = new Map(); // block -> Map("r|c" -> {value, td})
  const sec = (el) => el.closest('section');
  const refresh = (s) => {
    const n = (pending.get(s.dataset.b) || new Map()).size;
    const a = s.querySelector('.apply'), d = s.querySelector('.discard');
    if (!a) return;
    a.hidden = d.hidden = n === 0;
    a.textContent = 'Apply ' + n + ' change' + (n === 1 ? '' : 's') + '…';
  };
  const setCell = (td, value) => { // value null => NULL
    if (value === null) td.innerHTML = NULL_HTML; else td.textContent = value;
  };
  const original = (td) => {
    if (!('orig' in td.dataset)) td.dataset.orig = td.dataset.null === '1' ? '@@NULL@@' : td.textContent;
    return td.dataset.orig === '@@NULL@@' ? null : td.dataset.orig;
  };
  const record = (td, value) => {
    const s = sec(td); const b = s.dataset.b;
    if (!pending.has(b)) pending.set(b, new Map());
    const key = td.dataset.r + '|' + td.dataset.c;
    if (value === original(td)) { pending.get(b).delete(key); td.classList.remove('dirty'); }
    else { pending.get(b).set(key, { row: +td.dataset.r, col: +td.dataset.c, value }); td.classList.add('dirty'); }
    setCell(td, value);
    td.dataset.cur = value === null ? '@@NULL@@' : value;
    refresh(s);
  };
  const current = (td) => 'cur' in td.dataset ? (td.dataset.cur === '@@NULL@@' ? null : td.dataset.cur) : original(td);
  document.addEventListener('dblclick', (e) => {
    const td = e.target.closest && e.target.closest('td.ed');
    if (!td || td.querySelector('input')) return;
    const cur = current(td);
    const input = document.createElement('input');
    input.value = cur === null ? '' : cur;
    td.textContent = ''; td.appendChild(input); input.focus(); input.select();
    let done = false;
    const finish = (save) => {
      if (done) return; done = true;
      // an empty box over a NULL cell means nothing was typed
      if (save && !(cur === null && input.value === '')) record(td, input.value); else setCell(td, cur);
    };
    input.addEventListener('keydown', (k) => { if (k.key === 'Enter') finish(true); else if (k.key === 'Escape') finish(false); });
    input.addEventListener('blur', () => finish(true));
  });
  document.addEventListener('contextmenu', (e) => {
    const td = e.target.closest && e.target.closest('td.ed');
    if (!td) return;
    e.preventDefault();
    record(td, null);
  });
  document.addEventListener('click', (e) => {
    const s = e.target.closest && e.target.closest('section'); if (!s) return;
    const b = s.dataset.b;
    if (e.target.classList.contains('apply')) {
      const edits = [...(pending.get(b) || new Map()).values()].map((x) => ({ row: x.row, col: x.col, value: x.value }));
      if (!edits.length) return;
      document.querySelectorAll('button').forEach((x) => x.disabled = true);
      vscode.postMessage({ type: 'apply', block: +b, edits });
    } else if (e.target.classList.contains('discard')) {
      s.querySelectorAll('td.dirty').forEach((td) => { setCell(td, original(td)); td.classList.remove('dirty'); delete td.dataset.cur; });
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
        delete td.dataset.cur; td.classList.remove('dirty');
        if (map) map.delete(c.row + '|' + c.col);
      }
      refresh(s);
    }
  });
</script></body></html>`;
}
