import { randomUUID } from 'crypto';
import { homedir } from 'os';
import { ConnectionConfig, DEFAULT_PORTS, DbType, SshConfig, TYPE_LABELS, hostProblem } from './types';

/** A file with connections, to take them to another computer or give them to the team. It never holds a password. */
const KIND = 'db-connect-connections';
export const MAX_FILE = 5 * 1024 * 1024;
const MOST = 2000;

export function writeConnections(list: ConnectionConfig[]): string {
  const home = homedir();
  // field by field: something added to the settings later must not slip into the file by itself
  const connections = list.map((c) => ({
    name: c.name, group: c.group, type: c.type, host: c.host, port: c.port, username: c.username, database: c.database, container: c.container, socketPath: c.socketPath,
    connectTimeout: c.connectTimeout, ssl: c.ssl, sslAllowSelfSigned: c.sslAllowSelfSigned, authSource: c.authSource, production: c.production, readOnly: c.readOnly,
    ssh: c.ssh && {
      enabled: c.ssh.enabled, host: c.ssh.host, port: c.ssh.port, username: c.ssh.username, authMethod: c.ssh.authMethod,
      // the folder of the user has another name on another computer
      privateKeyPath: home && c.ssh.privateKeyPath?.startsWith(home + '/') ? '~' + c.ssh.privateKeyPath.slice(home.length) : c.ssh.privateKeyPath,
    },
  }));
  return JSON.stringify({ kind: KIND, version: 1, note: 'Passwords are not included.', connections }, null, 2) + '\n';
}

/** Read such a file. Only known fields of the right kind are taken over, with a new id; what cannot be used is counted. */
export function readConnections(text: string): { list: ConnectionConfig[]; skipped: number } {
  let file: { kind?: unknown; version?: unknown; connections?: unknown };
  try {
    file = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('This file is not JSON.');
  }
  if (file?.kind !== KIND || !Array.isArray(file.connections)) throw new Error('This file does not hold connections of DB Connect.');
  if (file.version !== 1) throw new Error('This file was made by a newer version of DB Connect. Update the extension first.');
  if (file.connections.length > MOST) throw new Error(`This file holds more than ${MOST} connections.`);
  const list: ConnectionConfig[] = [];
  for (const x of file.connections) {
    const c = one(x);
    if (c) list.push(c);
  }
  return { list, skipped: file.connections.length - list.length };
}

function one(x: unknown): ConnectionConfig | undefined {
  if (!x || typeof x !== 'object') return undefined;
  const o = x as Record<string, unknown>;
  const text = (v: unknown, max = 500) => (typeof v === 'string' && v.length <= max && !/[\u0000-\u001f\u007f]/.test(v) ? v : undefined);
  const port = (v: unknown) => (Number.isInteger(v) && Number(v) > 0 && Number(v) < 65536 ? Number(v) : undefined);
  const type = text(o.type) as DbType;
  const name = text(o.name, 200)?.trim();
  const host = text(o.host);
  if (!Object.hasOwn(TYPE_LABELS, type) || !name || host === undefined || hostProblem(host) || (!host && !text(o.socketPath) && !text(o.container))) return undefined;
  let ssh: SshConfig | undefined;
  if (o.ssh && typeof o.ssh === 'object') {
    const s = o.ssh as Record<string, unknown>;
    const sshHost = text(s.host) ?? '';
    // leaving a tunnel out would connect to another server than the one that was meant
    if (s.enabled === true && (!sshHost || hostProblem(sshHost) || sshHost.startsWith('-'))) return undefined;
    ssh = {
      enabled: s.enabled === true, host: sshHost, port: port(s.port) ?? 22, username: text(s.username) ?? '',
      authMethod: s.authMethod === 'key' || s.authMethod === 'config' ? s.authMethod : 'password', privateKeyPath: text(s.privateKeyPath, 2000) ?? '',
    };
  }
  const wait = Number(o.connectTimeout);
  const c: ConnectionConfig = {
    id: randomUUID(), name, group: text(o.group, 60)?.trim() || undefined, type, host, port: port(o.port) ?? DEFAULT_PORTS[type], username: text(o.username) ?? '',
    database: text(o.database) || undefined, container: text(o.container) || undefined, socketPath: text(o.socketPath, 2000) || undefined,
    connectTimeout: Number.isFinite(wait) && wait > 0 && wait <= 3600 ? wait : undefined,
    ssl: o.ssl === true, sslAllowSelfSigned: o.ssl === true ? o.sslAllowSelfSigned === true : undefined,
    authSource: text(o.authSource) || undefined, production: o.production === true || undefined, readOnly: o.readOnly === true || undefined, ssh,
  };
  return c;
}

/** The same server and user, whatever it is called. */
export const sameConnection = (a: ConnectionConfig, b: ConnectionConfig) => {
  const key = (c: ConnectionConfig) => JSON.stringify([c.type, c.container || c.host.toLowerCase(), c.port, c.username, c.database ?? '', c.socketPath ?? '', c.ssh?.enabled ? [c.ssh.host.toLowerCase(), c.ssh.port] : null]);
  return key(a) === key(b);
};
