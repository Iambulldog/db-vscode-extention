import * as vscode from 'vscode';
import { actionLog } from './actionLog';

export interface SavedQuery {
  sql: string;
  connectionId: string;
  /** name of the connection when it ran, for the list */
  connection: string;
  database?: string;
  language: string;
  /** only for queries the user saved */
  name?: string;
  at: number;
}

const HISTORY = 'dbConnect.history';
const SAVED = 'dbConnect.savedQueries';
const flat = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Queries that ran, and queries kept under a name. Text that looks like it holds a password is never stored. */
export class QueryHistory {
  constructor(private readonly state: vscode.Memento) {}

  private size() {
    const n = Number(vscode.workspace.getConfiguration('dbConnect').get('queryHistorySize', 200));
    return Number.isInteger(n) ? Math.min(Math.max(n, 0), 1000) : 200;
  }
  private list(key: string) {
    return this.state.get<SavedQuery[]>(key, []);
  }
  private safe(sql: string) {
    return sql.length <= 8000 && actionLog.mask(sql) === sql;
  }

  async add(q: Omit<SavedQuery, 'at' | 'name'>) {
    const max = this.size();
    if (!max) {
      if (this.list(HISTORY).length) await this.state.update(HISTORY, []);
      return;
    }
    if (!q.sql.trim() || !this.safe(q.sql)) return;
    const same = (x: SavedQuery) => x.sql === q.sql && x.connectionId === q.connectionId && x.database === q.database;
    await this.state.update(HISTORY, [{ ...q, at: Date.now() }, ...this.list(HISTORY).filter((x) => !same(x))].slice(0, max));
  }

  /** Returns false when the user stopped. */
  async save(q: Omit<SavedQuery, 'at' | 'name'>): Promise<boolean> {
    if (!q.sql.trim()) throw new Error('The query is empty.');
    if (!this.safe(q.sql)) throw new Error('This query was not saved: it looks like it holds a password, or it is longer than 8000 characters. Save it as a file instead.');
    const all = this.list(SAVED);
    const name = (await vscode.window.showInputBox({ prompt: 'Name for this query', value: flat(q.sql).slice(0, 60), validateInput: (v) => (v.trim() ? undefined : 'Type a name.') }))?.trim();
    if (!name) return false;
    if (all.some((x) => x.name === name) && (await vscode.window.showWarningMessage(`Replace the saved query "${name}"?`, { modal: true }, 'Replace')) !== 'Replace') return false;
    await this.state.update(SAVED, [{ ...q, name, at: Date.now() }, ...this.list(SAVED).filter((x) => x.name !== name)]);
    return true;
  }

  /** Shows a list. The chosen query is returned; nothing runs. */
  pick(saved: boolean): Promise<SavedQuery | undefined> {
    const key = saved ? SAVED : HISTORY;
    const box = vscode.window.createQuickPick<vscode.QuickPickItem & { q: SavedQuery }>();
    const keep = { iconPath: new vscode.ThemeIcon('save'), tooltip: 'Save under a name' };
    const drop = { iconPath: new vscode.ThemeIcon('trash'), tooltip: 'Delete from this list' };
    const clear = { iconPath: new vscode.ThemeIcon('clear-all'), tooltip: 'Delete the whole history' };
    const fill = () => {
      box.items = this.list(key).map((q) => ({
        label: q.name ?? flat(q.sql).slice(0, 120),
        description: `${q.connection}${q.database ? ' / ' + q.database : ''}`,
        detail: q.name ? flat(q.sql).slice(0, 200) : new Date(q.at).toLocaleString(),
        buttons: saved ? [drop] : [keep, drop],
        q,
      }));
    };
    fill();
    box.placeholder = box.items.length ? (saved ? 'Open a saved query (it does not run yet)' : 'Open a query from the history (it does not run yet)') : saved ? 'No saved queries yet. Use "Save Query…" in a query editor.' : 'No queries have run yet.';
    box.matchOnDescription = box.matchOnDetail = true;
    if (!saved && box.items.length) box.buttons = [clear];
    return new Promise((resolve) => {
      let busy = false;
      box.onDidTriggerItemButton(async (e) => {
        busy = true;
        try {
          if (e.button === keep) await this.save(e.item.q);
          else if (!saved || (await vscode.window.showWarningMessage(`Delete the saved query "${e.item.q.name}"?`, { modal: true }, 'Delete')) === 'Delete') {
            const gone = JSON.stringify(e.item.q);
            await this.state.update(key, this.list(key).filter((x) => JSON.stringify(x) !== gone));
          }
        } catch (err) {
          void vscode.window.showErrorMessage((err as Error).message);
        }
        busy = false;
        fill();
        box.show();
      });
      box.onDidTriggerButton(async () => {
        box.hide();
        if ((await vscode.window.showWarningMessage('Delete the whole query history? Saved queries stay.', { modal: true }, 'Delete')) === 'Delete') await this.state.update(HISTORY, []);
      });
      box.onDidAccept(() => {
        const q = box.selectedItems[0]?.q;
        resolve(q);
        box.hide();
      });
      box.onDidHide(() => {
        if (busy) return; // a question is open; the list comes back after it
        resolve(undefined);
        box.dispose();
      });
      box.show();
    });
  }
}
