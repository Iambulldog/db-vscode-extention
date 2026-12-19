/** The right-click menu of the result grid. Runs in the page, after the script that defines pending, record, current and setCell. */
export const CELL_MENU_CSS = `
  td.idx { cursor: pointer; user-select: none; }
  tr.sel td { background: var(--vscode-list-activeSelectionBackground) !important; color: var(--vscode-list-activeSelectionForeground); }
  td.at { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  td.fn { font-style: italic; }
  #menu { position: fixed; z-index: 20; min-width: 230px; max-height: calc(100vh - 12px); overflow: auto; box-sizing: border-box; padding: 4px; font-size: 12px; border-radius: 5px;
          color: var(--vscode-menu-foreground, var(--vscode-foreground)); background: var(--vscode-menu-background, var(--vscode-editorWidget-background));
          border: 1px solid var(--vscode-menu-border, var(--vscode-panel-border)); box-shadow: 0 2px 8px var(--vscode-widget-shadow, rgba(0,0,0,.4)); }
  #menu button { display: block; width: 100%; text-align: left; background: none; border: 0; color: inherit; padding: 4px 10px; font: inherit; }
  #menu button:not(:disabled):hover, #menu button:focus { outline: 0; background: var(--vscode-menu-selectionBackground, var(--vscode-list-activeSelectionBackground)); color: var(--vscode-menu-selectionForeground, inherit); }
  #menu hr { border: 0; border-top: 1px solid var(--vscode-menu-separatorBackground, var(--vscode-panel-border)); margin: 4px 0; }
  dialog { color: var(--vscode-foreground); background: var(--vscode-editorWidget-background); border: 1px solid var(--vscode-panel-border); border-radius: 6px; width: min(760px, 90vw); }
  dialog::backdrop { background: rgba(0,0,0,.4); }
  dialog textarea { width: 100%; height: 45vh; box-sizing: border-box; font-family: var(--vscode-editor-font-family); font-size: 12px; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); }
  dialog.fn textarea { height: 60px; } dialog h3 { margin: 0 0 8px; } dialog p { display: flex; gap: 8px; justify-content: flex-end; margin: 10px 0 0; }
  #note { position: fixed; right: 14px; bottom: 14px; z-index: 21; max-width: 60vw; padding: 7px 12px; border-radius: 4px; font-size: 12px; background: var(--vscode-editorWidget-background); border: 1px solid var(--vscode-panel-border); }`;

export const CELL_MENU_HTML = `<div id="menu" role="menu" hidden></div><div id="note" role="status" hidden></div>
<dialog id="ced"><h3 id="cedt"></h3><textarea id="cedv" spellcheck="false" aria-label="Value"></textarea><p><button id="cedc">Cancel</button><button id="ceds" class="primary">OK</button></p></dialog>`;

/** tools: what each block allows, { fn, remove, links } */
export const cellMenuScript = (tools: string) => `
  const TOOLS = ${tools};
  const menu = document.getElementById('menu'), ced = document.getElementById('ced'), cedv = document.getElementById('cedv'), noteBox = document.getElementById('note');
  let noteTimer, lastPick = null, target = null;
  const note = (t) => { noteBox.textContent = t; noteBox.hidden = false; clearTimeout(noteTimer); noteTimer = setTimeout(() => noteBox.hidden = true, 3500); };
  const rowOf = (td) => td.parentElement.rowIndex - 1, colOf = (td) => td.cellIndex - 1;
  const editsOf = (b) => [...(pending.get(b) || new Map()).values()].map((x) => ({ row: x.row, col: x.col, value: x.value, ...(x.fn ? { fn: true } : {}) }));
  const hideMenu = () => { menu.hidden = true; if (target) target.classList.remove('at'); };
  const openEditor = (td, fn) => {
    const can = td.classList.contains('ed'), cur = can ? current(td) : td.querySelector('.null') ? null : td.textContent;
    const name = td.closest('table').querySelectorAll('th')[td.cellIndex].textContent;
    ced.className = fn ? 'fn' : '';
    document.getElementById('cedt').textContent = fn ? name + ' = function or expression, for example NOW()' : name + (can ? '' : ' (read-only)');
    cedv.value = fn ? (td.dataset.fn || '') : cur == null ? '' : cur; cedv.readOnly = !can; const before = cedv.value;
    document.getElementById('ceds').hidden = !can;
    document.getElementById('ceds').onclick = () => {
      ced.close();
      if (fn) { if (cedv.value.trim()) record(td, cedv.value.trim(), true); }
      // nothing typed: NULL stays NULL
      else if (cedv.value !== before) record(td, cedv.value);
    };
    ced.showModal(); cedv.focus();
  };
  document.getElementById('cedc').onclick = () => ced.close();
  cedv.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); document.getElementById('ceds').click(); } });

  const items = (td) => {
    const s = sec(td), b = s.dataset.b, t = TOOLS[b] || {}, can = td.classList.contains('ed'), cell = colOf(td) >= 0, isNew = td.parentElement.classList.contains('new');
    const picked = [...td.closest('tbody').querySelectorAll('tr.sel')].map((r) => r.rowIndex - 1);
    const rows = picked.includes(rowOf(td)) ? picked : [rowOf(td)], many = rows.length > 1 ? ' (' + rows.length + ' rows)' : '';
    const send = (op, x) => () => vscode.postMessage({ type: 'cell', op, block: +b, rows, row: rowOf(td), col: colOf(td), edits: editsOf(b).filter((e) => rows.includes(e.row)), ...x });
    const cur = can ? current(td) : null, change = (f) => () => record(td, f(cur));
    const text = can && typeof cur === 'string' && !td.dataset.fn, dirty = td.classList.contains('dirty');
    const tds = td.parentElement.children, filled = (c) => tds[c + 1] && !(tds[c + 1].firstElementChild && tds[c + 1].firstElementChild.className === 'null' && /^(NULL|default)$/.test(tds[c + 1].textContent));
    const links = isNew ? [] : (t.links || []).filter((l) => l.at.includes(colOf(td)));
    return [
      ...links.map((l) => ['Open row in ' + l.to + (l.columns.length > 1 ? ' (' + l.columns.join(', ') + ')' : ''), () => follow(td, l.name), l.at.every(filled)]),
      ...(links.length ? [null] : []),
      [can ? 'Edit value…' : 'View value…', () => openEditor(td, false), cell && !td.dataset.fn],
      null,
      ['Set to NULL', () => record(td, null), can && (cur !== null || dirty)],
      ...(t.fn ? [['Set to function or expression…', () => openEditor(td, true), can]] : []),
      ['Set to empty text', () => record(td, ''), can && cur !== ''],
      ['Undo this change', () => record(td, original(td)), dirty],
      ...(isNew ? [['Clear new row', () => td.parentElement.querySelectorAll('td.dirty').forEach((x) => record(x, undefined)), !!td.parentElement.querySelector('td.dirty')]] : []),
      ...(t.remove && !isNew ? [['Delete row…' + many, send('remove'), !(pending.get(b) || { size: 0 }).size, 'Apply or discard your changes first']] : []),
      null,
      ['Load value from file…', send('load'), can],
      ['Save value to file…', send('save'), cell && !td.dataset.fn],
      null,
      ['Copy value', send('copy', { style: 'value' }), cell],
      ['Copy value, quoted', send('copy', { style: 'valueQuoted' }), cell],
      ['Paste value', send('paste'), can],
      null,
      ['Copy row' + many, send('copy', { style: 'row' }), true],
      ['Copy row with names', send('copy', { style: 'rowNames' }), true],
      ['Copy row, unquoted', send('copy', { style: 'rowPlain' }), true],
      ['Copy row with names, unquoted', send('copy', { style: 'rowNamesPlain' }), true],
      ['Copy row with names, tab separated', send('copy', { style: 'rowNamesTabs' }), true],
      ['Copy row, tab separated', send('copy', { style: 'rowTabs' }), true],
      ['Paste row', send('pasteRow'), !!td.parentElement.querySelector('td.ed')],
      null,
      ['Capitalize', change((v) => v.toLowerCase().replace(/(^|[^\\p{L}\\p{N}\\p{M}'])(\\p{L})/gu, (m, a, c) => a + c.toUpperCase())), text],
      ['lowercase', change((v) => v.toLowerCase()), text],
      ['UPPERCASE', change((v) => v.toUpperCase()), text],
    ];
  };
  document.addEventListener('contextmenu', (e) => {
    if (e.target.closest('#menu')) return e.preventDefault();
    let td = e.target.closest('tbody td'); if (!td || !sec(td)) return;
    e.preventDefault(); e.stopPropagation();
    const input = td.querySelector('input'); if (input) input.finish(true); // keeps what was typed
    hideMenu(); target = td; td.classList.add('at');
    menu.replaceChildren(...items(td).map((x) => {
      if (!x) return document.createElement('hr');
      const n = document.createElement('button'); n.textContent = x[0]; n.disabled = !x[2]; if (!x[2] && x[3]) n.title = x[3];
      n.setAttribute('role', 'menuitem'); n.onclick = () => { hideMenu(); x[1](); }; return n;
    }));
    menu.hidden = false;
    menu.style.left = Math.max(4, Math.min(e.clientX, innerWidth - menu.offsetWidth - 4)) + 'px';
    menu.style.top = Math.max(4, Math.min(e.clientY, innerHeight - menu.offsetHeight - 4)) + 'px';
    const first = menu.querySelector('button:not(:disabled)'); if (first) first.focus({ preventScroll: true });
  }, true);
  menu.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); return hideMenu(); }
    const d = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0; if (!d) return;
    e.preventDefault(); const l = [...menu.querySelectorAll('button:not(:disabled)')]; l[(l.indexOf(document.activeElement) + d + l.length) % l.length].focus();
  });
  document.addEventListener('mousedown', (e) => { if (!menu.hidden && !e.target.closest('#menu')) hideMenu(); }, true);
  document.addEventListener('scroll', (e) => { if (e.target !== menu) hideMenu(); }, true);
  window.addEventListener('blur', hideMenu);
  // the row number selects rows; Shift selects a range
  document.addEventListener('click', (e) => {
    const td = e.target.closest('tbody tr:not(.new) td.idx'); if (!td) return;
    const tr = td.parentElement, all = [...tr.parentElement.children];
    if (e.shiftKey && lastPick && lastPick.parentElement === tr.parentElement) {
      const [x, y] = [all.indexOf(lastPick), all.indexOf(tr)].sort((p, q) => p - q); all.slice(x, y + 1).forEach((r) => r.classList.add('sel')); getSelection().removeAllRanges();
    } else { tr.classList.toggle('sel'); lastPick = tr; }
  });
  window.addEventListener('message', (e) => {
    const m = e.data;
    if (m.type === 'note') note(m.text);
    if (m.type !== 'fill') return;
    const s = document.querySelector('section[data-b="' + m.block + '"]'); if (!s) return;
    let skipped = 0;
    for (const c of m.cells) { const td = s.querySelector('td.ed[data-r="' + c.row + '"][data-c="' + c.col + '"]'); if (td) record(td, c.value); else skipped++; }
    if (skipped) note(skipped + ' read-only column(s) were skipped.');
  });`;
