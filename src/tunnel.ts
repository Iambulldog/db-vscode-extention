import * as fs from 'fs';
import * as net from 'net';
import { Client } from 'ssh2';
import { ConnectionConfig } from './types';

export interface Tunnel {
  /** local port on 127.0.0.1 that forwards to the remote db */
  port: number;
  close(): Promise<void>;
}

/** Opens an SSH connection and a local TCP server that forwards to cfg.host:cfg.port through it. */
export async function openTunnel(cfg: ConnectionConfig): Promise<Tunnel> {
  const ssh = cfg.ssh;
  if (!ssh?.enabled) throw new Error('SSH tunnel is not enabled');
  const client = new Client();
  const sockets = new Set<net.Socket>();

  await new Promise<void>((resolve, reject) => {
    client.once('ready', resolve);
    client.once('error', (e) => reject(new Error(`SSH: ${e.message}`)));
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
      readyTimeout: (cfg.connectTimeout ?? 10) * 1000,
      keepaliveInterval: 15000,
    });
  });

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
  client.on('error', () => undefined);
  return {
    port: (server.address() as net.AddressInfo).port,
    close: async () => {
      sockets.forEach((s) => s.destroy());
      await new Promise<void>((r) => server.close(() => r()));
      client.end();
    },
  };
}
