import * as vscode from 'vscode';
import { actionLog } from './actionLog';
import { Difference, compareTables, readStructure, scriptOf } from './compare';
import { Host, openPanel, page } from './structureView';
import { ConnectionConfig, nameOf } from './types';

export interface Side {
  cfg: ConnectionConfig;
  database: string;
}
const label = (s: Side) => `${nameOf(s.cfg)} / ${s.database}`;

/** The tables of two databases next to each other, and a script that makes the second like the first. Nothing is changed from here. */
export function openCompare(host: Host, first: Side, second: Side) {
  const panel = openPanel('compare', { connectionId: first.cfg.id, database: first.database, table: `${second.cfg.id}/${second.database}` }, `Compare ${first.database} - ${second.database}`, 'git-compare');
  if (!panel) return;
  const view = panel.webview;
  let sides = [first, second];
  let found: Difference[] | undefined;
  let run = 0;
  let gone = false;
  panel.onDidDispose(() => { gone = true; });
  const load = async () => {
    const mine = ++run;
    const [a, b] = sides;
    const t0 = Date.now();
    const stopped = () => gone || mine !== run;
    found = undefined;
    const done = [0, 0];
    const all = [0, 0];
    let told = 0;
    const say = (i: number) => (n: number, of: number) => {
      done[i] = n;
      all[i] = of;
      if (Date.now() - told < 200 || stopped()) return;
      told = Date.now();
      void view.postMessage({ type: 'progress', done: done[0] + done[1], all: all[0] + all[1] });
    };
    void view.postMessage({ type: 'sides', from: label(a), to: label(b) });
    try {
      const read = async (s: Side, i: number) => readStructure((await host.open(s.cfg.id)).driver, s.cfg.type, s.database, say(i), stopped);
      const [x, y] = await Promise.all([read(a, 0), read(b, 1)]);
      if (stopped()) return;
      found = compareTables(a.cfg.type, b.database, x, y);
      actionLog.log(`Compare ${label(a)} with ${label(b)}`, `${found.filter((d) => d.state !== 'same').length} of ${found.length} table(s) differ`, Date.now() - t0);
      void view.postMessage({ type: 'found', list: found.map(({ table, state, lines, sql, later, risky }) => ({ table, state, lines, sql: [...sql, ...later].join(';\n'), risky: risky.join(';\n') })) });
    } catch (e) {
      if (stopped()) return;
      actionLog.log(`Compare ${label(a)} with ${label(b)}`, (e as Error).message, Date.now() - t0, false);
      void view.postMessage({ type: 'failed', text: actionLog.mask((e as Error).message) });
    }
  };
  view.onDidReceiveMessage(async (m: { type?: string; tables?: unknown }) => {
    if (m?.type === 'load') return load();
    if (m?.type === 'swap') {
      sides = [sides[1], sides[0]];
      return load();
    }
    if (m?.type !== 'script' || !found || !Array.isArray(m.tables)) return;
    const wanted = new Set(m.tables);
    const list = found.filter((d) => d.state !== 'same' && wanted.has(d.table));
    if (!list.length) return;
    try {
      await host.script(sides[1].cfg.id, sides[1].database, scriptOf(sides[1].cfg.type, list, label(sides[0]), label(sides[1])));
    } catch (e) {
      void vscode.window.showErrorMessage(actionLog.mask((e as Error).message));
    }
  });
  view.html = page('compare', HTML, JS, {}, first.cfg.production || second.cfg.production);
}

const HTML = `
<style>
  .dir { display: grid; grid-template-columns: max-content 1fr; gap: 4px 14px; margin-bottom: 12px; } .dir b { overflow-wrap: anywhere; }
  .bar { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; margin: 10px 0; } .bar label { display: flex; gap: 6px; align-items: center; }
  #list { display: grid; gap: 4px; }
  #list details { border: 1px solid var(--vscode-panel-border); border-radius: 3px; padding: 6px 10px; }
  #list summary { cursor: pointer; display: flex; gap: 10px; align-items: center; } #list summary b { overflow-wrap: anywhere; }
  .tag { font-size: 11px; padding: 1px 7px; border-radius: 9px; border: 1px solid currentColor; white-space: nowrap; }
  .missing { color: var(--vscode-gitDecoration-addedResourceForeground, green); } .extra { color: var(--vscode-gitDecoration-deletedResourceForeground, red); }
  .different { color: var(--vscode-gitDecoration-modifiedResourceForeground, orange); } .unknown { color: var(--vscode-errorForeground); } .same { opacity: .6; }
  #list ul { margin: 8px 0; padding-left: 20px; overflow-wrap: anywhere; }
</style>
<header><div><h1>Compare structure</h1></div><button class="primary" id="script" disabled>Open script</button><button id="swap" title="Change the first one instead">Swap</button><button id="reload">Compare again</button></header>
<div class="dir"><span class="sub">Take the structure of</span><b id="from"></b><span class="sub">Script changes</span><b id="to"></b></div>
<p class="note">Nothing is changed here. The script opens in an editor for you to read, and what would delete something is only a comment in it. Only tables are compared, not views, functions, triggers or rows.</p>
<div class="error" id="error" hidden></div><p id="say"></p>
<div class="bar" id="bar" hidden><label><input type="checkbox" id="all" checked> All</label><label><input type="checkbox" id="same"> Show equal tables</label><input type="search" id="find" placeholder="Filter tables" aria-label="Filter tables" style="max-width:240px"></div>
<div id="list"></div>`;

const JS = `
const WORD = { missing: 'will be added', extra: 'only in the second', different: 'differs', unknown: 'not compared', same: 'identical' };
let list = []; const off = new Set();
const lock = (on) => { $('swap').disabled = on; };
const can = (d) => d.state !== 'same';
const chosen = () => list.filter((d) => can(d) && !off.has(d.table));
const tell = () => { $('script').disabled = !chosen().length; $('all').checked = chosen().length === list.filter(can).length; };
const draw = () => {
  const q = $('find').value.toLowerCase();
  $('list').replaceChildren(...list.filter((d) => ($('same').checked || can(d)) && d.table.toLowerCase().includes(q)).map((d) => {
    const box = el('input', { type: 'checkbox', checked: can(d) && !off.has(d.table), disabled: !can(d), ariaLabel: 'Take ' + d.table + ' into the script' });
    box.onclick = (e) => e.stopPropagation();
    box.onchange = () => { box.checked ? off.delete(d.table) : off.add(d.table); tell(); };
    const x = el('details', {}, el('summary', {}, box, el('b', { textContent: d.table }), el('span', { className: 'tag ' + d.state, textContent: WORD[d.state] }), el('span', { className: 'sub', textContent: d.state === 'different' ? d.lines.length + ' difference(s)' : '' })));
    x.append(el('ul', {}, ...d.lines.map((t) => el('li', { textContent: t }))));
    if (d.sql) x.append(el('pre', { textContent: d.sql }));
    if (d.risky) x.append(el('p', { className: 'note', textContent: 'Deletes something, so it is only a comment in the script:' }), el('pre', { textContent: d.risky }));
    return x;
  }));
  tell();
};
const ask = (type) => { off.clear(); vscode.postMessage({ type }); };
$('reload').onclick = () => ask('load'); $('swap').onclick = () => ask('swap');
$('same').onchange = $('find').oninput = draw;
$('all').onchange = () => { for (const d of list) if (can(d)) $('all').checked ? off.delete(d.table) : off.add(d.table); draw(); };
$('script').onclick = () => vscode.postMessage({ type: 'script', tables: chosen().map((d) => d.table) });
window.addEventListener('message', (e) => {
  const m = e.data;
  if (m.type === 'sides') { $('from').textContent = m.from; $('to').textContent = m.to; list = []; draw(); $('error').hidden = true; $('bar').hidden = true; $('say').textContent = 'Reading the tables…'; lock(true); }
  if (m.type === 'progress') $('say').textContent = 'Reading the tables… ' + m.done + ' of ' + m.all;
  if (m.type === 'failed') { $('say').textContent = ''; $('error').textContent = m.text; $('error').hidden = false; lock(false); }
  if (m.type === 'found') {
    list = m.list; lock(false); $('bar').hidden = !list.length; const n = list.filter(can).length;
    $('say').textContent = n ? n + ' of ' + list.length + ' table(s) differ.' : 'All ' + list.length + ' table(s) have the same structure.'; draw();
  }
});
vscode.postMessage({ type: 'load' });`;
