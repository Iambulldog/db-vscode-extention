import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { ConnectionStore } from './connectionStore';
import { findDatabases, innerPort } from './docker';
import { testConnection } from './drivers';
import { maskSecrets } from './mask';
import { sshAliases } from './sshConfig';
import { ConnectionConfig, DEFAULT_PORTS, DbType, TYPE_LABELS, hostProblem } from './types';

const panels = new Map<string, vscode.WebviewPanel>();

export function openConnectionForm(
  store: ConnectionStore,
  existing?: ConnectionConfig,
  onSaved?: (cfg: ConnectionConfig) => void,
  /** folder for a new connection */
  group?: string,
) {
  const key = existing?.id ?? `new:${group ?? ''}`;
  const open = panels.get(key);
  if (open) {
    open.reveal();
    return;
  }
  const panel = vscode.window.createWebviewPanel(
    'dbConnect.form',
    existing ? `Edit ${existing.name}` : 'New Connection',
    vscode.ViewColumn.Active,
    { enableScripts: true, retainContextWhenHidden: true },
  );
  panels.set(key, panel);
  panel.onDidDispose(() => panels.delete(key));
  panel.iconPath = new vscode.ThemeIcon('database');

  const nonce = crypto.randomBytes(16).toString('hex');
  const initial = existing ?? {
    id: '',
    name: '',
    group,
    type: 'mysql' as DbType,
    host: '127.0.0.1',
    port: 3306,
    username: 'root',
    ssl: true, // encrypted and certificate-checked unless you choose otherwise
    sslAllowSelfSigned: false,
  };
  panel.webview.html = html(nonce, panel.webview.cspSource, initial, !!existing, store.folders());

  const toConfig = async (data: FormData): Promise<ConnectionConfig> => {
    const id = existing?.id ?? crypto.randomUUID();
    let password = data.password;
    if (existing && !data.passwordChanged) {
      password = (await store.getWithPassword(existing.id))?.password ?? '';
    }
    let sshPassword = data.sshPassword;
    let sshPassphrase = data.sshPassphrase;
    if (existing?.ssh && data.sshEnabled && !data.sshSecretChanged) {
      const old = (await store.getWithPassword(existing.id))?.ssh;
      sshPassword = old?.password ?? '';
      sshPassphrase = old?.passphrase ?? '';
    }
    return {
      id,
      name: data.name.trim() || `${data.host}:${data.port}`,
      group: data.group.trim() || undefined,
      type: data.type,
      host: data.container || data.host.trim(),
      container: data.container || undefined,
      port: Number(data.port) || DEFAULT_PORTS[data.type],
      username: data.username,
      password,
      database: data.database.trim() || undefined,
      socketPath: data.socketPath.trim() || undefined,
      connectTimeout: Number(data.connectTimeout) || 10,
      ssl: data.ssl,
      sslAllowSelfSigned: !!data.sslSelfSigned,
      authSource: data.type === 'mongodb' ? data.authSource.trim() || 'admin' : undefined,
      production: !!data.production,
      readOnly: !!data.readOnly,
      ssh: data.sshEnabled
        ? {
            enabled: true,
            host: data.sshHost.trim(),
            port: Number(data.sshPort) || 22,
            username: data.sshUsername,
            authMethod: data.sshAuth,
            privateKeyPath: data.sshKeyPath.trim(),
            password: sshPassword,
            passphrase: sshPassphrase,
          }
        : undefined,
    };
  };

  panel.webview.onDidReceiveMessage(async (msg: { cmd: string; data: FormData }) => {
    const cfg = await toConfig(msg.data);
    const bad = hostProblem(cfg.host) || (cfg.ssh?.enabled ? hostProblem(cfg.ssh.host) : undefined);
    if (bad) return void panel.webview.postMessage({ cmd: 'status', ok: false, text: bad });
    const secrets = [cfg.password, cfg.ssh?.password, cfg.ssh?.passphrase];
    if (msg.cmd === 'find') {
      const place = cfg.ssh ? cfg.ssh.host : vscode.env.remoteName ? 'the remote machine of this window' : 'this computer';
      try {
        const { containers, listeners, noDocker } = await findDatabases(cfg);
        if (!containers.length && !listeners.length) {
          return void panel.webview.postMessage({ cmd: 'status', ok: false, text: `No running database was found on ${place}.${noDocker ? `\n${noDocker}` : ''}` });
        }
        type Item = vscode.QuickPickItem & { found?: object };
        const items: Item[] = [
          ...(containers.length ? [{ label: 'Docker', kind: vscode.QuickPickItemKind.Separator }] : []),
          ...containers.map((c): Item => ({
            label: c.name,
            description: `${TYPE_LABELS[c.type!]} · ${c.image}`,
            detail: c.server ? undefined : 'Runs another program, so it may not be the database itself',
            found: { container: c.name, name: c.name, type: c.type, port: innerPort(c) },
          })),
          ...(listeners.length ? [{ label: 'Running on the machine', kind: vscode.QuickPickItemKind.Separator }] : []),
          ...listeners.map((l): Item => ({
            label: `${TYPE_LABELS[l.type]} · port ${l.port}`,
            description: `${l.host}${l.program ? ` · ${l.program}` : ''}`,
            detail: l.sure ? undefined : 'A guess from the port number',
            found: { container: '', name: '', host: l.host, type: l.type, port: l.port },
          })),
        ];
        const pick = await vscode.window.showQuickPick(items, { placeHolder: `Databases on ${place}${noDocker ? ' (Docker could not be read)' : ''}`, matchOnDescription: true });
        panel.webview.postMessage(pick?.found ? { cmd: 'found', ...pick.found } : { cmd: 'clear' });
      } catch (e) {
        panel.webview.postMessage({ cmd: 'status', ok: false, text: maskSecrets((e as Error).message, secrets) });
      }
    } else if (msg.cmd === 'test') {
      try {
        const v = await testConnection(cfg);
        panel.webview.postMessage({ cmd: 'status', ok: true, text: `Connected · server version ${v}` });
      } catch (e) {
        panel.webview.postMessage({ cmd: 'status', ok: false, text: maskSecrets((e as Error).message, secrets) });
      }
    } else if (msg.cmd === 'save') {
      await store.save(cfg);
      onSaved?.(cfg);
      vscode.window.showInformationMessage(`Connection "${cfg.name}" saved`);
      panel.dispose();
    }
  });
}

interface FormData {
  name: string;
  group: string;
  type: DbType;
  host: string;
  container: string;
  port: string;
  username: string;
  password: string;
  passwordChanged: boolean;
  database: string;
  socketPath: string;
  connectTimeout: string;
  ssl: boolean;
  sslSelfSigned: boolean;
  authSource: string;
  production: boolean;
  readOnly: boolean;
  sshEnabled: boolean;
  sshHost: string;
  sshPort: string;
  sshUsername: string;
  sshAuth: 'password' | 'key' | 'config';
  sshPassword: string;
  sshPassphrase: string;
  sshKeyPath: string;
  sshSecretChanged: boolean;
}

function esc(s: unknown) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function html(nonce: string, csp: string, c: Omit<ConnectionConfig, 'password'>, editing: boolean, folders: string[]) {
  const ssh = c.ssh;
  const aliases = sshAliases();
  const auth = ssh?.authMethod ?? (aliases.length ? 'config' : 'password');
  const types = (Object.keys(TYPE_LABELS) as DbType[])
    .map(
      (t) =>
        `<button type="button" class="tab ${t === c.type ? 'active' : ''}" data-type="${t}" data-port="${DEFAULT_PORTS[t]}">${TYPE_LABELS[t]}</button>`,
    )
    .join('');
  return /* html */ `<!DOCTYPE html>
<html><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${csp} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 24px 32px; max-width: 920px; }
  h1 { font-weight: 400; font-size: 26px; display: flex; align-items: center; gap: 12px; margin: 0 0 24px; }
  .logo { width: 40px; height: 40px; }
  .row { display: grid; grid-template-columns: 130px 1fr 110px 1fr; gap: 12px 16px; align-items: center; margin-bottom: 12px; }
  label { opacity: .9; }
  label.req::before { content: '* '; color: var(--vscode-errorForeground); }
  input[type=text], input[type=password], input[type=number] {
    background: var(--vscode-input-background); color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-input-border, transparent); border-radius: 4px; padding: 7px 10px; width: 100%; box-sizing: border-box;
  }
  input:focus { outline: 1px solid var(--vscode-focusBorder); }
  .section { margin: 22px 0 10px; padding-top: 18px; border-top: 1px solid var(--vscode-panel-border); }
  .tabs { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 16px; }
  .tab { background: none; border: none; border-bottom: 2px solid transparent; color: var(--vscode-foreground); padding: 6px 12px; cursor: pointer; font-size: 13px; }
  .tab.active { border-bottom-color: var(--vscode-focusBorder); color: var(--vscode-textLink-foreground); }
  .port { display: flex; }
  .port button { width: 34px; background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: none; cursor: pointer; }
  .port input { text-align: center; border-radius: 0; }
  .actions { display: flex; gap: 10px; margin-top: 24px; }
  .btn { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; border-radius: 4px; padding: 8px 18px; cursor: pointer; font-size: 13px; }
  .btn:hover { background: var(--vscode-button-hoverBackground); }
  .btn.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  #status { margin-top: 16px; padding: 10px 12px; border-radius: 4px; display: none; white-space: pre-wrap; }
  #status.ok { display: block; background: rgba(40,167,69,.15); border-left: 3px solid #2ea043; }
  #status.err { display: block; background: var(--vscode-inputValidation-errorBackground); border-left: 3px solid var(--vscode-errorForeground); }
  select { background: var(--vscode-dropdown-background); color: var(--vscode-dropdown-foreground); border: 1px solid var(--vscode-dropdown-border); border-radius: 4px; padding: 7px 10px; }
  .pw { position: relative; display: flex; }
  .pw input { padding-right: 36px; }
  .eye { position: absolute; right: 4px; top: 50%; transform: translateY(-50%); background: none; border: none; color: var(--vscode-foreground); opacity: .7; cursor: pointer; padding: 4px 6px; font-size: 15px; line-height: 1; }
  .eye:hover { opacity: 1; }
  .check { display: flex; align-items: center; gap: 6px; }
</style></head>
<body>
  <h1><svg class="logo" viewBox="0 0 24 24" fill="none" stroke="var(--vscode-textLink-foreground)" stroke-width="1.5"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5"/><path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/></svg>Connect to server</h1>

  <div class="row">
    <label for="name">Name</label><input type="text" id="name" value="${esc(c.name)}" placeholder="My server">
    <label for="group">Folder</label><input type="text" id="group" list="folders" value="${esc(c.group)}" placeholder="Optional">
    <datalist id="folders">${folders.map((f) => `<option value="${esc(f)}"></option>`).join('')}</datalist>
  </div>

  <div class="row">
    <label>Safety</label><span class="check"><input type="checkbox" id="production" ${c.production ? 'checked' : ''}><label for="production">Production: mark it in red and ask before changes</label></span>
    <label></label><span class="check"><input type="checkbox" id="readOnly" ${c.readOnly ? 'checked' : ''}><label for="readOnly">Read-only: refuse every change</label></span>
  </div>

  <div class="section">
    <label>Server Type</label>
    <div class="tabs" id="types">${types}</div>
  </div>

  <div class="row">
    <label class="req" for="host">Host</label><input type="text" id="host" value="${esc(c.host)}" ${c.container ? 'disabled' : ''}>
    <label class="req" for="port">Port</label>
    <div class="port"><button type="button" id="dec">−</button><input type="number" id="port" value="${esc(c.port)}"><button type="button" id="inc">+</button></div>
    <label></label><span class="check"><button type="button" class="btn secondary" id="docker">Find databases…</button><button type="button" class="btn secondary" id="noDocker">Type an address</button></span>
    <label></label><span id="dockerNote" style="opacity:.7;font-size:12px">Docker container. Its address is looked up each time you connect; the port is the one inside the container.</span>
  </div>
  <div class="row">
    <label class="req" for="username">Username</label><input type="text" id="username" value="${esc(c.username)}">
    <label for="password">Password</label><input type="password" id="password" placeholder="${editing ? '(unchanged)' : ''}">
  </div>
  <div class="row">
    <label for="database">Database</label><input type="text" id="database" value="${esc(c.database)}" placeholder="All databases">
    <label for="connectTimeout">Timeout (s)</label><input type="number" id="connectTimeout" value="${esc(c.connectTimeout ?? 10)}">
  </div>
  <div class="row">
    <label for="socketPath">Socket Path</label><input type="text" id="socketPath" value="${esc(c.socketPath)}" placeholder="e.g. /var/run/mysqld/mysqld.sock">
    <label>SSL</label><span class="check"><input type="checkbox" id="ssl" ${c.ssl ? 'checked' : ''}><label for="ssl">Use SSL (recommended)</label></span>
  </div>
  <div class="row" id="authRow" style="display:none">
    <label for="authSource">Auth database</label><input type="text" id="authSource" value="${esc(c.authSource ?? (c.type === 'mongodb' ? c.database || 'admin' : ''))}" placeholder="admin">
  </div>
  <div class="row" id="tlsRow">
    <label></label><span class="check"><input type="checkbox" id="sslSelfSigned" ${c.sslAllowSelfSigned ?? !!c.ssl ? 'checked' : ''}><label for="sslSelfSigned">Accept a self-signed certificate (the server is not verified)</label></span>
    <label></label><span id="tlsNote" style="opacity:.7;font-size:12px">${c.ssl && c.sslAllowSelfSigned === undefined ? '⚠ Saved before certificate checking existed: the certificate is not checked.' : 'Turn SSL off for a server without TLS, such as a local test container.'}</span>
  </div>

  <div class="section">
    <span class="check"><input type="checkbox" id="sshEnabled" ${ssh?.enabled ? 'checked' : ''}><label for="sshEnabled">Use SSH tunnel</label></span>
  </div>
  <div id="sshBox" style="display:${ssh?.enabled ? 'block' : 'none'}">
    <div class="row">
      <label class="req" for="sshHost">SSH Host</label><input type="text" id="sshHost" list="sshAliases" value="${esc(ssh?.host)}" ${aliases.length ? 'placeholder="Address, or a name from ~/.ssh/config"' : ''}>
      <datalist id="sshAliases">${aliases.map((a) => `<option value="${esc(a)}"></option>`).join('')}</datalist>
      <label for="sshPort">SSH Port</label><input type="number" id="sshPort" value="${esc(ssh?.port ?? 22)}">
    </div>
    <div class="row">
      <label for="sshUsername" id="sshUserLabel">SSH User</label><input type="text" id="sshUsername" value="${esc(ssh?.username)}">
      <label for="sshAuth">Auth</label>
      <select id="sshAuth">${([['config', 'SSH config, agent or usual keys'], ['key', 'Private key'], ['password', 'Password']] as const).map(([v, t]) => `<option value="${v}" ${v === auth ? 'selected' : ''}>${t}</option>`).join('')}</select>
    </div>
    <div class="row" id="sshPwRow">
      <label for="sshPassword">SSH Password</label><input type="password" id="sshPassword" placeholder="${editing && ssh ? '(unchanged)' : ''}">
    </div>
    <div class="row" id="sshKeyRow">
      <label for="sshKeyPath" id="sshKeyLabel">Key File</label><input type="text" id="sshKeyPath" value="${esc(ssh?.privateKeyPath)}" placeholder="~/.ssh/id_ed25519">
      <label for="sshPassphrase">Passphrase</label><input type="password" id="sshPassphrase" placeholder="${editing && ssh ? '(unchanged)' : ''}">
    </div>
  </div>

  <div class="actions">
    <button class="btn secondary" id="test">Test Connection</button>
    <button class="btn" id="save">Save</button>
  </div>
  <div id="status"></div>

<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  let type = ${JSON.stringify(c.type)};
  let passwordChanged = false;
  let container = ${JSON.stringify(c.container ?? '').replace(/</g, '\\u003c')};
  $('password').addEventListener('input', () => passwordChanged = true);
  document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => {
    const prevDefault = document.querySelector('.tab.active')?.dataset.port;
    document.querySelectorAll('.tab').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    type = b.dataset.type;
    if (!$('port').value || $('port').value === prevDefault) $('port').value = b.dataset.port;
    const hints = { oracle: 'Service name, e.g. XEPDB1 (required)', redis: 'Database index, e.g. 0', sqlserver: 'All databases' };
    $('database').placeholder = hints[type] || 'All databases';
    syncType();
  }));
  const syncType = () => { $('authRow').style.display = type === 'mongodb' ? 'grid' : 'none'; $('tlsRow').style.display = $('ssl').checked ? 'grid' : 'none'; };
  $('ssl').onchange = syncType;
  ['password', 'sshPassword', 'sshPassphrase'].forEach((id) => {
    const input = $(id);
    const wrap = document.createElement('div');
    wrap.className = 'pw';
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'eye'; b.title = 'Show / hide'; b.textContent = '👁';
    b.onclick = () => { const show = input.type === 'password'; input.type = show ? 'text' : 'password'; b.style.opacity = show ? 1 : ''; };
    wrap.appendChild(b);
  });
  const syncDocker = () => {
    $('host').disabled = !!container;
    $('noDocker').style.display = $('dockerNote').style.display = container ? '' : 'none';
  };
  syncDocker();
  $('docker').onclick = () => {
    if ($('sshEnabled').checked && !$('sshHost').value) return status(false, 'SSH host is required');
    status(true, 'Looking for databases…'); vscode.postMessage({ cmd: 'find', data: data() });
  };
  // what a choice filled in is taken back before the next one, unless it was changed by hand
  let filled = [];
  const fill = (id, value) => {
    const key = $(id).type === 'checkbox' ? 'checked' : 'value';
    filled.push({ id, key, before: $(id)[key], value });
    $(id)[key] = value;
  };
  const takeBack = () => {
    for (const x of filled) if ($(x.id)[x.key] === x.value) $(x.id)[x.key] = x.before;
    filled = [];
  };
  $('noDocker').onclick = () => { takeBack(); syncType(); container = ''; $('host').value = '127.0.0.1'; syncDocker(); $('host').focus(); };
  const useFound = (m) => {
    takeBack();
    document.querySelector('.tab[data-type="' + m.type + '"]').click();
    container = m.container;
    $('host').value = m.container || m.host; $('port').value = m.port; $('socketPath').value = '';
    if (!$('name').value && m.name) fill('name', m.name);
    if ($('username').value === 'root' && m.type !== 'mysql' && m.type !== 'mariadb') fill('username', { postgres: 'postgres', sqlserver: 'sa' }[m.type] || '');
    // database images have no certificate that could be checked, and this way is inside one machine
    if (container) { fill('ssl', m.type === 'sqlserver'); fill('sslSelfSigned', m.type === 'sqlserver'); }
    syncType(); syncDocker();
    status(true, 'Database chosen. Check the user name, type the password and test the connection.' + (!container || m.type === 'sqlserver' ? '' : ' SSL was turned off, because database containers normally do not have it.'));
    $('username').focus();
  };
  let sshSecretChanged = false;
  ['sshPassword', 'sshPassphrase'].forEach((id) => $(id).addEventListener('input', () => sshSecretChanged = true));
  const syncSsh = () => {
    $('sshBox').style.display = $('sshEnabled').checked ? 'block' : 'none';
    const key = $('sshAuth').value === 'key';
    const config = $('sshAuth').value === 'config';
    $('sshPwRow').style.display = key || config ? 'none' : 'grid';
    $('sshKeyRow').style.display = key || config ? 'grid' : 'none';
    $('sshKeyPath').style.display = $('sshKeyLabel').style.display = config ? 'none' : '';
    $('sshUserLabel').className = config ? '' : 'req';
    $('sshUsername').placeholder = config ? 'From ~/.ssh/config' : '';
    $('sshPassphrase').placeholder = config ? 'Only for a locked key that is not in the agent' : ${JSON.stringify(editing && ssh ? '(unchanged)' : '')};
  };
  $('sshEnabled').onchange = syncSsh; $('sshAuth').onchange = syncSsh; syncSsh(); syncType();
  $('dec').onclick = () => $('port').value = Math.max(1, Number($('port').value) - 1);
  $('inc').onclick = () => $('port').value = Number($('port').value) + 1;
  const data = () => ({
    name: $('name').value, group: $('group').value, type,
    host: $('host').value, container, port: $('port').value, username: $('username').value,
    password: $('password').value, passwordChanged,
    database: $('database').value, socketPath: $('socketPath').value,
    connectTimeout: $('connectTimeout').value, ssl: $('ssl').checked, sslSelfSigned: $('sslSelfSigned').checked, production: $('production').checked, readOnly: $('readOnly').checked, authSource: $('authSource').value,
    sshEnabled: $('sshEnabled').checked, sshHost: $('sshHost').value, sshPort: $('sshPort').value,
    sshUsername: $('sshUsername').value, sshAuth: $('sshAuth').value, sshPassword: $('sshPassword').value,
    sshPassphrase: $('sshPassphrase').value, sshKeyPath: $('sshKeyPath').value, sshSecretChanged,
  });
  const status = (ok, text) => { const s = $('status'); s.className = ok ? 'ok' : 'err'; s.textContent = text; };
  $('test').onclick = () => { status(true, 'Connecting…'); vscode.postMessage({ cmd: 'test', data: data() }); };
  $('save').onclick = () => {
    if (!$('host').value && !$('socketPath').value) return status(false, 'Host is required');
    if ($('sshEnabled').checked && !$('sshHost').value) return status(false, 'SSH host is required');
    vscode.postMessage({ cmd: 'save', data: data() });
  };
  window.addEventListener('message', (e) => {
    if (e.data.cmd === 'status') status(e.data.ok, e.data.text);
    if (e.data.cmd === 'clear') $('status').className = '';
    if (e.data.cmd === 'found') useFound(e.data);
  });
</script>
</body></html>`;
}
