import * as vscode from 'vscode';
import type { DbNode, DbTreeProvider } from './treeProvider';

/** what the search row of each level says */
export const SEARCH: Record<string, string> = { connections: 'Search connections…', databases: 'Search databases…', tables: 'Search tables…' };

export interface Found extends vscode.QuickPickItem {
  node: DbNode;
}

/** Their tables are of no use here, and there are many. */
const SYSTEM = /^(information_schema|performance_schema|sys)$/i;
/** PostgreSQL needs a connection for each database */
const PG_MOST = 20;
/** more lines would make typing slow */
const MOST = 20_000;

/**
 * What fits from the first letter on: names that begin with the text, then names with a word that begins with it, then names that hold it.
 * The place (kind, address, folder) counts only for a further word, as in "orders shop", or for three letters or more.
 */
export function rank<T extends { label: string; description?: string }>(items: T[], text: string): T[] {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return items;
  const whole = words.join(' ');
  const groups: T[][] = [[], [], [], []];
  for (const x of items) {
    const name = x.label.toLowerCase();
    const place = (x.description ?? '').toLowerCase();
    const at = name.indexOf(whole);
    if (at === 0) groups[0].push(x);
    else if (at > 0) groups[[...name.matchAll(/[\s_.\-:/]/g)].some((m) => name.startsWith(whole, m.index + 1)) ? 1 : 2].push(x);
    else if (words.every((w) => name.includes(w) || ((words.length > 1 || w.length > 2) && place.includes(w)))) groups[name.startsWith(words[0]) ? 0 : 3].push(x);
  }
  return groups.flatMap((g) => g.sort((a, b) => a.label.localeCompare(b.label)));
}

/** Every connection at once, then the databases and tables of those that are connected. Nothing new is connected. */
export async function gather(tree: DbTreeProvider, add: (items: Found[]) => void, stopped: () => boolean): Promise<void> {
  const all = tree.connections();
  add(all.map(({ node, icon, text }) => ({ label: node.label, description: text, iconPath: icon, node })));
  let count = all.length;
  await Promise.all(all.filter((c) => c.connected).map(async ({ node, name, type }) => {
    // one server that does not answer must not hide the others
    const list = await tree.databasesIn(node.connectionId!).catch((): DbNode[] => []);
    if (stopped()) return;
    count += list.length;
    add(list.map((n) => ({ label: n.label, description: `database · ${name}`, iconPath: new vscode.ThemeIcon('symbol-namespace'), node: n })));
    for (const [i, db] of list.entries()) {
      if (stopped() || count >= MOST) return;
      if (SYSTEM.test(db.database!)) continue;
      if (type === 'postgres' && i >= PG_MOST) return;
      // a database that this user may not open must not hide the others
      const tables = (await tree.tablesOf(db).catch(() => [])).slice(0, MOST - count);
      count += tables.length;
      if (!stopped()) add(tables.map((n) => ({ label: n.label, description: `${db.label} · ${name}`, iconPath: new vscode.ThemeIcon('table'), node: n })));
    }
  }));
}

/** Go to a row: a table opens, anything else is shown and opened in the tree. */
async function go(tree: DbTreeProvider, view: vscode.TreeView<DbNode>, n: DbNode) {
  if (n.kind === 'table') return void vscode.commands.executeCommand('dbConnect.openTable', n);
  tree.unhide(n);
  await Promise.resolve(view.reveal(n, { select: true, focus: true, expand: true })).catch((e: Error) => vscode.window.showErrorMessage(`It could not be shown: ${e.message}`));
}

/** A search row of the tree: what is typed filters the rows below it at once. The filter stays until it is cleared. */
export function filterRows(tree: DbTreeProvider, view: vscode.TreeView<DbNode>, row: DbNode) {
  const scope = row.scope!;
  const box = vscode.window.createInputBox();
  box.title = `${SEARCH[row.level ?? '']}${row.place ? ` in ${row.place}` : ''}`;
  box.placeholder = 'Type a name. The sidebar shows what fits.';
  box.prompt = 'Enter opens the first one. The list stays filtered until you press ✕ on its row.';
  box.value = tree.filterOf(scope);
  let timer: NodeJS.Timeout | undefined;
  const apply = () => {
    clearTimeout(timer);
    tree.setFilter(scope, box.value);
  };
  box.onDidChangeValue(() => {
    clearTimeout(timer);
    timer = setTimeout(apply, 150);
  });
  box.onDidHide(() => {
    apply();
    box.dispose();
  });
  box.onDidAccept(() => {
    apply();
    const n = box.value.trim() ? tree.best(scope) : undefined;
    box.hide();
    if (n) void go(tree, view, n);
  });
  box.show();
}

/** Find a connection, a database or a table by its name and go there. */
export function searchTree(tree: DbTreeProvider, view: vscode.TreeView<DbNode>) {
  const pick = vscode.window.createQuickPick<Found>();
  pick.placeholder = 'Type the name of a connection, database or table';
  pick.title = 'Search. Databases and tables are found in connections that are connected.';
  pick.keepScrollPosition = true;
  let items: Found[] = [];
  let closed = false;
  let timer: NodeJS.Timeout | undefined;
  // chosen by us already, so the box must not leave out what it would not find itself
  const shown = (x: Found): Found => ({ ...x, alwaysShow: true });
  // the first line is the best one until the user goes to another
  let moved = false;
  const show = () => {
    timer = undefined;
    if (closed) return;
    const at = pick.activeItems[0];
    const list = rank(items, pick.value);
    pick.items = pick.value.trim() ? list.map(shown) : list;
    const same = at && pick.value && pick.items.find((x) => x.node === at.node);
    if (same && moved) pick.activeItems = [same];
  };
  pick.onDidChangeActive((a) => { moved = !!a[0] && a[0].node !== pick.items[0]?.node; });
  pick.onDidChangeValue(() => { moved = false; show(); });
  pick.onDidHide(() => {
    closed = true;
    clearTimeout(timer);
    pick.dispose();
  });
  pick.onDidAccept(() => {
    const n = pick.selectedItems[0]?.node;
    if (!n) return;
    pick.hide();
    void go(tree, view, n);
  });
  pick.busy = true;
  pick.show();
  void gather(tree, (more) => {
    items = [...items, ...more];
    if (!pick.items.length) show();
    else timer ??= setTimeout(show, 250);
  }, () => closed).catch(() => undefined).finally(() => { if (!closed) pick.busy = false; });
}
