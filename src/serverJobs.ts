import * as crypto from 'crypto';
import { once } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { actionLog } from './actionLog';
import { located } from './docker';
import { Driver } from './drivers';
import { FileKind, IDENTITY, Job, JobInfo, PATHS, Place, appName, canReadPosition, dumpVersionScript, exportScript, importScript, kindOf, listScript, parseJobs, probeScript, shq, startScript, stopScript } from './remoteJob';
import { check, work } from './transferView';
import { Shell, openShell, sh } from './tunnel';
import { ConnectionConfig, nameOf } from './types';

const isMy = (cfg: ConnectionConfig) => cfg.type === 'mysql' || cfg.type === 'mariadb';
const size = (n: number) => (n < 1048576 ? `${Math.max(1, Math.round(n / 1024))} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(1)} GB`);

/** Why this connection cannot run work on its server, or undefined. */
function unsupported(cfg: ConnectionConfig) {
  if (!isMy(cfg) && cfg.type !== 'postgres') return 'Running on the server is available for MySQL, MariaDB and PostgreSQL.';
  if (!cfg.ssh?.enabled && process.platform === 'win32') return 'This needs SSH here. Edit the connection, turn on "Use SSH tunnel" and fill in the server where the database runs.';
  if (/[\r\n]/.test(cfg.password ?? '')) return 'The password holds a line break, which cannot be passed to the server.';
  return undefined;
}

const password = (cfg: ConnectionConfig) => `${cfg.password ?? ''}\n`;

/** The folder for our files, readable only by this user. */
async function rootOf(c: Shell) {
  const home = (await sh(c, 'umask 077; mkdir -p "$HOME/.dbconnect/jobs" "$HOME/.dbconnect/files" "$HOME/.dbconnect/exports" && chmod 700 "$HOME/.dbconnect" && printf %s "$HOME"')).trim();
  if (!home.startsWith('/')) throw new Error('The home folder on the server was not found.');
  return { home, root: `${home}/.dbconnect` };
}

/** Find programs on the server, or in the container of the database, that reach the very database shown in the sidebar. */
async function findPlace(c: Shell, cfg: ConnectionConfig, driver: Driver, db: string, position = false): Promise<Place> {
  const version = position ? String((await driver.query('SELECT VERSION() AS v')).rows[0].v) : '';
  const wanted = String((await driver.query(isMy(cfg) ? IDENTITY.my : IDENTITY.pg, db)).rows[0]?.i ?? '');
  const at = await located(cfg);
  const places: Place[] = [{ host: at.host, port: at.port }];
  const list = await sh(c, `${PATHS}docker ps --format '{{.Names}}|{{.Ports}}' 2>/dev/null || true`);
  for (const line of list.split('\n').filter(Boolean)) {
    const [name, ports = ''] = line.split('|');
    const m = new RegExp(`:${at.port}->(\\d+)/tcp`).exec(ports);
    if (name === cfg.container) places.push({ container: name, host: '127.0.0.1', port: cfg.port });
    else if (cfg.container) continue;
    else if (m) places.push({ container: name, host: '127.0.0.1', port: Number(m[1]) });
    else if (name === cfg.host) places.push({ container: name, host: '127.0.0.1', port: cfg.port });
  }
  const why: string[] = [];
  for (const p of places) {
    const label = p.container ? `container "${p.container}"` : 'the server itself';
    try {
      const got = (await sh(c, probeScript(cfg, db, p), password(cfg))).trim().split('\n').pop();
      if (wanted && got === wanted) {
        const dump = position ? (await sh(c, dumpVersionScript(cfg, p))).trim() : '';
        if (!position || canReadPosition(version, dump)) return p;
        why.push(`${label}: this dump program cannot read the position in the binary log of a server with version ${version} (${dump})`);
      } else why.push(`${label}: another database server answered there`);
    } catch (e) {
      why.push(`${label}: ${(e as Error).message}`);
    }
  }
  const need = isMy(cfg) ? 'mysql and mysqldump' : 'psql, pg_dump and pg_restore';
  throw new Error(`No way was found to run the work on the server. It needs ${need}, on the server or in the Docker container of the database.\n${why.join('\n')}`);
}

const freeSpace = async (c: Shell, dir: string) => Number((await sh(c, `df -Pk ${shq(dir)} | awk 'NR==2 {print $4}'`)).trim()) * 1024;

async function start(c: Shell, cfg: ConnectionConfig, root: string, id: string, script: string, info: JobInfo, target = '') {
  const dir = `${root}/jobs/${id}`;
  const put = (name: string, text: string) => sh(c, `umask 077; cat >${shq(`${dir}/${name}`)}`, text);
  await sh(c, `umask 077; mkdir ${shq(dir)}`);
  await put('run.sh', script);
  if (target) await put('target', target);
  await put('info', JSON.stringify(info) + '\n');
  await sh(c, `umask 077\n${startScript(cfg, dir)}`, password(cfg));
}

const newId = () => `${new Date().toISOString().replace(/\D/g, '').slice(0, 17)}-${crypto.randomBytes(3).toString('hex')}`;

async function jobsOf(c: Shell, root: string, cfg: ConnectionConfig) {
  return parseJobs(await sh(c, listScript(root))).filter((j) => j.connectionId === cfg.id);
}

/** Send a file in order, so what is there after a broken connection is always a good beginning to continue from. */
async function upload(c: Shell, local: string, remote: string, total: number, progress: (t: string) => void, token: vscode.CancellationToken) {
  const part = `${remote}.part`;
  const there = async (p: string) => Number((await sh(c, `[ -f ${shq(p)} ] && wc -c <${shq(p)} || echo 0`)).trim());
  if ((await there(remote)) === total) return;
  let from = await there(part);
  if (from > total) from = 0;
  const free = await freeSpace(c, path.posix.dirname(remote));
  if (free < total - from) throw new Error(`The server has only ${size(free)} free, and the file still needs ${size(total - from)}.`);
  const p = await c.start(`umask 077; cat ${from ? '>>' : '>'}${shq(part)}`);
  let lost = '';
  p.stderr.on('data', (d: Buffer) => (lost += d));
  p.stdout.resume();
  let closed = false;
  const end = p.closed.then(() => { closed = true; });
  let sent = from;
  const t0 = Date.now();
  let shown = 0;
  try {
    if (from < total) {
      for await (const b of fs.createReadStream(local, { start: from, highWaterMark: 256 * 1024 })) {
        check(token);
        if (closed) break;
        if (!p.stdin.write(b)) await Promise.race([once(p.stdin, 'drain'), end]);
        sent += (b as Buffer).length;
        if (Date.now() - shown > 500) {
          shown = Date.now();
          const speed = (sent - from) / Math.max(1, (Date.now() - t0) / 1000);
          progress(`${size(sent)} of ${size(total)} (${Math.floor((sent / total) * 100)}%), ${size(speed)}/s, about ${clock((total - sent) / Math.max(1, speed))} left`);
        }
      }
    }
  } finally {
    p.stdin.end();
    await Promise.race([end, new Promise((r) => setTimeout(r, 10_000))]);
  }
  if ((await there(part)) !== total) throw new Error(`The file did not arrive completely. ${lost.trim()}`);
  await sh(c, `mv ${shq(part)} ${shq(remote)}`);
}

const clock = (s: number) => {
  const m = Math.floor(s / 60);
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : m ? `${m} min` : `${Math.ceil(s)} s`;
};

async function headOf(file: string) {
  const h = await fs.promises.open(file);
  try {
    const b = Buffer.alloc(8);
    const { bytesRead } = await h.read(b, 0, 8, 0);
    return b.subarray(0, bytesRead).toString('hex');
  } finally {
    await h.close();
  }
}

function checkKind(kind: FileKind | undefined, cfg: ConnectionConfig): FileKind {
  if (!kind) throw new Error('This kind of file is not supported. Use .sql, .sql.gz, .sql.zst' + (isMy(cfg) ? '.' : ', or a file or folder from pg_dump.'));
  if (kind === 'pgrestore' && isMy(cfg)) throw new Error('This is a PostgreSQL file. It cannot be imported into MySQL or MariaDB.');
  return kind;
}

const fail = (e: unknown) => {
  const text = actionLog.mask((e as Error).message);
  actionLog.log('Run on server', text, 0, false);
  void vscode.window.showErrorMessage(text);
};
const ready = (cfg: ConnectionConfig) => {
  const no = unsupported(cfg);
  if (no) void vscode.window.showInformationMessage(no);
  return !no;
};
const reading = <T>(title: string, job: () => Promise<T>) => vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, job);

export async function importOnServer(cfg: ConnectionConfig, getDriver: () => Promise<Driver>, db: string) {
  if (!ready(cfg)) return;
  let c: Shell | undefined;
  try {
    const driver = await getDriver();
    const ssh = (c = await openShell(cfg));
    const { home, root } = await rootOf(ssh);
    const exportsThere = (await sh(ssh, `ls -t ${shq(root)}/exports 2>/dev/null || true`)).split('\n').filter((f) => f && !f.endsWith('.part'));
    type Source = vscode.QuickPickItem & { from: 'here' | 'browse' | 'path' | 'export' };
    const items: Source[] = [
      ...(ssh.local
        ? [{ label: 'A file on this machine…', from: 'browse' as const }]
        : [{ label: 'A file on this computer', description: 'it is sent to the server first', from: 'here' as const }, { label: 'A file that is already on the server…', description: 'type its path', from: 'path' as const }]),
      ...exportsThere.map((f): Source => ({ label: f, description: 'exported on this server', from: 'export' })),
    ];
    const source = await vscode.window.showQuickPick(items, { placeHolder: `Import into "${db}" on ${ssh.place}` });
    if (!source) return;
    let local: string | undefined;
    let stat: fs.Stats | undefined;
    let remote = '';
    let kind: FileKind;
    let bytes: number;
    if (source.from === 'here') {
      local = (await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: 'Choose', title: `Import into ${db}` }))?.[0]?.fsPath;
      if (!local) return;
      stat = await fs.promises.stat(local);
      bytes = stat.size;
      if (!bytes) throw new Error('The file is empty.');
      kind = checkKind(kindOf(await headOf(local)), cfg);
      // a changed file gets another name, so an old half is never continued with it
      const mark = crypto.createHash('sha256').update(`${local}|${stat.size}|${stat.mtimeMs}`).digest('hex').slice(0, 12);
      remote = `${root}/files/${mark}-${path.basename(local).replace(/[^\w.-]+/g, '_').slice(-80)}`;
    } else {
      if (source.from === 'export') remote = `${root}/exports/${source.label}`;
      else if (source.from === 'browse') {
        // a folder can be chosen for pg_dump -Fd
        const chosen = (await vscode.window.showOpenDialog({ canSelectMany: false, canSelectFiles: true, canSelectFolders: cfg.type === 'postgres', openLabel: 'Choose', title: `Import into ${db}` }))?.[0]?.fsPath;
        if (!chosen) return;
        remote = chosen;
      } else {
        const typed = (await vscode.window.showInputBox({ prompt: 'Path on the server', placeHolder: '/backup/mydb.sql.gz', ignoreFocusOut: true }))?.trim();
        if (!typed) return;
        remote = typed.startsWith('~/') ? home + typed.slice(1) : typed;
        if (!remote.startsWith('/')) throw new Error('Type the full path, starting with /');
      }
      const r = shq(remote);
      const [what, n, hex] = (await sh(ssh, `if [ -d ${r} ]; then [ -f ${r}/toc.dat ] && echo dir || echo folder; du -sk ${r} | awk '{print $1*1024}'; elif [ -r ${r} ]; then echo file; wc -c <${r}; od -An -tx1 -N8 ${r}; else echo none; fi`)).split('\n');
      if (what === 'none') throw new Error(`"${remote}" is not on the server, or your user may not read it.`);
      if (what === 'folder') throw new Error('Choose a file. Of folders, only those made by "pg_dump -Fd" can be imported.');
      bytes = Number(n);
      if (!bytes) throw new Error('The file is empty.');
      kind = checkKind(what === 'dir' ? 'pgrestore' : kindOf(hex), cfg);
    }
    if (kind === 'zstd') await sh(ssh, `${PATHS}command -v zstd >/dev/null || { echo "The server has no zstd program to unpack this file." >&2; exit 1; }`);
    const { place, tables, busy } = await reading('Checking the server', async () => ({
      place: await findPlace(ssh, cfg, driver, db),
      tables: (await driver.tables(db)).length,
      busy: (await jobsOf(ssh, root, cfg)).some((j) => j.state === 'running' && j.action === 'import' && j.db === db),
    }));
    if (busy) throw new Error(`An import into "${db}" is still running on the server. Wait for it or stop it first.`);
    const name = path.posix.basename(local ? path.basename(local) : remote);
    const where = place.container ? `container ${place.container}` : 'server';
    const detail = [
      `File: ${name} (${size(bytes)})${local ? ', sent to the server first. Keep VS Code open until it has arrived.' : ssh.local ? '' : ', already on the server'}`,
      `Runs on: ${ssh.place}${place.container ? `, in the Docker container "${place.container}"` : ''}. After it has started you can close VS Code.`,
      tables ? `WARNING: "${db}" already has ${tables} table(s). A dump often deletes tables with the same name and creates them again.` : '',
      kind === 'pgrestore' || isMy(cfg) ? 'If it fails or is stopped, what was imported before stays.' : 'If it fails or is stopped, nothing is saved, unless the file has its own COMMIT.',
      kind === 'pgrestore' ? 'Owners and permissions in the file are left out.' : '',
      'Only import files that you trust: a script can do everything your database user may do' + (isMy(cfg) ? '.' : ', and psql scripts can also run commands on the server.'),
    ].filter(Boolean).join('\n\n');
    if ((await vscode.window.showWarningMessage(`Import into "${db}" (${nameOf(cfg)}) on the server?`, { modal: true, detail }, 'Import')) !== 'Import') return;
    if (local) {
      const ok = await work(`Send ${name} to ${ssh.place}`, async (progress, token) => {
        await upload(ssh, local!, remote, bytes, progress, token).catch((e) => {
          throw new Error(`${(e as Error).message} Nothing was imported. Choose the same file again to continue where it stopped.`);
        });
        const now = await fs.promises.stat(local!);
        if (now.size !== stat!.size || now.mtimeMs !== stat!.mtimeMs) {
          await sh(ssh, `rm -f ${shq(remote)}`);
          throw new Error('The file changed while it was sent. Nothing was imported. Try again.');
        }
        return `${name} is on the server.`;
      });
      if (!ok) return;
    }
    const id = newId();
    await start(ssh, cfg, root, id, importScript(cfg, db, place, id, remote, kind), { connectionId: cfg.id, action: 'import', db, file: name, size: bytes, where, uploaded: !!local }, local ? remote : '');
    actionLog.log(`Import ${name} into ${db} on ${ssh.place}`, 'Started on the server', 0);
    openServerJobs(cfg, getDriver);
  } catch (e) {
    fail(e);
  } finally {
    c?.end();
  }
}

export async function exportOnServer(cfg: ConnectionConfig, getDriver: () => Promise<Driver>, db: string) {
  if (!ready(cfg)) return;
  let c: Shell | undefined;
  try {
    const driver = await getDriver();
    const ssh = (c = await openShell(cfg));
    const { root } = await rootOf(ssh);
    let { place, free, used } = await reading('Checking the server', async () => ({
      place: await findPlace(ssh, cfg, driver, db),
      free: await freeSpace(ssh, `${root}/exports`),
      used: Number((await driver.query(isMy(cfg) ? 'SELECT COALESCE(SUM(data_length + index_length), 0) AS n FROM information_schema.TABLES WHERE table_schema = DATABASE()' : 'SELECT pg_database_size(current_database()) AS n', db)).rows[0]?.n ?? 0),
    }));
    const id = newId();
    const name = `${db.replace(/[^\w.-]+/g, '_')}-${id}.${isMy(cfg) ? 'sql.gz' : 'dump'}`;
    const detail = [
      `File: ${root}/exports/${name}`,
      `Runs on: ${ssh.place}${place.container ? `, in the Docker container "${place.container}"` : ''}. After it has started you can close VS Code.`,
      `The database has ${size(used)}; the server has ${size(free)} free. The file is compressed, so it is normally smaller than the database.`,
      free < used ? 'WARNING: the free space is less than the size of the database.' : '',
    ].filter(Boolean).join('\n\n');
    const recorded = isMy(cfg) && (await driver.query("SHOW GLOBAL VARIABLES LIKE 'log_bin'")).rows[0]?.Value === 'ON';
    const WITH = 'Export with Log Position';
    const more = recorded ? `\n\n"${WITH}" also writes down the position in the binary log, which is needed to bring the database back to a later point in time. All databases of the server cannot be written to for a moment when it starts, or longer while a long query runs. The user needs the rights RELOAD and REPLICATION CLIENT.` : '';
    const answer = await vscode.window.showInformationMessage(`Export "${db}" (${nameOf(cfg)}) on the server?`, { modal: true, detail: detail + more }, 'Export', ...(recorded ? [WITH] : []));
    if (answer !== 'Export' && answer !== WITH) return;
    if (answer === WITH) place = await reading('Looking for a dump program that fits', () => findPlace(ssh, cfg, driver, db, true));
    const out = `${root}/exports/${name}`;
    await start(ssh, cfg, root, id, exportScript(cfg, db, place, id, out, answer === WITH), { connectionId: cfg.id, action: 'export', db, file: name, where: place.container ? `container ${place.container}` : 'server' }, out);
    actionLog.log(`Export ${db} on ${ssh.place}`, 'Started on the server', 0);
    openServerJobs(cfg, getDriver);
  } catch (e) {
    fail(e);
  } finally {
    c?.end();
  }
}

async function download(c: Shell, root: string, j: Job) {
  const target = (await vscode.window.showSaveDialog({ title: 'Save the export', defaultUri: vscode.Uri.file(path.join(process.env.HOME ?? '', j.file)) }))?.fsPath;
  if (!target || j.outSize === undefined) return;
  const total = j.outSize;
  await work(`Download ${j.file}`, async (progress, token) => {
    // the file on the server does not change any more, so a half download of this job can go on
    const part = `${target}.${j.id}.part`;
    let got = await fs.promises.stat(part).then((s) => s.size, () => 0);
    if (got > total) got = 0;
    const p = await c.start(`tail -c +${got + 1} ${shq(`${root}/exports/${j.file}`)}`);
    p.stderr.resume();
    const out = fs.createWriteStream(part, { flags: got ? 'a' : 'w' });
    let failed: Error | undefined;
    out.on('error', (e) => (failed = e));
    let shown = 0;
    try {
      for await (const b of p.stdout as AsyncIterable<Buffer>) {
        check(token);
        if (failed) throw failed;
        if (!out.write(b)) await Promise.race([once(out, 'drain'), once(out, 'close')]);
        got += b.length;
        if (Date.now() - shown > 500) {
          shown = Date.now();
          progress(`${size(got)} of ${size(total)} (${Math.floor((got / total) * 100)}%)`);
        }
      }
    } finally {
      p.kill();
      out.end();
      if (!out.closed) await once(out, 'close');
    }
    if (failed) throw failed;
    if (got !== total) throw new Error('The connection was lost. Download to the same place again to continue.');
    await fs.promises.rename(part, target);
    return `${j.file} saved as ${path.basename(target)}.`;
  });
}

const panels = new Map<string, { panel: vscode.WebviewPanel; refresh: () => void }>();

const STATE: Record<string, string> = { done: 'Finished', failed: 'Failed', stopped: 'Stopped', lost: 'Ended without a result, for example because the server was restarted' };

/** A page with the work on the server of this connection. It only looks: closing it changes nothing there. */
export function openServerJobs(cfg: ConnectionConfig, getDriver: () => Promise<Driver>) {
  if (!ready(cfg)) return;
  const open = panels.get(cfg.id);
  if (open) {
    open.panel.reveal();
    open.refresh();
    return;
  }
  const panel = vscode.window.createWebviewPanel('dbConnect.serverJobs', `Server Jobs: ${nameOf(cfg)}`, vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true });
  let client: Promise<Shell> | undefined;
  let root = '';
  let jobs: Job[] = [];
  let busy = false;
  let again = false;
  let closed = false;
  let timer: NodeJS.Timeout | undefined;
  const connect = () => (client ??= openShell(cfg).then(async (c) => {
    c.onClose(() => (client = undefined));
    root = (await rootOf(c)).root;
    return c;
  }).catch((e) => { client = undefined; throw e; }));
  const refresh = async () => {
    if (closed) return;
    if (busy) {
      again = true; // what was asked now may not be in the list that is on its way
      return;
    }
    busy = true;
    clearTimeout(timer);
    let wait = 3000;
    try {
      const before = new Map(jobs.map((j) => [j.id, j.state]));
      jobs = await jobsOf(await connect(), root, cfg);
      for (const j of jobs) {
        if (before.get(j.id) !== 'running' || j.state === 'running') continue;
        const text = `${j.action === 'import' ? 'Import into' : 'Export of'} "${j.db}" on the server: ${STATE[j.state] ?? j.state}.`;
        actionLog.log(text, j.log.trim().split('\n').pop() ?? '', j.seconds * 1000, j.state === 'done');
        void (j.state === 'done' || j.state === 'stopped' ? vscode.window.showInformationMessage(text) : vscode.window.showErrorMessage(text));
      }
      if (!jobs.some((j) => j.state === 'running')) wait = 0;
      void panel.webview.postMessage({ type: 'jobs', jobs: jobs.map((j) => view(j)) });
    } catch (e) {
      wait = 10_000;
      void panel.webview.postMessage({ type: 'error', text: `The server cannot be reached now; work there goes on. ${actionLog.mask((e as Error).message)}` });
    } finally {
      busy = false;
      if (again) {
        again = false;
        void refresh();
      } else if (wait && !closed) timer = setTimeout(() => void refresh(), wait);
    }
  };
  panels.set(cfg.id, { panel, refresh: () => void refresh() });
  panel.onDidDispose(() => {
    closed = true;
    clearTimeout(timer);
    panels.delete(cfg.id);
    void client?.then((c) => c.end(), () => undefined);
  });
  panel.webview.onDidReceiveMessage(async (m: { type?: string; id?: string }) => {
    if (m?.type === 'ready' || m?.type === 'refresh') return void refresh();
    const j = jobs.find((x) => x.id === m?.id);
    if (!j) return;
    const dir = `${root}/jobs/${j.id}`;
    try {
      if (m.type === 'download' && j.action === 'export' && j.state === 'done') return await download(await connect(), root, j);
      if (m.type === 'stop' && j.state === 'running') {
        const detail = j.action === 'export' ? 'The unfinished file is deleted.' : 'What was imported before may stay in the database.';
        if ((await vscode.window.showWarningMessage(j.action === 'import' ? `Stop this import into "${j.db}"?` : `Stop this export of "${j.db}"?`, { modal: true, detail }, 'Stop')) !== 'Stop') return;
        const c = await connect();
        await sh(c, `: >${shq(dir)}/stop`);
        // first its database sessions, so that nothing half-done is saved
        if (cfg.type === 'postgres') await (await getDriver()).query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = '${appName(j.id)}'`, j.db);
        await sh(c, stopScript(dir));
        await refresh();
      }
      if (m.type === 'delete' && j.state !== 'running') {
        const file = j.action === 'export' ? `${root}/exports/${j.file}` : j.uploaded ? (await sh(await connect(), `cat ${shq(dir)}/target`)).trim() : '';
        // the same upload may belong to another job
        const shared = !!file && j.uploaded && jobs.some((x) => x.id !== j.id && x.uploaded && x.file === j.file && x.size === j.size);
        const own = !shared && (file.startsWith(`${root}/files/`) || file.startsWith(`${root}/exports/`)) ? file : '';
        const detail = own ? `This file on the server is deleted too, and cannot be brought back:\n${own}` : 'The database and the imported file are not touched.';
        if ((await vscode.window.showWarningMessage('Delete this entry from the server?', { modal: true, detail }, 'Delete')) !== 'Delete') return;
        await sh(await connect(), `rm -rf ${shq(dir)}${own ? `; rm -f ${shq(own)}` : ''}`);
        await refresh();
      }
    } catch (e) {
      fail(e);
    }
  });
  panel.webview.html = html(crypto.randomBytes(16).toString('hex'), cfg);
}

function view(j: Job) {
  const part = j.state === 'running' && j.pos !== undefined && j.size ? Math.min(1, j.pos / j.size) : undefined;
  return {
    id: j.id,
    title: `${j.action === 'import' ? `Import ${j.file} into` : 'Export'} ${j.db}`,
    state: j.state,
    text: [
      j.state === 'running' ? j.step || 'Starting' : STATE[j.state],
      part !== undefined ? `${Math.floor(part * 100)}% of the file read` : '',
      j.action === 'export' && j.outSize !== undefined ? size(j.outSize) : j.size ? size(j.size) : '',
      clock(j.seconds),
      j.where,
    ].filter(Boolean).join(' · '),
    part,
    log: actionLog.mask(j.log),
    stop: j.state === 'running',
    download: j.action === 'export' && j.state === 'done' && j.outSize !== undefined,
  };
}

function html(nonce: string, cfg: ConnectionConfig) {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<!DOCTYPE html><html><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  body { font-family: var(--vscode-font-family); font-size: 13px; color: var(--vscode-foreground); padding: 16px 20px; max-width: 900px; }
  h1 { font-size: 1.25em; font-weight: 600; margin: 0 0 4px; }
  .hint { color: var(--vscode-descriptionForeground); margin: 0 0 16px; }
  .job { border: 1px solid var(--vscode-panel-border); border-radius: 4px; padding: 12px 14px; margin-bottom: 12px; }
  .top { display: flex; gap: 8px; align-items: center; } .top b { flex: 1; overflow-wrap: anywhere; }
  .text { margin-top: 4px; } .failed .text, .lost .text { color: var(--vscode-errorForeground); }
  progress { width: 100%; margin-top: 8px; }
  pre { max-height: 220px; overflow: auto; background: var(--vscode-textCodeBlock-background); padding: 8px; margin: 8px 0 0; white-space: pre-wrap; overflow-wrap: anywhere; font-family: var(--vscode-editor-font-family); font-size: 12px; }
  summary { cursor: pointer; margin-top: 8px; }
  button { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: 0; border-radius: 2px; padding: 4px 11px; cursor: pointer; }
  #error { color: var(--vscode-errorForeground); margin-bottom: 12px; white-space: pre-wrap; }
</style></head><body>
<h1>Work on ${esc(cfg.ssh?.enabled ? cfg.ssh.host : 'this machine')}</h1>
<p class="hint">It goes on when you close this page or VS Code. <button id="refresh">Refresh</button></p>
<div id="error" role="alert"></div><div id="jobs">Loading…</div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const box = document.getElementById('jobs');
  const el = (tag, cls, text) => { const x = document.createElement(tag); if (cls) x.className = cls; if (text !== undefined) x.textContent = text; return x; };
  const open = new Map();
  window.addEventListener('message', (e) => {
    const m = e.data;
    document.getElementById('error').textContent = m.type === 'error' ? m.text : '';
    if (m.type !== 'jobs') return;
    const focus = document.activeElement && document.activeElement.dataset.key;
    box.textContent = m.jobs.length ? '' : 'Nothing has been run here yet. Right-click a database and choose "Import on Server…" or "Export on Server…".';
    for (const j of m.jobs) {
      const job = el('div', 'job ' + j.state);
      const top = el('div', 'top');
      top.append(el('b', '', j.title));
      const button = (type, text) => { const b = el('button', '', text); b.dataset.key = j.id + type; b.onclick = () => vscode.postMessage({ type, id: j.id }); top.append(b); };
      if (j.download) button('download', 'Download…');
      if (j.stop) button('stop', 'Stop'); else button('delete', 'Delete');
      job.append(top, el('div', 'text', j.text));
      if (j.stop) { const p = el('progress'); if (j.part !== undefined && j.part !== null) p.value = j.part; job.append(p); }
      if (j.log) {
        const d = el('details'), pre = el('pre', '', j.log);
        d.open = open.has(j.id) ? open.get(j.id) : j.state === 'failed';
        d.ontoggle = () => { open.set(j.id, d.open); pre.scrollTop = pre.scrollHeight; };
        d.append(el('summary', '', 'Log'), pre);
        job.append(d);
      }
      box.append(job);
      job.querySelectorAll('pre').forEach((p) => p.scrollTop = p.scrollHeight);
    }
    if (focus) { const b = box.querySelector('[data-key="' + focus + '"]'); if (b) b.focus(); }
  });
  document.getElementById('refresh').onclick = () => vscode.postMessage({ type: 'refresh' });
  vscode.postMessage({ type: 'ready' });
</script></body></html>`;
}
