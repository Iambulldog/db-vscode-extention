// The whole extension with a stand-in for VS Code and a real PostgreSQL: production questions, Stop and the history.
const assert = require('node:assert');
const { test } = require('node:test');
const { ui, vscode, ports, config, load } = require('./helper');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, what) => { for (const end = Date.now() + 10000; Date.now() < end; await wait(20)) if (await f()) return; throw new Error(`timeout: ${what}`); };
const commands = new Map();
const context = {};
let box;
Object.assign(vscode.commands, {
  registerCommand: (name, f) => (commands.set(name, f), { dispose() {} }),
  executeCommand: async (name, ...a) => (name === 'setContext' ? void (context[a[0]] = a[1]) : commands.get(name)?.(...a)),
});
Object.assign(vscode, { StatusBarAlignment: { Left: 1 } });
Object.assign(vscode.window, {
  createTreeView: () => ({ dispose() {}, onDidExpandElement: () => ({ dispose() {} }), onDidCollapseElement: () => ({ dispose() {} }) }),
  createStatusBarItem: () => (ui.status = { show() {}, hide() {}, dispose() {} }),
  registerWebviewViewProvider: () => ({ dispose() {} }),
  onDidChangeActiveTextEditor: () => ({ dispose() {} }),
  showTextDocument: async (document) => (vscode.window.activeTextEditor = { document, selection: { isEmpty: true } }),
  createQuickPick: () => {
    const on = {};
    const ev = (n) => (f) => { on[n] = f; };
    return (box = { items: [], selectedItems: [], on, show() {}, dispose() {}, hide() { on.hide?.(); }, onDidTriggerItemButton: ev('item'), onDidTriggerButton: ev('button'), onDidAccept: ev('accept'), onDidHide: ev('hide') });
  },
});
let docs = 0;
vscode.workspace.openTextDocument = async ({ language, content }) => { const uri = `untitled:${++docs}`; return { uri: { toString: () => uri }, languageId: language, getText: () => content }; };
vscode.workspace.getConfiguration = () => ({ get: (k, d) => (k === 'checkForUpdates' ? false : d) });

test('production, stop and history', { skip: !ports.postgres && 'postgres is not in DB_TEST' }, async (t) => {
  const state = new Map(), secrets = new Map();
  const ctx = {
    subscriptions: [], extension: { packageJSON: { version: '0' } },
    globalState: { get: (k, d) => (state.has(k) ? JSON.parse(state.get(k)) : d), update: async (k, v) => void state.set(k, JSON.stringify(v)) },
    secrets: { get: async (k) => secrets.get(k), store: async (k, v) => void secrets.set(k, v), delete: async (k) => void secrets.delete(k) },
  };
  await load('extension').activate(ctx);
  t.after(() => ctx.subscriptions.forEach((s) => s.dispose()));
  const store = new (load('connectionStore').ConnectionStore)(ctx);
  await store.save({ ...config('postgres'), id: 'live', name: 'Live', production: true, database: 'postgres' });

  const open = async (content) => {
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language: 'sql', content }));
    ui.shown.length = 0;
    if (ui.panel) ui.panel.webview.html = ''; // results share one page
    ui.picks = [/Live/];
    ui.typed = 'postgres'; // the database
  };
  const run = async (content) => { await open(content); await commands.get('dbConnect.runQuery')(); return ui.panel.webview.html; };
  const asked = () => ui.shown.filter((x) => x.startsWith('ASK'));

  await t.test('reading is not asked about, and the page is marked', async () => {
    const page = await run('SELECT 41 + 1 AS answer');
    assert(page.includes('>42<') && page.includes('PRODUCTION Live'));
    assert.deepEqual(asked(), []);
    assert.match(ui.status.text, /PRODUCTION Live/);
  });
  await t.test('changes are asked about first', async () => {
    await run('DROP TABLE IF EXISTS dbc_ui; CREATE TABLE dbc_ui (a INT); INSERT INTO dbc_ui VALUES (1), (2)');
    assert.equal(asked().length, 1);
    ui.answer = undefined; // Cancel
    assert.equal(await run('SELECT 1; DELETE FROM dbc_ui'), '');
    assert.match(asked()[0], /PRODUCTION "Live"[\s\S]*DELETE without WHERE/);
    ui.answer = 0;
    assert((await run('SELECT COUNT(*) AS n FROM dbc_ui')).includes('>2<'));
    await run('DELETE FROM dbc_ui WHERE a = 1');
    assert(!/without WHERE/.test(asked()[0]));
    assert((await run('SELECT COUNT(*) AS n FROM dbc_ui')).includes('>1<'));
    await run('DROP TABLE dbc_ui');
  });
  await t.test('stop ends the query and what follows it', async () => {
    await open('SELECT pg_sleep(30); SELECT 77 AS after_it');
    const t0 = Date.now();
    const done = commands.get('dbConnect.runQuery')();
    await until(() => context['dbConnect.running'], 'running');
    await wait(300);
    await commands.get('dbConnect.stopQuery')();
    await done;
    assert(Date.now() - t0 < 8000);
    assert(ui.panel.webview.html.includes('Stopped by you') && !ui.panel.webview.html.includes('>77<'));
    assert.equal(context['dbConnect.running'], false);
    assert((await run('SELECT 5 AS five')).includes('>5<'));
  });
  await t.test('history: newest first, no passwords, nothing runs by itself', async () => {
    await run("ALTER ROLE nobody_here PASSWORD 'Hidden-Word-1'");
    assert(![...state.values()].join().includes('Hidden-Word-1'));
    const picked = commands.get('dbConnect.queryHistory')();
    assert.equal(box.items[0].q.sql, 'SELECT 5 AS five');
    ui.panel.webview.html = '';
    box.selectedItems = [box.items[0]];
    box.on.accept();
    await picked;
    assert.equal(vscode.window.activeTextEditor.document.getText(), 'SELECT 5 AS five');
    assert.equal(ui.panel.webview.html, '');
    ui.typed = 'five';
    await commands.get('dbConnect.saveQuery')();
    void commands.get('dbConnect.savedQueries')();
    assert.deepEqual(box.items.map((i) => i.label), ['five']);
    box.hide();
  });
  await t.test('foreign key and back; tables open while a query runs', async () => {
    await run('DROP TABLE IF EXISTS dbc_child, dbc_parent; CREATE TABLE dbc_parent (id INT PRIMARY KEY, word TEXT); CREATE TABLE dbc_child (id INT PRIMARY KEY, parent INT CONSTRAINT up REFERENCES dbc_parent); INSERT INTO dbc_parent VALUES (7, $$seven$$), (8, $$eight$$); INSERT INTO dbc_child VALUES (1, 8), (2, NULL)');
    await open('SELECT pg_sleep(30)');
    const slow = commands.get('dbConnect.runQuery')();
    await until(() => context['dbConnect.running'], 'running');
    await wait(200);
    const t0 = Date.now();
    await commands.get('dbConnect.openTable')({ kind: 'table', connectionId: 'live', database: 'postgres', table: 'dbc_child', label: 'dbc_child' });
    assert(Date.now() - t0 < 5000);
    const html = () => ui.panel.webview.html;
    assert.equal(html().match(/data-fk="up"/g).length, 1); // not on NULL
    await ui.panel.send({ type: 'follow', link: 'up', row: 0 });
    assert(html().includes('>eight<') && !html().includes('>seven<') && html().includes('← dbc_child'), html().slice(-3000));
    await ui.panel.send({ type: 'back' });
    assert(html().includes('data-fk="up"') && !html().includes('id="back"'));
    await commands.get('dbConnect.stopQuery')();
    await slow;
  });
  await t.test('names are suggested in a query that has a connection', async () => {
    const ask = async (text, how = { triggerKind: 0 }) => {
      const doc = { ...vscode.window.activeTextEditor.document, getText: () => text, offsetAt: (p) => p, positionAt: (p) => p };
      const r = await ui.completer.provideCompletionItems(doc, text.length, { isCancellationRequested: false }, how);
      return r?.items.map((i) => i.insertText);
    };
    assert.deepEqual(await ask('SELECT 1; SELECT c.par FROM x; SELECT * FROM dbc_chi'), ['dbc_child']);
    assert.deepEqual(await ask('SELECT * FROM dbc_child c WHERE c.', { triggerKind: 1, triggerCharacter: '.' }), ['id', 'parent']);
    assert.equal(await ask('SELECT * FROM dbc_child WHERE id = 1 ', { triggerKind: 1, triggerCharacter: ' ' }), undefined);
    await run('ALTER TABLE dbc_child ADD COLUMN fresh INT');
    assert.deepEqual(await ask('SELECT * FROM dbc_child c WHERE c.fr'), ['fresh']); // a change is seen at once
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language: 'sql', content: '' }));
    assert.equal(await ask('SELECT * FROM dbc_chi'), undefined); // no connection chosen
  });
  await t.test('sessions page', async () => {
    const results = ui.panel;
    await commands.get('dbConnect.processes')({ connectionId: 'live' });
    const page = ui.panel;
    await page.send({ type: 'auto', on: true });
    assert.equal(page.last.type, 'list', JSON.stringify(page.last));
    assert(page.last.list.length >= 1);
    page.dispose();
    ui.panel = results;
    await run('DROP TABLE dbc_child, dbc_parent');
  });
  await t.test('read-only counts at once, also when it was turned on in another window', async () => {
    await store.save({ ...(await store.getWithPassword('live')), readOnly: true });
    const page = await run('CREATE TABLE dbc_ui (a INT)');
    assert.match(page, /read-only, so nothing was changed/);
  });
});
