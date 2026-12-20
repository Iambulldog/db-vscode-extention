import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { WIDTHS_CSS, WIDTHS_JS } from './columnWidths';
import { maskSecrets } from './mask';

export interface LogEntry {
  time: string;
  action: string;
  response: string;
  ms: number;
  ok: boolean;
}

/** "Action Output" panel shown in the bottom panel area (collapse it with the panel's own toggle). */
class ActionLog implements vscode.WebviewViewProvider {
  static readonly viewId = 'dbConnect.actionOutput';
  private entries: LogEntry[] = [];
  private view?: vscode.WebviewView;
  private revealed = false;
  private secrets = new Set<string>();

  /** Passwords of connections in use; they are hidden wherever they appear in the log. */
  addSecrets(...values: (string | undefined)[]) {
    for (const v of values) if (v && v.length >= 3) this.secrets.add(v);
  }

  mask(text: string) {
    return maskSecrets(text, [...this.secrets]);
  }

  log(action: string, response: string, ms: number, ok = true) {
    const t = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    this.entries.push({
      time: `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())} ${pad(t.getHours())}:${pad(t.getMinutes())}:${pad(t.getSeconds())}`,
      action: this.mask(action).slice(0, 2000),
      response: this.mask(response).slice(0, 4000),
      ms,
      ok,
    });
    if (this.entries.length > 500) this.entries.shift();
    this.push();
  }

  clear() {
    this.entries = [];
    this.push();
  }

  /** Open the panel once per session without taking focus away from the editor. */
  revealOnce() {
    if (this.revealed) return;
    this.revealed = true;
    if (this.view) this.view.show(true);
    else void vscode.commands.executeCommand('dbConnect.actionOutput.focus');
  }

  private push() {
    void this.view?.webview.postMessage({ type: 'set', entries: this.entries });
  }

  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    view.webview.options = { enableScripts: true };
    view.webview.html = html(crypto.randomBytes(16).toString('hex'));
    view.webview.onDidReceiveMessage((m) => {
      if (m?.type === 'ready') this.push();
      if (m?.type === 'clear') this.clear();
    });
    view.onDidDispose(() => (this.view = undefined));
  }
}

export const actionLog = new ActionLog();

function html(nonce: string) {
  return `<!DOCTYPE html><html><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  body { margin: 0; padding: 0; font-family: var(--vscode-font-family); font-size: 12px; color: var(--vscode-foreground); }
  table { width: 100%; border-collapse: collapse; table-layout: fixed; }
  th { position: sticky; top: 0; background: var(--vscode-editorGroupHeader-tabsBackground); text-align: left; font-weight: 600; padding: 4px 8px; border-bottom: 1px solid var(--vscode-panel-border); border-right: 1px solid var(--vscode-panel-border); }
  td { padding: 3px 8px; border-bottom: 1px solid var(--vscode-panel-border); vertical-align: top; font-family: var(--vscode-editor-font-family); }
  td.c { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; cursor: pointer; }
  tr.open td.c { white-space: pre-wrap; word-break: break-all; }
  tr.err td.resp { color: var(--vscode-errorForeground); }
  .time { width: 150px; } .dur { width: 120px; } .act { width: 38%; }
  .tools { display: flex; gap: 8px; padding: 3px 8px; align-items: center; border-bottom: 1px solid var(--vscode-panel-border); }
  button { background: none; border: 1px solid var(--vscode-panel-border); color: var(--vscode-foreground); border-radius: 3px; cursor: pointer; padding: 1px 8px; }
  button:hover { background: var(--vscode-toolbar-hoverBackground); }
  .empty { padding: 10px 12px; opacity: .6; }${WIDTHS_CSS}
</style></head><body>
<div class="tools"><button id="toggle" title="Expand or collapse every row">Expand all</button><button id="clear">Clear</button><span id="count" style="opacity:.6"></span></div>
<table><thead><tr><th class="time">Time</th><th class="act">Action</th><th>Response</th><th class="dur">Duration</th></tr></thead><tbody id="rows"></tbody></table>
<div class="empty" id="empty">No actions yet. Connect, run a query or edit a cell.</div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const rows = document.getElementById('rows');
  let allOpen = false;
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => '&#' + c.charCodeAt(0) + ';');
  window.addEventListener('message', (e) => {
    if (e.data.type !== 'set') return;
    const list = e.data.entries;
    if (!list.length) { allOpen = false; document.getElementById('toggle').textContent = 'Expand all'; }
    document.getElementById('empty').style.display = list.length ? 'none' : 'block';
    document.getElementById('count').textContent = list.length ? list.length + ' action(s)' : '';
    const open = new Set([...rows.children].filter((r) => r.classList.contains('open')).map((r) => r.dataset.i));
    rows.innerHTML = list.map((x, i) =>
      '<tr data-i="' + i + '" class="' + (x.ok ? '' : 'err') + (allOpen || open.has(String(i)) ? ' open' : '') + '">' +
      '<td class="time">' + esc(x.time) + '</td>' +
      '<td class="c act" title="Click to expand">' + esc(x.action) + '</td>' +
      '<td class="c resp" title="Click to expand">' + esc(x.response) + '</td>' +
      '<td class="dur">' + x.ms + ' ms</td></tr>').reverse().join('');
  });
  rows.addEventListener('click', (e) => { const tr = e.target.closest('tr'); if (tr) tr.classList.toggle('open'); });
  document.getElementById('toggle').onclick = (e) => {
    allOpen = !allOpen;
    [...rows.children].forEach((r) => r.classList.toggle('open', allOpen));
    e.target.textContent = allOpen ? 'Collapse all' : 'Expand all';
  };
  document.getElementById('clear').onclick = () => vscode.postMessage({ type: 'clear' });
  vscode.postMessage({ type: 'ready' });
${WIDTHS_JS}
</script></body></html>`;
}
