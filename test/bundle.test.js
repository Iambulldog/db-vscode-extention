// The file that users get.
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { test } = require('node:test');
const { ui, load } = require('./helper');
const root = path.join(__dirname, '..');
const manifest = require('../package.json');

/** every script of a page must be readable, and the functions put into it must keep their names */
const scripts = (html) => [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => (new Function(m[1]), m[1]));

test('the packed file loads, and only needs what VS Code has', () => {
  const file = path.join(root, manifest.main);
  assert.equal(typeof require(file).activate, 'function');
  const { builtinModules } = require('module');
  const asked = new Set([...fs.readdirSync(path.dirname(file)).filter((f) => f.endsWith('.js')).map((f) => fs.readFileSync(path.join(path.dirname(file), f), 'utf8')).join('\n').matchAll(/\brequire\("([^"./][^"]*)"\)/g)].map((m) => m[1]));
  const other = [...asked].filter((m) => !m.startsWith('node:') && !builtinModules.includes(m) && m !== 'vscode');
  // libraries ask for these and go on without them
  const optional = /^(cardinal|supports-color|cpu-features|pg-native|pg-cloudflare|kerberos|snappy|aws4|socks|gcp-metadata|mongodb-client-encryption|@mongodb-js\/zstd|@aws-sdk\/credential-providers|bufferutil|utf-8-validate|encoding|cloudflare:sockets|@opentelemetry\/api|@node-rs\/xxhash)$/;
  assert.deepEqual(other.filter((m) => !optional.test(m)), []);
  assert(fs.readFileSync(path.join(root, 'dist/THIRD_PARTY_LICENSES.txt'), 'utf8').includes('ssh2'));
});

test('functions placed into pages still work', () => {
  const groupKeys = new Function(`return ${load('redisKeys').groupKeys.toString()}`)();
  assert.equal(typeof groupKeys, 'function');
  const suggest = new Function(`return ${load('suggest').suggest.toString()}`)();
  const words = { columns: [{ name: 'created_at', type: 'x', insert: 'created_at' }], tables: [] };
  assert.equal(suggest('SELECT * FROM t WHERE crea', 26, words, false).items[0].insert, 'created_at');
});

test('the connection form', () => {
  load('connectionForm').openConnectionForm({ folders: () => [] });
  assert(scripts(ui.panel.webview.html).length);
});
