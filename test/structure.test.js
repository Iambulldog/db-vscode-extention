// Plans of queries, the table form, comparing two databases, and the file with connections.
const assert = require('node:assert');
const { test } = require('node:test');
const { ui, ports, config, load } = require('./helper');
const X = load('explain'), S = load('connectionShare'), T = load('tableModel'), P = load('pgTable'), C = load('compare');
const { createDriver } = load('drivers');
const { joinName } = load('names');
const { openTableEditor } = load('structureView');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, what) => { for (const end = Date.now() + 15000; Date.now() < end; await wait(20)) { const r = await f(); if (r) return r; } throw new Error(`timeout: ${what}`); };

test('explain: what has a plan, and what may be run to measure it', () => {
  for (const q of ['SELECT 1', '(select 1) union (select 2)', 'with a as (select 1) select * from a', 'update t set a=1', '-- x\nselect 1']) assert.equal(X.noPlan('postgres', q), undefined, q);
  for (const q of ['EXPLAIN ANALYZE DELETE FROM t', 'DROP TABLE t', 'CALL p()', '']) assert(X.noPlan('mysql', q), q);
  assert.match(X.noPlan('sqlserver', 'SELECT 1'), /MySQL, MariaDB and PostgreSQL/);
  for (const q of ['SELECT * FROM t', 'WITH a AS (SELECT 1) SELECT * FROM a']) assert(X.canMeasure('postgres', q), q);
  for (const q of ['DELETE FROM t', 'INSERT INTO t VALUES (1)', 'WITH a AS (DELETE FROM t RETURNING *) SELECT * FROM a', 'SELECT 1; DELETE FROM t']) assert(!X.canMeasure('postgres', q), q);
  const my = X.readMy([{ id: 1, select_type: 'SIMPLE', table: 't', type: 'ALL', possible_keys: null, key: null, rows: 5000, filtered: 10, Extra: 'Using where; Using filesort' }]);
  assert.deepEqual(my.steps[0].bad, ['No index fits', 'Sorts the rows (Using filesort)']);
  const tree = X.readTree('-> Filter: (t.a = 1)  (cost=1.25 rows=1) (actual time=0.02..5.5 rows=3 loops=2)\n    -> Table scan on t  (cost=1.25e+3 rows=5000) (actual time=0.01..4 rows=5000 loops=1)\n');
  assert.deepEqual(tree.steps.map((s) => [s.depth, s.what, s.on, s.rows, s.actual, s.ms]), [[0, 'Filter: (t.a = 1)', undefined, 1, 6, 11], [1, 'Table scan on t', 't', 5000, 5000, 4]]);
  assert.deepEqual(tree.steps[1].bad, ['Reads the whole table']);
});

test('the file with connections holds no password, and takes over only what it knows', () => {
  const home = require('os').homedir();
  const c = { ...config('postgres'), port: 5432, password: 'geheim', group: 'Team', readOnly: true, newSecret: 'geheim', ssh: { enabled: true, host: 'jump', port: 22, username: 'u', authMethod: 'key', password: 'geheim', passphrase: 'geheim', privateKeyPath: `${home}/.ssh/id` } };
  const text = S.writeConnections([c]);
  assert(!text.includes('geheim')); assert(!text.includes(home));
  const { list: [r], skipped } = S.readConnections('\uFEFF' + text);
  assert.equal(skipped, 0); assert.notEqual(r.id, c.id); assert.equal(r.ssh.privateKeyPath, '~/.ssh/id'); assert.equal(r.group, 'Team'); assert.equal(r.readOnly, true); assert(S.sameConnection(c, r));
  const file = (x) => JSON.stringify({ kind: 'db-connect-connections', version: 1, connections: [x] });
  const ok = { name: 'a', type: 'mysql', host: 'h' };
  assert.equal(S.readConnections(file({ ...ok, password: 'p', port: 'x' })).list[0].port, 3306);
  assert(!('password' in S.readConnections(file({ ...ok, password: 'p' })).list[0]));
  for (const x of [null, 1, {}, { ...ok, type: 'constructor' }, { ...ok, host: 'a\nb' }, { ...ok, host: '' }, { ...ok, name: ' ' }, { ...ok, ssh: { enabled: true, host: '-oProxyCommand=x' } }, { ...ok, ssh: { enabled: true } }]) assert.equal(S.readConnections(file(x)).skipped, 1, JSON.stringify(x));
  for (const x of ['x', 'null', '{}', '[]', '{"kind":"db-connect-connections","version":2,"connections":[]}']) assert.throws(() => S.readConnections(x), undefined, x);
});

const col = (o) => ({ name: 'n', type: 'integer', pk: false, nn: false, uq: false, unsigned: false, zerofill: false, ai: false, generated: '', def: '', charset: '', collation: '', comment: '', invisible: false, ...o });
test('the form refuses text that is more than one value', () => {
  const was = { model: { name: 't', engine: '', charset: '', collation: '', comment: '', columns: [{ ...col({ name: 'id' }), orig: 'id' }], items: [] }, pk: [], pkPrefix: false, unique: {}, indexNames: [], schema: 'public', ddl: '' };
  const go = (c, items) => P.buildPgAlter(was, T.readModel({ ...was.model, columns: [...was.model.columns, ...(c ? [col(c)] : [])], items }));
  for (const type of ['varchar(45)', 'numeric(10, 2)', 'timestamp with time zone', 'timestamp(3) with time zone', 'integer[]', 'public."My Type"', 'double precision']) assert.match(go({ type }).sql, /ADD COLUMN "n"/, type);
  for (const type of ['int, DROP COLUMN id', 'int; DROP TABLE t', 'int -- x', 'int DEFAULT 1)', "int'x'"]) assert.throws(() => go({ type }), /data type/, type);
  for (const def of ['1, DROP COLUMN id', '1; DROP TABLE t', '1 -- x', '(1', "'a", '1 /* x']) assert.throws(() => go({ def }), /default/, def);
  assert.match(go({ type: 'text', def: "it's" }).sql, /DEFAULT 'it''s'/);
  assert.match(go({ type: 'timestamptz', def: 'now()' }).sql, /DEFAULT now\(\)/);
  for (const i of [{ kind: 'index', name: '', columns: [] }, { kind: 'index', name: '', columns: ['nope'] }, { kind: 'fk', name: '', columns: ['id'], ref: 'x', refColumns: [] }, { kind: 'fk', name: '', columns: ['id'], ref: 'x', refColumns: ['a'], onDelete: 'CASCADE, DROP' }, { kind: 'check', name: 'x', columns: ['id'] }]) assert.throws(() => go(undefined, [i]), undefined, JSON.stringify(i));
  // a definition never comes from the page
  assert.equal(T.readModel({ ...was.model, items: [{ kind: 'index', name: 'a', columns: ['id'], def: 'x; DROP' }] }).items[0].def, undefined);
});

test('MySQL: indexes, foreign keys and checks from the text of the server', () => {
  const table = (name, body, columns) => T.parseTable(`CREATE TABLE \`${name}\` (\n${body}\n) ENGINE=InnoDB AUTO_INCREMENT=9 DEFAULT CHARSET=utf8mb4`, columns.map((n) => ({ name: n, charset: '', collation: '', comment: '' })), { name, engine: 'InnoDB', charset: 'utf8mb4', collation: 'x', comment: '' });
  const a = table('t', "  `id` int NOT NULL,\n  `b` int DEFAULT NULL,\n  PRIMARY KEY (`id`),\n  UNIQUE KEY `one` (`b`),\n  KEY `two` (`b`,`id`),\n  CONSTRAINT `to_p` FOREIGN KEY (`b`) REFERENCES `p` (`id`) ON DELETE CASCADE,\n  CONSTRAINT `pos` CHECK ((`id` > 0))", ['id', 'b']);
  assert.deepEqual(a.model.items.map((i) => [i.name, i.kind]), [['two', 'index'], ['to_p', 'fk'], ['pos', 'check']]);
  assert.equal(T.buildAlter('d', a, T.readModel(structuredClone({ ...a.model, items: a.model.items.map((i) => ({ orig: i.orig })) }))).sql, undefined);
  const { sql } = T.buildAlter('d', a, T.readModel({ ...a.model, items: [{ kind: 'unique', name: '', columns: ['id', 'b'] }] }));
  assert(sql.indexOf('DROP FOREIGN KEY `to_p`') < sql.indexOf('DROP INDEX `two`')); assert.match(sql, /DROP CONSTRAINT `pos`/); assert.match(sql, /ADD UNIQUE INDEX `uq_t_id_b` \(`id`, `b`\)/);
  // an older server writes int(11), which is the same
  const b = table('t', '  `id` int(11) NOT NULL,\n  `b` int(11) DEFAULT NULL,\n  PRIMARY KEY (`id`),\n  UNIQUE KEY `one` (`b`),\n  KEY `two` (`b`)', ['id', 'b']);
  const [d] = C.compareTables('mysql', 'd', new Map([['t', a]]), new Map([['t', b]]));
  assert.equal(d.lines.length, 3, d.lines.join('\n')); assert.match(d.sql.join(), /DROP INDEX `two`.*ADD KEY `two` \(`b`,`id`\)/s); assert.deepEqual(d.risky, []);
  const [m] = C.compareTables('mysql', 'd', new Map([['t', a]]), new Map());
  assert.equal(m.state, 'missing'); assert.doesNotMatch(m.sql[0], /AUTO_INCREMENT=/); assert.match(m.sql[0], /^CREATE TABLE `d`\.`t`/);
});

const DB = {
  postgres: {
    a: `CREATE SCHEMA other; CREATE TYPE mood AS ENUM ('ok', 'bad');
      CREATE TABLE people (id serial PRIMARY KEY, name varchar(50) NOT NULL DEFAULT 'x', mail text UNIQUE, born date, feel mood DEFAULT 'ok', score numeric(10,2) CHECK (score >= 0), up text GENERATED ALWAYS AS (upper(name)) STORED);
      COMMENT ON TABLE people IS 'it''s people'; COMMENT ON COLUMN people.name IS 'first \\ last';
      CREATE INDEX by_born ON people (born DESC, name); CREATE INDEX part ON people (mail) WHERE born IS NOT NULL;
      CREATE TABLE other.pets (id bigint GENERATED BY DEFAULT AS IDENTITY, kind text, owner int, PRIMARY KEY (kind, id), CONSTRAINT owned FOREIGN KEY (owner) REFERENCES people (id) ON DELETE CASCADE);
      CREATE TABLE "Od""d" ("a b" int, CONSTRAINT two UNIQUE ("a b")); CREATE TABLE same (id int PRIMARY KEY);
      CREATE TABLE parts (d date NOT NULL, v int) PARTITION BY RANGE (d); CREATE TABLE parts_1 PARTITION OF parts FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')`,
    b: `CREATE TYPE mood AS ENUM ('ok', 'bad'); CREATE TABLE same (id int PRIMARY KEY);
      CREATE TABLE people (id serial PRIMARY KEY, name varchar(20), born text, old int, feel mood); CREATE INDEX by_born ON people (born); INSERT INTO people (name, born, old) VALUES ('Ann', '2001-02-03', 7);
      CREATE TABLE extra (id int)`,
    create: ['DROP DATABASE IF EXISTS # WITH (FORCE)', 'CREATE DATABASE #'],
  },
  mysql: {
    a: `CREATE TABLE people (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(50) NOT NULL DEFAULT 'x', mail VARCHAR(90) UNIQUE COMMENT 'it''s', born DATE, score DECIMAL(10,2) DEFAULT '0.00', KEY by_born (born, name)) COMMENT 'p';
      CREATE TABLE pets (id INT, kind VARCHAR(20), owner INT, PRIMARY KEY (kind, id), UNIQUE KEY two (owner, kind), CONSTRAINT owned FOREIGN KEY (owner) REFERENCES people (id) ON DELETE CASCADE);
      CREATE TABLE same (id INT PRIMARY KEY)`,
    b: `CREATE TABLE same (id INT PRIMARY KEY); CREATE TABLE people (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(20), born VARCHAR(20), \`old\` INT, KEY by_born (born)); INSERT INTO people (name, born, \`old\`) VALUES ('Ann', '2001-02-03', 7);
      CREATE TABLE extra (id INT)`,
    create: ['DROP DATABASE IF EXISTS #', 'CREATE DATABASE #'],
  },
};
DB.mariadb = DB.mysql;

for (const type of ['postgres', 'mysql', 'mariadb']) {
  test(`structure: ${type}`, { skip: !ports[type] && 'not in DB_TEST' }, async (t) => {
    const pg = type === 'postgres', cfg = config(type), d = createDriver(cfg);
    await d.connect();
    t.after(() => d.close());
    const all = async (db, text) => { if (pg) await d.runDdl(db, text); else for (const q of load('extension').splitSql(text, type)) await d.runDdl(db, q); };
    for (const n of ['a', 'b']) { for (const q of DB[type].create) await d.query(q.replace('#', `dbc_s_${n}`)); await all(`dbc_s_${n}`, DB[type][n]); }
    const read = (n) => C.readStructure(d, type, `dbc_s_${n}`);
    const diff = async () => C.compareTables(type, 'dbc_s_b', await read('a'), await read('b'));

    await t.test('a database equals itself', async () => {
      for (const n of ['a', 'b']) { const s = await read(n); assert.deepEqual(C.compareTables(type, `dbc_s_${n}`, s, s).filter((x) => x.state !== 'same'), []); }
    });

    await t.test('the script makes the second like the first and deletes nothing', async () => {
      const list = await diff();
      const state = Object.fromEntries(list.map((x) => [x.table, x.state]));
      assert.equal(state.people, 'different'); assert.equal(state.extra, 'extra'); assert.equal(state.same, 'same'); assert.equal(state[pg ? 'other.pets' : 'pets'], 'missing');
      const script = C.scriptOf(type, list, 'a\nDROP TABLE x', 'b');
      const live = script.split('\n').filter((l) => !l.startsWith('--')).join('\n');
      assert.doesNotMatch(live, /DROP TABLE|DROP COLUMN/); assert.match(script, /^-- .*DROP TABLE .*extra/m); assert.match(script, /^-- .*DROP COLUMN .old/m);
      if (pg) {
        // a text column becomes a date with USING
        await d.runDdl('dbc_s_b', live.replace(/^(BEGIN|COMMIT);$/gm, ''));
      } else {
        const list2 = load('extension').splitSql(live, type);
        await d.session('dbc_s_b', true, async (s) => { for (const q of list2) await s.rows(q); });
      }
      const left = (await diff()).filter((x) => x.state !== 'same');
      assert.deepEqual(left.map((x) => [x.table, x.sql.length, x.later.length]).sort(), [['extra', 0, 0], ['people', 0, 0]], JSON.stringify(left, null, 1));
      const row = (await d.query('SELECT name, old FROM people', 'dbc_s_b')).rows[0];
      assert.equal(row.name, 'Ann'); assert.equal(Number(row.old), 7);
    });

    await t.test('explain', async () => {
      await d.query(pg ? 'CREATE TABLE big AS SELECT g AS id, g % 7 AS k FROM generate_series(1, 20000) g' : 'CREATE TABLE big (id INT, k INT)', 'dbc_s_a');
      if (!pg) { await d.query('INSERT INTO big VALUES (1, 1), (2, 2)', 'dbc_s_a'); for (let i = 0; i < 13; i++) await d.query('INSERT INTO big SELECT id + 1, k FROM big', 'dbc_s_a'); }
      await d.query(pg ? 'ANALYZE big' : 'ANALYZE TABLE big', 'dbc_s_a');
      const q = 'SELECT * FROM big WHERE k = 3 ORDER BY id -- why';
      const plan = await X.explain(d, type, 'dbc_s_a', q, false);
      assert(plan.steps.some((s) => s.on === 'big' && s.bad.length), JSON.stringify(plan.steps));
      // MariaDB does not tell how many rows were read when it sorts them
      if (type === 'mariadb') {
        const sorted = (await X.explain(d, type, 'dbc_s_a', q, true)).steps[0];
        assert(sorted.actual === undefined && sorted.notes.includes('0 row(s) came out of the sort') && !sorted.bad.some((b) => /statistics/.test(b)), JSON.stringify(sorted));
      }
      const real = await X.explain(d, type, 'dbc_s_a', (type === 'mariadb' ? q.replace(' ORDER BY id', '') : q) + '\n;', true);
      assert(real.steps.some((s) => s.actual >= 1000), JSON.stringify(real.steps));
      await X.explain(d, type, 'dbc_s_a', 'DELETE FROM big', false);
      await assert.rejects(X.explain(d, type, 'dbc_s_a', 'DELETE FROM big', true), /changes data/);
      assert(Number((await d.query('SELECT COUNT(*) AS n FROM big', 'dbc_s_a')).rows[0].n) > 10000);
    });

    await t.test('the form: columns, an index and a foreign key in one go', async () => {
      const host = { open: async () => ({ cfg, driver: d }), production: async () => true, changed() {}, script: async () => {} };
      ui.answer = 0;
      const opened = openTableEditor(host, cfg, { connectionId: type, database: 'dbc_s_a', table: 'same' });
      const p = await until(() => ui.panel?.send && ui.panel, 'page'); await opened;
      const got = {};
      p.webview.postMessage = async (m) => { got[m.type] = m; };
      const ask = async (m, type) => { delete got[type]; delete got.result; p.send(m); return until(() => { if (got.result?.error) throw new Error(got.result.error); return got[type]; }, type); };
      const m = await ask({ type: 'ready' }, 'table');
      assert.deepEqual((await ask({ type: 'refcols', table: 'people' }, 'refcols')).columns.filter((c) => c.pk).map((c) => c.name), ['id']);
      const model = structuredClone(m.model);
      model.columns.push(col({ name: 'who', type: pg ? 'integer' : 'INT', nn: true }), col({ name: 'note', type: pg ? 'text' : 'VARCHAR(45)', def: 'hi', comment: "it's" }));
      model.items = [{ kind: 'index', name: '', columns: ['who', 'note'] }, { kind: 'fk', name: 'same_who', columns: ['who'], ref: 'people', refColumns: ['id'], onDelete: 'CASCADE', onUpdate: '' }];
      const v = await ask({ type: 'preview', model, id: 1 }, 'plan');
      assert.match(v.sql ?? v.error, /ADD CONSTRAINT .same_who. FOREIGN KEY/);
      const now = await ask({ type: 'apply', model }, 'table');
      assert.deepEqual(now.model.columns.map((c) => c.name), ['id', 'who', 'note']);
      assert.deepEqual(now.model.items.map((i) => [i.name, i.kind]).sort(), [['idx_same_who_note', 'index'], ['same_who', 'fk']]);
      // and away again, but not when somebody else changed the table meanwhile
      const back = structuredClone(now.model); back.columns.splice(1, 2); back.items = [];
      await d.runDdl('dbc_s_a', 'ALTER TABLE same ADD COLUMN later int');
      await assert.rejects(ask({ type: 'apply', model: back }, 'table'), /changed this table/);
      await d.runDdl('dbc_s_a', 'ALTER TABLE same DROP COLUMN later');
      await ask({ type: 'reload' }, 'table');
      assert.deepEqual((await ask({ type: 'apply', model: back }, 'table')).model.items, []);
    });

    if (pg) await t.test('the form: types, identity, defaults and names', async () => {
      await d.runDdl('dbc_s_a', "CREATE TABLE f (id int NOT NULL, n text DEFAULT '5', ser serial, u int UNIQUE, PRIMARY KEY (id)); INSERT INTO f VALUES (1, '12', 1, 1)");
      const get = async (n = 'f') => [...(await d.session('dbc_s_a', false, (s) => P.readTables(s.rows, n))).values()][0];
      const go = async (f, n) => { const w = await get(n); const m = structuredClone(w.model); f(Object.fromEntries(m.columns.map((c) => [c.name, c])), m); const plan = P.buildPgAlter(w, T.readModel(m)); if (plan.sql) await d.runDdl('dbc_s_a', plan.sql); return plan; };
      assert.equal((await go(() => {})).sql, undefined);
      await go((c) => { c.n.type = 'integer'; c.n.def = '9'; c.id.ai = true; c.u.uq = false; c.u.name = 'U 2'; c.ser.type = 'bigint'; });
      let w = await get();
      assert.deepEqual(w.model.columns.map((c) => [c.name, c.type, c.def, c.ai, c.uq]).filter((x) => x[0] !== 'ser'), [['id', 'integer', '', true, false], ['n', 'integer', '9', false, false], ['U 2', 'integer', '', false, false]]);
      assert.deepEqual((await d.query('SELECT n FROM f', 'dbc_s_a')).rows[0].n, 12);
      await go((c, m) => { c.id.ai = false; c.id.pk = false; c.n.pk = true; m.name = 'G g'; m.comment = "c'"; });
      w = await get(joinName('G g'));
      assert.deepEqual(w.pk, ['n']); assert.equal(w.model.comment, "c'");
      // all or nothing
      const bad = await go((c) => { c.id.comment = 'lost'; c['U 2'].type = 'date'; }, joinName('G g')).catch((e) => e);
      assert(bad instanceof Error); assert.equal((await get(joinName('G g'))).model.columns[0].comment, '');
      await assert.rejects(get('none'), /does not exist/);
    });
  });
}
