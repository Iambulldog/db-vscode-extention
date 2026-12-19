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
  createTreeView: () => ({ dispose() {} }),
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
  await t.test('read-only counts at once, also when it was turned on in another window', async () => {
    await store.save({ ...(await store.getWithPassword('live')), readOnly: true });
    const page = await run('CREATE TABLE dbc_ui (a INT)');
    assert.match(page, /read-only, so nothing was changed/);
  });
});
