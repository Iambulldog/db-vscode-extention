import { actionLog } from './actionLog';
import { canMeasure, explain } from './explain';
import { Host, openPanel, page } from './structureView';
import { ConnectionConfig, nameOf } from './types';

let count = 0;

/** How the server runs one statement, with what makes it slow in color. */
export function openExplain(host: Host, cfg: ConnectionConfig, database: string, sql: string) {
  const panel = openPanel('explain', { connectionId: cfg.id, database, table: String(++count) }, 'Explain', 'graph');
  if (!panel) return;
  const view = panel.webview;
  const measurable = canMeasure(cfg.type, sql);
  let busy = false;
  const run = async (measure: boolean) => {
    if (busy) return;
    busy = true;
    const t0 = Date.now();
    void view.postMessage({ type: 'wait', measure });
    try {
      const { driver } = await host.open(cfg.id);
      const plan = await explain(driver, cfg.type, database, sql, measure);
      actionLog.log(`${measure ? 'Explain and measure' : 'Explain'}: ${sql}`, `${plan.steps.length} step(s)`, Date.now() - t0);
      void view.postMessage({ type: 'plan', plan, measure });
    } catch (e) {
      actionLog.log(`Explain: ${sql}`, (e as Error).message, Date.now() - t0, false);
      void view.postMessage({ type: 'failed', text: actionLog.mask((e as Error).message) });
    } finally {
      busy = false;
    }
  };
  view.onDidReceiveMessage((m: { type?: string }) => {
    if (m?.type === 'explain') return run(false);
    if (m?.type === 'measure' && measurable) return run(true);
  });
  view.html = page('explain', HTML, JS, { conn: `${nameOf(cfg)} / ${database}`, sql, measurable }, cfg.production);
}

const HTML = `
<style>
  #steps td { vertical-align: top; white-space: pre-wrap; }
  #steps .n { text-align: right; white-space: nowrap; }
  .bad { color: var(--vscode-editorWarning-foreground, orange); }
  .bad::before { content: '⚠ '; }
  #steps td:first-child { min-width: 260px; }
  #steps small { display: block; opacity: .75; }
  details { margin: 14px 0; } summary { cursor: pointer; }
</style>
<header><div><div class="sub" id="conn"></div><h1>Explain</h1></div>
  <button id="measure" title="Runs the query for a minute at most. Nothing is changed.">Run and measure</button><button id="again">Explain again</button></header>
<pre id="sql"></pre>
<p class="note" id="say"></p><div class="error" id="error" hidden></div>
<div class="grid" id="box" hidden><table id="steps"><thead><tr id="head"></tr></thead><tbody id="rows"></tbody></table></div>
<details id="more" hidden><summary>Answer of the server</summary><pre id="text"></pre></details>`;

const JS = `
$('conn').textContent = DATA.conn; $('sql').textContent = DATA.sql; $('measure').hidden = !DATA.measurable;
const n = (v) => v === undefined ? '' : Math.round(v).toLocaleString('en-US');
const ms = (v) => v === undefined ? '' : v < 10 ? v.toFixed(2) + ' ms' : Math.round(v).toLocaleString('en-US') + ' ms';
const ask = (type) => vscode.postMessage({ type });
$('measure').onclick = () => ask('measure'); $('again').onclick = () => ask('explain');
const lock = (on) => { $('measure').disabled = $('again').disabled = on; };
window.addEventListener('message', (e) => {
  const m = e.data;
  if (m.type === 'wait') { lock(true); $('error').hidden = true; $('say').textContent = m.measure ? 'Running the query…' : 'Asking the server…'; return; }
  lock(false);
  if (m.type === 'failed') { $('say').textContent = ''; $('error').textContent = m.text; $('error').hidden = false; return; }
  const p = m.plan, has = (k) => p.steps.some((s) => s[k] !== undefined);
  const cols = [['Step', (s) => { const d = el('td', {}, s.what, ...s.bad.map((t) => el('div', { className: 'bad', textContent: t })), ...s.notes.map((t) => el('small', { textContent: t }))); d.style.paddingLeft = 8 + s.depth * 18 + 'px'; return d; }],
    ['Table', (s) => el('td', { textContent: s.on || '' })], ['Index', (s) => el('td', { textContent: s.index || '' })],
    ['Rows expected', (s) => el('td', { className: 'n', textContent: n(s.rows) })],
    ...(has('actual') ? [['Rows read', (s) => el('td', { className: 'n', textContent: n(s.actual) })]] : []),
    ...(has('ms') ? [['Time', (s) => el('td', { className: 'n', textContent: ms(s.ms) })]] : [])];
  $('head').replaceChildren(...cols.map((c) => el('th', { textContent: c[0] })));
  $('rows').replaceChildren(...p.steps.map((s) => el('tr', {}, ...cols.map((c) => c[1](s)))));
  const warn = p.steps.filter((s) => s.bad.length).length;
  $('say').textContent = (m.measure ? 'The query ran' + (p.ms === undefined ? '. ' : ' in ' + ms(p.ms) + '. ') : 'The query did not run; the numbers are what the server expects. ') + (warn ? warn + ' step(s) to look at, marked ⚠. ' : 'Nothing stands out. ') + (has('ms') ? 'The time of a step includes the steps below it.' : '');
  $('text').textContent = p.text; $('box').hidden = $('more').hidden = false;
});
ask('explain');`;
