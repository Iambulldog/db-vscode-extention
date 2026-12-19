import * as vscode from 'vscode';
import { actionLog } from './actionLog';
import { readBinlog } from './binlogRead';
import { Change, HistoryPage, sizeText, when } from './changes';
import { looksSecret, oldEntries, pgHistoryState, readPgHistory, recordedTables, turnOffSql, turnOnSql } from './pgHistory';
import { Host, openPanel, page } from './structureView';
import { ConnectionConfig, nameOf } from './types';

const PAGE = 300;
/** longer values are cut on the page */
const LONG = 4000;
const cut = (v: string | null | undefined) => (typeof v === 'string' && v.length > LONG ? `${v.slice(0, LONG)}… (${v.length} characters)` : v);
/** undefined would be lost on the way to the page: it becomes 0 */
const forPage = (c: Change) => ({
  ...c, sql: c.sql && cut(actionLog.mask(c.sql)),
  before: c.before?.map((v) => (v === undefined ? 0 : cut(v))), after: c.after?.map((v) => (v === undefined ? 0 : cut(v))),
});

/** One page per connection: opening it for another table shows that table. */
const open = new Map<string, (database?: string, table?: string) => void>();
const SYSTEM = /^(information_schema|performance_schema|sys)$/i;

/** What was inserted, changed and deleted: from the binary log, or from the trigger in PostgreSQL. */
export function openHistory(host: Host, cfg: ConnectionConfig, database?: string, table?: string) {
  const pg = cfg.type === 'postgres';
  const panel = openPanel('history', { connectionId: cfg.id, database: '' }, `History: ${nameOf(cfg)}`, 'history');
  if (!panel) return open.get(cfg.id)?.(database, table);
  const t = { connectionId: cfg.id, database: database ?? '', table };
  let label = '';
  let closed = false;
  let reading: AbortController | undefined;
  let busy = false;
  panel.onDidDispose(() => {
    closed = true;
    open.delete(cfg.id);
    reading?.abort();
  });
  const post = (m: unknown) => { if (!closed) void panel.webview.postMessage(m); };
  const fail = (what: string, e: unknown) => {
    const text = actionLog.mask((e as Error).message);
    actionLog.log(`${what} ${label}`, text, 0, false);
    return text;
  };

  /** the lists to choose from, and the columns of the chosen table */
  const choose = async (db?: string, want?: string) => {
    reading?.abort();
    reading = undefined;
    try {
      const { driver } = await host.open(cfg.id);
      const databases = (await driver.databases()).filter((d) => pg || !SYSTEM.test(d));
      const now = db !== undefined && databases.includes(db) ? db : databases.includes(cfg.database ?? '') ? cfg.database! : databases[0];
      if (now === undefined) throw new Error('This user sees no database.');
      const names = (await driver.tables(now)).filter((x) => !pg || !driver.quoteTable(x, now).startsWith('"dbconnect_history".'));
      const on = pg ? await recordedTables(driver, now) : undefined;
      t.database = now;
      t.table = want !== undefined && names.includes(want) ? want : undefined;
      const show = (x: string) => driver.displayName(x);
      label = t.table === undefined ? now : show(t.table);
      const columns = t.table === undefined ? [] : (await driver.columns(now, t.table)).map((c) => ({ name: c.name, key: c.key === 'PRI' }));
      post({ type: 'lists', databases, database: now, tables: names.map((x) => ({ value: x, text: show(x), on: !!on?.has(driver.quoteTable(x, now)) })), table: t.table ?? '', columns });
      await state();
    } catch (e) {
      post({ type: 'error', text: fail('History of', e) });
    }
  };
  open.set(cfg.id, (db, want) => { if (db !== undefined) void choose(db, want); });

  const search = async (m: Search) => {
    reading?.abort();
    const mine = (reading = new AbortController());
    const t0 = Date.now();
    try {
      const { driver } = await host.open(t.connectionId);
      const q = { db: t.database, table: t.table, from: m.from, to: m.to, limit: PAGE, next: m.next, op: m.op, find: m.find, column: m.column, changed: m.changed, exact: m.exact };
      let r: HistoryPage;
      if (pg) r = await readPgHistory(driver, q, t.table && driver.quoteTable(t.table, t.database));
      else {
        if (!driver.binlog) throw new Error('This database has no binary log.');
        r = await readBinlog(driver, driver.binlog, q, (text) => { if (reading === mine) post({ type: 'progress', id: m.id, text }); }, mine.signal);
      }
      if (reading !== mine) return;
      actionLog.log(`History of ${label}`, `${r.changes.length} change(s)`, Date.now() - t0);
      post({ type: 'changes', id: m.id, add: !!m.next, next: r.next, notes: r.notes, changes: r.changes.map(forPage) });
    } catch (e) {
      if (reading !== mine) return;
      const text = fail('History of', e);
      post({ type: 'error', id: m.id, text: /REPLICATION SLAVE/i.test(text) ? `${text}\n\nReading the binary log needs the right REPLICATION SLAVE. An administrator can give it with GRANT REPLICATION SLAVE, REPLICATION CLIENT ON *.* TO your user. It lets this user see the changes of every database.` : text });
    } finally {
      if (reading === mine) reading = undefined;
    }
  };

  const state = async () => {
    if (!pg || t.table === undefined) return post({ type: 'state', hide: true });
    try {
      const at = await host.open(t.connectionId);
      const s = await pgHistoryState(at.driver, t.database, at.driver.quoteTable(t.table, t.database));
      const facts = s.count === undefined ? '' : ` ${s.count} change(s) recorded${s.oldest ? ` since ${when(s.oldest)}` : ''}. The history of all tables uses ${sizeText(s.bytes ?? 0)}.`;
      post({
        type: 'state', possible: s.possible && !at.cfg.readOnly, on: s.on, some: !!s.bytes,
        text: !s.possible ? 'Only ordinary tables can be recorded.' : s.on ? `Recording is on.${s.left.length ? ` Left out: ${s.left.join(', ')}.` : ''}${facts}` : `Recording is off for this table. Changes made while it is off cannot be shown later.${facts}`,
      });
    } catch (e) {
      post({ type: 'error', text: fail('History of', e) });
    }
  };

  const ddl = async (title: string, question: string, detail: string, button: string, sql: string) => {
    const at = await host.open(t.connectionId);
    if (at.cfg.readOnly) throw new Error('This connection is read-only, so nothing is changed from here.');
    if ((await vscode.window.showWarningMessage(`${at.cfg.production ? 'PRODUCTION: ' : ''}${question}`, { modal: true, detail }, button)) !== button) return;
    const { driver } = await host.open(t.connectionId);
    const t0 = Date.now();
    try {
      await driver.runDdl!(t.database, sql);
      actionLog.log(title, 'Done', Date.now() - t0);
    } catch (e) {
      actionLog.log(title, (e as Error).message, Date.now() - t0, false);
      throw e;
    }
    host.changed(t.connectionId);
  };

  const turnOn = async () => {
    const { driver } = await host.open(t.connectionId);
    const columns = (await driver.columns(t.database, t.table!)).map((c) => c.name);
    const left = await vscode.window.showQuickPick(
      columns.map((c) => ({ label: c, picked: looksSecret(c) })),
      { canPickMany: true, title: 'Leave out secret columns', placeHolder: 'Values of ticked columns are not recorded, and cannot be recovered later. Press Enter to go on.', ignoreFocusOut: true },
    );
    if (!left) return;
    const quoted = driver.quoteTable(t.table!, t.database);
    const s = await pgHistoryState(driver, t.database, quoted);
    const sql = turnOnSql(quoted, (Array.isArray(left) ? left : [left]).map((x) => x.label));
    await ddl(
      `Record changes of ${label}`,
      `Record every change of "${label}"?`,
      [
        'A trigger writes the old and new values, the time and the database user to the table dbconnect_history.change in this database. Your table keeps its structure.',
        `Every changed row costs one more write and some space. Do not use it for tables that are written to very often.${s.rows ? ` This table has about ${s.rows} row(s).` : ''}`,
        'If the history cannot be written, for example because the disk is full, the change itself fails too.',
        'For a moment, nobody can write to the table. If it is busy for more than 10 seconds, nothing is done.',
        sql,
      ].join('\n\n'),
      'Turn On', sql,
    );
  };
  const turnOff = async () => {
    const { driver } = await host.open(t.connectionId);
    const keep = { label: 'Keep the history', description: 'it can still be looked at here' };
    const what = await vscode.window.showQuickPick([keep, { label: 'Delete the history of this table', description: 'it cannot be brought back' }], { title: `Stop recording ${label}`, ignoreFocusOut: true });
    if (!what) return;
    const quoted = driver.quoteTable(t.table!, t.database);
    const s = await pgHistoryState(driver, t.database, quoted);
    const forget = what.label !== keep.label;
    const sql = turnOffSql(quoted, s.oid, forget);
    await ddl(
      `Stop recording ${label}`, `Stop recording changes of "${label}"?`,
      `${forget ? `${s.count ?? 'All'} recorded change(s) of this table are deleted for good.` : 'What was recorded stays.'} Later changes are not recorded.\n\n${sql}`,
      forget ? 'Turn Off and Delete' : 'Turn Off', sql,
    );
  };
  const clean = async () => {
    const typed = await vscode.window.showInputBox({ title: 'Delete old history', prompt: 'Delete entries that are older than this many days, of all recorded tables in this database', value: '30', ignoreFocusOut: true });
    if (typed === undefined) return;
    const what = oldEntries(typed.trim() === '' ? NaN : Number(typed));
    const { driver } = await host.open(t.connectionId);
    const r = (await driver.query(`SELECT COUNT(*)::text AS n, string_agg(DISTINCT tbl, ', ') AS t ${what}`, t.database)).rows[0];
    if (r.n === '0') return void vscode.window.showInformationMessage('There are no entries that old.');
    await ddl('Delete old history', `Delete ${r.n} entries of the history?`, `They are older than ${Number(typed)} day(s) and belong to: ${r.t}.\nThey are deleted for good. Your tables do not change. PostgreSQL uses the freed space again for new entries.\n\nDELETE ${what}`, 'Delete', `DELETE ${what}`);
  };

  panel.webview.onDidReceiveMessage(async (m: { type?: string; database?: string; table?: string } & Partial<Search>) => {
    const text = (v: unknown) => (typeof v === 'string' && v ? v.slice(0, 1000) : undefined);
    if (m?.type === 'stop') return reading?.abort();
    if (m?.type === 'ready') return choose(t.database || undefined, t.table);
    if (m?.type === 'choose') return choose(text(m.database), text(m.table));
    if (m?.type === 'search' && Number.isFinite(m.from) && Number.isFinite(m.to)) {
      return search({ id: m.id, from: m.from!, to: m.to!, next: text(m.next), op: text(m.op), find: text(m.find), column: text(m.column), changed: m.changed === true, exact: m.exact === true });
    }
    if (m?.type === 'state') return state();
    const job = pg && t.table !== undefined ? { on: turnOn, off: turnOff, clean }[m?.type ?? ''] : undefined;
    if (!job || busy) return;
    busy = true;
    try {
      await job();
    } catch (e) {
      void vscode.window.showErrorMessage(fail('History of', e));
    } finally {
      busy = false;
    }
    await choose(t.database, t.table);
  });
  panel.webview.html = page('history', PAGE_HTML, PAGE_JS, { conn: nameOf(cfg), pg }, cfg.production);
}

interface Search { id?: number; from: number; to: number; next?: string; op?: string; find?: string; column?: string; changed?: boolean; exact?: boolean }

const PAGE_HTML = `
<header><div><div class="sub" id="conn"></div><h1>History of changes</h1></div></header>
<form id="form">
  <div class="f"><label for="db">Database</label><select id="db"></select></div>
  <div class="f"><label for="table">Table</label><select id="table"></select></div>
  <div class="f"><label for="time">Time</label><select id="time"><option value="15">Last 15 minutes</option><option value="60" selected>Last hour</option><option value="1440">Last 24 hours</option><option value="10080">Last 7 days</option><option value="">Choose…</option></select></div>
  <div class="f own" hidden><label for="from">From</label><input type="datetime-local" step="1" id="from"></div>
  <div class="f own" hidden><label for="to">To</label><input type="datetime-local" step="1" id="to"></div>
  <span class="line"></span>
  <div class="f"><label for="op">Change</label><select id="op"><option value="">All changes</option><option value="insert">Added rows</option><option value="update">Edited rows</option><option value="delete">Deleted rows</option><option value="other">Other</option></select></div>
  <div class="f"><label for="column">Column</label><select id="column"></select></div>
  <label class="check" id="changedBox" hidden><input type="checkbox" id="changed"> Only when it changed</label>
  <div class="f wide"><label for="find">Value</label><input type="search" id="find" placeholder="For example an id or a name"></div>
  <label class="check"><input type="checkbox" id="exact"> Whole value</label>
  <button class="primary" id="go">Search</button><button type="button" id="stop" hidden>Stop</button><button type="button" id="clear" hidden>Clear filters</button>
</form>
<div class="bar" id="rec" hidden><span id="recText" role="status"></span><button id="on" hidden>Turn on…</button><button id="off" hidden>Turn off…</button><button id="clean" hidden>Delete old entries…</button></div>
<div class="error" id="error" role="alert" hidden></div><ul id="notes" class="note"></ul><p class="note" id="count" role="status">Loading…</p>
<div class="grid" id="grid" hidden><table><thead><tr id="heads"></tr></thead><tbody id="rows"></tbody></table></div>
<p><button id="more" hidden>Show more</button></p>`;

const PAGE_JS = `
$('conn').textContent = DATA.conn;
document.head.append(el('style', { textContent: '#form .line { flex-basis: 100%; height: 0; } #form select, #form input:not([type=checkbox]), #form button { height: 30px; } #form { display: flex; flex-wrap: wrap; gap: 10px; align-items: end; margin: 0 0 12px; } .f { display: flex; flex-direction: column; gap: 4px; } .f label { font-size: 12px; opacity: .8; } .f select { min-width: 120px; max-width: 260px; } .f.wide { flex: 1 1 200px; max-width: 360px; } .check { display: flex; gap: 6px; align-items: center; padding: 6px 0; } mark { background: var(--vscode-editor-findMatchHighlightBackground, #ea5c0055); color: inherit; } .bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 0 0 10px; } .bar input, .bar select { width: auto !important; } .bar .gap { flex: 1; } #rec { padding: 8px 10px; background: var(--vscode-textCodeBlock-background); } #notes { padding-left: 18px; } #notes:empty { display: none; } .grid { max-height: calc(100vh - 230px); } .grid td { vertical-align: top; } .grid td.v { white-space: pre-wrap; overflow-wrap: anywhere; max-width: 760px; min-width: 300px; } .v > div { max-height: 12em; overflow: auto; } .v b { font-weight: 600; } .old { color: var(--vscode-gitDecoration-deletedResourceForeground, #c74e39); text-decoration: line-through; } .new { color: var(--vscode-gitDecoration-addedResourceForeground, #587c0c); } .insert { color: var(--vscode-gitDecoration-addedResourceForeground, green); } .update { color: var(--vscode-gitDecoration-modifiedResourceForeground, orange); } .delete, .truncate { color: var(--vscode-gitDecoration-deletedResourceForeground, red); } tr.first td { border-top: 2px solid var(--vscode-focusBorder); } .v button { padding: 1px 8px; margin-top: 4px; font-family: var(--vscode-font-family); }' }));
const p2 = (n) => String(n).padStart(2, '0');
const local = (d) => d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + 'T' + p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds());
let list = [], next, range, running = false, id = 0, ready = false, keys = new Set();
// marks what was looked for
const marked = (v) => {
  const f = range && range.find.toLowerCase(), low = v.toLowerCase(); if (!f || low.length !== v.length) return [v];
  const out = []; let at = 0;
  for (let i; (i = low.indexOf(f, at)) >= 0; at = i + f.length) out.push(v.slice(at, i), el('mark', { textContent: v.slice(i, i + f.length) }));
  return [...out, v.slice(at)];
};
const span = (cls, v) => v === null ? el('span', { className: cls + ' null', textContent: 'NULL' }) : v === '' ? el('span', { className: cls, textContent: "''" }) : el('span', { className: cls }, ...marked(v));
const name = (c, i) => el('b', { textContent: c.columns[i] + ': ' });
const values = (c, all) => {
  const out = el('div');
  if (c.op === 'statement') { out.append(...marked(c.sql || '')); return out; }
  if (c.op === 'truncate') { out.textContent = 'Every row was deleted. The values were not recorded.'; return out; }
  c.columns.forEach((_, i) => {
    const b = c.before && c.before[i], a = c.after && c.after[i];
    if (c.op === 'update') {
      // a column that did not change is shown when it is the reason why the row was found
      const found = range && range.find && typeof a === 'string' && (!range.column || range.column === c.columns[i]) && a.toLowerCase().includes(range.find.toLowerCase());
      if (!all && (range && range.changed && !c.unsure ? c.columns[i] !== range.column : b === a && !found)) return;
      out.append(el('div', {}, name(c, i), ...(b === a ? [a === 0 ? 'not recorded' : span('', a)] : [b === 0 ? 'not recorded' : span('old', b), ' → ', a === 0 ? 'not recorded' : span('new', a)])));
    } else { const v = c.op === 'insert' ? a : b; if (v !== 0 && v !== undefined) out.append(el('div', {}, name(c, i), span('', v))); }
  });
  if (!out.childNodes.length) out.textContent = DATA.pg ? 'Only columns that are left out were changed.' : 'No recorded value is different.';
  return out;
};
const NAMES = { insert: 'added', update: 'edited', delete: 'deleted' };
const row = (c, first) => {
  const v = el('td', { className: 'v' }); let all = false;
  const fill = () => { v.replaceChildren(values(c, all)); if (c.op === 'update' && c.columns.length > 1) { const b = el('button', { textContent: all ? 'Show less' : 'All columns', onclick: () => { all = !all; fill(); v.querySelector('button').focus(); } }); v.append(b); } };
  fill();
  const id = c.key.map((i) => c.columns[i] + ' = ' + ((c.before || c.after)[i])).join(', ');
  return el('tr', { className: first ? 'first' : '', title: 'Transaction ' + c.tx }, el('td', { textContent: local(new Date(c.at)).replace('T', ' ') }), el('td', { textContent: c.by || '-' }), ...($('table').value ? [] : [el('td', { textContent: c.table || '-' })]), el('td', { className: c.op, textContent: NAMES[c.op] || c.op }), el('td', { textContent: id || '-' }), v);
};
const draw = () => {
  $('heads').replaceChildren(...['Time', 'By', ...($('table').value ? [] : ['Table']), 'Change', 'Row', 'Values'].map((h) => el('th', { textContent: h })));
  $('rows').replaceChildren(...list.map((c, i) => row(c, i > 0 && list[i - 1].tx !== c.tx)));
  $('grid').hidden = !list.length; $('more').hidden = !next || running;
  const filtered = range && (range.find || range.op || range.changed);
  $('count').textContent = !range ? '' : (list.length ? list.length + (next ? ' or more' : '') + ' change(s)' : 'No changes were found') + (filtered ? ' that fit the filters' : '') + (list.length ? ', oldest first. A blue line separates transactions.' : next ? ' so far. Press Show more to go on.' : '. Try a longer time' + (filtered ? (range.changed && range.find ? ', untick "Only when it changed",' : '') + ' or clear the filters.' : '.'));
};
const busy = (on) => { running = on; $('stop').hidden = !on || DATA.pg; if (on) { $('error').hidden = true; $('more').hidden = true; $('count').textContent = 'Reading…'; } };
const problem = (text) => { $('error').textContent = text; $('error').hidden = false; };
const search = (more) => {
  if (!ready || (more && running)) return;
  if (!more) {
    const minutes = Number($('time').value), now = Date.now();
    const from = minutes ? now - minutes * 60000 : new Date($('from').value).getTime(), to = minutes ? now + 1000 : new Date($('to').value).getTime() + 999;
    if (!(from <= to)) return problem('Choose a start and an end, with the start first.');
    range = { from, to, op: $('op').value, find: $('find').value.trim(), column: $('column').value, changed: !$('changedBox').hidden && $('changed').checked, exact: $('exact').checked };
    list = []; next = undefined; $('rows').replaceChildren(); $('grid').hidden = true; $('notes').replaceChildren();
    $('clear').hidden = !range.op && !range.find && !range.column && !range.exact;
  }
  busy(true);
  vscode.postMessage({ type: 'search', id: ++id, ...range, next: more ? next : undefined });
};
const choose = (table) => { ready = false; id++; list = []; next = range = undefined; draw(); $('notes').replaceChildren(); busy(true); $('stop').hidden = true; vscode.postMessage({ type: 'choose', database: $('db').value, table }); };
$('db').onchange = () => choose('');
$('table').onchange = () => choose($('table').value);
$('time').onchange = () => {
  const own = !$('time').value; for (const x of document.querySelectorAll('.own')) x.hidden = !own;
  if (!own) return search(false);
  if (!$('from').value) { $('from').value = local(new Date(Date.now() - 3600000)); $('to').value = local(new Date()); }
  $('from').focus();
};
// "changed" has a meaning for edited rows of one column
const box = () => { $('changedBox').hidden = !$('column').value || !['', 'update'].includes($('op').value); };
$('op').onchange = () => { box(); search(false); };
// the key of a row hardly ever changes, so there one looks for a value
$('column').onchange = () => { $('changed').checked = !keys.has($('column').value); box(); search(false); if (!$('changed').checked) $('find').focus(); };
$('changed').onchange = () => search(false);
$('exact').onchange = () => { if ($('find').value.trim()) search(false); };
$('clear').onclick = () => { $('op').value = $('column').value = $('find').value = ''; $('exact').checked = false; box(); search(false); $('find').focus(); };
$('form').onsubmit = (e) => { e.preventDefault(); search(false); };
$('more').onclick = () => search(true);
$('stop').onclick = () => vscode.postMessage({ type: 'stop' });
for (const k of ['on', 'off', 'clean']) $(k).onclick = () => vscode.postMessage({ type: k });
const options = (list, value) => list.map(([v, text]) => el('option', { value: v, textContent: text, selected: v === value }));
window.addEventListener('message', (e) => {
  const m = e.data;
  if (m.id !== undefined && m.id !== id) return; // an answer to an earlier search
  if (m.type === 'progress' && running) $('count').textContent = m.text;
  if (m.type === 'error') { busy(false); draw(); problem(m.text); }
  if (m.type === 'changes') { const old = new Set([...$('notes').children].map((x) => x.textContent)); $('notes').append(...m.notes.filter((n) => !old.has(n)).map((n) => el('li', { textContent: n }))); next = m.next; list.push(...m.changes); busy(false); draw(); }
  if (m.type === 'lists') {
    $('db').replaceChildren(...options(m.databases.map((d) => [d, d]), m.database));
    $('table').replaceChildren(...options([['', DATA.pg ? 'All recorded tables' : 'All tables'], ...m.tables.map((t) => [t.value, t.text + (t.on ? ' (recording)' : '')])], m.table));
    const before = $('column').value; $('column').replaceChildren(...options([['', 'All columns'], ...m.columns.map((c) => [c.name, c.name])], before)); if (!$('column').value) $('column').value = ''; keys = new Set(m.columns.filter((c) => c.key).map((c) => c.name)); box();
    ready = true; search(false);
  }
  if (m.type === 'state') { $('rec').hidden = !!m.hide; if (m.hide) return; $('recText').textContent = m.text; $('on').hidden = !m.possible || m.on; $('off').hidden = !m.possible || !m.on; $('clean').hidden = !m.possible || !m.some; $('on').className = 'primary'; }
});
vscode.postMessage({ type: 'ready' });`;
