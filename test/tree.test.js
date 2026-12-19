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
    const tree = new DbTreeProvider({ onDidChange() {}, get: () => cfg, getWithPassword: async () => cfg, list: () => [cfg], folders: () => [] }, pool);
    const db = type === 'postgres' ? 'postgres' : 'mysql';
    const open = async (ms) => {
      const c = await within(ms, tree.getChildren({ kind: 'connection', connectionId: cfg.id, label: 'x' }));
      assert(c.length && c[0].kind !== 'error', JSON.stringify(c));
      const n = await within(ms, tree.getChildren({ kind: 'database', connectionId: cfg.id, database: db, label: db }));
      assert(n.length && !['error', 'empty'].includes(n[0].kind), JSON.stringify(n));
    };
    await open(5000);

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
