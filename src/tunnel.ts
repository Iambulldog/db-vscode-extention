import * as fs from 'fs';
import * as net from 'net';
import { Client, ClientChannel } from 'ssh2';
import { viaSh } from './remoteJob';
import { ConnectionConfig } from './types';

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
export async function connectSsh(cfg: ConnectionConfig): Promise<Client> {
  const ssh = cfg.ssh;
  if (!ssh?.enabled) throw new Error('SSH tunnel is not enabled');
  const client = new Client();

  await new Promise<void>((resolve, reject) => {
    client.once('ready', resolve);
    let refused = false;
    client.once('error', (e) =>
      reject(new Error(refused ? 'SSH: the server identity was not trusted, so the connection was stopped.' : `SSH: ${e.message}`)),
    );
    let privateKey: Buffer | undefined;
    if (ssh.authMethod === 'key') {
      try {
        privateKey = fs.readFileSync(ssh.privateKeyPath.replace(/^~(?=$|\/)/, process.env.HOME ?? '~'));
      } catch (e) {
        return reject(new Error(`SSH: cannot read private key: ${(e as Error).message}`));
      }
    }
    client.connect({
      host: ssh.host,
      port: ssh.port || 22,
      username: ssh.username,
      password: ssh.authMethod === 'password' ? ssh.password : undefined,
      privateKey,
      passphrase: ssh.authMethod === 'key' ? ssh.passphrase || undefined : undefined,
      hostHash: 'sha256',
      hostVerifier: ((hash: string, ok: (valid: boolean) => void) => {
        const fp = 'SHA256:' + Buffer.from(hash, 'hex').toString('base64').replace(/=+$/, '');
        const ask = hostTrust ? hostTrust(ssh.host, ssh.port || 22, fp) : Promise.resolve(false);
        ask.then(
          (v) => ((refused = !v), ok(v)),
          () => ((refused = true), ok(false)),
        );
      }) as never,
      readyTimeout: (cfg.connectTimeout ?? 10) * 1000,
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

export function channel(c: Client, script: string): Promise<ClientChannel> {
  return new Promise((resolve, reject) => c.exec(viaSh(script), (e, ch) => (e ? reject(new Error(`SSH: ${e.message}`)) : resolve(ch))));
}

/** Run a script on the server and return what it prints. */
export async function sh(c: Client, script: string, input = ''): Promise<string> {
  const ch = await channel(c, script);
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  ch.on('data', (d: Buffer) => out.push(d));
  ch.stderr.on('data', (d: Buffer) => err.push(d));
  const closed = new Promise<number | null>((r) => {
    let code: number | null = null;
    ch.on('exit', (x: number | null) => (code = x));
    ch.on('close', () => r(code));
  });
  ch.end(input);
  const code = await closed;
  if (code !== 0) throw new Error(Buffer.concat(err).toString().trim().slice(0, 1000) || (code === null ? 'The SSH connection was lost.' : `The server answered with code ${code}.`));
  return Buffer.concat(out).toString();
}
