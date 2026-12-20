// Undoing recorded changes of rows.
const assert = require('node:assert');
const { test } = require('node:test');
const { ports, config, load, ui } = require('./helper');
const { createDriver } = load('drivers');
const { readBinlog } = load('binlogRead');
const P = load('pgHistory');
const R = load('restore');
async function open(t, type, more) {
  const d = createDriver(config(type, more));
  await d.connect();
  t.after(() => d.close());
  return d;
}
const col = (name, key) => ({ name, key: !!key, generated: false, lit: (v) => `'${v}'` });
const cols = [col('id', true), col('v'), col('w')];
const r = (id, v, w = 'w') => ({ id, v, w });
const up = (b, a) => ({ id: '', op: 'update', before: b, after: a });

test('undo: what happens to a row', () => {
  const plan = (changes, now, overwrite) => { const p = R.planTable('t', (n) => n, cols, changes, now, !!overwrite); return [p.steps.map((s) => s.sql), p.skipped.map((s) => s.why)]; };
  // several changes of one row become one statement
  assert.deepEqual(plan([up(r('1', 'a'), r('1', 'b')), up(r('1', 'b'), r('1', 'c'))], [r('1', 'c')]), [["UPDATE t SET v = 'a' WHERE id = '1';"], []]);
  // a later value stays, unless it is to be overwritten
  assert.deepEqual(plan([up(r('1', 'a', 'x'), r('1', 'b', 'y'))], [r('1', 'later', 'y')]), [["UPDATE t SET w = 'x' WHERE id = '1';"], []]);
  assert.match(plan([up(r('1', 'a'), r('1', 'b'))], [r('1', 'later')])[1][0], /Changed later: v/);
  assert.deepEqual(plan([up(r('1', 'a'), r('1', 'b'))], [r('1', 'later')], true)[0], ["UPDATE t SET v = 'a' WHERE id = '1';"]);
  assert.match(plan([up(r('1', 'a'), r('1', 'b'))], [r('1', 'a')])[1][0], /already has/);
  assert.match(plan([up(r('1', 'a'), r('1', 'b'))], [])[1][0], /not there any more/);
  // a row that was changed and then deleted
  assert.deepEqual(plan([up(r('1', 'a'), r('1', 'b')), { op: 'delete', before: r('1', 'b') }], [])[0], ["INSERT INTO t (id, v, w) VALUES ('1', 'a', 'w');"]);
  assert.match(plan([{ op: 'delete', before: r('1', 'b') }], [r('1', 'x')], true)[1][0], /key is there now/);
  assert.deepEqual(plan([{ op: 'insert', after: r('1', 'b') }], [r('1', 'b')])[0], ["DELETE FROM t WHERE id = '1';"]);
  assert.match(plan([{ op: 'insert', after: r('1', 'b') }], [r('1', 'x')])[1][0], /The row stays/);
  // deleted and added again with other values: it becomes the old row
  assert.deepEqual(plan([{ op: 'delete', before: r('1', 'a') }, { op: 'insert', after: r('1', 'b') }], [r('1', 'b')])[0], ["UPDATE t SET v = 'a' WHERE id = '1';"]);
  // another key
  assert.deepEqual(plan([up(r('1', 'a'), r('2', 'a'))], [r('2', 'a')])[0], ["UPDATE t SET id = '1' WHERE id = '2';"]);
  assert.match(plan([up(r('1', 'a'), r('2', 'a'))], [r('2', 'a'), r('1', 'z')])[1][0], /old key/);
  // added and deleted again: nothing is left to do
  assert.deepEqual(plan([{ op: 'insert', after: r('1', 'b') }, { op: 'delete', before: r('1', 'b') }], []), [[], []]);
});

for (const type of ['mysql', 'mariadb']) {
  test(`undo: ${type}`, { skip: !ports[type] && 'not in DB_TEST' }, async (t) => {
    const d = await open(t, type);
    if ((await d.query("SHOW GLOBAL VARIABLES LIKE 'log_bin'")).rows[0].Value !== 'ON') return t.skip('this server has no binary log');
    const db = `dbc_undo_${process.pid}`;
    const run = async (...list) => { for (const q of list) await d.query(q, db); };
    await d.query(`DROP DATABASE IF EXISTS ${db}`);
    await d.query(`CREATE DATABASE ${db} CHARACTER SET utf8mb4`);
    t.after(async () => { const x = await open(t, type); await x.query(`DROP DATABASE ${db}`); });
    await d.query("SET SESSION binlog_format = 'ROW'");
    let from;
    const mark = async () => { await new Promise((ok) => setTimeout(ok, 1100)); from = Number((await d.query('SELECT UNIX_TIMESTAMP() AS n')).rows[0].n) * 1000; };
    const look = async (table, more) => (await readBinlog(d, (f, on, s) => d.binlog(f, on, s), { db, table, from, to: Date.now() + 60_000, limit: 5000, ...more }, () => undefined)).changes;
    const undo = async (changes, overwrite = false) => { const p = await R.planUndo(d, db, false, changes, overwrite); if (p.steps.length) await R.undo(d, db, false, changes, overwrite, p, () => undefined); return p; };

    await t.test('every type of value comes back as it was', async () => {
      const types = {
        a: 'BIGINT UNSIGNED', k: 'VARBINARY(8)', ti: 'TINYINT', zf: 'INT(8) ZEROFILL', f: 'FLOAT', dd: 'DOUBLE', de: 'DECIMAL(30,10)', y: 'YEAR', da: 'DATE', tm: 'TIME(3)', dt: 'DATETIME(6)', ts: 'TIMESTAMP(2) NULL', b9: 'BIT(9)',
        en: "ENUM('a','it''s','ไทย')", se: "SET('x','y','z')", ch: 'CHAR(10)', vc: 'VARCHAR(300)', la: 'VARCHAR(20) CHARACTER SET latin1', th: 'VARCHAR(20) CHARACTER SET tis620', bn: 'BINARY(4)', tx: 'TEXT', bl: 'BLOB', js: 'JSON', pt: 'POINT',
      };
      await run(`CREATE TABLE v (${Object.entries(types).map(([n, y]) => `\`${n}\` ${y}`).join(', ')}, g INT GENERATED ALWAYS AS (ti + 1) STORED, PRIMARY KEY (a, k))`, "SET SESSION time_zone = '+07:00', SESSION sql_mode = ''");
      await run(
        "INSERT INTO v (a, k, ti, zf, f, dd, de, y, da, tm, dt, ts, b9, en, se, ch, vc, la, th, bn, tx, bl, js, pt) VALUES (18446744073709551615, x'00ff27', -128, 42, 16777217.3, -2.5e-10, -12345678901234567890.0123456789, 2024, '2024-02-29', '-00:00:01.250', '2024-01-02 03:04:05.000007', '2024-01-02 03:04:05.67', 257, 'it''s', 'x,z', 'ab', 'a\\\\b''c\\n\\\"; DROP TABLE v; --', 'é', 'กขค', x'0102', 'ไทย 🙂', x'00ff5c27', '{\"a\": [1, 2.5, null, \"x\\'y\"]}', POINT(1, 2))",
        `INSERT INTO v (a, k) VALUES (0, '')`, "INSERT INTO v (a, k, da, dt, ch, vc, tx, bl) VALUES (1, 'z', '0000-00-00', '0000-00-00 00:00:00', '', '', '', '')",
      );
      const all = async () => (await d.query(`SELECT *, HEX(k) hk, HEX(bl) hb, HEX(bn) hn, HEX(pt) hp, f + 0e0 AS ff FROM v ORDER BY a`, db)).rows;
      const was = await all();
      await mark();
      await run('DELETE FROM v');
      const p = await undo(await look('v'));
      assert.deepEqual([p.steps.length, p.skipped.length, (await all())], [3, 0, was]);
      await mark();
      await run("UPDATE v SET ti = 5, zf = 1, f = 1, dd = 1, de = 1, y = 2000, da = NULL, tm = '1:0:0', dt = now(), ts = now(), b9 = 1, en = 'a', se = 'y', ch = 'q', vc = 'q', la = 'q', th = 'q', bn = 'q', tx = 'q', bl = 'q', js = '1', pt = POINT(3, 4)");
      assert.equal((await undo(await look('v'))).steps.length, 3);
      assert.deepEqual(await all(), was);
      // nothing is left to do, and nothing counts as changed later
      assert.deepEqual((await R.planUndo(d, db, false, (await look('v')).slice(0, 3), false)).skipped.map((s) => s.why), Array(3).fill('The row already has the old values.'));
    });

    await t.test('a wrong UPDATE, later changes, tables that depend on each other', async () => {
      await run('CREATE TABLE p (id INT PRIMARY KEY, s VARCHAR(9))', 'CREATE TABLE c (id INT PRIMARY KEY, p INT, FOREIGN KEY (p) REFERENCES p (id))', 'CREATE TABLE n (v INT)');
      const rows = Array.from({ length: 450 }, (_, i) => `(${i}, 'old')`).join(',');
      await run(`INSERT INTO p VALUES ${rows}`, 'INSERT INTO c VALUES (1, 1), (2, 2)');
      await mark();
      await run("UPDATE p SET s = 'bad'", "UPDATE p SET s = 'later' WHERE id = 7", 'DELETE FROM c', 'DELETE FROM p WHERE id IN (1, 2)', 'INSERT INTO n VALUES (1)');
      const all = await look();
      assert.equal(all.filter(R.canUndo).length, 455); // a table with no key is left out
      const bad = all.filter((c) => c.table === 'p' && c.op === 'update' && c.after[1] === 'bad');
      const p = await undo(bad);
      assert.equal(p.steps.length, 447);
      assert.deepEqual(p.skipped.map((s) => [s.key.id, s.why.slice(0, 13)]).sort(), [['1', 'The row is no'], ['2', 'The row is no'], ['7', 'Changed later']]);
      const gone = all.filter((c) => c.op === 'delete');
      assert.deepEqual((await undo(gone)).steps.map((s) => s.table.split('`').at(-2)), ['p', 'p', 'c', 'c']);
      const count = async () => (await d.query("SELECT (SELECT COUNT(*) FROM p WHERE s = 'old') AS o, (SELECT COUNT(*) FROM p) AS n, (SELECT COUNT(*) FROM c) AS c", db)).rows[0];
      assert.deepEqual(Object.values(await count()).map(Number), [447, 450, 2]);
      // a list that is not up to date any more is refused, and then nothing is changed
      const seven = bad.filter((c) => c.after[0] === '7');
      const seen = await R.planUndo(d, db, false, seven, true);
      assert.match(seen.steps[0].sql, /SET `s` = 'old' WHERE `id` = 7;/);
      await run("UPDATE p SET s = 'again' WHERE id = 7");
      await assert.rejects(R.undo(d, db, false, seven, true, seen, () => undefined), R.Stale);
      assert.equal((await d.query('SELECT s FROM p WHERE id = 7', db)).rows[0].s, 'again');
      // one statement fails: everything is taken back
      await run('INSERT INTO c VALUES (9, 9)', 'DELETE FROM c WHERE id = 9', 'DELETE FROM p WHERE id = 9');
      const nine = (await look('c')).filter((c) => c.op === 'delete' && c.before[0] === '9');
      await assert.rejects(undo(nine), /foreign key/i);
      assert.deepEqual((await d.query('SELECT id FROM c ORDER BY id', db)).rows.map((x) => x.id), [1, 2]);
      const ro = await open(t, type, { id: 'ro', readOnly: true });
      const plan = await R.planUndo(ro, db, false, seven, true);
      assert.equal(plan.steps.length, 1);
      await assert.rejects(R.undo(ro, db, false, seven, true, plan, () => undefined), /read-only/);
    });

    await t.test('the page', async () => {
      const cfg = config(type);
      const scripts = [];
      load('historyView').openHistory({ open: async () => ({ cfg, driver: d }), changed() {}, production: () => false, script: async (...x) => void scripts.push(x[2]) }, cfg, db, 'p');
      const got = [];
      const p = ui.panel;
      p.webview.postMessage = async (m) => void got.push(JSON.parse(JSON.stringify(m)));
      const ask = async (m) => { got.length = 0; await p.send(m); return got; };
      await ask({ type: 'ready' });
      const list = (await ask({ type: 'search', id: 1, from, to: Date.now() + 60_000, find: 'again' }))[got.length - 1].changes;
      assert(list.length === 1 && list[0].can);
      const plan = (await ask({ type: 'plan', ids: [list[0].id, 'other'] }))[0];
      assert.deepEqual([plan.type, plan.changes, plan.total, plan.steps[0].values], ['plan', 1, 1, [{ name: 's', from: 'again', to: 'later' }]]);
      await ask({ type: 'script' });
      assert.match(scripts[0], /START TRANSACTION;\nUPDATE .*'later' WHERE `id` = 7;\nCOMMIT;/);
      ui.answer = undefined;
      assert.deepEqual((await ask({ type: 'undo' })).map((m) => m.type), ['ready']);
      ui.answer = 0;
      assert.deepEqual((await ask({ type: 'undo' })).map((m) => m.type), ['undone', 'ready']);
      assert.match(ui.last, /Undo 1 change\(s\)[\s\S]*1 row\(s\) get their old values/);
      assert.equal((await d.query('SELECT s FROM p WHERE id = 7', db)).rows[0].s, 'later');
      assert.equal((await ask({ type: 'plan', ids: [] }))[0].type, 'planError');
      p.dispose();
    });
  });
}

test('undo: postgres', { skip: !ports.postgres && 'not in DB_TEST' }, async (t) => {
  const d = await open(t, 'postgres');
  const db = 'dbc_undo';
  await d.query(`DROP DATABASE IF EXISTS ${db}`);
  await d.query(`CREATE DATABASE ${db}`);
  t.after(async () => { const x = await open(t, 'postgres'); await x.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`); });
  const q = (sql) => d.query(sql, db);
  let from = 0;
  const look = async (table) => (await P.readPgHistory(d, { db, from, to: Date.now() + 600_000, limit: 5000 }, table)).changes;
  const last = async () => (await q('SELECT COALESCE(MAX(id), 0)::int AS n FROM dbconnect_history.change')).rows[0].n;
  const undo = async (changes, overwrite = false) => { const p = await R.planUndo(d, db, true, changes, overwrite); if (p.steps.length) await R.undo(d, db, true, changes, overwrite, p, () => undefined); return p; };

  await t.test('every type of value comes back as it was', async () => {
    await q(`CREATE TYPE mood AS ENUM ('ok', 'it''s'); CREATE TYPE pair AS (a INT, b TEXT); CREATE DOMAIN tags AS TEXT[];
      CREATE TABLE "V'x" (id BIGINT GENERATED ALWAYS AS IDENTITY, u UUID, n NUMERIC(30,10), f REAL, dd FLOAT8, t TEXT, c CHAR(5), b BYTEA, j JSON, jb JSONB, ia INT[], ta TEXT[], p pair, m mood, ts TIMESTAMPTZ, tt TIMESTAMP, d DATE, i INTERVAL, r INT4RANGE, ip INET, o BOOLEAN, g INT GENERATED ALWAYS AS (length(t)) STORED, tg tags, secret TEXT, PRIMARY KEY (id, u))`);
    const T = `"public"."V'x"`;
    await d.runDdl(db, P.turnOnSql(T, ['secret']));
    await q(`INSERT INTO "V'x" (u, n, f, dd, t, c, b, j, jb, ia, ta, p, m, ts, tt, d, i, r, ip, o, tg, secret) VALUES
      (gen_random_uuid(), 1.5, 1.1, 1e300, E'a\\\\b''c\\n"; DROP', 'ab', '\\x00ff27', '{"b": 1,  "a": [null]}', '{"z": "ก"}', '{1,NULL,3}', ARRAY['x,y', 'q"r', NULL], ROW(1, 'a,b'), 'it''s', '2024-01-02 03:04:05.678901+07', '2024-01-02 03:04:05', '0044-03-15 BC', '1 year 2 days -03:00', '[1,5)', '10.0.0.1/8', true, ARRAY['k'], 'S'),
      (gen_random_uuid(), 'NaN', '-Infinity', 'NaN', '', '', '', 'null', 'null', '{}', '{}', NULL, 'ok', 'infinity', '-infinity', 'infinity', '0', 'empty', '::1', false, '{}', 'S'), (gen_random_uuid(), NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'S')`);
    const all = async (c = '*') => (await q(`SELECT ${c === '*' ? `(to_jsonb(x) - 'secret')` : c}::text AS r FROM "V'x" x ORDER BY id`)).rows.map((x) => x.r);
    const was = await all();
    const before = await last();
    await q(`SET TimeZone = 'Asia/Bangkok'; UPDATE "V'x" SET n = 0, f = 0, dd = 0, t = 'q', c = 'q', b = 'q', j = '0', jb = '0', ia = '{9}', ta = '{q}', p = NULL, m = NULL, ts = now(), tt = now(), d = now(), i = '1s', r = NULL, ip = NULL, o = NULL, tg = NULL, secret = 'later'; RESET TimeZone`);
    const p = await undo((await look(T)).filter((c) => +c.id > before));
    assert.deepEqual([p.steps.length, p.skipped, await all()], [3, [], was]);
    const then = await last();
    await q(`DELETE FROM "V'x"`);
    const back = await undo((await look(T)).filter((c) => +c.id > then));
    assert.deepEqual([back.steps.map((s) => s.missing), await all()], [[['secret'], ['secret'], ['secret']], was]);
  });

  await t.test('dependent tables, later changes, partitions, no key', async () => {
    await q(`CREATE TABLE p (id INT PRIMARY KEY, s TEXT); CREATE TABLE c (id INT PRIMARY KEY, p INT REFERENCES p ON DELETE CASCADE); CREATE TABLE n (v INT);
      CREATE TABLE r (id INT PRIMARY KEY, v TEXT) PARTITION BY RANGE (id); CREATE TABLE r1 PARTITION OF r FOR VALUES FROM (0) TO (10); CREATE TABLE r2 PARTITION OF r FOR VALUES FROM (10) TO (20)`);
    for (const x of ['p', 'c', 'n', 'r']) await d.runDdl(db, P.turnOnSql(x, []));
    await q("INSERT INTO p SELECT i, 'old' FROM generate_series(1, 450) i; INSERT INTO c VALUES (1, 1), (2, 2); INSERT INTO n VALUES (1); INSERT INTO r VALUES (1, 'a')");
    const start = await last();
    await q("UPDATE p SET s = 'bad'; UPDATE p SET s = 'later' WHERE id = 7; DELETE FROM p WHERE id < 3; UPDATE r SET id = 11; DELETE FROM n");
    const all = (await look()).filter((c) => +c.id > start);
    assert(!all.filter(R.canUndo).some((c) => c.table === 'n'));
    await undo(all.filter((c) => c.op === 'delete' && 'pc'.includes(c.table)));
    assert.deepEqual((await q('SELECT COUNT(*)::int AS c FROM c')).rows[0].c, 2);
    const bad = all.filter((c) => c.table === 'p' && c.op === 'update' && c.after[1] === 'bad');
    const p = await undo(bad);
    assert.deepEqual([p.steps.length, p.skipped.map((s) => s.key.id)], [449, ['7']]);
    // a tree in one table, deleted from the top
    await q('CREATE TABLE tree (id INT PRIMARY KEY, up INT REFERENCES tree ON DELETE CASCADE)');
    await d.runDdl(db, P.turnOnSql('tree', []));
    await q('INSERT INTO tree VALUES (1, NULL), (2, 1), (3, 2), (4, 1), (5, 4), (6, 6); DELETE FROM tree');
    assert.equal((await undo((await look('tree')).filter((c) => c.op === 'delete'))).steps.length, 6);
    assert.equal((await q('SELECT COUNT(*)::int AS n FROM tree')).rows[0].n, 6);
    await undo(all.filter((c) => /^r/.test(c.table)));
    assert.deepEqual((await q('SELECT id, v FROM r')).rows, [{ id: 1, v: 'a' }]);
    const seven = bad.filter((c) => c.after[0] === '7');
    const seen = await R.planUndo(d, db, true, seven, true);
    await q("UPDATE p SET s = 'again' WHERE id = 7");
    await assert.rejects(R.undo(d, db, true, seven, true, seen, () => undefined), R.Stale);
    // undoing is recorded too, so it can be undone
    const mid = await last();
    await undo(seven, true);
    const own = (await look()).filter((c) => +c.id > mid);
    assert.deepEqual(own.map((c) => [c.op, c.before[1], c.after[1]]), [['update', 'again', 'old']]);
    await undo(own);
    assert.equal((await q('SELECT s FROM p WHERE id = 7')).rows[0].s, 'again');
    const ro = await open(t, 'postgres', { id: 'ro', readOnly: true });
    await assert.rejects(R.undo(ro, db, true, seven, true, await R.planUndo(ro, db, true, seven, true), () => undefined), /read-only/);
    await q('ALTER TABLE p RENAME s TO s2');
    await assert.rejects(R.planUndo(d, db, true, seven, true), /"s" of p is gone/);
    await q('DROP TABLE p CASCADE');
    await assert.rejects(R.planUndo(d, db, true, seven, true), /does not exist any more/);
  });
});
