// The binary log, changes recorded in PostgreSQL, and the state of both.
const assert = require('node:assert');
const { test } = require('node:test');
const { ports, config, load } = require('./helper');
const { createDriver } = load('drivers');
const { readBinlog, logFiles, startOf } = load('binlogRead');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function open(t, type, more) {
  const d = createDriver(config(type, more));
  await d.connect();
  t.after(() => d.close());
  return d;
}

for (const type of ['mysql', 'mariadb']) {
  test(`history: ${type}`, { skip: !ports[type] && 'not in DB_TEST' }, async (t) => {
    const d = await open(t, type);
    const db = `dbc_hist_${process.pid}`;
    const on = (await d.query("SHOW GLOBAL VARIABLES LIKE 'log_bin'")).rows[0].Value;
    if (on !== 'ON') return t.skip('this server has no binary log');
    const my = type === 'mysql';
    const run = async (list) => { for (const q of list) await d.query(q, db); };
    const read = (f, on1, s) => d.binlog(f, on1, s);
    const now = async () => Number((await d.query('SELECT UNIX_TIMESTAMP() AS n')).rows[0].n) * 1000;
    const look = (more) => readBinlog(d, read, { db, from: start, to: Date.now() + 60_000, limit: 500, ...more }, () => undefined);
    await d.query(`DROP DATABASE IF EXISTS ${db}`);
    await d.query(`CREATE DATABASE ${db} CHARACTER SET utf8mb4`);
    await d.query("SET SESSION binlog_format = 'ROW'");
    const row = (c) => [c.before, c.after].map((v) => v && Object.fromEntries(c.columns.map((n, i) => [n, v[i]])));
    const start = await now();

    await t.test('every type of value is read as the server shows it', async () => {
      const types = {
        id: 'INT PRIMARY KEY', ti: 'TINYINT', tu: 'TINYINT UNSIGNED', si: 'SMALLINT', mi: 'MEDIUMINT', mu: 'MEDIUMINT UNSIGNED', iu: 'INT UNSIGNED', bi: 'BIGINT', bu: 'BIGINT UNSIGNED', f: 'FLOAT', dd: 'DOUBLE',
        d1: 'DECIMAL(30,10)', d2: 'DECIMAL(5,0)', d3: 'DECIMAL(4,4)', y: 'YEAR', da: 'DATE', t0: 'TIME', t3: 'TIME(3)', t5: 'TIME(5)', dt: 'DATETIME', d6: 'DATETIME(6)', ts: 'TIMESTAMP(2) NULL', b1: 'BIT(1)', b9: 'BIT(9)',
        en: "ENUM('a','it''s','ไทย')", se: "SET('x','y','z')", ch: 'CHAR(10)', cl: 'CHAR(200)', vc: 'VARCHAR(300)', la: 'VARCHAR(20) CHARACTER SET latin1', th: 'VARCHAR(20) CHARACTER SET tis620', bn: 'BINARY(4)', vb: 'VARBINARY(300)', tx: 'TEXT', bl: 'BLOB', js: 'JSON',
      };
      await run([`CREATE TABLE v (${Object.entries(types).map(([n, y]) => `\`${n}\` ${y}`).join(', ')})`, "SET SESSION time_zone = '+00:00'"]);
      const rows = [
        "1, -128, 255, -32768, -8388608, 16777215, 4294967295, -9223372036854775808, 18446744073709551615, 1.1, -2.5e-10, -12345678901234567890.0123456789, -42, 0.0001, 2024, '2024-02-29', '-12:34:56', '-00:00:01.250', '838:59:58.12345', '1999-12-31 23:59:59', '2024-01-02 03:04:05.000007', '2024-01-02 03:04:05.67', 1, 257, 'it''s', 'x,z', 'ab', REPEAT('ก', 200), REPEAT('é', 300), 'é', 'กขค', x'01020304', x'00ff', 'l1\\nl2', x'fffe', '{\"a\": [1, -2, 1.5, true, null, \"ไทย\", 9007199254740993, 18446744073709551615], \"b\": {}}'",
        "2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1901, '1000-01-01', '00:00:00', '00:00:00', '-838:59:59', '1000-01-01 00:00:00', '9999-12-31 23:59:59.999999', '2038-01-19 03:14:07', 0, 0, 'ไทย', '', '', '', '', '', '', x'', x'', '', x'', '[]'",
        `3${', NULL'.repeat(Object.keys(types).length - 1)}`,
      ];
      for (const r of rows) await run([`INSERT INTO v VALUES (${r})`]);
      const got = (await look({ table: 'v' })).changes.filter((c) => c.op === 'insert');
      assert.equal(got.length, 3);
      const want = (await d.query(`SELECT ${Object.keys(types).map((n) => (/^(bn|vb|bl)$/.test(n) ? `IF(${n} IS NULL, NULL, CONCAT('0x', LOWER(HEX(${n})))) AS ${n}` : /^b[19]$/.test(n) ? `CAST(${n} + 0 AS CHAR) AS ${n}` : `CAST(\`${n}\` AS CHAR) AS \`${n}\``)).join(', ')} FROM v ORDER BY id`, db)).rows;
      got.forEach((c, i) => {
        const [, a] = row(c);
        assert.deepEqual(c.key, [0]);
        for (const n of Object.keys(types)) {
          let have = a[n];
          // zeros at the end of BINARY are not in the log
          if (n === 'bn' && have !== null) have = have.padEnd(10, '0');
          if (n === 'js' && have !== null && !my) { assert.deepEqual(JSON.parse(have), JSON.parse(want[i][n])); continue; }
          if (n === 'f' || n === 'dd') { assert.equal(have === null ? null : Number(have), want[i][n] === null ? null : Number(want[i][n]), n); continue; }
          assert.equal(have, want[i][n], `${n} of row ${i + 1}`);
        }
      });
    });

    if (my) await t.test('large and nested JSON', async () => {
      const big = { deep: { a: [{ b: [1.25, -70000, 5000000000, 'x'.repeat(200)] }] }, list: Array.from({ length: 9000 }, (_, i) => `value ${i}`) };
      await run(['CREATE TABLE j (id INT PRIMARY KEY, v JSON)', `INSERT INTO j VALUES (1, '${JSON.stringify(big)}')`, "INSERT INTO j SELECT 2, JSON_OBJECT('d', CAST('2024-01-02' AS DATE), 't', CAST('2024-01-02 03:04:05.5' AS DATETIME(1)), 'n', CAST('1.10' AS DECIMAL(5,2)), 'c', CAST('-11:22:33' AS TIME))"]);
      const c = (await look({ table: 'j' })).changes.filter((x) => x.op === 'insert');
      assert.deepEqual(JSON.parse(c[0].after[1]), big);
      assert.equal(c[1].after[1], (await d.query('SELECT CAST(v AS CHAR) AS v FROM j WHERE id = 2', db)).rows[0].v);
    });

    await t.test('transactions, filters and pages', async () => {
      await run(['CREATE TABLE a (id INT PRIMARY KEY, n VARCHAR(20))', 'CREATE TABLE b (id INT)', "INSERT INTO a VALUES (1,'one'),(2,'two'),(3,'three')", 'START TRANSACTION', "UPDATE a SET n = 'ONE' WHERE id = 1", 'INSERT INTO b VALUES (9)', 'DELETE FROM a WHERE id = 2', 'COMMIT', 'START TRANSACTION', 'DELETE FROM a', 'ROLLBACK', 'ALTER TABLE a ADD COLUMN x INT', 'INSERT INTO a VALUES (4, NULL, 5)']);
      const all = (await look({ table: 'a' })).changes;
      assert.deepEqual(all.map((c) => c.op), ['statement', 'insert', 'insert', 'insert', 'update', 'delete', 'statement', 'insert']);
      assert.match(all[6].sql, /ADD COLUMN x/);
      assert.equal(all[4].tx, all[5].tx);
      assert.notEqual(all[3].tx, all[4].tx);
      // recorded before the column was added: the names are not guessed
      assert(all[4].unsure && !all[7].unsure);
      assert.deepEqual(all[4].before.slice(0, 2), ['1', 'one']);
      assert.deepEqual(all[4].after.slice(0, 2), ['1', 'ONE']);
      assert.deepEqual(row(all[7]), [undefined, { id: '4', n: null, x: '5' }]);
      assert((await look({})).changes.some((c) => c.table === 'b'));
      const find = async (more) => (await look({ table: 'a', ...more })).changes.map((c) => c.op);
      assert.deepEqual(await find({ find: 'ONE' }), ['insert', 'update']);
      assert.deepEqual(await find({ find: 'on', exact: true }), []);
      assert.deepEqual(await find({ op: 'delete' }), ['delete']);
      assert.deepEqual(await find({ op: 'other', find: 'add column' }), ['statement']);
      assert.deepEqual((await look({ table: 'a', find: '5', column: 'x', exact: true })).changes.map((c) => c.after[0]), ['4']);
      await run(['CREATE TABLE ch (id INT PRIMARY KEY, number INT, status VARCHAR(9))', "INSERT INTO ch VALUES (1, 5, 'a'), (2, NULL, 'a')", "UPDATE ch SET status = 'b'", "UPDATE ch SET number = 6, status = 'c' WHERE id = 1", 'UPDATE ch SET number = 7 WHERE id = 2']);
      const ch = async (more) => (await look({ table: 'ch', ...more })).changes.map((c) => c.op[0] + c.after?.[0]);
      assert.deepEqual(await ch({ column: 'number', changed: true }), ['u1', 'u2']);
      assert.deepEqual(await ch({ column: 'number', changed: true, find: '5', exact: true }), ['u1']);
      assert.deepEqual(await ch({ column: 'number', find: '5', exact: true }), ['i1', 'u1', 'u1']);
      for (let next, seen = []; ;) {
        const p = await look({ table: 'a', op: 'insert', limit: 1, next });
        seen.push(...p.changes.map((c) => c.after[0]));
        if (!(next = p.next)) { assert.deepEqual(seen, ['1', '2', '3', '4']); break; }
      }
      for (const limit of [1, 3]) {
        const paged = [];
        let next;
        do {
          const p = await look({ table: 'a', limit, next });
          paged.push(...p.changes);
          next = p.next;
        } while (next);
        assert.deepEqual(paged.map((c) => [c.op, c.tx, c.before, c.after]), all.map((c) => [c.op, c.tx, c.before, c.after]), `pages of ${limit}`);
      }
      assert.deepEqual((await look({ table: 'a', from: start - 20_000, to: start - 10_000 })).changes, []);
    });

    await t.test('the right file is found, and large events and other databases are passed', async () => {
      await d.query('CREATE TABLE big (id INT PRIMARY KEY, v LONGTEXT)', db);
      // MariaDB takes 16 MB unless told otherwise, and a session keeps the limit it began with
      const limit = (await d.query('SELECT @@GLOBAL.max_allowed_packet AS n')).rows[0].n;
      await d.query('SET GLOBAL max_allowed_packet = 67108864');
      try {
        const w = await open(t, type);
        await w.query("SET SESSION binlog_format = 'ROW'"); // MariaDB begins with MIXED
        await w.query("INSERT INTO big VALUES (1, REPEAT('x', 20000000))", db);
      } finally {
        await d.query(`SET GLOBAL max_allowed_packet = ${limit}`);
      }
      for (let i = 0; i < 4; i++) { await d.query('FLUSH BINARY LOGS'); await d.query(`INSERT INTO b VALUES (${i})`, db); }
      const files = await logFiles(d);
      assert(files.length >= 5);
      assert((await startOf(read, files[0].name)) <= start);
      const b = (await look({ table: 'b' })).changes.filter((c) => c.op === 'insert').map((c) => c.after[0]);
      assert.deepEqual(b, ['9', '0', '1', '2', '3']);
      assert.equal((await look({ table: 'big' })).changes.find((c) => c.op === 'insert').after[1].length, 20000000);
    });

    if (my) await t.test('compressed transactions', async () => {
      await run(['SET SESSION binlog_transaction_compression = ON', "INSERT INTO b VALUES (77), (78)", 'SET SESSION binlog_transaction_compression = OFF']);
      const c = (await look({ table: 'b' })).changes.slice(-2);
      assert.deepEqual(c.map((x) => x.after?.[0]), ['77', '78']);
    });

    await t.test('stop, rights, and a read-only connection', async () => {
      const a = new AbortController();
      a.abort();
      await assert.rejects(d.binlog({ file: (await logFiles(d))[0].name, pos: 4 }, () => true, a.signal), /Stopped/);
      await d.query("DROP USER IF EXISTS 'dbc_plain'@'%'");
      await d.query("CREATE USER 'dbc_plain'@'%' IDENTIFIED BY 'Plain-Word-1'");
      await d.query("GRANT SELECT ON *.* TO 'dbc_plain'@'%'");
      const plain = await open(t, type, { username: 'dbc_plain', password: 'Plain-Word-1' });
      await assert.rejects(readBinlog(plain, (...x) => plain.binlog(...x), { db, from: 0, to: 1, limit: 1 }, () => undefined), /denied/i);
      await d.query("DROP USER 'dbc_plain'@'%'");
      const ro = await open(t, type, { readOnly: true });
      assert((await readBinlog(ro, (...x) => ro.binlog(...x), { db, table: 'a', from: start, to: Date.now() + 60_000, limit: 5 }, () => undefined)).changes.length === 5);
      assert.equal((await d.query('SELECT 1 AS one')).rows[0].one, 1);
    });
    await d.query(`DROP DATABASE ${db}`);
  });
}

const { ui, vscode } = require('./helper');
const S = load('logStatus');
const P = load('pgHistory');
const host = (d, cfg, changed = () => undefined) => ({ open: async () => ({ cfg, driver: d }), production: () => false, changed, script: async () => undefined });
const until = async (f, what) => { for (const end = Date.now() + 15000; Date.now() < end; await wait(20)) if (await f()) return; throw new Error(`timeout: ${what}`); };
/** every message that a page gets */
function listen() {
  const got = [];
  const p = ui.panel;
  p.webview.postMessage = async (m) => void got.push(JSON.parse(JSON.stringify(m)));
  return { p, got, next: async (type) => { let m; await until(() => (m = got.find((x) => x.type === type || x.type === 'error')), type); got.splice(0, got.indexOf(m) + 1); if (m.type !== type) throw new Error(m.text); return m; } };
}

for (const type of ['mysql', 'mariadb']) {
  test(`binary log page: ${type}`, { skip: !ports[type] && 'not in DB_TEST' }, async (t) => {
    const d = await open(t, type);
    const before = await S.binlogStatus(d, d.binlog);
    if (!before.on) {
      assert.match(before.config, /log_bin/);
      return t.skip('this server has no binary log');
    }
    const set = async (q) => { for (const x of q) await d.query(x); };
    t.after(async () => { const x = await open(t, type); for (const q of (await S.planFormat(x)).sql) await x.query(q); });
    assert(before.files.length && before.facts.some((f) => f.name === 'Goes back to'));
    await set(["SET GLOBAL binlog_format = 'MIXED'"]);
    assert.equal((await S.binlogStatus(d, d.binlog)).rowFormat, false);
    await set((await S.planFormat(d)).sql);
    assert.equal((await S.binlogStatus(d, d.binlog)).rowFormat, true);

    for (const days of [0, 3]) {
      const plan = await S.planKeep(d, d.binlog, days);
      assert.equal(!!plan.config, type === 'mariadb');
      await set(plan.sql);
      assert.equal((await S.binlogStatus(d, d.binlog)).keepDays, days);
    }
    for (const bad of [-1, 1.5, NaN]) await assert.rejects(S.planKeep(d, d.binlog, bad), /whole number/);

    for (let i = 0; i < 2; i++) await set((await S.planRotate(d, d.binlog)).sql);
    const files = (await logFiles(d)).map((f) => f.name);
    // a setting or a new file that would make the server delete files is refused
    const old = (f, on, sig) => d.binlog(f, (b) => { const c = Buffer.from(b); if (c.readUInt32LE(0)) c.writeUInt32LE(c.readUInt32LE(0) - 5 * 86400, 0); return on(c); }, sig);
    await assert.rejects(S.planKeep(d, old, 5), /Keep them for 6 days or more/);
    await assert.rejects(S.planRotate(d, old), /would delete old files/);
    assert.match((await S.planKeep(d, old, 6)).detail, /No file is deleted now/);
    assert.equal(S.planPurge, undefined);

    const cfg = config(type);
    load('logView').openLogStatus(host(d, cfg), cfg);
    const { p, next } = listen();
    p.send({ type: 'load' });
    assert.equal((await next('status')).status.files.length, files.length);
    assert(!/delete|purge/i.test(p.webview.html.replace(/never delete/g, '')));
    for (const type of ['purge', 'delete']) { p.send({ type, file: files.at(-2) }); await next('status'); }
    ui.answer = 0;
    p.send({ type: 'rotate' });
    assert.equal((await next('status')).status.files.length, files.length + 1);
    assert.equal((await S.binlogStatus(d, d.binlog)).readers, 0); // our own reading is not a replica
    p.dispose();

    const ro = await open(t, type, { readOnly: true });
    assert((await S.binlogStatus(ro, ro.binlog)).on);
    await assert.rejects(ro.query('FLUSH BINARY LOGS'), /read-only/);
    const roCfg = { ...cfg, id: 'ro', readOnly: true };
    load('logView').openLogStatus(host(ro, roCfg), roCfg);
    const second = listen();
    second.p.send({ type: 'rotate' });
    await second.next('status');
    assert.match(ui.last, /read-only/);
    second.p.dispose();
  });
}

test('postgres: recorded by a trigger', { skip: !ports.postgres && 'not in DB_TEST' }, async (t) => {
  const d = await open(t, 'postgres');
  const db = 'dbc_hist';
  await d.query(`DROP DATABASE IF EXISTS ${db}`);
  await d.query(`CREATE DATABASE ${db}`);
  t.after(async () => { const x = await open(t, 'postgres'); await x.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`); await x.query('DROP ROLE IF EXISTS dbc_writer'); });
  const q = (sql) => d.query(sql, db);
  const all = { db, from: 0, to: Date.now() + 600_000, limit: 100 };
  const row = (c) => [c.before, c.after].map((v) => v && Object.fromEntries(c.columns.map((n, i) => [n, v[i]])));
  const exists = async () => (await q("SELECT to_regnamespace('dbconnect_history') IS NOT NULL AS h")).rows[0].h;

  await t.test('values, users, left-out columns and what is not a change', async () => {
    assert.match((await P.readPgHistory(d, all)).notes[0], /No table/);
    await q(`CREATE TABLE "Od'd T" (id BIGINT PRIMARY KEY, n NUMERIC(30,10), j JSON, "รหัส\\x" TEXT, b BYTEA, password TEXT, at TIMESTAMPTZ)`);
    const T = `"Od'd T"`;
    assert.equal((await P.pgHistoryState(d, db, T)).on, false);
    await d.runDdl(db, P.turnOnSql(T, ['password', 'รหัส\\x']));
    const s = await P.pgHistoryState(d, db, T);
    assert(s.on && s.possible && s.count === 0);
    assert.deepEqual(s.left, ['password', 'รหัส\\x']);
    await q('DROP ROLE IF EXISTS dbc_writer');
    await q(`CREATE ROLE dbc_writer LOGIN PASSWORD 'Writer-1'; GRANT ALL ON ${T} TO dbc_writer`);
    const w = await open(t, 'postgres', { id: 'w', username: 'dbc_writer', password: 'Writer-1' });
    await w.query(`INSERT INTO ${T} VALUES (9007199254740993, 1.5, '{"a": 1}', 'x', '\\x00ff', 'Hidden-1', now()); UPDATE ${T} SET n = NULL; UPDATE ${T} SET n = NULL; UPDATE ${T} SET password = 'Hidden-2'; DELETE FROM ${T}`, db);
    await assert.rejects(w.query('SELECT * FROM dbconnect_history.change', db), /denied/);
    await assert.rejects(w.query('DELETE FROM dbconnect_history.change', db), /denied/);
    await q(`TRUNCATE ${T}`);
    const c = (await P.readPgHistory(d, all, T)).changes;
    assert.deepEqual(c.map((x) => x.op), ['insert', 'update', 'update', 'delete', 'truncate']);
    assert.deepEqual(c.map((x) => x.by), ['dbc_writer', 'dbc_writer', 'dbc_writer', 'dbc_writer', 'postgres']);
    assert(c[0].tx === c[3].tx && c[3].tx !== c[4].tx);
    assert.deepEqual(c[0].columns, ['id', 'n', 'j', 'b', 'at']);
    assert.deepEqual(c[0].key, [0]);
    assert.equal(row(c[0])[1].id, '9007199254740993');
    assert.equal(row(c[0])[1].n, '1.5000000000');
    assert.equal(row(c[1])[1].n, null);
    assert.deepEqual(...row(c[2])); // only the password was changed
    assert(!JSON.stringify(c).includes('Hidden'));
    assert(!JSON.stringify((await q('SELECT before::text, after::text FROM dbconnect_history.change')).rows).includes('Hidden'));
  });

  await t.test('pages, time, rename, partitions', async () => {
    await q('CREATE TABLE p (id INT, v TEXT) PARTITION BY RANGE (id); CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (0) TO (10); CREATE TABLE p2 PARTITION OF p FOR VALUES FROM (10) TO (20)');
    await d.runDdl(db, P.turnOnSql('"public"."p"', []));
    await q("INSERT INTO p SELECT i, 'v' FROM generate_series(1, 15) i");
    await q('ALTER TABLE p RENAME TO pp');
    const got = [];
    let next;
    do { const r = await P.readPgHistory(d, { ...all, limit: 4, next }, '"public"."pp"'); got.push(...r.changes); next = r.next; } while (next);
    assert.deepEqual(got.map((c) => c.after[0]), Array.from({ length: 15 }, (_, i) => String(i + 1)));
    assert.equal((await P.readPgHistory(d, { ...all, to: Date.now() - 3600_000 })).changes.length, 0);
    assert.equal((await P.readPgHistory(d, all)).changes.length, 20);
    await q("UPDATE pp SET v = 'w' WHERE id < 4; UPDATE pp SET id = 9 WHERE id = 5");
    const ch = async (more) => (await P.readPgHistory(d, { ...all, ...more }, '"public"."pp"')).changes.map((c) => c.after[0]);
    assert.deepEqual([await ch({ column: 'v', changed: true }), await ch({ column: 'id', changed: true }), await ch({ column: 'v', changed: true, find: 'x' }), await ch({ column: "o'x", changed: true })], [['1', '2', '3'], ['9'], [], []]);
    await q("DELETE FROM dbconnect_history.change WHERE tbl = 'p1' AND op = 'update'");
    const n = async (more) => (await P.readPgHistory(d, { ...all, ...more })).changes.length;
    assert.deepEqual([await n({ op: 'insert' }), await n({ op: 'other' }), await n({ find: '1', column: 'id', op: 'insert' }), await n({ find: '1', column: 'id', exact: true }), await n({ find: 'DBC_WRI' }), await n({ find: "it's%" })], [16, 1, 8, 1, 4, 0]);
  });

  await t.test('the page turns it on and off', async () => {
    await q('CREATE TABLE web (id INT PRIMARY KEY, api_token TEXT)');
    await q('CREATE VIEW webv AS SELECT 1 AS a');
    const cfg = config('postgres');
    let changed = 0;
    load('historyView').openHistory(host(d, cfg, () => changed++), cfg, db, 'web');
    const { p, next } = listen();
    p.send({ type: 'ready' });
    const l = await next('lists');
    assert(l.databases.includes(db) && l.database === db && l.table === 'web');
    assert.deepEqual(l.columns, [{ name: 'id', key: true }, { name: 'api_token', key: false }]);
    assert.deepEqual(l.tables.filter((x) => x.on).map((x) => x.text).sort(), ["Od'd T", 'p1', 'p2', 'pp']);
    assert(!l.tables.some((x) => /dbconnect_history/.test(x.text)));
    assert.equal((await next('state')).on, false);
    const pick = vscode.window.showQuickPick;
    t.after(() => { vscode.window.showQuickPick = pick; });
    vscode.window.showQuickPick = async (l, o) => (o.canPickMany ? l.filter((x) => x.picked) : l.find((x) => x.label.startsWith(ui.off)));
    ui.answer = 0;
    ui.shown.length = 0;
    p.send({ type: 'on' });
    const on = await next('state');
    assert(on.on && /Left out: api_token/.test(on.text) && changed === 1);
    assert.match(ui.shown[0], /CREATE TRIGGER[\s\S]*record\('api_token'\)/);
    await q("INSERT INTO web VALUES (1, 'Hidden-3')");
    p.send({ type: 'search', id: 7, from: 0, to: Date.now() + 60_000 });
    const c = (await next('changes')).changes;
    assert.deepEqual(c.map((x) => [x.op, x.columns, x.after]), [['insert', ['id'], ['1']]]);
    ui.off = 'Keep';
    p.send({ type: 'off' });
    assert.equal((await next('state')).on, false);
    await q('INSERT INTO web VALUES (2)');
    assert.equal((await P.readPgHistory(d, all, 'web')).changes.length, 1);
    assert((await P.pgHistoryState(d, db, 'webv')).possible === false);
    // old entries, of every table
    ui.typed = '30';
    p.send({ type: 'clean' });
    await next('state');
    assert.match(ui.last, /no entries that old/);
    await q("UPDATE dbconnect_history.change SET at = now() - interval '40 days' WHERE tbl = 'web'");
    p.send({ type: 'clean' });
    await next('state');
    assert.equal((await P.readPgHistory(d, all, 'web')).changes.length, 0);
    assert.equal((await P.readPgHistory(d, all)).changes.length, 20);
    // another table and database in the same page
    p.send({ type: 'choose', database: db, table: 'pp' });
    assert.equal((await next('lists')).table, 'pp');
    p.send({ type: 'search', id: 8, from: 0, to: Date.now() + 60_000, find: '5', column: 'id', exact: true });
    const found = await next('changes');
    assert(found.id === 8 && found.changes.length === 1 && found.changes[0].after[0] === '5');
    load('historyView').openHistory(host(d, cfg), cfg, 'postgres');
    assert.equal((await next('lists')).database, 'postgres');
    p.dispose();
  });

  await t.test('a busy table is not waited for, a failure leaves nothing, and the end leaves no trace', async () => {
    await assert.rejects(d.runDdl(db, P.turnOnSql('"pp"', [])), /already exists/);
    for (const x of [`"Od'd T"`, '"pp"']) {
      assert.equal(await exists(), true);
      await d.runDdl(db, P.turnOffSql(x, (await P.pgHistoryState(d, db, x)).oid, true));
    }
    assert.equal(await exists(), false);
    await assert.rejects(d.runDdl(db, P.turnOnSql('"webv"', [])));
    assert.equal(await exists(), false);
    await q('INSERT INTO pp VALUES (3)');
    const ro = await open(t, 'postgres', { id: 'ro', readOnly: true });
    await assert.rejects(async () => ro.runDdl(db, P.turnOnSql('"pp"', [])), /read-only/);
    assert.deepEqual((await P.readPgHistory(ro, all)).changes, []);
  });
});

test('postgres: state of the WAL', { skip: !ports.postgres && 'not in DB_TEST' }, async (t) => {
  const d = await open(t, 'postgres');
  await d.query("SELECT pg_create_physical_replication_slot('dbc_slot', true)");
  t.after(async () => { const x = await open(t, 'postgres'); await x.query("SELECT pg_drop_replication_slot('dbc_slot')"); });
  const s = await S.walStatus(d);
  assert.equal(s.facts.find((f) => f.name === 'Archiving').value, 'Off');
  assert.match(s.facts.find((f) => f.name === 'Space used').value, /MB in \d+ file/);
  assert(s.slots.some((x) => x.name === 'dbc_slot' && !x.active));
  assert(s.advice.some((a) => /"dbc_slot" is not in use/.test(a)));
  await d.query("DROP ROLE IF EXISTS dbc_low; CREATE ROLE dbc_low LOGIN PASSWORD 'Low-1'");
  const low = await open(t, 'postgres', { id: 'low', username: 'dbc_low', password: 'Low-1' });
  assert.equal((await S.walStatus(low)).facts.find((f) => f.name === 'Space used').value, 'Not visible for this user');
  await low.close();
  await d.query('DROP ROLE dbc_low');
});
