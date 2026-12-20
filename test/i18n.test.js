// The other languages: complete, and only texts of the program are translated.
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { test } = require('node:test');
const { OUT, ui, vscode, config } = require('./helper');
const { translate } = require('../i18n/translate');
const { menus, read } = require('../i18n/menus');
const root = path.join(__dirname, '..');
const languages = read();

test('texts in the code are replaced, and what is put into them stays', () => {
  const words = { Index: 'ดัชนี', 'Delete {0} of {1}?': 'ใน {1} ลบ {0} ไหม?', Save: 'บันทึก', 'Say "{0}"': 'พูด "{0}"', '{0} row(s)': '{0} แถว' };
  const go = (code) => translate(code, (k) => words[k]);
  const run = (code) => new Function('a', 'b', `return ${go(`(${code})`)}`)('Index', 'Save');
  assert.equal(run("'Index' + a"), 'ดัชนีIndex');
  assert.equal(run('`Delete ${a} of ${b}?`'), 'ใน Save ลบ Index ไหม?');
  assert.equal(run("`Say \"${a === 'Index' ? 1 : `${b} row(s)`}\"`"), 'พูด "Save แถว"');
  assert.deepEqual(run("({ Index: 1, 'Save': a })"), { Index: 1, Save: 'Index' });
  // a page: between tags, in titles and in its script, but not in style or in ids
  const page = run("`<style>.Save { color: red }</style><b id=\"Save\" title=\"Save\">Save</b><i>${a}</i><script>const x = { Save: 1 };\ndocument.title = 'Save' + 'x';</script>`");
  assert.equal(page, '<style>.Save { color: red }</style><b id="Save" title="บันทึก">บันทึก</b><i>Index</i><script>const x = { Save: 1 };\ndocument.title = `บันทึก` + \'x\';</script>');
  assert.equal(go("require('Save'); x['Save']"), "require('Save'); x['Save']");
});

for (const [language, texts] of Object.entries(languages)) {
  test(`${language}: every text is still in the program`, () => {
    const used = new Set(require('../package.json').contributes.commands.map((c) => c.title));
    for (const f of fs.readdirSync(OUT).filter((x) => x.endsWith('.js'))) translate(fs.readFileSync(OUT + f, 'utf8'), (k) => void used.add(k).add(`${f.slice(0, -3)}|${k}`));
    assert.deepEqual(Object.keys(texts).filter((k) => !used.has(k)), []);
    const values = (t) => [...new Set(t.match(/\{\d+\}/g) ?? [])].sort().join();
    assert.deepEqual(Object.entries(texts).filter(([k, v]) => values(k) !== values(v)), []);
  });

  test(`${language}: the packed file works`, async () => {
    assert.equal(typeof require(path.join(root, `dist/app.${language}.js`)).activate, 'function');
    // every page of the language: its scripts can be read and its texts are there
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'dbc-lang-'));
    try {
      for (const f of fs.readdirSync(OUT).filter((x) => x.endsWith('.js'))) fs.writeFileSync(path.join(dir, f), translate(fs.readFileSync(OUT + f, 'utf8'), (k) => texts[`${f.slice(0, -3)}|${k}`] ?? texts[k]));
      fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'));
      const cfg = config('postgres', { port: 1, name: 'Index' });
      const host = { open: async () => { throw new Error('closed'); }, production: async () => false, changed() {}, script: async () => {} };
      const at = { connectionId: 'x', database: 'Save', table: 'Delete' };
      const pages = {
        connectionForm: (m) => m.openConnectionForm({ folders: () => [] }), explainView: (m) => m.openExplain(host, cfg, 'Save', 'SELECT 1'), compareView: (m) => m.openCompare(host, { cfg, database: 'a' }, { cfg, database: 'b' }),
        structureView: (m) => m.openTableEditor(host, cfg, at), mongoView: (m) => m.openMongoBrowser(host, { ...cfg, type: 'mongodb' }, 'a', 'b'), processView: (m) => m.openProcesses(cfg, host.open), historyView: (m) => m.openHistory(host, cfg, at),
      };
      for (const [name, open] of Object.entries(pages)) {
        ui.panel = undefined;
        await open(require(path.join(dir, `${name}.js`)));
        const html = ui.panel.webview.html;
        for (const m of html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)) new Function(m[1]);
        assert.match(html.replace(/<script[\s\S]*/, ''), /[\u0e00-\u0e7f]/, name);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('package.json holds the menus of every language (npm run menus)', () => {
  const now = require('../package.json');
  assert.deepEqual(menus(structuredClone(now), languages), now);
  const ids = new Set(now.contributes.commands.map((c) => c.command));
  for (const list of Object.values(now.contributes.menus)) for (const x of list) assert(ids.has(x.command), x.command);
  assert.deepEqual(now.contributes.configuration.properties['dbConnect.language'].enum, ['en', ...Object.keys(languages)]);
});
