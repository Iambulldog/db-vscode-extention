// Checks with real databases: DB_TEST="mysql=3306 postgres=5432" DB_TEST_PASSWORD=… npm test
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, after } = require('node:test');
const { ui, ports, config, load } = require('./helper');
const { createDriver } = load('drivers');
const V = load('transferView');
const J = load('transferJson');
const { splitAt } = load('extension');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dbc-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const refused = (p, what) => assert.rejects(p, /read-only/i, what);
async function open(t, type, more) {
  const d = createDriver(config(type, more));
  await d.connect();
  t.after(() => d.close());
  return d;
}

const SQL = {
  mysql: {
    db: 'dbc_test', fresh: ['DROP DATABASE IF EXISTS dbc_test', 'CREATE DATABASE dbc_test', 'DROP DATABASE IF EXISTS dbc_copy', 'CREATE DATABASE dbc_copy'],
    table: 'CREATE TABLE t (id INT PRIMARY KEY, name VARCHAR(50), big BIGINT, price DECIMAL(10,2), raw_ BLOB, at_ DATETIME(6))',
    row: "INSERT INTO t VALUES (1, 'it''s ไทย', 9007199254740993, 1.10, x'00ff', '2024-01-02 03:04:05.678901'), (2, NULL, -1, 0, NULL, NULL), (3, 'c', 3, 3, NULL, NULL)",
    sneaky: ['CREATE FUNCTION bad() RETURNS INT DETERMINISTIC MODIFIES SQL DATA BEGIN DELETE FROM t; RETURN 1; END', 'SELECT bad()'],
    sleep: 'SELECT SLEEP(30)',
    sum: "SELECT MD5(GROUP_CONCAT(id, COALESCE(name,'-'), big, price, COALESCE(HEX(raw_),'-'), COALESCE(at_,'-') ORDER BY id)) AS s FROM t",
  },
  postgres: {
    db: 'dbc_test', fresh: ['DROP DATABASE IF EXISTS dbc_test WITH (FORCE)', 'CREATE DATABASE dbc_test', 'DROP DATABASE IF EXISTS dbc_copy WITH (FORCE)', 'CREATE DATABASE dbc_copy'],
    table: 'CREATE TABLE t (id INT PRIMARY KEY, name VARCHAR(50), big BIGINT, price DECIMAL(10,2), raw_ BYTEA, at_ TIMESTAMPTZ, j JSONB, a TEXT[])',
    row: "INSERT INTO t VALUES (1, 'it''s ไทย', 9007199254740993, 1.10, '\\x00ff', '2024-01-02 03:04:05.678901+07', '{\"a\":[1]}', '{x,NULL,\"y,z\"}'), (2, NULL, -1, 0, NULL, NULL, NULL, NULL), (3, 'c', 3, 3, NULL, NULL, NULL, NULL)",
    sneaky: ['CREATE FUNCTION bad() RETURNS INT LANGUAGE sql AS $$ DELETE FROM t; SELECT 1 $$', 'SELECT bad()'],
    sleep: 'SELECT pg_sleep(30)',
    sum: 'SELECT md5(string_agg(t::text, chr(10) ORDER BY id)) AS s FROM t',
  },
  sqlserver: {
    db: 'dbc_test', fresh: ["IF DB_ID('dbc_test') IS NOT NULL DROP DATABASE dbc_test", 'CREATE DATABASE dbc_test', "IF DB_ID('dbc_copy') IS NOT NULL DROP DATABASE dbc_copy", 'CREATE DATABASE dbc_copy'],
    table: 'CREATE TABLE t (id INT PRIMARY KEY, name NVARCHAR(50), big BIGINT, price DECIMAL(10,2), raw_ VARBINARY(20), at_ DATETIME2(7))',
    row: "INSERT INTO t VALUES (1, N'it''s ไทย', 9007199254740993, 1.10, 0x00ff, '2024-01-02 03:04:05.6789012'), (2, NULL, -1, 0, NULL, NULL), (3, 'c', 3, 3, NULL, NULL)",
    sleep: "WAITFOR DELAY '00:00:30'",
    sum: "SELECT CONVERT(varchar(64), HASHBYTES('SHA2_256', (SELECT * FROM t ORDER BY id FOR JSON PATH)), 2) AS s",
  },
  oracle: {
    db: 'SYSTEM', fresh: ['BEGIN EXECUTE IMMEDIATE \'DROP TABLE t\'; EXCEPTION WHEN OTHERS THEN NULL; END;'],
    table: 'CREATE TABLE t (id NUMBER PRIMARY KEY, name VARCHAR2(50))',
    row: "INSERT INTO t SELECT 1, 'it''s' FROM dual UNION ALL SELECT 2, NULL FROM dual UNION ALL SELECT 3, 'c' FROM dual",
    sleep: 'SELECT COUNT(*) FROM all_objects a, all_objects b, all_objects c',
  },
};
SQL.mariadb = SQL.mysql;

for (const type of ['mysql', 'mariadb', 'postgres', 'sqlserver', 'oracle']) {
  test(type, { skip: !ports[type] && 'not in DB_TEST' }, async (t) => {
    const s = SQL[type];
    const d = await open(t, type);
    const low = (rows) => rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k.toLowerCase(), v])));
    const ask = async (q, db = s.db) => low((await d.query(q, db)).rows);
    const T = type === 'oracle' ? 'T' : 't';
    const [ID, NAME] = type === 'oracle' ? ['ID', 'NAME'] : ['id', 'name'];
    const count = async (db) => Number((await ask('SELECT COUNT(*) AS n FROM t', db))[0].n);
    console.log(`${type}: ${(await d.version()).split('\n')[0]}`);
    for (const q of s.fresh) await d.query(q);
    await d.query(s.table, s.db);
    await d.query(s.row, s.db);
    const table = (await d.tables(s.db)).find((x) => d.displayName(x).split('.').pop() === T);

    await t.test('lists and edits', async () => {
      assert(table);
      const cols = (await d.columns(s.db, table)).map((c) => c.name);
      assert.deepEqual(cols.slice(0, 2), [ID, NAME]);
      assert.deepEqual((await d.editInfo(s.db, table)).keys, [ID]);
      await d.updateRows(s.db, table, [{ key: { [ID]: 2 }, changes: { [NAME]: "x'; DROP" } }]);
      assert.equal((await ask('SELECT name FROM t WHERE id = 2'))[0].name, "x'; DROP");
      // all or nothing
      await assert.rejects(d.updateRows(s.db, table, [{ key: { [ID]: 2 }, changes: { [NAME]: 'half' } }, { key: { [ID]: 99 }, changes: { [NAME]: 'none' } }]));
      assert.equal((await ask('SELECT name FROM t WHERE id = 2'))[0].name, "x'; DROP");
      if (d.deleteRows) await d.deleteRows(s.db, table, [{ [ID]: 3 }]);
      else await d.query('DELETE FROM t WHERE id = 3', s.db);
      assert.equal(await count(), 2);
    });

    await t.test('read-only refuses every way to write', async (t2) => {
      const ro = await open(t2, type, { readOnly: true });
      // Oracle refuses a read-only view of a table that was made only seconds ago (ORA-01466)
      const first = async (until) => ro.query('SELECT COUNT(*) AS n FROM t', s.db).catch(async (e) => {
        if (!/ORA-01466/.test(e.message) || Date.now() > until) throw e;
        await wait(250);
        return first(until);
      });
      assert.equal(Number(low((await first(Date.now() + 20000)).rows)[0].n), 2);
      assert((await ro.query(ro.previewQuery(table, 10, s.db), s.db)).rows.length === 2);
      for (const q of ['DELETE FROM t', 'UPDATE t SET id = 9', 'DROP TABLE t', 'TRUNCATE TABLE t', 'INSERT INTO t (id) VALUES (7)', 'CREATE TABLE u (a INT)', '/* x */ DELETE FROM t']) await refused(ro.query(q, s.db), q);
      await assert.rejects(ro.query('COMMIT', s.db));
      if (type !== 'oracle') await assert.rejects(ro.query('SELECT 1; DELETE FROM t', s.db));
      await refused(ro.updateRows(s.db, table, [{ key: { [ID]: 1 }, changes: { [NAME]: 'x' } }]));
      await refused(ro.updateRow(s.db, table, { [ID]: 1 }, { [NAME]: 'x' }));
      if (ro.deleteRows) await refused(ro.deleteRows(s.db, table, [{ [ID]: 1 }]));
      if (ro.runDdl) await refused(ro.runDdl(s.db, 'DROP TABLE t'));
      assert.match((await ro.editInfo(s.db, table)).reason, /read-only/);
      if (ro.transfer) {
        const w = await ro.transfer(s.db);
        await refused((async () => w.beginWrite())());
        await refused((async () => w.script([], true, () => {}))());
        await w.close();
      }
      if (s.sneaky) {
        // looks like reading, so only the server can refuse it
        if (type !== 'postgres') await d.query('SET GLOBAL log_bin_trust_function_creators = 1');
        await d.query(s.sneaky[0], s.db);
        await assert.rejects(ro.query(s.sneaky[1], s.db), /read.only/i);
        await d.query('DROP FUNCTION bad' + (type === 'postgres' ? '()' : ''), s.db);
      }
      assert.equal(await count(), 2);
      assert.equal((await ro.query('SELECT COUNT(*) AS n FROM t', s.db)).rows.length, 1);
    });

    await t.test('stop', async () => {
      const run = { stopped: false }, next = { stopped: false };
      const t0 = Date.now();
      const slow = d.query(s.sleep, s.db, { run }).then((r) => r, (e) => e);
      const queued = d.query(type === 'oracle' ? 'SELECT 2 FROM dual' : 'SELECT 2', s.db, { run: next }).then(() => 'ran', (e) => e.message);
      await wait(700);
      await d.cancel(next);
      await d.cancel(run);
      await slow;
      assert(Date.now() - t0 < 8000, `took ${Date.now() - t0} ms`);
      assert.match(await queued, /Stopped/);
      assert.equal(await count(), 2); // the connection still works
      await d.cancel(run); // too late: must not hit the next statement
      assert.equal(await count(), 2);
    });

    if (s.sum) await t.test('export and import give the same data', async () => {
      const c = config(type);
      const split = (text, f) => splitAt(text, type, f);
      const want = (await ask(s.sum))[0].s;
      ui.picks = ['Structure and data'];
      ui.save = ui.open = path.join(tmp, `${type}.sql`);
      await V.exportDatabase(d, s.db);
      assert.match(ui.last, /^INFO/);
      await V.importSql(c, d, 'dbc_copy', split);
      assert.match(ui.last, /^INFO/);
      assert.equal((await ask(s.sum, 'dbc_copy'))[0].s, want);
      for (const [format, ext] of [['CSV', 'csv'], ['JSON', 'json']]) {
        await d.query('DELETE FROM t', 'dbc_copy');
        ui.picks = [format];
        ui.save = ui.open = path.join(tmp, `${type}.${ext}`);
        await V.exportTable({ cfg: c, driver: d, db: s.db, table });
        assert.match(ui.last, /^INFO/);
        ui.picks = ['Stop'];
        await V.importTable(c, d, 'dbc_copy', table);
        assert.match(ui.last, /^INFO/);
        assert.equal((await ask(s.sum, 'dbc_copy'))[0].s, want, format);
      }
      // a failed import changes nothing
      ui.picks = ['Stop'];
      await V.importTable(c, d, 'dbc_copy', table);
      assert.match(ui.last, /^ERR/);
      assert.equal(await count('dbc_copy'), 2);
    });
  });
}

test('mongodb', { skip: !ports.mongodb && 'not in DB_TEST' }, async (t) => {
  const d = await open(t, 'mongodb');
  const raw = await d.mongoDb('dbc_test');
  await raw.dropDatabase();
  await raw.collection('t').insertMany([{ _id: 1, n: 1 }, { _id: 2, n: 2 }]);
  await t.test('read-only', async (t2) => {
    const ro = await open(t2, 'mongodb', { readOnly: true });
    assert.equal((await ro.query('db.t.find({})', 'dbc_test')).rows.length, 2);
    for (const q of ['db.t.deleteMany({})', 'db.t.insertOne({a:1})', 'db.t.updateOne({},{$set:{a:1}})', 'db.t.aggregate([{$out:"u"}])', '{"drop":"t"}']) await refused(ro.query(q, 'dbc_test'), q);
    await refused(ro.updateRows('dbc_test', 't', [{ key: { _id: 1 }, changes: { n: 5 } }]));
    const db = await ro.mongoDb('dbc_test');
    assert.equal(await db.collection('t').countDocuments(), 2);
    for (const f of [() => db.collection('t').insertOne({}), () => db.collection('t').drop(), () => db.dropDatabase(), () => db.createCollection('x'), () => db.command({ drop: 't' }), () => db.collection('t').aggregate([{ $merge: 'x' }]), () => db.collection('t').createIndex({ n: 1 })]) await refused((async () => f())(), String(f));
    assert.equal(await raw.collection('t').countDocuments(), 2);
  });
  await t.test('stop', async () => {
    const run = { stopped: false };
    const t0 = Date.now();
    const slow = d.query('db.t.find({"$where":"sleep(15000) || true"})', 'dbc_test', { run }).then(() => 'ran', (e) => e.message);
    await wait(500);
    await d.cancel(run);
    assert.notEqual(await slow, 'ran');
    assert(Date.now() - t0 < 5000);
    assert.equal((await d.query('db.t.find({})', 'dbc_test')).rows.length, 2);
  });
  await t.test('export and import', async () => {
    const copy = await d.mongoDb('dbc_copy');
    await copy.dropDatabase();
    ui.save = ui.open = path.join(tmp, 'm.json');
    await J.exportMongo(async () => raw, 'dbc_test');
    await J.importMongo(async () => copy, 'dbc_copy', 'm');
    assert.equal((await copy.command({ dbHash: 1 })).collections.t, (await raw.command({ dbHash: 1 })).collections.t);
  });
});

test('redis', { skip: !ports.redis && 'not in DB_TEST' }, async (t) => {
  const d = await open(t, 'redis');
  const s = await d.redisSession('0');
  t.after(() => s.close());
  await s.raw(['FLUSHALL']);
  await s.raw(['SET', 'a:1', 'ไทย']);
  await t.test('read-only', async (t2) => {
    const ro = await open(t2, 'redis', { readOnly: true });
    assert.equal((await ro.query('GET a:1', '0')).rows[0].result, 'ไทย');
    for (const q of ['SET a:1 x', 'DEL a:1', 'FLUSHALL', 'EVAL "return 1" 0', 'CONFIG SET maxmemory 1']) await refused(ro.query(q, '0'), q);
    const r = await ro.redisSession('0');
    assert.equal(String(await r.raw(['GET', 'a:1'])), 'ไทย');
    await refused(r.raw(['DEL', 'a:1']));
    await refused(r.send(['SET', 'a:1', 'x']));
    await r.close();
  });
  await t.test('stop', async () => {
    const run = { stopped: false };
    const t0 = Date.now();
    const slow = d.query('BLPOP none 20', '0', { run }).then(() => 'ran', (e) => e.message);
    await wait(300);
    await d.cancel(run);
    assert.notEqual(await slow, 'ran');
    assert(Date.now() - t0 < 5000);
  });
});
