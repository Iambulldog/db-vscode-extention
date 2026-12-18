import * as vscode from 'vscode';
import { openConnectionForm } from './connectionForm';
import { ConnectionStore } from './connectionStore';
import { ConnectionConfig, QueryResult } from './types';
import { DriverPool } from './drivers';
import { actionLog } from './actionLog';
import { CellEdit, EditContext, ResultBlock, showResults } from './resultView';
import { checkForUpdates } from './updater';
import { DbNode, DbTreeProvider } from './treeProvider';

const QUERY_LANGS = ['sql', 'dbconnect-mongo', 'dbconnect-redis'];
const ActionLogViewId = 'dbConnect.actionOutput';

/** Turn the text typed in a grid cell back into the type of the value it replaces. */
function coerce(orig: unknown, text: string | null): unknown {
  if (text === null) return null;
  if (typeof orig === 'number') {
    const n = Number(text);
    if (text.trim() === '' || Number.isNaN(n)) throw new Error(`"${text}" is not a number.`);
    return n;
  }
  if (typeof orig === 'boolean') {
    if (/^(true|1)$/i.test(text)) return true;
    if (/^(false|0)$/i.test(text)) return false;
    throw new Error(`"${text}" is not true or false.`);
  }
  return text;
}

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

  const getDriver = async (cfg: ConnectionConfig) => {
    const t0 = Date.now();
    const fresh = !pool.has(cfg.id);
    try {
      const d = await pool.get(cfg);
      if (fresh) actionLog.log(`Connect ${cfg.name}`, `Connected to ${cfg.host}:${cfg.port}`, Date.now() - t0);
      return d;
    } catch (e) {
      actionLog.log(`Connect ${cfg.name}`, (e as Error).message, Date.now() - t0, false);
      throw e;
    }
  };

  const summary = (r: QueryResult) =>
    r.columns.length ? `${r.rows.length} row(s) returned` : `${r.affectedRows ?? 0} row(s) affected`;

  const runSql = async (target: QueryTarget, sqls: string[], title: string, tableEdit?: { table: string }) => {
    const cfg = await store.getWithPassword(target.connectionId);
    if (!cfg) return;
    const blocks: ResultBlock[] = [];
    actionLog.revealOnce();
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: `Running on ${cfg.name}…` },
      async () => {
        try {
          const driver = await getDriver(cfg);
          for (const sql of sqls) {
            const t0 = Date.now();
            try {
              const block: ResultBlock = { sql, result: await driver.query(sql, target.database) };
              blocks.push(block);
              actionLog.log(sql, summary(block.result!), Date.now() - t0);
            } catch (e) {
              blocks.push({ sql, error: (e as Error).message });
              actionLog.log(sql, (e as Error).message, Date.now() - t0, false);
              break;
            }
          }
          if (tableEdit && target.database !== undefined && blocks[0]?.result) {
            const keys = await driver.editInfo(target.database, tableEdit.table).catch(() => null);
            if (keys) {
              blocks[0].edit = { keys, columns: cfg.type === 'redis' ? ['value'] : undefined };
            }
          }
        } catch (e) {
          blocks.push({ sql: sqls.join(';\n'), error: (e as Error).message });
        }
      },
    );
    const onApply = tableEdit
      ? (bi: number, edits: CellEdit[]) => applyEdits(target, tableEdit.table, title, blocks, bi, edits)
      : undefined;
    showResults(title, blocks, onApply);
  };

  const lit = (v: unknown) =>
    v === null ? 'NULL' : typeof v === 'string' ? `'${v.length > 60 ? v.slice(0, 60) + '…' : v}'` : String(v);

  const applyEdits = async (
    target: QueryTarget,
    table: string,
    title: string,
    blocks: ResultBlock[],
    bi: number,
    edits: CellEdit[],
  ) => {
    const block = blocks[bi];
    const res = block?.result;
    if (!res || !block.edit || !edits.length) return;
    const cfg = await store.getWithPassword(target.connectionId);
    if (!cfg) return;
    // group by row, validate and coerce against the original values
    type Change = { key: Record<string, unknown>; changes: Record<string, unknown>; label: string };
    const byRow = new Map<number, Change>();
    try {
      for (const e of edits) {
        const row = res.rows[e.row];
        const col = res.columns[e.col];
        if (!row || !col || block.edit.keys.includes(col)) throw new Error('This cell cannot be edited.');
        let ch = byRow.get(e.row);
        if (!ch) {
          const key: Record<string, unknown> = {};
          for (const k of block.edit.keys) {
            if (row[k] === null || row[k] === undefined) throw new Error(`Row ${e.row + 1} has no value for key column "${k}".`);
            key[k] = row[k];
          }
          ch = { key, changes: {}, label: block.edit.keys.map((k) => `${k} = ${lit(row[k])}`).join(' AND ') };
          byRow.set(e.row, ch);
        }
        ch.changes[col] = coerce(row[col], e.value);
      }
    } catch (err) {
      vscode.window.showErrorMessage((err as Error).message);
      return;
    }
    const lines = [...byRow.values()].map(
      (c) => `UPDATE ${table} SET ${Object.entries(c.changes).map(([k, v]) => `${k} = ${lit(v)}`).join(', ')} WHERE ${c.label}`,
    );
    const answer = await vscode.window.showWarningMessage(
      `Apply ${edits.length} change(s) to "${table}" on ${cfg.name}?`,
      { modal: true, detail: lines.join('\n') },
      'Apply',
    );
    if (answer !== 'Apply') return;

    let done = 0;
    try {
      const driver = await getDriver(cfg);
      for (const c of byRow.values()) {
        const t0 = Date.now();
        const label = `UPDATE ${table} SET ${Object.keys(c.changes).join(', ')} WHERE ${c.label}`;
        try {
          const n = await driver.updateRow(target.database ?? '', table, c.key, c.changes);
          if (n !== 1) throw new Error(`Expected to change 1 row but ${n} changed. The row may have been modified or deleted.`);
          done++;
          actionLog.log(label, '1 row updated', Date.now() - t0);
        } catch (e) {
          actionLog.log(label, (e as Error).message, Date.now() - t0, false);
          throw e;
        }
      }
      vscode.window.showInformationMessage(`${done} row(s) updated in "${table}".`);
    } catch (err) {
      vscode.window.showErrorMessage(`Update failed after ${done} of ${byRow.size} row(s): ${(err as Error).message}`);
    }
    // reload the table so the grid shows what is really stored
    const limit = vscode.workspace.getConfiguration('dbConnect').get<number>('pageSize', 100);
    const driver = await getDriver(cfg).catch(() => undefined);
    if (driver) await runSql(target, [driver.previewQuery(table, limit)], title, { table });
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
      const content =
        type === 'mongodb' ? `db.getCollection("${n?.table ?? 'collection'}").find({}).limit(20)`
        : type === 'redis' ? (n?.table ? `GET ${JSON.stringify(n.table)}` : 'PING')
        : '';
      const doc = await vscode.workspace.openTextDocument({
        language: type === 'mongodb' ? 'dbconnect-mongo' : type === 'redis' ? 'dbconnect-redis' : 'sql',
        content,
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
      const driver = await getDriver(cfg).catch((e) => {
        vscode.window.showErrorMessage(e.message);
        return undefined;
      });
      if (!driver) return;
      const limit = vscode.workspace.getConfiguration('dbConnect').get<number>('pageSize', 100);
      const sql = driver.previewQuery(n.table, limit);
      await runSql({ connectionId: n.connectionId, database: n.database }, [sql], n.table, { table: n.table });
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
    vscode.window.registerWebviewViewProvider(ActionLogViewId, actionLog, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand('dbConnect.clearActionOutput', () => actionLog.clear()),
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
