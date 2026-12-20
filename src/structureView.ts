import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { actionLog } from './actionLog';
import { WIDTHS_CSS, WIDTHS_JS } from './columnWidths';
import type { Driver } from './drivers';
import { loadTab, tabsFor } from './inspect';
import { displayName } from './names';
import { PgTable, buildPgAlter, readTables } from './pgTable';
import { tableName } from './pgTree';
import { LoadedTable, buildAlter, ident, parseTable, readModel, str as myStrLiteral } from './tableModel';
import { ConnectionConfig, nameOf } from './types';

/** What these pages need from the extension. */
export interface Host {
  /** connection settings and an open driver; throws when the connection fails */
  open(connectionId: string): Promise<{ cfg: ConnectionConfig; driver: Driver }>;
  /** is this connection marked as production now? */
  production(connectionId: string): boolean;
  /** the structure changed: show it in the tree */
  changed(connectionId: string): void;
  /** put SQL into a new editor without running it */
  script(connectionId: string, database: string, sql: string): Promise<void>;
}

export interface Target {
  connectionId: string;
  database: string;
  table?: string;
}

const panels = new Map<string, vscode.WebviewPanel>();

/** One page per object: opening it again shows the page that is already there. */
export function openPanel(kind: string, t: Target, title: string, icon: string): vscode.WebviewPanel | undefined {
  const key = JSON.stringify([kind, t.connectionId, t.database, t.table ?? null]);
  const old = panels.get(key);
  if (old) {
    old.reveal();
    return undefined;
  }
  const panel = vscode.window.createWebviewPanel(`dbConnect.${kind}`, title, vscode.ViewColumn.Active, {
    enableScripts: true,
    retainContextWhenHidden: true,
    localResourceRoots: [],
  });
  panel.iconPath = new vscode.ThemeIcon(icon);
  panels.set(key, panel);
  panel.onDidDispose(() => panels.delete(key));
  return panel;
}

const message = (e: unknown) => actionLog.mask((e as Error).message);

/** Tabs with the details of a database or a table. */
export function openInspector(host: Host, cfg: ConnectionConfig, t: Target, label: string) {
  const panel = openPanel('inspector', t, label, t.table === undefined ? 'database' : 'table');
  if (!panel) return;
  panel.webview.onDidReceiveMessage(async (m: { type?: string; tab?: string }) => {
    if (m?.type !== 'tab' || typeof m.tab !== 'string') return;
    const tab = m.tab;
    const t0 = Date.now();
    try {
      const { driver } = await host.open(t.connectionId);
      const data = await loadTab(driver, cfg.type, { db: t.database, table: t.table }, tab);
      actionLog.log(`Inspect ${label}: ${tab}`, data.kind === 'grid' ? `${data.rows.length} row(s)` : 'Done', Date.now() - t0);
      void panel.webview.postMessage({ type: 'tab', tab, data });
    } catch (e) {
      actionLog.log(`Inspect ${label}: ${tab}`, (e as Error).message, Date.now() - t0, false);
      void panel.webview.postMessage({ type: 'tab', tab, error: message(e) });
    }
  });
  panel.webview.html = page(
    'inspector',
    `<header><div><div class="sub" id="conn"></div><h1 id="title"></h1></div><button id="reload">Refresh</button></header>
     <nav role="tablist" id="tabs"></nav><main id="body"></main>`,
    INSPECTOR_JS,
    { tabs: tabsFor(cfg.type, t.table !== undefined), conn: nameOf(cfg), title: label },
    cfg.production,
  );
}

/** Character sets with their collations, for the drop-down lists. */
async function charsets(driver: Driver, db: string): Promise<Record<string, string[]>> {
  const r = await driver.query(
    'SELECT COLLATION_NAME AS co, CHARACTER_SET_NAME AS cs, IS_DEFAULT AS d FROM information_schema.COLLATIONS WHERE COLLATION_NAME IS NOT NULL ORDER BY CHARACTER_SET_NAME, COLLATION_NAME',
    db,
  );
  const out: Record<string, string[]> = {};
  for (const x of r.rows) {
    // MariaDB lists some collations without a character set; those cannot be offered per set
    if (!x.cs) continue;
    const list = (out[String(x.cs)] ??= []);
    if (x.d === 'Yes') list.unshift(String(x.co));
    else list.push(String(x.co));
  }
  return out;
}

async function loadTable(driver: Driver, db: string, table: string): Promise<LoadedTable> {
  const lit = myStrLiteral;
  const t = (
    await driver.query(
      `SELECT t.TABLE_TYPE AS ty, t.ENGINE AS e, t.TABLE_COLLATION AS co, t.TABLE_COMMENT AS cm,
       (SELECT c.CHARACTER_SET_NAME FROM information_schema.COLLATIONS c WHERE c.COLLATION_NAME = t.TABLE_COLLATION LIMIT 1) AS cs
       FROM information_schema.TABLES t WHERE t.TABLE_SCHEMA = ${lit(db)} AND t.TABLE_NAME = ${lit(table)}`,
      db,
    )
  ).rows[0];
  if (!t) throw new Error('This table does not exist any more, or you may not see it.');
  if (t.ty !== 'BASE TABLE') throw new Error('Only ordinary tables can be edited here, not views or system tables.');
  const cols = await driver.query(
    `SELECT COLUMN_NAME AS n, CHARACTER_SET_NAME AS cs, COLLATION_NAME AS co, COLUMN_COMMENT AS cm
     FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ${lit(db)} AND TABLE_NAME = ${lit(table)} ORDER BY ORDINAL_POSITION`,
    db,
  );
  const ddl = await showCreate(driver, db, table);
  const s = (v: unknown) => (v === null || v === undefined ? '' : String(v));
  return parseTable(
    ddl,
    cols.rows.map((c) => ({ name: s(c.n), charset: s(c.cs), collation: s(c.co), comment: s(c.cm) })),
    { name: table, engine: s(t.e), charset: s(t.cs) || s(t.co).split('_')[0], collation: s(t.co), comment: s(t.cm) },
  );
}

async function showCreate(driver: Driver, db: string, table: string): Promise<string> {
  const r = await driver.query(`SHOW CREATE TABLE ${ident(db)}.${ident(table)}`, db);
  return String(r.rows[0]?.['Create Table'] ?? '');
}

/** The counter moves with every new row; it is not a change of the structure. */
const structure = (ddl: string) => ddl.replace(/^(\) .*?) AUTO_INCREMENT=\d+/m, '$1');

/** Run one structure statement after the user confirmed it. Returns an error text, or undefined when it worked. */
async function runConfirmed(driver: Driver, db: string, sql: string): Promise<string | undefined> {
  const t0 = Date.now();
  try {
    if (!driver.runDdl) throw new Error('This database cannot be changed here.');
    await driver.runDdl(db, sql);
    actionLog.log(sql, 'Structure changed', Date.now() - t0);
    return undefined;
  } catch (e) {
    const x = e as Error & { sqlState?: string; code?: string; fatal?: boolean };
    // MySQL gives sqlState, PostgreSQL a code such as 42P07
    const lost = !(x.sqlState || /^(?=.*\d)[0-9A-Z]{5}$/.test(x.code ?? '')) || x.fatal;
    const text = lost ? `${x.message}\nThe connection was lost, so it is not known whether the change was made. Refresh and check.` : x.message;
    actionLog.log(sql, text, Date.now() - t0, false);
    return actionLog.mask(text);
  }
}

/** The table as it is now. */
async function readTable(driver: Driver, pg: boolean, db: string, table: string): Promise<LoadedTable> {
  if (!pg) return loadTable(driver, db, table);
  return [...(await driver.session!(db, false, (s) => readTables(s.rows, table))).values()][0];
}

/** Table editor for MySQL, MariaDB and PostgreSQL. */
export async function openTableEditor(host: Host, cfg: ConnectionConfig, target: Target & { table: string }) {
  const panel = openPanel('tableEditor', target, `${displayName(target.table)} - Table`, 'wrench');
  if (!panel) return;
  const view = panel.webview;
  const pg = cfg.type === 'postgres';
  let table = target.table;
  let loaded: LoadedTable | undefined;
  let refs: string[] = [];
  let busy = false;

  const load = async () => {
    loaded = undefined;
    try {
      const { driver } = await host.open(target.connectionId);
      const next = await readTable(driver, pg, target.database, table);
      const sets = pg ? {} : await charsets(driver, target.database);
      const engines = pg ? [] : (await driver.query("SELECT ENGINE AS e FROM information_schema.ENGINES WHERE SUPPORT IN ('YES', 'DEFAULT') ORDER BY 1", target.database)).rows.map((r) => String(r.e));
      refs = await driver.tables(target.database);
      loaded = next;
      void view.postMessage({ type: 'table', model: next.model, charsets: sets, engines, refs: refs.map((r) => ({ id: r, label: displayName(r) })) });
    } catch (e) {
      actionLog.log(`Open table editor ${table}`, (e as Error).message, 0, false);
      void view.postMessage({ type: 'failed', text: message(e) });
    }
  };

  view.onDidReceiveMessage(async (m: { type?: string; model?: unknown; id?: number; table?: string }) => {
    if (m?.type === 'ready' || m?.type === 'reload') return void (busy || (await load()));
    if (m?.type === 'refcols') {
      const of = refs.find((r) => r === m.table);
      if (of === undefined) return;
      try {
        const { driver } = await host.open(target.connectionId);
        const columns = (await driver.columns(target.database, of)).map((c) => ({ name: c.name, pk: c.key === 'PRI' }));
        void view.postMessage({ type: 'refcols', table: of, columns });
      } catch (e) {
        void view.postMessage({ type: 'result', error: message(e) });
      }
      return;
    }
    if (!loaded || !['preview', 'apply', 'script'].includes(m?.type ?? '')) return;
    let plan;
    try {
      plan = pg ? buildPgAlter(loaded as PgTable, readModel(m.model)) : buildAlter(target.database, loaded, readModel(m.model));
    } catch (e) {
      return void view.postMessage({ type: 'plan', id: m.id, error: (e as Error).message });
    }
    void view.postMessage({ type: 'plan', id: m.id, sql: plan.sql ?? '' });
    if (m.type === 'preview' || !plan.sql) return;
    if (m.type === 'script') return void (await host.script(target.connectionId, target.database, plan.sql + ';\n'));
    if (busy) return;
    busy = true;
    void view.postMessage({ type: 'busy', on: true });
    try {
      const lose = plan.dropped.length ? `Dropping ${plan.dropped.map((d) => `"${d}"`).join(', ')} deletes the data in ${plan.dropped.length === 1 ? 'that column' : 'those columns'} for good.\n\n` : '';
      const ok = await vscode.window.showWarningMessage(
        `Change table "${displayName(table)}" in ${target.database} on ${nameOf(cfg)}?`,
        { modal: true, detail: `${lose}On a large table this can take long and block writes.\n\n${plan.sql.length > 3000 ? plan.sql.slice(0, 3000) + '\n… (the full statement is in the preview)' : plan.sql}` },
        'Apply',
      );
      if (ok !== 'Apply') return;
      const { driver } = await host.open(target.connectionId);
      const now = pg ? (await readTable(driver, pg, target.database, table)).ddl : structure(await showCreate(driver, target.database, table));
      if (now !== (pg ? loaded.ddl : structure(loaded.ddl))) {
        return void view.postMessage({ type: 'result', error: 'Someone changed this table after you opened it, so nothing was done. Press Revert to load it again.' });
      }
      const error = await runConfirmed(driver, target.database, plan.sql);
      if (error) return void view.postMessage({ type: 'result', error });
      if (plan.renamedTo) {
        table = pg ? tableName((loaded as PgTable).schema, plan.renamedTo) : plan.renamedTo;
        panel.title = `${displayName(table)} - Table`;
      }
      vscode.window.showInformationMessage(`Table "${displayName(table)}" was changed.`);
      host.changed(cfg.id);
      await load();
    } catch (e) {
      void view.postMessage({ type: 'result', error: message(e) });
    } finally {
      busy = false;
      void view.postMessage({ type: 'busy', on: false });
    }
  });
  view.html = page('table editor', TABLE_HTML, TABLE_JS, { schema: target.database, conn: nameOf(cfg), pg }, cfg.production);
}

/** Character set and collation of a MySQL / MariaDB database. */
export function openSchemaEditor(host: Host, cfg: ConnectionConfig, target: Target) {
  const panel = openPanel('schemaEditor', target, `${target.database} - Schema`, 'wrench');
  if (!panel) return;
  const view = panel.webview;
  const db = target.database;
  let sets: Record<string, string[]> = {};
  let now = { cs: '', co: '' };
  let busy = false;
  const load = async () => {
    try {
      const { driver } = await host.open(target.connectionId);
      sets = await charsets(driver, db);
      const r = (await driver.query(`SELECT DEFAULT_CHARACTER_SET_NAME AS cs, DEFAULT_COLLATION_NAME AS co FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ${myStrLiteral(db)}`, db)).rows[0];
      if (!r) throw new Error('This schema does not exist any more.');
      now = { cs: String(r.cs), co: String(r.co) };
      void view.postMessage({ type: 'schema', ...now, charsets: sets });
    } catch (e) {
      void view.postMessage({ type: 'result', error: message(e) });
    }
  };
  view.onDidReceiveMessage(async (m: { type?: string; cs?: string; co?: string }) => {
    if (busy) return;
    if (m?.type === 'ready' || m?.type === 'reload') return void (await load());
    if (m?.type !== 'apply' || !m.cs || !m.co || !sets[m.cs]?.includes(m.co)) return;
    if (m.cs === now.cs && m.co === now.co) return;
    busy = true;
    try {
      const sql = `ALTER DATABASE ${ident(db)} CHARACTER SET ${m.cs} COLLATE ${m.co}`;
      const ok = await vscode.window.showWarningMessage(
        `Change schema "${db}" on ${nameOf(cfg)}?`,
        { modal: true, detail: `Only tables created later use the new setting. Existing tables stay as they are.\n\n${sql}` },
        'Apply',
      );
      if (ok !== 'Apply') return;
      const { driver } = await host.open(target.connectionId);
      const error = await runConfirmed(driver, db, sql);
      if (error) return void view.postMessage({ type: 'result', error });
      vscode.window.showInformationMessage(`Schema "${db}" was changed.`);
      await load();
    } catch (e) {
      void view.postMessage({ type: 'result', error: message(e) });
    } finally {
      busy = false;
    }
  });
  view.html = page('schema editor', SCHEMA_HTML, SCHEMA_JS, { schema: db, conn: nameOf(cfg) }, cfg.production);
}

/** Safe inside a script element: "<" could otherwise close it. */
const json = (v: unknown) => JSON.stringify(v).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

/** a red line at the top, which changes nothing in the layout */
export const PRODUCTION_CSS = `body::before { content: ''; position: fixed; inset: 0 0 auto 0; height: 4px; background: var(--vscode-errorForeground, red); z-index: 10; }`;

export function page(title: string, body: string, script: string, data: unknown, production = false): string {
  const nonce = crypto.randomBytes(16).toString('hex');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>${title}</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>${CSS}${WIDTHS_CSS}${production ? PRODUCTION_CSS : ''}</style></head><body>${body}
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const DATA = ${json(data)};
const $ = (id) => document.getElementById(id);
const el = (tag, props, ...kids) => { const e = Object.assign(document.createElement(tag), props || {}); e.append(...kids); return e; };
const fillCharsets = (cs, co, sets, csNow, coNow, empty) => {
  const names = Object.keys(sets); if (csNow && !names.includes(csNow)) names.unshift(csNow);
  cs.replaceChildren(...(empty ? [el('option', { value: '', textContent: empty })] : []), ...names.map((n) => el('option', { value: n, textContent: n })));
  cs.value = csNow;
  const list = [...(sets[csNow] || [])]; if (coNow && !list.includes(coNow)) list.unshift(coNow);
  co.replaceChildren(...(empty ? [el('option', { value: '', textContent: empty })] : []), ...list.map((n) => el('option', { value: n, textContent: n })));
  co.value = coNow;
};
${script}
${WIDTHS_JS}
</script></body></html>`;
}

const CSS = `
  body { font-family: var(--vscode-font-family); font-size: 13px; color: var(--vscode-foreground); padding: 0 16px 16px; }
  header { display: flex; align-items: center; gap: 12px; padding: 14px 0 10px; }
  header > div:first-child { margin-right: auto; min-width: 0; }
  h1 { font-size: 20px; font-weight: 600; margin: 2px 0 0; overflow-wrap: anywhere; }
  h2 { font-size: 13px; margin: 18px 0 8px; }
  .sub { opacity: .7; font-size: 12px; }
  nav { display: flex; flex-wrap: wrap; border-bottom: 1px solid var(--vscode-panel-border); margin-bottom: 14px; }
  nav button { background: none; color: var(--vscode-foreground); border: 0; border-bottom: 2px solid transparent; border-radius: 0; padding: 7px 12px; opacity: .75; }
  nav button[aria-selected=true] { border-bottom-color: var(--vscode-focusBorder); opacity: 1; font-weight: 600; }
  button { font: inherit; border: 1px solid var(--vscode-button-border, transparent); border-radius: 3px; padding: 4px 12px; cursor: pointer;
    background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  button:disabled { opacity: .45; cursor: default; }
  :focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  input:not([type=checkbox]):not([type=radio]), select, textarea { font: inherit; box-sizing: border-box; width: 100%; padding: 4px 6px; border-radius: 2px;
    color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); }
  input[type=checkbox], input[type=radio] { accent-color: var(--vscode-button-background); margin: 0; }
  :disabled { opacity: .5; }
  .grid { overflow: auto; max-height: calc(100vh - 170px); border: 1px solid var(--vscode-panel-border); }
  table { border-collapse: collapse; }
  .grid td, .grid th { padding: 4px 8px; text-align: left; border: 1px solid var(--vscode-panel-border); white-space: pre; max-width: 420px; overflow: hidden; text-overflow: ellipsis; font-size: 12px; }
  .grid td { font-family: var(--vscode-editor-font-family); }
  .grid th { position: sticky; top: 0; z-index: 1; background: var(--vscode-editorGroupHeader-tabsBackground, var(--vscode-editor-background)); }
  .grid td.open { white-space: pre-wrap; max-width: 700px; }
  .null { opacity: .45; font-style: italic; }
  dl { display: grid; grid-template-columns: max-content 1fr; gap: 10px 28px; margin: 0; }
  dt { opacity: .75; } dd { margin: 0; font-weight: 600; overflow-wrap: anywhere; }
  pre { font-family: var(--vscode-editor-font-family); font-size: 12px; white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; padding: 10px; background: var(--vscode-textCodeBlock-background); border-radius: 3px; }
  .note { opacity: .7; margin: 0 0 8px; }
  .error { white-space: pre-wrap; color: var(--vscode-errorForeground); background: var(--vscode-inputValidation-errorBackground); padding: 8px 10px; border-radius: 3px; margin: 10px 0; }
  [hidden] { display: none !important; }`;

const INSPECTOR_JS = `
const cache = {}; let active = DATA.tabs[0];
$('conn').textContent = DATA.conn; $('title').textContent = DATA.title;
const draw = () => {
  for (const b of $('tabs').children) { const on = b.textContent === active; b.setAttribute('aria-selected', on); b.tabIndex = on ? 0 : -1; }
  const r = cache[active], body = $('body');
  if (!r || r.wait) return body.replaceChildren(el('p', { className: 'note', textContent: 'Loading…' }));
  if (r.error) return body.replaceChildren(el('div', { className: 'error', textContent: r.error }));
  const d = r.data;
  if (d.kind === 'info') {
    const dl = el('dl'); for (const [k, v] of d.pairs) dl.append(el('dt', { textContent: k }), el('dd', { textContent: v }));
    return body.replaceChildren(dl);
  }
  if (d.kind === 'text') {
    const copy = el('button', { textContent: 'Copy', onclick: () => navigator.clipboard.writeText(d.text).then(() => { copy.textContent = 'Copied'; }) });
    return body.replaceChildren(el('p', {}, copy), el('pre', { textContent: d.text }));
  }
  if (!d.rows.length) return body.replaceChildren(el('p', { className: 'note', textContent: 'Nothing here.' }));
  const filter = el('input', { type: 'search', placeholder: 'Filter', ariaLabel: 'Filter rows' }); filter.style.maxWidth = '260px';
  const count = el('span', { className: 'note' }), tbody = el('tbody');
  const rows = d.rows.map((row) => el('tr', {}, ...row.map((v) => v === null ? el('td', {}, el('span', { className: 'null', textContent: 'NULL' })) : el('td', { textContent: v }))));
  tbody.append(...rows);
  tbody.onclick = (e) => { const td = e.target.closest('td'); if (td && !String(getSelection())) td.classList.toggle('open'); };
  const tell = (n) => { count.textContent = '  ' + n + ' row(s)' + (d.cut ? ' (only the first ' + d.rows.length + ' are shown)' : ''); };
  filter.oninput = () => { const q = filter.value.toLowerCase(); let n = 0; rows.forEach((tr, i) => { const hit = d.rows[i].some((v) => v !== null && v.toLowerCase().includes(q)); tr.hidden = !hit; n += hit; }); tell(n); };
  tell(rows.length);
  body.replaceChildren(el('p', {}, filter, count), el('div', { className: 'grid' }, el('table', {}, el('thead', {}, el('tr', {}, ...d.columns.map((c) => el('th', { textContent: c })))), tbody)));
};
const show = (tab, again) => {
  active = tab;
  if (again || !cache[tab] || cache[tab].error) { cache[tab] = { wait: true }; vscode.postMessage({ type: 'tab', tab }); }
  draw();
};
for (const t of DATA.tabs) { const b = el('button', { textContent: t, onclick: () => show(t) }); b.setAttribute('role', 'tab'); $('tabs').append(b); }
$('tabs').addEventListener('keydown', (e) => {
  const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0; if (!step) return;
  const n = DATA.tabs.length; show(DATA.tabs[(DATA.tabs.indexOf(active) + step + n) % n]); $('tabs').querySelector('[aria-selected=true]').focus();
});
$('reload').onclick = () => { for (const k in cache) if (k !== active) delete cache[k]; show(active, true); };
window.addEventListener('message', (e) => { const m = e.data; if (m.type === 'tab') { cache[m.tab] = m; if (m.tab === active) draw(); } });
show(active);`;

const SCHEMA_HTML = `
<header><div><div class="sub" id="conn"></div><h1>Schema editor</h1></div></header>
<div style="display:grid;grid-template-columns:max-content minmax(200px,340px);gap:12px 16px;align-items:center">
  <label for="name">Schema name</label><input id="name" disabled title="MySQL cannot rename a schema">
  <label for="cs">Character set</label><select id="cs"></select>
  <label for="co">Collation</label><select id="co"></select>
</div>
<p class="note" style="margin-top:14px">New tables use these values unless they set their own. Existing tables do not change.</p>
<div class="error" id="error" hidden></div>
<p><button class="primary" id="apply" disabled>Apply…</button> <button id="revert" disabled>Revert</button></p>`;

const SCHEMA_JS = `
let now = null;
$('conn').textContent = DATA.conn; $('name').value = DATA.schema;
const same = () => { $('apply').disabled = $('revert').disabled = !now || ($('cs').value === now.cs && $('co').value === now.co); };
$('cs').onchange = () => { const cs = $('cs').value; fillCharsets($('cs'), $('co'), now.charsets, cs, (now.charsets[cs] || [''])[0]); same(); };
$('co').onchange = same;
$('apply').onclick = () => { $('error').hidden = true; vscode.postMessage({ type: 'apply', cs: $('cs').value, co: $('co').value }); };
$('revert').onclick = () => { $('error').hidden = true; fillCharsets($('cs'), $('co'), now.charsets, now.cs, now.co); same(); };
window.addEventListener('message', (e) => {
  const m = e.data;
  if (m.type === 'schema') { now = m; fillCharsets($('cs'), $('co'), m.charsets, m.cs, m.co); same(); }
  if (m.type === 'result') { $('error').textContent = m.error; $('error').hidden = false; }
});
vscode.postMessage({ type: 'ready' });`;

const TABLE_HTML = `
<style>
  #cols { width: 100%; }
  #cols td, #cols th { padding: 3px 6px; border: 0; border-bottom: 1px solid var(--vscode-panel-border); max-width: none; overflow: visible; }
  #cols .c { text-align: center; width: 30px; }
  #cols tr.sel td { background: var(--vscode-list-inactiveSelectionBackground); }
  #cols tr.new td:first-child { box-shadow: inset 3px 0 var(--vscode-gitDecoration-addedResourceForeground, green); }
  #cols tr.mod td:first-child { box-shadow: inset 3px 0 var(--vscode-gitDecoration-modifiedResourceForeground, orange); }
  #cols tr.gone td { opacity: .5; text-decoration: line-through; }
  #cols input:not([type=checkbox]) { background: transparent; border-color: transparent; font-family: var(--vscode-editor-font-family); min-width: 110px; }
  #cols input:not([type=checkbox]):focus { background: var(--vscode-input-background); border-color: var(--vscode-focusBorder); }
  #wrap { max-height: 46vh; }
  .top { display: grid; grid-template-columns: max-content minmax(140px, 420px) max-content 1fr; gap: 8px 12px; align-items: center; }
  .opts { display: grid; grid-template-columns: max-content minmax(120px, 1fr) max-content minmax(120px, 1fr); gap: 8px 12px; align-items: center; margin-top: 8px; }
  .detail { display: grid; grid-template-columns: max-content minmax(140px, 1fr) max-content minmax(140px, 1fr); gap: 8px 12px; align-items: center; }
  .checks { display: grid; grid-template-columns: repeat(auto-fill, minmax(130px, 1fr)); gap: 8px; }
  .checks label { display: flex; gap: 6px; align-items: center; }
  .row { display: flex; gap: 8px; margin: 8px 0; align-items: center; flex-wrap: wrap; }
  details { margin: 8px 0; } summary { cursor: pointer; }
  #items td, #items th { padding: 4px 6px; border: 0; border-bottom: 1px solid var(--vscode-panel-border); white-space: normal; max-width: none; overflow: visible; vertical-align: top; }
  /* one block per index or key, so that nothing is out of sight in a narrow editor */
  #itemBox { max-height: none; }
  #items, #items tbody { display: block; width: auto !important; } #items thead { display: none; }
  #items tr { display: flex; flex-wrap: wrap; gap: 4px 10px; align-items: flex-start; padding: 6px; border-bottom: 1px solid var(--vscode-panel-border); }
  #items td { border: 0; width: auto !important; } #items td:nth-child(1) { flex: 0 0 110px; } #items td:nth-child(2) { flex: 0 1 220px; overflow-wrap: anywhere; } #items td:nth-child(3) { flex: 1 1 300px; min-width: 0; }
  #items tr.new { box-shadow: inset 3px 0 var(--vscode-gitDecoration-addedResourceForeground, green); }
  #items tr.gone td:not(:last-child) { opacity: .5; text-decoration: line-through; }
  #items input, #items select { width: auto; max-width: 230px; } #items code { font-size: 12px; overflow-wrap: anywhere; }
  .pick { display: flex; gap: 5px; flex-wrap: wrap; align-items: center; } .pick + .pick { margin-top: 6px; } .pick button { padding: 2px 8px; }
</style>
<header><div><div class="sub" id="conn"></div><h1>Table editor</h1></div>
  <button class="primary" id="apply" disabled>Apply…</button><button id="script" disabled title="Open the SQL in an editor without running it">Open as script</button><button id="revert">Revert</button></header>
<div class="error" id="error" hidden></div>
<p class="note" id="loading">Loading…</p>
<div id="main" hidden>
  <div class="top"><label for="tname">Name</label><input id="tname"><span class="sub" id="where">Schema</span><b id="schema"></b></div>
  <details><summary>Table options</summary><div class="opts">
    <label for="tcs" data-my>Character set</label><select id="tcs" data-my></select><label for="tco" data-my>Collation</label><select id="tco" data-my></select>
    <label for="engine" data-my>Engine</label><select id="engine" data-my></select><label for="tcm">Comment</label><input id="tcm"></div></details>
  <div class="row"><button id="add">Add column</button><button id="del">Delete column</button><button id="up" title="Move up" data-my>↑</button><button id="down" title="Move down" data-my>↓</button></div>
  <div class="grid" id="wrap"><table id="cols"><thead><tr><th>Column</th><th>Datatype</th>
    <th class="c" title="Primary key">PK</th><th class="c" title="Not null">NN</th><th class="c" title="Unique">UQ</th><th class="c" title="Binary: compare text byte by byte" data-my>B</th>
    <th class="c" title="Unsigned" data-my>UN</th><th class="c" title="Zero fill" data-my>ZF</th><th class="c" title="Auto increment (identity)">AI</th><th class="c" title="Generated" data-my>G</th>
    <th>Default / Expression</th></tr></thead><tbody id="rows"></tbody></table></div>
  <datalist id="types"></datalist>
  <div id="detail"><h2 id="dtitle"></h2><div class="error" id="locked" hidden></div>
    <div class="detail">
      <label for="dname">Column name</label><input id="dname"><label for="dtype">Datatype</label><input id="dtype" list="types">
      <label for="dcs" data-my>Character set</label><select id="dcs" data-my></select><label for="dco" data-my>Collation</label><select id="dco" data-my></select>
      <label for="ddef">Default</label><input id="ddef"><span data-my>Storage</span><div class="checks" data-my><label><input type="radio" name="gen" id="gv"> Virtual</label><label><input type="radio" name="gen" id="gs"> Stored</label></div>
      <label for="dcm">Comment</label><textarea id="dcm" rows="3"></textarea><span></span>
      <div class="checks"><label><input type="checkbox" data-f="pk"> Primary key</label><label><input type="checkbox" data-f="nn"> Not null</label><label><input type="checkbox" data-f="uq"> Unique</label>
        <label data-my><input type="checkbox" data-f="bin"> Binary</label><label data-my><input type="checkbox" data-f="unsigned"> Unsigned</label><label data-my><input type="checkbox" data-f="zerofill"> Zero fill</label>
        <label><input type="checkbox" data-f="ai"> Auto increment</label><label data-my><input type="checkbox" data-f="gen"> Generated</label></div>
    </div></div>
  <h2>Indexes and foreign keys</h2>
  <div class="row"><button id="addIndex">Add index</button><button id="addKey">Add foreign key</button><span class="note" style="margin:0">A unique index of one column is the UQ box of that column.</span></div>
  <div class="grid" id="itemBox"><table id="items"><thead><tr><th>Kind</th><th>Name</th><th>Definition</th><th></th></tr></thead><tbody id="itemRows"></tbody></table></div>
  <h2>SQL to run</h2><pre id="sql">No changes.</pre>
</div>`;

const TABLE_JS = `
let orig = null, model = null, sets = {}, sel = 0, busy = false, seq = 0, timer, ready = false;
let items = [], refs = []; const refCols = {}; // new items hold the columns themselves, so a new name is followed
const gone = new Set(); // deleted columns stay visible, crossed out, until Apply
const clone = (x) => JSON.parse(JSON.stringify(x));
$('conn').textContent = DATA.conn; $('schema').textContent = DATA.schema;
if (DATA.pg) { for (const x of document.querySelectorAll('[data-my]')) x.hidden = true; $('where').textContent = 'Database'; }
const PG_TYPES = ['integer','bigint','smallint','numeric(10,2)','real','double precision','boolean','text','varchar(45)','varchar(255)','char(36)','uuid','date','time','timestamp','timestamptz','interval','json','jsonb','bytea','inet','text[]','integer[]'];
for (const t of DATA.pg ? PG_TYPES : ['INT','BIGINT','SMALLINT','TINYINT','TINYINT(1)','MEDIUMINT','DECIMAL(10,2)','FLOAT','DOUBLE','BIT(1)','CHAR(36)','VARCHAR(45)','VARCHAR(100)','VARCHAR(255)','TINYTEXT','TEXT','MEDIUMTEXT','LONGTEXT','JSON','DATE','DATETIME','DATETIME(6)','TIMESTAMP','TIME','YEAR','BINARY(16)','VARBINARY(255)','BLOB','MEDIUMBLOB','LONGBLOB',"ENUM('a','b')","SET('a','b')"]) $('types').append(el('option', { value: t }));
const isText = (c) => /^\\s*(char|varchar|tinytext|text|mediumtext|longtext|enum|set)\\b/i.test(c.type);
const isNum = (c) => DATA.pg ? /^\\s*(smallint|integer|int|bigint|int[248])\\s*$/i.test(c.type) : /^\\s*(tinyint|smallint|mediumint|int|integer|bigint|decimal|dec|numeric|fixed|float|double|real)\\b/i.test(c.type);
const FLAGS = DATA.pg ? ['pk', 'nn', 'uq', 'ai'] : ['pk', 'nn', 'uq', 'bin', 'unsigned', 'zerofill', 'ai', 'gen'];
const charsetOf = (c) => c.charset || model.charset;
const get = (c, f) => f === 'bin' ? isText(c) && /_bin$/.test(c.collation) : f === 'gen' ? !!c.generated : !!c[f];
const can = (c, f) => {
  if (busy || gone.has(c)) return false;
  if (f === 'uq') return true;
  if (c.locked) return false;
  if (f === 'unsigned' || f === 'zerofill' || f === 'ai') return isNum(c) && !(f === 'ai' && c.generated);
  if (f === 'bin') return isText(c) && (get(c, f) || !!(sets[charsetOf(c)] || []).includes(charsetOf(c) + '_bin'));
  if (f === 'nn') return !c.pk && !(DATA.pg && c.ai);
  if (f === 'gen') return !c.ai;
  return true;
};
const set = (c, f, on) => {
  if (f === 'bin') {
    if (on) { c.charset = charsetOf(c); c.collation = c.charset + '_bin'; }
    else c.collation = (sets[charsetOf(c)] || [''])[0];
  } else if (f === 'gen') { c.generated = on ? 'VIRTUAL' : ''; if (!on) c.def = ''; }
  else c[f] = on;
  if (f === 'pk' && on) { c.nn = true; if (/^null$/i.test(c.def.trim())) c.def = ''; }
  if (f === 'nn' && on && /^null$/i.test(c.def.trim())) c.def = '';
  if (f === 'ai' && on) { c.def = ''; if (DATA.pg) c.nn = true; }
  if (f === 'zerofill' && on) c.unsigned = true;
};
const want = () => ({ ...model, columns: model.columns.filter((c) => !gone.has(c)), items: items.filter((x) => !x.gone).map((x) => x.orig !== undefined ? { orig: x.orig }
  : { name: x.name, kind: x.kind, columns: x.columns.map((c) => c.name), ref: x.ref, refColumns: x.refColumns, onDelete: x.onDelete, onUpdate: x.onUpdate }) });
const ask = () => { clearTimeout(timer); ready = false; buttons(); timer = setTimeout(() => vscode.postMessage({ type: 'preview', id: ++seq, model: want() }), 200); };
const buttons = () => {
  $('apply').disabled = $('script').disabled = busy || !ready; $('revert').disabled = busy;
  const c = model && model.columns[sel];
  $('del').disabled = busy || !c; $('del').textContent = c && gone.has(c) ? 'Keep column' : 'Delete column';
  $('add').disabled = busy; $('up').disabled = busy || !c || sel === 0; $('down').disabled = busy || !c || sel === model.columns.length - 1;
};
const mark = (tr, c) => {
  const o = c.orig !== undefined && orig.columns.find((x) => x.orig === c.orig);
  tr.className = (c === model.columns[sel] ? 'sel ' : '') + (gone.has(c) ? 'gone' : !o ? 'new' : JSON.stringify(o) !== JSON.stringify(c) ? 'mod' : '');
};
// after a field changed: refresh the other places that show it, without rebuilding the field being typed in
const sync = () => {
  [...$('rows').children].forEach((tr, i) => {
    const c = model.columns[i]; mark(tr, c);
    for (const x of tr.querySelectorAll('input')) {
      const f = x.dataset.f;
      if (x.type === 'checkbox') { x.checked = get(c, f); x.disabled = !can(c, f); }
      else { if (x !== document.activeElement) x.value = c[f]; x.disabled = busy || gone.has(c) || !!c.locked; }
    }
  });
  detail(); buttons(); drawItems();
};
const detail = () => {
  const c = model.columns[sel]; $('detail').hidden = !c; if (!c) return;
  const off = busy || gone.has(c) || !!c.locked;
  $('dtitle').textContent = 'Column details: ' + (c.name || '(no name)');
  $('locked').hidden = !c.locked; $('locked').textContent = c.locked ? 'This column cannot be changed here. ' + c.locked : '';
  for (const [id, f] of [['dname', 'name'], ['dtype', 'type'], ['ddef', 'def'], ['dcm', 'comment']]) { if ($(id) !== document.activeElement) $(id).value = c[f]; $(id).disabled = off || (f === 'def' && c.ai); }
  fillCharsets($('dcs'), $('dco'), sets, isText(c) ? c.charset : '', isText(c) ? c.collation : '', 'Table default');
  $('dcs').disabled = $('dco').disabled = off || !isText(c);
  for (const x of document.querySelectorAll('#detail [data-f]')) { x.checked = get(c, x.dataset.f); x.disabled = !can(c, x.dataset.f); }
  $('gv').checked = c.generated === 'VIRTUAL'; $('gs').checked = c.generated === 'STORED'; $('gv').disabled = $('gs').disabled = off || !c.generated;
};
const rebuild = () => {
  $('rows').replaceChildren(...model.columns.map((c, i) => {
    const text = (f, list) => { const x = el('input', { value: c[f], ariaLabel: f + ' of column ' + (i + 1) }); x.dataset.f = f; if (list) x.setAttribute('list', 'types'); return el('td', {}, x); };
    const tr = el('tr', {}, text('name'), text('type', true), ...FLAGS.map((f) => { const x = el('input', { type: 'checkbox', ariaLabel: f + ' of column ' + (i + 1) }); x.dataset.f = f; return el('td', { className: 'c' }, x); }), text('def'));
    const pick = () => { if (sel !== i) { sel = i; sync(); } };
    tr.addEventListener('focusin', pick); tr.addEventListener('mousedown', pick);
    tr.addEventListener('input', (e) => { const x = e.target; if (x.type === 'checkbox') set(c, x.dataset.f, x.checked); else c[x.dataset.f] = x.value; sync(); ask(); });
    return tr;
  }));
  sync();
};
const KINDS = { index: 'Index', unique: 'Unique', fulltext: 'Full text', spatial: 'Spatial', fk: 'Foreign key', check: 'Check', exclude: 'Exclude' };
const drawItems = () => {
  if ($('itemRows').contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return;
  const choose = (list, label, pick) => { const s = el('select', { ariaLabel: label, disabled: busy }, el('option', { value: '', textContent: label }), ...list.map((o) => el('option', { value: o.id, textContent: o.label }))); s.onchange = () => { pick(s.value); drawItems(); ask(); }; return s; };
  const chips = (list, name, options, add) => el('div', { className: 'pick' }, ...list.map((c, i) => el('button', { textContent: name(c) + ' ✕', title: 'Take it out', disabled: busy, onclick: () => { list.splice(i, 1); drawItems(); ask(); } })), choose(options, list.length ? 'Add column…' : 'Choose column…', add));
  const columns = (x) => { const free = model.columns.filter((c) => !gone.has(c) && !x.columns.includes(c)); return chips(x.columns, (c) => c.name, free.map((c, i) => ({ id: String(i), label: c.name })), (v) => { if (v !== '') x.columns.push(free[Number(v)]); }); };
  $('itemRows').replaceChildren(...items.map((x) => {
    if (x.orig !== undefined) return el('tr', { className: x.gone ? 'gone' : '' }, el('td', { textContent: KINDS[x.kind] }), el('td', { textContent: x.name }), el('td', {}, el('code', { textContent: x.def })),
      el('td', {}, el('button', { textContent: x.gone ? 'Keep' : 'Delete', disabled: busy, onclick: () => { x.gone = !x.gone; drawItems(); ask(); } })));
    const name = el('input', { value: x.name, placeholder: 'Name (automatic)', ariaLabel: 'Name', disabled: busy }); name.oninput = () => { x.name = name.value; ask(); };
    const body = el('td', {}, columns(x));
    let kind = KINDS.fk;
    if (x.kind === 'fk') {
      const to = choose(refs, 'Refers to table…', (v) => { x.ref = v; x.refColumns = []; if (v && !refCols[v]) vscode.postMessage({ type: 'refcols', table: v }); else if (v) first(x); }); to.value = x.ref;
      const there = (refCols[x.ref] || []).filter((c) => !x.refColumns.includes(c.name));
      const act = (f, label) => { const s = choose(['CASCADE', 'SET NULL', 'RESTRICT', 'NO ACTION', ...(DATA.pg ? ['SET DEFAULT'] : [])].map((a) => ({ id: a, label: label + ' ' + a })), label + ' (default)', (v) => { x[f] = v; }); s.value = x[f]; return s; };
      body.append(el('div', { className: 'pick' }, '→ ', to), ...(x.ref ? [chips(x.refColumns, (c) => c, there.map((c) => ({ id: c.name, label: c.name })), (v) => { if (v) x.refColumns.push(v); })] : []), el('div', { className: 'pick' }, act('onDelete', 'ON DELETE'), act('onUpdate', 'ON UPDATE')));
    } else { kind = el('select', { ariaLabel: 'Kind', disabled: busy }, ...(DATA.pg ? ['index', 'unique'] : ['index', 'unique', 'fulltext', 'spatial']).map((k) => el('option', { value: k, textContent: KINDS[k] }))); kind.value = x.kind; kind.onchange = () => { x.kind = kind.value; ask(); }; }
    return el('tr', { className: 'new' }, el('td', {}, kind), el('td', {}, name), body, el('td', {}, el('button', { textContent: 'Remove', disabled: busy, onclick: () => { items.splice(items.indexOf(x), 1); drawItems(); ask(); } })));
  }));
  $('itemBox').hidden = !items.length; $('addIndex').disabled = $('addKey').disabled = busy;
};
// most foreign keys point to the primary key
const first = (x) => { if (!x.refColumns.length) x.refColumns = (refCols[x.ref] || []).filter((c) => c.pk).map((c) => c.name); };
const addItem = (kind) => { const c = model.columns[sel]; items.push({ name: '', kind, columns: c && !gone.has(c) ? [c] : [], ref: '', refColumns: [], onDelete: '', onUpdate: '' }); drawItems(); $('itemRows').lastChild.scrollIntoView({ block: 'nearest' }); ask(); };
$('addIndex').onclick = () => addItem('index'); $('addKey').onclick = () => addItem('fk');
const tableOptions = () => {
  $('tname').value = model.name; $('tcm').value = model.comment; fillCharsets($('tcs'), $('tco'), sets, model.charset, model.collation); $('engine').value = model.engine;
};
for (const [id, f] of [['dname', 'name'], ['dtype', 'type'], ['ddef', 'def'], ['dcm', 'comment']]) $(id).oninput = () => { model.columns[sel][f] = $(id).value; sync(); ask(); };
for (const x of document.querySelectorAll('#detail [data-f]')) x.onchange = () => { set(model.columns[sel], x.dataset.f, x.checked); sync(); ask(); };
$('dcs').onchange = () => { const c = model.columns[sel]; c.charset = $('dcs').value; c.collation = c.charset ? (sets[c.charset] || [''])[0] : ''; sync(); ask(); };
$('dco').onchange = () => { const c = model.columns[sel]; c.collation = $('dco').value; sync(); ask(); };
$('gv').onchange = $('gs').onchange = () => { model.columns[sel].generated = $('gs').checked ? 'STORED' : 'VIRTUAL'; sync(); ask(); };
$('tname').oninput = () => { model.name = $('tname').value; ask(); };
$('tcm').oninput = () => { model.comment = $('tcm').value; ask(); };
$('engine').onchange = () => { model.engine = $('engine').value; ask(); };
$('tcs').onchange = () => { model.charset = $('tcs').value; model.collation = (sets[model.charset] || [''])[0]; tableOptions(); ask(); };
$('tco').onchange = () => { model.collation = $('tco').value; ask(); };
$('add').onclick = () => {
  const names = new Set(model.columns.map((c) => c.name.toLowerCase())); let n = 1; while (names.has('new_column' + n)) n++;
  const at = model.columns.length ? sel + 1 : 0;
  model.columns.splice(at, 0, { name: 'new_column' + n, type: 'VARCHAR(45)', pk: false, nn: false, uq: false, unsigned: false, zerofill: false, ai: false, generated: '', def: '', charset: '', collation: '', comment: '', invisible: false });
  sel = at; rebuild(); const x = $('rows').children[at].querySelector('input'); x.focus(); x.select(); ask();
};
$('del').onclick = () => {
  const c = model.columns[sel];
  for (const x of items) if (x.orig === undefined) x.columns = x.columns.filter((y) => y !== c);
  if (c.orig === undefined) { model.columns.splice(sel, 1); sel = Math.max(0, sel - 1); rebuild(); }
  else { gone.has(c) ? gone.delete(c) : gone.add(c); sync(); }
  ask();
};
const move = (d) => { const [c] = model.columns.splice(sel, 1); sel += d; model.columns.splice(sel, 0, c); rebuild(); $('rows').children[sel].scrollIntoView({ block: 'nearest' }); ask(); };
$('up').onclick = () => move(-1); $('down').onclick = () => move(1);
const fail = (text) => { $('error').textContent = text || ''; $('error').hidden = !text; };
const send = (type) => { fail(); vscode.postMessage({ type, id: ++seq, model: want() }); };
$('apply').onclick = () => send('apply'); $('script').onclick = () => send('script');
$('revert').onclick = () => { fail(); vscode.postMessage({ type: 'reload' }); };
window.addEventListener('message', (e) => {
  const m = e.data;
  if (m.type === 'table') {
    orig = m.model; model = clone(m.model); items = model.items || []; refs = m.refs; for (const k in refCols) delete refCols[k]; sets = m.charsets; gone.clear(); sel = Math.min(sel, model.columns.length - 1); ready = false; clearTimeout(timer); seq++;
    const engines = m.engines.includes(model.engine) ? m.engines : [model.engine, ...m.engines];
    $('engine').replaceChildren(...engines.map((n) => el('option', { value: n, textContent: n })));
    $('loading').hidden = true; $('main').hidden = false; fail(); tableOptions(); rebuild(); $('sql').textContent = 'No changes.';
  } else if (m.type === 'failed') { $('loading').hidden = true; $('main').hidden = true; model = null; buttons(); fail(m.text); }
  else if (m.type === 'plan' && m.id === seq) { ready = !!m.sql; $('sql').textContent = m.error || m.sql || 'No changes.'; $('sql').style.color = m.error ? 'var(--vscode-errorForeground)' : ''; buttons(); }
  else if (m.type === 'result') { fail(m.error); $('error').scrollIntoView({ block: 'nearest' }); }
  else if (m.type === 'refcols') { refCols[m.table] = m.columns; for (const x of items) if (x.orig === undefined && x.ref === m.table) first(x); drawItems(); ask(); }
  else if (m.type === 'busy') { busy = m.on; if (model) sync(); }
});
vscode.postMessage({ type: 'ready' });`;
