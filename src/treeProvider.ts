import * as vscode from 'vscode';
import { actionLog } from './actionLog';
import { ConnectionStore } from './connectionStore';
import { DeadlineError, withDeadline } from './batch';
import { Driver, DriverPool } from './drivers';
import { PgNode, pgChildren } from './pgTree';
import { groupKeys } from './redisKeys';
import { SEARCH, rank } from './treeSearch';
import { ConnectionConfig, TYPE_LABELS } from './types';

export type NodeKind = 'group' | 'connection' | 'database' | 'table' | 'keyGroup' | 'databases' | 'pg' | 'empty' | 'column' | 'error' | 'search';

export interface DbNode {
  kind: NodeKind;
  connectionId?: string;
  group?: string;
  database?: string;
  table?: string;
  /** Redis: the keys inside a group, and the part of the name before them */
  keys?: string[];
  prefix?: string;
  /** PostgreSQL: place in the object tree */
  pg?: PgNode;
  /** databases listed under the Databases row */
  names?: string[];
  /** search row: which list it filters, what that list holds, and where it is */
  scope?: string;
  level?: string;
  place?: string;
  label: string;
  detail?: string;
}

/** Say that a list is empty, so it does not look like something failed. */
const orEmpty = (nodes: DbNode[]): DbNode[] => (nodes.length ? nodes : [{ kind: 'empty', label: '', detail: 'Nothing here' }]);

const NOTHING: DbNode = { kind: 'empty', label: '', detail: 'Nothing was found' };

const foldKey = (n: DbNode) => [n.kind, n.group ?? n.connectionId, n.database ?? ''].join('/');

/** The list below a row, if it has a search row: databases of a connection, tables of a database or of a PostgreSQL schema. */
const scopeOf = (n: DbNode): string | undefined => {
  if (n.kind === 'connection' || n.kind === 'databases') return n.connectionId;
  if (n.kind === 'database') return `${n.connectionId}/${n.database}`;
  return n.kind === 'pg' && n.pg!.list === 'Tables' && n.pg!.schema !== undefined ? `${n.connectionId}/${n.database}/${n.pg!.schema}` : undefined;
};

/** how long a list may take before the sidebar says that nothing came */
const LIST_MS = 45_000;

const DRAG = 'application/vnd.code.tree.dbconnect.connections';

export class DbTreeProvider implements vscode.TreeDataProvider<DbNode>, vscode.TreeDragAndDropController<DbNode> {
  readonly dragMimeTypes = [DRAG];
  readonly dropMimeTypes = [DRAG];
  private readonly emitter = new vscode.EventEmitter<DbNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private versions = new Map<string, string>();
  private connected = new Set<string>();
  /** PostgreSQL: the row that holds the databases, as it was last listed */
  private lists = new Map<string, DbNode>();

  /** what is typed in the search rows; the key is the list: '' = connections, a connection, or a database (and schema) in it */
  private filters = new Map<string, string>();
  /** the whole lists, and the row each one is below, as last listed */
  private rows = new Map<string, DbNode[]>();
  private parents = new Map<string, DbNode>();
  private reuse = new Set<string>();
  /** rows that the user opened or closed: the sidebar forgets that for rows that a search hides */
  private folds = new Map<string, boolean>();

  constructor(
    private readonly store: ConnectionStore,
    private readonly pool: DriverPool,
  ) {
    store.onDidChange(() => this.refresh());
  }

  refresh(node?: DbNode) {
    this.reuse.clear();
    this.emitter.fire(node);
  }

  /** the user opened or closed a row */
  folded(n: DbNode, open: boolean) {
    // folders are opened by the search and go back to what they were
    if (n.kind === 'group' && this.filters.has('')) return;
    this.folds.set(foldKey(n), open);
  }

  filterOf(scope: string): string {
    return this.filters.get(scope) ?? '';
  }

  /** show only the rows of one list that fit; '' shows all */
  setFilter(scope: string, text: string) {
    const t = text.trim();
    if (t === this.filterOf(scope)) return;
    if (t) this.filters.set(scope, t);
    else this.filters.delete(scope);
    // the rows are known, so that each letter does not ask the server again
    if (this.rows.has(scope)) this.reuse.add(scope);
    this.emitter.fire(this.parents.get(scope));
  }

  /** the first row that fits, for Enter in the search */
  best(scope: string): DbNode | undefined {
    if (!scope) return this.matching().map((c) => this.connNode(c))[0];
    return rank(this.rows.get(scope) ?? [], this.filterOf(scope))[0];
  }

  /** a filter must not hide a row that is to be shown */
  unhide(n: DbNode) {
    const gone = (scope: string, fits: boolean) => !fits && this.filters.delete(scope);
    const a = gone('', this.matching().some((c) => c.id === n.connectionId));
    const b = n.kind === 'database' && gone(n.connectionId!, rank([n], this.filterOf(n.connectionId!)).length > 0);
    if (a || b) this.refresh();
  }

  private matching(): ConnectionConfig[] {
    return rank(this.store.list().map((c) => ({ label: c.name, description: [TYPE_LABELS[c.type], c.host, c.group].filter(Boolean).join(' '), c })), this.filterOf('')).map((x) => x.c);
  }

  private searchRow(scope: string, level: string, fit: number, all: number, at?: DbNode, place?: string): DbNode {
    const text = this.filterOf(scope);
    return { kind: 'search', scope, level, place, connectionId: at?.connectionId, database: at?.database, label: text || SEARCH[level], detail: text ? `${fit} of ${all} ${level}` : undefined };
  }

  /** A list with its search row, and only what fits. A list of one has nothing to search. */
  private searchable(scope: string, level: string, at: DbNode, nodes: DbNode[]): DbNode[] {
    this.rows.set(scope, nodes);
    this.parents.set(scope, at);
    if (nodes.length < 2 && !this.filters.has(scope)) return orEmpty(nodes);
    const fit = rank(nodes, this.filterOf(scope));
    const place = at.kind === 'databases' ? this.store.get(at.connectionId!)?.name : at.pg?.schema ? `${at.database} · ${at.pg.schema}` : at.label;
    return [this.searchRow(scope, level, fit.length, nodes.length, at, place), ...(fit.length ? fit : [NOTHING])];
  }

  private async databasesOf(cfg: ConnectionConfig): Promise<string[]> {
    // Oracle: the Database field is a service name, not a schema, so schemas are always listed
    return cfg.database && cfg.type !== 'oracle' ? [cfg.database] : (await this.pool.browse(cfg)).databases();
  }

  /** needed to show a row that was searched for */
  getParent(n: DbNode): DbNode | undefined {
    const cfg = n.connectionId ? this.store.get(n.connectionId) : undefined;
    if (!cfg) return undefined;
    if (n.kind === 'connection') return cfg.group ? { kind: 'group', group: cfg.group, label: cfg.group } : undefined;
    if (n.kind === 'database' && cfg.type === 'postgres') return this.lists.get(cfg.id);
    return n.kind === 'database' || n.kind === 'databases' ? this.connNode(cfg) : undefined;
  }

  /** every connection, for the search */
  connections() {
    return this.store.list().map((c) => ({
      node: this.connNode(c), name: c.name, type: c.type, connected: this.connected.has(c.id), icon: this.iconOf(c),
      text: [c.production && 'PRODUCTION', TYPE_LABELS[c.type], `${c.username ? c.username + '@' : ''}${c.host}:${c.port}`, c.group].filter(Boolean).join(' · '),
    }));
  }

  /** databases for the search, whatever the tree shows now */
  async databasesIn(id: string): Promise<DbNode[]> {
    const cfg = await this.store.getWithPassword(id);
    return cfg ? this.databaseNodes(id, await withDeadline(LIST_MS, this.databasesOf(cfg))) : [];
  }

  /** Tables for the search; Redis keys are left out. Every PostgreSQL database needs its own connection, so these are made apart and close by themselves. */
  async tablesOf(n: DbNode): Promise<DbNode[]> {
    const cfg = await this.store.getWithPassword(n.connectionId!);
    if (!cfg || cfg.type === 'redis') return [];
    const driver = await this.pool.browse(cfg, cfg.type === 'postgres');
    return (await withDeadline(LIST_MS, driver.tables(n.database!))).map((t) => ({ kind: 'table', connectionId: cfg.id, database: n.database, table: t, label: driver.displayName(t) }));
  }

  private iconOf(cfg: ConnectionConfig) {
    return new vscode.ThemeIcon(`dbconnect-${cfg.type}`, cfg.production ? new vscode.ThemeColor('charts.red') : this.connected.has(cfg.id) ? new vscode.ThemeColor('charts.green') : undefined);
  }

  handleDrag(nodes: readonly DbNode[], data: vscode.DataTransfer) {
    const ids = nodes.filter((n) => n.kind === 'connection').map((n) => n.connectionId);
    if (ids.length) data.set(DRAG, new vscode.DataTransferItem(JSON.stringify(ids)));
  }

  /** On a folder: into it. On a connection, or something inside one: next to it. On the empty part: out of every folder. */
  async handleDrop(target: DbNode | undefined, data: vscode.DataTransfer) {
    const item = data.get(DRAG);
    if (!item) return;
    const beside = target?.connectionId;
    const group = beside ? this.store.get(beside)?.group : target?.group;
    for (const id of JSON.parse(await item.asString()) as string[]) await this.store.move(id, group, beside);
  }

  async reconnect(id: string) {
    await this.pool.close(id);
    this.connected.delete(id);
    this.versions.delete(id);
    this.refresh();
  }

  getTreeItem(n: DbNode): vscode.TreeItem {
    const collapsible =
      n.kind === 'column' || n.kind === 'error' || n.kind === 'empty' || n.kind === 'search' || (n.kind === 'pg' && (n.pg!.kind === 'item' || n.pg!.kind === 'routine'))
        ? vscode.TreeItemCollapsibleState.None
        : vscode.TreeItemCollapsibleState.Collapsed;
    const item = new vscode.TreeItem(n.label, collapsible);
    item.contextValue = n.kind;
    switch (n.kind) {
      case 'group':
        item.iconPath = new vscode.ThemeIcon('folder');
        item.collapsibleState = !this.filters.has('') && this.folds.get(foldKey(n)) === false ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.Expanded;
        // a row with another id is new for the sidebar, so it opens by itself
        item.id = `group:${n.group}${this.filters.has('') ? '|found' : ''}`;
        item.description = String(this.store.list().filter((c) => c.group === n.group).length);
        break;
      case 'connection': {
        const cfg = this.store.get(n.connectionId!)!;
        item.iconPath = this.iconOf(cfg);
        item.description = [cfg.production && 'PRODUCTION', cfg.readOnly && 'read-only', this.versions.get(cfg.id) ?? TYPE_LABELS[cfg.type]].filter(Boolean).join(' · ');
        item.tooltip = `${TYPE_LABELS[cfg.type]} · ${cfg.username}@${cfg.host}:${cfg.port}`;
        item.id = `conn:${cfg.id}`;
        // never open one that is not connected: that would connect it
        if (this.folds.get(foldKey(n)) && this.connected.has(cfg.id)) item.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
        break;
      }
      case 'database':
        item.iconPath = new vscode.ThemeIcon('symbol-namespace');
        if (this.folds.get(foldKey(n))) item.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
        break;
      case 'databases':
        item.iconPath = new vscode.ThemeIcon('server');
        item.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
        break;
      case 'pg':
        item.iconPath = new vscode.ThemeIcon(n.pg!.icon);
        item.description = n.pg!.detail;
        item.tooltip = n.pg!.detail ? `${n.label}\n${n.pg!.detail}` : n.label;
        if (n.pg!.kind === 'routine') item.command = { command: 'dbConnect.openRoutine', title: 'Open Source', arguments: [n] };
        break;
      case 'search':
        item.id = `search:${n.scope}`;
        item.iconPath = new vscode.ThemeIcon(n.detail ? 'filter-filled' : 'search', n.detail ? new vscode.ThemeColor('charts.blue') : undefined);
        item.description = n.detail;
        item.tooltip = `${SEARCH[n.level ?? '']}${n.place ? ` in ${n.place}` : ''}`;
        item.contextValue = n.detail ? 'searching' : 'search';
        item.command = { command: 'dbConnect.filterRows', title: 'Search', arguments: [n] };
        break;
      case 'empty':
        item.description = n.detail;
        break;
      case 'keyGroup':
        item.iconPath = new vscode.ThemeIcon('folder');
        item.description = String(n.keys?.length ?? 0);
        item.tooltip = n.prefix;
        break;
      case 'table':
        item.iconPath = new vscode.ThemeIcon(n.pg?.icon ?? (n.keys ? 'key' : 'table'));
        item.description = n.pg?.detail;
        item.command = {
          command: 'dbConnect.openTable',
          title: 'Open Table',
          arguments: [n],
        };
        break;
      case 'column':
        item.iconPath = new vscode.ThemeIcon(n.detail?.includes('PRI') ? 'key' : 'symbol-field');
        item.description = n.detail;
        break;
      case 'error':
        item.iconPath = new vscode.ThemeIcon('error', new vscode.ThemeColor('errorForeground'));
        item.tooltip = n.label;
        break;
    }
    return item;
  }

  async getChildren(n?: DbNode): Promise<DbNode[]> {
    if (!n) return this.roots();
    if (n.kind === 'group') {
      return orEmpty(this.matching().filter((c) => c.group === n.group).map((c) => this.connNode(c)));
    }
    if (n.kind === 'keyGroup') return this.keyNodes(n, n.keys ?? [], n.prefix ?? '');
    if (!n.connectionId || n.kind === 'search') return [];
    const scope = scopeOf(n);
    const known = scope !== undefined && this.reuse.delete(scope) ? this.rows.get(scope) : undefined;
    if (known) return this.searchable(scope!, this.levelOf(n), n, known);
    const cfg = await this.store.getWithPassword(n.connectionId);
    if (!cfg) return [];
    try {
      return await withDeadline(LIST_MS, this.load(cfg, n));
    } catch (err) {
      // 25P02: the line is fine, the user's own transaction failed and waits for ROLLBACK; closing would throw it away
      if (n.kind === 'connection' && (err as { code?: string }).code !== '25P02') {
        this.connected.delete(cfg.id);
        await this.pool.drop(cfg.id);
      }
      const late = err instanceof DeadlineError ? ' Press Refresh to try again.' : '';
      return [{ kind: 'error', label: actionLog.mask((err as Error).message) + late }];
    }
  }

  private async load(cfg: ConnectionConfig, n: DbNode): Promise<DbNode[]> {
    const driver = await this.pool.browse(cfg);
    switch (n.kind) {
      case 'connection': {
        if (!this.connected.has(cfg.id)) {
          this.connected.add(cfg.id);
          this.versions.set(cfg.id, await driver.version());
          setTimeout(() => this.refresh(n), 0);
        }
        const dbs = await this.databasesOf(cfg);
        if (cfg.type === 'postgres') {
          const list: DbNode = { kind: 'databases', connectionId: cfg.id, names: dbs, label: `Databases (${dbs.length})` };
          this.lists.set(cfg.id, list);
          return [list];
        }
        return this.searchable(scopeOf(n)!, this.levelOf(n), n, this.databaseNodes(cfg.id, dbs));
      }
      case 'databases':
        return this.searchable(scopeOf(n)!, this.levelOf(n), n, this.databaseNodes(cfg.id, n.names ?? []));
      case 'pg':
        return await this.pgNodes(driver, n);
      case 'database':
        if (cfg.type === 'postgres') {
          return await this.pgNodes(driver, n);
        }
        if (cfg.type === 'redis') return this.keyNodes(n, await driver.tables(n.database!), '');
        return this.searchable(scopeOf(n)!, this.levelOf(n), n, (await driver.tables(n.database!)).map((t) => ({
          kind: 'table',
          connectionId: cfg.id,
          database: n.database,
          table: t,
          label: driver.displayName(t),
        })));
      case 'table':
        if (cfg.type === 'postgres') return await this.pgNodes(driver, n);
        return (await driver.columns(n.database!, n.table!)).map((c) => ({
          kind: 'column',
          connectionId: cfg.id,
          label: c.name,
          detail: `${c.type}${c.nullable ? '' : ' NOT NULL'}${c.key ? ' ' + c.key : ''}`,
        }));
    }
    return [];
  }

  private levelOf(n: DbNode): string {
    if (n.kind === 'connection' || n.kind === 'databases') return 'databases';
    return this.store.get(n.connectionId!)?.type === 'mongodb' ? 'collections' : 'tables';
  }

  private databaseNodes(connectionId: string, names: string[]): DbNode[] {
    return names.map((d) => ({ kind: 'database', connectionId, database: d, label: d }));
  }

  private async pgNodes(driver: Driver, n: DbNode): Promise<DbNode[]> {
    const here = n.kind === 'table' ? { kind: 'table' as const, label: n.label, icon: 'table', table: n.table } : n.pg;
    const rows = await pgChildren(async (sql) => (await driver.query(sql, n.database)).rows, here);
    const nodes = rows.map((pg): DbNode => ({
      kind: pg.kind === 'table' ? 'table' : 'pg',
      connectionId: n.connectionId,
      database: n.database,
      table: pg.kind === 'table' ? pg.table : undefined,
      label: pg.label,
      pg,
    }));
    const scope = scopeOf(n);
    return scope !== undefined && n.kind === 'pg' ? this.searchable(scope, this.levelOf(n), n, nodes) : orEmpty(nodes);
  }

  /** Redis keys of one level: groups first, then the keys themselves */
  private keyNodes(n: DbNode, keys: string[], prefix: string): DbNode[] {
    const at = { connectionId: n.connectionId, database: n.database };
    const level = groupKeys(keys, prefix);
    return orEmpty([
      ...level.groups.map((g) => ({ ...at, kind: 'keyGroup' as const, label: g.name || '(empty)', prefix: g.prefix, keys: keys.filter((k) => k.startsWith(g.prefix)) })),
      ...level.keys.map((k) => ({ ...at, kind: 'table' as const, table: k, keys: [], label: k.slice(prefix.length) || '(empty)' })),
    ]);
  }

  private roots(): DbNode[] {
    const list = this.matching();
    const all = this.store.list().length;
    const searching = this.filters.has('');
    const nodes: DbNode[] = [
      ...this.store.folders().filter((g) => !searching || list.some((c) => c.group === g)).map((g) => ({ kind: 'group' as const, group: g, label: g })),
      ...list.filter((c) => !c.group).map((c) => this.connNode(c)),
    ];
    // an empty list shows the welcome text
    if (all < 2 && !searching) return nodes;
    return [this.searchRow('', 'connections', list.length, all), ...(nodes.length ? nodes : [NOTHING])];
  }

  private connNode(c: ConnectionConfig): DbNode {
    return { kind: 'connection', connectionId: c.id, label: c.name };
  }
}
