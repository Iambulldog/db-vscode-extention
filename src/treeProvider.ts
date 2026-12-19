import * as vscode from 'vscode';
import { actionLog } from './actionLog';
import { ConnectionStore } from './connectionStore';
import { DeadlineError, withDeadline } from './batch';
import { Driver, DriverPool } from './drivers';
import { PgNode, pgChildren } from './pgTree';
import { groupKeys } from './redisKeys';
import { ConnectionConfig, TYPE_LABELS } from './types';

export type NodeKind = 'group' | 'connection' | 'database' | 'table' | 'keyGroup' | 'databases' | 'pg' | 'empty' | 'column' | 'error';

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
  label: string;
  detail?: string;
}

/** Say that a list is empty, so it does not look like something failed. */
const orEmpty = (nodes: DbNode[]): DbNode[] => (nodes.length ? nodes : [{ kind: 'empty', label: '', detail: 'Nothing here' }]);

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

  constructor(
    private readonly store: ConnectionStore,
    private readonly pool: DriverPool,
  ) {
    store.onDidChange(() => this.refresh());
  }

  refresh(node?: DbNode) {
    this.emitter.fire(node);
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
      n.kind === 'column' || n.kind === 'error' || n.kind === 'empty' || (n.kind === 'pg' && (n.pg!.kind === 'item' || n.pg!.kind === 'routine'))
        ? vscode.TreeItemCollapsibleState.None
        : vscode.TreeItemCollapsibleState.Collapsed;
    const item = new vscode.TreeItem(n.label, collapsible);
    item.contextValue = n.kind;
    switch (n.kind) {
      case 'group':
        item.iconPath = new vscode.ThemeIcon('folder');
        item.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
        item.id = `group:${n.group}`;
        item.description = String(this.store.list().filter((c) => c.group === n.group).length);
        break;
      case 'connection': {
        const cfg = this.store.get(n.connectionId!)!;
        const on = this.connected.has(cfg.id);
        item.iconPath = new vscode.ThemeIcon(
          'database',
          cfg.production ? new vscode.ThemeColor('charts.red') : on ? new vscode.ThemeColor('charts.green') : undefined,
        );
        item.description = [cfg.production && 'PRODUCTION', cfg.readOnly && 'read-only', this.versions.get(cfg.id) ?? TYPE_LABELS[cfg.type]].filter(Boolean).join(' · ');
        item.tooltip = `${TYPE_LABELS[cfg.type]} · ${cfg.username}@${cfg.host}:${cfg.port}`;
        item.id = `conn:${cfg.id}`;
        break;
      }
      case 'database':
        item.iconPath = new vscode.ThemeIcon('symbol-namespace');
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
      return orEmpty(this.store.list().filter((c) => c.group === n.group).map((c) => this.connNode(c)));
    }
    if (n.kind === 'keyGroup') return this.keyNodes(n, n.keys ?? [], n.prefix ?? '');
    if (!n.connectionId) return [];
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
        // Oracle: the Database field is a service name, not a schema, so schemas are always listed
        const dbs = cfg.database && cfg.type !== 'oracle' ? [cfg.database] : await driver.databases();
        if (cfg.type === 'postgres') return [{ kind: 'databases', connectionId: cfg.id, names: dbs, label: `Databases (${dbs.length})` }];
        return this.databaseNodes(cfg.id, dbs);
      }
      case 'databases':
        return this.databaseNodes(cfg.id, n.names ?? []);
      case 'pg':
        return await this.pgNodes(driver, n);
      case 'database':
        if (cfg.type === 'postgres') return await this.pgNodes(driver, n);
        if (cfg.type === 'redis') return this.keyNodes(n, await driver.tables(n.database!), '');
        return orEmpty((await driver.tables(n.database!)).map((t) => ({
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

  private databaseNodes(connectionId: string, names: string[]): DbNode[] {
    return names.map((d) => ({ kind: 'database', connectionId, database: d, label: d }));
  }

  private async pgNodes(driver: Driver, n: DbNode): Promise<DbNode[]> {
    const here = n.kind === 'table' ? { kind: 'table' as const, label: n.label, icon: 'table', table: n.table } : n.pg;
    const rows = await pgChildren(async (sql) => (await driver.query(sql, n.database)).rows, here);
    return orEmpty(rows.map((pg) => ({
      kind: pg.kind === 'table' ? 'table' : 'pg',
      connectionId: n.connectionId,
      database: n.database,
      table: pg.kind === 'table' ? pg.table : undefined,
      label: pg.label,
      pg,
    })));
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
    const list = this.store.list();
    return [
      ...this.store.folders().map((g) => ({ kind: 'group' as const, group: g, label: g })),
      ...list.filter((c) => !c.group).map((c) => this.connNode(c)),
    ];
  }

  private connNode(c: ConnectionConfig): DbNode {
    return { kind: 'connection', connectionId: c.id, label: c.name };
  }
}
