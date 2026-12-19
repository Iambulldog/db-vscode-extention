import { spawn } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import { homedir } from 'os';
import { Readable, Writable } from 'stream';
import { Client, ClientChannel, ConnectConfig, ParsedKey, utils } from 'ssh2';
import { viaSh } from './remoteJob';
import { sshHost } from './sshConfig';
import { ConnectionConfig, SshConfig } from './types';

export interface Tunnel {
  /** local port on 127.0.0.1 that forwards to the remote db */
  port: number;
  close(): Promise<void>;
}

/** Asked with the SSH server's fingerprint; true means "this is the server I expect". */
export type HostTrust = (host: string, port: number, fingerprint: string) => Promise<boolean>;
let hostTrust: HostTrust | undefined;
export function setHostTrust(f: HostTrust) {
  hostTrust = f;
}

/** Logs in to the SSH server of the connection, after its identity was accepted. */
export async function connectSsh(cfg: Pick<ConnectionConfig, 'ssh' | 'connectTimeout'>): Promise<Client> {
  const ssh = cfg.ssh;
  if (!ssh?.enabled) throw new Error('SSH tunnel is not enabled');
  const timeout = (cfg.connectTimeout ?? 10) * 1000;
  if (ssh.authMethod === 'config') return viaConfig(ssh, timeout, []);
  let privateKey: Buffer | undefined;
  if (ssh.authMethod === 'key') {
    try {
      privateKey = fs.readFileSync(ssh.privateKeyPath.replace(/^~(?=$|\/)/, process.env.HOME ?? '~'));
    } catch (e) {
      throw new Error(`SSH: cannot read private key: ${(e as Error).message}`);
    }
  }
  return login(ssh.host, ssh.port || 22, timeout, {
    username: ssh.username,
    password: ssh.authMethod === 'password' ? ssh.password : undefined,
    privateKey,
    passphrase: ssh.authMethod === 'key' ? ssh.passphrase || undefined : undefined,
  });
}

/** Log in as `ssh <name>` would do it: address, user, keys and jump hosts come from ~/.ssh/config. */
async function viaConfig(ssh: Pick<SshConfig, 'host' | 'port' | 'username' | 'passphrase'>, timeout: number, path: string[]): Promise<Client> {
  if (path.includes(ssh.host) || path.length > 5) throw new Error('SSH: the jump hosts in ~/.ssh/config form a circle.');
  const c = sshHost(ssh.host);
  if (c.proxyCommand) throw new Error(`SSH: "${ssh.host}" uses ProxyCommand in ~/.ssh/config, which is not supported here. ProxyJump works.`);
  const keys: ParsedKey[] = [];
  let locked = 0;
  for (const file of c.keys) {
    let text: Buffer;
    try {
      text = fs.readFileSync(file);
    } catch {
      continue; // ssh also skips a key that is not there
    }
    let k = utils.parseKey(text);
    if (k instanceof Error && ssh.passphrase) k = utils.parseKey(text, ssh.passphrase);
    if (k instanceof Error) locked++;
    else keys.push(...(Array.isArray(k) ? k : [k]).filter((x) => x.isPrivateKey()));
  }
  const username = ssh.username || c.user;
  const port = ssh.port && ssh.port !== 22 ? ssh.port : c.port;
  const methods: object[] = keys.map((key) => ({ type: 'publickey', username, key }));
  const agent = c.agent && (process.platform === 'win32' || fs.existsSync(c.agent)) ? { type: 'agent', username, agent: c.agent } : undefined;
  // the agent may hold many keys, and servers allow only a few tries
  if (agent) methods[c.identitiesOnly ? 'push' : 'unshift'](agent);
  if (!methods.length) throw new Error(`SSH: no usable key was found for "${ssh.host}".${locked ? ' A key file needs a passphrase: add it to the SSH agent (ssh-add), or type the passphrase here.' : ''}`);

  const jumps = c.jump?.split(',').map((x) => x.trim()).filter(Boolean) ?? [];
  const last = jumps.pop();
  let via: Client | undefined;
  if (last) {
    const m = /^(?:ssh:\/\/)?(?:([^@]+)@)?(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(last);
    if (!m) throw new Error('SSH: ProxyJump in ~/.ssh/config could not be read.');
    if (jumps.length) throw new Error('SSH: several jump hosts in one ProxyJump line are not supported. Give each host its own ProxyJump in ~/.ssh/config.');
    via = await viaConfig({ host: m[2].replace(/^\[|\]$/g, ''), port: Number(m[3]) || 22, username: m[1] ?? '', passphrase: ssh.passphrase }, timeout, [...path, ssh.host]);
  }
  try {
    const sock = via && (await new Promise<ClientChannel>((ok, no) => via!.forwardOut('127.0.0.1', 0, c.host, port, (e, ch) => (e ? no(new Error(`SSH: the jump host could not reach ${c.host}: ${e.message}`)) : ok(ch)))));
    const client = await login(c.host, port, timeout, { username, sock, authHandler: methods as never }).catch((e) => {
      if (locked && /authentication/i.test(e.message)) e.message += ' A key file was skipped because it needs a passphrase: add it to the SSH agent (ssh-add), or type the passphrase here.';
      throw e;
    });
    client.on('close', () => via?.end());
    return client;
  } catch (e) {
    via?.end();
    throw e;
  }
}

async function login(host: string, port: number, timeout: number, how: ConnectConfig): Promise<Client> {
  const client = new Client();
  await new Promise<void>((resolve, reject) => {
    client.once('ready', resolve);
    let refused = false;
    client.once('error', (e) =>
      reject(new Error(refused ? 'SSH: the server identity was not trusted, so the connection was stopped.' : `SSH: ${e.message}`)),
    );
    client.connect({
      host,
      port,
      ...how,
      hostHash: 'sha256',
      hostVerifier: ((hash: string, ok: (valid: boolean) => void) => {
        const fp = 'SHA256:' + Buffer.from(hash, 'hex').toString('base64').replace(/=+$/, '');
        const ask = hostTrust ? hostTrust(host, port, fp) : Promise.resolve(false);
        ask.then(
          (v) => ((refused = !v), ok(v)),
          () => ((refused = true), ok(false)),
        );
      }) as never,
      readyTimeout: timeout,
      keepaliveInterval: 15000,
    });
  });
  client.on('error', () => undefined);
  return client;
}

/** Opens an SSH connection and a local TCP server that forwards to cfg.host:cfg.port through it. */
export async function openTunnel(cfg: ConnectionConfig): Promise<Tunnel> {
  const client = await connectSsh(cfg);
  const sockets = new Set<net.Socket>();

  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    client.forwardOut('127.0.0.1', 0, cfg.host, cfg.port, (err, stream) => {
      if (err) return sock.destroy(err);
      sock.pipe(stream).pipe(sock);
      stream.on('error', () => sock.destroy());
      sock.on('error', () => stream.destroy());
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
  } catch (e) {
    client.end();
    throw e;
  }
  return {
    port: (server.address() as net.AddressInfo).port,
    close: async () => {
      sockets.forEach((s) => s.destroy());
      await new Promise<void>((r) => server.close(() => r()));
      client.end();
    },
  };
}

/** A program that runs a script, here or on the SSH server. */
export interface Proc {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  /** the exit code; null when it was ended or the connection broke */
  closed: Promise<number | null>;
  kill(): void;
}

/** A place where scripts run: the SSH server of a connection, or the machine where this extension runs. */
export interface Shell {
  /** for messages */
  place: string;
  local: boolean;
  start(script: string): Promise<Proc>;
  onClose(f: () => void): void;
  end(): void;
}

export const sshShell = (c: Client, place = 'the SSH server'): Shell => ({
  place,
  local: false,
  start: (script) => new Promise((resolve, reject) => c.exec(viaSh(script), (e, ch) => {
    if (e) return reject(new Error(`SSH: ${e.message}`));
    let code: number | null = null;
    ch.on('exit', (x: number | null) => (code = x));
    resolve({ stdin: ch, stdout: ch, stderr: ch.stderr, closed: new Promise((r) => ch.on('close', () => r(code))), kill: () => ch.close() });
  })),
  onClose: (f) => void c.on('close', f),
  end: () => c.end(),
});

const localShell: Shell = {
  place: 'this machine',
  local: true,
  start: async (script) => {
    const p = spawn('/bin/sh', ['-c', script], { cwd: homedir(), stdio: 'pipe' });
    p.stdin.on('error', () => undefined); // the program may end before it read everything
    return { stdin: p.stdin, stdout: p.stdout, stderr: p.stderr, closed: new Promise((r) => { p.on('error', () => r(127)); p.on('close', r); }), kill: () => void p.kill() };
  },
  onClose: () => undefined,
  end: () => undefined,
};

export const openShell = async (cfg: ConnectionConfig): Promise<Shell> => (cfg.ssh?.enabled ? sshShell(await connectSsh(cfg), cfg.ssh.host) : localShell);

/** Run a script and return what it prints. */
export async function sh(c: Shell, script: string, input = ''): Promise<string> {
  const p = await c.start(script);
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  p.stdout.on('data', (d: Buffer) => out.push(d));
  p.stderr.on('data', (d: Buffer) => err.push(d));
  p.stdin.end(input);
  const code = await p.closed;
  if (code !== 0) throw new Error(Buffer.concat(err).toString().trim().slice(0, 1000) || (code === null ? 'The connection was lost.' : `The server answered with code ${code}.`));
  return Buffer.concat(out).toString();
}
