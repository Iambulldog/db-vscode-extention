import * as vscode from 'vscode';
import { actionLog } from './actionLog';
import { ConnectionStore } from './connectionStore';
import { DriverPool } from './drivers';
import { ConnectionConfig, TYPE_LABELS } from './types';

export type NodeKind = 'group' | 'connection' | 'database' | 'table' | 'column' | 'error';

export interface DbNode {
  kind: NodeKind;
  connectionId?: string;
  group?: string;
  database?: string;
  table?: string;
  label: string;
  detail?: string;
}

export class DbTreeProvider implements vscode.TreeDataProvider<DbNode> {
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

  async reconnect(id: string) {
    await this.pool.close(id);
    this.connected.delete(id);
    this.versions.delete(id);
    this.refresh();
  }

  getTreeItem(n: DbNode): vscode.TreeItem {
    const collapsible =
      n.kind === 'column' || n.kind === 'error'
        ? vscode.TreeItemCollapsibleState.None
        : vscode.TreeItemCollapsibleState.Collapsed;
    const item = new vscode.TreeItem(n.label, collapsible);
    item.contextValue = n.kind;
    switch (n.kind) {
      case 'group':
        item.iconPath = new vscode.ThemeIcon('folder');
        item.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
        break;
      case 'connection': {
        const cfg = this.store.get(n.connectionId!)!;
        const on = this.connected.has(cfg.id);
        item.iconPath = new vscode.ThemeIcon(
          'database',
          on ? new vscode.ThemeColor('charts.green') : undefined,
        );
        item.description = this.versions.get(cfg.id) ?? TYPE_LABELS[cfg.type];
        item.tooltip = `${TYPE_LABELS[cfg.type]} · ${cfg.username}@${cfg.host}:${cfg.port}`;
        item.id = `conn:${cfg.id}`;
        break;
      }
      case 'database':
        item.iconPath = new vscode.ThemeIcon('symbol-namespace');
        break;
      case 'table':
        item.iconPath = new vscode.ThemeIcon('table');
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
      return this.store
        .list()
        .filter((c) => c.group === n.group)
        .map((c) => this.connNode(c));
    }
    if (!n.connectionId) return [];
    const cfg = await this.store.getWithPassword(n.connectionId);
    if (!cfg) return [];
    try {
      const driver = await this.pool.get(cfg);
      switch (n.kind) {
        case 'connection': {
          if (!this.connected.has(cfg.id)) {
            this.connected.add(cfg.id);
            this.versions.set(cfg.id, await driver.version());
            setTimeout(() => this.refresh(n), 0);
          }
          // Oracle: the Database field is a service name, not a schema, so schemas are always listed
          const dbs = cfg.database && cfg.type !== 'oracle' ? [cfg.database] : await driver.databases();
          return dbs.map((d) => ({
            kind: 'database',
            connectionId: cfg.id,
            database: d,
            label: d,
          }));
        }
        case 'database':
          return (await driver.tables(n.database!)).map((t) => ({
            kind: 'table',
            connectionId: cfg.id,
            database: n.database,
            table: t,
            label: driver.displayName(t),
          }));
        case 'table':
          return (await driver.columns(n.database!, n.table!)).map((c) => ({
            kind: 'column',
            connectionId: cfg.id,
            label: c.name,
            detail: `${c.type}${c.nullable ? '' : ' NOT NULL'}${c.key ? ' ' + c.key : ''}`,
          }));
      }
    } catch (err) {
      // 25P02: the line is fine, the user's own transaction failed and waits for ROLLBACK; closing would throw it away
      if (n.kind === 'connection' && (err as { code?: string }).code !== '25P02') {
        this.connected.delete(cfg.id);
        await this.pool.close(cfg.id, true);
      }
      return [{ kind: 'error', label: actionLog.mask((err as Error).message) }];
    }
    return [];
  }

  private roots(): DbNode[] {
    const list = this.store.list();
    const groups = [...new Set(list.map((c) => c.group).filter((g): g is string => !!g))].sort();
    return [
      ...groups.map((g) => ({ kind: 'group' as const, group: g, label: g })),
      ...list.filter((c) => !c.group).map((c) => this.connNode(c)),
    ];
  }

  private connNode(c: ConnectionConfig): DbNode {
    return { kind: 'connection', connectionId: c.id, label: c.name };
  }
}
