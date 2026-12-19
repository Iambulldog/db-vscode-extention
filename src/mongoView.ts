import { once } from 'events';
import * as fs from 'fs';
import type { Collection, Document } from 'mongodb';
import * as vscode from 'vscode';
import { actionLog } from './actionLog';
import { TYPED, analyze, docText, parseDocuments, parseObject, parsePipeline, parseUpdate, saveDocument, toNode } from './mongoDocs';
import { SUGGEST_CSS, suggestScript } from './resultView';
import { Host, openPanel, page } from './structureView';
import { ConnectionConfig, nameOf } from './types';

const TABS = ['Documents', 'Aggregation', 'Schema', 'Indexes', 'Validation'];
const pages = new Map<string, (tab: string) => void>();
const AGG_ROWS = 200;
const LIMITS = [10, 25, 50, 100];

/** Documents of one collection, with aggregation, schema, indexes and validation. */
export function openMongoBrowser(host: Host, cfg: ConnectionConfig, db: string, name: string, tab = 'Documents') {
  const id = JSON.stringify([cfg.id, db, name]);
  const panel = openPanel('mongo', { connectionId: cfg.id, database: db, table: name }, name, 'table');
  if (!panel) return void pages.get(id)?.(tab);
  const view = panel.webview;
  const where = `${nameOf(cfg)} / ${db}.${name}`;
  pages.set(id, (t) => void view.postMessage({ type: 'tab', tab: t }));
  panel.onDidDispose(() => pages.delete(id));

  /** documents on the page; the page names them by number, so an _id never travels through it */
  let docs: Document[] = [];
  let set = 0;

  const open = async () => {
    const { driver } = await host.open(cfg.id);
    if (!driver.mongoDb) throw new Error('This is not a MongoDB connection.');
    const d = await driver.mongoDb(db);
    return { d, col: d.collection(name) as Collection };
  };
  const str = (v: unknown) => {
    if (typeof v !== 'string' || v.length > 20_000_000) throw new Error('The page sent an unexpected value.');
    return v;
  };
  const doc = (a: Args) => {
    const x = a.set === set ? docs[Number(a.index)] : undefined;
    if (!x) throw new Error('The list changed. Refresh and try again.');
    return x;
  };
  const confirm = async (text: string, detail: string, button: string) => (await vscode.window.showWarningMessage(text, { modal: true, detail }, button)) === button;
  const show = (list: Document[]) => list.map((x) => {
    const text = docText(x);
    return { node: toNode(x), text: text.length > 100_000 ? text.slice(0, 100_000) + '\n… open Edit to see everything' : text };
  });
  const about = (x: Document) => (toNode(x._id).text ?? '').slice(0, 200);
  const query = (a: Args) => ({
    filter: parseObject(str(a.filter), 'filter'),
    project: parseObject(str(a.project), 'projection'),
    sort: parseObject(str(a.sort), 'sort'),
  });
  /** filters may hold private values, so the log says only that there was one */
  const brief = (filter: Document) => (Object.keys(filter).length ? `filter on ${Object.keys(filter).join(', ')}` : 'no filter');

  type Args = Record<string, unknown>;
  type Log = (action: string, result: string) => void;
  const ops: Record<string, (a: Args, log: Log) => Promise<unknown>> = {
    find: async (a, log) => {
      const q = query(a);
      const limit = LIMITS.includes(Number(a.limit)) ? Number(a.limit) : 25;
      const skip = Math.max(0, Math.floor(Number(a.skip)) || 0);
      const { col } = await open();
      const all = !Object.keys(q.filter).length;
      const [list, total] = await Promise.all([
        col.find(q.filter, { ...TYPED, projection: q.project, sort: q.sort as never, skip, limit, maxTimeMS: 60_000 }).toArray(),
        // counting can be slow on a large collection; without an answer in time the page shows no total
        (all ? col.estimatedDocumentCount({ maxTimeMS: 5000 }) : col.countDocuments(q.filter, { maxTimeMS: 5000 })).catch(() => null),
      ]);
      docs = list;
      set++;
      log(`Find in ${name} (${brief(q.filter)})`, `${list.length} document(s)`);
      // a document that shows only some fields must not be saved or cloned as if it were complete
      return { set, skip, limit, total, docs: show(list), partial: Object.keys(q.project).length > 0 };
    },
    text: async (a) => docText(doc(a)),
    save: async (a, log) => {
      const was = doc(a);
      const { col } = await open();
      const changed = await saveDocument(col, was, parseObject(str(a.text), 'document'));
      if (changed) log(`Save document ${about(was)} in ${name}`, '1 document updated');
      return changed;
    },
    insert: async (a, log) => {
      const list = parseDocuments(str(a.text));
      const { col } = await open();
      const r = await col.insertMany(list);
      log(`Insert into ${name}`, `${r.insertedCount} document(s) inserted`);
      host.changed(cfg.id);
      return r.insertedCount;
    },
    import: async (_a, log) => {
      const uri = (await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: 'Import', filters: { JSON: ['json'] } }))?.[0];
      if (!uri) return false;
      if ((await fs.promises.stat(uri.fsPath)).size > 100 * 1024 * 1024) throw new Error('The file is larger than 100 MB. Split it first.');
      const list = parseDocuments((await fs.promises.readFile(uri.fsPath, 'utf8')).replace(/^\ufeff/, ''));
      if (!(await confirm(`Import ${list.length} document(s) into "${name}"?`, `${where}\n\nIf one fails, for example because its _id already exists, the ones before it stay imported.`, 'Import'))) return false;
      const { col } = await open();
      let n = 0;
      try {
        for (; n < list.length; n += 1000) await col.insertMany(list.slice(n, n + 1000));
      } catch (e) {
        throw new Error(`${n + ((e as { insertedCount?: number }).insertedCount ?? 0)} of ${list.length} document(s) were imported before the problem: ${(e as Error).message}`);
      }
      log(`Import into ${name}`, `${list.length} document(s) inserted`);
      void vscode.window.showInformationMessage(`${list.length} document(s) imported into "${name}".`);
      return true;
    },
    remove: async (a, log) => {
      const x = doc(a);
      if (!(await confirm(`Delete this document from "${name}"?`, `${where}\n\n_id: ${about(x)}\n\nThis cannot be undone.`, 'Delete'))) return false;
      const { col } = await open();
      const r = await col.deleteOne({ _id: x._id });
      if (!r.deletedCount) throw new Error('This document was already deleted.');
      log(`Delete document ${about(x)} from ${name}`, '1 document deleted');
      return true;
    },
    removeMany: async (a, log) => {
      const { filter } = query(a);
      const { col } = await open();
      const n = await col.countDocuments(filter, { maxTimeMS: 60_000 });
      if (!n) throw new Error('No document matches this filter.');
      const all = !Object.keys(filter).length;
      if (!(await confirm(`Delete ${all ? `ALL ${n}` : n} document(s) from "${name}"?`, `${where}\n\nFilter: ${str(a.filter).trim().slice(0, 1000) || '(none: every document)'}\n\nThis cannot be undone.`, 'Delete'))) return false;
      const r = await col.deleteMany(filter);
      log(`Delete many from ${name} (${brief(filter)})`, `${r.deletedCount} document(s) deleted`);
      void vscode.window.showInformationMessage(`${r.deletedCount} document(s) deleted from "${name}".`);
      return true;
    },
    updateMany: async (a, log) => {
      const { filter } = query(a);
      const update = parseUpdate(str(a.update));
      const { col } = await open();
      const n = await col.countDocuments(filter, { maxTimeMS: 60_000 });
      if (!n) throw new Error('No document matches this filter.');
      if (!(await confirm(`Update ${Object.keys(filter).length ? n : `ALL ${n}`} document(s) in "${name}"?`, `${where}\n\nFilter: ${str(a.filter).trim().slice(0, 1000) || '(none: every document)'}\nUpdate: ${str(a.update).trim().slice(0, 2000)}\n\nThis cannot be undone.`, 'Update'))) return false;
      const r = await col.updateMany(filter, update);
      log(`Update many in ${name} (${brief(filter)})`, `${r.modifiedCount} document(s) changed`);
      void vscode.window.showInformationMessage(`${r.modifiedCount} document(s) changed in "${name}".`);
      return true;
    },
    export: async (a, log) => {
      const q = query(a);
      const uri = await vscode.window.showSaveDialog({ saveLabel: 'Export', filters: { JSON: ['json'] }, defaultUri: vscode.Uri.file(`${name.replace(/[^\w.-]/g, '_')}.json`) });
      if (!uri) return false;
      const { col } = await open();
      const cursor = col.find(q.filter, { ...TYPED, projection: q.project, sort: q.sort as never });
      const out = fs.createWriteStream(uri.fsPath, { encoding: 'utf8' });
      let failed: Error | undefined;
      out.on('error', (e) => (failed = e));
      let n = 0;
      try {
        await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `Exporting ${name}…` }, async () => {
          out.write('[');
          for await (const x of cursor) {
            if (failed) throw failed;
            if (!out.write((n++ ? ',\n' : '\n') + JSON.stringify(JSON.parse(docText(x)))) && !failed) await once(out, 'drain');
          }
          out.end('\n]\n');
          await once(out, 'close');
          if (failed) throw failed;
        });
      } catch (e) {
        out.destroy();
        throw new Error(`The export stopped after ${n} document(s), so the file is not complete: ${(e as Error).message}`);
      }
      log(`Export ${name} (${brief(q.filter)})`, `${n} document(s) written`);
      void vscode.window.showInformationMessage(`${n} document(s) exported.`);
      return true;
    },
    explain: async (a) => {
      const q = query(a);
      const { col } = await open();
      const r = (await col.find(q.filter, { projection: q.project, sort: q.sort as never, maxTimeMS: 60_000 }).explain('executionStats')) as Document;
      const s = r.executionStats ?? {};
      const stages: string[] = [];
      const walk = (p?: Document) => {
        if (!p) return;
        stages.push(p.indexName ? `${p.stage} (${p.indexName})` : String(p.stage));
        walk(p.inputStage);
        for (const x of p.inputStages ?? []) walk(x);
      };
      walk(r.queryPlanner?.winningPlan?.queryPlan ?? r.queryPlanner?.winningPlan);
      return { pairs: [['Plan', stages.join(' ← ') || '-'], ['Documents returned', String(s.nReturned ?? '-')], ['Documents read', String(s.totalDocsExamined ?? '-')], ['Index keys read', String(s.totalKeysExamined ?? '-')], ['Time', `${s.executionTimeMillis ?? '-'} ms`]] };
    },
    aggregate: async (a, log) => {
      const p = parsePipeline(str(a.text));
      if (p.writes && !(await confirm('This pipeline writes to a collection. Run it?', `${where}\n\n$out replaces the target collection, $merge changes documents in it. This cannot be undone.`, 'Run'))) return false;
      const { col } = await open();
      const cursor = col.aggregate(p.writes ? p.stages : [...p.stages, { $limit: AGG_ROWS }], { ...TYPED, ...(p.writes ? {} : { maxTimeMS: 60_000 }) });
      const list = await cursor.toArray();
      log(`Aggregate ${name}: ${p.stages.map((s) => Object.keys(s)[0]).join(' → ') || 'no stages'}`, p.writes ? 'Done' : `${list.length} document(s)`);
      if (p.writes) host.changed(cfg.id);
      return { docs: show(list), cut: list.length === AGG_ROWS && !p.writes, writes: p.writes };
    },
    schema: async (a, log) => {
      const { col } = await open();
      const size = a.quick ? 50 : 1000;
      const list = a.quick ? await col.find({}, { ...TYPED, limit: size, maxTimeMS: 10_000 }).toArray() : await col.aggregate([{ $sample: { size } }], { ...TYPED, maxTimeMS: 60_000 }).toArray();
      if (!a.quick) log(`Analyze schema of ${name}`, `${list.length} document(s) read`);
      return { read: list.length, fields: analyze(list) };
    },
    indexes: async () => {
      const { col } = await open();
      const [list, use, size] = await Promise.all([
        col.listIndexes().toArray(),
        col.aggregate([{ $indexStats: {} }]).toArray().catch(() => [] as Document[]),
        col.aggregate([{ $collStats: { storageStats: {} } }]).toArray().then((r) => (r[0]?.storageStats?.indexSizes ?? {}) as Record<string, number>, () => ({}) as Record<string, number>),
      ]);
      return list.map((x) => ({
        name: String(x.name),
        keys: Object.entries(x.key as object).map(([k, v]) => `${k}: ${v}`).join(', '),
        props: [x.unique && 'unique', x.sparse && 'sparse', x.expireAfterSeconds !== undefined && `expires after ${x.expireAfterSeconds} s`, x.partialFilterExpression && 'partial', x.hidden && 'hidden'].filter(Boolean).join(', '),
        size: size[x.name] ?? null,
        used: use.length ? Number(use.find((u) => u.name === x.name)?.accesses?.ops ?? 0) : null,
      }));
    },
    createIndex: async (a, log) => {
      const keys = parseObject(str(a.keys), 'index');
      if (!Object.keys(keys).length) throw new Error('Name at least one field, for example { created_at: -1 }.');
      const ttl = str(a.ttl).trim();
      if (!/^\d*$/.test(ttl)) throw new Error('The time limit must be a whole number of seconds.');
      if (ttl && !(await confirm(`Delete documents ${ttl} seconds after the date in "${Object.keys(keys)[0]}"?`, `${where}\n\nMongoDB deletes expired documents on its own, also the ones that are there now. This cannot be undone.`, 'Create'))) return false;
      const { col } = await open();
      const made = await col.createIndex(keys as never, { ...(a.unique ? { unique: true } : {}), ...(str(a.name).trim() ? { name: str(a.name).trim() } : {}), ...(ttl ? { expireAfterSeconds: Number(ttl) } : {}) });
      log(`Create index on ${name}`, made);
      return true;
    },
    dropIndex: async (a, log) => {
      const x = str(a.name);
      // "*" would drop every index
      if (x === '*' || x === '_id_') throw new Error('This index cannot be deleted.');
      if (!(await confirm(`Delete index "${x}"?`, `${where}\n\nQueries that use it can become slow.`, 'Delete'))) return false;
      const { col } = await open();
      await col.dropIndex(x);
      log(`Delete index of ${name}`, x);
      return true;
    },
    validation: async () => {
      const { d } = await open();
      const info = (await d.listCollections({ name }).toArray())[0] as Document | undefined;
      const o = info?.options ?? {};
      return { text: o.validator ? docText(o.validator) : '', level: o.validationLevel ?? 'strict', action: o.validationAction ?? 'error', view: info?.type === 'view' };
    },
    setValidation: async (a, log) => {
      const validator = parseObject(str(a.text), 'rule');
      const level = str(a.level);
      const action = str(a.action);
      if (!['off', 'moderate', 'strict'].includes(level) || !['error', 'warn'].includes(action)) throw new Error('The page sent an unexpected value.');
      if (!(await confirm(`Change the validation rule of "${name}"?`, `${where}\n\nLevel: ${level}, action: ${action}\n${Object.keys(validator).length ? docText(validator).slice(0, 2000) : 'No rule: every document is accepted.'}\n\nDocuments that are already stored are not checked.`, 'Apply'))) return false;
      const { d } = await open();
      await d.command({ collMod: name, validator, validationLevel: level, validationAction: action });
      log(`Validation rule of ${name}`, 'Changed');
      return true;
    },
  };

  view.onDidReceiveMessage(async (m: { type?: string; id?: number; op?: string; args?: Args }) => {
    const op = m?.type === 'call' && typeof m.op === 'string' && Object.prototype.hasOwnProperty.call(ops, m.op) ? ops[m.op] : undefined;
    if (!op) return;
    const t0 = Date.now();
    try {
      // the others that write ask by themselves
      const what = ({ save: 'Save this document', insert: 'Add the document(s)', createIndex: 'Create this index' } as Record<string, string>)[m.op!];
      if (what && host.production(cfg.id) && !(await confirm(`${what} on PRODUCTION?`, where, 'Continue'))) throw new Error('Nothing was changed.');
      const value = await op(m.args ?? {}, (action, result) => actionLog.log(action, result, Date.now() - t0));
      void view.postMessage({ type: 'reply', id: m.id, value });
    } catch (e) {
      const text = actionLog.mask((e as Error).message);
      actionLog.log(`MongoDB ${m.op} on ${where}`, text, Date.now() - t0, false);
      void view.postMessage({ type: 'reply', id: m.id, error: text });
    }
  });
  view.html = page('MongoDB documents', HTML, suggestScript() + JS, { name, db, conn: nameOf(cfg), tabs: TABS, tab: TABS.includes(tab) ? tab : 'Documents', limits: LIMITS }, cfg.production);
}

const HTML = `
<style>${SUGGEST_CSS}
  textarea { font-family: var(--vscode-editor-font-family); font-size: 12px; line-height: 18px; resize: vertical; }
  .q { display: flex; gap: 8px; align-items: flex-start; } .q .field { flex: 1; position: relative; } .q textarea { min-height: 30px; height: 30px; padding: 5px 8px; }
  .opts { display: grid; grid-template-columns: max-content 1fr max-content 1fr; gap: 8px 10px; align-items: center; margin: 8px 0 0; } .opts .field { position: relative; } .opts textarea { height: 30px; padding: 5px 8px; }
  .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin: 12px 0; } .row select { width: auto; } .push { margin-left: auto; }
  .doc { border: 1px solid var(--vscode-panel-border); border-radius: 4px; margin-bottom: 10px; padding: 8px 10px; }
  .doc { position: relative; } .doc .acts { position: absolute; top: 6px; right: 8px; padding-left: 8px; background: var(--vscode-editor-background); display: flex; gap: 4px; opacity: 0; } .doc:hover .acts, .doc:focus-within .acts { opacity: 1; } .acts button { padding: 1px 8px; }
  .f { display: flex; gap: 8px; font-family: var(--vscode-editor-font-family); font-size: 12px; line-height: 20px; }
  .f > button { background: none; border: 0; color: inherit; padding: 0; width: 14px; flex: none; } .f > i { width: 14px; flex: none; }
  .f b { font-weight: 600; white-space: nowrap; } .f .v { overflow-wrap: anywhere; white-space: pre-wrap; } .f .ty { margin-left: auto; opacity: .5; padding-left: 12px; white-space: nowrap; }
  .String { color: var(--vscode-debugTokenExpression-string, #ce9178); } .Int32, .Long, .Double, .Decimal128 { color: var(--vscode-debugTokenExpression-number, #b5cea8); }
  .Boolean, .Null { color: var(--vscode-debugTokenExpression-boolean, #4e94ce); } .ObjectId, .Date { color: var(--vscode-charts-orange, #d18616); }
  .bar { height: 6px; border-radius: 3px; background: var(--vscode-progressBar-background, #0e70c0); min-width: 2px; }
  #pipe { min-height: 150px; } #rule { min-height: 240px; }
  dialog { color: var(--vscode-foreground); background: var(--vscode-editorWidget-background); border: 1px solid var(--vscode-widget-border, var(--vscode-panel-border)); border-radius: 6px; width: min(820px, 92vw); }
  dialog::backdrop { background: rgba(0, 0, 0, .4); } dialog textarea { min-height: 120px; } dialog textarea.big { height: 56vh; } dialog label { display: block; margin: 10px 0 4px; }
  dialog menu { display: flex; justify-content: flex-end; gap: 8px; padding: 0; margin: 14px 0 0; } dialog input[type=checkbox] { width: auto; }
</style>
<header><div><div class="sub" id="conn"></div><h1 id="title"></h1></div></header>
<nav role="tablist" id="tabs"></nav><div class="error" id="err" hidden></div>
<section id="p-Documents"><div class="q"><div class="field"><textarea id="filter" rows="1" spellcheck="false" placeholder="Filter, for example { status: 'paid' }" aria-label="Filter"></textarea></div>
  <button class="primary" id="find">Find</button><button id="reset">Reset</button><button id="explain">Explain</button><button id="opt" aria-expanded="false">Options</button></div>
  <div class="opts" id="opts" hidden><label for="project">Fields</label><div class="field"><textarea id="project" rows="1" spellcheck="false" placeholder="{ name: 1 }"></textarea></div><label for="sort">Sort</label><div class="field"><textarea id="sort" rows="1" spellcheck="false" placeholder="{ created_at: -1 }"></textarea></div></div>
  <div class="row"><button class="primary" id="add">Add…</button><button id="import">Import…</button><button id="export">Export…</button><button id="umany">Update matching…</button><button id="dmany">Delete matching…</button>
    <span class="push note" id="range" style="margin-bottom:0"></span><button id="prev" title="Previous page" aria-label="Previous page">‹</button><button id="next" title="Next page" aria-label="Next page">›</button>
    <select id="limit" aria-label="Documents per page"></select><select id="mode" aria-label="View"><option value="tree">Fields</option><option value="json">JSON</option></select></div>
  <div id="plan" hidden></div><div id="docs"></div></section>
<section id="p-Aggregation" hidden><div class="field" style="position:relative"><textarea id="pipe" spellcheck="false" aria-label="Pipeline">[
  { $match: { } }
]</textarea></div><div class="row"><button class="primary" id="agg">Run</button><span class="note" id="aggnote" style="margin:0">Cmd/Ctrl+Enter runs. At most 200 documents are shown.</span></div><div id="aggdocs"></div></section>
<section id="p-Schema" hidden><div class="row"><button class="primary" id="analyze">Analyze</button><span class="note" id="schemanote" style="margin:0">Reads up to 1000 documents chosen at random.</span></div><div id="fields"></div></section>
<section id="p-Indexes" hidden><div class="row"><button class="primary" id="newindex">Create index…</button><button id="reindex">Refresh</button></div><div id="indexes"></div></section>
<section id="p-Validation" hidden><p class="note">New and changed documents must match this rule. Leave it empty to accept everything.</p><textarea id="rule" spellcheck="false" aria-label="Validation rule" placeholder='{ $jsonSchema: { required: ["name"] } }'></textarea>
  <div class="row"><label for="level">Level</label><select id="level"><option>strict</option><option>moderate</option><option>off</option></select><label for="action">When it does not match</label><select id="action"><option value="error">error: refuse</option><option value="warn">warn: only log</option></select><button class="primary" id="setrule">Apply…</button></div></section>
<dialog id="dlg"><form method="dialog"><h2 id="dt" style="margin-top:0"></h2><div id="df"></div><div class="error" id="de" hidden></div><menu><button type="button" id="dc">Cancel</button><button class="primary" id="ds">Save</button></menu></form></dialog>`;

const JS = `
let num = 0, last = { filter: '', project: '', sort: '' }, skip = 0, res = null, active = '', gen = 0; const waiting = new Map(), loaded = new Set();
const call = (op, args) => new Promise((ok, no) => { waiting.set(++num, [ok, no]); vscode.postMessage({ type: 'call', id: num, op, args }); });
const fail = (e) => { $('err').textContent = e ? e.message : ''; $('err').hidden = !e; };
const busy = async (b, f) => { fail(); b.disabled = true; try { return await f(); } catch (e) { fail(e); } finally { b.disabled = false; } };
$('conn').textContent = DATA.conn + ' / ' + DATA.db; $('title').textContent = DATA.name;
const ASSIST = { mongo: true, tables: [], columns: [] };
const LOAD = { Documents: () => find(0), Indexes: () => indexes(), Validation: () => rule() };
const show = (t) => {
  if (!DATA.tabs.includes(t)) return; active = t; fail();
  for (const b of $('tabs').children) { const on = b.textContent === t; b.setAttribute('aria-selected', on); b.tabIndex = on ? 0 : -1; $('p-' + b.textContent).hidden = !on; }
  if (!loaded.has(t)) { loaded.add(t); LOAD[t] && LOAD[t](); }
};
for (const t of DATA.tabs) { const b = el('button', { textContent: t, onclick: () => show(t) }); b.setAttribute('role', 'tab'); $('tabs').append(b); }
$('tabs').onkeydown = (e) => { const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0; if (d) { const n = DATA.tabs.length; show(DATA.tabs[(DATA.tabs.indexOf(active) + d + n) % n]); $('tabs').querySelector('[aria-selected=true]').focus(); } };
for (const n of DATA.limits) $('limit').append(el('option', { value: n, textContent: n + ' per page' })); $('limit').value = 25;

// ---- documents ----
const field = (name, n, depth) => {
  const line = el('div', { className: 'f' }), box = el('div'); line.style.paddingLeft = depth * 18 + 'px'; box.append(line);
  const nested = !!n.children, label = el('b', { textContent: name + ':' });
  if (nested) {
    let kids; const b = el('button', { textContent: '▸', ariaLabel: 'Expand ' + name });
    b.setAttribute('aria-expanded', 'false');
    b.onclick = () => { if (kids) { kids.remove(); kids = null; } else { kids = el('div', {}, ...n.children.map(([k, x]) => field(k, x, depth + 1))); box.append(kids); } b.textContent = kids ? '▾' : '▸'; b.setAttribute('aria-expanded', !!kids); };
    line.append(b, label, el('span', { className: 'v note', textContent: n.type === 'Array' ? '[ ' + n.children.length + ' ]' : '{ ' + n.children.length + ' }', style: 'margin:0' }));
  } else line.append(el('i'), label, el('span', { className: 'v ' + n.type, textContent: n.type === 'String' ? '"' + n.text + '"' : n.text }));
  line.append(el('span', { className: 'ty', textContent: n.type })); return box;
};
const card = (d, mode, acts) => el('div', { className: 'doc' }, ...(acts ? [el('div', { className: 'acts' }, ...acts)] : []), ...(mode === 'json' ? [el('pre', { textContent: d.text, style: 'background:none;padding:0' })] : d.node.children.map(([k, n]) => field(k, n, 0))));
const btn = (textContent, onclick, title) => el('button', { textContent, onclick, title: title || '' });
const draw = () => {
  if (!res) return; const at = res;
  $('docs').replaceChildren(...(at.docs.length ? at.docs.map((d, index) => {
    const ref = { set: at.set, index };
    const acts = [btn('Copy', async (e) => { const b = e.target; await busy(b, async () => { await navigator.clipboard.writeText(await call('text', ref)); b.textContent = 'Copied'; }); })];
    if (!at.partial) acts.unshift(btn('Edit', (e) => busy(e.target, async () => { const text = await call('text', ref); ask('Edit document', [{ id: 'text', label: 'JSON. Whole numbers are Int32; other number types are written out.', big: true, value: text }], async (v) => { await call('save', { ...ref, text: v.text }); await find(skip); }); })),
      btn('Clone', (e) => busy(e.target, async () => { const text = await call('text', ref); add(text.replace(/^\\{\\n  "_id": (?:\\{[^}]*\\}|[^\\n]*?),?\\n/, '{\\n')); })));
    acts.push(btn('Delete', (e) => busy(e.target, async () => { if (await call('remove', ref)) await find(skip); })));
    return card(d, $('mode').value, acts);
  }) : [el('p', { className: 'note', textContent: 'No documents found.' })]));
  const n = at.docs.length; $('range').textContent = (n ? (at.skip + 1) + '–' + (at.skip + n) : '0') + (at.total === null ? '' : ' of ' + at.total) + (at.partial ? ' · choose all fields to edit' : '');
  $('prev').disabled = at.skip === 0; $('next').disabled = n < at.limit || (at.total !== null && at.skip + n >= at.total);
};
const find = (from, fresh) => {
  const g = ++gen, q = fresh ? { filter: $('filter').value, project: $('project').value, sort: $('sort').value } : last;
  return busy($('find'), async () => { const r = await call('find', { ...q, skip: from, limit: Number($('limit').value) }); if (g !== gen) return; last = q; skip = r.skip; res = r; $('plan').hidden = true; draw(); });
};
$('find').onclick = () => find(0, true);
$('reset').onclick = () => { for (const x of ['filter', 'project', 'sort']) $(x).value = ''; find(0, true); };
$('prev').onclick = () => find(Math.max(0, skip - res.limit)); $('next').onclick = () => find(skip + res.limit);
$('limit').onchange = () => find(0); $('mode').onchange = draw;
$('opt').onclick = () => { $('opts').hidden = !$('opts').hidden; $('opt').setAttribute('aria-expanded', !$('opts').hidden); };
const typed = () => ({ filter: $('filter').value, project: $('project').value, sort: $('sort').value });
$('explain').onclick = () => busy($('explain'), async () => { const r = await call('explain', typed()); $('plan').replaceChildren(el('dl', { className: 'doc' }, ...r.pairs.flatMap(([k, v]) => [el('dt', { textContent: k }), el('dd', { textContent: v })]))); $('plan').hidden = false; });
$('import').onclick = () => busy($('import'), async () => { if (await call('import', {})) await find(0); });
$('export').onclick = () => busy($('export'), () => call('export', typed()));
const add = (text) => ask('Add document', [{ id: 'text', label: 'One document, or a list of documents. Without _id a new one is made.', big: true, value: text }], async (v) => { await call('insert', { text: v.text }); await find(skip); });
$('add').onclick = () => add('{\\n  \\n}');
$('dmany').onclick = () => busy($('dmany'), async () => { if (await call('removeMany', typed())) await find(0, true); });
$('umany').onclick = () => { const q = typed(); ask('Update matching documents', [{ id: 'f', label: 'Filter', value: q.filter || '{ }' }, { id: 'u', label: 'Update', value: '{ $set: {  } }' }], async (v) => { if (!(await call('updateMany', { ...q, filter: v.f, update: v.u }))) return false; await find(skip); }, 'Update…'); };

// ---- other tabs ----
const run = () => busy($('agg'), async () => { const r = await call('aggregate', { text: $('pipe').value }); if (!r) return; $('aggnote').textContent = r.writes ? 'Done.' : r.docs.length + ' document(s)' + (r.cut ? ' (only the first 200 are shown)' : ''); $('aggdocs').replaceChildren(...r.docs.map((d) => card(d, $('mode').value))); });
$('agg').onclick = run;
const pct = (n, all) => Math.round(n * 100 / all) + '%';
$('analyze').onclick = () => busy($('analyze'), async () => {
  const r = await call('schema', {}); $('schemanote').textContent = r.read + ' document(s) read'; if (!r.read) return $('fields').replaceChildren();
  $('fields').replaceChildren(table(['Field', 'Found in', 'Types', 'Examples'], r.fields.map((f) => { const total = f.types.reduce((a, t) => a + t[1], 0), bar = el('div', { className: 'bar' }); bar.style.width = f.count * 100 / r.read + '%';
    return [f.path, el('div', { style: 'width:90px' }, pct(f.count, r.read), bar), f.types.map((t) => t[0] + (f.types.length > 1 ? ' ' + pct(t[1], total) : '')).join(', '), f.samples.join(', ')]; })));
});
const table = (head, rows) => el('div', { className: 'grid' }, el('table', {}, el('thead', {}, el('tr', {}, ...head.map((h) => el('th', { textContent: h })))), el('tbody', {}, ...rows.map((r) => el('tr', {}, ...r.map((c) => el('td', {}, c)))))));
const size = (n) => n === null ? '-' : n < 1048576 ? (n / 1024).toFixed(0) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
const indexes = () => busy($('reindex'), async () => { const r = await call('indexes', {}); $('indexes').replaceChildren(table(['Name', 'Fields', 'Properties', 'Size', 'Used', ''], r.map((x) => [x.name, x.keys, x.props, size(x.size), x.used === null ? '-' : String(x.used), x.name === '_id_' ? '' : btn('Delete…', (e) => busy(e.target, async () => { if (await call('dropIndex', { name: x.name })) await indexes(); }))]))); });
$('reindex').onclick = indexes;
$('newindex').onclick = () => ask('Create index', [{ id: 'keys', label: 'Fields: 1 ascending, -1 descending, "text", "2dsphere"', value: '{  }' }, { id: 'name', label: 'Name (optional)', line: true }, { id: 'ttl', label: 'Delete documents this many seconds after the date in the field (optional)', line: true }, { id: 'unique', label: 'Unique', check: true }], async (v) => { if (!(await call('createIndex', v))) return false; await indexes(); }, 'Create');
const rule = () => busy($('setrule'), async () => { const r = await call('validation', {}); $('rule').value = r.text; $('level').value = r.level; $('action').value = r.action; if (r.view) throw new Error('This is a view, so it has no validation rule.'); });
$('setrule').onclick = () => busy($('setrule'), async () => { if (await call('setValidation', { text: $('rule').value, level: $('level').value, action: $('action').value })) await rule(); });

// ---- dialog ----
const ask = (title, fields, save, label) => {
  $('dt').textContent = title; $('de').hidden = true; $('ds').disabled = false; $('ds').textContent = label || 'Save'; const inputs = {};
  $('df').replaceChildren(...fields.flatMap((f) => {
    const x = f.check ? el('input', { type: 'checkbox' }) : el(f.line ? 'input' : 'textarea', { spellcheck: false, className: f.big ? 'big' : '', value: f.value || '' });
    x.id = 'f-' + f.id; inputs[f.id] = x; const l = el('label', { textContent: f.label + ' ', htmlFor: x.id }); if (f.check) { l.append(x); return [l]; }
    const w = el('div', { style: 'position:relative' }, x); if (!f.line) attachSuggest(x, ASSIST); return [l, w];
  }));
  $('dlg').querySelector('form').onsubmit = async (e) => {
    e.preventDefault(); if ($('ds').disabled) return; $('ds').disabled = true; $('de').hidden = true;
    try { if (await save(Object.fromEntries(Object.entries(inputs).map(([k, x]) => [k, x.type === 'checkbox' ? x.checked : x.value]))) !== false) $('dlg').close(); } catch (err) { $('de').textContent = err.message; $('de').hidden = false; }
    $('ds').disabled = false;
  };
  $('dlg').showModal();
};
$('dc').onclick = () => $('dlg').close();
for (const x of ['filter', 'project', 'sort']) attachSuggest($(x), ASSIST, () => find(0, true), true);
attachSuggest($('pipe'), ASSIST, run);
window.addEventListener('message', (e) => {
  const m = e.data;
  if (m.type === 'reply') { const w = waiting.get(m.id); waiting.delete(m.id); if (w) m.error !== undefined ? w[1](new Error(m.error)) : w[0](m.value); }
  if (m.type === 'tab') show(m.tab);
});
// names to suggest; only a help, so a failure is not shown
call('schema', { quick: true }).then((r) => { ASSIST.columns = r.fields.map((f) => ({ name: f.path, type: f.types.map((t) => t[0]).join(' | '), insert: /^[A-Za-z_$][\\w$]*$/.test(f.path) ? f.path : JSON.stringify(f.path) })); }, () => {});
show(DATA.tab);`;
