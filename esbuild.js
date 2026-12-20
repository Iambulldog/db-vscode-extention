// Puts the extension and the libraries it uses in one file, and their licences next to it. Run after tsc.
const fs = require('fs');
const path = require('path');
const { build, buildSync } = require('esbuild');

const options = {
  bundle: true,
  platform: 'node',
  target: 'node18',
  // not there at run time either; the libraries go on without them
  external: ['vscode', '*.node', 'cpu-features', 'pg-native'],
  // names stay: the pages are made from the text of some functions
  minifyWhitespace: true,
  minifySyntax: true,
  legalComments: 'none',
  metafile: true,
  logLevel: 'warning',
};
exports.options = options; // the tests use the same
if (require.main !== module) return;

process.chdir(__dirname);
fs.rmSync('dist', { recursive: true, force: true });

// One file for each language with the texts already in it, and one with the libraries, which they share.
const { translate } = require('./i18n/translate');
const { builtinModules } = require('module');
const languages = ['en', ...fs.readdirSync('i18n').filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5))];
/** properties whose names are the titles of tabs */
const TABS = { inspect: ['Info', 'Tables', 'Columns'], mongoView: ['Documents', 'Validation'] };
const libraries = new Set();
const app = (language) => {
  const texts = language === 'en' ? undefined : JSON.parse(fs.readFileSync(`i18n/${language}.json`, 'utf8'));
  return {
    name: 'app',
    setup(b) {
      b.onResolve({ filter: /^[^./]/ }, ({ path: name, kind }) => {
        if (kind === 'entry-point' || name === 'vscode' || name.startsWith('node:') || builtinModules.includes(name)) return undefined;
        libraries.add(name);
        return { path: name, namespace: 'library' };
      });
      b.onResolve({ filter: /^\.\/libs\.js$/, namespace: 'library' }, () => ({ path: './libs.js', external: true }));
      b.onLoad({ filter: /.*/, namespace: 'library' }, ({ path: name }) => ({ contents: `module.exports = require('./libs.js')[${JSON.stringify(name)}];` }));
      if (texts) {
        b.onLoad({ filter: /[\\/]out[\\/][^\\/]+\.js$/ }, ({ path: file }) => {
          const name = path.basename(file, '.js');
          return { contents: translate(fs.readFileSync(file, 'utf8'), (key) => texts[`${name}|${key}`] ?? texts[key], TABS[name]).replace(/<html lang="en">/g, `<html lang="${language}">`) };
        });
      }
    },
  };
};
const pack = async () => {
await Promise.all(languages.map((l) => build({ ...options, charset: 'utf8', entryPoints: ['out/extension.js'], outfile: `dist/app.${l}.js`, plugins: [app(l)] })));
const { metafile } = buildSync({
  ...options, outfile: 'dist/libs.js',
  stdin: { resolveDir: __dirname, contents: `module.exports = { ${[...libraries].sort().map((l) => `get ${JSON.stringify(l)}() { return require(${JSON.stringify(l)}); }`).join(', ')} };` },
});
fs.writeFileSync('dist/extension.js', `const language = require('vscode').workspace.getConfiguration('dbConnect').get('language');
module.exports = ${languages.slice(1).map((l) => `language === '${l}' ? require('./app.${l}.js') : `).join('')}require('./app.en.js');
`);

const MIT = (who) => `Copyright (c) ${who}

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`;

const packages = new Map();
for (const file of Object.keys(metafile.inputs)) {
  const dir = /^.*node_modules\/(?:@[^/]+\/)?[^/]+/.exec(file)?.[0];
  if (dir) packages.set(dir, JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')));
}
const text = new Set();
const missing = [];
for (const [dir, p] of packages) {
  const files = fs.readdirSync(dir).filter((f) => /^(licen[cs]e|copying|notice|third.?party)/i.test(f) && fs.statSync(path.join(dir, f)).isFile());
  const author = typeof p.author === 'string' ? p.author : p.author?.name ?? '';
  const texts = files.map((f) => fs.readFileSync(path.join(dir, f), 'utf8').trim());
  if (!texts.length && p.license === 'MIT') texts.push(MIT(author || `the authors of ${p.name}`));
  if (!texts.length) missing.push(p.name);
  text.add(`${p.name} ${p.version}\nLicence: ${typeof p.license === 'string' ? p.license : JSON.stringify(p.license ?? p.licenses)}${author ? `\nAuthor: ${author}` : ''}\n\n${texts.join('\n\n')}`);
}
fs.writeFileSync('dist/THIRD_PARTY_LICENSES.txt', `DB Connect contains these libraries.\n\n${[...text].sort().join(`\n\n${'='.repeat(80)}\n\n`)}\n`);
const size = fs.readdirSync('dist').filter((f) => f.endsWith('.js')).reduce((n, f) => n + fs.statSync(`dist/${f}`).size, 0);
console.log(`dist: ${(size / 1048576).toFixed(1)} MB, languages ${languages.join(', ')}, ${text.size} libraries${missing.length ? `; no licence file: ${missing.join(', ')}` : ''}`);
};
pack().catch((e) => { console.error(e); process.exit(1); });
