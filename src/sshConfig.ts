import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** The parts of ~/.ssh/config that are needed to reach a server. */
export interface SshHost {
  host: string;
  port: number;
  user: string;
  keys: string[];
  agent?: string;
  identitiesOnly: boolean;
  jump?: string;
  proxyCommand: boolean;
}

type Line = [key: string, value: string];

const home = () => os.homedir();
const tilde = (p: string) => p.replace(/^~(?=$|[\\/])/, () => home());
const words = (s: string) => [...s.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]);

function glob(pattern: string): string[] {
  const full = path.isAbsolute(tilde(pattern)) ? tilde(pattern) : path.join(home(), '.ssh', pattern);
  if (!/[*?]/.test(full)) return [full];
  const dir = path.dirname(full);
  const re = matcher(path.basename(full));
  try {
    return fs.readdirSync(dir).filter((f) => re.test(f) && !f.startsWith('.')).sort().map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

const matcher = (p: string) => new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');

function readLines(file: string, depth = 0): Line[] {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out: Line[] = [];
  let block: Line | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z]+)(?:\s*=\s*|\s+)(.*?)\s*$/.exec(raw);
    if (!m) continue;
    const key = m[1].toLowerCase();
    if (key === 'include') {
      if (depth < 8) for (const p of words(m[2])) for (const f of glob(p)) out.push(...readLines(f, depth + 1));
      // what follows still belongs to the block that holds the Include
      out.push(block ?? ['host', '*']);
      continue;
    }
    const line: Line = [key, m[2]];
    if (key === 'host' || key === 'match') block = line;
    out.push(line);
  }
  return out;
}

export const configFile = () => path.join(home(), '.ssh', 'config');

/** Names that can be typed instead of an address. */
export function sshAliases(file = configFile()): string[] {
  const names = readLines(file).filter(([k]) => k === 'host').flatMap(([, v]) => words(v)).filter((n) => !/[*?!]/.test(n));
  return [...new Set(names)];
}

/** What `ssh <alias>` would use: for each option the first value that applies, as OpenSSH does. */
export function sshHost(alias: string, file = configFile()): SshHost {
  const got = new Map<string, string>();
  const keys: string[] = [];
  let on = true;
  for (const [k, v] of readLines(file)) {
    if (k === 'host') {
      const list = words(v);
      on = list.some((p) => !p.startsWith('!') && matcher(p).test(alias)) && !list.some((p) => p.startsWith('!') && matcher(p.slice(1)).test(alias));
    } else if (k === 'match') on = /^all$/i.test(v); // other conditions are not judged here
    else if (on && k === 'identityfile') keys.push(words(v)[0] ?? '');
    else if (on && !got.has(k)) got.set(k, k === 'proxycommand' ? v : words(v)[0] ?? '');
  }
  const none = (s?: string) => (s && s.toLowerCase() !== 'none' ? s : undefined);
  const host = (got.get('hostname') ?? alias).replace(/%h/g, alias);
  const user = got.get('user') || os.userInfo().username;
  const full = (p: string) => tilde(p).replace(/%([dhrun%])/g, (_m, c) => ({ d: home(), h: host, n: alias, r: user, u: os.userInfo().username, '%': '%' })[c as 'd']!);
  const usual = ['id_ed25519', 'id_ecdsa', 'id_rsa'].map((n) => path.join(home(), '.ssh', n));
  const agent = got.get('identityagent');
  const fallback = process.env.SSH_AUTH_SOCK || (process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : undefined);
  return {
    host,
    port: Number(got.get('port')) || 22,
    user,
    keys: (keys.length ? keys : usual).filter(none).map(full),
    agent: !agent || agent === 'SSH_AUTH_SOCK' ? fallback : none(agent) && (agent.startsWith('$') ? process.env[agent.replace(/[${}]/g, '')] : full(agent)),
    identitiesOnly: /^yes$/i.test(got.get('identitiesonly') ?? ''),
    jump: none(got.get('proxyjump')),
    proxyCommand: !!none(got.get('proxycommand')) && !none(got.get('proxyjump')),
  };
}
