// Tables open while a query runs, sessions can be stopped, and foreign keys lead to their rows.
const assert = require('node:assert');
const { test } = require('node:test');
const { ports, config, load } = require('./helper');
const { DriverPool, createDriver } = load('drivers');
const { listProcesses, endProcess } = load('processes');
const { foreignKeys, followSql } = load('foreignKeys');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, what) => {
  // MySQL renews its list of transactions only when it was not read for 0.1 s
  for (const end = Date.now() + 10000; Date.now() < end; await wait(300)) { const r = await f(); if (r) return r; }
  throw new Error(`timeout: ${what}`);
};
const within = (ms, p, what) => Promise.race([p, wait(ms).then(() => { throw new Error(`${what}: no answer within ${ms} ms`); })]);

const KINDS = {
  mysql: { sleep: 'SELECT SLEEP(40)', begin: 'START TRANSACTION', drop: 'DROP DATABASE IF EXISTS dbc_busy' },
  postgres: { sleep: 'SELECT pg_sleep(40)', begin: 'BEGIN', drop: 'DROP DATABASE IF EXISTS dbc_busy WITH (FORCE)' },
  sqlserver: { sleep: "WAITFOR DELAY '00:00:40'", begin: 'BEGIN TRANSACTION', drop: "IF DB_ID('dbc_busy') IS NOT NULL BEGIN ALTER DATABASE dbc_busy SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE dbc_busy END" },
};
KINDS.mariadb = KINDS.mysql;

for (const type of ['mysql', 'mariadb', 'postgres', 'sqlserver']) {
  test(`busy server: ${type}`, { skip: !ports[type] && 'not in DB_TEST' }, async (t) => {
    const s = KINDS[type], db = 'dbc_busy';
    const cfg = config(type);
    const pool = new DriverPool();
    const other = createDriver(cfg);
    await other.connect();
    t.after(async () => { await other.close(); await pool.closeAll(); });
    const main = await pool.get(cfg);
    await main.query(s.drop);
    await main.query(`CREATE DATABASE ${db}`);
    const my = type === 'mysql' || type === 'mariadb';
    await main.query('CREATE TABLE parent (a BIGINT, b VARCHAR(20), note VARCHAR(20), PRIMARY KEY (a, b))', db);
    await main.query('CREATE TABLE child (id INT PRIMARY KEY, pa BIGINT, pb VARCHAR(20), up INT, CONSTRAINT to_parent FOREIGN KEY (pa, pb) REFERENCES parent (a, b), CONSTRAINT to_self FOREIGN KEY (up) REFERENCES child (id))', db);
    await main.query("INSERT INTO parent VALUES (9007199254740993, 'it''s', 'right'), (9007199254740992, 'it''s', 'wrong')", db);
    await main.query("INSERT INTO child VALUES (1, 9007199254740993, 'it''s', NULL)", db);
    await main.query('INSERT INTO child VALUES (2, NULL, NULL, 1)', db);
    const list = async () => (await listProcesses(await pool.browse(cfg, true), type)).list;
    const child = (await main.tables(db)).find((x) => /child$/.test(x));

    await t.test('foreign keys lead to the row', async () => {
      const keys = await foreignKeys(main, type, db, child);
      assert.deepEqual(keys.map((k) => [k.name, k.columns.join(), k.target.join()]).sort(), [['to_parent', 'pa,pb', 'a,b'], ['to_self', 'up', 'id']]);
      const types = new Map((await main.columns(db, child)).map((c) => [c.name, c.type]));
      const rows = (await main.query(main.previewQuery(child, 10, db), db)).rows;
      const go = async (name, row) => (await main.query(followSql(main, type, keys.find((k) => k.name === name), row, types, 10), db)).rows;
      assert.deepEqual((await go('to_parent', rows[0])).map((r) => r.note), ['right']);
      assert.deepEqual((await go('to_self', rows[1])).map((r) => r.id), [1]);
    });

    await t.test('reading does not wait for running queries', async () => {
      const runs = [];
      for (let i = 0; i < 3; i++) {
        const d = await within(8000, pool.browse(cfg), 'connection');
        const run = { stopped: false };
        runs.push({ d, run, done: d.query(s.sleep, db, { run }).then(() => 'ran', (e) => e.message) });
      }
      assert.equal(new Set(runs.map((r) => r.d)).size, 3);
      assert.equal(runs[0].d, main);
      const free = await pool.browse(cfg);
      assert.equal((await within(5000, free.query(free.previewQuery(child, 10, db), db, { run: { stopped: false } }), 'table')).rows.length, 2);
      await within(5000, free.updateRows(db, child, [{ key: { id: 2 }, changes: { up: 2 } }]), 'save');
      // the sidebar gives up on its connection: the queries go on
      await pool.drop(cfg.id);
      assert.equal(await pool.get(cfg), main);
      await until(async () => (await list()).filter((p) => !p.idle && /SLEEP|DELAY/i.test(p.sql)).length >= 3, 'three sleeping sessions');
      for (const r of runs) await r.d.cancel(r.run);
      await within(8000, Promise.all(runs.map((r) => r.done)), 'stop');
      assert.equal(await pool.browse(cfg), main);
    });

    await t.test('sessions: who blocks whom, stop and end', async () => {
      const upd = "UPDATE child SET up = 1 WHERE id = 2";
      await main.query(s.begin, db);
      await main.query(upd, db);
      const blocked = other.query(upd, db).then(() => 'ran', (e) => e.message);
      const wants = await until(async () => (await list()).find((p) => p.waitsFor.length), 'a waiting session');
      const holder = (await list()).find((p) => p.id === wants.waitsFor[0]);
      assert(holder && holder.idle && holder.transaction !== undefined, JSON.stringify(holder));
      assert.match(wants.sql, /UPDATE\s/i);
      assert.equal(wants.database, db);
      const apart = await pool.browse(cfg, true);
      if (type !== 'sqlserver') {
        await assert.rejects(endProcess(apart, type, { ...wants, sql: 'something else', run: 'x' }, 'stop'), /already finished/);
        await endProcess(apart, type, wants, 'stop');
        assert.notEqual(await within(8000, blocked, 'stopped'), 'ran');
        assert.equal((await other.query('SELECT 1 AS one')).rows.length, 1); // only the query ended
        await assert.rejects(endProcess(apart, type, wants, 'stop'), /already/);
      }
      await assert.rejects(endProcess(apart, type, { ...holder, session: 'someone else' }, 'end'), /already ended/);
      const again = type === 'sqlserver' ? blocked : other.query(upd, db).then(() => 'ran', (e) => e.message);
      await endProcess(apart, type, (await list()).find((p) => p.id === holder.id), 'end');
      assert.equal(await within(8000, again, 'released'), 'ran');
      await until(async () => !(await list()).some((p) => p.id === holder.id && p.session === holder.session), 'the session is gone');
    });
    if (type === 'sqlserver') await t.test('the list works while others log in', async () => {
      // a session that has run nothing yet has times in the year 1900
      let stop = false;
      const others = [...Array(6)].map(async () => {
        while (!stop) {
          const c = createDriver(cfg);
          await c.connect();
          await c.close();
        }
      });
      try {
        for (const end = Date.now() + 1500; Date.now() < end;) await list();
      } finally {
        stop = true;
        await Promise.all(others);
      }
    });
    if (my) await t.test('an ALTER waits for an open transaction', async () => {
      const a = createDriver(cfg);
      await a.connect();
      await a.query('START TRANSACTION', db);
      await a.query('SELECT * FROM child', db);
      const alter = other.query('ALTER TABLE child ADD COLUMN z INT', db);
      try {
        // it is in the list a moment before it waits
        await until(async () => (await list()).find((x) => /ALTER/.test(x.sql) && (type === 'mysql' ? x.waitsFor.length === 1 : /metadata lock/i.test(x.state))), 'ALTER that waits');
      } finally {
        await a.close(); // or the ALTER waits for a day
      }
      await within(8000, alter, 'ALTER');
    });
    await (await pool.get(cfg)).query(s.drop); // the first connection was ended above: it is replaced
  });
}
