import * as vscode from 'vscode';
import { actionLog } from './actionLog';
import type { Driver } from './drivers';
import { Plan, binlogStatus, planFormat, planKeep, planRotate, walStatus } from './logStatus';
import { Host, openPanel, page } from './structureView';
import { ConnectionConfig, nameOf } from './types';

const isMy = (cfg: ConnectionConfig) => cfg.type === 'mysql' || cfg.type === 'mariadb';

/** The state of the binary log (MySQL, MariaDB), which can be managed here, or of the WAL (PostgreSQL), which can only be looked at. */
export function openLogStatus(host: Host, cfg: ConnectionConfig) {
  const my = isMy(cfg);
  const what = my ? 'Binary log' : 'WAL';
  const panel = openPanel('logStatus', { connectionId: cfg.id, database: '' }, `${what}: ${nameOf(cfg)}`, 'history');
  if (!panel) return;
  let closed = false;
  let busy = false;
  panel.onDidDispose(() => { closed = true; });
  const post = (m: unknown) => { if (!closed) void panel.webview.postMessage(m); };
  const load = async () => {
    const t0 = Date.now();
    try {
      const at = await host.open(cfg.id);
      const status = my ? await binlogStatus(at.driver, at.driver.binlog) : await walStatus(at.driver);
      post({ type: 'status', status, readOnly: !!at.cfg.readOnly });
    } catch (e) {
      actionLog.log(`${what} of ${cfg.name}`, (e as Error).message, Date.now() - t0, false);
      post({ type: 'error', text: actionLog.mask((e as Error).message) });
    }
  };
  const run = async (make: (d: Driver) => Plan | Promise<Plan>) => {
    const first = await host.open(cfg.id);
    if (first.cfg.readOnly) throw new Error('This connection is read-only, so nothing is changed from here.');
    const plan = await make(first.driver);
    const detail = [`Server: ${nameOf(first.cfg)}`, plan.detail, plan.config ? `This server forgets the setting when it restarts. To keep it, also add this to its configuration file:\n${plan.config}` : '', plan.sql.join(';\n') + ';'].filter(Boolean).join('\n\n');
    if ((await vscode.window.showWarningMessage(`${first.cfg.production ? 'PRODUCTION: ' : ''}${plan.title}`, { modal: true, detail }, plan.button)) !== plan.button) return;
    const { driver } = await host.open(cfg.id);
    for (const sql of plan.sql) {
      const t0 = Date.now();
      try {
        await driver.query(sql);
        actionLog.log(sql, 'Done', Date.now() - t0);
      } catch (e) {
        actionLog.log(sql, (e as Error).message, Date.now() - t0, false);
        throw e;
      }
    }
  };
  panel.webview.onDidReceiveMessage(async (m: { type?: string; days?: number; text?: string }) => {
    if (m?.type === 'copy' && typeof m.text === 'string') return void vscode.env.clipboard.writeText(m.text);
    if (busy) return;
    busy = true;
    post({ type: 'busy', on: true });
    try {
      const read = (d: Driver) => {
        if (!d.binlog) throw new Error('The binary log cannot be read here.');
        return d.binlog;
      };
      if (my && m?.type === 'keep') await run((d) => planKeep(d, read(d), Number(m.days)));
      if (my && m?.type === 'format') await run(planFormat);
      if (my && m?.type === 'rotate') await run((d) => planRotate(d, read(d)));
    } catch (e) {
      void vscode.window.showErrorMessage(actionLog.mask((e as Error).message));
    } finally {
      busy = false;
      post({ type: 'busy', on: false });
    }
    await load();
  });
  panel.webview.html = page(
    my ? 'binary log' : 'WAL',
    `<header><div><div class="sub" id="conn"></div><h1>${my ? 'Binary log' : 'Write-ahead log (WAL)'}</h1></div><button id="reload">Refresh</button></header>
     <div class="error" id="error" role="alert" hidden></div><p class="note" id="wait" role="status">Loading…</p>
     <main id="main" hidden><ul id="advice"></ul><dl id="facts"></dl><div id="more"></div></main>`,
    PAGE_JS,
    { conn: nameOf(cfg), my },
    cfg.production,
  );
}

const PAGE_JS = `
$('conn').textContent = DATA.conn;
document.head.append(el('style', { textContent: '#advice { margin: 0 0 16px; padding: 10px 12px 10px 28px; background: var(--vscode-textCodeBlock-background); border-left: 3px solid var(--vscode-editorWarning-foreground, orange); } #advice li { margin: 4px 0; max-width: 90ch; overflow-wrap: anywhere; } dd.good { color: var(--vscode-testing-iconPassed, green); } dd.bad { color: var(--vscode-errorForeground); } dd small { display: block; font-weight: 400; opacity: .7; color: var(--vscode-foreground); } .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin: 10px 0; } .row input { width: 90px !important; } .grid { max-height: 46vh; } .grid td.n { text-align: right; } .grid td button { padding: 2px 9px; font-family: var(--vscode-font-family); }' }));
const size = (n) => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : n < 1073741824 ? (n / 1048576).toFixed(1) + ' MB' : (n / 1073741824).toFixed(1) + ' GB';
const table = (heads, rows) => el('div', { className: 'grid' }, el('table', {}, el('thead', {}, el('tr', {}, ...heads.map((h) => el('th', { textContent: h })))), el('tbody', {}, ...rows)));
const send = (m) => vscode.postMessage(m);
let shown = 200;
const draw = (s, readOnly) => {
  $('advice').replaceChildren(...s.advice.map((a) => el('li', { textContent: a }))); $('advice').hidden = !s.advice.length;
  $('facts').replaceChildren(...s.facts.flatMap((f) => { const dd = el('dd', { className: f.state || '', textContent: f.value }); if (f.about) dd.append(el('small', { textContent: f.about })); return [el('dt', { textContent: f.name }), dd]; }));
  const more = [];
  if (s.config) {
    const b = el('button', { textContent: 'Copy', onclick: () => { send({ type: 'copy', text: s.config }); b.textContent = 'Copied'; } });
    more.push(el('h2', { textContent: 'For the configuration file' }), el('pre', { textContent: s.config }), el('div', { className: 'row' }, b));
  }
  if (DATA.my && s.on) {
    if (readOnly) more.push(el('p', { className: 'note', textContent: 'This connection is read-only, so nothing can be changed from here.' }));
    else {
      more.push(el('h2', { textContent: 'Settings' }));
      if (!s.rowFormat) more.push(el('div', { className: 'row' }, el('button', { className: 'primary', textContent: 'Record every change with its values…', onclick: () => send({ type: 'format' }) })));
      const days = el('input', { type: 'number', min: 0, max: 3650, id: 'days', value: Math.ceil(s.keepDays) });
      more.push(el('div', { className: 'row' }, el('label', { htmlFor: 'days', textContent: 'Keep files for' }), days, 'day(s), 0 = never delete', el('button', { textContent: 'Apply…', onclick: () => send({ type: 'keep', days: days.value === '' ? NaN : Number(days.value) }) }), el('button', { textContent: 'Start a new file…', onclick: () => send({ type: 'rotate' }) })));
    }
    if (s.files.length) {
      more.push(el('h2', { textContent: 'Files, newest first' }));
      const rows = s.files.map((f, i) => {
        return el('tr', {}, el('td', { textContent: f.name }), el('td', { className: 'n', textContent: size(f.size) }), el('td', { textContent: i === s.files.length - 1 ? 'In use' : '' }));
      }).reverse();
      more.push(table(['File', 'Size', 'State'], rows.slice(0, shown)));
      if (rows.length > shown) more.push(el('div', { className: 'row' }, el('button', { textContent: 'Show all ' + rows.length, onclick: () => { shown = Infinity; draw(s, readOnly); } })));
    }
  }
  if (s.slots && s.slots.length) more.push(el('h2', { textContent: 'Replication slots' }), table(['Name', 'Type', 'Database', 'In use', 'WAL kept', 'State'], s.slots.map((x) => el('tr', {}, ...[x.name, x.type, x.database || '-', x.active ? 'Yes' : 'No', size(x.kept), x.state || '-'].map((t) => el('td', { textContent: t }))))));
  $('more').replaceChildren(...more);
};
const lock = (on) => { for (const b of document.querySelectorAll('button')) b.disabled = on; };
window.addEventListener('message', (e) => {
  const m = e.data;
  if (m.type === 'busy') return lock(m.on);
  $('wait').hidden = true; $('error').hidden = m.type !== 'error';
  if (m.type === 'error') { $('error').textContent = m.text; return; }
  if (m.type === 'status') { $('main').hidden = false; draw(m.status, m.readOnly); }
});
$('reload').onclick = () => send({ type: 'load' });
send({ type: 'load' });`;
