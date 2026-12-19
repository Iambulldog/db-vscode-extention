import { execFile } from 'child_process';
import { PATHS, shq } from './remoteJob';
import { connectSsh, sh } from './tunnel';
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

type Docker = (args: string[]) => Promise<string>;

/** Use Docker where the connection starts: on its SSH server, or on the machine where this extension runs. */
async function withDocker<T>(cfg: Pick<ConnectionConfig, 'ssh' | 'connectTimeout'>, use: (docker: Docker) => Promise<T>): Promise<T> {
  const explain = (e: unknown) => {
    const text = (e as Error).message;
    const place = cfg.ssh?.enabled ? `the SSH server ${cfg.ssh.host}` : 'the machine where DB Connect runs';
    if ((e as { code?: string }).code === 'ENOENT' || /docker: (command )?not found|command not found/i.test(text)) return new Error(`Docker was not found on ${place}.`);
    if (/permission denied/i.test(text)) return new Error(`Your user may not use Docker on ${place}. An administrator can allow it, for example with the "docker" group.`);
    return e;
  };
  if (cfg.ssh?.enabled) {
    const c = await connectSsh(cfg as ConnectionConfig);
    try {
      return await use((args) => sh(c, `${PATHS}docker ${args.map(shq).join(' ')}`).catch((e) => { throw explain(e); }));
    } finally {
      c.end();
    }
  }
  // a window that was not started from a terminal has a short PATH
  const env = process.platform === 'win32' ? process.env : { ...process.env, PATH: `${process.env.PATH ?? ''}:/usr/local/bin:/opt/homebrew/bin:/snap/bin` };
  return use((args) => new Promise<string>((resolve, reject) => {
    execFile('docker', args, { env, timeout: 15_000, maxBuffer: 16 * 1024 * 1024 }, (e, out, err) => {
      if (!e) return resolve(out);
      const text = e.killed ? 'Docker did not answer within 15 seconds.' : err.trim().slice(0, 500) || e.message;
      reject(explain(Object.assign(new Error(text), { code: e.code })));
    });
  }));
}

/** The running containers that look like a database, real servers first. */
export async function findContainers(cfg: Pick<ConnectionConfig, 'ssh' | 'connectTimeout'>): Promise<Container[]> {
  return withDocker(cfg, async (docker) => {
    const ids = (await docker(['ps', '-q'])).split('\n').map((s) => s.trim()).filter(Boolean);
    if (!ids.length) return [];
    return parseContainers(await docker(['inspect', '-f', FORMAT, ...ids]))
      .filter((c) => c.type)
      .sort((a, b) => Number(b.server) - Number(a.server) || a.name.localeCompare(b.name));
  });
}

/** The same connection with the present address of its container. Others are returned as they are. */
export async function located(cfg: ConnectionConfig): Promise<ConnectionConfig> {
  if (!cfg.container) return cfg;
  const name = cfg.container;
  if (!/^\w[\w.-]*$/.test(name)) throw new Error('The name of the Docker container is not valid.');
  const text = await withDocker(cfg, (docker) => docker(['inspect', '--type', 'container', '-f', `{{.State.Running}}\t${FORMAT}`, name])).catch((e) => {
    throw /no such/i.test((e as Error).message) ? new Error(`There is no Docker container named "${name}". Edit the connection and choose it again.`) : e;
  });
  if (!text.startsWith('true')) throw new Error(`The Docker container "${name}" is not running.`);
  const c = parseContainers(text.slice(text.indexOf('\t') + 1))[0];
  if (!c) throw new Error(`The address of the Docker container "${name}" could not be read.`);
  return { ...cfg, ...addressOf(c, cfg.port, !!cfg.ssh?.enabled || process.platform === 'linux') };
}
