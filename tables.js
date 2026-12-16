'use strict';
/* =====================================================================
   tables.js — "Tables" mode: browse the selected database's tables and
   views (sort, search, page, follow foreign keys, see the structure) and,
   only while Editing is switched on, change cells, add rows and delete rows.
   ===================================================================== */

const TB = {
  dbid: null, dbname: '', tables: [], info: null, backup: null,
  cur: null, view: 'data', offset: 0, limit: +(localStorage.getItem('xray.tb.limit') || 100),
  order: null, dir: 'asc', q: '', filter: null, selFirst: false,
  data: null, sel: -1, selRow: null, adding: false,
  editing: false, log: [], dirty: false, seq: 0, rseq: 0, keepScroll: false,
};
const ICON_GRID = '<svg class="lesson__mark" width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.3"><rect x="1.5" y="2" width="11" height="10" rx="1.6"/><path d="M1.5 5.5h11M1.5 8.8h11M5.2 5.5V12"/></svg>';
const ICON_EYE = '<svg class="lesson__mark" width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M1 7s2.2-4 6-4 6 4 6 4-2.2 4-6 4-6-4-6-4Z"/><circle cx="7" cy="7" r="1.8"/></svg>';
const ICON_KEY = '<svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="3.8" cy="6" r="2.3"/><path d="M6.1 6H11M9.2 6v2M10.7 6v1.5"/></svg>';
const ICON_LINK = '<svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M2 6h7.5M7 3.5 9.5 6 7 8.5"/></svg>';

const curT = () => TB.tables.find(t => t.name === TB.cur);
const colMeta = name => (curT()?.cols || []).find(c => c.name === name) || { name, type: '', aff: 'BLOB' };
const keyEq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const isBlob = v => v != null && typeof v === 'object' && '$blob' in v;
const sameName = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
function valText(v) {
  if (v == null) return '';
  if (typeof v === 'object') return '$int' in v ? v.$int : '';
  return String(v);
}
function keyText(t, k) {
  if (!k || !t.key) return '';
  return (t.key.kind === 'rowid' ? 'rowid ' : '') + k.map(valText).join(', ');
}
/* Text typed into a field becomes a number when the column has numeric affinity
   (SQLite would convert it anyway; this keeps the comparison with the old value exact). */
function parseVal(s, col) {
  const x = s.trim();
  if (['INTEGER', 'REAL', 'NUMERIC'].includes(col.aff) && /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(x)) {
    if (/^-?\d+$/.test(x) && !Number.isSafeInteger(Number(x))) return { $int: x.replace(/^(-?)0+(?=\d)/, '$1') };
    return Number(x);
  }
  return s;
}
function fkFor(t, colName) { return (t.fks || []).find(f => f.from === colName); }
function parentCol(fk) {
  const p = TB.tables.find(t => sameName(t.name, fk.table));
  if (!p) return null;
  return { table: p, col: fk.to || (p.cols.find(c => c.pk) || {}).name };
}
function qid(n) { return /^[A-Za-z_][A-Za-z0-9_]*$/.test(n) ? n : '"' + n.replace(/"/g, '""') + '"'; }
function blobPreview(v) {
  const hex = v.$blob.match(/../g) || [];
  return `BLOB, ${plural(v.n, 'byte')}: ${hex.slice(0, 24).join(' ')}${v.n > 24 ? ' …' : ''}`;
}

function toast(msg, kind) {
  const el = $('#toast');
  el.textContent = msg;
  el.className = 'toast is-on' + (kind ? ' ' + kind : '');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => el.classList.remove('is-on'), kind === 'err' ? 6500 : 3200);
}
function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }

/* ---------------- mode switch ---------------- */
function isTables() { return document.documentElement.dataset.mode === 'tables'; }
function setMode(m) {
  const tables = m === 'tables';
  if (tables) document.documentElement.dataset.mode = 'tables'; else delete document.documentElement.dataset.mode;
  localStorage.setItem('xray.mode', tables ? 'tables' : 'xray');
  $('#modeXray').classList.toggle('is-on', !tables);
  $('#modeTables').classList.toggle('is-on', tables);
  $('#modeXray').setAttribute('aria-selected', String(!tables));
  $('#modeTables').setAttribute('aria-selected', String(tables));
  if (tables) {
    // the Execute stage may have folded the sidebar away; Tables wants it
    if (S.autoSide) { delete document.documentElement.dataset.side; S.autoSide = false; }
    if (TB.dbid !== $('#db').value) loadTables();
  } else if (TB.dirty) {
    TB.dirty = false;
    loadExamples(false); // the data changed: refresh the example values
  }
}
function tablesDbChanged() {
  Object.assign(TB, { editing: false, log: [], cur: null, dbid: null, backup: null, adding: false });
  if (isTables()) loadTables();
}

function initTables() {
  $('#modeXray').onclick = () => setMode('xray');
  $('#modeTables').onclick = () => setMode('tables');
  $('#tbFind').oninput = buildTableList;
  $('#tbSearch').oninput = debounce(() => {
    TB.q = $('#tbSearch').value; TB.offset = 0; TB.sel = -1; TB.selRow = null;
    loadRows();
  }, 260);
  $('#tbViewData').onclick = () => { TB.view = 'data'; renderTbBar(); renderGrid(); renderPager(); };
  $('#tbViewStruct').onclick = () => { TB.view = 'structure'; renderTbBar(); renderGrid(); renderPager(); };
  $('#tbAdd').onclick = startAdd;
  $('#tbXray').onclick = xrayThis;
  $('#tbRefresh').onclick = () => loadTables(true);
  renderEditCard();
}

/* ---------------- loading ---------------- */
async function loadTables(keep) {
  const id = $('#db').value;
  if (!id) return;
  const seq = ++TB.seq;
  TB.dbid = id;
  $('#tbList').replaceChildren(h('div', { class: 'status' }, h('span', { class: 'spin' }), 'reading the schema…'));
  let r;
  try {
    r = await api(`/api/tables?db=${encodeURIComponent(id)}`);
  } catch (e) {
    if (seq !== TB.seq) return;
    if (/unknown database/.test(e.message)) { TB.dbid = null; return refreshDbs(); }
    $('#tbList').replaceChildren(h('div', { class: 'status err' }, 'Could not read this database: ' + e.message));
    return;
  }
  if (seq !== TB.seq) return;
  Object.assign(TB, { tables: r.tables, info: r.info, dbname: r.db, backup: r.backup });
  buildTableList();
  renderDbCard();
  renderEditCard();
  const saved = localStorage.getItem('xray.tb.' + id);
  const want = [keep && TB.cur, saved, TB.tables[0]?.name].find(n => n && TB.tables.some(t => t.name === n));
  if (want) openTable(want, { keep: !!keep && want === TB.cur });
  else renderNoTables();
}

function openTable(name, o = {}) {
  if (!o.keep) {
    Object.assign(TB, { offset: 0, order: null, dir: 'asc', q: '', filter: o.filter || null, selFirst: !!o.filter, sel: -1, selRow: null, adding: false });
    $('#tbSearch').value = '';
  }
  TB.cur = name;
  localStorage.setItem('xray.tb.' + TB.dbid, name);
  for (const li of $('#tbList').querySelectorAll('.lesson')) li.classList.toggle('is-current', li.dataset.name === name);
  $('#tbGrid').scrollTo(0, 0);
  renderTbHead();
  loadRows();
}

async function loadRows(selKey) {
  const t = curT();
  if (!t) return;
  renderTbBar();
  if (t.error) {
    TB.data = null;
    $('#tbGrid').replaceChildren(h('div', { class: 'banner tb-msg' }, 'SQLite could not read this object: ' + t.error));
    renderPager(); renderInspector();
    return;
  }
  const seq = ++TB.rseq;
  const p = { db: TB.dbid, table: t.name, offset: TB.offset, limit: TB.limit };
  if (TB.order) Object.assign(p, { order: TB.order, dir: TB.dir });
  if (TB.q) p.q = TB.q;
  if (TB.filter) Object.assign(p, { fcol: TB.filter.col, fval: JSON.stringify(TB.filter.val) });
  $('#tbGrid').classList.add('is-loading');
  let r;
  try {
    r = await api('/api/rows?' + new URLSearchParams(p));
  } catch (e) {
    if (seq === TB.rseq) {
      $('#tbGrid').classList.remove('is-loading');
      $('#tbGrid').replaceChildren(h('div', { class: 'banner tb-msg' }, e.message));
    }
    return;
  }
  if (seq !== TB.rseq) return;
  $('#tbGrid').classList.remove('is-loading');
  TB.data = r;
  if (selKey) TB.sel = r.keys.findIndex(k => keyEq(k, selKey));
  else if (TB.selFirst && r.rows.length) TB.sel = 0;
  else if (TB.sel >= r.rows.length) TB.sel = -1;
  if (TB.sel >= 0) TB.selRow = null;
  TB.selFirst = false;
  renderGrid();
  renderPager();
  renderInspector();
}

/* ---------------- sidebar ---------------- */
function buildTableList() {
  const nav = $('#tbList');
  nav.innerHTML = '';
  const f = $('#tbFind').value.trim().toLowerCase();
  const groups = [['Tables', 'blue', TB.tables.filter(t => t.type === 'table')], ['Views', 'violet', TB.tables.filter(t => t.type === 'view')]];
  let gi = 0;
  for (const [name, color, list] of groups) {
    if (!list.length) continue;
    gi++;
    const items = list.filter(t => !f || t.name.toLowerCase().includes(f));
    const mod = h('div', { class: 'mod is-open' });
    const head = h('button', { class: 'mod__head', 'aria-expanded': 'true' });
    head.innerHTML = ICON_CHEV + ICON_FOLDER.replace('class="folder"', `class="folder folder--${color}"`);
    head.append(h('span', null, `${String(gi).padStart(2, '0')} ${name}`), h('span', { class: 'mod__count' }, String(list.length)));
    head.onclick = () => { const open = mod.classList.toggle('is-open'); head.setAttribute('aria-expanded', String(open)); };
    const ul = h('ul', { class: 'mod__lessons' });
    for (const t of items) {
      const btn = h('button', { title: t.error ? t.error : `${t.name}: ${t.rows == null ? '?' : plural(t.rows, 'row')}, ${plural(t.cols.length, 'column')}`, onclick: () => openTable(t.name) });
      btn.innerHTML = t.type === 'view' ? ICON_EYE : ICON_GRID;
      btn.append(h('span', { class: 'lesson__title' }, t.name), h('span', { class: 'lesson__meta' }, t.rows == null ? '?' : fmtN(t.rows)));
      ul.append(h('li', { class: 'lesson' + (t.name === TB.cur ? ' is-current' : ''), 'data-name': t.name }, btn));
    }
    if (!items.length) ul.append(h('li', { class: 'lesson small' }, 'no match'));
    mod.append(head, h('div', { class: 'mod__body' }, ul));
    nav.append(mod);
  }
  if (!TB.tables.length) nav.append(h('div', { class: 'small', style: { padding: '4px' } }, 'This database has no tables or views yet.'));
  const nt = TB.tables.filter(t => t.type === 'table').length, nv = TB.tables.length - nt;
  $('#tbCount').textContent = `${plural(nt, 'table')}${nv ? ' · ' + plural(nv, 'view') : ''}`;
}
function renderDbCard() {
  const i = TB.info;
  $('#tbDbCard').replaceChildren(numbersCard(TB.dbname, [
    ['File size', fmtBytes(i.size)], ['Page size', `${fmtN(i.page_size)} B`], ['Pages', fmtN(i.page_count)],
    ['Free pages', fmtN(i.freelist_count)], ['Encoding', i.encoding], ['Journal mode', i.journal_mode]]));
}

/* ---------------- head, toolbar, pager ---------------- */
function renderTbHead() {
  const t = curT();
  $('#tbCrumb').innerHTML = `${esc(TB.dbname)} <span>/</span> ${t.type === 'view' ? 'views' : 'tables'} <span>/</span> ${esc(t.name)}`;
  $('#tbTitle').textContent = t.name;
  const tags = [h('span', { class: 'tag tag--x' }, t.rows == null ? '? rows' : plural(t.rows, 'row')),
    h('span', { class: 'tag tag--sand' }, plural(t.cols.length, 'column'))];
  if (t.type === 'view') tags.push(h('span', { class: 'tag tag--violet' }, 'view'));
  else if (t.virtual) tags.push(h('span', { class: 'tag tag--violet' }, 'virtual'));
  else if (!t.rowid) tags.push(h('span', { class: 'tag tag--c' }, 'WITHOUT ROWID'));
  if (!t.editable) tags.push(h('span', { class: 'tag tag--warn' }, 'read-only'));
  $('#tbTags').replaceChildren(...tags);
  const ni = (t.indexes || []).length, nf = (t.fks || []).length;
  $('#tbSub').textContent = t.type === 'view'
    ? 'A stored SELECT: its rows are worked out each time you read it.'
    : t.virtual ? 'A virtual table: a module produces its rows.'
    : `Stored as a b-tree whose root is page ${t.root}` + (ni ? ` · ${plural(ni, 'index', 'indexes')}` : ' · no indexes') + (nf ? ` · ${plural(nf, 'foreign key')}` : '') + '.';
}
function renderTbBar() {
  const t = curT();
  $('#tbViewData').classList.toggle('is-on', TB.view === 'data');
  $('#tbViewStruct').classList.toggle('is-on', TB.view === 'structure');
  const fc = $('#tbFilter');
  fc.innerHTML = '';
  if (TB.filter) {
    fc.append(h('span', { class: 'fchip', title: 'Showing only matching rows' },
      h('b', null, TB.filter.col), ' = ', TB.filter.val === null ? 'NULL' : valText(TB.filter.val),
      h('button', { title: 'Clear this filter', onclick: () => { TB.filter = null; TB.offset = 0; TB.sel = -1; loadRows(); } }, '✕')));
  }
  const add = $('#tbAdd');
  add.disabled = !t || !t.editable || !TB.editing;
  add.title = !t ? '' : window.XRAY_STATIC ? 'The online demo is read-only' : !t.editable ? `${t.name} is read-only here` : TB.editing ? `Add a new row to ${t.name}` : 'Switch Editing on (right panel) to add rows';
  $('#tbXray').disabled = !t || !!t.error;
}
function renderPager() {
  const r = TB.data, p = $('#tbPager'), t = curT();
  p.innerHTML = '';
  p.classList.toggle('hidden', !r || TB.view !== 'data');
  if (!r || TB.view !== 'data') return;
  const pages = Math.max(1, Math.ceil(r.total / r.limit)), page = Math.floor(r.offset / r.limit) + 1;
  const from = r.total ? r.offset + 1 : 0, to = r.offset + r.rows.length;
  const filtered = (TB.q || TB.filter) && t.rows != null ? `, filtered from ${fmtN(t.rows)}` : '';
  const go = off => { TB.offset = clamp(off, 0, (pages - 1) * r.limit); TB.sel = -1; TB.selRow = null; $('#tbGrid').scrollTo(0, 0); loadRows(); };
  const size = h('select', { class: 'tool sm', title: 'Rows per page', onchange: e => { TB.limit = +e.target.value; localStorage.setItem('xray.tb.limit', TB.limit); TB.offset = 0; TB.sel = -1; loadRows(); } },
    [50, 100, 250, 500].map(n => h('option', { value: n, selected: n === TB.limit }, `${n} / page`)));
  p.append(
    h('span', { class: 'tb-pager__info' }, h('b', null, `${fmtN(from)}–${fmtN(to)}`), ` of ${plural(r.total, 'row')}${filtered}`),
    h('span', { class: 'grow' }),
    h('button', { class: 'tool sm', disabled: page <= 1, title: 'First page', onclick: () => go(0) }, '⏮'),
    h('button', { class: 'tool sm', disabled: page <= 1, title: 'Previous page (PageUp)', onclick: () => go(r.offset - r.limit) }, '◀ Prev'),
    h('span', { class: 'tb-pager__page' }, `Page ${fmtN(page)} of ${fmtN(pages)}`),
    h('button', { class: 'tool sm', disabled: page >= pages, title: 'Next page (PageDown)', onclick: () => go(r.offset + r.limit) }, 'Next ▶'),
    h('button', { class: 'tool sm', disabled: page >= pages, title: 'Last page', onclick: () => go((pages - 1) * r.limit) }, '⏭'),
    size);
}

/* ---------------- the grid ---------------- */
function renderGrid() {
  const t = curT(), r = TB.data, box = $('#tbGrid');
  if (!t) return;
  if (TB.view === 'structure') return renderStructure();
  if (!r || r.table !== t.name) return;
  const sx = box.scrollLeft, sy = box.scrollTop;
  box.innerHTML = '';
  const table = h('table', { class: 'tb' });
  const htr = h('tr', null, h('th', { class: 'rn' }, '#'));
  for (const name of r.columns) {
    const c = colMeta(name), fk = fkFor(t, name);
    const indexed = (t.indexes || []).some(ix => ix.cols[0] === name);
    const nm = h('span', { class: 'th__name' });
    if (c.pk) nm.insertAdjacentHTML('beforeend', `<i class="th__ic th__ic--pk" title="primary key">${ICON_KEY}</i>`);
    nm.append(name);
    if (fk) nm.insertAdjacentHTML('beforeend', `<i class="th__ic th__ic--fk" title="refers to ${esc(fk.table)}">${ICON_LINK}</i>`);
    const sorted = TB.order === name;
    const th = h('th', { class: sorted ? 'is-sorted' : '', title: `Sort by ${name}` + (fk ? ` · refers to ${fk.table}` : '') },
      h('div', { class: 'th' }, nm, h('span', { class: 'th__sort' }, sorted ? (TB.dir === 'desc' ? '▼' : '▲') : '↕')),
      h('span', { class: 'th__type' }, (c.type || (t.type === 'view' ? 'expr' : 'any')) + (indexed ? ' · indexed' : '') + (c.gen ? ' · generated' : '')));
    th.onclick = () => sortBy(name);
    htr.append(th);
  }
  const tb = h('tbody');
  r.rows.forEach((row, i) => {
    const tr = h('tr', { class: i === TB.sel ? 'is-sel' : '', 'data-i': i }, h('td', { class: 'rn' }, fmtN(r.offset + i + 1)));
    row.forEach((v, j) => tr.append(cellTd(v, r.columns[j], t)));
    tb.append(tr);
  });
  tb.addEventListener('click', e => {
    const tr = e.target.closest('tr');
    if (tr && !e.target.closest('.fk, .cell-input')) selectRow(+tr.dataset.i);
  });
  tb.addEventListener('dblclick', e => {
    const td = e.target.closest('td');
    if (td && !td.classList.contains('rn') && !e.target.closest('.fk, .cell-input')) editCell(td);
  });
  table.append(h('thead', null, htr), tb);
  box.append(table);
  if (!r.rows.length) {
    const msg = TB.q || TB.filter ? 'No rows match.' : t.type === 'view' ? 'This view returns no rows.' : 'This table is empty.';
    box.append(h('div', { class: 'tb-empty' }, h('div', null, msg),
      !TB.q && !TB.filter && t.editable ? (TB.editing ? h('button', { class: 'tool', onclick: startAdd }, '+ Add the first row') : h('div', { class: 'small' }, 'Switch Editing on to add rows.')) : null));
  }
  if (TB.keepScroll) { box.scrollLeft = sx; box.scrollTop = sy; TB.keepScroll = false; }
}
function cellTd(v, name, t) {
  const td = h('td', { 'data-col': name });
  if (v === null) td.append(h('span', { class: 'nul' }, 'NULL'));
  else if (isBlob(v)) td.append(h('span', { class: 'blob' }, `BLOB · ${fmtBytes(v.n)}`));
  else {
    const s = valText(v);
    if (typeof v === 'number' || typeof v === 'object') td.classList.add('num');
    td.append(s.length > 300 ? s.slice(0, 300) + '…' : s);
    if (s.length > 28) td.title = s.length > 2000 ? s.slice(0, 2000) + '…' : s;
    const fk = fkFor(t, name);
    if (fk) td.append(h('button', { class: 'fk', title: `Open the ${fk.table} row it refers to`, html: ICON_LINK, onclick: e => { e.stopPropagation(); followFk(fk, v); } }));
  }
  return td;
}
function selectRow(i) {
  if (!TB.data || i < 0 || i >= TB.data.rows.length) return;
  TB.sel = i; TB.selRow = null; TB.adding = false;
  const rows = $('#tbGrid').querySelectorAll('tbody tr');
  rows.forEach((tr, j) => tr.classList.toggle('is-sel', j === i));
  rows[i]?.scrollIntoView({ block: 'nearest' });
  renderInspector();
}
function sortBy(name) {
  if (TB.order !== name) { TB.order = name; TB.dir = 'asc'; }
  else if (TB.dir === 'asc') TB.dir = 'desc';
  else TB.order = null;
  TB.offset = 0; TB.sel = -1; TB.selRow = null;
  loadRows();
}
function followFk(fk, v) {
  const pc = parentCol(fk);
  if (!pc || !pc.col) return toast(`Cannot find the row in ${fk.table} that this refers to.`, 'warn');
  openTable(pc.table.name, { filter: { col: pc.col, val: v } });
}

/* Double-click a cell to change it in place: Enter saves, Esc cancels. */
function editCell(td) {
  const t = curT(), tr = td.closest('tr'), i = +tr.dataset.i, name = td.dataset.col, c = colMeta(name);
  selectRow(i);
  if (window.XRAY_STATIC) return toast('The online demo is read-only. Run SQLite X-Ray on your computer to edit your own databases.', 'warn');
  if (!t.editable) return toast(`${t.name} is read-only here (a view, a virtual table, or a table without a key).`, 'warn');
  if (!TB.editing) return toast('Switch Editing on (right panel) to change values.', 'warn');
  if (c.gen) return toast(`${name} is a generated column: SQLite computes it.`, 'warn');
  const v = TB.data.rows[i][TB.data.columns.indexOf(name)];
  if (isBlob(v)) return toast('BLOB values cannot be edited here.', 'warn');
  const old = valText(v);
  const inp = h('input', { class: 'cell-input', spellcheck: 'false', placeholder: v === null ? 'NULL' : '' });
  inp.value = old;
  td.classList.add('is-editing');
  td.replaceChildren(inp);
  inp.focus();
  inp.select();
  let done = false;
  const finish = async save => {
    if (done) return;
    done = true;
    const nv = inp.value;
    if (!save || nv === old) { TB.keepScroll = true; renderGrid(); return; }
    await doEdit('update', TB.data.keys[i], { [name]: parseVal(nv, c) });
  };
  inp.onkeydown = e => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
  };
  inp.onblur = () => finish(true);
}

/* ---------------- structure ---------------- */
function renderStructure() {
  const t = curT(), box = $('#tbGrid');
  box.innerHTML = '';
  const wrap = h('div', { class: 'tb-struct' });
  const npk = t.cols.filter(c => c.pk).length;
  const note = c => {
    const n = [];
    const fk = fkFor(t, c.name);
    if (fk) n.push(`→ ${fk.table}${fk.to ? '.' + fk.to : ''}`);
    if (c.gen) n.push('generated');
    if (t.key?.kind === 'rowid' && c.pk && npk === 1 && c.type.toUpperCase() === 'INTEGER') n.push('alias for the rowid');
    const ix = (t.indexes || []).filter(x => x.cols.includes(c.name)).map(x => x.name);
    if (ix.length) n.push('in ' + ix.join(', '));
    return n.join(' · ');
  };
  wrap.append(h('div', { class: 'sec-title' }, h('b', null, 'Columns'), h('span', null, 'affinity is the type SQLite converts stored values to')),
    h('table', { class: 'tb tb--struct' },
      h('thead', null, h('tr', null, ['#', 'Column', 'Declared type', 'Affinity', 'Key', 'Not null', 'Default', 'Notes'].map(x => h('th', null, x)))),
      h('tbody', null, t.cols.map((c, i) => h('tr', null,
        h('td', { class: 'rn' }, i), h('td', null, h('b', null, c.name)),
        h('td', null, c.type || h('span', { class: 'nul' }, 'none')), h('td', null, c.aff),
        h('td', null, c.pk ? (npk > 1 ? `PK ${c.pk}` : 'PK') : ''), h('td', null, c.notnull ? 'yes' : ''),
        h('td', { class: 'mono' }, c.dflt ?? ''), h('td', { class: 'small' }, note(c)))))));
  if (t.type === 'table') {
    const origin = { pk: 'made for the PRIMARY KEY', u: 'made for a UNIQUE constraint', c: 'CREATE INDEX' };
    wrap.append(h('div', { class: 'sec-title' }, h('b', null, 'Indexes'), h('span', null, 'each index is its own b-tree of (key, rowid) entries')));
    if (!t.indexes.length) wrap.append(h('div', { class: 'note' }, 'No indexes. A search on any column other than the key has to scan the whole table.'));
    for (const ix of t.indexes) {
      wrap.append(h('div', { class: 'tb-idx' },
        h('div', { class: 'tb-idx__head' }, h('b', null, ix.name),
          ix.unique ? h('span', { class: 'tag tag--mint' }, 'unique') : null,
          ix.partial ? h('span', { class: 'tag tag--sand' }, 'partial') : null,
          h('span', { class: 'small' }, origin[ix.origin] || ix.origin)),
        h('div', { class: 'small' }, 'on ', h('b', null, ix.cols.join(', '))),
        ix.sql ? h('pre', { class: 'tb-sql' }, ix.sql) : null));
    }
    wrap.append(h('div', { class: 'sec-title' }, h('b', null, 'Foreign keys'), h('span', null, 'columns that refer to rows in other tables')));
    if (!t.fks.length) wrap.append(h('div', { class: 'note' }, 'None declared.'));
    for (const fk of t.fks) {
      const pc = parentCol(fk);
      wrap.append(h('div', { class: 'tb-idx' }, h('div', { class: 'tb-idx__head' },
        h('b', null, fk.from), ' → ', pc ? h('button', { class: 'tool sm', onclick: () => { TB.view = 'data'; openTable(pc.table.name); } }, `${fk.table}.${pc.col || '?'}`) : `${fk.table}.${fk.to || '?'}`,
        h('span', { class: 'small' }, `on update ${fk.on_update.toLowerCase()}, on delete ${fk.on_delete.toLowerCase()}`))));
    }
  }
  wrap.append(h('div', { class: 'sec-title' }, h('b', null, 'CREATE statement'), h('span', null, 'as stored in sqlite_schema')),
    h('pre', { class: 'tb-sql' }, t.sql || '(none)'));
  if (t.type === 'table' && t.root) {
    wrap.append(callout('insight', '✦', 'In the file', `This table is a b-tree whose root is page ${t.root}. Press “X-Ray this query” to watch SQLite walk that b-tree page by page.`));
  }
  box.append(wrap);
}

/* ---------------- the row card (right rail) ---------------- */
function curRow() {
  if (TB.data && TB.sel >= 0 && TB.data.rows[TB.sel]) return { key: TB.data.keys[TB.sel], values: TB.data.rows[TB.sel], pos: TB.data.offset + TB.sel + 1 };
  return TB.selRow;
}
function rowCard({ eyebrow, tag, tagCls, title, body, nav, hint }) {
  const box = $('#tbRow');
  box.replaceChildren(
    h('div', { class: 'guide__meta' }, h('span', { class: 'eyebrow' }, eyebrow), tag ? h('span', { class: 'chapter ' + (tagCls || '') }, tag) : null),
    h('h2', { class: 'guide__title' }, title),
    h('div', { class: 'guide__content tb-fields' }, body),
    nav ? h('div', { class: 'guide__nav' }, nav) : null,
    hint ? h('div', { class: 'guide__hint', html: hint }) : null);
}
function labelOf(t, row) {
  const cols = TB.data.columns;
  let j = cols.findIndex((n, i) => /name|title|label|email/i.test(n) && typeof row.values[i] === 'string' && row.values[i]);
  if (j < 0) j = row.values.findIndex((v, i) => typeof v === 'string' && v && !colMeta(cols[i]).pk && v.length < 80);
  if (j >= 0) { const v = row.values[j]; return v.length > 60 ? v.slice(0, 60) + '…' : v; }
  return t.key?.kind === 'rowid' ? `Row ${valText(row.key[0])}` : row.key ? keyText(t, row.key) : `Row ${row.pos}`;
}
function badge(txt, cls) { return h('span', { class: 'fbadge' + (cls ? ' ' + cls : '') }, txt); }

function renderInspector() {
  const t = curT();
  if (!t) return;
  if (TB.adding) return renderAddForm(t);
  const row = curRow();
  if (!row || !TB.data) return renderTableSummary(t);
  const cols = TB.data.columns;
  const canEdit = t.editable && TB.editing && row.key;
  const ctl = [];
  const body = [];
  cols.forEach((name, j) => body.push(fieldNode(t, colMeta(name), row.values[j], canEdit, ctl)));
  // rows elsewhere that point at this one
  const refs = [];
  for (const o of TB.tables) for (const fk of o.fks || []) {
    if (!sameName(fk.table, t.name)) continue;
    const pc = parentCol(fk);
    const j = pc ? cols.indexOf(pc.col) : -1;
    if (j < 0 || row.values[j] == null) continue;
    const v = row.values[j];
    refs.push(h('button', { class: 'tool sm', title: `Rows of ${o.name} whose ${fk.from} is ${valText(v)}`, onclick: () => openTable(o.name, { filter: { col: fk.from, val: v } }) },
      `${o.name} · ${fk.from} = ${valText(v)}`, h('span', { html: ICON_LINK })));
  }
  if (refs.length) body.push(h('div', { class: 'tb-refs' }, h('div', { class: 'fld__head' }, 'Referenced by'), h('div', { class: 'tb-refs__list' }, refs)));
  let nav, hint;
  if (canEdit) {
    const save = h('button', { class: 'btn-pop btn-next', disabled: true }, h('span', { class: 'btn-next__label' }, 'Save changes'), h('kbd', null, '⌘↵'));
    const del = h('button', { class: 'btn-ghost danger' }, 'Delete');
    const changed = () => ctl.filter(c => c.changed());
    const refresh = () => { const n = changed().length; save.disabled = !n; save.firstChild.textContent = n ? `Save ${plural(n, 'change')}` : 'Save changes'; };
    ctl.forEach(c => c.onchange = refresh);
    save.onclick = () => {
      const set = {};
      for (const c of changed()) set[c.col.name] = c.get();
      if (Object.keys(set).length) doEdit('update', row.key, set);
    };
    del.onclick = () => {
      if (!del.classList.contains('is-armed')) {
        del.classList.add('is-armed'); del.textContent = 'Click again to delete';
        setTimeout(() => { if (del.isConnected) { del.classList.remove('is-armed'); del.textContent = 'Delete'; } }, 3500);
        return;
      }
      doEdit('delete', row.key);
    };
    body.forEach(n => n.addEventListener && n.addEventListener('keydown', e => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); if (!save.disabled) save.click(); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); renderInspector(); }
    }));
    nav = [del, save];
    hint = '<kbd>⌘</kbd><kbd>↵</kbd> save · <kbd>Esc</kbd> undo edits · double-click a cell to edit in place';
  } else {
    const prev = h('button', { class: 'btn-ghost', disabled: TB.sel <= 0, onclick: () => selectRow(TB.sel - 1) }, 'Back');
    const next = h('button', { class: 'btn-pop btn-next', disabled: TB.sel < 0 || TB.sel >= TB.data.rows.length - 1, onclick: () => selectRow(TB.sel + 1) },
      h('span', { class: 'btn-next__label' }, 'Next row'), h('span', { html: ICON_LINK }));
    nav = [prev, next];
    hint = '<kbd>↑</kbd><kbd>↓</kbd> rows · <kbd>PgUp</kbd><kbd>PgDn</kbd> pages · <kbd>/</kbd> search';
  }
  rowCard({
    eyebrow: row.pos ? `Row ${fmtN(row.pos)} of ${fmtN(TB.data.total)}` : 'Row',
    tag: row.key ? keyText(t, row.key) : t.type, tagCls: 'chapter--data',
    title: labelOf(t, row), body, nav, hint,
  });
}
function fieldNode(t, c, v, canEdit, ctl) {
  const fk = fkFor(t, c.name);
  const f = h('div', { class: 'fld' }, h('div', { class: 'fld__head' },
    h('span', { class: 'fld__name' }, c.name), h('span', { class: 'fld__type' }, c.type || ''),
    c.pk ? badge('PK', 'fbadge--pk') : null, fk ? badge('→ ' + fk.table, 'fbadge--fk') : null,
    c.notnull ? badge('not null') : null, c.gen ? badge('generated') : null));
  if (!canEdit || c.gen || isBlob(v)) {
    f.append(h('div', { class: 'fld__val' + (v === null ? ' is-null' : '') }, v === null ? 'NULL' : isBlob(v) ? blobPreview(v) : valText(v)));
    if (fk && v != null) f.querySelector('.fld__head').append(h('button', { class: 'fk', title: `Open the ${fk.table} row`, html: ICON_LINK, onclick: () => followFk(fk, v) }));
    return f;
  }
  const text = valText(v);
  const long = text.length > 48 || text.includes('\n');
  const inp = long ? h('textarea', { rows: Math.min(6, Math.max(2, Math.ceil(text.length / 38))), spellcheck: 'false' }) : h('input', { spellcheck: 'false' });
  inp.value = text;
  let isNull = v === null;
  const nb = h('button', { class: 'tool sm nullbtn' + (isNull ? ' is-on' : ''), title: 'Store NULL (no value)' }, 'NULL');
  const sync = () => { inp.disabled = isNull; inp.placeholder = isNull ? 'NULL' : ''; nb.classList.toggle('is-on', isNull); };
  sync();
  const c2 = { col: c, get: () => isNull ? null : parseVal(inp.value, c), changed: () => !keyEq(c2.get(), v), onchange: null };
  const changed = () => { f.classList.toggle('is-changed', c2.changed()); c2.onchange && c2.onchange(); };
  inp.oninput = changed;
  nb.onclick = () => { isNull = !isNull; if (!isNull && v === null) inp.value = ''; sync(); changed(); if (!isNull) inp.focus(); };
  ctl.push(c2);
  f.append(h('div', { class: 'fld__in' }, inp, nb));
  return f;
}
function renderTableSummary(t) {
  const body = [];
  body.push(h('p', null, t.type === 'view'
    ? 'A view is a SELECT saved under a name. Its rows are computed each time you read it, so there is nothing to edit.'
    : 'Click a row to see all of its fields here. Click a column heading to sort, and use the search box to find rows.'));
  body.push(numbersCard('At a glance', [
    ['Rows', t.rows == null ? '?' : fmtN(t.rows)], ['Columns', fmtN(t.cols.length)],
    t.type === 'table' ? ['Indexes', fmtN(t.indexes.length)] : null, t.type === 'table' ? ['Foreign keys', fmtN(t.fks.length)] : null,
    t.type === 'table' && t.root ? ['Root page', fmtN(t.root)] : null,
    t.key ? ['Rows are found by', t.key.kind === 'rowid' ? 'rowid' : t.key.cols.join(', ')] : null]));
  if (t.editable && !TB.editing) body.push(callout('tip', '✎', 'Editing is off', 'Switch it on in the panel below to change cells (double-click one), add rows and delete rows.'));
  else if (t.editable) body.push(callout('tip', '✎', 'Editing is on', 'Double-click a cell to change it, or pick a row and edit it here. “Add row” adds a new one.'));
  else if (t.type === 'table') body.push(callout('warn', '!', 'Read-only', 'This table has no key the browser can address rows by, so it is shown read-only.'));
  rowCard({
    eyebrow: t.type === 'view' ? 'View' : 'Table', tag: t.rows == null ? null : plural(t.rows, 'row'), tagCls: 'chapter--data',
    title: t.name, body,
    nav: [h('button', { class: 'btn-ghost', onclick: () => $(TB.view === 'data' ? '#tbViewStruct' : '#tbViewData').click() }, TB.view === 'data' ? 'Structure' : 'Data'),
      h('button', { class: 'btn-pop btn-next', onclick: xrayThis }, h('span', { class: 'btn-next__label' }, 'X-Ray this query'), h('span', { html: ICON_LINK }))],
    hint: '<kbd>↑</kbd><kbd>↓</kbd> rows · <kbd>/</kbd> search',
  });
}
function startAdd() {
  const t = curT();
  if (!t || !t.editable || !TB.editing) return;
  TB.adding = true;
  TB.sel = -1; TB.selRow = null;
  $('#tbGrid').querySelectorAll('tbody tr.is-sel').forEach(tr => tr.classList.remove('is-sel'));
  renderInspector();
  $('#tbRow').querySelector('input, textarea')?.focus();
}
function renderAddForm(t) {
  const ctl = [];
  const body = [h('p', { class: 'small' }, 'Leave a field empty to use its default (or NULL).')];
  for (const c of t.cols) {
    const f = h('div', { class: 'fld' }, h('div', { class: 'fld__head' },
      h('span', { class: 'fld__name' }, c.name), h('span', { class: 'fld__type' }, c.type || ''),
      c.pk ? badge('PK', 'fbadge--pk') : null, fkFor(t, c.name) ? badge('→ ' + fkFor(t, c.name).table, 'fbadge--fk') : null,
      c.notnull ? badge('not null') : null, c.gen ? badge('generated') : null));
    if (c.gen) { f.append(h('div', { class: 'fld__val is-null' }, 'computed by SQLite')); body.push(f); continue; }
    const auto = t.key?.kind === 'rowid' && c.pk && c.type.toUpperCase() === 'INTEGER' && t.cols.filter(x => x.pk).length === 1;
    const inp = h('input', { spellcheck: 'false', placeholder: auto ? 'automatic (next rowid)' : c.dflt != null ? `default: ${c.dflt}` : 'NULL' });
    ctl.push({ col: c, inp });
    f.append(h('div', { class: 'fld__in' }, inp));
    body.push(f);
  }
  const ins = h('button', { class: 'btn-pop btn-next' }, h('span', { class: 'btn-next__label' }, 'Insert row'), h('kbd', null, '⌘↵'));
  const cancel = h('button', { class: 'btn-ghost', onclick: () => { TB.adding = false; renderInspector(); } }, 'Cancel');
  ins.onclick = () => {
    const set = {};
    for (const c of ctl) if (c.inp.value !== '') set[c.col.name] = parseVal(c.inp.value, c.col);
    doEdit('insert', null, set);
  };
  body.forEach(n => n.addEventListener('keydown', e => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); ins.click(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel.click(); }
  }));
  rowCard({ eyebrow: 'New row', tag: 'insert', tagCls: 'chapter--result', title: `Add a row to ${t.name}`, body, nav: [cancel, ins],
    hint: '<kbd>⌘</kbd><kbd>↵</kbd> insert · <kbd>Esc</kbd> cancel' });
}
function renderNoTables() {
  TB.cur = null; TB.data = null;
  $('#tbCrumb').innerHTML = `${esc(TB.dbname)} <span>/</span> tables`;
  $('#tbTitle').textContent = 'No tables yet';
  $('#tbTags').replaceChildren();
  $('#tbSub').textContent = 'This database file holds only its header and an empty schema.';
  $('#tbGrid').replaceChildren(h('div', { class: 'tb-empty' }, 'Nothing to browse. Create a table with CREATE TABLE in X-Ray mode (it runs on a copy), or pick another database.'));
  renderPager();
  renderTbBar();
  rowCard({ eyebrow: 'Database', title: TB.dbname, body: [numbersCard('The file', [['Size', fmtBytes(TB.info.size)], ['Pages', fmtN(TB.info.page_count)]])] });
}

/* ---------------- the Editing card ---------------- */
function renderEditCard() {
  const box = $('#tbEdit');
  box.innerHTML = '';
  if (window.XRAY_STATIC) {
    box.append(h('div', { class: 'tb-edit__head' }, h('span', { class: 'eyebrow' }, 'Editing'), h('span', { class: 'tb-edit__state' }, 'off')),
      h('p', { class: 'small' }, 'The online demo is read-only: browse, sort, search and follow links. To edit your own databases, ',
        h('a', { href: XRAY_STATIC.repo, target: '_blank', rel: 'noopener' }, 'run SQLite X-Ray on your computer'), '.'));
    return;
  }
  const sw = h('button', { class: 'switch', 'aria-pressed': String(TB.editing), 'aria-label': 'Editing', title: TB.editing ? 'Switch editing off' : 'Switch editing on', onclick: toggleEditing });
  box.append(h('div', { class: 'tb-edit__head' }, h('span', { class: 'eyebrow' }, 'Editing'),
    h('span', { class: 'tb-edit__state' + (TB.editing ? ' is-on' : '') }, TB.editing ? 'on' : 'off'), sw));
  if (!TB.editing) {
    box.append(h('p', { class: 'small' }, 'Off: browse, sort, search and follow links safely. Switch it on to change cells, add rows and delete rows.'));
  } else {
    box.append(callout('warn', '!', 'Writes go to the real file', `Changes are saved to ${TB.dbname || 'the database'} itself, not to a copy.`),
      h('p', { class: 'small tb-edit__backup' }, TB.backup ? ['Backup of the original: ', h('span', { class: 'mono' }, TB.backup)] : 'A full backup is saved in backups/ just before your first change.'));
  }
  if (TB.log.length) {
    box.append(h('div', { class: 'tb-edit__loghead' }, 'Changes made (as SQL)'),
      h('ul', { class: 'tb-log' }, TB.log.map(s => h('li', { class: 'mono', title: s }, s))));
  }
}
function toggleEditing() {
  TB.editing = !TB.editing;
  if (!TB.editing) TB.adding = false;
  renderEditCard();
  renderTbBar();
  renderInspector();
  toast(TB.editing ? `Editing on: changes are written to ${TB.dbname}.` : 'Editing off.', TB.editing ? 'warn' : '');
}

/* ---------------- writes ---------------- */
async function doEdit(op, key, set) {
  const t = curT();
  let r;
  try {
    r = await api('/api/edit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ db: TB.dbid, table: t.name, op, key, set }) });
  } catch (e) {
    toast(e.message, 'err');
    TB.keepScroll = true;
    renderGrid();
    return null;
  }
  TB.backup = r.backup;
  TB.dirty = true;
  TB.log.unshift(r.sql);
  TB.log.length = Math.min(TB.log.length, 8);
  if (op !== 'update' && t.rows != null) t.rows += op === 'insert' ? 1 : -1;
  fillDbs(r.dbs, TB.dbid);
  buildTableList();
  renderTbHead();
  renderEditCard();
  toast({ update: 'Saved', insert: 'Row added', delete: 'Row deleted' }[op] + ': ' + r.sql, 'ok');
  TB.adding = false;
  TB.keepScroll = true;
  if (op === 'delete') { TB.sel = -1; TB.selRow = null; }
  await loadRows(r.row ? r.row.key : null);
  if (r.row && TB.sel < 0) { TB.selRow = r.row; renderInspector(); }
  return r;
}

/* ---------------- X-Ray tie-in ---------------- */
function xrayThis() {
  const t = curT();
  if (!t) return;
  const sql = TB.data && TB.data.table === t.name ? TB.data.sql : `SELECT * FROM ${qid(t.name)} LIMIT 20;`;
  $('#sql').value = sql;
  saveSql();
  markExample();
  setMode('xray');
  runTrace();
}

/* ---------------- keyboard ---------------- */
document.addEventListener('keydown', e => {
  if (!isTables() || !$('#modal').classList.contains('hidden')) return;
  if (/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName) || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === '/') { e.preventDefault(); $('#tbSearch').focus(); return; }
  if (!TB.data || TB.view !== 'data') return;
  const n = TB.data.rows.length;
  if (e.key === 'ArrowDown') { e.preventDefault(); if (n) selectRow(TB.sel < 0 ? 0 : Math.min(n - 1, TB.sel + 1)); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); if (n) selectRow(TB.sel < 0 ? 0 : Math.max(0, TB.sel - 1)); }
  else if (e.key === 'PageDown' || e.key === 'PageUp') {
    e.preventDefault();
    const btn = [...$('#tbPager').querySelectorAll('button')].find(b => b.textContent.includes(e.key === 'PageDown' ? 'Next' : 'Prev'));
    if (btn && !btn.disabled) btn.click();
  } else if (e.key === 'Escape' && (TB.sel >= 0 || TB.selRow || TB.adding)) {
    TB.sel = -1; TB.selRow = null; TB.adding = false;
    $('#tbGrid').querySelectorAll('tbody tr.is-sel').forEach(tr => tr.classList.remove('is-sel'));
    renderInspector();
  }
});
