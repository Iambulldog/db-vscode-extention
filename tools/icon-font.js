// Draws the icons of the sidebar and the status bar and writes them to media/icons.woff.
// VS Code gives such icons the colors of the theme. Run with: node tools/icon-font.js
const fs = require('fs');
const path = require('path');

const circle = (x, y, r, q = r) => { const k = 0.5523; return `M${x - r} ${y}C${x - r} ${y - q * k} ${x - r * k} ${y - q} ${x} ${y - q}C${x + r * k} ${y - q} ${x + r} ${y - q * k} ${x + r} ${y}C${x + r} ${y + q * k} ${x + r * k} ${y + q} ${x} ${y + q}C${x - r * k} ${y + q} ${x - r} ${y + q * k} ${x - r} ${y}Z`; };
const pill = (x, y, w, h) => { const r = h / 2, k = r * 0.4477; return `M${x + r} ${y}L${x + w - r} ${y}C${x + w - k} ${y} ${x + w} ${y + k} ${x + w} ${y + r}C${x + w} ${y + h - k} ${x + w - k} ${y + h} ${x + w - r} ${y + h}L${x + r} ${y + h}C${x + k} ${y + h} ${x} ${y + h - k} ${x} ${y + r}C${x} ${y + k} ${x + k} ${y} ${x + r} ${y}Z`; };
const band = (y) => `M3 ${y}C5 ${y + 1.9} 8.5 ${y + 2.6} 12 ${y + 2.6}C15.5 ${y + 2.6} 19 ${y + 1.9} 21 ${y}L21 ${y + 3}C21 ${y + 5} 17 ${y + 6.4} 12 ${y + 6.4}C7 ${y + 6.4} 3 ${y + 5} 3 ${y + 3}Z`;

/** On a square of 24: what is filled, and what is cut out of it. */
const ICONS = {
  // the mark of DB Connect, as in media/logo.svg
  logo: { code: 0xe000, fill: [pill(2, 3.2, 12.6, 4.4), pill(2, 9.8, 15.6, 4.4), pill(2, 16.4, 12.6, 4.4), circle(21, 12, 1.9)], cut: [circle(5, 12, 0.9)] },
  // a dolphin
  mysql: { code: 0xe001, fill: ['M23 11.6C21.9 10.9 20.9 10.4 19.9 9.7C18.7 6.6 15.8 4.8 12.8 4.7C12.1 3 10.4 1.9 8.4 1.7C9.3 2.9 9.5 4.2 9.1 5.6C5.6 7.3 3.8 11 4 15.2C3.4 16.6 2.2 17.5 .8 18C2.5 18.8 4 18.6 5.2 17.9C5.6 19.4 6.5 21 8.3 22C8.4 20 8 18.1 7 16.4C7.1 13.6 8.6 12 10.9 11.8C11 13.6 10.6 15.2 9.6 16.6C12.2 16 13.9 14.3 14.5 12.1C17 12.8 20 13.1 23 11.6Z'], cut: [circle(17, 8.9, 0.95)] },
  // a sea lion
  mariadb: { code: 0xe002, fill: ['M22.6 7.2C21.6 8 20.4 8.5 19.2 8.6C19 11.2 18.2 13.3 17 15C18 16.7 19.4 18 21.2 18.9C18.6 19.9 15.8 19.4 13.8 18C11.5 19.8 8.7 20.6 5.9 20.2C4.6 21.3 3 21.8 1 21.6C1.9 20.6 2.4 19.5 2.5 18.3C2.2 17 1.5 16 .6 15.1C2.8 15 4.6 15.6 5.8 17C9 15.9 10.5 13 11.2 9.4C12 5.2 14.2 2.6 17.4 2.6C19.6 2.6 21 3.9 21.4 5.5C22.2 5.8 22.7 6.4 22.6 7.2Z'], cut: [circle(17.7, 6, 0.95)] },
  // the head of an elephant
  postgres: {
    code: 0xe003,
    fill: [
      'M6.9 3.2C3.2 2.4 .8 4.8 .8 8.6C.8 12.8 3.4 16.2 6.9 15.5C5.3 12.2 4.9 7 6.9 3.2Z', 'M17.1 3.2C20.8 2.4 23.2 4.8 23.2 8.6C23.2 12.8 20.6 16.2 17.1 15.5C18.7 12.2 19.1 7 17.1 3.2Z',
      'M12 2.2C15.3 2.2 17.2 4.7 17.2 8.4C17.2 11.6 16.1 13.6 15.2 15.4C14.6 16.8 14.5 18 14.6 18.9C14.7 19.7 15.2 20.1 15.8 20.1C16.5 20.1 16.9 19.6 17 18.7L19.2 18.7C19.2 21 17.8 22.4 15.7 22.4C12 22.4 10.2 19.6 9.4 16.4C8.6 14.2 6.8 12.2 6.8 8.4C6.8 4.7 8.7 2.2 12 2.2Z',
    ],
    cut: [circle(9.7, 9, 1), circle(14.3, 9, 1)],
  },
  // a leaf
  mongodb: { code: 0xe004, fill: ['M12 .8C13 4 19 6.8 19 12.8C19 17 16.2 19.2 13 20.6L12.7 23.4L11.3 23.4L11 20.6C7.8 19.2 5 17 5 12.8C5 6.8 11 4 12 .8Z'], cut: ['M12 6.5L12.6 18.8L11.4 18.8Z'] },
  // layers
  redis: { code: 0xe005, fill: ['M12 2L23 6.9L12 11.8L1 6.9Z', 'M1 9.6L12 14.5L23 9.6L23 12L12 16.9L1 12Z', 'M1 14.7L12 19.6L23 14.7L23 17.1L12 22L1 17.1Z'], cut: [circle(12, 6.9, 3, 1.3)] },
  // a cylinder of three parts
  sqlserver: { code: 0xe006, fill: [circle(12, 4.6, 9, 3.1), band(6.9), band(11.8), band(16.7)], cut: [] },
  // a wide ring
  oracle: { code: 0xe007, fill: [pill(1, 5.5, 22, 13)], cut: [pill(4, 8.5, 16, 7)] },
};

/** Curves become short lines: far below one pixel at the sizes that are used. */
function lines(d) {
  const t = d.match(/[MLCZ]|-?\d*\.?\d+/g);
  const p = [];
  for (let i = 0, c; i < t.length;) {
    if (/[A-Z]/.test(t[i])) c = t[i++];
    if (c === 'Z') break;
    const n = t.slice(i, (i += c === 'C' ? 6 : 2)).map(Number);
    if (c !== 'C') { p.push(n); continue; }
    const [x, y] = p[p.length - 1];
    for (let k = 1; k <= 10; k++) {
      const s = k / 10, r = 1 - s, f = (a, b, e, g) => r * r * r * a + 3 * r * r * s * b + 3 * r * s * s * e + s * s * s * g;
      p.push([f(x, n[0], n[2], n[4]), f(y, n[1], n[3], n[5])]);
    }
  }
  return p;
}
const EM = 1200, UNIT = EM / 24;
/** outlines go clockwise and holes the other way */
function contour(d, hole) {
  const p = lines(d).map(([x, y]) => [Math.round(x * UNIT), Math.round(EM - y * UNIT)]).filter((a, i, all) => { const b = all[(i + 1) % all.length]; return a[0] !== b[0] || a[1] !== b[1]; });
  const area = p.reduce((s, [x, y], i) => { const [u, v] = p[(i + 1) % p.length]; return s + x * v - u * y; }, 0);
  return (area > 0) === !!hole ? p : p.reverse();
}

const u16 = (...v) => Buffer.from(v.flatMap((x) => [(x >> 8) & 255, x & 255]));
const u32 = (...v) => Buffer.concat(v.map((x) => { const b = Buffer.alloc(4); b.writeUInt32BE(x >>> 0); return b; }));
const padded = (b) => Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4)]);
const sum = (b) => { const p = padded(b); let s = 0; for (let i = 0; i < p.length; i += 4) s = (s + p.readUInt32BE(i)) >>> 0; return s; };

function glyph(contours) {
  if (!contours.length) return Buffer.alloc(0);
  const all = contours.flat();
  const xs = all.map((p) => p[0]), ys = all.map((p) => p[1]);
  let n = -1, x = 0, y = 0;
  const dx = [], dy = [];
  for (const p of all) { dx.push(p[0] - x); dy.push(p[1] - y); [x, y] = p; }
  // flags: 1 on the line, 0x40 parts may overlap
  return padded(Buffer.concat([u16(contours.length, Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)), u16(...contours.map((c) => (n += c.length))), u16(0), Buffer.from(all.map((_, i) => (i ? 1 : 0x41))), u16(...dx), u16(...dy)]));
}

function build() {
  const list = Object.values(ICONS);
  const shapes = [[], ...list.map((i) => [...i.fill.map((d) => contour(d)), ...i.cut.map((d) => contour(d, true))])];
  const glyphs = shapes.map(glyph);
  const at = [0];
  for (const g of glyphs) at.push(at[at.length - 1] + g.length);
  const count = glyphs.length, first = list[0].code, last = list[list.length - 1].code;
  // one run of codes, then the end mark
  const map = u16(4, 32, 0, 4, 4, 1, 0, last, 0xffff, 0, first, 0xffff, 1 - first, 1, 0, 0);
  const names = [[1, 'DB Connect Icons'], [2, 'Regular'], [3, 'DB Connect Icons'], [4, 'DB Connect Icons'], [5, 'Version 1.0'], [6, 'DBConnectIcons']].map(([id, s]) => [id, Buffer.from(s, 'utf16le').swap16()]);
  let off = 0;
  const records = names.map(([id, b]) => { const r = u16(3, 1, 0x409, id, b.length, off); off += b.length; return r; });
  const tables = {
    'OS/2': Buffer.concat([u16(4, EM, 400, 5, 0, 650, 600, 0, 75, 650, 600, 0, 350, 60, 300, 0), Buffer.alloc(10), u32(0, 0x10000000, 0, 0), Buffer.from('DBCN'), u16(0x40, first, last, EM, 0, 0, EM, 0), u32(1, 0), u16(600, 800, 0, 32, 1)]),
    cmap: Buffer.concat([u16(0, 1, 3, 1), u32(12), map]),
    glyf: Buffer.concat(glyphs),
    head: Buffer.concat([u32(0x10000, 0x10000, 0, 0x5f0f3cf5), u16(3, EM), Buffer.alloc(16), u16(0, 0, EM, EM, 0, 8, 2, 1, 0)]),
    hhea: Buffer.concat([u32(0x10000), u16(EM, 0, 0, EM, 0, 0, EM, 1, 0, 0, 0, 0, 0, 0, 0, count)]),
    hmtx: u16(...shapes.flatMap((c) => [EM, c.length ? Math.min(...c.flat().map((p) => p[0])) : 0])),
    loca: u32(...at),
    maxp: Buffer.concat([u32(0x10000), u16(count, Math.max(...shapes.map((c) => c.flat().length)), Math.max(...shapes.map((c) => c.length)), 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0)]),
    name: Buffer.concat([u16(0, names.length, 6 + 12 * names.length), ...records, ...names.map((n) => n[1])]),
    post: Buffer.concat([u32(0x30000, 0), u16(0, 0), u32(1, 0, 0, 0, 0)]),
  };
  const tags = Object.keys(tables);
  const log = Math.floor(Math.log2(tags.length)), range = 16 * 2 ** log;
  const size = tags.reduce((n, t) => n + 16 + padded(tables[t]).length, 12);
  // the checksum of the whole font, as if it was an ordinary font file
  let p = 12 + 16 * tags.length;
  const dir = Buffer.concat([u32(0x10000), u16(tags.length, range, log, tags.length * 16 - range), ...tags.map((t) => { const r = Buffer.concat([Buffer.from(t.padEnd(4)), u32(sum(tables[t]), p, tables[t].length)]); p += padded(tables[t]).length; return r; })]);
  const sums = tags.map((t) => sum(tables[t]));
  tables.head.writeUInt32BE((0xb1b0afba - sum(Buffer.concat([dir, ...tags.map((t) => padded(tables[t]))]))) >>> 0, 8);
  // woff, with the tables not compressed: the file is small, and always the same
  p = 44 + 20 * tags.length;
  const entries = tags.map((t, i) => { const n = tables[t].length; const r = Buffer.concat([Buffer.from(t.padEnd(4)), u32(p, n, n, sums[i])]); p += padded(tables[t]).length; return r; });
  return Buffer.concat([Buffer.from('wOFF'), u32(0x10000, p), u16(tags.length, 0), u32(size), u16(1, 0), u32(0, 0, 0, 0, 0), ...entries, ...tags.map((t) => padded(tables[t]))]);
}

module.exports = { ICONS, build };
if (require.main === module) fs.writeFileSync(path.join(__dirname, '..', 'media', 'icons.woff'), build());
