// SSH logins and work on the server. Starts its own SSH server as the present user; needs sshd, and Docker or the
// database tools for the jobs. Run with: DB_TEST="mysql=3306 postgres=5432" DB_TEST_PASSWORD=… DB_TEST_SSH=1 npm test
const assert = require('node:assert');
const cp = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { test, before, after } = require('node:test');
const { ui, ports, config, load } = require('./helper');

const on = !!process.env.DB_TEST_SSH;
const me = os.userInfo().username;
const tmp = fs.mkdtempSync('/tmp/dbc-'); // short: the path of an agent socket may not be long
const home = path.join(tmp, 'home');
process.env.HOME = home; // ~/.ssh/config and ~/.dbconnect of the test, not of the user
delete process.env.SSH_AUTH_SOCK;
const T = load('tunnel');
const D = load('drivers');
const J = load('serverJobs');
const { findDatabases } = load('docker');

const key = (name, pass = '') => {
  const f = path.join(tmp, name);
  cp.execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', pass, '-f', f]);
  return f;
};
const free = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
const until = async (f, what, ms = 60000) => {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const v = await f();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timeout: ${what}\n${ui.last}`);
};

let port, sshd, agent, good;
before(async () => {
  if (!on) return;
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true, mode: 0o700 });
  good = key('good');
  key('locked', 'secret');
  key('other');
  key('host');
  fs.writeFileSync(path.join(tmp, 'auth'), ['good', 'locked'].map((k) => fs.readFileSync(path.join(tmp, `${k}.pub`))).join(''));
  port = await free();
  fs.writeFileSync(path.join(tmp, 'sshd'), `Port ${port}\nListenAddress 127.0.0.1\nHostKey ${tmp}/host\nAuthorizedKeysFile ${tmp}/auth\nStrictModes no\nUsePAM no\nPasswordAuthentication no\nPidFile none\nForceCommand HOME='${home}' /bin/sh -c "$SSH_ORIGINAL_COMMAND"\n`);
  sshd = cp.spawn('/usr/sbin/sshd', ['-D', '-e', '-f', path.join(tmp, 'sshd')], { stdio: ['ignore', 'ignore', fs.openSync(path.join(tmp, 'sshd.log'), 'w')] });
  await until(() => new Promise((r) => { const s = net.connect(port, '127.0.0.1', () => { s.destroy(); r(true); }).on('error', () => r(false)); }), 'the SSH server did not start', 10000);
  agent = cp.spawn('ssh-agent', ['-D', '-a', path.join(tmp, 'agent')], { stdio: 'ignore' });
  await until(() => fs.existsSync(path.join(tmp, 'agent')), 'the SSH agent did not start', 10000);
  cp.execFileSync('ssh-add', ['-q', good], { env: { ...process.env, SSH_AUTH_SOCK: path.join(tmp, 'agent') }, stdio: 'ignore' });
  fs.writeFileSync(path.join(home, '.ssh/config'), `
Host *
  User ${me}
Host bykey
  HostName 127.0.0.1
  Port ${port}
  IdentityFile ${good}
  IdentityAgent none
Host byagent
  HostName 127.0.0.1
  Port ${port}
  IdentityFile ${tmp}/missing
  IdentityAgent ${tmp}/agent
Host locked
  HostName 127.0.0.1
  Port ${port}
  IdentityFile ${tmp}/locked
  IdentityAgent none
Host wrong
  HostName 127.0.0.1
  Port ${port}
  IdentityFile ${tmp}/other
  IdentityAgent none
Host inside
  HostName localhost
  Port ${port}
  IdentityFile ${good}
  IdentityAgent none
  ProxyJump byagent
Host proxied
  ProxyCommand nc %h %p
Host loop
  ProxyJump loop
  IdentityFile ${good}
`);
  T.setHostTrust(async () => true);
});
after(() => {
  sshd?.kill();
  agent?.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const ssh = (host, more = {}) => ({ enabled: true, host, port: 22, username: '', authMethod: 'config', privateKeyPath: '', ...more });
const who = async (cfg) => {
  const s = T.sshShell(await T.connectSsh({ ssh: cfg }));
  try { return (await T.sh(s, 'id -un; cat', 'ไทย')).trim(); } finally { s.end(); }
};

test('SSH logins', { skip: !on && 'DB_TEST_SSH is not set' }, async (t) => {
  const yes = `${me}\nไทย`;
  await t.test('a key from ~/.ssh/config', async () => assert.equal(await who(ssh('bykey')), yes));
  await t.test('the SSH agent', async () => assert.equal(await who(ssh('byagent')), yes));
  await t.test('through a jump host', async () => assert.equal(await who(ssh('inside')), yes));
  await t.test('a key file that was chosen', async () => assert.equal(await who(ssh('127.0.0.1', { port, username: me, authMethod: 'key', privateKeyPath: good })), yes));
  await t.test('a key with a passphrase', async () => {
    assert.equal(await who(ssh('locked', { passphrase: 'secret' })), yes);
    await assert.rejects(who(ssh('locked')), /passphrase/);
  });
  await t.test('refusals say why', async () => {
    await assert.rejects(who(ssh('wrong')), /authentication/i);
    await assert.rejects(who(ssh('proxied')), /ProxyCommand/);
    await assert.rejects(who(ssh('loop')), /circle/);
    T.setHostTrust(async () => false);
    await assert.rejects(who(ssh('bykey')), /not trusted/);
    T.setHostTrust(async () => true);
  });
});

for (const type of ['mysql', 'mariadb', 'postgres']) {
  for (const way of ['over SSH', 'on this machine']) {
    test(`${type}, ${way}`, { skip: !(on && ports[type]) && 'DB_TEST_SSH or DB_TEST is not set' }, async (t) => {
      const cfg = { ...config(type), id: `${type} ${way}`, ...(way === 'over SSH' ? { ssh: ssh('bykey') } : {}) };
      const d = D.createDriver(cfg);
      await d.connect();
      t.after(() => d.close());
      const force = type === 'postgres' ? ' WITH (FORCE)' : '';
      const fresh = async (db) => { await d.query(`DROP DATABASE IF EXISTS ${db}${force}`); await d.query(`CREATE DATABASE ${db}`); };
      const value = async (db) => Object.values((await d.query('SELECT name FROM j WHERE id = 2', db)).rows[0] ?? {})[0];
      await fresh('dbc_job');
      await fresh('dbc_job2');
      await d.query('CREATE TABLE j (id INT PRIMARY KEY, name VARCHAR(20))', 'dbc_job');
      await d.query("INSERT INTO j VALUES (1, 'a'), (2, 'ไทย''s')", 'dbc_job');

      const found = await findDatabases(cfg);
      const at = [...found.containers.flatMap((c) => Object.values(c.ports).flatMap((b) => (b ?? []).map((x) => Number(x.HostPort)))), ...found.listeners.map((l) => l.port)];
      assert(at.includes(cfg.port), `port ${cfg.port} is not in ${at}; ${found.noDocker ?? ''}`);

      const seen = new Set(); // the list may still show the job before
      const finish = async (state) => {
        const j = await until(async () => {
          await ui.panel.send({ type: 'refresh' });
          const x = ui.panel.last?.jobs?.[0];
          return x && !seen.has(x.id) && x.state !== 'running' && x;
        }, 'the job did not end');
        seen.add(j.id);
        assert.equal(j.state, state, JSON.stringify(j));
        return j;
      };
      ui.panel = undefined;
      const logged = type !== 'postgres' && (await d.query("SHOW GLOBAL VARIABLES LIKE 'log_bin'")).rows[0].Value === 'ON';
      if (logged) ui.answer = 1; // Export with Log Position
      await J.exportOnServer(cfg, async () => d, 'dbc_job');
      ui.answer = 0;
      assert(ui.panel, ui.last);
      assert(ui.panel.webview.html.includes(way === 'over SSH' ? 'Work on bykey' : 'Work on this machine'));
      const made = await finish('done');
      if (logged) assert.match(made.log, /Position in the binary log: \w+_LOG_FILE='[^']+', \w+_LOG_POS=\d+/);
      const jobs = path.join(home, '.dbconnect');
      ui.save = path.join(tmp, `${type}-down`);
      await ui.panel.send({ type: 'download', id: made.id });
      assert.match(ui.last, /saved as/);
      assert(fs.statSync(ui.save).size > 0);

      ui.picks = [/^dbc_job-/];
      await J.importOnServer(cfg, async () => d, 'dbc_job2');
      await finish('done');
      assert.equal(await value('dbc_job2'), "ไทย's");

      // a file of one's own, with a mistake in it
      ui.open = path.join(tmp, `${type}-bad.sql`);
      fs.writeFileSync(ui.open, "INSERT INTO j VALUES (5, 'x');\nINSERT INTO nope VALUES (1);\n");
      ui.picks = [way === 'over SSH' ? 'A file on this computer' : 'A file on this machine…'];
      await J.importOnServer(cfg, async () => d, 'dbc_job2');
      assert.match((await finish('failed')).log, /nope/);
      if (cfg.password) assert.equal(cp.spawnSync('grep', ['-rF', cfg.password, jobs]).status, 1, 'the password is on disk');
      assert.equal(fs.statSync(jobs).mode & 0o77, 0);
      ui.panel.dispose();
      assert(fs.existsSync(ui.open), 'a file of the user stays');
      fs.rmSync(jobs, { recursive: true });
      await d.query(`DROP DATABASE dbc_job2${force}`);
    });
  }
}
