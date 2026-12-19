import { DEFAULT_PORTS, DbType } from './types';

export interface Listener {
  type: DbType;
  host: string;
  port: number;
  /** the program, when the user may see it; otherwise the type is a guess from the port */
  program?: string;
  sure: boolean;
}

/** Lists open TCP ports. `ss` is there on Linux; macOS has lsof (own programs, with names) and netstat (all, without names). */
export const PORTS_SCRIPT = `PATH="$PATH:/usr/sbin:/sbin"
if command -v ss >/dev/null 2>&1; then ss -ltnp 2>/dev/null
elif [ "$(uname)" = Darwin ]; then lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null; netstat -an -p tcp 2>/dev/null
else netstat -ltnp 2>/dev/null; fi
exit 0`;

const LINES: { re: RegExp; at: [number, number, number] }[] = [
  { re: /^LISTEN\s+\d+\s+\d+\s+(\S+):(\d+)\s+\S+(?:\s+users:\(\("([^"]+)")?/, at: [1, 2, 3] }, // ss
  { re: /^(\S+)\s+\d+\s.*\sTCP\s+(\S+):(\d+) \(LISTEN\)/, at: [2, 3, 1] }, // lsof
  { re: /^tcp\S*\s+\d+\s+\d+\s+(\S+):(\d+)\s+\S+\s+LISTEN(?:\s+\d+\/(\S+))?/, at: [1, 2, 3] }, // netstat, Linux
  { re: /^tcp\S*\s+\d+\s+\d+\s+(\S+)\.(\d+)\s+\*\.\*\s+LISTEN/, at: [1, 2, 3] }, // netstat, macOS
  { re: /^\s*TCP\s+(\S+):(\d+)\s+(?:0\.0\.0\.0|\[::\]):0\s/, at: [1, 2, 3] }, // netstat, Windows
];

// lsof cuts names after 9 characters
const PROGRAMS: [DbType, RegExp][] = [
  ['postgres', /^(postgres|postmaster)/],
  ['mariadb', /^mariadbd/],
  ['mysql', /^mysqld/],
  ['mongodb', /^mongod/],
  ['redis', /^(redis-ser|valkey-se|keydb-ser)/],
  ['sqlserver', /^sqlservr/],
  ['oracle', /^tnslsnr/],
];
/** they pass connections on to containers, which are found through Docker */
const DOCKER = /^(docker-pr|com\.docke|rootlessp|vpnkit)/;
/** second ports of MySQL for another protocol and for administration */
const OTHER_PORTS = new Set([33060, 33062]);

const usable = (address: string) => {
  const a = address.replace(/%[^\]]*/, '').replace(/^\[|\]$/g, '').replace(/^::ffff:/i, '');
  return a === '*' || a === '0.0.0.0' || a === '::' || a === '' ? '127.0.0.1' : a;
};

export function parseListeners(text: string): Listener[] {
  const found = new Map<string, { host: string; port: number; program?: string }>();
  for (const line of text.split(/\r?\n/)) {
    for (const { re, at } of LINES) {
      const m = re.exec(line);
      if (!m) continue;
      const host = usable(m[at[0]]);
      const port = Number(m[at[1]]);
      const old = found.get(`${host} ${port}`);
      found.set(`${host} ${port}`, { host, port, program: old?.program ?? m[at[2]] });
      break;
    }
  }
  const all = [...found.values()];
  const out = new Map<string, Listener>();
  for (const { host, port, program } of all) {
    // the same port may be open on several addresses, and only one of them shows its program
    const name = program ?? all.find((x) => x.port === port && x.program)?.program;
    if (name && DOCKER.test(name)) continue;
    const known = name ? PROGRAMS.find(([, re]) => re.test(name))?.[0] : undefined;
    const type = known ?? (Object.keys(DEFAULT_PORTS) as DbType[]).find((t) => t !== 'mariadb' && DEFAULT_PORTS[t] === port);
    if (!type || OTHER_PORTS.has(port)) continue;
    // Redis Cluster talks to its other nodes on a port 10000 higher
    if (type === 'redis' && port > 10_000 && all.some((x) => x.port === port - 10_000)) continue;
    const before = out.get(`${type} ${port}`);
    const rank = (h: string) => (h === '127.0.0.1' ? 0 : h === '::1' ? 1 : h.includes(':') ? 3 : 2);
    if (before && rank(before.host) <= rank(host)) continue;
    out.set(`${type} ${port}`, { type, host, port, program: name, sure: !!known });
  }
  return [...out.values()].sort((a, b) => Number(b.sure) - Number(a.sure) || a.port - b.port);
}
