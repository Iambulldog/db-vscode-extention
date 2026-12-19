import * as vscode from 'vscode';
import { actionLog } from './actionLog';
import { NEW_TYPES, RedisSession, createKey, deleteKeys, groupKeys, keySummary, readKey, renameKey, scanKeys, setTtl, writeItem } from './redisKeys';
import { Host, openPanel, page } from './structureView';
import { ConnectionConfig, nameOf } from './types';

/** open pages, to show another key in a page that is already there */
const pages = new Map<string, (key: string) => void>();
const LOAD = 10_000;
/** open sessions by connection; they are closed when its settings change */
const sessions = new Map<string, Set<() => void>>();
export const dropRedisSessions = (connectionId: string) => sessions.get(connectionId)?.forEach((f) => f());

/** Keys of one Redis database as a tree, with an editor for the chosen key. */
export function openRedisBrowser(host: Host, cfg: ConnectionConfig, db: string, key?: string) {
  const id = JSON.stringify([cfg.id, db]);
  const panel = openPanel('redis', { connectionId: cfg.id, database: db }, `${nameOf(cfg)} / db${db}`, 'key');
  if (!panel) {
    if (key !== undefined) pages.get(id)?.(key);
    return;
  }
  const view = panel.webview;
  let session: Promise<RedisSession> | undefined;
  let closed = false;
  /** what the page lists now; a group is deleted from this list, never from a list the page sends */
  let listed = new Set<string>();
  let cursor = '0';
  let filter = { pattern: '', type: '' };

  const connect = () => {
    session ??= (async () => {
      const { driver } = await host.open(cfg.id);
      if (!driver.redisSession) throw new Error('This is not a Redis connection.');
      const s = await driver.redisSession(db);
      if (closed) await s.close();
      return s;
    })();
    session.catch(() => (session = undefined));
    return session;
  };
  const drop = () => {
    const s = session;
    session = undefined;
    void s?.then((x) => x.close()).catch(() => undefined);
  };
  pages.set(id, (k) => void view.postMessage({ type: 'select', key: k }));
  if (!sessions.has(cfg.id)) sessions.set(cfg.id, new Set());
  sessions.get(cfg.id)!.add(drop);
  panel.onDidDispose(() => {
    sessions.get(cfg.id)?.delete(drop);
    closed = true;
    pages.delete(id);
    drop();
  });

  const str = (v: unknown, what = 'value') => {
    if (typeof v !== 'string' || v.length > 5_000_000) throw new Error(`The page sent an unexpected ${what}.`);
    return v;
  };
  const item = (v: unknown) => (v === undefined || v === null ? undefined : (v as unknown[]).map((x) => str(x)));
  const confirm = async (text: string, detail: string, button = 'Delete') => (await vscode.window.showWarningMessage(text, { modal: true, detail }, button)) === button;
  const where = `${nameOf(cfg)} / db${db}`;

  type Args = Record<string, unknown>;
  /** each returns the answer for the page; `log` writes a line without values, which may be secrets */
  const ops: Record<string, (a: Args, s: RedisSession, log: (action: string, result: string) => void) => Promise<unknown>> = {
    scan: async (a, { send }) => {
      const more = a.more === true && cursor !== '0';
      if (!more) filter = { pattern: str(a.pattern), type: str(a.filterType) };
      const r = await scanKeys(send, { ...filter, cursor: more ? cursor : '0', max: LOAD });
      if (!more) listed = new Set();
      for (const k of r.keys) listed.add(k);
      cursor = r.cursor;
      return { keys: [...listed], more: cursor !== '0', total: r.total };
    },
    summary: async (a, { send }) => keySummary(send, (a.keys as unknown[]).slice(0, 500).map((k) => str(k))),
    read: async (a, { send }) => readKey(send, str(a.key), a.from === undefined ? undefined : str(a.from), str(a.filter ?? '')),
    write: async (a, { send }, log) => {
      const was = item(a.was);
      const now = item(a.now);
      const k = str(a.key);
      if (was && !now && !(await confirm(`Delete this entry from "${k}"?`, `${where}\n\n${was.join('  →  ').slice(0, 400)}\n\nThis cannot be undone.`))) return false;
      await writeItem(send, k, str(a.kind), was, now);
      log(`Redis ${!was ? 'add to' : now ? 'edit' : 'delete from'} ${k}`, 'Saved');
      return true;
    },
    create: async (a, { send }, log) => {
      const k = str(a.key);
      await createKey(send, k, str(a.kind), item(a.item) ?? [], Number(a.ttl) || 0);
      listed.add(k);
      log(`Redis create ${k}`, 'Created');
      host.changed(cfg.id);
      return true;
    },
    rename: async (a, { send }, log) => {
      const k = str(a.key);
      const to = str(a.to);
      await renameKey(send, k, to);
      listed.delete(k);
      listed.add(to);
      log(`Redis rename ${k}`, `Now ${to}`);
      host.changed(cfg.id);
      return true;
    },
    ttl: async (a, { send }, log) => {
      await setTtl(send, str(a.key), Number(a.seconds));
      log(`Redis time limit of ${str(a.key)}`, Number(a.seconds) ? `${a.seconds} s` : 'No limit');
      return true;
    },
    remove: async (a, { send }, log) => {
      const prefix = a.prefix === undefined ? undefined : str(a.prefix);
      if (prefix === '') throw new Error('Choose a group.');
      const keys = prefix === undefined ? [str(a.key)] : [...listed].filter((k) => k.startsWith(prefix));
      if (!keys.length) return false;
      const what = prefix === undefined ? `key "${keys[0]}"` : `${keys.length} key(s) in "${prefix}"`;
      const partly = prefix !== undefined && (cursor !== '0' || filter.pattern || filter.type) ? 'Only the keys listed now are deleted. Others in this group may be hidden by the filter or not loaded yet.\n\n' : '';
      const sample = prefix === undefined ? '' : keys.slice(0, 10).join('\n') + (keys.length > 10 ? `\n… and ${keys.length - 10} more` : '') + '\n\n';
      if (!(await confirm(`Delete ${what}?`, `${where}\n\n${partly}${sample}This cannot be undone.`))) return false;
      const n = await deleteKeys(send, keys);
      for (const k of keys) listed.delete(k);
      log(`Redis delete ${what}`, `${n} key(s) deleted`);
      host.changed(cfg.id);
      return true;
    },
  };

  let tail: Promise<unknown> = Promise.resolve();
  view.onDidReceiveMessage((m: { type?: string; id?: number; op?: string; args?: Args }) => {
    if (m?.type === 'ready') {
      if (key !== undefined) void view.postMessage({ type: 'select', key });
      return;
    }
    const op = m?.type === 'call' && typeof m.op === 'string' && Object.prototype.hasOwnProperty.call(ops, m.op) ? ops[m.op] : undefined;
    if (!op) return;
    // one at a time: WATCH and MULTI belong to the whole connection
    tail = tail.then(async () => {
      const t0 = Date.now();
      try {
        const a = m.args ?? {};
        // deleting asks by itself
        const what = m.op === 'write' && a.now ? 'Save this value' : ({ create: 'Add this key', rename: 'Rename this key', ttl: 'Change the time limit' } as Record<string, string>)[m.op!];
        if (what && host.production(cfg.id) && !(await confirm(`${what} on PRODUCTION?`, `${where}\n\nKey: ${String(a.key).slice(0, 300)}`, 'Continue'))) throw new Error('Nothing was changed.');
        const value = await op(m.args ?? {}, await connect(), (action, result) => actionLog.log(action, result, Date.now() - t0));
        void view.postMessage({ type: 'reply', id: m.id, value });
      } catch (e) {
        const text = actionLog.mask((e as Error).message);
        if (!closed) actionLog.log(`Redis ${m.op} on ${where}`, text, Date.now() - t0, false);
        void view.postMessage({ type: 'reply', id: m.id, error: text });
        // a dead connection is replaced on the next action; nothing is repeated on its own
        const s = session;
        if (s && !(await s.then((x) => x.send(['PING'])).then(() => true, () => false))) drop();
      }
    });
  });
  view.html = page('Redis keys', HTML, `const groupKeys = ${groupKeys.toString()};\n${JS}`, { where, types: NEW_TYPES }, cfg.production);
}

const HTML = `
<style>
  body { padding: 0; height: 100vh; display: grid; grid-template: auto 1fr / minmax(260px, 42%) 1fr; overflow: hidden; }
  #bar { grid-column: 1 / 3; display: flex; gap: 8px; padding: 10px 12px; border-bottom: 1px solid var(--vscode-panel-border); align-items: center; }
  #bar select { width: auto; } #bar input { flex: 1; }
  #left { overflow: auto; border-right: 1px solid var(--vscode-panel-border); padding-bottom: 12px; }
  #right { overflow: auto; padding: 12px 16px; }
  #sum { display: flex; gap: 10px; align-items: center; padding: 7px 12px; position: sticky; top: 0; z-index: 2; background: var(--vscode-editor-background); border-bottom: 1px solid var(--vscode-panel-border); font-size: 12px; }
  #sum span { margin-right: auto; opacity: .8; }
  .line { display: flex; align-items: center; gap: 6px; padding-right: 8px; min-height: 26px; }
  .line:hover { background: var(--vscode-list-hoverBackground); }
  .line.sel { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
  .line > button:first-child { flex: 1; min-width: 0; text-align: left; background: none; color: inherit; border: 0; padding: 4px 0; display: flex; gap: 7px; align-items: center; }
  .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .arrow { width: 12px; opacity: .7; text-align: center; flex: none; } .meta { opacity: .65; font-size: 11px; white-space: nowrap; }
  .tag { font-size: 10px; font-weight: 700; border-radius: 3px; padding: 1px 5px; border: 1px solid currentColor; text-transform: uppercase; flex: none; min-width: 38px; text-align: center; }
  .t-string { color: var(--vscode-charts-purple); } .t-hash { color: var(--vscode-charts-blue); } .t-list { color: var(--vscode-charts-green); }
  .t-set { color: var(--vscode-charts-orange); } .t-zset { color: var(--vscode-charts-red); } .t-stream { color: var(--vscode-charts-yellow); }
  .x { padding: 1px 7px; font-size: 11px; visibility: hidden; } .line:hover .x, .x:focus-visible, .line:focus-within .x { visibility: visible; }
  .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin: 10px 0; }
  #right h1 { font-size: 16px; } #right .grid { max-height: none; } #right table { width: 100%; }
  #right .grid td { max-width: 46vw; } .acts { width: 1px; white-space: nowrap; } .acts button { padding: 1px 8px; margin-right: 4px; }
  textarea.val { min-height: 220px; font-family: var(--vscode-editor-font-family); font-size: 12px; }
  dialog { color: var(--vscode-foreground); background: var(--vscode-editorWidget-background); border: 1px solid var(--vscode-widget-border, var(--vscode-panel-border)); border-radius: 6px; width: min(520px, 90vw); }
  dialog::backdrop { background: rgba(0, 0, 0, .4); } dialog label { display: block; margin: 10px 0 4px; } dialog textarea { min-height: 90px; font-family: var(--vscode-editor-font-family); }
  dialog menu { display: flex; justify-content: flex-end; gap: 8px; padding: 0; margin: 16px 0 0; }
</style>
<form id="bar"><select id="type" aria-label="Key type"><option value="">All types</option></select>
  <input id="pattern" type="search" placeholder="Filter by name, or a pattern such as user:*:name" aria-label="Filter keys" spellcheck="false">
  <button class="primary">Search</button><button type="button" id="new">Add key</button></form>
<div id="left"><div id="sum"><span id="count">Loading…</span><button id="more" hidden>Load more</button><button id="reload">Refresh</button></div><div class="error" id="lerr" hidden></div><div id="tree"></div></div>
<div id="right"><p class="note">Choose a key on the left.</p></div>
<dialog id="dlg"><form method="dialog"><h2 id="dt" style="margin-top:0"></h2><div id="df"></div><div class="error" id="de" hidden></div><menu><button type="button" id="dc">Cancel</button><button class="primary" id="ds">Save</button></menu></form></dialog>`;

const JS = `
let keys = [], openGroups = new Set(), sel = null, info = {}, cur = null, gen = 0, num = 0, itemFilter = '', typed = false;
const waiting = new Map();
const call = (op, args) => new Promise((res, rej) => { waiting.set(++num, [res, rej]); vscode.postMessage({ type: 'call', id: num, op, args }); });
const size = (n) => n === null || n === undefined ? '' : n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
const time = (ms) => { if (ms < 0) return 'No limit'; const s = Math.ceil(ms / 1000); return s < 60 ? s + ' s' : s < 3600 ? Math.round(s / 60) + ' min' : s < 86400 ? Math.round(s / 3600) + ' h' : Math.round(s / 86400) + ' d'; };
for (const t of ['string', 'hash', 'list', 'set', 'zset', 'stream']) $('type').append(el('option', { value: t, textContent: t }));
const tag = (t) => el('span', { className: 'tag t-' + t, textContent: t });

// ---- tree ----
let queue = new Map(), timer;
const wantInfo = (k, show) => { if (info[k]) return show(info[k]); queue.set(k, show); clearTimeout(timer); timer = setTimeout(async () => {
  const all = [...queue]; queue = new Map();
  for (let i = 0; i < all.length; i += 200) {
    const part = all.slice(i, i + 200);
    try { const r = await call('summary', { keys: part.map((x) => x[0]) }); for (const [k, f] of part) { info[k] = r[k]; f(r[k]); } } catch { return; }
  }
}, 30); };
const CHUNK = 300;
const level = (list, prefix, depth) => {
  const box = el('div'), { groups, keys: own } = groupKeys(list, prefix);
  const pad = (b) => { b.style.paddingLeft = 10 + depth * 16 + 'px'; return b; };
  const make = [...groups.map((g) => () => {
    const inside = list.filter((k) => k.startsWith(g.prefix)), wrap = el('div');
    const arrow = el('span', { className: 'arrow' });
    const toggle = () => { const on = openGroups.has(g.prefix); arrow.textContent = on ? '▾' : '▸'; head.setAttribute('aria-expanded', on); while (wrap.children.length > 1) wrap.lastChild.remove(); if (on) wrap.append(level(inside, g.prefix, depth + 1)); };
    const head = pad(el('button', { title: g.prefix, onclick: () => { openGroups.has(g.prefix) ? openGroups.delete(g.prefix) : openGroups.add(g.prefix); toggle(); } }, arrow, el('span', { className: 'name', textContent: g.name || '(empty)' })));
    wrap.append(el('div', { className: 'line' }, head, el('button', { className: 'x', textContent: 'Delete', title: 'Delete every listed key in this group', onclick: () => remove({ prefix: g.prefix }) }),
      el('span', { className: 'meta', textContent: g.count + ' · ' + Math.round(g.count * 100 / keys.length) + '%' })));
    toggle(); return wrap;
  }), ...own.map((k) => () => {
    const t = el('span', { className: 'tag', textContent: '…' }), m = el('span', { className: 'meta' });
    const line = el('div', { className: 'line' + (k === sel ? ' sel' : '') }, pad(el('button', { title: k, onclick: () => choose(k) }, el('span', { className: 'arrow' }), t, el('span', { className: 'name', textContent: k.slice(prefix.length) || '(empty)' }))), m);
    line.dataset.key = k;
    wantInfo(k, (i) => { if (!i) return; t.className = 'tag t-' + i[0]; t.textContent = i[0] === 'none' ? 'gone' : i[0]; m.textContent = time(i[1]) + (i[2] === null ? '' : ' · ' + size(i[2])); });
    return line;
  })];
  let at = 0;
  const more = () => {
    const end = Math.min(at + CHUNK, make.length); for (; at < end; at++) box.append(make[at]());
    if (at < make.length) box.append(el('div', { className: 'line' }, pad(el('button', { textContent: 'Show more (' + (make.length - at) + ')', onclick: (e) => { e.target.closest('.line').remove(); more(); } }))));
  };
  more(); return box;
};
const draw = () => { const y = $('left').scrollTop; $('tree').replaceChildren(keys.length ? level(keys, '', 0) : el('p', { className: 'note', textContent: 'No keys found.', style: 'padding: 0 12px' })); $('left').scrollTop = y; };
const scan = async (more) => {
  $('lerr').hidden = true; $('more').disabled = $('reload').disabled = true;
  try {
    const r = await call('scan', { pattern: $('pattern').value, filterType: $('type').value, more: !!more });
    keys = r.keys; info = {}; $('count').textContent = keys.length + ' listed · ' + r.total + ' in database'; $('more').hidden = !r.more; draw();
  } catch (e) { $('count').textContent = ''; $('lerr').textContent = e.message; $('lerr').hidden = false; }
  $('more').disabled = $('reload').disabled = false;
};
$('bar').onsubmit = (e) => { e.preventDefault(); scan(); }; $('type').onchange = () => scan(); $('more').onclick = () => scan(true);
$('reload').onclick = () => { scan(); if (sel !== null && !dirty()) read(); };

// ---- one key ----
const dirty = () => typed;
const fail = (e) => { const b = $('kerr'); if (b) { b.textContent = e.message; b.hidden = false; } };
const choose = (k) => {
  if (k !== sel && dirty()) return fail(new Error('You have changes that are not saved. Save or undo them first.'));
  sel = k; itemFilter = ''; typed = false;
  // open the groups around it, for a key chosen outside this page
  let missing = false; for (let i = k.indexOf(':'); i >= 0; i = k.indexOf(':', i + 1)) { const p = k.slice(0, i + 1); if (!openGroups.has(p)) { openGroups.add(p); missing = true; } }
  if (missing) draw();
  for (const l of document.querySelectorAll('.line[data-key]')) l.classList.toggle('sel', l.dataset.key === k);
  if (missing) document.querySelector('.line.sel')?.scrollIntoView({ block: 'nearest' });
  read();
};
const read = async (from) => {
  const g = ++gen, k = sel;
  try {
    const d = await call('read', { key: k, from, filter: itemFilter });
    if (g !== gen) return;
    if (from !== undefined && cur) { const seen = new Set(cur.items.map((x) => x[0])); d.items = [...cur.items, ...d.items.filter((x) => !seen.has(x[0]))]; }
    cur = d; typed = false; detail();
  } catch (e) { if (g === gen) { cur = null; typed = false; $('right').replaceChildren(el('div', { className: 'error', textContent: e.message })); } }
};
// after a change: read again, and refresh the line in the tree
const after = () => { delete info[sel]; typed = false; draw(); return read(); };
const HEAD = { hash: ['Field', 'Value'], list: ['Index', 'Value'], set: ['Value'], zset: ['Member', 'Score'], stream: ['ID', 'Fields'] };
const bin = (a) => a.some((v) => v.includes('\\ufffd'));
const detail = () => {
  const d = cur, right = $('right'), badKey = bin([d.key]);
  const b = (textContent, onclick, off) => el('button', { textContent, onclick, disabled: !!off });
  const out = [el('div', { className: 'row' }, tag(d.type), el('h1', { textContent: d.key, style: 'margin:0' })),
    el('div', { className: 'row' }, el('span', { className: 'sub', textContent: 'Length ' + d.length + (d.size === null ? '' : ' · ' + size(d.size)) + ' · Time limit: ' + time(d.ttl) }),
      b('Refresh', () => { if (dirty()) return fail(new Error('You have changes that are not saved. Save or undo them first.')); read(); }), b('Time limit…', editTtl, badKey), b('Rename…', rename, badKey), b('Delete key…', () => remove({ key: d.key }), badKey)),
    el('div', { className: 'error', id: 'kerr', hidden: true })];
  if (badKey) out.push(el('p', { className: 'note', textContent: 'The name of this key holds binary data, so it cannot be changed here.' }));
  if (d.readOnly) out.push(el('p', { className: 'note', textContent: d.readOnly }));
  if (d.type === 'string') {
    const was = d.items[0][0], locked = badKey || !!d.readOnly || bin(d.items[0]);
    const ta = el('textarea', { className: 'val', value: was, readOnly: locked, spellcheck: false, ariaLabel: 'Value' });
    // the box changes line ends, so compare with what it really shows
    const shown = ta.value, crlf = shown !== was;
    const save = b('Save', async () => { save.disabled = undo.disabled = true; try { await call('write', { key: d.key, kind: 'string', was: [was], now: [crlf ? ta.value.replace(/\\n/g, '\\r\\n') : ta.value] }); await after(); } catch (e) { fail(e); save.disabled = undo.disabled = false; } }, true);
    save.className = 'primary'; const undo = b('Undo', () => { ta.value = shown; ta.oninput(); }, true);
    ta.oninput = () => { typed = ta.value !== shown; save.disabled = undo.disabled = !typed; };
    const mixed = crlf && was.replace(/\\r\\n/g, '\\n').replace(/\\n/g, '\\r\\n') !== was;
    if (mixed) ta.readOnly = true;
    if (!d.readOnly && (locked || mixed)) out.push(el('p', { className: 'note', textContent: mixed ? 'This value mixes different line ends, so it cannot be edited here.' : 'This value holds binary data, so it cannot be edited here.' }));
    out.push(ta, el('div', { className: 'row' }, save, undo));
  } else if (HEAD[d.type]) {
    const bar = el('div', { className: 'row' }, b('Add entry…', () => editItem(), badKey || d.type === 'stream'));
    if (d.type === 'hash' || d.type === 'set') {
      const f = el('input', { type: 'search', placeholder: 'Filter entries, press Enter', value: itemFilter, ariaLabel: 'Filter entries', onkeydown: (e) => { if (e.key === 'Enter') { itemFilter = f.value; read(); } } }); f.style.maxWidth = '260px'; bar.append(f);
    }
    out.push(bar);
    const body = el('tbody', {}, ...d.items.map((it) => {
      const off = badKey || bin(it);
      return el('tr', {}, ...it.map((v) => el('td', { textContent: v.length > 2000 ? v.slice(0, 2000) + '…' : v, onclick: (e) => { if (!String(getSelection())) e.target.classList.toggle('open'); } })),
        el('td', { className: 'acts' }, b('Edit', () => editItem(it), off || d.type === 'stream'), b('Delete', async () => { try { if (await call('write', { key: d.key, kind: d.type, was: it })) { if (d.length <= 1) { sel = null; cur = null; right.replaceChildren(el('p', { className: 'note', textContent: 'That was the last entry, so the key is gone.' })); await scan(); } else await after(); } } catch (e) { fail(e); } }, off)));
    }));
    out.push(el('div', { className: 'grid' }, el('table', {}, el('thead', {}, el('tr', {}, ...HEAD[d.type].map((h) => el('th', { textContent: h })), el('th', { ariaLabel: 'Actions' }))), body)));
    if (d.next !== undefined) out.push(el('div', { className: 'row' }, b('Load more entries', () => read(d.next)), el('span', { className: 'note', textContent: d.items.length + ' of ' + d.length + ' shown' })));
  }
  right.replaceChildren(...out);
};
const remove = async (what) => {
  try {
    if (!(await call('remove', what))) return;
    if (sel !== null && (what.key === sel || (what.prefix && sel.startsWith(what.prefix)))) { gen++; sel = null; cur = null; typed = false; $('right').replaceChildren(el('p', { className: 'note', textContent: 'The key was deleted.' })); }
    await scan();
  } catch (e) { $('lerr').textContent = e.message; $('lerr').hidden = false; }
};

// ---- dialog ----
const ask = (title, fields, save) => {
  $('dt').textContent = title; $('de').hidden = true; $('ds').disabled = false; const inputs = {};
  $('df').replaceChildren(...fields.flatMap((f) => {
    const x = f.options ? el('select', {}, ...f.options.map((o) => el('option', { value: o, textContent: o }))) : el(f.long ? 'textarea' : 'input', { spellcheck: false });
    x.id = 'f-' + f.id; x.value = f.value ?? f.options?.[0] ?? ''; x.disabled = !!f.off; inputs[f.id] = x;
    const l = el('label', { textContent: f.label, htmlFor: x.id }); return [l, x];
  }));
  $('dlg').querySelector('form').onsubmit = async (e) => {
    e.preventDefault(); $('ds').disabled = true; $('de').hidden = true;
    try { await save(Object.fromEntries(Object.entries(inputs).map(([k, x]) => [k, x.value]))); $('dlg').close(); } catch (err) { $('de').textContent = err.message; $('de').hidden = false; }
    $('ds').disabled = false;
  };
  $('dlg').showModal(); return inputs;
};
$('dc').onclick = () => $('dlg').close();
const seconds = (v) => { if (!/^\\d*$/.test(v.trim())) throw new Error('The time limit must be a whole number of seconds.'); return Number(v.trim() || 0); };
const editItem = (was) => {
  const d = cur, t = d.type, two = t === 'hash' || t === 'zset';
  const fields = [...(two ? [{ id: 'a', label: HEAD[t][0], value: was?.[0] }] : []), { id: 'b', label: two ? HEAD[t][1] : 'Value', long: t !== 'zset', value: was?.[t === 'set' ? 0 : 1] }];
  ask(was ? 'Edit entry' : t === 'list' ? 'Add entry at the end' : 'Add entry', fields, async (v) => {
    await call('write', { key: d.key, kind: t, was, now: t === 'set' ? [v.b] : t === 'list' ? [was?.[0] ?? '', v.b] : [v.a, v.b] }); await after();
  });
};
const editTtl = () => ask('Time limit', [{ id: 's', label: 'Seconds until the key is deleted (empty for no limit)', value: cur.ttl < 0 ? '' : String(Math.ceil(cur.ttl / 1000)) }], async (v) => { await call('ttl', { key: cur.key, seconds: seconds(v.s) }); await after(); });
const rename = () => ask('Rename key', [{ id: 'to', label: 'New name', value: cur.key }], async (v) => { if (v.to === cur.key) return; await call('rename', { key: cur.key, to: v.to }); await scan(); choose(v.to); });
$('new').onclick = () => {
  if (dirty()) return fail(new Error('You have changes that are not saved. Save or undo them first.'));
  const x = ask('Add key', [{ id: 'key', label: 'Name (use : to group, for example user:1:name)', value: sel && sel.includes(':') ? sel.slice(0, sel.lastIndexOf(':') + 1) : '' }, { id: 'kind', label: 'Type', options: DATA.types }, { id: 'a', label: 'Field or member (hash and zset)' }, { id: 'b', label: 'Value (a score for zset)', long: true }, { id: 'ttl', label: 'Time limit in seconds (optional)' }], async (v) => {
    await call('create', { key: v.key, kind: v.kind, item: [v.a, v.b], ttl: seconds(v.ttl) }); await scan(); choose(v.key);
  });
  const fit = () => { x.a.disabled = !['hash', 'zset'].includes(x.kind.value); }; x.kind.onchange = fit; fit();
};
window.addEventListener('message', (e) => {
  const m = e.data;
  if (m.type === 'reply') { const w = waiting.get(m.id); waiting.delete(m.id); if (w) m.error !== undefined ? w[1](new Error(m.error)) : w[0](m.value); }
  if (m.type === 'select') choose(m.key);
});
scan(); vscode.postMessage({ type: 'ready' });`;
