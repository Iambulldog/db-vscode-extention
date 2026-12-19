import { ConnectionConfig } from './types';

/** Shell text that runs on the SSH server. Nothing here needs vscode, and no password is ever part of it. */

export const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
/** the login shell may be anything, so the work is always given to sh */
export const viaSh = (script: string) => `exec sh -c ${shq(script)}`;

/** a command started over SSH often has a shorter PATH than a login */
export const PATHS = `PATH="$PATH:/usr/local/bin:/usr/local/sbin:/snap/bin"
for d in $(ls -d /usr/lib/postgresql/*/bin /usr/pgsql-*/bin 2>/dev/null | sort -t/ -k5 -rn); do PATH="$PATH:$d"; done
export PATH LC_ALL=C PGCLIENTENCODING=UTF8
`;

export type FileKind = 'sql' | 'gzip' | 'zstd' | 'pgrestore';

/** what a file is, from its first bytes as hex */
export function kindOf(hex: string): FileKind | undefined {
  const h = hex.replace(/\s/g, '').toLowerCase();
  if (h.startsWith('1f8b')) return 'gzip';
  if (h.startsWith('28b52ffd')) return 'zstd';
  if (h.startsWith('5047444d50') || h.startsWith('746f632e646174')) return 'pgrestore'; // PGDMP, or a tar that starts with toc.dat
  if (/^(504b0304|fd377a58|425a68|377abcaf|fffe|feff)/.test(h)) return undefined; // zip, xz, bzip2, 7z, UTF-16
  return 'sql';
}

export interface Place {
  /** a Docker container that has the tools; otherwise they run on the server itself */
  container?: string;
  host: string;
  port: number;
}

const isPg = (cfg: ConnectionConfig) => cfg.type === 'postgres';

/** The command line of a tool, with everything but the password. */
function tool(cfg: ConnectionConfig, at: Place, name: string, args: string) {
  const env = isPg(cfg) ? ['PGPASSWORD', 'PGAPPNAME', 'PGCLIENTENCODING', 'PGSSLMODE'] : ['MYSQL_PWD'];
  const inside = at.container ? `docker exec -i ${env.map((e) => `-e ${e}`).join(' ')} ${shq(at.container)} ` : '';
  const login = isPg(cfg)
    ? `-h ${shq(at.host)} -p ${at.port} -U ${shq(cfg.username)} -w`
    : `$TLS --protocol=TCP --host=${shq(at.host)} --port=${at.port} --user=${shq(cfg.username)}`;
  return `${inside}${name} ${login} ${args}`;
}
const pgDb = (db: string) => `-d ${shq(`dbname='${db.replace(/[\\']/g, '\\$&')}'`)}`;

/** Sets $CLI and $DUMP to the programs that exist there, and the options that differ between versions. */
function setup(cfg: ConnectionConfig, at: Place) {
  if (isPg(cfg)) return `PGSSLMODE=${cfg.ssl ? 'require' : 'prefer'}\nexport PGSSLMODE\n`;
  const inside = at.container ? `docker exec ${shq(at.container)} ` : '';
  return `CLI=; DUMP=; TLS=
for n in mysql mariadb; do ${inside}sh -c "command -v $n" >/dev/null 2>&1 && { CLI=$n; break; }; done
for n in mysqldump mariadb-dump; do ${inside}sh -c "command -v $n" >/dev/null 2>&1 && { DUMP=$n; break; }; done
[ -n "$CLI" ] && [ -n "$DUMP" ] || { echo "The mysql and mysqldump programs are not there." >&2; exit 41; }
H=$(${inside}$CLI --help 2>/dev/null)
case "$H" in
*--ssl-mode*) ${cfg.ssl ? 'TLS=--ssl-mode=REQUIRED' : ':'};;
*ssl-verify-server-cert*) TLS="${cfg.ssl ? '--ssl ' : ''}--ssl-verify-server-cert=0";;
esac
`;
}

export const IDENTITY = {
  pg: 'SELECT extract(epoch FROM pg_postmaster_start_time())::text AS i',
  my: "SELECT CONCAT_WS('|', @@hostname, @@port, @@datadir) AS i",
};

/** Logs in with the same program, and prints which server answered. The password is the first line of stdin. */
export function probeScript(cfg: ConnectionConfig, db: string, at: Place) {
  const pg = isPg(cfg);
  return `${PATHS}${readPassword(cfg)}${setup(cfg, at)}${pg
    ? `${at.container ? '' : 'command -v psql >/dev/null && command -v pg_dump >/dev/null && command -v pg_restore >/dev/null || { echo "The psql, pg_dump and pg_restore programs are not there." >&2; exit 41; }\n'}${tool(cfg, at, 'psql', `-X -At ${pgDb(db)} -c ${shq(IDENTITY.pg)}`)} </dev/null`
    : `${tool(cfg, at, '$CLI', `-N -B --database=${shq(db)} -e ${shq(IDENTITY.my)}`)} </dev/null`}\n`;
}

export const dumpVersionScript = (cfg: ConnectionConfig, at: Place) => `${PATHS}${setup(cfg, at)}${at.container ? `docker exec ${shq(at.container)} ` : ''}$DUMP --version\n`;

/** MySQL 8.2 renamed the statement that tells the position in the binary log, and 8.4 removed the old name. A dump program knows only one of them. */
export function canReadPosition(server: string, dump: string): boolean {
  const num = (s?: string) => { const [a, b] = (s ?? '0.0').split('.').map(Number); return a * 100 + b; };
  const v = /mariadb/i.test(server) ? 0 : num(/^\d+\.\d+/.exec(server)?.[0]);
  const newer = !/mariadb/i.test(dump) && !/Distrib/.test(dump) && num(/Ver (\d+\.\d+)/.exec(dump)?.[1]) >= 802;
  return newer ? v >= 802 : v < 804;
}

export const readPassword = (cfg: ConnectionConfig) => {
  const v = isPg(cfg) ? 'PGPASSWORD' : 'MYSQL_PWD';
  return `IFS= read -r P\n[ -z "$P" ] || { ${v}=$P; export ${v}; }\nP=\n`;
};

/** name of the database sessions of a job, so that they can be ended */
export const appName = (id: string) => `dbconnect-${id}`;

const FRAME = (id: string, cleanup: string, body: string) => `#!/bin/sh
# made by DB Connect; runs on its own, also when nobody is connected
umask 077
${PATHS}PGAPPNAME=${appName(id)}; export PGAPPNAME
finish() {
  trap '' TERM INT
  trap - EXIT
  ${cleanup || ':'}
  r=$1; [ "$r" != 0 ] && [ -e stop ] && r=143
  date +%s >end
  echo "$r" >exit.part; mv exit.part exit
  exit "$r"
}
trap 'finish $?' EXIT
trap 'finish 143' TERM INT
step() { echo "$1" >step; echo "== $1"; }
${body}`;

const READ: Record<'sql' | 'gzip' | 'zstd', string> = { sql: 'cat', gzip: 'gzip -dc', zstd: 'zstd -dcq' };

export function importScript(cfg: ConnectionConfig, db: string, at: Place, id: string, file: string, kind: FileKind) {
  const f = shq(file);
  const pre = setup(cfg, at);
  if (kind === 'pgrestore') {
    // pg_restore needs a real file to work in parallel
    const inside = `/tmp/${appName(id)}`;
    const c = at.container && shq(at.container);
    return FRAME(id, c ? `docker exec ${c} rm -rf ${inside} >/dev/null 2>&1` : '', `${pre}J=$(nproc 2>/dev/null || echo 2); [ "$J" -gt 4 ] && J=4
${c ? `step "Copying the file into the container"\ndocker cp ${f} ${c}:${inside} || finish 1\n` : ''}step "Importing"
${tool(cfg, at, 'pg_restore', `-v --exit-on-error --no-owner --no-privileges -j "$J" ${pgDb(db)} ${c ? inside : f}`)}
`);
  }
  // the process that reads the file is written down, so its position shows the progress
  const read = `sh -c 'echo $$ >feed; exec ${READ[kind]}' <${f}`;
  if (isPg(cfg)) {
    // COMMIT is only sent after the whole file was read: a damaged file or a stopped job saves nothing
    return FRAME(id, '', `${pre}step "Importing"
{ printf 'BEGIN; '; ${read} && printf '\\n;\\nCOMMIT;\\n\\\\echo dbconnect-done\\n'; } | ${tool(cfg, at, 'psql', `-X -q -v ON_ERROR_STOP=1 -o /dev/null ${pgDb(db)} -f -`)} >out
c=$?
if [ $c = 0 ] && ! grep -q '^dbconnect-done$' out; then echo "The file is damaged or ends too early. Nothing was saved."; c=1; fi
finish $c
`);
  }
  const test = kind === 'gzip' ? 'gzip -t' : kind === 'zstd' ? 'zstd -tq' : '';
  return FRAME(id, '', `${pre}${test ? `step "Checking the file"\n${test} <${f} || { echo "The file is damaged. Nothing was imported."; finish 1; }\n` : ''}step "Importing"
{ ${read}; echo $? >feedcode; } | ${tool(cfg, at, '$CLI', `--default-character-set=utf8mb4 --max-allowed-packet=1G --binary-mode --database=${shq(db)}`)} >/dev/null
c=$?
if [ $c = 0 ] && [ "$(cat feedcode)" != 0 ]; then echo "The file could not be read to the end."; c=1; fi
finish $c
`);
}

/** writes `out`, which only gets its real name when it is complete */
export function exportScript(cfg: ConnectionConfig, db: string, at: Place, id: string, out: string, position = false) {
  const part = shq(out + '.part');
  const pre = setup(cfg, at);
  if (isPg(cfg)) {
    return FRAME(id, `rm -f ${part}`, `${pre}step "Exporting"
${tool(cfg, at, 'pg_dump', `-v -Fc ${pgDb(db)}`)} >${part} || finish 1
mv ${part} ${shq(out)} || finish 1
`);
  }
  return FRAME(id, `rm -f ${part}`, `${pre}H=$(${at.container ? `docker exec ${shq(at.container)} ` : ''}$DUMP --help 2>/dev/null); O=
case "$H" in *column-statistics*) O="$O --column-statistics=0";; esac
case "$H" in *set-gtid-purged*) O="$O --set-gtid-purged=OFF";; esac
case "$H" in *no-tablespaces*) O="$O --no-tablespaces";; esac
${position ? `case "$H" in *--source-data*) O="$O --source-data=2";; *--master-data*) O="$O --master-data=2";; *) echo "This mysqldump cannot write down the position in the binary log."; finish 1;; esac
` : ''}step "Exporting"
{ ${tool(cfg, at, '$DUMP', `$O --single-transaction --quick --routines --triggers --events --hex-blob --default-character-set=utf8mb4 -- ${shq(db)}`)}; echo $? >feedcode; } | gzip -c >${part} || finish 1
[ "$(cat feedcode)" = 0 ] || finish 1
${position ? `P=$(gzip -dc <${part} 2>/dev/null | head -n 100 | sed -n 's/^-- CHANGE [A-Z ]* TO //p' | head -n 1)
[ -n "$P" ] || { echo "The position in the binary log is missing in the file."; finish 1; }
echo "Position in the binary log: $P"
` : ''}mv ${part} ${shq(out)} || finish 1
`);
}

/** Starts run.sh so that it outlives the SSH connection. The password is the first line of stdin and stays in memory. */
export const startScript = (cfg: ConnectionConfig, dir: string) => `cd ${shq(dir)} || exit 1
${readPassword(cfg)}trap '' HUP
if command -v setsid >/dev/null 2>&1; then setsid sh ${shq(dir + '/run.sh')} >log 2>&1 </dev/null &
else set -m; sh ${shq(dir + '/run.sh')} >log 2>&1 </dev/null &
fi
echo $! >pid; date +%s >start
`;

/** true when the process in `pid` is still that job and not a later one with the same number */
const ALIVE = `alive() { p=$(cat "$1/pid" 2>/dev/null) && [ -n "$p" ] && { ps -o args= -p "$p" 2>/dev/null || tr '\\0' ' ' <"/proc/$p/cmdline" 2>/dev/null; } | grep -qF "$1/run.sh"; }
`;

export const stopScript = (dir: string) => `${ALIVE}D=${shq(dir)}
alive "$D" || exit 0
kill -TERM -- "-$p" 2>/dev/null || kill -TERM "$p"
for i in 1 2 3 4 5 6 7 8 9 10; do alive "$D" || exit 0; sleep 1; done
kill -KILL -- "-$p" 2>/dev/null
[ -e "$D/exit" ] || { date +%s >"$D/end"; echo 143 >"$D/exit"; }
`;

/** Whether a job is alive is asked before its result is read: one that ends in between has then written its result. */
export const listScript = (root: string) => `${ALIVE}date +%s | sed 's/^/@now /'
for D in ${shq(root)}/jobs/*/; do
D=\${D%/}; [ -f "$D/info" ] || continue
[ -f "$D/start" ] || [ -n "$(find "$D/info" -mmin +1)" ] || continue
a=; alive "$D" && a='@alive 1'
echo "@job \${D##*/}"
echo "$a"
sed 's/^/@info /' "$D/info"
for k in start end exit step; do [ -f "$D/$k" ] && echo "@$k $(head -n 1 "$D/$k")"; done
if [ ! -f "$D/exit" ]; then
q=$(cat "$D/feed" 2>/dev/null) && sed -n 's/^pos:[^0-9]*/@pos /p' "/proc/$q/fdinfo/0" 2>/dev/null
fi
o=$(cat "$D/target" 2>/dev/null); for x in "$o" "$o.part"; do [ -n "$o" ] && [ -f "$x" ] && echo "@size $(wc -c <"$x" | tr -d ' ')"; done
tail -c 4000 "$D/log" 2>/dev/null | tail -n 30 | sed 's/^/|/'
done
exit 0
`;

export interface JobInfo {
  connectionId: string;
  action: 'import' | 'export';
  db: string;
  /** what is read or written, for the user */
  file: string;
  size?: number;
  where: string;
  /** uploaded by us, so it is removed with the job */
  uploaded?: boolean;
}

export interface Job extends JobInfo {
  id: string;
  state: 'running' | 'done' | 'failed' | 'stopped' | 'lost';
  step: string;
  seconds: number;
  pos?: number;
  outSize?: number;
  log: string;
}

export function parseJobs(text: string): Job[] {
  const jobs: (Record<string, string> & { log: string })[] = [];
  let now = 0;
  for (const line of text.split('\n')) {
    const last = jobs[jobs.length - 1];
    if (line[0] === '|') {
      if (last) last.log += line.slice(1) + '\n';
      continue;
    }
    const m = /^@(\w+) (.*)$/.exec(line);
    if (!m) continue;
    if (m[1] === 'now') now = Number(m[2]);
    else if (m[1] === 'job') jobs.push({ id: m[2], log: '' });
    else if (last) last[m[1]] = m[2];
  }
  const out: Job[] = [];
  for (const j of jobs) {
    let info: JobInfo;
    try {
      info = JSON.parse(j.info);
    } catch {
      continue;
    }
    const state = j.exit === undefined ? (j.alive ? 'running' : 'lost') : j.exit === '0' ? 'done' : Number(j.exit) === 143 ? 'stopped' : 'failed';
    out.push({
      ...info,
      id: j.id,
      state,
      step: j.step ?? '',
      seconds: Math.max(0, (Number(j.end) || now) - (Number(j.start) || now)),
      pos: j.pos === undefined ? undefined : Number(j.pos),
      outSize: j.size === undefined ? undefined : Number(j.size),
      log: j.log,
    });
  }
  return out.sort((a, b) => (a.id < b.id ? 1 : -1));
}
