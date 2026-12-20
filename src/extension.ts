import * as vscode from 'vscode';
import { readFile, stat, writeFile } from 'fs/promises';
import { homedir } from 'os';
import { join } from 'path';
import { openConnectionForm } from './connectionForm';
import { ConnectionStore } from './connectionStore';
import { ConnectionConfig, QueryResult, TYPE_LABELS, nameOf } from './types';
import { BatchError, DriverPool, RowUpdate, Run } from './drivers';
import { effectOf } from './guard';
import { QueryHistory, SavedQuery } from './history';
import { displayName } from './names';
import { setHostTrust } from './tunnel';
import { actionLog } from './actionLog';
import { SENSITIVE_COLUMN } from './mask';
import { exportMongo, exportRedis, importMongo, importRedis } from './transferJson';
import type { Piece } from './dataFormat';
import { exportOnServer, importOnServer, openServerJobs } from './serverJobs';
import { exportDatabase, exportShown, exportTable, importSql, importTable } from './transferView';
import { SqlExpr, sqlExpr } from './cellTools';
import { CellEdit, NEW_ROWS, ResultBlock, RunRequest, showResults } from './resultView';
import { openMongoBrowser } from './mongoView';
import { dropRedisSessions, openRedisBrowser } from './redisView';
import { Host, openInspector, openSchemaEditor, openTableEditor } from './structureView';
import { ForeignKey, foreignKeys, followSql } from './foreignKeys';
import { hasProcesses } from './processes';
import { openHistory } from './historyView';
import { filterRows, searchTree } from './treeSearch';
import { canCompare } from './compare';
import { openCompare } from './compareView';
import { MAX_FILE, readConnections, sameConnection, writeConnections } from './connectionShare';
import { noPlan } from './explain';
import { openExplain } from './explainView';
import { hasLog } from './logStatus';
import { openLogStatus } from './logView';
import { openProcesses } from './processView';
import { NameCache, completionProvider } from './completeProvider';
import { Assist } from './suggest';
import { readsWholeRows, sortOf, withOrder, withSearch, withoutLimit } from './tableQuery';
import { checkForUpdates } from './updater';
import { DbNode, DbTreeProvider } from './treeProvider';

const QUERY_LANGS = ['sql', 'dbconnect-mongo', 'dbconnect-redis'];
const LANGUAGES = [{ id: 'en', label: 'English' }, { id: 'th', label: 'ไทย' }];
const ActionLogViewId = 'dbConnect.actionOutput';

/** Turn the text typed in a grid cell back into the type of the value it replaces. */
function coerce(orig: unknown, text: string | null): unknown {
  if (text === null) return null;
  if (typeof orig === 'number') {
    const n = Number(text);
    if (text.trim() === '' || !Number.isFinite(n)) throw new Error(`"${text.slice(0, 40)}" is not a number.`);
    if (/^-?\d+$/.test(text.trim()) && !Number.isSafeInteger(n)) throw new Error('That number is too large to save without rounding.');
    return n;
  }
  if (typeof orig === 'boolean') {
    if (/^(true|1)$/i.test(text)) return true;
    if (/^(false|0)$/i.test(text)) return false;
    throw new Error(`"${text.slice(0, 40)}" is not true or false.`);
  }
  return text;
}

/** Rows to load for a table. A workspace cannot change it (application scope); it is also forced into a safe range. */
function pageSize(): number {
  const n = Number(vscode.workspace.getConfiguration('dbConnect').get('pageSize', 100));
  return Number.isInteger(n) ? Math.min(Math.max(n, 1), 1000) : 100;
}

const READ_ONLY = 'This connection is read-only. To allow changes, edit the connection and turn off "Read-only".';
const CONTROL = /[\u0000-\u001f\u007f\u0085\u2028\u2029]/;

interface QueryTarget {
  connectionId: string;
  database?: string;
}

/** A table opened from the tree: its result has a statement box and can be edited. */
interface TableView {
  table: string;
  /** names offered while typing */
  assist?: Assist;
  /** text of the statement box when it is not the standard preview */
  text?: string;
  /** text searched for, and the column ('' = all); added to the statement when it runs */
  search?: { term: string; column: string };
  focus?: 'sql' | 'search';
  /** the table this one was opened from, by a foreign key */
  back?: { label: string; open(): Promise<unknown> };
}

/** Can a name be written without quotes on this server? */
const PLAIN_NAME: Partial<Record<ConnectionConfig['type'], RegExp>> = {
  mysql: /^[A-Za-z_]\w*$/, mariadb: /^[A-Za-z_]\w*$/, sqlserver: /^[A-Za-z_]\w*$/, postgres: /^[a-z_][a-z0-9_]*$/, oracle: /^[A-Z][A-Z0-9_]*$/,
};
const RESERVED = /^(add|all|alter|and|as|asc|between|by|case|change|char|check|column|condition|create|cross|current|database|date|default|delete|desc|describe|distinct|drop|else|end|exists|false|for|foreign|from|function|grant|group|groups|having|if|in|index|insert|int|interval|into|is|join|key|keys|left|level|like|limit|lock|match|mode|not|null|number|offset|on|option|or|order|outer|primary|procedure|range|rank|read|references|rename|repeat|replace|right|row|rows|schema|select|session|set|show|size|start|system|table|then|to|trigger|true|union|unique|update|usage|use|user|using|values|when|where|while|window|with|write)$/i;

export function activate(ctx: vscode.ExtensionContext) {
  const store = new ConnectionStore(ctx);
  const pool = new DriverPool();
  const tree = new DbTreeProvider(store, pool);
  const view = vscode.window.createTreeView('dbConnect.connections', { treeDataProvider: tree, dragAndDropController: tree });
  /** which connection/database each SQL document runs against */
  const targets = new Map<string, QueryTarget>();

  const home = vscode.window.createStatusBarItem('dbConnect.home', vscode.StatusBarAlignment.Left, 51);
  home.name = 'DB Connect';
  home.text = '$(dbconnect-logo)';
  home.accessibilityInformation = { label: 'Open DB Connect' };
  home.tooltip = 'Open DB Connect';
  home.command = 'workbench.view.extension.dbConnect';
  home.show();
  const status = vscode.window.createStatusBarItem('dbConnect.connection', vscode.StatusBarAlignment.Left, 50);
  status.name = 'DB Connect: connection of the query';
  status.command = 'dbConnect.selectConnection';
  const updateStatus = () => {
    const ed = vscode.window.activeTextEditor;
    if (!ed || !QUERY_LANGS.includes(ed.document.languageId)) return status.hide();
    const t = targets.get(ed.document.uri.toString());
    const cfg = t && store.get(t.connectionId);
    status.text = cfg ? `$(plug) ${nameOf(cfg)}${t!.database ? ' / ' + t!.database : ''}` : '$(plug) Select connection';
    status.backgroundColor = cfg?.production ? new vscode.ThemeColor('statusBarItem.errorBackground') : undefined;
    status.show();
  };

  const pickTarget = async (): Promise<QueryTarget | undefined> => {
    const items = store.list().map((c) => ({ label: nameOf(c), description: `${c.username}@${c.host}:${c.port}`, id: c.id }));
    if (!items.length) {
      vscode.window.showWarningMessage('No connections yet. Add one first.');
      return;
    }
    const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Select connection' });
    if (!pick) return;
    const cfg = store.get(pick.id);
    // Oracle keeps the service name in the Database field; that is not a schema, so it is never offered here
    const prompt =
      cfg?.type === 'oracle' ? 'Schema (optional, empty = your own schema)'
      : cfg?.type === 'redis' ? 'Database number (optional, empty = 0)'
      : 'Database (optional, you are asked when running if empty)';
    const database = await vscode.window.showInputBox({ prompt, value: cfg?.type === 'oracle' ? '' : cfg?.database ?? '' });
    if (database === undefined) return;
    return { connectionId: pick.id, database: database || undefined };
  };

  // SSH servers: remember the fingerprint the first time (after asking), stop when it changes
  setHostTrust(async (host, port, fp) => {
    const key = `${host.toLowerCase()}:${port}`;
    const known = ctx.globalState.get<Record<string, string>>('dbConnect.sshHosts', {});
    if (known[key] === fp) return true;
    const changed = key in known;
    const pick = await vscode.window.showWarningMessage(
      changed
        ? `The SSH server ${key} has a DIFFERENT identity than before. Someone may be intercepting the connection.`
        : `First connection to the SSH server ${key}. Is this its fingerprint?`,
      {
        modal: true,
        detail: changed
          ? `Saved:  ${known[key]}\nNow:    ${fp}\n\nOnly continue if the server was reinstalled and you can confirm the new fingerprint with its owner.`
          : `${fp}\n\nCompare it with the fingerprint your server administrator gave you.`,
      },
      changed ? 'Trust the new identity' : 'Trust and connect',
    );
    if (!pick) return false;
    await ctx.globalState.update('dbConnect.sshHosts', { ...known, [key]: fp });
    return true;
  });

  /** make sure the document has a database before anything runs; asks when there is none */
  const ensureDatabase = async (target: QueryTarget): Promise<boolean> => {
    const cfg = await store.getWithPassword(target.connectionId);
    if (!cfg) return false;
    if (target.database || cfg.database || cfg.type === 'oracle' || cfg.type === 'redis') return true;
    let names: string[];
    try {
      names = await (await getDriver(cfg)).databases();
    } catch {
      vscode.window.showErrorMessage('Could not connect. See Action Output for details.');
      return false;
    }
    const pick = await vscode.window.showQuickPick(names, { placeHolder: 'Choose the database this document runs on' });
    if (!pick) return false;
    target.database = pick;
    updateStatus();
    return true;
  };

  const warnedLegacyTls = new Set<string>();
  /**
   * main: the connection of the query editors, with the transaction that may be open there. read: the same one, or an extra one while it is busy.
   * apart: always an extra one. Do not keep a driver of the last two, they are closed after a while.
   */
  const getDriver = async (cfg: ConnectionConfig, use: 'main' | 'read' | 'apart' = 'main') => {
    const t0 = Date.now();
    const fresh = !pool.has(cfg.id);
    actionLog.addSecrets(cfg.password, cfg.ssh?.password, cfg.ssh?.passphrase);
    if (cfg.ssl && cfg.sslAllowSelfSigned === undefined && !warnedLegacyTls.has(cfg.id)) {
      warnedLegacyTls.add(cfg.id);
      actionLog.log(`Security warning: ${cfg.name}`, 'This connection uses SSL but never checks the server certificate. Edit the connection and choose whether to accept a self-signed certificate.', 0, false);
      void vscode.window.showWarningMessage(`"${cfg.name}" does not check the server certificate. Edit the connection to fix this.`, 'Edit').then((p) => {
        if (p) void vscode.commands.executeCommand('dbConnect.editConnection', { kind: 'connection', connectionId: cfg.id, label: cfg.name });
      });
    }
    if (cfg.type === 'sqlserver' && !cfg.ssl && !warnedLegacyTls.has('mssql:' + cfg.id)) {
      warnedLegacyTls.add('mssql:' + cfg.id);
      actionLog.log(`Security warning: ${cfg.name}`, 'This SQL Server connection is not encrypted. Edit the connection and turn on SSL if the server supports it.', 0, false);
      void vscode.window.showWarningMessage(`"${cfg.name}" is not encrypted (SSL is off). Edit the connection to turn it on.`, 'Edit').then((p) => {
        if (p) void vscode.commands.executeCommand('dbConnect.editConnection', { kind: 'connection', connectionId: cfg.id, label: cfg.name });
      });
    }
    try {
      const d = use === 'main' ? await pool.get(cfg) : await pool.browse(cfg, use === 'apart');
      if (fresh) actionLog.log(`Connect ${cfg.name}`, `Connected to ${cfg.host}:${cfg.port}`, Date.now() - t0);
      return d;
    } catch (e) {
      actionLog.log(`Connect ${cfg.name}`, (e as Error).message, Date.now() - t0, false);
      throw e;
    }
  };

  const nameCache = new NameCache(
    (cfg) => getDriver(cfg, 'read'),
    (cfg, n) => (PLAIN_NAME[cfg.type]?.test(n) && !RESERVED.test(n) ? n : cfg.type === 'sqlserver' ? `[${n.replace(/]/g, ']]')}]` : cfg.type === 'mysql' || cfg.type === 'mariadb' ? `\`${n.replace(/`/g, '``')}\`` : `"${n.replace(/"/g, '""')}"`),
  );
  /** Get the table names ready when a connection was chosen for an editor. Only a help, so a failure is in Action Output and nowhere else. */
  const prepare = async (t: QueryTarget) => {
    const cfg = await store.getWithPassword(t.connectionId);
    if (cfg && cfg.type !== 'redis') await nameCache.of(cfg, t.database).tables().catch(() => undefined);
  };

  const summary = (r: QueryResult) =>
    r.columns.length ? `${r.rows.length} row(s) returned` : `${r.affectedRows ?? 0} row(s) affected`;

  /** The database a USE (MySQL, SQL Server) or SELECT n (Redis) chooses, so the rest of the same run follows it. */
  const switchedTo = (type: ConnectionConfig['type'], sql: string): string | undefined => {
    if (type === 'redis') return /^\s*(["']?)SELECT\1\s+(["']?)(\d+)\2\s*;?\s*$/i.exec(sql)?.[3];
    if (type !== 'mysql' && type !== 'mariadb' && type !== 'sqlserver') return undefined;
    const m = /^\s*USE\s+(?:`((?:[^`]|``)+)`|\[((?:[^\]]|\]\])+)\]|"((?:[^"]|"")+)"|([^\s;`\[\]"]+))\s*;?\s*$/i.exec(sql);
    if (!m) return undefined;
    if (m[1] !== undefined) return m[1].replace(/``/g, '`');
    if (m[2] !== undefined) return m[2].replace(/\]\]/g, ']');
    if (m[3] !== undefined) return m[3].replace(/""/g, '"');
    return m[4];
  };

  /** statements that run now */
  const running = new Map<Run, { title: string; stop(): void }>();
  const showRunning = () => void vscode.commands.executeCommand('setContext', 'dbConnect.running', running.size > 0);

  /** Offer to stop a run; the notification only appears when it takes long. */
  const startStop = (run: Run, title: string, cancel: () => void) => {
    let done = () => undefined as void;
    const ended = new Promise<void>((r) => (done = r));
    const timer = setTimeout(() => {
      void vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true }, (_p, token) => {
        token.onCancellationRequested(() => running.get(run)?.stop());
        return ended;
      });
    }, 1500);
    running.set(run, { title, stop: () => { if (!run.stopped) { run.stopped = true; cancel(); } } });
    ends.set(run, () => { clearTimeout(timer); done(); });
    showRunning();
  };
  const ends = new WeakMap<Run, () => void>();
  const endStop = (run: Run) => {
    ends.get(run)?.();
    if (running.delete(run)) showRunning();
  };
  const stopQuery = async () => {
    const list = [...running.values()];
    const one = list.length < 2 ? list[0] : (await vscode.window.showQuickPick(list.map((x) => ({ label: x.title, x })), { placeHolder: 'Stop which query?' }))?.x;
    one?.stop();
  };

  /** On production, a statement that writes is shown once more before it runs. */
  const mayRun = async (cfg: ConnectionConfig, database: string | undefined, sqls: string[]): Promise<boolean> => {
    if (!cfg.production || cfg.readOnly) return true;
    const list = sqls.map((sql) => ({ sql, ...effectOf(cfg.type, sql) })).filter((x) => x.write);
    if (!list.length) return true;
    const shown = list.slice(0, 8).map((x) => `${x.danger ? `⚠ ${x.danger}\n` : ''}${actionLog.mask(x.sql).replace(/\s+/g, ' ').trim().slice(0, 300)}`);
    const hidden = list.slice(8);
    if (hidden.length) shown.push(`… and ${hidden.length} more${hidden.some((x) => x.danger) ? `. ⚠ Among them: ${[...new Set(hidden.map((x) => x.danger).filter(Boolean))].join('; ')}` : ''}`);
    const answer = await vscode.window.showWarningMessage(
      `Run ${list.length} statement(s) that change data or structure on PRODUCTION "${cfg.name}"${database ? ` / ${database}` : ''}?`,
      { modal: true, detail: shown.join('\n\n') },
      'Run on Production',
    );
    return answer === 'Run on Production';
  };

  const runSql = async (target: QueryTarget, sqls: string[], title: string, tableEdit?: TableView): Promise<ResultBlock[]> => {
    const cfg = await store.getWithPassword(target.connectionId);
    if (!cfg) return [];
    if (!(await mayRun(cfg, target.database ?? cfg.database, sqls))) return [];
    const blocks: ResultBlock[] = [];
    const run: Run = { stopped: false };
    let cancelling: Promise<unknown> | undefined;
    // showing a table does not wait for a query that runs; anything else belongs to the connection of the editors
    const reading = !!tableEdit && sqls.every((s) => /^\s*SELECT\b/i.test(s) && !effectOf(cfg.type, s).write) ? 'read' : 'main';
    let links: ForeignKey[] = [];
    actionLog.revealOnce();
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: `Running on ${nameOf(cfg)}…` },
      async () => {
        try {
          const driver = await getDriver(cfg, reading);
          startStop(run, `${title} on ${nameOf(cfg)}`, () => {
            cancelling = driver.cancel?.(run).catch((e) => {
              actionLog.log('Stop the query', (e as Error).message, 0, false);
              void vscode.window.showErrorMessage(`The query could not be stopped. ${actionLog.mask((e as Error).message)}`);
            });
          });
          const standard = tableEdit && target.database !== undefined ? driver.previewQuery(tableEdit.table, pageSize(), target.database) : undefined;
          // a USE or SELECT n holds until the end of this run; the next run starts from the document's own database again
          let current = target.database;
          for (const sql of sqls) {
            const t0 = Date.now();
            try {
              const block: ResultBlock = { sql, result: await driver.query(sql, current, { preview: sql === standard, run }) };
              blocks.push(block);
              if (!tableEdit && effectOf(cfg.type, sql).write) nameCache.forget(cfg.id);
              actionLog.log(sql, summary(block.result!), Date.now() - t0);
              if (block.result?.notice) {
                actionLog.log(sql, 'Warning: ' + block.result.notice, Date.now() - t0, false);
                void vscode.window.showWarningMessage(block.result.notice);
              }
              if (run.stopped) break;
              current = block.result?.database ?? switchedTo(cfg.type, sql) ?? current;
            } catch (e) {
              const text = run.stopped && !(e as Error).message.startsWith('Stopped by you.') ? `Stopped by you. ${(e as Error).message}` : (e as Error).message;
              blocks.push({ sql, error: text });
              actionLog.log(sql, text, Date.now() - t0, false);
              break;
            }
          }
          // a stop that is still on its way must not hit the next statement
          await cancelling;
          endStop(run);
          if (tableEdit && target.database !== undefined && blocks[0]?.result) {
            const t0 = Date.now();
            const name = driver.displayName(tableEdit.table);
            let reason: string | undefined;
            try {
              const my = cfg.type === 'mysql' || cfg.type === 'mariadb';
              const wholeRows =
                blocks.length === 1 &&
                (sqls[0] === standard ||
                  ((my || cfg.type === 'postgres') && readsWholeRows(tableEdit.text ?? sqls[0], driver.quoteTable(tableEdit.table, target.database), my)));
              // only then is a column of the result surely the column of the table
              if (wholeRows) {
                links = await foreignKeys(driver, cfg.type, target.database, tableEdit.table).catch((e) => {
                  actionLog.log(`Foreign keys of ${name}`, (e as Error).message, Date.now() - t0, false);
                  return [];
                });
              }
              const info = wholeRows
                ? await driver.editInfo(target.database, tableEdit.table)
                : { reason: 'Rows can be edited only when the statement reads all columns (SELECT *) of this table, with WHERE, ORDER BY or LIMIT.' };
              if (!blocks[0].result.columns.length) reason = undefined;
              else if ('reason' in info) reason = info.reason;
              else if (!info.keys.every((k) => blocks[0].result!.columns.includes(k))) reason = 'The key column is missing from this result.';
              else blocks[0].edit = { keys: info.keys, columns: info.columns, locked: info.locked, expressions: my || cfg.type === 'postgres', remove: my || cfg.type === 'postgres' };
              const ed = blocks[0].edit;
              if (ed && (my || ['postgres', 'sqlserver', 'oracle'].includes(cfg.type))) {
                // text cannot be stored exactly in a binary column
                const binary = my ? /blob|binary|^bit/i : /^bytea$|binary|image|blob|^(long )?raw|bfile/i;
                const types = new Map((tableEdit.assist?.columns ?? []).map((c) => [c.name, c.type]));
                const res = blocks[0].result;
                ed.insert = res.columns.filter((c) => !ed.locked?.includes(c) && !binary.test(types.get(c) ?? '') && !res.rows.some((x) => Buffer.isBuffer(x[c])));
              }
            } catch (e) {
              reason = 'Could not check whether this table can be edited. See Action Output.';
              actionLog.log(`Edit check ${name}`, (e as Error).message, Date.now() - t0, false);
            }
            if (reason) {
              blocks[0].readOnlyReason = reason;
              actionLog.log(`Edit check ${name}`, `Read-only: ${reason}`, Date.now() - t0);
            }
          }
          if (!tableEdit) {
            for (const b of blocks) if (b.result?.columns.length) b.readOnlyReason = 'Query results are read-only. To edit rows, open the table from the tree on the left.';
          }
        } catch (e) {
          blocks.push({ sql: sqls.join(';\n'), error: (e as Error).message });
        } finally {
          endStop(run);
        }
      },
    );
    if (!tableEdit) {
      showResults(title, blocks, undefined, undefined, { connection: cfg, backslash: cfg.type === 'mysql' || cfg.type === 'mariadb', export: (bi) => exportShown('result', blocks[bi].result!.columns, blocks[bi].result!.rows, cfg.type === 'postgres' ? 'postgres' : 'mysql') });
      return blocks;
    }
    const onApply = (bi: number, edits: CellEdit[]) => applyEdits(target, tableEdit, sqls, title, blocks, bi, edits);
    const text = tableEdit.text ?? sqls.join(';\n');
    const my = cfg.type === 'mysql' || cfg.type === 'mariadb';
    let finder: { table: string; columns: string[]; name(c: string): string } | undefined;
    if ((my || cfg.type === 'postgres') && target.database !== undefined) {
      const driver = await getDriver(cfg, 'read').catch(() => undefined); // without a connection the error is shown instead
      const binary = my ? /blob|binary|^bit|geom|point|polygon|linestring|vector/i : /^bytea$/i;
      const known = new Map((tableEdit.assist?.columns ?? []).map((c) => [c.name, c.insert ?? c.name]));
      if (driver) {
        finder = {
          table: driver.quoteTable(tableEdit.table, target.database),
          columns: (tableEdit.assist?.columns ?? []).filter((c) => !binary.test(c.type ?? '')).map((c) => c.name),
          name: (c) => known.get(c) ?? driver.quoteIdent(c),
        };
      }
    }
    // a Redis key is shown with a helper, not a statement the user could change
    const box = cfg.type === 'redis' ? undefined : {
      sql: text,
      focus: tableEdit.focus,
      find: finder && {
        term: tableEdit.search?.term ?? '',
        column: tableEdit.search?.column ?? '',
        columns: finder.columns,
        sort: sortOf(text, finder.table, my),
      },
      assist: tableEdit.assist ?? { columns: [], tables: [], mongo: cfg.type === 'mongodb' },
      run: async (q: RunRequest) => {
        let sql = q.sql;
        const plain = 'the statement above reads only this table: SELECT * with WHERE, ORDER BY or LIMIT, and without comments, "\\", "#" or "$".';
        if (finder && q.sort !== undefined) {
          const now = sortOf(sql, finder.table, my);
          const same = now?.column === q.sort;
          // first click: ascending, second: descending, third: no order
          const order = same && now.desc ? '' : finder.name(q.sort) + (same ? ' DESC' : '');
          const next = withOrder(sql, finder.table, my, order);
          if (next === undefined) throw new Error(`Sorting by a click works when ${plain}`);
          sql = next;
        }
        let list = splitSql(sql, cfg.type);
        if (!list.length) return;
        const term = finder ? q.term : '';
        if (finder && term) {
          const names = q.column ? finder.columns.filter((c) => c === q.column) : finder.columns;
          const next = withSearch(sql, finder.table, my, names.map(finder.name), term);
          if (next === undefined) throw new Error(`Search works when ${plain}`);
          list = [next];
        }
        const searched = term !== (tableEdit.search?.term ?? '') || (!!term && q.column !== tableEdit.search?.column);
        await runSql(target, list, title, { ...tableEdit, text: sql, search: term ? { term, column: q.column } : undefined, focus: q.sort !== undefined ? undefined : searched ? 'search' : 'sql' });
      },
    };
    const types = new Map((tableEdit.assist?.columns ?? []).map((c) => [c.name, c.type]));
    const shown = blocks[0]?.result;
    const keys = shown ? links.filter((k) => k.columns.every((c) => shown.columns.includes(c))) : [];
    const follow = async (name: string, row: number) => {
      const key = keys.find((k) => k.name === name);
      const values = shown?.rows[row];
      if (!key || !values) return;
      const driver = await getDriver(cfg, 'read');
      const sql = followSql(driver, cfg.type, key, values, types, pageSize());
      if (!sql) throw new Error('This value cannot be looked up.');
      await runSql({ connectionId: target.connectionId, database: key.database }, [sql], driver.displayName(key.table), {
        table: key.table,
        assist: await loadAssist(cfg, key.database, key.table),
        back: { label: title, open: () => runSql(target, sqls, title, tableEdit) },
      });
    };
    showResults(title, blocks, onApply, box, {
      connection: cfg,
      links: keys.map((k) => ({ name: k.name, columns: k.columns, to: displayName(k.table) })),
      follow,
      back: tableEdit.back,
      stop: stopQuery,
      backslash: cfg.type === 'mysql' || cfg.type === 'mariadb',
      export: async (bi) => {
        const r = blocks[bi].result!;
        const driver = await getDriver(cfg);
        const name = driver.displayName(tableEdit.table);
        const all = finder && blocks.length === 1 && readsWholeRows(text, finder.table, my) ? withoutLimit(text, finder.table, my) : undefined;
        if (!finder && driver.transfer && target.database !== undefined) {
          const whole = await vscode.window.showQuickPick([{ label: `The ${r.rows.length} row(s) shown`, whole: false }, { label: 'The whole table', whole: true }], { placeHolder: `Which rows of "${name}"?` });
          if (!whole) return;
          if (whole.whole) return exportTable({ cfg, driver, db: target.database, table: tableEdit.table });
        }
        if (!finder || !all || !driver.transfer) return exportShown(name, r.columns, r.rows, cfg.type === 'postgres' ? 'postgres' : 'mysql');
        const term = tableEdit.search?.term;
        const matching = term ? withSearch(all, finder.table, my, (tableEdit.search!.column ? [tableEdit.search!.column] : finder.columns).map(finder.name), term) : all;
        const pick = await vscode.window.showQuickPick(
          [
            { label: `The ${r.rows.length} row(s) shown`, sql: sqls[0] },
            { label: 'All rows', description: 'with the same WHERE, search and order, without LIMIT', sql: matching },
          ],
          { placeHolder: `Which rows of "${name}"?` },
        );
        if (pick?.sql) await exportTable({ cfg, driver, db: target.database!, table: tableEdit.table, sql: pick.sql.replace(/;\s*$/, '') });
      },
      remove: (bi, rows) => removeRows(target, tableEdit, sqls, title, blocks[bi], rows),
    });
    return blocks;
  };

  const lit = (v: unknown) =>
    v === null
      ? 'NULL'
      : v instanceof SqlExpr
      ? v.sql
      : typeof v === 'string'
        ? `'${(v.length > 60 ? v.slice(0, 60) + '…' : v).replace(/'/g, "''").replace(/\r?\n/g, '\\n')}'`
        : String(v);

  /** the values that identify a row; refuses a value that cannot be matched exactly */
  const keyOf = (keys: string[], row: Record<string, unknown>, index: number) => {
    const key: Record<string, unknown> = {};
    for (const k of keys) {
      const v = row[k];
      const ok =
        typeof v === 'string' || typeof v === 'boolean' ||
        (typeof v === 'number' && Number.isSafeInteger(v)) ||
        (typeof v === 'object' && v !== null && typeof (v as { _bsontype?: string })._bsontype === 'string');
      if (!ok) throw new Error(`Row ${index + 1}: the key "${k}" cannot be read exactly, so the row is not changed.`);
      key[k] = v;
    }
    return key;
  };
  const whereOf = (key: Record<string, unknown>, hide = false) =>
    Object.entries(key).map(([k, v]) => `${k} = ${hide && SENSITIVE_COLUMN.test(k) ? '***' : lit(v)}`).join(' AND ');

  const removeRows = async (target: QueryTarget, view: TableView, sqls: string[], title: string, block: ResultBlock | undefined, rows: number[]) => {
    const res = block?.result;
    const ed = block?.edit;
    if (!res || !ed?.remove || !rows.length || !rows.every((r) => Number.isInteger(r) && res.rows[r])) return;
    const cfg = await store.getWithPassword(target.connectionId);
    if (!cfg) return;
    const driver = await getDriver(cfg, 'read');
    const keys = rows.map((r) => keyOf(ed.keys, res.rows[r], r));
    const name = driver.displayName(view.table);
    const list = keys.slice(0, 20).map((k) => `DELETE FROM ${name} WHERE ${whereOf(k)}`).join('\n') + (keys.length > 20 ? `\n… and ${keys.length - 20} more` : '');
    const answer = await vscode.window.showWarningMessage(
      `Delete ${keys.length} row(s) from "${name}" on ${nameOf(cfg)}?`,
      { modal: true, detail: `This cannot be undone. Rows of other tables that refer to them may be deleted too (ON DELETE CASCADE). If one row fails, nothing is deleted.\n\n${list}` },
      'Delete',
    );
    if (answer !== 'Delete') return;
    const t0 = Date.now();
    try {
      if (!driver.deleteRows) throw new Error('Rows of this database cannot be deleted here.');
      // asked again: the dialog may have been open for long
      await (await getDriver(cfg, 'read')).deleteRows!(target.database ?? '', view.table, keys);
    } catch (e) {
      const unknown = e instanceof BatchError && e.unknown;
      actionLog.log(`Delete ${keys.length} row(s) of ${name}`, (e as Error).message, Date.now() - t0, false);
      void vscode.window.showErrorMessage(`${unknown ? '' : 'Nothing was deleted. '}${(e as Error).message}`);
      return;
    }
    for (const k of keys) actionLog.log(`DELETE FROM ${name} WHERE ${whereOf(k, true)}`, '1 row deleted', Date.now() - t0);
    void vscode.window.showInformationMessage(`${keys.length} row(s) deleted from "${name}".`);
    await runSql(target, sqls, title, view);
  };

  const applyEdits = async (
    target: QueryTarget,
    view: TableView,
    /** what filled the grid; run again after saving, so a filter stays */
    sqls: string[],
    title: string,
    blocks: ResultBlock[],
    bi: number,
    edits: CellEdit[],
  ): Promise<CellEdit[] | void> => {
    const table = view.table;
    const block = blocks[bi];
    const res = block?.result;
    const ed = block?.edit;
    if (!res || !ed || !edits.length) return;
    const cfg = await store.getWithPassword(target.connectionId);
    if (!cfg) return;
    let driver;
    try {
      driver = await getDriver(cfg, 'read');
    } catch {
      vscode.window.showErrorMessage('Could not connect. See Action Output for details.');
      return;
    }
    const name = driver.displayName(table);
    // check every edit again here: the page is only a messenger
    type Change = RowUpdate & { label: string; cells: CellEdit[] };
    const byRow = new Map<number, Change>();
    const seen = new Set<string>();
    try {
      for (const e of edits) {
        const isNew = !!ed.insert && Number.isInteger(e.row) && e.row >= res.rows.length && e.row < res.rows.length + NEW_ROWS;
        const row = isNew ? {} : Number.isInteger(e.row) ? res.rows[e.row] : undefined;
        const col = Number.isInteger(e.col) ? res.columns[e.col] : undefined;
        if (!row || col === undefined) throw new Error('This cell is outside the table.');
        if (isNew ? !ed.insert!.includes(col) : ed.keys.includes(col) || ed.locked?.includes(col) || (ed.columns && !ed.columns.includes(col))) {
          throw new Error(`Column "${col}" cannot be edited.`);
        }
        const orig = row[col];
        if (!(orig === null || orig === undefined || ['string', 'number', 'boolean'].includes(typeof orig))) {
          throw new Error(`Column "${col}" holds a value that cannot be edited here.`);
        }
        if (e.value !== null && typeof e.value !== 'string') throw new Error('The new value is not text.');
        if (seen.has(`${e.row}|${e.col}`)) continue;
        seen.add(`${e.row}|${e.col}`);
        let ch = byRow.get(e.row);
        if (!ch) {
          const key = isNew ? {} : keyOf(ed.keys, row, e.row);
          ch = { ...(isNew ? { insert: true } : {}), key, changes: {}, cells: [], label: whereOf(key) };
          byRow.set(e.row, ch);
        }
        if (e.fn && !ed.expressions) throw new Error('An expression cannot be used here.');
        const v = e.fn ? sqlExpr(e.value ?? '') : coerce(orig, e.value);
        ch.changes[col] = v;
        ch.cells.push(e);
      }
    } catch (err) {
      vscode.window.showErrorMessage((err as Error).message);
      return;
    }
    // in the order of the grid, new rows last
    const items = [...byRow.entries()].sort((a, b) => a[0] - b[0]).map((x) => x[1]);
    const insertOf = (c: Change, hide: boolean) =>
      `INSERT INTO ${name} (${Object.keys(c.changes).join(', ')}) VALUES (${Object.entries(c.changes).map(([k, v]) => (hide && SENSITIVE_COLUMN.test(k) ? '***' : lit(v))).join(', ')})`;
    const sqlOf = (c: Change) =>
      c.insert ? insertOf(c, false) : `UPDATE ${name} SET ${Object.entries(c.changes).map(([k, v]) => `${k} = ${lit(v)}`).join(', ')} WHERE ${c.label}`;
    const changed = items.filter((c) => !c.insert);
    const added = items.length - changed.length;
    const n = changed.reduce((a, c) => a + c.cells.length, 0);
    const what = [changed.length && `apply ${n} change(s) in ${changed.length} row(s)`, added && `add ${added} row(s)`].filter(Boolean).join(' and ');
    const warning = driver.atomicBatch
      ? 'All rows are saved together. If one fails, nothing is saved.'
      : 'WARNING: this database cannot undo a batch. If one row fails, the rows before it stay saved.';
    const answer = await vscode.window.showWarningMessage(
      `${what[0].toUpperCase()}${what.slice(1)} ${changed.length ? 'of' : 'to'} "${name}" on ${nameOf(cfg)}?`,
      { modal: true, detail: `${warning}\n\n${items.map(sqlOf).join('\n')}` },
      'Apply',
    );
    if (answer !== 'Apply') return;

    const t0 = Date.now();
    let savedIdx: number[];
    let failure: string | undefined;
    let unknown = false;
    try {
      await (await getDriver(cfg, 'read')).updateRows(target.database ?? '', table, items);
      savedIdx = items.map((_, i) => i);
    } catch (e) {
      failure = (e as Error).message;
      savedIdx = e instanceof BatchError ? e.saved : [];
      unknown = e instanceof BatchError && e.unknown;
    }
    // values of columns that look like secrets are never written to the log
    // in Redis the key and field columns are names, not secrets, so they stay; the value is hidden when the name suggests a secret
    const redis = cfg.type === 'redis';
    const secretName = /pass|pwd|secret|token|cred|salt|otp|auth|jwt|sess|(^|[^a-z])pin([^a-z]|$)|(api|private|access|signing|encryption)[ _.:-]?key/i;
    const hideName = (c: Change) => Object.values(c.key).some((v) => secretName.test(String(v))) || secretName.test(table);
    const logOf = (c: Change) =>
      c.insert ? insertOf(c, true) : `UPDATE ${name} SET ${Object.entries(c.changes).map(([k, v]) => `${k} = ${redis ? (hideName(c) ? '***' : lit(v)) : SENSITIVE_COLUMN.test(k) ? '***' : lit(v)}`).join(', ')} WHERE ${Object.entries(c.key).map(([k, v]) => `${k} = ${redis ? lit(v) : SENSITIVE_COLUMN.test(k) ? '***' : lit(v)}`).join(' AND ')}`;
    for (const i of savedIdx) actionLog.log(logOf(items[i]), items[i].insert ? '1 row added' : '1 row updated', Date.now() - t0);
    if (failure === undefined) {
      actionLog.log(`Saved ${items.length} row(s) of ${name}`, driver.atomicBatch ? 'Committed as one transaction' : 'Done', Date.now() - t0);
      const done = [changed.length && `${changed.length} row(s) updated`, added && `${added} row(s) added`].filter(Boolean).join(', ');
      const before = res.rows.length;
      // show what is really stored
      const shown = await runSql(target, sqls, title, view);
      const bad = shown.find((b) => b.error);
      const hidden = added && !bad && (shown[0]?.result?.rows.length ?? 0) < before + added;
      vscode.window.showInformationMessage(`${done} in "${name}".${hidden ? ' The statement above the table does not read every new row, so some are not shown.' : ''}`);
      if (bad) {
        // the save worked; only showing the table again failed
        actionLog.log(`Refresh ${name}`, bad.error!, Date.now() - t0, false);
        vscode.window.showWarningMessage(`Your changes were saved, but the table could not be shown again: ${bad.error}`);
      }
      return;
    }
    if (unknown) {
      // the answer to COMMIT never arrived: it may or may not be stored, so never say "not saved"
      actionLog.log(`Save of ${name}: result unknown`, failure, Date.now() - t0, false);
      vscode.window.showWarningMessage(`${failure} Open the table again and check the rows before you edit them again.`);
      void runSql(target, sqls, title, view);
      return [];
    }
    actionLog.log(`Save failed for ${name}`, failure + (driver.atomicBatch ? ' Nothing was saved (rolled back).' : ''), Date.now() - t0, false);
    // keep the page as it is, so what was typed is not lost; mark only the rows that really were written
    const committed: CellEdit[] = [];
    for (const i of savedIdx) {
      const c = items[i];
      for (const cell of c.cells) {
        res.rows[cell.row][res.columns[cell.col]] = c.changes[res.columns[cell.col]];
        committed.push(cell);
      }
    }
    vscode.window.showErrorMessage(
      driver.atomicBatch
        ? `Nothing was saved (rolled back). Your changes are still in the grid. ${actionLog.mask(failure)}`
        : `${savedIdx.length} of ${items.length} row(s) were saved before the problem. The others are still in the grid. See Action Output.`,
    );
    return committed;
  };

  /** columns and tables to suggest while typing; only a help, so a failure is not shown */
  const loadAssist = async (cfg: ConnectionConfig, database: string, table: string): Promise<Assist> => {
    const out: Assist = { columns: [], tables: [], mongo: cfg.type === 'mongodb' };
    if (cfg.type === 'redis') return out;
    try {
      const driver = await getDriver(cfg, 'read');
      const name = (n: string) => (PLAIN_NAME[cfg.type]?.test(n) && !RESERVED.test(n) ? n : driver.quoteIdent(n));
      out.columns = (await driver.columns(database, table)).map((c) => ({ name: c.name, type: c.type, insert: name(c.name) }));
      out.tables = (await driver.tables(database)).slice(0, 3000).map((t) => ({ name: driver.displayName(t), insert: /^(mysql|mariadb)$/.test(cfg.type) ? name(t) : driver.quoteTable(t, database) }));
    } catch (e) {
      actionLog.log(`Suggestions for ${displayName(table)}`, (e as Error).message, 0, false);
    }
    return out;
  };

  const host: Host = {
    production: (id) => !!store.get(id)?.production,
    open: async (id) => {
      const cfg = await store.getWithPassword(id);
      if (!cfg) throw new Error('This connection was deleted.');
      return { cfg, driver: await getDriver(cfg, cfg.type === 'mongodb' || cfg.type === 'redis' ? 'main' : 'read') };
    },
    changed: (id) => {
      nameCache.forget(id);
      tree.refresh();
    },
    script: async (connectionId, database, sql) => {
      const doc = await vscode.workspace.openTextDocument({ language: 'sql', content: sql });
      targets.set(doc.uri.toString(), { connectionId, database });
      await vscode.window.showTextDocument(doc);
      updateStatus();
    },
  };
  const history = new QueryHistory(ctx.globalState);
  /** what an editor would run: the selection, or everything */
  const queryOf = (ed: vscode.TextEditor) => {
    const t = targets.get(ed.document.uri.toString());
    return {
      sql: ed.selection.isEmpty ? ed.document.getText() : ed.document.getText(ed.selection),
      connectionId: t?.connectionId ?? '',
      connection: (t && store.get(t.connectionId)?.name) ?? '(no connection)',
      database: t?.database,
      language: ed.document.languageId,
    };
  };
  const openSaved = async (q: SavedQuery | undefined) => {
    if (!q) return;
    const doc = await vscode.workspace.openTextDocument({ language: QUERY_LANGS.includes(q.language) ? q.language : 'sql', content: q.sql });
    if (store.get(q.connectionId)) targets.set(doc.uri.toString(), { connectionId: q.connectionId, database: q.database });
    await vscode.window.showTextDocument(doc);
    updateStatus();
  };
  const changedSettings = async (id: string) => {
    dropRedisSessions(id);
    nameCache.forget(id);
    await tree.reconnect(id);
    updateStatus();
  };
  const isMy = (t: ConnectionConfig['type']) => t === 'mysql' || t === 'mariadb';

  const nodeArg = (n?: DbNode) => n?.connectionId;
  const askFolder = async (prompt: string, value?: string) =>
    (await vscode.window.showInputBox({
      prompt,
      value,
      validateInput: (v) => {
        const name = v.trim();
        if (!name) return 'Type a name.';
        if (name.length > 60) return 'Use 60 characters at most.';
        return name !== value && store.folders().includes(name) ? 'This folder already exists.' : undefined;
      },
    }))?.trim();

  ctx.subscriptions.push(
    home,
    status,
    vscode.languages.registerCompletionItemProvider(
      QUERY_LANGS.map((language) => ({ language })),
      completionProvider(nameCache, async (doc) => {
        const t = targets.get(doc.uri.toString());
        // typing alone never opens a connection: it could ask for something
        if (!t || !pool.has(t.connectionId)) return undefined;
        const cfg = await store.getWithPassword(t.connectionId);
        return cfg && { cfg, database: t.database };
      }, splitAt),
      '.', ' ',
    ),
    view,
    view.onDidExpandElement((e) => tree.folded(e.element, true)),
    view.onDidCollapseElement((e) => tree.folded(e.element, false)),
    vscode.commands.registerCommand('dbConnect.search', () => searchTree(tree, view)),
    vscode.commands.registerCommand('dbConnect.filterRows', (n?: DbNode) => n?.kind === 'search' && filterRows(tree, view, n)),
    vscode.commands.registerCommand('dbConnect.clearFilter', (n?: DbNode) => n?.kind === 'search' && tree.setFilter(n.scope!, '')),
    vscode.window.onDidChangeActiveTextEditor(updateStatus),

    vscode.commands.registerCommand('dbConnect.addConnection', (n?: DbNode) => openConnectionForm(store, undefined, undefined, n?.kind === 'group' ? n.group : undefined)),
    vscode.commands.registerCommand('dbConnect.newFolder', async () => {
      const name = await askFolder('Name of the new folder');
      if (name) await store.addFolder(name);
    }),
    vscode.commands.registerCommand('dbConnect.renameFolder', async (n?: DbNode) => {
      if (n?.kind !== 'group' || !n.group) return;
      const name = await askFolder(`New name for "${n.group}"`, n.group);
      if (name && name !== n.group) await store.changeFolder(n.group, name);
    }),
    vscode.commands.registerCommand('dbConnect.deleteFolder', async (n?: DbNode) => {
      if (n?.kind !== 'group' || !n.group) return;
      const inside = store.list().filter((c) => c.group === n.group).length;
      if (inside) {
        const detail = `The ${inside} connection(s) in it are kept and move out of the folder.`;
        if ((await vscode.window.showWarningMessage(`Delete the folder "${n.group}"?`, { modal: true, detail }, 'Delete Folder')) !== 'Delete Folder') return;
      }
      await store.changeFolder(n.group, undefined);
    }),
    vscode.commands.registerCommand('dbConnect.moveToFolder', async (n?: DbNode) => {
      const cfg = n?.connectionId ? store.get(n.connectionId) : undefined;
      if (!cfg) return;
      type Item = vscode.QuickPickItem & { to?: string; create?: boolean };
      const items: Item[] = [
        ...store.folders().filter((f) => f !== cfg.group).map((f): Item => ({ label: `$(folder) ${f}`, to: f })),
        { label: '$(new-folder) New folder…', create: true },
        ...(cfg.group ? [{ label: '$(close) No folder', description: `take it out of "${cfg.group}"` }] : []),
      ];
      const pick = await vscode.window.showQuickPick(items, { placeHolder: `Move "${cfg.name}" to` });
      if (!pick) return;
      const to = pick.create ? await askFolder('Name of the new folder') : pick.to;
      if (pick.create && !to) return;
      await store.move(cfg.id, to);
    }),
    vscode.commands.registerCommand('dbConnect.refreshAll', async () => {
      await pool.closeAll();
      for (const c of store.list()) {
        nameCache.forget(c.id);
        await tree.reconnect(c.id);
      }
      tree.refresh();
    }),
    vscode.commands.registerCommand('dbConnect.refresh', async (n?: DbNode) => {
      const id = nodeArg(n);
      if (!id) return;
      nameCache.forget(id);
      await tree.reconnect(id);
    }),
    vscode.commands.registerCommand('dbConnect.editConnection', (n?: DbNode) => {
      const cfg = nodeArg(n) && store.get(nodeArg(n)!);
      if (cfg) openConnectionForm(store, cfg, (saved) => changedSettings(saved.id));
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
        type === 'mongodb' ? `db.getCollection(${JSON.stringify(n?.table ?? 'collection')}).find({}).limit(20)`
        : type === 'redis' ? (n?.table ? `GET ${JSON.stringify(n.table)}` : 'PING')
        : '';
      const doc = await vscode.workspace.openTextDocument({
        language: type === 'mongodb' ? 'dbconnect-mongo' : type === 'redis' ? 'dbconnect-redis' : 'sql',
        content,
      });
      targets.set(doc.uri.toString(), target);
      void prepare(target);
      await vscode.window.showTextDocument(doc);
      updateStatus();
    }),
    vscode.commands.registerCommand('dbConnect.selectConnection', async () => {
      const ed = vscode.window.activeTextEditor;
      if (!ed) return;
      const t = await pickTarget();
      if (t) {
        targets.set(ed.document.uri.toString(), t);
        void prepare(t);
      }
      updateStatus();
    }),
    vscode.commands.registerCommand('dbConnect.openTable', async (n?: DbNode) => {
      if (!n?.connectionId || !n.table) return;
      const cfg = await store.getWithPassword(n.connectionId);
      if (!cfg) return;
      if (cfg.type === 'redis') return openRedisBrowser(host, cfg, n.database ?? '0', n.table);
      if (cfg.type === 'mongodb' && n.database !== undefined) return openMongoBrowser(host, cfg, n.database, n.table);
      const driver = await getDriver(cfg, 'read').catch(() => {
        vscode.window.showErrorMessage('Could not connect. See Action Output for details.');
        return undefined;
      });
      if (!driver) return;
      const sql = driver.previewQuery(n.table, pageSize(), n.database);
      await runSql({ connectionId: n.connectionId, database: n.database }, [sql], driver.displayName(n.table), {
        table: n.table,
        assist: await loadAssist(cfg, n.database ?? '', n.table),
      });
    }),
    vscode.commands.registerCommand('dbConnect.copyName', async (n?: DbNode) => {
      if (!n?.table) return;
      const cfg = n.connectionId ? store.get(n.connectionId) : undefined;
      const readable = cfg && (cfg.type === 'postgres' || cfg.type === 'sqlserver') ? displayName(n.table) : n.table;
      await vscode.env.clipboard.writeText(readable);
    }),
    vscode.commands.registerCommand('dbConnect.tableInfo', (n?: DbNode) => {
      const cfg = n?.connectionId ? store.get(n.connectionId) : undefined;
      if (!cfg || !n?.table) return;
      if (cfg.type === 'redis') return openRedisBrowser(host, cfg, n.database ?? '0', n.table);
      if (cfg.type === 'mongodb' && n.database !== undefined) return openMongoBrowser(host, cfg, n.database, n.table, 'Schema');
      const name = cfg.type === 'postgres' || cfg.type === 'sqlserver' ? displayName(n.table) : n.table;
      openInspector(host, cfg, { connectionId: cfg.id, database: n.database ?? '', table: n.table }, n.database ? `${n.database}.${name}` : name);
    }),
    ...(['exportTable', 'importTable', 'exportDatabase', 'importSql'] as const).map((name) =>
      vscode.commands.registerCommand(`dbConnect.${name}`, async (n?: DbNode) => {
        const cfg = n?.connectionId ? await store.getWithPassword(n.connectionId) : undefined;
        if (!cfg || n?.database === undefined) return;
        const forTable = name === 'exportTable' || name === 'importTable';
        if (cfg.readOnly && name.startsWith('import')) return void vscode.window.showInformationMessage(READ_ONLY);
        if (forTable && !n.table) return;
        // the page of a collection has Import and Export, with its filter
        if (cfg.type === 'mongodb' && forTable) return openMongoBrowser(host, cfg, n.database, n.table!);
        let driver;
        try {
          driver = await getDriver(cfg);
        } catch {
          return void vscode.window.showErrorMessage('Could not connect. See Action Output for details.');
        }
        const db = n.database;
        if (cfg.type === 'mongodb') {
          const open = () => driver.mongoDb!(db);
          if (name === 'exportDatabase') return exportMongo(open, db);
          if (await importMongo(open, db, nameOf(cfg))) tree.refresh();
          return;
        }
        if (cfg.type === 'redis') {
          const open = () => driver.redisSession!(db);
          if (name === 'exportTable' || name === 'exportDatabase') return exportRedis(open, db, n.table);
          if (await importRedis(open, db, nameOf(cfg))) tree.refresh();
          return;
        }
        if (name === 'exportTable') return exportTable({ cfg, driver, db: n.database, table: n.table! });
        if (name === 'exportDatabase') return exportDatabase(driver, n.database);
        const changed = name === 'importTable' ? await importTable(cfg, driver, n.database, n.table!) : await importSql(cfg, driver, n.database, (s, fresh) => splitAt(s, cfg.type, fresh));
        if (changed) tree.refresh();
      }),
    ),
    ...(['importOnServer', 'exportOnServer', 'serverJobs'] as const).map((name) =>
      vscode.commands.registerCommand(`dbConnect.${name}`, async (n?: DbNode) => {
        const cfg = n?.connectionId ? await store.getWithPassword(n.connectionId) : undefined;
        if (!cfg || n?.database === undefined) return;
        const open = () => getDriver(cfg);
        if (cfg.readOnly && name === 'importOnServer') return void vscode.window.showInformationMessage(READ_ONLY);
        if (name === 'importOnServer') await importOnServer(cfg, open, n.database);
        else if (name === 'exportOnServer') await exportOnServer(cfg, open, n.database);
        else openServerJobs(cfg, open);
      }),
    ),
    vscode.commands.registerCommand('dbConnect.openRoutine', async (n?: DbNode) => {
      const oid = n?.pg?.oid;
      if (!n?.connectionId || n.database === undefined || !oid || !/^\d+$/.test(oid)) return;
      try {
        const { driver } = await host.open(n.connectionId);
        const r = await driver.query(`SELECT pg_get_functiondef(${oid}::oid) AS d`, n.database);
        await host.script(n.connectionId, n.database, String(r.rows[0]?.d ?? '').trimEnd() + ';\n');
      } catch (e) {
        actionLog.log(`Open ${n.label}`, (e as Error).message, 0, false);
        vscode.window.showErrorMessage('Could not read the source. See Action Output.');
      }
    }),
    vscode.commands.registerCommand('dbConnect.processes', (n?: DbNode) => {
      const cfg = n?.connectionId ? store.get(n.connectionId) : undefined;
      if (!cfg) return;
      if (!hasProcesses(cfg.type)) return void vscode.window.showInformationMessage('The list of sessions is available for MySQL, MariaDB, PostgreSQL and SQL Server.');
      openProcesses(cfg, async () => {
        const now = await store.getWithPassword(cfg.id);
        if (!now) throw new Error('This connection was deleted.');
        return { cfg: now, driver: await getDriver(now, 'apart') };
      });
    }),
    vscode.commands.registerCommand('dbConnect.logStatus', (n?: DbNode) => {
      const cfg = n?.connectionId ? store.get(n.connectionId) : undefined;
      if (!cfg) return;
      if (!hasLog(cfg.type)) return void vscode.window.showInformationMessage('This page is available for MySQL, MariaDB and PostgreSQL.');
      openLogStatus(host, cfg);
    }),
    vscode.commands.registerCommand('dbConnect.history', (n?: DbNode) => {
      const cfg = n?.connectionId ? store.get(n.connectionId) : undefined;
      if (!cfg || !n) return;
      if (!hasLog(cfg.type)) return void vscode.window.showInformationMessage('The history of changes is available for MySQL, MariaDB and PostgreSQL.');
      openHistory(host, cfg, n.database, n.table);
    }),
    vscode.commands.registerCommand('dbConnect.schemaInfo', (n?: DbNode) => {
      const cfg = n?.connectionId ? store.get(n.connectionId) : undefined;
      if (!cfg || n?.database === undefined) return;
      if (cfg.type === 'redis') return openRedisBrowser(host, cfg, n.database ?? '0');
      openInspector(host, cfg, { connectionId: cfg.id, database: n.database }, n.database);
    }),
    vscode.commands.registerCommand('dbConnect.alterSchema', (n?: DbNode) => {
      const cfg = n?.connectionId ? store.get(n.connectionId) : undefined;
      if (!cfg || n?.database === undefined) return;
      if (cfg.type === 'redis') return openRedisBrowser(host, cfg, n.database ?? '0');
      if (!isMy(cfg.type)) return void vscode.window.showInformationMessage('The schema editor is only available for MySQL and MariaDB.');
      openSchemaEditor(host, cfg, { connectionId: cfg.id, database: n.database });
    }),
    vscode.commands.registerCommand('dbConnect.alterTable', async (n?: DbNode) => {
      if (!n?.connectionId || !n.table) return;
      const cfg = await store.getWithPassword(n.connectionId);
      if (!cfg) return;
      if (cfg.type === 'redis') return openRedisBrowser(host, cfg, n.database ?? '0', n.table);
      if (cfg.type === 'mongodb' && n.database !== undefined) return openMongoBrowser(host, cfg, n.database, n.table, 'Validation');
      if (cfg.type === 'mongodb') {
        vscode.window.showInformationMessage('Alter Table is only available for SQL databases.');
        return;
      }
      const driver = await getDriver(cfg).catch(() => {
        vscode.window.showErrorMessage('Could not connect. See Action Output for details.');
        return undefined;
      });
      if (!driver) return;
      if ((isMy(cfg.type) || cfg.type === 'postgres') && n.database !== undefined) {
        await openTableEditor(host, cfg, { connectionId: cfg.id, database: n.database, table: n.table });
        return;
      }
      const content = alterTemplate(driver, cfg.type, n.table, n.database);
      if (!content) {
        vscode.window.showErrorMessage('This table name has line breaks, control characters, a semicolon or a comment marker, so no template was made.');
        return;
      }
      const doc = await vscode.workspace.openTextDocument({ language: 'sql', content });
      targets.set(doc.uri.toString(), { connectionId: n.connectionId, database: n.database });
      await vscode.window.showTextDocument(doc);
      updateStatus();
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
      const sqls = splitSql(text, store.get(target.connectionId)?.type);
      if (!sqls.length) return;
      if (!(await ensureDatabase(target))) return;
      await history.add({ ...queryOf(ed), sql: text });
      await runSql(target, sqls, 'Query Result');
    }),
    vscode.commands.registerCommand('dbConnect.explain', async () => {
      const ed = vscode.window.activeTextEditor;
      if (!ed || ed.document.languageId !== 'sql') return void vscode.window.showInformationMessage('Open a SQL query first.');
      const key = ed.document.uri.toString();
      let target = targets.get(key);
      if (!target) {
        target = await pickTarget();
        if (!target) return;
        targets.set(key, target);
        updateStatus();
      }
      const type = store.get(target.connectionId)?.type;
      if (!type) return;
      const text = ed.document.getText();
      const chosen = ed.selection.isEmpty ? undefined : splitSql(ed.document.getText(ed.selection), type);
      if (chosen && chosen.length > 1) return void vscode.window.showInformationMessage('Select one statement to explain.');
      // without a selection: the statement that the cursor is in
      const sql = chosen ? chosen[0] : statementAt(text, type, ed.document.offsetAt(ed.selection.active));
      if (!sql) return;
      const why = noPlan(type, sql);
      if (why) return void vscode.window.showInformationMessage(why);
      if (!(await ensureDatabase(target))) return;
      const cfg = store.get(target.connectionId);
      if (cfg) openExplain(host, cfg, target.database ?? cfg.database ?? '', sql);
    }),
    vscode.commands.registerCommand('dbConnect.compare', async (n?: DbNode) => {
      const cfg = n?.connectionId ? store.get(n.connectionId) : undefined;
      if (!cfg || n?.database === undefined) return;
      if (!canCompare(cfg.type)) return void vscode.window.showInformationMessage('The structure can be compared for MySQL, MariaDB and PostgreSQL.');
      const same = store.list().filter((c) => c.type === cfg.type);
      const pick = same.length < 2 ? { c: cfg } : await vscode.window.showQuickPick(
        [cfg, ...same.filter((c) => c.id !== cfg.id)].map((c) => ({ label: nameOf(c), description: c.id === cfg.id ? 'this connection' : `${c.username}@${c.host}:${c.port}`, c })),
        { placeHolder: `Compare "${n.database}" with a database of which connection?` });
      const full = pick && (await store.getWithPassword(pick.c.id));
      if (!full) return;
      let names: string[];
      try {
        names = full.database ? [full.database] : await (await getDriver(full, 'read')).databases();
      } catch {
        return void vscode.window.showErrorMessage('Could not connect. See Action Output for details.');
      }
      names = names.filter((d) => !(full.id === cfg.id && d === n.database) && !/^(information_schema|performance_schema|sys|mysql)$/i.test(d));
      if (!names.length) return void vscode.window.showInformationMessage('There is no other database to compare with on this connection.');
      const database = await vscode.window.showQuickPick(names, { placeHolder: `Compare "${n.database}" with which database?` });
      if (database) openCompare(host, { cfg, database: n.database }, { cfg: full, database });
    }),
    // the same commands with titles in another language; the menus choose by the setting
    ...((ctx.extension.packageJSON.contributes?.commands ?? []) as { command: string }[])
      .map((c) => /^(dbConnect\.\w+)\.\w+$/.exec(c.command))
      .filter((m) => !!m)
      .map(([id, base]) => vscode.commands.registerCommand(id, (...a: unknown[]) => vscode.commands.executeCommand(base, ...a))),
    vscode.commands.registerCommand('dbConnect.language', async () => {
      const now = vscode.workspace.getConfiguration('dbConnect').get<string>('language', 'en');
      const pick = await vscode.window.showQuickPick(
        LANGUAGES.map((l) => ({ ...l, description: l.id === now ? '✓' : '' })), { placeHolder: 'Language of DB Connect / ภาษาของ DB Connect' });
      if (pick && pick.id !== now) await vscode.workspace.getConfiguration('dbConnect').update('language', pick.id, vscode.ConfigurationTarget.Global);
    }),
    vscode.workspace.onDidChangeConfiguration(async (e) => {
      if (!e.affectsConfiguration('dbConnect.language')) return;
      const thai = vscode.workspace.getConfiguration('dbConnect').get('language') === 'th';
      const button = thai ? 'โหลดหน้าต่างใหม่' : 'Reload window';
      const text = thai ? 'โหลดหน้าต่างใหม่เพื่อใช้ DB Connect ภาษาไทย บันทึก query ที่เปิดอยู่ก่อน' : 'Reload the window to use DB Connect in English. Save your open queries first.';
      if ((await vscode.window.showInformationMessage(text, button)) === button) void vscode.commands.executeCommand('workbench.action.reloadWindow');
    }),
    vscode.commands.registerCommand('dbConnect.exportConnections', async () => {
      const list = store.list();
      if (!list.length) return void vscode.window.showInformationMessage('There are no connections to export.');
      const pick = await vscode.window.showQuickPick(
        list.map((c) => ({ label: c.name, description: [TYPE_LABELS[c.type], `${c.username ? c.username + '@' : ''}${c.host}:${c.port}`, c.group].filter(Boolean).join(' · '), picked: true, c })),
        { canPickMany: true, title: 'Export connections. Passwords are not included; addresses and user names are.', placeHolder: 'Choose the connections for the file' });
      if (!pick?.length) return;
      const uri = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(join(homedir(), 'db-connections.json')), filters: { JSON: ['json'] }, title: 'Export connections' });
      if (!uri) return;
      try {
        await writeFile(uri.fsPath, writeConnections(pick.map((p) => p.c)), { mode: 0o600 });
        void vscode.window.showInformationMessage(`${pick.length} connection(s) exported without passwords.`);
      } catch (e) {
        void vscode.window.showErrorMessage(`The file could not be written. ${(e as Error).message}`);
      }
    }),
    vscode.commands.registerCommand('dbConnect.importConnections', async () => {
      const uri = (await vscode.window.showOpenDialog({ filters: { JSON: ['json'] }, title: 'Import connections' }))?.[0];
      if (!uri) return;
      try {
        if ((await stat(uri.fsPath)).size > MAX_FILE) throw new Error('This file is too large to hold connections.');
        const { list, skipped } = readConnections(await readFile(uri.fsPath, 'utf8'));
        const left = skipped ? ` ${skipped} could not be read and are left out.` : '';
        if (!list.length) throw new Error(`There is no connection to import.${left}`);
        const now = store.list();
        const known = (c: ConnectionConfig) => now.some((x) => sameConnection(x, c));
        const pick = await vscode.window.showQuickPick(
          list.map((c) => ({
            label: nameOf(c), picked: !known(c), c,
            description: [known(c) && 'already here', TYPE_LABELS[c.type], `${c.username ? c.username + '@' : ''}${c.container ?? c.host}:${c.port}`, c.ssh?.enabled && `SSH ${c.ssh.host}`, c.ssl && c.sslAllowSelfSigned && 'certificate not checked', c.group].filter(Boolean).join(' · '),
          })),
          { canPickMany: true, title: `Import connections.${left}`, placeHolder: 'Choose the connections to add. Nothing that is here is changed.' });
        if (!pick?.length) return;
        for (const p of pick) await store.save(p.c);
        void vscode.window.showInformationMessage(`${pick.length} connection(s) added. The file holds no passwords: use Edit Connection (✎) to type them.`);
      } catch (e) {
        void vscode.window.showErrorMessage(`Nothing was imported. ${(e as Error).message}`);
      }
    }),
    vscode.commands.registerCommand('dbConnect.stopQuery', stopQuery),
    vscode.commands.registerCommand('dbConnect.queryHistory', async () => openSaved(await history.pick(false))),
    vscode.commands.registerCommand('dbConnect.savedQueries', async () => openSaved(await history.pick(true))),
    vscode.commands.registerCommand('dbConnect.saveQuery', async () => {
      const ed = vscode.window.activeTextEditor;
      if (!ed || !QUERY_LANGS.includes(ed.document.languageId)) return void vscode.window.showInformationMessage('Open a query editor first.');
      try {
        if (await history.save(queryOf(ed))) void vscode.window.showInformationMessage('Query saved. Find it under "Saved Queries".');
      } catch (e) {
        void vscode.window.showErrorMessage((e as Error).message);
      }
    }),
    vscode.window.registerWebviewViewProvider(ActionLogViewId, actionLog, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand('dbConnect.forgetSshHost', async () => {
      const known = ctx.globalState.get<Record<string, string>>('dbConnect.sshHosts', {});
      const keys = Object.keys(known);
      if (!keys.length) return void vscode.window.showInformationMessage('No SSH servers are remembered yet.');
      const pick = await vscode.window.showQuickPick(keys, { placeHolder: 'Forget which SSH server? You will be asked to confirm its fingerprint again.' });
      if (!pick) return;
      const { [pick]: _gone, ...rest } = known;
      await ctx.globalState.update('dbConnect.sshHosts', rest);
    }),
    vscode.commands.registerCommand('dbConnect.clearActionOutput', () => actionLog.clear()),
    vscode.commands.registerCommand('dbConnect.checkForUpdates', () => checkForUpdates(ctx, true)),
    { dispose: () => void pool.closeAll() },
  );
  updateStatus();
  if (vscode.workspace.getConfiguration('dbConnect').get<boolean>('checkForUpdates', true)) {
    void checkForUpdates(ctx, false);
  }
}

const WORD = /[\w$\u0080-\uffff]/;

/**
 * Split a document into statements the way the server of this type reads them.
 *  - MySQL / MariaDB: backslash escapes, `#` and `-- ` comments, optimizer hints (plus and bang block comments) kept
 *  - PostgreSQL: no backslash escape (except E'..'), $tag$..$tag$ bodies stay whole, nested block comments
 *  - SQL Server: [bracketed] names, a DECLARE / BEGIN / IF / WHILE / CREATE PROC.. runs to the next GO line, GO separates batches
 *  - Oracle: no backslash escape, q-quoted strings, a BEGIN / DECLARE / CREATE PROCEDURE.. block runs to a line holding only `/`
 *  - Redis: one command per line, nothing is a comment, nothing is split on `;`
 *  - MongoDB / unknown: quotes with backslash escapes, `;` splits, `--` is not a comment for MongoDB
 */
export function splitSql(text: string, type?: ConnectionConfig['type']): string[] {
  if (type === 'redis') return text.split(/\r\n|\n|\r/).map((l) => l.trim()).filter(Boolean);
  return splitAt(text, type).map((p) => p.sql);
}

/** The statement that this place of the text belongs to; behind the last one, the last one. */
export function statementAt(text: string, type: ConnectionConfig['type'], at: number): string | undefined {
  const list = splitAt(text, type);
  return (list.find((p) => at <= p.end) ?? list[list.length - 1])?.sql;
}

/** The same, with the end of each statement in `text`. `fresh`: the text starts at the beginning of a line. */
export function splitAt(text: string, type?: ConnectionConfig['type'], fresh = true): Piece[] {
  const my = type === 'mysql' || type === 'mariadb';
  const pg = type === 'postgres';
  const ms = type === 'sqlserver';
  const ora = type === 'oracle';
  const mongo = type === 'mongodb';
  const out: Piece[] = [];
  let cur = '';
  let blank = true; // nothing but space in `cur`
  let block = false;
  // PostgreSQL: a `;` inside ( ) or inside the BEGIN ATOMIC .. END of a routine does not end the statement
  let parens = 0;
  let begins = 0;
  let words: string[] = [];
  const name = /[\w$\u0080-\uffff]+/y;
  const flush = (end: number) => {
    if (cur.trim()) out.push({ sql: cur.trim(), end });
    cur = '';
    blank = true;
    block = false;
    parens = begins = 0;
    words = [];
  };
  const blockStart = (rest: string) =>
    ms ? /^(declare|begin|if|while|create\s+(or\s+alter\s+)?(proc|procedure|function|trigger|view)|alter\s+(proc|procedure|function|trigger|view))\b/i.test(rest)
    : ora ? /^(begin|declare|create\s+(or\s+replace\s+)?(editionable\s+|noneditionable\s+)?(function|procedure|package|trigger|type))\b/i.test(rest)
    : false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    const lineStart = i === 0 ? fresh : text[i - 1] === '\n';
    // a line with only "/" (Oracle) or GO (SQL Server) ends the statement
    if (lineStart && (ms || ora)) {
      const m = (ms ? /^[ \t]*GO(?:[ \t]+\d+)?[ \t]*(?:\r?\n|$)/i : /^[ \t]*\/[ \t]*(?:\r?\n|$)/).exec(text.slice(i, i + 200));
      if (m) {
        i += m[0].length;
        flush(i);
        continue;
      }
    }
    if (blank && !/\s/.test(ch) && ch !== '-' && ch !== '/' && ch !== '#') block = blockStart(text.slice(i, i + 120));
    // comments
    if (ch === '-' && next === '-' && (!my || /^(\s|$)/.test(text[i + 2] ?? '')) && !mongo) {
      const end = text.indexOf('\n', i);
      i = end === -1 ? text.length : end;
      cur += '\n';
      i++;
      continue;
    }
    if (my && ch === '#') {
      const end = text.indexOf('\n', i);
      i = end === -1 ? text.length : end;
      continue;
    }
    if (ch === '/' && next === '*') {
      const keep = my && text[i + 2] === '!' || text[i + 2] === '+';
      let j = i + 2;
      let depth = 1;
      while (j < text.length && depth) {
        if ((pg || ms) && text[j] === '/' && text[j + 1] === '*') { depth++; j += 2; }
        else if (text[j] === '*' && text[j + 1] === '/') { depth--; j += 2; }
        else j++;
      }
      if (keep) {
        cur += text.slice(i, j);
        blank = false;
      } else cur += ' ';
      i = j;
      continue;
    }
    // dollar quoting
    if (pg && ch === '$' && !(i > 0 && WORD.test(text[i - 1]))) {
      const m = /^\$([A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/.exec(text.slice(i, i + 100));
      if (m) {
        const end = text.indexOf(m[0], i + m[0].length);
        const stop = end === -1 ? text.length : end + m[0].length;
        cur += text.slice(i, stop);
        blank = false;
        i = stop;
        continue;
      }
    }
    // [bracketed] names
    if (ms && ch === '[') {
      let j = i + 1;
      while (j < text.length) {
        if (text[j] === ']' && text[j + 1] === ']') j += 2;
        else if (text[j] === ']') { j++; break; }
        else j++;
      }
      cur += text.slice(i, j);
      blank = false;
      i = j;
      continue;
    }
    // q'[ ... ]' strings
    if (ora && ch === "'" && /^[qQ]$/.test(text[i - 1] ?? '') && !(i > 1 && WORD.test(text[i - 2])) && next && !/\s/.test(next)) {
      const close = ({ '[': ']', '{': '}', '(': ')', '<': '>' } as Record<string, string>)[next] ?? next;
      const end = text.indexOf(close + "'", i + 2);
      const stop = end === -1 ? text.length : end + 2;
      cur += text.slice(i, stop);
      blank = false;
      i = stop;
      continue;
    }
    // quoted text
    if (ch === "'" || ch === '"' || (my && ch === '`')) {
      const escapes = my || mongo || type === undefined ? ch !== '`' : pg && ch === "'" && /^[eE]$/.test(text[i - 1] ?? '') && !(i > 1 && WORD.test(text[i - 2]));
      let j = i + 1;
      while (j < text.length) {
        if (escapes && text[j] === '\\') j += 2;
        else if (text[j] === ch) { j++; break; }
        else j++;
      }
      cur += text.slice(i, Math.min(j, text.length));
      blank = false;
      i = j;
      continue;
    }
    if (pg && /[A-Za-z_\u0080-\uffff]/.test(ch)) {
      name.lastIndex = i;
      const word = name.exec(text)![0];
      const w = word.length < 12 ? word.toLowerCase() : '';
      if (words.length < 4) words.push(w);
      if (words[0] === 'create' && /^(or replace )?(function|procedure)\b/.test(words.slice(1).join(' ')) && !parens) {
        if (w === 'begin' || (w === 'case' && begins)) begins++;
        else if (w === 'end' && begins) begins--;
      }
      cur += word;
      blank = false;
      i += word.length;
      continue;
    }
    if (pg && ch === '(') parens++;
    else if (pg && ch === ')' && parens) parens--;
    if (ch === ';' && !block && !parens && !begins) {
      i++;
      flush(i);
      continue;
    }
    cur += ch;
    if (blank && !/\s/.test(ch)) blank = false;
    i++;
  }
  flush(text.length);
  return out;
}

/** Starting point for ALTER TABLE in the dialect of the server. Every line is a comment. */
export function alterTemplate(
  driver: { quoteIdent(n: string): string; quoteTable(t: string, db?: string): string; displayName(t: string): string },
  type: ConnectionConfig['type'],
  table: string,
  database?: string,
): string | undefined {
  // a name holding ; or a comment marker could end the statement early or hide the rest, so no template is made for it
  const unsafe = (x?: string) => !!x && (CONTROL.test(x) || /;|--|\/\*|\*\//.test(x));
  if (unsafe(table) || unsafe(database)) return undefined;
  // sp_rename does not accept a database name in front of the table
  const q = type === 'sqlserver' ? driver.quoteTable(table) : driver.quoteTable(table, database);
  const col = driver.quoteIdent('new_column');
  const renamed = driver.quoteIdent('renamed_column');
  let add: string, drop: string, rename: string;
  if (type === 'sqlserver') {
    add = `ALTER TABLE ${q} ADD ${col} NVARCHAR(255) NULL;`;
    drop = `ALTER TABLE ${q} DROP COLUMN ${col};`;
    const lit = (x: string) => x.replace(/'/g, "''");
    rename = `EXEC sp_rename N'${lit(q)}.${lit(col)}', N'renamed_column', 'COLUMN';`;
  } else if (type === 'oracle') {
    add = `ALTER TABLE ${q} ADD (${col} VARCHAR2(255));`;
    drop = `ALTER TABLE ${q} DROP COLUMN ${col};`;
    rename = `ALTER TABLE ${q} RENAME COLUMN ${col} TO ${renamed};`;
  } else {
    add = `ALTER TABLE ${q} ADD COLUMN ${col} VARCHAR(255);`;
    drop = `ALTER TABLE ${q} DROP COLUMN ${col};`;
    rename = `ALTER TABLE ${q} RENAME COLUMN ${col} TO ${renamed};`;
  }
  return (
    [
      `-- Alter table ${driver.displayName(table)}. Remove the leading -- from the statement you need, select it and press Cmd+Enter.`,
      '-- Nothing runs until you do.',
      '',
      `-- ${add}`,
      `-- ${drop}`,
      `-- ${rename}`,
    ].join('\n') + '\n'
  );
}

export function deactivate() {}
