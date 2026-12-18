import * as vscode from 'vscode';
import { QueryResult } from './types';

let panel: vscode.WebviewPanel | undefined;

export interface ResultBlock {
  result?: QueryResult;
  error?: string;
  sql: string;
}

export function showResults(title: string, blocks: ResultBlock[]) {
  if (!panel) {
    panel = vscode.window.createWebviewPanel(
      'dbConnect.results',
      title,
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      { enableScripts: false },
    );
    panel.iconPath = new vscode.ThemeIcon('table');
    panel.onDidDispose(() => (panel = undefined));
  } else {
    panel.title = title;
    panel.reveal(undefined, true);
  }
  panel.webview.html = render(blocks, panel.webview.cspSource);
}

function esc(s: string) {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function cell(v: unknown): string {
  if (v === null || v === undefined) return '<span class="null">NULL</span>';
  if (v instanceof Date) return esc(v.toISOString());
  if (Buffer.isBuffer(v)) return `<span class="null">(binary ${v.length} bytes)</span>`;
  if (typeof v === 'object') return esc(JSON.stringify(v));
  return esc(String(v));
}

function render(blocks: ResultBlock[], csp: string) {
  const body = blocks
    .map((b) => {
      const head = `<div class="sql">${esc(b.sql.length > 300 ? b.sql.slice(0, 300) + '…' : b.sql)}</div>`;
      if (b.error) return `<section>${head}<div class="error">${esc(b.error)}</div></section>`;
      const r = b.result!;
      if (!r.columns.length) {
        return `<section>${head}<div class="meta">${r.affectedRows ?? 0} row(s) affected · ${r.durationMs} ms</div></section>`;
      }
      const th = r.columns.map((c) => `<th>${esc(c)}</th>`).join('');
      const rows = r.rows
        .map(
          (row, i) =>
            `<tr><td class="idx">${i + 1}</td>${r.columns.map((c) => `<td>${cell(row[c])}</td>`).join('')}</tr>`,
        )
        .join('');
      return `<section>${head}<div class="meta">${r.rows.length} row(s) · ${r.durationMs} ms</div>
        <div class="grid"><table><thead><tr><th class="idx">#</th>${th}</tr></thead><tbody>${rows}</tbody></table></div></section>`;
    })
    .join('');
  return `<!DOCTYPE html><html><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${csp} 'unsafe-inline';">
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
</style></head><body>${body || '<p>No statements.</p>'}</body></html>`;
}
