import { execFile } from 'child_process';
import { Listener, PORTS_SCRIPT, parseListeners } from './listening';
import { PATHS, shq } from './remoteJob';
import { connectSsh, sh, sshShell } from './tunnel';
import { ConnectionConfig, DEFAULT_PORTS, DbType } from './types';

export interface Container {
  name: string;
  image: string;
  type?: DbType;
  /** runs the database itself, and not a script that uses the same image (a backup, for example) */
  server: boolean;
  hostNetwork: boolean;
  ips: string[];
  /** ports inside, with the address on the machine when they are published */
  ports: Record<string, { HostIp: string; HostPort: string }[] | null>;
}

/** Only these fields are read. The environment of a container holds passwords and is never asked for. */
const FORMAT = '{{.Name}}\t{{.Config.Image}}\t{{.Path}} {{if .Args}}{{index .Args 0}}{{end}}\t{{.HostConfig.NetworkMode}}\t{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}\t{{json .NetworkSettings.Ports}}';

const IMAGES: [DbType, RegExp][] = [
  ['mariadb', /mariadb/],
  ['mysql', /mysql|percona(?!.*mongo)/],
  ['postgres', /postgres|postgis|timescale|pgvector/],
  ['mongodb', /mongo/],
  ['redis', /redis|valkey|keydb/],
  ['sqlserver', /mssql|azure-sql-edge/],
  ['oracle', /oracle.*(database|xe|free)|gvenzl\/oracle/],
];
const TOOLS = /exporter|express|admin|insight|commander|pgbouncer|pgpool|backup|adminer|proxy|operator/;

export function parseContainers(text: string): Container[] {
  const out: Container[] = [];
  for (const line of text.split('\n')) {
    const [name, image, start, network, ips, ports] = line.split('\t');
    if (ports === undefined) continue;
    const short = image.toLowerCase();
    const type = TOOLS.test(short) ? undefined : IMAGES.find(([, re]) => re.test(short))?.[0];
    const [program, arg = ''] = start.split(' ');
    const server = !!type && (/postgres|mysqld|mariadbd|mongod|redis-server|valkey-server|keydb-server|sqlservr|launch_sqlservr/.test(start) || (/entrypoint|container-entrypoint|runoracle/i.test(program) && (!arg || arg.startsWith('-'))));
    let published: Container['ports'] = {};
    try {
      published = JSON.parse(ports) ?? {};
    } catch {
      // an unknown format: the address of the container is still known
    }
    out.push({ name: name.replace(/^\//, ''), image, type, server, hostNetwork: network === 'host', ips: ips.split(' ').filter((i) => i && i !== 'invalid'), ports: published });
  }
  return out;
}

/** The port of the database inside the container. */
export function innerPort(c: Container): number {
  const usual = c.type ? DEFAULT_PORTS[c.type] : 0;
  const all = Object.keys(c.ports).map((p) => /^(\d+)\/tcp$/.exec(p)?.[1]).filter((p): p is string => !!p).map(Number);
  return all.includes(usual) || !all.length ? usual : all[0];
}

/** Where that port can be reached from the machine that runs Docker. `direct`: addresses of containers work there (Linux). */
export function addressOf(c: Container, port: number, direct: boolean): { host: string; port: number } {
  if (c.hostNetwork) return { host: '127.0.0.1', port };
  const b = c.ports[`${port}/tcp`]?.find((x) => x.HostPort && !x.HostIp.includes(':')) ?? c.ports[`${port}/tcp`]?.find((x) => x.HostPort);
  if (b) return { host: !b.HostIp || b.HostIp === '0.0.0.0' ? '127.0.0.1' : b.HostIp === '::' ? '::1' : b.HostIp, port: Number(b.HostPort) };
  if (!direct) throw new Error(`The container "${c.name}" does not publish port ${port}. Docker on macOS and Windows only lets programs in through published ports: add "127.0.0.1:${port}:${port}" to its ports and create it again.`);
  if (!c.ips.length) throw new Error(`The container "${c.name}" has no network address.`);
  return { host: c.ips[0], port };
}

interface Machine {
  docker(args: string[]): Promise<string>;
  /** its open TCP ports, as text */
  ports(): Promise<string>;
}

/** Work where the connection starts: on its SSH server, or on the machine where this extension runs. */
async function onMachine<T>(cfg: Pick<ConnectionConfig, 'ssh' | 'connectTimeout'>, use: (machine: Machine) => Promise<T>): Promise<T> {
  const explain = (e: unknown) => {
    const text = (e as Error).message;
    const place = cfg.ssh?.enabled ? `the SSH server ${cfg.ssh.host}` : 'the machine where DB Connect runs';
    if ((e as { code?: string }).code === 'ENOENT' || /docker: (command )?not found|command not found/i.test(text)) return new Error(`Docker was not found on ${place}.`);
    if (/permission denied/i.test(text)) return new Error(`Your user may not use Docker on ${place}. An administrator can allow it, for example with the "docker" group.`);
    return e;
  };
  if (cfg.ssh?.enabled) {
    const c = sshShell(await connectSsh(cfg));
    try {
      return await use({
        docker: (args) => sh(c, `${PATHS}docker ${args.map(shq).join(' ')}`).catch((e) => { throw explain(e); }),
        ports: () => sh(c, PORTS_SCRIPT),
      });
    } finally {
      c.end();
    }
  }
  // a window that was not started from a terminal has a short PATH
  const env = process.platform === 'win32' ? process.env : { ...process.env, PATH: `${process.env.PATH ?? ''}:/usr/local/bin:/opt/homebrew/bin:/snap/bin` };
  const run = (program: string, args: string[]) => new Promise<string>((resolve, reject) => {
    execFile(program, args, { env, timeout: 15_000, maxBuffer: 16 * 1024 * 1024 }, (e, out, err) => {
      if (!e) return resolve(out);
      const text = e.killed ? `${program} did not answer within 15 seconds.` : err.trim().slice(0, 500) || e.message;
      reject(Object.assign(new Error(text), { code: e.code }));
    });
  });
  return use({
    docker: (args) => run('docker', args).catch((e) => { throw explain(e); }),
    ports: () => (process.platform === 'win32' ? run('netstat', ['-ano', '-p', 'TCP']) : run('/bin/sh', ['-c', PORTS_SCRIPT])),
  });
}

export interface Found {
  containers: Container[];
  listeners: Listener[];
  /** why Docker could not be read */
  noDocker?: string;
}

/** The databases on the machine where the connection starts: in running containers, and programs with an open port. */
export async function findDatabases(cfg: Pick<ConnectionConfig, 'ssh' | 'connectTimeout'>): Promise<Found> {
  return onMachine(cfg, async (m) => {
    const docker = async () => {
      const ids = (await m.docker(['ps', '-q'])).split('\n').map((s) => s.trim()).filter(Boolean);
      return ids.length ? parseContainers(await m.docker(['inspect', '-f', FORMAT, ...ids])) : [];
    };
    let noDocker: string | undefined;
    const [all, ports] = await Promise.all([
      docker().catch((e): Container[] => { noDocker = (e as Error).message; return []; }),
      m.ports().catch(() => ''),
    ]);
    // a published port is the container again, also when the program behind it cannot be seen
    const published = new Set(all.flatMap((c) => Object.values(c.ports).flatMap((b) => (b ?? []).map((x) => Number(x.HostPort)))));
    for (const c of all) if (c.hostNetwork && c.type) published.add(innerPort(c));
    return {
      containers: all.filter((c) => c.type).sort((a, b) => Number(b.server) - Number(a.server) || a.name.localeCompare(b.name)),
      listeners: parseListeners(ports).filter((l) => !published.has(l.port)),
      noDocker,
    };
  });
}

/** The same connection with the present address of its container. Others are returned as they are. */
export async function located(cfg: ConnectionConfig): Promise<ConnectionConfig> {
  if (!cfg.container) return cfg;
  const name = cfg.container;
  if (!/^\w[\w.-]*$/.test(name)) throw new Error('The name of the Docker container is not valid.');
  const text = await onMachine(cfg, (m) => m.docker(['inspect', '--type', 'container', '-f', `{{.State.Running}}\t${FORMAT}`, name])).catch((e) => {
    throw /no such/i.test((e as Error).message) ? new Error(`There is no Docker container named "${name}". Edit the connection and choose it again.`) : e;
  });
  if (!text.startsWith('true')) throw new Error(`The Docker container "${name}" is not running.`);
  const c = parseContainers(text.slice(text.indexOf('\t') + 1))[0];
  if (!c) throw new Error(`The address of the Docker container "${name}" could not be read.`);
  return { ...cfg, ...addressOf(c, cfg.port, !!cfg.ssh?.enabled || process.platform === 'linux') };
}
