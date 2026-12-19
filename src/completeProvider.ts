import * as vscode from 'vscode';
import { withDeadline } from './batch';
import { Names, complete } from './complete';
import type { Driver } from './drivers';
import { Piece } from './dataFormat';
import { ConnectionConfig } from './types';

const KEEP_MS = 5 * 60_000;
/** a list that failed is asked for again after this time */
const RETRY_MS = 20_000;
/** typing must not wait longer than this; the list is there for the next key */
const WAIT_MS = 2500;
const MAX_TEXT = 1_000_000;

/** Lists of tables and columns, kept for a short time, so that typing does not ask the server at each key. */
export class NameCache {
  private readonly kept = new Map<string, { until: number; value: Promise<unknown> }>();
  constructor(private readonly open: (cfg: ConnectionConfig) => Promise<Driver>, private readonly ident: (cfg: ConnectionConfig, name: string) => string) {}

  private get<T>(cfg: ConnectionConfig, key: unknown[], load: (d: Driver) => Promise<T>): Promise<T> {
    const id = JSON.stringify([cfg.id, ...key]);
    const old = this.kept.get(id);
    if (old && old.until > Date.now()) return old.value as Promise<T>;
    const item = { until: Date.now() + KEEP_MS, value: this.open(cfg).then(load) };
    item.value.catch(() => { item.until = Math.min(item.until, Date.now() + RETRY_MS); });
    this.kept.set(id, item);
    return item.value;
  }

  /** The structure may have changed. */
  forget(connectionId: string) {
    const start = JSON.stringify([connectionId]).slice(0, -1);
    for (const k of this.kept.keys()) if (k.startsWith(start)) this.kept.delete(k);
  }

  of(cfg: ConnectionConfig, database: string | undefined): Names {
    const db = database || (cfg.type === 'oracle' ? cfg.username.toUpperCase() : cfg.database) || '';
    return {
      tables: async (other) => (other || db ? this.get(cfg, ['t', other ?? db], (d) => d.tables(other ?? db)) : []),
      columns: async (table, other) => (other || db ? this.get(cfg, ['c', other ?? db, table], (d) => d.columns(other ?? db, table)) : []),
      databases: () => this.get(cfg, ['d'], (d) => d.databases()),
      ident: (n) => this.ident(cfg, n),
    };
  }
}

const KIND = { column: vscode.CompletionItemKind.Field, table: vscode.CompletionItemKind.Struct, keyword: vscode.CompletionItemKind.Keyword, operator: vscode.CompletionItemKind.Operator };

/** Suggestions in a query editor that belongs to a connection. `target` gives nothing for other files, and while there is no connection yet. */
export function completionProvider(
  cache: NameCache,
  target: (doc: vscode.TextDocument) => Promise<{ cfg: ConnectionConfig; database?: string } | undefined>,
  split: (text: string, type: ConnectionConfig['type']) => Piece[],
): vscode.CompletionItemProvider {
  return {
    async provideCompletionItems(doc, position, token, context) {
      const at = await target(doc);
      if (!at || at.cfg.type === 'redis') return undefined;
      const text = doc.getText();
      if (text.length > MAX_TEXT) return undefined;
      const caret = doc.offsetAt(position);
      const typed = context.triggerKind === vscode.CompletionTriggerKind.TriggerCharacter ? context.triggerCharacter : undefined;
      // a list after every space would take the Enter that ends a line
      if (typed === ' ' && !/\b(FROM|JOIN|UPDATE|INTO)\s$/i.test(text.slice(Math.max(0, caret - 12), caret))) return undefined;
      let start = 0;
      let end = text.length;
      for (const p of split(text, at.cfg.type)) {
        // right after the semicolon a new statement starts
        if (p.end < caret || (p.end === caret && text[caret - 1] === ';')) start = p.end;
        else {
          end = p.end;
          break;
        }
      }
      const found = await withDeadline(WAIT_MS, complete(text.slice(start, end), caret - start, at.cfg.type, cache.of(at.cfg, at.database), typed === undefined)).catch(() => undefined);
      if (!found || token.isCancellationRequested) return undefined;
      const range = new vscode.Range(doc.positionAt(start + found.from), position);
      const items = found.items.map((s, i) => {
        const item = new vscode.CompletionItem({ label: s.label, description: s.detail }, KIND[s.kind]);
        item.insertText = s.insert;
        item.filterText = /^[`"[]/.test(text.slice(start + found.from, caret)) ? text[start + found.from] + s.filter : s.filter;
        item.sortText = String(i).padStart(4, '0');
        item.range = range;
        return item;
      });
      return new vscode.CompletionList(items, true);
    },
  };
}
