import * as vscode from 'vscode';
import { actionLog } from './actionLog';
import type { Driver } from './drivers';
import { Process, canStopQuery, endProcess, listProcesses } from './processes';
import { openPanel, page } from './structureView';
import { ConnectionConfig, nameOf } from './types';

const EVERY_MS = 3000;

/** The sessions of a server: what they run, how long, and who waits for whom. `open` gives a connection that is not used for anything else. */
export function openProcesses(cfg: ConnectionConfig, open: () => Promise<{ cfg: ConnectionConfig; driver: Driver }>) {
  const panel = openPanel('processes', { connectionId: cfg.id, database: '' }, `Sessions: ${nameOf(cfg)}`, 'pulse');
  if (!panel) return;
  let shown: Process[] = [];
  let auto = true;
  let busy = false;
  let closed = false;
  let timer: NodeJS.Timeout | undefined;
  const post = (m: unknown) => { if (!closed) void panel.webview.postMessage(m); };
  const load = async () => {
    if (busy || closed) return;
    busy = true;
    clearTimeout(timer);
    let wait = EVERY_MS;
    try {
      const at = await open();
      const r = await listProcesses(at.driver, at.cfg.type);
      shown = r.list;
      post({ type: 'list', note: r.note, readOnly: !!at.cfg.readOnly, list: r.list.map((p) => ({ ...p, sql: actionLog.mask(p.sql).slice(0, 4000) })) });
    } catch (e) {
      wait = 15_000;
      post({ type: 'error', text: actionLog.mask((e as Error).message) });
    } finally {
      busy = false;
      if (auto && panel.visible && !closed) timer = setTimeout(() => void load(), wait);
    }
  };
  const end = async (id: string, what: 'stop' | 'end') => {
    const p = shown.find((x) => x.id === id);
    if (!p || p.system) return;
    const at = await open();
    if (at.cfg.readOnly) throw new Error('This connection is read-only, so nothing is stopped from here.');
    const query = what === 'stop';
    const sql = actionLog.mask(p.sql).replace(/\s+/g, ' ').slice(0, 400);
    const detail = [
      query ? 'What this statement changed is undone by the server.' : 'The program that uses this connection loses it. Changes it has not committed are undone, which can take long.',
      `${p.user} · ${p.from} · ${p.database || 'no database'}`,
      sql,
    ].filter(Boolean).join('\n\n');
    const button = query ? 'Stop Query' : 'End Session';
    const answer = await vscode.window.showWarningMessage(`${query ? 'Stop the query of' : 'End'} session ${p.id} on ${nameOf(at.cfg)}?`, { modal: true, detail }, button);
    if (answer !== button) return;
    const t0 = Date.now();
    const title = `${button} ${p.id} on ${at.cfg.name}`;
    try {
      await endProcess((await open()).driver, at.cfg.type, p, what);
      actionLog.log(title, `Sent to the server. ${sql}`, Date.now() - t0);
    } catch (e) {
      actionLog.log(title, (e as Error).message, Date.now() - t0, false);
      throw e;
    }
  };
  panel.onDidDispose(() => {
    closed = true;
    clearTimeout(timer);
  });
  panel.onDidChangeViewState(() => {
    if (panel.visible && auto) void load();
    else clearTimeout(timer);
  });
  panel.webview.onDidReceiveMessage(async (m: { type?: string; id?: string; on?: boolean }) => {
    if (m?.type === 'auto') {
      auto = m.on === true;
      clearTimeout(timer);
      if (!auto) return;
    }
    if ((m?.type === 'stop' || m?.type === 'end') && typeof m.id === 'string') {
      try {
        await end(m.id, m.type);
      } catch (e) {
        void vscode.window.showErrorMessage(actionLog.mask((e as Error).message));
      }
    }
    await load();
  });
  panel.webview.html = page(
    'sessions',
    `<header><div><div class="sub" id="conn"></div><h1>Sessions on the server</h1></div>
       <label><input type="checkbox" id="idle"> Show idle</label><label><input type="checkbox" id="auto" checked> Refresh every ${EVERY_MS / 1000} seconds</label><button id="reload">Refresh</button></header>
     <div class="error" id="error" role="alert" hidden></div><p class="note" id="note" hidden></p><p class="note" id="count" role="status">Loading…</p>
     <div class="grid" id="grid" hidden><table><thead><tr><th>Session</th><th>Action</th><th>User</th><th>From</th><th>Database</th><th>State</th><th>Time</th><th>Transaction</th><th>Query</th></tr></thead><tbody id="rows"></tbody></table></div>`,
    PAGE_JS,
    { conn: nameOf(cfg), stop: canStopQuery(cfg.type) },
    cfg.production,
  );
}

const PAGE_JS = `
$('conn').textContent = DATA.conn;
document.head.append(el('style', { textContent: 'label { display: flex; gap: 5px; align-items: center; white-space: nowrap; } .grid td { vertical-align: top; } .grid td.q { white-space: pre-wrap; overflow-wrap: anywhere; min-width: 260px; max-width: 620px; } .q div { max-height: 8em; overflow: auto; } tr.waits td { background: var(--vscode-inputValidation-errorBackground); } .badge { display: block; font-weight: 600; color: var(--vscode-errorForeground); } .grid td.act button { display: block; padding: 2px 9px; margin-bottom: 3px; font-family: var(--vscode-font-family); }' }));
let last;
const clock = (s) => s < 60 ? s + ' s' : s < 3600 ? Math.floor(s / 60) + ' min ' + s % 60 + ' s' : s < 86400 ? Math.floor(s / 3600) + ' h ' + Math.floor(s % 3600 / 60) + ' min' : Math.floor(s / 86400) + ' d ' + Math.floor(s % 86400 / 3600) + ' h';
const draw = () => {
  if (!last) return;
  const blocks = new Map();
  for (const p of last.list) for (const w of p.waitsFor) blocks.set(w, (blocks.get(w) || 0) + 1);
  // idle sessions matter only when they keep something open or block someone
  const calm = (p) => p.system || (p.idle && p.transaction == null && !blocks.has(p.id));
  const list = last.list.filter((p) => $('idle').checked || !calm(p));
  const rank = (p) => blocks.has(p.id) ? 0 : p.waitsFor.length ? 1 : p.idle || p.system ? 3 : 2;
  list.sort((a, b) => rank(a) - rank(b) || b.seconds - a.seconds);
  const held = document.activeElement && document.activeElement.dataset.key;
  const scroll = $('grid').scrollTop;
  $('rows').replaceChildren(...list.map((p) => {
    const td = (...x) => el('td', {}, ...x);
    const state = td(p.state || '-');
    if (p.waitsFor.length) state.append(el('span', { className: 'badge', textContent: 'Waits for session ' + p.waitsFor.join(', ') }));
    if (blocks.has(p.id)) state.append(el('span', { className: 'badge', textContent: 'Blocks ' + blocks.get(p.id) + ' session(s)' }));
    const act = el('td', { className: 'act' });
    const button = (type, label) => { const b = el('button', { textContent: label, onclick: () => vscode.postMessage({ type, id: p.id }) }); b.dataset.key = type + p.id; b.setAttribute('aria-label', label + ', session ' + p.id); act.append(b); };
    if (!p.system && !last.readOnly) { if (DATA.stop && !p.idle) button('stop', 'Stop query…'); button('end', 'End session…'); }
    const q = el('td', { className: 'q' }, el('div', { textContent: (p.idle && p.sql ? 'Last: ' : '') + (p.sql || '-') }));
    return el('tr', { className: p.waitsFor.length ? 'waits' : '' }, td(p.id), act, td(p.user), td(p.from), td(p.database || '-'), state, td(clock(p.seconds)), td(p.transaction == null ? '-' : 'open ' + clock(p.transaction)), q);
  }));
  $('grid').hidden = !list.length; $('grid').scrollTop = scroll;
  if (held) { const b = [...document.querySelectorAll('[data-key]')].find((x) => x.dataset.key === held); if (b) b.focus({ preventScroll: true }); }
  const hidden = last.list.length - list.length;
  $('count').textContent = (list.length ? list.length + ' session(s)' : 'Nothing is running') + (hidden ? ' · ' + hidden + ' idle not shown' : '');
};
window.addEventListener('message', (e) => {
  const m = e.data;
  $('error').hidden = m.type !== 'error';
  if (m.type === 'error') { $('error').textContent = m.text; return; }
  if (m.type !== 'list') return;
  last = m; $('note').hidden = !m.note && !m.readOnly;
  $('note').textContent = [m.note, m.readOnly && 'This connection is read-only, so nothing can be stopped from here.'].filter(Boolean).join(' ');
  draw();
});
$('idle').onchange = draw;
$('auto').onchange = () => vscode.postMessage({ type: 'auto', on: $('auto').checked });
$('reload').onclick = () => vscode.postMessage({ type: 'load' });
vscode.postMessage({ type: 'load' });
`;
