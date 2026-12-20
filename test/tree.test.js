// The sidebar must answer, or say why not, also while a query runs or after the line broke without a sign.
const assert = require('node:assert');
const net = require('net');
const { test } = require('node:test');
const { ports, config, load } = require('./helper');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (ms, p) => Promise.race([p, wait(ms).then(() => { throw new Error(`no answer within ${ms} ms`); })]);

/** a way to the server that can go silent: nothing arrives and nothing is closed, as after sleep or a lost network */
async function line(port) {
  const pairs = new Set();
  const l = { silent: false, server: net.createServer((a) => {
    const b = net.connect(port, '127.0.0.1');
    pairs.add([a, b]);
    a.on('data', (d) => { if (!a.dead) b.write(d); });
    b.on('data', (d) => { if (!a.dead) a.write(d); });
    for (const s of [a, b]) s.on('error', () => {}).on('close', () => { if (!a.dead) { a.destroy(); b.destroy(); } });
  }) };
  await new Promise((r) => l.server.listen(0, '127.0.0.1', r));
  l.port = l.server.address().port;
  l.cut = () => pairs.forEach(([a]) => { a.dead = true; }); // only the lines that are open now
  l.end = () => { pairs.forEach(([a, b]) => { a.destroy(); b.destroy(); }); l.server.close(); };
  return l;
}

for (const type of ['mysql', 'mariadb', 'postgres']) {
  test(`sidebar: ${type}`, { skip: !ports[type] && 'not in DB_TEST' }, async (t) => {
    const l = await line(Number(ports[type]));
    t.after(() => l.end());
    const cfg = config(type, { port: l.port });
    const pool = new (load('drivers').DriverPool)();
    t.after(() => within(8000, pool.closeAll()));
    const { DbTreeProvider } = load('treeProvider');
    const tree = new DbTreeProvider({ onDidChange() {}, get: (x) => (x === cfg.id ? cfg : undefined), getWithPassword: async () => cfg, list: () => [cfg], folders: () => [] }, pool);
    const db = type === 'postgres' ? 'postgres' : 'mysql';
    const open = async (ms) => {
      const c = await within(ms, tree.getChildren({ kind: 'connection', connectionId: cfg.id, label: 'x' }));
      assert(c.length && c[0].kind !== 'error', JSON.stringify(c));
      const n = await within(ms, tree.getChildren({ kind: 'database', connectionId: cfg.id, database: db, label: db }));
      assert(n.length && !['error', 'empty'].includes(n[0].kind), JSON.stringify(n));
    };
    await open(5000);

    await t.test('the search filters connections, databases and tables', async (t) => {
      // not through the line that is cut later
      const undo = [];
      const direct = async () => { const d = load('drivers').createDriver(config(type)); await d.connect(); undo.push(() => d.close()); return d; };
      t.after(async () => { for (const f of undo.reverse()) await f(); });
      if (type === 'postgres') {
        const d = await direct();
        await d.query('DROP DATABASE IF EXISTS dbc_find');
        await d.query('CREATE DATABASE dbc_find');
        await d.query('CREATE SCHEMA look; CREATE TABLE look."for me" (id INT)', 'dbc_find');
        undo.push(() => d.query('DROP DATABASE dbc_find WITH (FORCE)'));
      }
      const { gather } = load('treeSearch');
      const seen = [];
      await gather(tree, (x) => seen.push(...x), () => false);
      const own = type === 'postgres' ? 'dbc_find' : 'mysql';
      const label = type === 'postgres' ? 'look.for me' : 'user';
      const base = seen.find((x) => x.node.kind === 'database' && x.label === own).node;
      assert(seen.some((x) => x.node.kind === 'table' && x.label === label && x.node.database === own));
      const up = [];
      for (let n = base; n; n = tree.getParent(n)) up.push(n.kind);
      assert.deepEqual(up, type === 'postgres' ? ['database', 'databases', 'connection'] : ['database', 'connection']);

      // the rows in the tree: one list is filtered, the others stay
      const list = async (n) => within(8000, tree.getChildren(n));
      const names = async (n) => (await list(n)).map((x) => x.label || x.detail);
      const [top] = await list();
      assert.equal(top.kind, 'connection'); // one connection: nothing to search
      const holder = type === 'postgres' ? (await list(top))[0] : top;
      const whole = await names(holder);
      assert.equal(whole[0], 'Search databases…');
      const [row] = await list(holder);
      const asked = [];
      const { browse } = pool;
      pool.browse = function (...a) { asked.push(1); return browse.apply(this, a); };
      t.after(() => { delete pool.browse; });
      tree.setFilter(row.scope, own.slice(0, 5));
      const some = await list(holder);
      assert.deepEqual([some[1].label, some[0].label, tree.getTreeItem(some[0]).contextValue, asked.length], [own, own.slice(0, 5), 'searching', 0]);
      assert.match(some[0].detail, /^\d+ of \d+ databases$/);
      assert.equal(tree.best(row.scope).database, own);
      tree.setFilter(row.scope, 'no such database');
      assert.deepEqual((await names(holder)).slice(1), ['Nothing was found']);
      // a row that is looked for elsewhere is not hidden by it
      tree.unhide(base);
      assert.deepEqual(await names(holder), whole);
      delete pool.browse;

      let tables = base;
      if (type === 'postgres') {
        const at = { connectionId: cfg.id, database: own };
        const d = await direct();
        await d.query('CREATE TABLE look.zebra (id INT)', own);
        tables = { ...at, kind: 'pg', label: 'Tables', pg: { kind: 'folder', list: 'Tables', label: 'Tables', icon: 'table', schema: 'look' } };
        // other folders have no search row
        assert.notEqual((await list({ ...tables, pg: { ...tables.pg, list: 'Views' } }))[0].kind, 'search');
      }
      const all = await list(tables);
      assert.equal(all[0].label, 'Search tables…');
      tree.setFilter(all[0].scope, type === 'postgres' ? 'fo' : 'use');
      assert.equal((await list(tables))[1].label, type === 'postgres' ? 'for me' : 'user');
      assert.equal(tree.best(all[0].scope).kind, 'table');
      tree.setFilter(all[0].scope, ' ');
      assert.equal((await list(tables)).length, all.length);

      // open again when it comes back
      const isOpen = (n) => tree.getTreeItem(n).collapsibleState === 2;
      assert(!isOpen(base));
      tree.folded(base, true);
      assert(isOpen(base));
      tree.folded(base, false);
      assert(!isOpen(base));
    });

    await t.test('while a query runs', async () => {
      const d = await pool.get(cfg);
      const run = { stopped: false };
      const slow = d.query(type === 'postgres' ? 'SELECT pg_sleep(60)' : 'SELECT SLEEP(60)', db, { run }).catch(() => undefined);
      await wait(300);
      try { await open(4000); } finally { await d.cancel(run); await slow; }
      assert.equal(await pool.get(cfg), d); // the query still has its own connection
    });
    await t.test('after the line went silent', async () => {
      l.cut();
      await open(25000);
    });
  });
}
