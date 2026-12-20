// A stand-in for the parts of VS Code that the code under test uses, and settings for the databases.
const M = require('module');
const path = require('path');
const OUT = path.join(__dirname, '..', 'out') + path.sep;

/** what the user "does" in dialogs, and what was shown */
const ui = {
  picks: [], save: undefined, open: undefined, typed: undefined, answer: 0, shown: [], panel: undefined, savedDoc: undefined,
  get last() { return this.shown[this.shown.length - 1] ?? ''; },
};
const note = (kind) => async (text, opt, ...buttons) => {
  ui.shown.push(`${kind} ${text}${opt?.detail ? '\n' + opt.detail : ''}`);
  return opt?.modal && ui.answer !== undefined ? buttons[ui.answer] : undefined;
};
class EventEmitter {
  constructor() { this.f = []; this.event = (f) => (this.f.push(f), { dispose() {} }); }
  fire(x) { this.f.forEach((f) => f(x)); }
}
const vscode = {
  EventEmitter,
  env: {},
  Uri: { file: (f) => ({ fsPath: f }) },
  ThemeIcon: class {}, ThemeColor: class {},
  TreeItem: class { constructor(l, c) { this.label = l; this.collapsibleState = c; } },
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  DataTransferItem: class { constructor(v) { this.v = v; } async asString() { return this.v; } },
  CompletionItemKind: { Field: 4, Struct: 21, Keyword: 13, Operator: 23 }, CompletionTriggerKind: { Invoke: 0, TriggerCharacter: 1 },
  CompletionItem: class { constructor(l, k) { this.label = l; this.kind = k; } }, CompletionList: class { constructor(i, m) { this.items = i; this.isIncomplete = m; } },
  Range: class { constructor(a, b) { this.start = a; this.end = b; } },
  languages: { registerCompletionItemProvider: (_l, p) => { ui.completer = p; return { dispose() {} }; } },
  QuickPickItemKind: { Separator: -1 },
  ViewColumn: { Active: 1 },
  ProgressLocation: { Notification: 15, Window: 10 },
  window: {
    showQuickPick: async (list) => {
      const want = ui.picks.shift();
      const hit = (await list).find((i) => i.label === want || (want instanceof RegExp && want.test(i.label)));
      if (!hit) throw new Error(`"${want}" is not in the list: ${(await list).map((i) => i.label).join(', ')}`);
      return hit;
    },
    showInputBox: async () => ui.typed,
    showSaveDialog: async () => ({ fsPath: ui.save }),
    showOpenDialog: async () => [{ fsPath: ui.open }],
    showWarningMessage: note('ASK'), showErrorMessage: note('ERR'), showInformationMessage: note('INFO'),
    withProgress: (_o, f) => f({ report() {} }, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) }),
    createOutputChannel: () => ({ appendLine() {} }),
    createWebviewPanel: () => {
      const p = { webview: { postMessage: async (m) => { p.last = m; }, onDidReceiveMessage: (f) => { p.send = f; } }, visible: true, reveal() {}, onDidChangeViewState() {}, onDidDispose: (f) => { const before = p.dispose; p.dispose = () => { before?.(); f(); }; } };
      return (ui.panel = p);
    },
  },
  workspace: { onDidChangeConfiguration: () => ({ dispose() {} }),
    getConfiguration: () => ({ get: (_k, d) => d }) },
  commands: { executeCommand() {} },
};
const original = M._load;
M._load = (name, ...rest) => (name === 'vscode' ? vscode : original(name, ...rest));

// DB_TEST="mysql=3306 postgres=5432": databases to test on this machine. They are changed, so use throw-away ones.
const ports = Object.fromEntries((process.env.DB_TEST ?? '').split(/\s+/).filter(Boolean).map((x) => x.split('=')));
const users = { mysql: 'root', mariadb: 'root', postgres: 'postgres', sqlserver: 'sa', oracle: 'system', mongodb: '', redis: '' };
const password = process.env.DB_TEST_PASSWORD ?? '';
const config = (type, more = {}) => ({
  id: type, name: type, type, host: '127.0.0.1', port: Number(ports[type]), username: users[type],
  password: type === 'mongodb' ? '' : password, database: type === 'oracle' ? 'FREEPDB1' : undefined,
  ...(type === 'sqlserver' ? { ssl: true, sslAllowSelfSigned: true } : {}), ...more,
});

// The modules with the libraries packed in one file, made the same way as the file that users get.
let packed;
function load(name) {
  if (!packed) {
    const fs = require('fs');
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'dbc-pack-'));
    process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
    const contents = fs.readdirSync(OUT).filter((f) => f.endsWith('.js')).map((f) => `exports[${JSON.stringify(f.slice(0, -3))}] = require('./${f}');`).join('\n');
    require('esbuild').buildSync({ ...require('../esbuild').options, metafile: false, stdin: { contents, resolveDir: OUT }, outfile: path.join(dir, 'all.js') });
    packed = require(path.join(dir, 'all.js'));
  }
  return packed[name];
}

module.exports = { OUT, ui, vscode, ports, config, load };
