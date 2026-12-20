// Puts the texts of another language into the compiled code, before it is packed.
// Only texts that are written in the code are replaced, never a value at run time: a table named "Index" keeps its name.
const ts = require('typescript');

const esc = (s) => s.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${');
/** stands for the n-th ${…} while a text is looked at */
const mark = (i) => `\uE000${i}\uE001`;
const MARK = /\uE000(\d+)\uE001/g;
const IS_PAGE = /<(?:div|p|h1|h2|style|header|label|button|span|table|b|option|small|details|section|!DOCTYPE)\b/i;
const IS_CODE = /vscode\.postMessage|document\.|addEventListener|=> \{|\$\('/;

/**
 * `find(key, kind)` gives the other text, or undefined to leave it. A key holds {0}, {1} for the values in it.
 * kind: text (a string), html (between tags or in an attribute).
 * `names`: names of properties that are shown as well, such as the titles of tabs.
 */
function translate(code, find, names = []) {
  const source = ts.createSourceFile('x.js', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const edits = [];
  const skip = (n) => {
    const p = n.parent;
    return (ts.isPropertyAssignment(p) && p.name === n) || ts.isImportDeclaration(p) || ts.isExpressionStatement(p) || ts.isTaggedTemplateExpression(p) ||
      (ts.isCallExpression(p) && p.expression.getText() === 'require') || (ts.isElementAccessExpression(p) && p.argumentExpression === n);
  };
  const visit = (n) => {
    if (ts.isPropertyAssignment(n) && names.includes(n.name.text)) edits.push([n.name.getStart(), n.name.end, '[`' + esc(one(n.name.text, find, 'text')) + '`]']);
    if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && !skip(n)) {
      const t = whole(n.text, find, names);
      if (t !== n.text) edits.push([n.getStart(), n.end, '`' + esc(t) + '`']);
      return;
    }
    if (ts.isTemplateExpression(n) && !skip(n)) {
      const inner = n.templateSpans.map((s) => translate0(s.expression, find));
      const text = n.head.text + n.templateSpans.map((s, i) => mark(i) + s.literal.text).join('');
      const t = whole(text, find, names);
      edits.push([n.getStart(), n.end, '`' + esc(t).replace(MARK, (_, i) => '${' + inner[i] + '}') + '`']);
      return;
    }
    ts.forEachChild(n, visit);
  };
  const translate0 = (node) => {
    const from = edits.length;
    visit(node);
    return apply(code, edits.splice(from), node.getStart(), node.end);
  };
  visit(source);
  return apply(code, edits, 0, code.length);
}

function apply(code, edits, from, to) {
  let out = '';
  let at = from;
  for (const [a, b, t] of edits.sort((x, y) => x[0] - y[0])) {
    out += code.slice(at, a) + t;
    at = b;
  }
  return out + code.slice(at, to);
}

function whole(text, find, names) {
  if (IS_PAGE.test(text)) return page(text, find, names);
  if (text.includes('\n') && IS_CODE.test(text)) return script(text, find, names);
  return one(text, find, 'text');
}

/** the script of a page is code in a string; a value that was put into it is a name while it is read */
function script(text, find, names) {
  return translate(text.replace(MARK, '__v$1__'), find, names).replace(/__v(\d+)__/g, (_, i) => mark(i));
}

function page(text, find, names) {
  return text.split(/(<style\b[\s\S]*?<\/style>|<script\b[\s\S]*?<\/script>)/i).map((part) => {
    if (/^<style/i.test(part)) return part;
    const s = /^(<script\b[^>]*>)([\s\S]*)(<\/script>)$/i.exec(part);
    if (s) return s[1] + script(s[2], find, names) + s[3];
    return part.split(/(<[a-z!/](?:[^<>"]|"[^"]*")*>)/i).map((x) => {
      if (/^<[a-z!/]/i.test(x)) return x.replace(/(\s(?:title|placeholder|aria-label|alt)=")([^"]*)(")/g, (_, a, b, c) => a + one(b, find, 'html') + c);
      return one(x, find, 'html');
    }).join('');
  }).join('');
}

function one(text, find, kind) {
  const [, before, body, after] = kind === 'html' ? /^(\s*)([\s\S]*?)(\s*)$/.exec(text) : [0, '', text, ''];
  if (!/\p{L}/u.test(body.replace(MARK, ''))) return text;
  // the same value keeps its number, so a text can put them in another order
  const order = [];
  const key = body.replace(MARK, (_, i) => `{${order.push(i) - 1}}`);
  const t = find(key, kind);
  return t === undefined ? text : before + t.replace(/\{(\d+)\}/g, (all, i) => (order[i] === undefined ? all : mark(order[i]))) + after;
}

module.exports = { translate };
