import * as vscode from 'vscode';
import { openConnectionForm } from './connectionForm';
import { ConnectionStore } from './connectionStore';
import { DriverPool } from './drivers';
import { ResultBlock, showResults } from './resultView';
import { checkForUpdates } from './updater';
import { DbNode, DbTreeProvider } from './treeProvider';

const QUERY_LANGS = ['sql', 'dbconnect-mongo'];

interface QueryTarget {
  connectionId: string;
  database?: string;
}

export function activate(ctx: vscode.ExtensionContext) {
  const store = new ConnectionStore(ctx);
  const pool = new DriverPool();
  const tree = new DbTreeProvider(store, pool);
  /** which connection/database each SQL document runs against */
  const targets = new Map<string, QueryTarget>();

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = 'dbConnect.selectConnection';
  const updateStatus = () => {
    const ed = vscode.window.activeTextEditor;
    if (!ed || !QUERY_LANGS.includes(ed.document.languageId)) return status.hide();
    const t = targets.get(ed.document.uri.toString());
    const cfg = t && store.get(t.connectionId);
    status.text = cfg ? `$(database) ${cfg.name}${t!.database ? ' / ' + t!.database : ''}` : '$(database) Select connection';
    status.show();
  };

  const pickTarget = async (): Promise<QueryTarget | undefined> => {
    const items = store.list().map((c) => ({ label: c.name, description: `${c.username}@${c.host}:${c.port}`, id: c.id }));
    if (!items.length) {
      vscode.window.showWarningMessage('No connections yet. Add one first.');
      return;
    }
    const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Select connection' });
    if (!pick) return;
    const database = await vscode.window.showInputBox({ prompt: 'Database (optional)', value: store.get(pick.id)?.database ?? '' });
    return { connectionId: pick.id, database: database || undefined };
  };

  const runSql = async (target: QueryTarget, sqls: string[], title: string) => {
    const cfg = await store.getWithPassword(target.connectionId);
    if (!cfg) return;
    const blocks: ResultBlock[] = [];
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: `Running on ${cfg.name}…` },
      async () => {
        try {
          const driver = await pool.get(cfg);
          for (const sql of sqls) {
            try {
              blocks.push({ sql, result: await driver.query(sql, target.database) });
            } catch (e) {
              blocks.push({ sql, error: (e as Error).message });
              break;
            }
          }
        } catch (e) {
          blocks.push({ sql: sqls.join(';\n'), error: (e as Error).message });
        }
      },
    );
    showResults(title, blocks);
  };

  const nodeArg = (n?: DbNode) => n?.connectionId;

  ctx.subscriptions.push(
    status,
    vscode.window.registerTreeDataProvider('dbConnect.connections', tree),
    vscode.window.onDidChangeActiveTextEditor(updateStatus),

    vscode.commands.registerCommand('dbConnect.addConnection', () => openConnectionForm(store)),
    vscode.commands.registerCommand('dbConnect.refreshAll', async () => {
      await pool.closeAll();
      for (const c of store.list()) await tree.reconnect(c.id);
      tree.refresh();
    }),
    vscode.commands.registerCommand('dbConnect.refresh', async (n?: DbNode) => {
      const id = nodeArg(n);
      if (id) await tree.reconnect(id);
    }),
    vscode.commands.registerCommand('dbConnect.editConnection', (n?: DbNode) => {
      const cfg = nodeArg(n) && store.get(nodeArg(n)!);
      if (cfg) openConnectionForm(store, cfg, (saved) => tree.reconnect(saved.id));
    }),
    vscode.commands.registerCommand('dbConnect.deleteConnection', async (n?: DbNode) => {
      const cfg = nodeArg(n) && store.get(nodeArg(n)!);
      if (!cfg) return;
      const ok = await vscode.window.showWarningMessage(`Delete connection "${cfg.name}"?`, { modal: true }, 'Delete');
      if (ok !== 'Delete') return;
      await pool.close(cfg.id);
      await store.remove(cfg.id);
    }),
    vscode.commands.registerCommand('dbConnect.newQuery', async (n?: DbNode) => {
      const target = n?.connectionId ? { connectionId: n.connectionId, database: n.database } : await pickTarget();
      if (!target) return;
      const type = store.get(target.connectionId)?.type;
      const doc = await vscode.workspace.openTextDocument({
        language: type === 'mongodb' ? 'dbconnect-mongo' : 'sql',
        content: type === 'mongodb' ? `db.getCollection("${n?.table ?? 'collection'}").find({}).limit(20)` : '',
      });
      targets.set(doc.uri.toString(), target);
      await vscode.window.showTextDocument(doc);
      updateStatus();
    }),
    vscode.commands.registerCommand('dbConnect.selectConnection', async () => {
      const ed = vscode.window.activeTextEditor;
      if (!ed) return;
      const t = await pickTarget();
      if (t) targets.set(ed.document.uri.toString(), t);
      updateStatus();
    }),
    vscode.commands.registerCommand('dbConnect.openTable', async (n?: DbNode) => {
      if (!n?.connectionId || !n.table) return;
      const cfg = await store.getWithPassword(n.connectionId);
      if (!cfg) return;
      const driver = await pool.get(cfg).catch((e) => {
        vscode.window.showErrorMessage(e.message);
        return undefined;
      });
      if (!driver) return;
      const limit = vscode.workspace.getConfiguration('dbConnect').get<number>('pageSize', 100);
      const sql = driver.previewQuery(n.table, limit);
      await runSql({ connectionId: n.connectionId, database: n.database }, [sql], n.table);
    }),
    vscode.commands.registerCommand('dbConnect.runQuery', async () => {
      const ed = vscode.window.activeTextEditor;
      if (!ed) return;
      const key = ed.document.uri.toString();
      let target = targets.get(key);
      if (!target) {
        target = await pickTarget();
        if (!target) return;
        targets.set(key, target);
        updateStatus();
      }
      const text = ed.selection.isEmpty ? ed.document.getText() : ed.document.getText(ed.selection);
      const sqls = splitSql(text);
      if (!sqls.length) return;
      await runSql(target, sqls, 'Query Result');
    }),
    vscode.commands.registerCommand('dbConnect.checkForUpdates', () => checkForUpdates(ctx, true)),
    { dispose: () => void pool.closeAll() },
  );
  updateStatus();
  if (vscode.workspace.getConfiguration('dbConnect').get<boolean>('checkForUpdates', true)) {
    void checkForUpdates(ctx, false);
  }
}

/** Split on top-level semicolons, ignoring those in quotes and comments. */
export function splitSql(text: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (quote) {
      cur += ch;
      if (ch === '\\' && quote !== '`') {
        cur += next ?? '';
        i++;
      } else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '-' && next === '-') {
      const end = text.indexOf('\n', i);
      i = end === -1 ? text.length : end;
      cur += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    if (ch === ';') {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

export function deactivate() {}
