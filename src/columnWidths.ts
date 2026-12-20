/** Columns of every table on a page can be made wider by dragging the edge of their title. Needs `vscode` of the page. */
export const WIDTHS_CSS = `
  table.sized { table-layout: fixed; }
  table.sized th, table.sized td { max-width: none !important; min-width: 0 !important; overflow: hidden; text-overflow: ellipsis; }
  .sizing, .sizing * { cursor: col-resize !important; user-select: none; }`;

export const WIDTHS_JS = `
(() => {
  const EDGE = 5, LEAST = 28;
  let saved = (vscode.getState() || {}).widths || {};
  const heads = (t) => [...(t.tHead ? t.tHead.rows[0].cells : [])];
  const keyOf = (t) => JSON.stringify(heads(t).map((h) => h.textContent));
  const apply = (t, w) => {
    const hs = heads(t);
    hs.forEach((h, i) => { h.style.boxSizing = 'border-box'; h.style.width = w[i] + 'px'; });
    t.style.width = w.reduce((a, b) => a + b, 0) + 'px'; t.classList.add('sized');
  };
  const now = (t) => heads(t).map((h) => h.getBoundingClientRect().width);
  const loose = (t) => { heads(t).forEach((h) => { h.style.width = ''; }); t.style.width = ''; t.classList.remove('sized'); };
  const keep = (t, w) => {
    saved = Object.fromEntries([...Object.entries(saved), [keyOf(t), w]].slice(-60));
    vscode.setState({ ...(vscode.getState() || {}), widths: saved });
  };
  // the column whose right edge is under the mouse
  const edge = (e) => {
    const th = e.target.closest && e.target.closest('thead th'); if (!th) return;
    const r = th.getBoundingClientRect(), hs = heads(th.closest('table')); let i = hs.indexOf(th);
    if (e.clientX < r.right - EDGE) { if (e.clientX > r.left + EDGE || i < 1) return; i--; }
    return i < 0 ? undefined : { table: th.closest('table'), i };
  };
  let drag, moved = false;
  document.addEventListener('pointermove', (e) => {
    if (drag) {
      moved = true;
      const w = [...drag.from]; w[drag.i] = Math.max(LEAST, w[drag.i] + e.clientX - drag.x);
      drag.to = w; return apply(drag.table, w);
    }
    document.body.classList.toggle('sizing', !e.buttons && !!edge(e));
  });
  document.addEventListener('pointerdown', (e) => {
    moved = false;
    const at = e.button === 0 && edge(e); if (!at) return;
    e.preventDefault(); e.target.setPointerCapture(e.pointerId);
    drag = { ...at, x: e.clientX, from: now(at.table) };
  }, true);
  const end = () => { if (drag && drag.to) keep(drag.table, drag.to); drag = undefined; document.body.classList.remove('sizing'); };
  document.addEventListener('pointerup', end); document.addEventListener('pointercancel', end);
  // a click on the edge does not sort
  document.addEventListener('click', (e) => { if (moved || edge(e)) { if (e.target.closest && e.target.closest('thead th')) e.stopPropagation(); moved = false; } }, true);
  // a double click makes the column as wide as its values need
  document.addEventListener('dblclick', (e) => {
    const at = edge(e); if (!at) return;
    e.stopPropagation();
    const w = now(at.table); loose(at.table); w[at.i] = Math.ceil(now(at.table)[at.i]) + 1; apply(at.table, w); keep(at.table, w);
  }, true);
  const restore = () => { for (const t of document.querySelectorAll('table')) { if (!t.tHead || !t.tHead.rows.length) continue; const k = keyOf(t); if (t.dataset.heads === k && t.classList.contains('sized') && heads(t).every((h) => h.style.width)) continue; t.dataset.heads = k; if (saved[k]) apply(t, saved[k]); else if (t.classList.contains('sized')) loose(t); } };
  new MutationObserver((list) => { if (list.some((m) => m.target.closest && !m.target.closest('tbody'))) restore(); }).observe(document.body, { childList: true, subtree: true });
  restore();
})();`;
