// Checks that need no database.
const assert = require('node:assert');
const { test } = require('node:test');
const { OUT: R } = require('./helper');

test('suggestions, and which queries show whole rows', () => {
const {suggest}=require(R+'suggest.js'); const {readsWholeRows:w}=require(R+'tableQuery.js');
const A={columns:['id','username','created_at','updated_at','order'].map(n=>({name:n,type:'t',insert:n==='order'?'`order`':n})),tables:[{name:'admins',insert:'admins'}]};
const s=(t,asked)=>suggest(t,t.length,A,!!asked).items.map(x=>x.insert);
assert(s('SELECT * FROM admins WHERE crea')[0]==='created_at'); assert(!s("SELECT * FROM a WHERE x='cre").length); assert(s('SELECT * FROM t wh')[0]==='WHERE');
const M='`adm1`.`admins`',P='"public"."t"';
for(const q of ['SELECT * FROM `adm1`.`admins` LIMIT 100','select * from admins where id>5 order by id desc limit 5;','SELECT * FROM adm1.admins WHERE id IN (SELECT id FROM x) ',"SELECT * FROM admins WHERE a='union select'"]) assert(w(q,M,true),q);
for(const q of ['SELECT * FROM other','SELECT * FROM x.admins','SELECT * FROM admins a','SELECT * FROM admins, b','SELECT * FROM admins JOIN b ON 1','SELECT id FROM admins','SELECT * FROM admins WHERE 1 UNION SELECT * FROM b','SELECT * FROM admins GROUP BY id','SELECT * FROM admins WHERE 1 -- x','SELECT *, 1 FROM admins','DELETE FROM admins','SELECT * FROM admins WHERE 1 /*!union*/']) assert(!w(q,M,true),q);
assert(w('SELECT * FROM public.T WHERE 1=1',P,false)); assert(!w('SELECT * FROM t',P,false)); assert(!w('SELECT * FROM public."T"',P,false));
});

test('cells: expressions, copy and paste', () => {
const C=require(R+'cellTools.js');
for(const x of ['NOW()','price * 2',"CONCAT('a;--', name, ')')","'it''s'","(SELECT MAX(id) FROM t)",'1 - -1'])assert.equal(C.sqlExpr(x).sql,`(${x})`);
assert.equal(C.sqlExpr('default').sql,'DEFAULT');
for(const x of ['','1, b = 2','1) WHERE 1=1 OR (1','1; DROP TABLE x','1 -- x','1 /* x','1 # x','$1',"'a","'a\\' , b='x'",'(1','$$a$$'])assert.throws(()=>C.sqlExpr(x),undefined,x);
const cols=['a','b','c','d'],row=["it's",'x\\y',null,'l1\nl2'];
for(const bs of [true,false])for(const st of ['row','rowNames'])assert.deepEqual(C.parseRow(C.formatRows(cols,[row],C.COPY_STYLES[st],bs),bs),row,st+bs);
assert.deepEqual(C.parseRow('1\tx y\t\n',true),['1','x y','']);assert.deepEqual(C.parseRow("'1'\tNULL\t'b'",true),['1',null,'b']);assert.equal(C.formatRows(['a','b'],[['1',null]],C.COPY_STYLES.rowNamesPlain,true),'# a, b\n1, NULL');
const m=require('mysql2');assert.equal(m.format('SET a = ?, b = ?',[C.sqlExpr('NOW()'),"x'"]),"SET a = (NOW()), b = 'x\\''");
});

test('sorting and searching change only their part of the query', () => {
const T=require(R+'tableQuery.js');
const M='`d`.`t`',P='"public"."t"',eq=assert.equal;
const b='SELECT * FROM `d`.`t`',p='SELECT * FROM "public"."t"';
eq(T.withOrder(b+' LIMIT 100;',M,true,'`a`'),b+' ORDER BY `a` LIMIT 100');
eq(T.withOrder(b+" WHERE x = 'ORDER BY LIMIT' AND (y IN (1,2)) order  by z desc, q limit 5, 10",M,true,'a DESC'),b+" WHERE x = 'ORDER BY LIMIT' AND (y IN (1,2)) ORDER BY a DESC limit 5, 10");
eq(T.withOrder(b+' ORDER BY a DESC LIMIT 1',M,true,''),b+' LIMIT 1');
eq(T.withOrder(b+' WHERE offset > 5 AND t.limit_x=1 LIMIT 1',M,true,'a'),b+' WHERE offset > 5 AND t.limit_x=1 ORDER BY a LIMIT 1');
eq(T.withOrder(p+' WHERE a=1 OFFSET 5 LIMIT 3',P,false,'b'),p+' WHERE a=1 ORDER BY b OFFSET 5 LIMIT 3');
eq(T.withOrder('SELECT a FROM `d`.`t`',M,true,'a'),undefined);eq(T.withOrder(b+' LIMIT 1 -- x',M,true,'a'),undefined);eq(T.withOrder(b+' LIMIT 1 WHERE a=1',M,true,'a'),undefined);
assert.deepEqual(T.sortOf(b+' ORDER BY `cr``x` DESC LIMIT 1',M,true),{column:'cr`x',desc:true});assert.deepEqual(T.sortOf(p+' ORDER BY Abc',P,false),{column:'abc',desc:false});
eq(T.sortOf(b+' ORDER BY a, b',M,true),undefined);eq(T.sortOf(b+' ORDER BY "a"',M,true),undefined);eq(T.sortOf(b,M,true),undefined);
eq(T.withSearch(b+' WHERE a=1 OR b=2 LIMIT 9',M,true,['a','`b c`'],"5%_!\\'"),b+" WHERE (a=1 OR b=2) AND (CAST(a AS CHAR) LIKE '%5!%!_!!\\\\''%' ESCAPE '!' OR CAST(`b c` AS CHAR) LIKE '%5!%!_!!\\\\''%' ESCAPE '!') LIMIT 9");
eq(T.withSearch(p,P,false,['a'],"x"),p+" WHERE a::text ILIKE '%x%' ESCAPE '!'");
});

test('table editor: ALTER statements, and text that is refused', () => {
const T=require(R+'tableModel.js');
const ddl="CREATE TABLE `admins` (\n  `id` bigint unsigned NOT NULL AUTO_INCREMENT,\n  `username` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'a,b) `x` it''s',\n  `salt` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL COMMENT 'c, d',\n  `kind` enum('a','b,c)') COLLATE utf8mb4_unicode_ci DEFAULT NULL,\n  `price` decimal(10,2) DEFAULT '0.00',\n  `u` timestamp NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,\n  `g` int GENERATED ALWAYS AS ((`id` + 1)) VIRTUAL,\n  `uu` char(36) COLLATE utf8mb4_unicode_ci DEFAULT (uuid()),\n  `inv` int DEFAULT NULL /*!80023 INVISIBLE */,\n  `geo` point /*!80003 SRID 4326 */ DEFAULT NULL,\n  PRIMARY KEY (`id`),\n  UNIQUE KEY `username` (`username`),\n  KEY `k` (`salt`(10),`kind`)\n) ENGINE=InnoDB AUTO_INCREMENT=5 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci";
const names=['id','username','salt','kind','price','u','g','uu','inv','geo'];const txt=['username','salt','kind','uu'];
const L=T.parseTable(ddl,names.map(n=>({name:n,charset:txt.includes(n)?'utf8mb4':'',collation:txt.includes(n)?'utf8mb4_unicode_ci':'',comment:n==='salt'?'c, d':''})),{name:'admins',engine:'InnoDB',charset:'utf8mb4',collation:'utf8mb4_unicode_ci',comment:''});
const go=f=>{const m=structuredClone(L.model);f(m.columns,m);return T.buildAlter('adm1',L,T.readModel(m))};
const by=(c,n)=>c.find(x=>x.name===n);
assert.equal(go(()=>{}).sql,undefined);
const nw=o=>({name:'n',type:'VARCHAR(45)',pk:false,nn:false,uq:false,unsigned:false,zerofill:false,ai:false,generated:'',def:'',charset:'',collation:'',comment:'',invisible:false,...o});
for(const f of [c=>{by(c,'salt').name='pepper'},c=>{by(c,'u').nn=true},c=>{by(c,'username').uq=false},c=>{by(c,'price').uq=true},c=>c.splice(2,1),c=>c.push(c.shift()),c=>c.splice(1,0,nw({def:'active',nn:true,comment:"it's \\"})),c=>{by(c,'id').ai=false;by(c,'id').pk=false;by(c,'username').pk=true},c=>{by(c,'g').generated='STORED';},(c,m)=>{m.name='adm2';m.comment='x'},c=>{by(c,'inv').type='bigint'}])assert.match(go(f).sql,/^ALTER TABLE/);
for(const [f,re] of [[c=>{by(c,'geo').name='x'},/cannot be changed/],[c=>{by(c,'salt').type='int, DROP COLUMN id'},/data type/],[c=>{by(c,'price').def="0, DROP COLUMN id"},/default/],[c=>{by(c,'g').def='1) VIRTUAL, DROP COLUMN `id`, ADD x int AS (1'},/expression/],[c=>{by(c,'g').def='1 -- x'},/expression/],[c=>{by(c,'salt').name='ID'},/two columns/],[c=>{by(c,'salt').collation='x; drop'},/collation/],[c=>{by(c,'salt').type='varchar'},/length/],[c=>{by(c,'price').def="(1) , DROP COLUMN id"},/default/]])assert.throws(()=>go(f),re);
});

test('folders, and passwords stay out of the settings', async () => {
const {ConnectionStore}=require(R+'connectionStore.js'),{DbTreeProvider}=require(R+'treeProvider.js');
const g=new Map(),sec=new Map();const s=new ConnectionStore({globalState:{get:(k,d)=>g.has(k)?JSON.parse(g.get(k)):d,update:async(k,v)=>g.set(k,JSON.stringify(v))},secrets:{get:async k=>sec.get(k),store:async(k,v)=>sec.set(k,v),delete:async k=>sec.delete(k)}});
const t=new DbTreeProvider(s,{});const c=(id,group)=>({id,name:id.toUpperCase(),type:'mysql',host:'h',port:1,username:'u',group,password:'pw'+id,ssh:{enabled:true,password:'ssh'+id}});
for(const [i,gr] of [['a'],['b'],['c','Old'],['d']])await s.save(c(i,gr));
const show=async()=>{const out=[];for(const n of (await t.getChildren()).filter(x=>x.kind!=='search')){out.push(n.kind==='group'?`[${n.label}:${(await t.getChildren(n)).map(x=>x.label||'-').join('')}]`:n.label);t.getTreeItem(n)}return out.join(' ')};
assert.equal(await show(),'[Old:C] A B D');await s.addFolder('งาน');assert.equal(await show(),'[Old:C] [งาน:-] A B D');
const drop=async(ids,target)=>{const m=new Map();t.handleDrag(ids.map(i=>({kind:'connection',connectionId:i})),m);await t.handleDrop(target,m)};
await drop(['a'],{kind:'group',group:'งาน'});assert.equal(await show(),'[Old:C] [งาน:A] B D');
await drop(['d'],{kind:'connection',connectionId:'a'});assert.equal(await show(),'[Old:C] [งาน:DA] B');
await drop(['c'],undefined);assert.equal(await show(),'[Old:-] [งาน:DA] B C');
await drop(['c'],{kind:'connection',connectionId:'b'});assert.equal(await show(),'[Old:-] [งาน:DA] C B');await drop(['b'],{kind:'connection',connectionId:'b'});assert.equal(await show(),'[Old:-] [งาน:DA] C B');
await drop(['b'],{kind:'table',connectionId:'a',table:'x'});assert.equal(await show(),'[Old:-] [งาน:DBA] C');
await t.handleDrop({kind:'group',group:'Old'},new Map());{const m=new Map();t.handleDrag([{kind:'table',connectionId:'a'}],m);assert.equal(m.size,0)}
await s.changeFolder('งาน','Prod');assert.equal(await show(),'[Old:-] [Prod:DBA] C');await s.changeFolder('Prod','Old');assert.equal(await show(),'[Old:DBA] C');
await s.changeFolder('Old',undefined);assert.equal(await show(),'C D B A');
for(const i of 'abcd'){const x=await s.getWithPassword(i);assert.equal(x.password,'pw'+i);assert.equal(x.ssh.password,'ssh'+i)}assert(![...g.values()].join().includes('pw'));
});

test('what a statement does', () => {
const {effectOf}=require(R+'guard.js');
for(const [type,text,write,danger] of [['mysql','SELECT 1',0,0],
  ['mysql','DELETE FROM t',1,1],
  ['mysql','DELETE FROM t WHERE id=1',1,0],
  ['mysql','UPDATE t SET a="where"',1,1],
  ['mysql','/*!50000 DROP TABLE t */',1,1],
  ['mysql','SELECT * FROM t FOR UPDATE',0,0],
  ['mysql',"SELECT 'DELETE'",0,0],
  ['postgres','WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x',1,1],
  ['postgres','SELECT $$ drop $$',0,0],
  ['postgres','SELECT 1; DROP TABLE t',1,1],
  ['postgres','DELETE FROM t USING (SELECT 1 WHERE true) q',1,1],
  ['postgres','INSERT INTO t VALUES (1) ON CONFLICT DO UPDATE SET a=1',1,0],
  ['sqlserver','SELECT 1 DELETE FROM t',1,1],
  ['sqlserver','SELECT [delete] FROM t',0,0],
  ['oracle','BEGIN x; END;',1,0],
  ['mongodb','db.a.deleteMany({})',1,1],
  ['mongodb','db.a.find({})',0,0],
  ['mongodb','db.a.aggregate([{$out:"b"}])',1,0],
  ['redis','GET a',0,0],
  ['redis','FLUSHALL',1,1],
  ['redis','CONFIG SET a b',1,0]]) {
  const r=effectOf(type,text);
  assert.deepEqual([r.write,!!r.danger],[!!write,!!danger],`${type}: ${text}`);
}
});

test('finding databases: open ports and containers', () => {
const K=require(R+'docker.js');
 const P=require(R+'listening.js').parseListeners,b=t=>P(t).map(x=>`${x.type} ${x.host} ${x.port} ${x.program??'-'} ${x.sure}`);
 assert.deepEqual(b(`State  Recv-Q Send-Q Local Address:Port  Peer Address:PortProcess
LISTEN 0      244        127.0.0.1:5433       0.0.0.0:*    users:(("postgres",pid=812,fd=6))
LISTEN 0      244            [::1]:5433          [::]:*    users:(("postgres",pid=812,fd=5))
LISTEN 0      151        127.0.0.1:3306       0.0.0.0:*    users:(("mariadbd",pid=9,fd=20))
LISTEN 0      70         127.0.0.1:33060      0.0.0.0:*    users:(("mysqld",pid=9,fd=20))
LISTEN 0      4096   127.0.0.53%lo:53         0.0.0.0:*    users:(("systemd-resolve",pid=1,fd=1))
LISTEN 0      4096         0.0.0.0:27017      0.0.0.0:*    users:(("docker-proxy",pid=1,fd=1))
LISTEN 0      511        10.0.0.4:6379       0.0.0.0:*
LISTEN 0      511               *:16379            *:*
LISTEN 0      511               *:1433             *:*    users:(("sqlservr",pid=1,fd=1))`),['sqlserver 127.0.0.1 1433 sqlservr true','mariadb 127.0.0.1 3306 mariadbd true','postgres 127.0.0.1 5433 postgres true','redis 10.0.0.4 6379 - false']);
 assert.deepEqual(b(`COMMAND     PID USER   FD   TYPE DEVICE SIZE/OFF NODE NAME
redis-ser 10 me 6u IPv4 0x1 0t0 TCP 127.0.0.1:6380 (LISTEN)
com.docke 10 me 6u IPv6 0x1 0t0 TCP *:5432 (LISTEN)
tcp4       0      0  127.0.0.1.6380         *.*                    LISTEN
tcp46      0      0  *.5432                 *.*                    LISTEN
tcp46      0      0  *.3306                 *.*                    LISTEN`),['redis 127.0.0.1 6380 redis-ser true','mysql 127.0.0.1 3306 - false']);
 assert.deepEqual(b('  Proto  Local Address  Foreign Address  State  PID\r\n  TCP    0.0.0.0:3306    0.0.0.0:0    LISTENING    4\r\n  TCP    [::]:3306    [::]:0    LISTENING    4\r\n  TCP    127.0.0.1:5432    1.2.3.4:50    ESTABLISHED    4'),['mysql 127.0.0.1 3306 - false']);
 assert.deepEqual(b('tcp        0      0 :::5432       :::*     LISTEN      12/postgres\ntcp 0 0 0.0.0.0:6379 0.0.0.0:* LISTEN -'),['postgres 127.0.0.1 5432 postgres true','redis 127.0.0.1 6379 - false']);
 const L=(n,i,s,net,ips,p)=>[n,i,s,net,ips,JSON.stringify(p)].join('\t');const c=K.parseContainers([L('/a','mysql:8','docker-entrypoint.sh --default-authentication-plugin=x','b','172.1.0.2 ',{'3306/tcp':[{HostIp:'0.0.0.0',HostPort:'3307'},{HostIp:'::',HostPort:'3307'}],'33060/tcp':null}),L('/b','prom/mysqld-exporter','/bin/mysqld_exporter ','b','1.1.1.1 ',{}),L('/c','redis:7','docker-entrypoint.sh redis-server','host','',{}),L('/d','mcr.microsoft.com/mssql/server','/opt/mssql/bin/launch_sqlservr.sh /opt/mssql/bin/sqlservr','b','9.9.9.9 8.8.8.8 ',{'1433/tcp':[{HostIp:'10.0.0.5',HostPort:'1400'}]}),L('/e','mongo-express','tini','b','1.1.1.1 ',null)].join('\n')+'\n');
 assert.deepEqual(c.map(x=>[x.type,x.server]),[['mysql',true],[undefined,false],['redis',true],['sqlserver',true],[undefined,false]]);
 assert.deepEqual(K.addressOf(c[0],3306,false),{host:'127.0.0.1',port:3307});assert.deepEqual(K.addressOf(c[2],6379,false),{host:'127.0.0.1',port:6379});assert.deepEqual(K.addressOf(c[3],1433,true),{host:'10.0.0.5',port:1400});assert.throws(()=>K.addressOf(c[0],33060,false),/does not publish/);assert.deepEqual(K.addressOf(c[0],33060,true),{host:'172.1.0.2',port:33060});assert.equal(K.innerPort(c[0]),3306);
});

test('~/.ssh/config', () => {
  const fs = require('fs'), path = require('path'), os = require('os');
  const C = require(R + 'sshConfig.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbc-'));
  const file = path.join(dir, 'config');
  fs.writeFileSync(path.join(dir, 'more'), 'Host inner\n  Port 2200\n');
  fs.writeFileSync(file, `Host p2p other\n  HostName 10.0.0.5\n  User deploy\n  IdentityFile ~/.ssh/%n\n  ProxyJump gate\nInclude ${dir}/more\n  Port 2222\nHost *.lan !no.lan\n  User lan\nMatch exec "true"\n  User wrong\nHost odd\n  ProxyCommand nc %h %p\nHost *\n  User last\n  IdentitiesOnly yes\n`);
  assert.deepEqual(C.sshAliases(file), ['p2p', 'other', 'inner', 'odd']);
  const h = C.sshHost('p2p', file);
  assert.deepEqual([h.host, h.user, h.port, h.jump, h.keys, h.identitiesOnly], ['10.0.0.5', 'deploy', 2222, 'gate', [path.join(os.homedir(), '.ssh/p2p')], true]);
  assert.equal(C.sshHost('a.lan', file).user, 'lan');
  assert.equal(C.sshHost('no.lan', file).user, 'last');
  assert.equal(C.sshHost('inner', file).port, 2200);
  assert.equal(C.sshHost('odd', file).proxyCommand, true);
  assert.equal(C.sshHost('db.example.com', file).host, 'db.example.com');
  fs.rmSync(dir, { recursive: true });
});

test('names in the query editor', async () => {
  const { complete, tablesIn } = require(R + 'complete.js');
  const refs = (q, type = 'mysql') => tablesIn(q, type).map((r) => [r.schema, r.table, r.alias].map((x) => x ?? '').join('|'));
  assert.deepEqual(refs('SELECT * FROM users u JOIN `my db`.`orders` AS o ON 1 LEFT JOIN items WHERE 1'), ['|users|u', 'my db|orders|o', '|items|']);
  assert.deepEqual(refs('SELECT 1 FROM a, b x, (SELECT * FROM inner1) y, c WHERE 1'), ['|a|', '|b|x', '|c|', '|inner1|']);
  assert.deepEqual(refs("UPDATE t SET a = 'FROM x' -- FROM y\n WHERE b"), ['|t|']);
  assert.deepEqual(refs('INSERT INTO "S"."T" (a) SELECT 1', 'postgres'), ['S|T|']);
  assert.deepEqual(refs('SELECT * FROM [dbo].[a b] z', 'sqlserver'), ['dbo|a b|z']);
  assert.deepEqual(refs('SELECT * FROM '), []);

  const T = { users: ['id', 'name', 'order'], orders: ['id', 'user_id', 'total'], 'sales.deals': ['id', 'won'] };
  const names = {
    tables: async (db) => (db === 'other' ? ['far'] : Object.keys(T)), databases: async () => ['other'],
    columns: async (t, db) => (db === 'other' ? ['far_col'] : T[t] ?? []).map((name) => ({ name, type: 'int' })),
    ident: (n) => (n === 'order' ? '"order"' : n),
  };
  // | is the caret
  const at = async (q, type = 'postgres', asked = true) => {
    const caret = q.indexOf('|');
    const r = await complete(q.replace('|', ''), caret, type, names, asked);
    return r.items.map((x) => x.insert);
  };
  assert.deepEqual(await at('SELECT * FROM |'), ['users', 'orders', 'sales.deals']);
  assert.deepEqual(await at('SELECT * FROM us|'), ['users']);
  assert.deepEqual(await at('SELECT u.| FROM users u JOIN orders o ON o.user_id = u.id'), ['id', 'name', '"order"']);
  assert.deepEqual(await at('SELECT * FROM users u JOIN orders o ON o.us|'), ['user_id']);
  assert.deepEqual((await at('SELECT * FROM users u JOIN orders o ON i|')).slice(0, 2), ['u.id', 'o.id']);
  assert.equal((await at('SELECT * FROM users WHERE na|'))[0], 'name');
  assert.equal((await at('SELECT * FROM sales.deals WHERE wo|'))[0], 'won');
  assert.deepEqual(await at('SELECT * FROM sales.|'), ['deals']);
  assert.deepEqual(await at('SELECT * FROM other.|', 'mysql'), ['far']);
  assert.equal((await at('SELECT * FROM other.far WHERE fa|', 'mysql'))[0], 'far_col');
  assert.equal((await at('sel|'))[0], 'SELECT');
  for (const q of ["SELECT * FROM users WHERE name = 'u.|", "SELECT * FROM users WHERE name = 'na|", 'SELECT 1 -- users.|', 'SELECT 1 /* users.| */', 'SELECT 1.|']) assert.deepEqual(await at(q), [], q);
  assert.deepEqual(await at('db.us|', 'mongodb'), ['users']);
  assert.deepEqual(await at('db.users.findO|', 'mongodb'), ['findOne']);
  assert.equal((await at('db.users.find({ na|', 'mongodb'))[0], 'name');
});

test('the value of a foreign key is written exactly', () => {
  const { followSql, follows } = require(R + 'foreignKeys.js');
  const d = { quoteIdent: (n) => `<${n}>`, quoteTable: (t, db) => `<${db}.${t}>` };
  const k = { name: 'k', columns: ['a', 'b'], target: ['x', 'y'], database: 'd', table: 't' };
  const sql = (type, row, types = {}) => followSql(d, type, k, row, new Map(Object.entries(types)), 5);
  assert.equal(sql('mysql', { a: '9007199254740993', b: "it's\\" }, { a: 'bigint unsigned', b: 'varchar(5)' }), "SELECT * FROM <d.t> WHERE <x> = 9007199254740993 AND <y> = 'it''s\\\\' LIMIT 5");
  assert.equal(sql('mysql', { a: '1', b: Buffer.from([0, 255]) }, { a: 'varchar(9)' }), "SELECT * FROM <d.t> WHERE <x> = '1' AND <y> = x'00ff' LIMIT 5");
  assert.equal(sql('postgres', { a: true, b: Buffer.from([1]) }), "SELECT * FROM <d.t> WHERE <x> = true AND <y> = decode('01', 'hex') LIMIT 5");
  assert.equal(sql('sqlserver', { a: 'ไ', b: 1 }), "SELECT TOP 5 * FROM <d.t> WHERE <x> = N'ไ' AND <y> = 1");
  assert.equal(sql('mysql', { a: "1 OR 1=1", b: 1 }, { a: 'int' }), "SELECT * FROM <d.t> WHERE <x> = '1 OR 1=1' AND <y> = 1 LIMIT 5");
  assert.equal(sql('mysql', { a: new Date(), b: 1 }), undefined);
  assert(!follows(k, { a: 1, b: null }));
});

test('a dump program that knows how to ask for the position', () => {
  const { canReadPosition: can } = require(R + 'remoteJob.js');
  const d = { old: 'mysqldump  Ver 8.0.46 for Linux on x86_64 (MySQL Community Server - GPL)', new: 'mysqldump  Ver 9.5.0 for macos (Homebrew)', m57: 'mysqldump  Ver 10.13 Distrib 5.7.44, for Linux (x86_64)', maria: 'mariadb-dump from 11.4.2-MariaDB, client 10.19 for debian-linux-gnu (x86_64)' };
  for (const [server, fits] of [['8.0.46', 'old m57 maria'], ['5.7.44-log', 'old m57 maria'], ['11.4.2-MariaDB', 'old m57 maria'], ['8.4.6', 'new'], ['9.5.0', 'new'], ['8.3.0', 'old m57 maria new']]) {
    assert.deepEqual(Object.keys(d).filter((k) => can(server, d[k])).sort(), fits.split(' ').sort(), server);
  }
});

test('icons: the font is up to date, and every database has one', () => {
  const fs = require('fs'), path = require('path');
  const { ICONS, build } = require('../tools/icon-font');
  const root = path.join(__dirname, '..'), icons = require('../package.json').contributes.icons;
  assert(build().equals(fs.readFileSync(path.join(root, 'media', 'icons.woff'))), 'run: node tools/icon-font.js');
  assert.deepEqual(Object.entries(icons).map(([k, v]) => [k, parseInt(v.default.fontCharacter.slice(1), 16)]), Object.entries(ICONS).map(([k, v]) => [`dbconnect-${k}`, v.code]));
  for (const type of Object.keys(require('./helper').load('types').TYPE_LABELS)) assert(icons[`dbconnect-${type}`], type);
});

test('search in the sidebar: names that begin with the text come first', () => {
  const { rank } = require('./helper').load('treeSearch');
  const list = [['ledger', 'shop'], ['my_order', 'shop'], ['reorder', 'shop'], ['orders', 'shop'], ['order_items', 'old'], ['โชค', 'MySQL'], ['shop', 'database · o1']].map(([label, description]) => ({ label, description }));
  const r = (t) => rank(list, t).map((x) => x.label);
  assert.deepEqual(r('o'), ['order_items', 'orders', 'my_order', 'reorder', 'shop']);
  assert.deepEqual(r('ORDER'), ['order_items', 'orders', 'my_order', 'reorder']);
  assert.deepEqual(r('orders shop'), ['orders']);
  assert.deepEqual(r('โ'), ['โชค']);
  assert.deepEqual(r('old'), ['order_items']);
  assert.deepEqual([r('zz'), r(' ').length], [[], 7]);
});

test('search row for connections', async () => {
  const { DbTreeProvider } = require('./helper').load('treeProvider');
  const all = [['a', 'alpha'], ['b', 'beta', 'Old'], ['c', 'gamma']].map(([id, name, group]) => ({ id, name, group, type: 'mysql', host: 'h', port: 1, username: 'u' }));
  const t = new DbTreeProvider({ onDidChange() {}, get: (i) => all.find((c) => c.id === i), list: () => all, folders: () => ['Old', 'Empty'] }, {});
  const names = async (n) => (await t.getChildren(n)).map((x) => x.label || x.detail);
  assert.deepEqual(await names(), ['Search connections…', 'Old', 'Empty', 'alpha', 'gamma']);
  t.setFilter('', 'b');
  const [row, group] = await t.getChildren();
  assert.deepEqual([row.label, row.detail, await names(group), t.best('').label], ['b', '1 of 3 connections', ['beta'], 'beta']);
  assert.equal((await names()).length, 2);
  t.setFilter('', 'zz');
  assert.deepEqual([await names(), t.best('')], [['zz', 'Nothing was found'], undefined]);
  t.setFilter('', '');
  assert.equal((await names()).length, 5);
});
