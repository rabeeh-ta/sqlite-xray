'use strict';
/* =====================================================================
   stages.js — the views for stages 1–7 of the pipeline.
   Every view is drawn from data recorded by the tracer for this run.
   ===================================================================== */

function explainBox(layer, ...kids) {
  return h('div', { class: 'explain', style: { '--lc': LAYERS[layer] ? LAYERS[layer].color : layer } }, kids);
}
function li(...k) { return h('li', null, k); }
function code(t) { return h('code', null, t); }

/* A play/step control bound to a range 0..n-1. */
function makeStepper(n, start, onChange, opts = {}) {
  let pos = start, timer = null;
  const range = h('input', { type: 'range', min: 0, max: Math.max(0, n - 1), value: start });
  const lab = h('span', { class: 'pos' });
  const play = h('button', { title: 'play / pause' }, '▶');
  const set = p => {
    pos = clamp(p, 0, n - 1);
    range.value = pos;
    lab.textContent = `${pos + 1} / ${n}`;
    onChange(pos);
  };
  const stop = () => { clearInterval(timer); timer = null; play.textContent = '▶'; };
  play.onclick = () => {
    if (timer) return stop();
    if (pos >= n - 1) set(0);
    play.textContent = '❚❚';
    timer = setInterval(() => { if (pos >= n - 1) return stop(); set(pos + 1); }, opts.speed || 450);
  };
  range.oninput = () => { stop(); set(+range.value); };
  const el = h('div', { class: 'stepper' },
    h('button', { title: 'first', onclick: () => { stop(); set(0); } }, '⏮'),
    h('button', { title: 'back', onclick: () => { stop(); set(pos - 1); } }, '◀'),
    play,
    h('button', { title: 'forward', onclick: () => { stop(); set(pos + 1); } }, '▶|'),
    h('button', { title: 'last', onclick: () => { stop(); set(n - 1); } }, '⏭'),
    range, lab, opts.extra || null);
  el.stop = stop;
  set(start);
  return el;
}

/* ===================================================================
   1. OPEN FILE
   =================================================================== */
const HDR_FIELDS = [
  [0, 16, 'Magic string', 'Every SQLite database starts with "SQLite format 3" and a zero byte.'],
  [16, 2, 'Page size', 'Bytes per page. The whole file is an array of pages of this size.'],
  [18, 1, 'Write version', '1 = rollback journal, 2 = WAL.'],
  [19, 1, 'Read version', '1 = rollback journal, 2 = WAL.'],
  [20, 1, 'Reserved bytes', 'Unused bytes at the end of every page (for extensions such as encryption).'],
  [21, 1, 'Max payload fraction', 'Always 64.'],
  [22, 1, 'Min payload fraction', 'Always 32.'],
  [23, 1, 'Leaf payload fraction', 'Always 32.'],
  [24, 4, 'File change counter', 'Bumped on every committed write. Other connections compare it to decide if their cached pages are stale.'],
  [28, 4, 'Database size in pages', 'How many pages the file has. (This is how tools know the page count without scanning.)'],
  [32, 4, 'First freelist trunk page', 'Start of the list of unused pages; 0 = none.'],
  [36, 4, 'Freelist page count', 'Total number of unused pages.'],
  [40, 4, 'Schema cookie', 'Bumped whenever the schema changes. Every compiled statement checks it before running (OP_Transaction p3).'],
  [44, 4, 'Schema format', 'Format number 1–4.'],
  [48, 4, 'Default cache size', 'Suggested page-cache size.'],
  [52, 4, 'Largest root page', 'Used by auto-vacuum; 0 = auto-vacuum off.'],
  [56, 4, 'Text encoding', '1 = UTF-8, 2 = UTF-16le, 3 = UTF-16be.'],
  [60, 4, 'User version', 'Free for applications: PRAGMA user_version.'],
  [64, 4, 'Incremental vacuum', 'Non-zero = incremental vacuum mode.'],
  [68, 4, 'Application ID', 'PRAGMA application_id.'],
  [72, 20, 'Reserved', 'Zeros, reserved for expansion.'],
  [92, 4, 'Version-valid-for', 'The change counter value when the version number below was written.'],
  [96, 4, 'SQLite version', 'SQLITE_VERSION_NUMBER of the library that last wrote the file.'],
];
const FIELD_COLORS = ['#c6bbac', '#7fb3e6', '#b79ce6', '#cdb8f0', '#ddd3c5', '#ddd3c5', '#ddd3c5', '#ddd3c5', '#efb041', '#9fd28f', '#f3b47f', '#f3b47f', '#e7a3c4', '#8fb8f0', '#7fcfc4', '#ddd3c5', '#c5d37a', '#e3b5f0', '#ddd3c5', '#8fd3e8', '#e6ddd0', '#f0c987', '#f08f8f'];

function headerBytes() {
  const hx = S.T.db.header || '';
  const b = [];
  for (let i = 0; i < hx.length; i += 2) b.push(parseInt(hx.substr(i, 2), 16));
  return b;
}
function beInt(b, o, n) { let v = 0; for (let i = 0; i < n; i++) v = v * 256 + (b[o + i] || 0); return v; }
function fieldValue(b, f) {
  const [o, n, name] = f;
  if (o === 0) return '"' + String.fromCharCode(...b.slice(0, 15)) + '\\0"';
  if (o === 72) return '0 × 20';
  const v = beInt(b, o, n);
  if (o === 16) return v === 1 ? '65536' : String(v);
  if (o === 56) return `${v} (${{ 1: 'UTF-8', 2: 'UTF-16le', 3: 'UTF-16be' }[v] || '?'})`;
  if (o === 96) return `${v} (${Math.floor(v / 1000000)}.${Math.floor(v / 1000) % 1000}.${v % 1000})`;
  if (o === 18 || o === 19) return `${v} (${v === 2 ? 'WAL' : 'rollback journal'})`;
  return fmtN(v);
}

function renderOpen(root) {
  const T = S.T, ev = S.evPh[0];
  const b = headerBytes();
  const ps = beInt(b, 16, 2) === 1 ? 65536 : beInt(b, 16, 2), np = beInt(b, 28, 4);
  root.append(explainBox('v',
    h('p', null, 'Opening a database is cheap. ', fnLink('sqlite3_open_v2'), ' builds the connection object, opens the file and reads its first 100 bytes, the ',
      h('b', null, 'database header'), '. No table data is read until a statement needs it.'),
    h('ol', { class: 'steps' },
      li(fnLink('sqlite3_open_v2'), ' → ', fnLink('openDatabase'), ' allocates the ', code('sqlite3'), ' connection object.'),
      li(fnLink('sqlite3BtreeOpen'), ' (B-Tree) → ', fnLink('sqlite3PagerOpen'), ' (Pager) → ', fnLink('unixOpen'), ' (VFS) opens the file with the operating system.'),
      li(fnLink('sqlite3PagerReadFileheader'), ' → ', fnLink('sqlite3OsRead'), ' → ', fnLink('unixRead'), ' reads bytes 0–99. Bytes 16–17 give the page size, bytes 28–31 the number of pages.'))));

  root.append(h('h3', null, `Recorded during sqlite3_open_v2(): ${plural(ev.length, 'call')}, top to bottom through the layers`), seqDiagram(ev));

  const hex = h('div', { class: 'hex' });
  const table = h('table', { class: 'fields' });
  const cells = [];
  const fieldOf = i => HDR_FIELDS.findIndex(f => i >= f[0] && i < f[0] + f[1]);
  for (let r = 0; r < 100; r += 16) {
    const row = h('div', { class: 'hr' }, h('span', { class: 'ho' }, r.toString().padStart(3, ' ')));
    for (let k = r; k < Math.min(100, r + 16); k++) {
      const fi = fieldOf(k);
      const c = h('span', { class: 'hb f', style: { '--fc': FIELD_COLORS[fi] } }, (b[k] ?? 0).toString(16).padStart(2, '0'));
      c.onmouseenter = () => hi(fi);
      c.onmouseleave = () => hi(-1);
      cells.push(c);
      row.append(c);
    }
    hex.append(row);
  }
  const trs = HDR_FIELDS.map((f, fi) => {
    const tr = h('tr', null, h('td', null, h('i', { style: { '--fc': FIELD_COLORS[fi] } })),
      h('td', { class: 'o' }, `${f[0]}–${f[0] + f[1] - 1}`), h('td', null, h('b', null, f[2]), h('div', { class: 'small' }, f[3])), h('td', { class: 'v' }, fieldValue(b, f)));
    tr.onmouseenter = () => hi(fi);
    tr.onmouseleave = () => hi(-1);
    table.append(tr);
    return tr;
  });
  function hi(fi) {
    cells.forEach((c, k) => c.classList.toggle('on', fi >= 0 && fieldOf(k) === fi));
    trs.forEach((t, k) => t.classList.toggle('on', k === fi));
  }
  root.append(h('div', { class: 'grid2 hexgrid', style: { marginTop: '14px' } },
    h('div', { class: 'panel' }, h('h3', null, 'The 100-byte header (hover a byte)'), hex,
      h('div', { class: 'note', style: { marginTop: '12px', marginBottom: 0 } },
        h('b', null, 'So the file has ', fmtN(np), ' pages: '), `bytes 28–31 hold ${fmtN(np)}, bytes 16–17 hold the page size ${fmtN(ps)}. `,
        `${fmtN(np)} × ${fmtN(ps)} = ${fmtN(np * ps)} bytes, and the file on disk is ${fmtN(T.db.file_size)} bytes.`)),
    h('div', { class: 'panel', style: { maxHeight: '520px', overflow: 'auto' } }, h('h3', null, 'What each field means'), table)));

  const pm = new PageMap();
  root.append(h('div', { class: 'panel', style: { marginTop: '14px' } },
    h('h3', null, `The file as an array of pages: ${fmtN(T.db.file_size)} bytes = ${fmtN(np)} pages × ${fmtN(ps)} bytes (colored by the table or index that owns each page; click one)`), pm.el));
  pm.update({ loaded: new Set([1]), now: new Map([[1, 'read']]) });
}

/* ===================================================================
   2. LOAD SCHEMA
   =================================================================== */
function parseCols(sql) {
  if (!sql) return [];
  const a = sql.indexOf('('), z = sql.lastIndexOf(')');
  if (a < 0 || z < a) return [];
  const body = sql.slice(a + 1, z);
  const parts = [];
  let depth = 0, cur = '';
  for (const ch of body) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; } else cur += ch;
  }
  parts.push(cur);
  return parts.map(p => p.trim()).filter(p => p && !/^(PRIMARY|FOREIGN|UNIQUE|CHECK|CONSTRAINT)\b/i.test(p))
    .map(p => p.match(/^("[^"]+"|`[^`]+`|\[[^\]]+\]|\S+)/)[1].replace(/^["`\[]|["`\]]$/g, ''));
}

function renderSchema(root) {
  const T = S.T, ev = S.evPh[1];
  const reads = ev.filter(e => e.fn === 'unixRead' && e.pg > 0).map(e => e.pg);
  root.append(explainBox('b',
    h('p', null, 'Before SQLite can compile any SQL it must know which tables and indexes exist and where each one lives in the file: its ', h('b', null, 'root page'),
      '. That list is itself a table, ', code('sqlite_schema'), ', whose b-tree always starts at ', h('b', null, 'page 1'), '.'),
    h('ol', { class: 'steps' },
      li(fnLink('sqlite3Init'), ' → ', fnLink('sqlite3InitOne'), ' begins a read transaction: the Pager takes a SHARED lock (', fnLink('unixLock'), '), checks for a leftover "hot" journal (', fnLink('unixAccess'), ') and reads page 1 from disk.'),
      li(`It runs an internal query, ${'SELECT * FROM sqlite_schema ORDER BY rowid'}, on the VDBE (${fmtN(T.schema_ops)} instructions, not shown one by one): a cursor walks page 1 cell by cell (`, fnLink('sqlite3BtreeFirst'), ', ', fnLink('sqlite3BtreeNext'), ').'),
      li('For every row, ', fnLink('sqlite3InitCallback'), ' re-parses the stored CREATE statement to rebuild the in-memory Table and Index objects, each remembering its root page.'),
      li('The read transaction ends and the lock is released, but page 1 stays in the page cache, so later queries do not have to read it again (unless the file changed).')),
    T.schema_error ? h('div', { class: 'banner' }, T.schema_error) : null));
  root.append(h('h3', null, `Recorded during schema load: ${plural(ev.length, 'call')}, ${plural(reads.length, 'page')} read from disk`), seqDiagram(ev));

  // sqlite_schema rows → root pages
  const diag = h('div', { class: 'schemadiag', style: { marginTop: '14px' } });
  const left = h('div', null, h('h3', null, 'Page 1: the rows of sqlite_schema'));
  const right = h('div', null, h('h3', null, 'Root pages in the file'));
  const svgWrap = sv('svg', { class: 'links' });
  const pairs = [];
  const rootEls = new Map();
  const rows = S.schema;
  rows.forEach(r => {
    const cols = r.type === 'table' ? parseCols(r.sql) : [];
    const el = h('div', { class: 'srow', style: { '--oc': ownerColor(r.name) } },
      h('span', { class: 'ty' }, r.type),
      h('div', { class: 'nm' }, r.name, h('div', { class: 'small', style: { fontFamily: 'var(--sans)', fontWeight: 400 } },
        r.type === 'table' ? `columns: ${cols.join(', ')}` : r.type === 'index' ? `on ${r.tbl}: ${(r.sql || '').replace(/^.*?\(/, '(')}` : (r.sql || '').slice(0, 80))),
      h('span', { class: 'rp' }, r.root ? `root = page ${r.root}` : 'no b-tree'));
    tip(el, `<pre style="margin:0;white-space:pre-wrap;font:11px var(--mono)">${esc(r.sql || '')}</pre>`);
    left.append(el);
    if (r.root) pairs.push([el, r.root, ownerColor(r.name)]);
  });
  const roots = [...new Set([1, ...rows.filter(r => r.root).map(r => r.root)])].sort((a, b) => a - b);
  roots.forEach(pg => {
    const o = S.pageOwner.get(pg);
    const name = pg === 1 ? 'sqlite_schema' : (S.objByRoot.get(pg)?.name || o?.name || '?');
    const P = S.file?.page(pg);
    const el = h('div', { class: 'proot', style: { '--oc': ownerColor(name) }, onclick: () => openPage(pg) },
      h('div', { class: 'sq' }, pg),
      h('div', null, h('b', { class: 'mono' }, name), h('div', { class: 'ds' }, P ? `${P.kind}, ${P.nCell} cells` : '')));
    rootEls.set(pg, el);
    right.append(el);
  });
  diag.append(left, h('div'), right, svgWrap);
  root.append(h('div', { class: 'panel' }, diag));
  requestAnimationFrame(() => {
    const box = diag.getBoundingClientRect();
    svgWrap.setAttribute('viewBox', `0 0 ${box.width} ${box.height}`);
    for (const [el, pg, col] of pairs) {
      const t = rootEls.get(pg);
      if (!t) continue;
      const a = el.getBoundingClientRect(), z = t.getBoundingClientRect();
      const x1 = a.right - box.left, y1 = a.top + a.height / 2 - box.top, x2 = z.left - box.left, y2 = z.top + z.height / 2 - box.top;
      svgWrap.append(sv('path', { d: `M${x1} ${y1} C${x1 + 60} ${y1}, ${x2 - 60} ${y2}, ${x2} ${y2}`, stroke: col, 'stroke-width': 2.2, fill: 'none' }));
      svgWrap.append(sv('circle', { cx: x2, cy: y2, r: 3.5, fill: col, style: 'stroke: var(--ink-2)', 'stroke-width': 1 }));
    }
  });
  const pm = new PageMap();
  const loaded = new Set(ev.filter(e => e.fn === 'sqlite3PagerGet' && !e.t).map(e => e.pg));
  root.append(h('div', { class: 'panel', style: { marginTop: '14px' } }, h('h3', null, 'Pages in the page cache after loading the schema (bright) vs only on disk (faded)'), pm.el));
  pm.update({ loaded, now: new Map(reads.map(p => [p, 'read'])) });
}

/* ===================================================================
   3. TOKENIZE
   =================================================================== */
const LIT_TOKENS = new Set(['STRING', 'INTEGER', 'FLOAT', 'BLOB', 'VARIABLE', 'QNUMBER']);
const PUN_TOKENS = new Set(['SEMI', 'COMMA', 'LP', 'RP', 'DOT']);
function tokClass(name, text) {
  if (name === 'ID') return 'id';
  if (LIT_TOKENS.has(name)) return 'lit';
  if (PUN_TOKENS.has(name)) return 'pun';
  if (/^[A-Z_]+$/.test(name) && /^[A-Za-z_]+$/.test(text)) return 'kw';
  return 'op';
}
function stmtText() { return S.T.sql.stmt || ''; }
function tokText(t) {
  const enc = new TextEncoder(), dec = new TextDecoder();
  const bytes = enc.encode(stmtText());
  return dec.decode(bytes.subarray(t[0], t[0] + t[1]));
}
function tokOffsets() {
  // tokens carry byte offsets; convert to character offsets for display
  const enc = new TextEncoder();
  const s = stmtText();
  const map = [];
  let byte = 0;
  for (let i = 0; i < s.length; i++) { map[byte] = i; byte += enc.encode(s[i]).length; }
  map[byte] = s.length;
  return S.T.tokens.map(t => ({ name: t[2], start: map[t[0]] ?? t[0], end: map[t[0] + t[1]] ?? (t[0] + t[1]), text: tokText(t), byte: t[0] }));
}

function renderTokens(root) {
  const toks = tokOffsets();
  const s = stmtText();
  root.append(explainBox('c',
    h('p', null, 'The ', h('b', null, 'tokenizer'), ' (', fnLink('sqlite3GetToken'), ', called from ', fnLink('sqlite3RunParser'),
      ') scans the SQL text character by character and cuts it into tokens. Keywords are recognised with a generated perfect hash (', fnLink('keywordCode'),
      '). Whitespace and comments are dropped. Each token is handed to the parser the moment it is cut: there is no token list in memory.'),
    S.T.sql.rest ? h('p', { class: 'small' }, 'Only the first statement is traced. Not traced: ', code(S.T.sql.rest.slice(0, 160))) : null));
  const big = h('div', { class: 'sqlbig' });
  const stream = h('div', { class: 'tstream' });
  const detail = h('div', { class: 'small', style: { marginTop: '10px', minHeight: '18px' } });
  const draw = k => {
    big.innerHTML = '';
    let at = 0;
    toks.forEach((t, i) => {
      if (t.start > at) big.append(h('span', { class: i > k ? 'rest' : '' }, s.slice(at, t.start)));
      const sp = h('span', { class: `tk k-${tokClass(t.name, t.text)} ${i === k ? 'on' : ''} ${i < k ? 'done' : ''} ${i > k ? 'rest' : ''}` }, s.slice(t.start, t.end));
      if (i > k) sp.style.borderBottomColor = 'transparent';
      big.append(sp);
      if (i === k) big.append(h('span', { class: 'scan' }));
      at = t.end;
    });
    if (at < s.length) big.append(h('span', { class: 'rest' }, s.slice(at)));
    stream.innerHTML = '';
    toks.slice(0, k + 1).forEach((t, i) => {
      const el = h('div', { class: `tok k-${tokClass(t.name, t.text)} ${i === k ? 'on' : ''}` }, h('b', null, t.text), h('span', null, 'TK_' + t.name));
      tip(el, `<b>TK_${esc(t.name)}</b><br>bytes ${t.byte}–${t.byte + new TextEncoder().encode(t.text).length - 1} of the statement`);
      stream.append(el);
    });
    const t = toks[k];
    if (t) detail.innerHTML = `Token ${k + 1}: <b class="mono">${esc(t.text)}</b> → <b class="mono">TK_${esc(t.name)}</b> &nbsp;·&nbsp; ${{ kw: 'a keyword', id: 'an identifier (a name: table, column or function)', lit: 'a literal value', op: 'an operator', pun: 'punctuation' }[tokClass(t.name, t.text)]}`;
  };
  if (!toks.length) { root.append(h('div', { class: 'banner' }, 'No tokens (empty statement).')); return; }
  root.append(makeStepper(toks.length, toks.length - 1, draw, { speed: 380 }), big, detail,
    h('h3', { style: { marginTop: '14px' } }, 'Token stream fed to the parser'), stream,
    h('div', { class: 'pm-legend', style: { marginTop: '12px' } },
      ...[['kw', 'keyword'], ['id', 'identifier'], ['lit', 'literal'], ['op', 'operator'], ['pun', 'punctuation']].map(([k, l]) => h('span', null, h('i', { class: 'k-' + k, style: { background: 'var(--kc)' } }), l))));
}

/* ===================================================================
   4. PARSE (Lemon LALR(1) parser)
   =================================================================== */
function parseParserTrace(txt) {
  const acts = [];
  for (const raw of (txt || '').split('\n')) {
    if (!raw.startsWith('parser: ')) continue;
    const l = raw.slice(8);
    let m;
    if (l.startsWith('[[[')) continue;
    if ((m = l.match(/^Input '(.+?)'(?: in state (\d+)| with pending reduce (\d+))?/))) acts.push({ k: 'input', sym: m[1], state: m[2] != null ? +m[2] : null });
    else if ((m = l.match(/^Shift '(.+?)'/))) acts.push({ k: 'shift', sym: m[1], text: l });
    else if ((m = l.match(/^Reduce (\d+) \[(.+?) ::=(.*?)\]/))) acts.push({ k: 'reduce', rule: +m[1], lhs: m[2].trim(), rhs: m[3].trim() ? m[3].trim().split(/\s+/) : [], text: l });
    else if (/^\.\.\. then shift/.test(l)) { const a = acts[acts.length - 1]; if (a) a.goto = l; }
    else if ((m = l.match(/^Return\. Stack=\[(.*)\]/))) { const a = acts[acts.length - 1]; if (a) a.snap = m[1].trim() ? m[1].trim().split(/\s+/) : []; }
    else if ((m = l.match(/^Popping (\S+)/))) acts.push({ k: 'pop', sym: m[1] });
    else if (/^Accept/i.test(l)) acts.push({ k: 'accept' });
    else if (/syntax error|fail/i.test(l)) acts.push({ k: 'error', text: l });
    else acts.push({ k: 'other', text: l });
  }
  return acts;
}
function buildParse(acts) {
  const toks = tokOffsets();
  const nodes = [], stack = [], states = [];
  let inIdx = -1;
  acts.forEach((a, i) => {
    if (a.k === 'input') inIdx++;
    else if (a.k === 'shift') {
      const t = toks[inIdx];
      nodes.push({ id: nodes.length, sym: a.sym, t: true, text: t ? t.text : (a.sym === 'SEMI' ? ';' : ''), born: i, kids: [] });
      stack.push(nodes.length - 1);
    } else if (a.k === 'reduce') {
      const k = a.rhs.length;
      const kids = k ? stack.splice(Math.max(0, stack.length - k)) : [];
      const id = nodes.length;
      nodes.push({ id, sym: a.lhs, t: false, rule: a.rule, ruleText: `${a.lhs} ::= ${a.rhs.join(' ') || 'ε'}`, kids, born: i });
      kids.forEach(c => { nodes[c].parent = id; });
      stack.push(id);
    } else if (a.k === 'pop') stack.pop();
    states.push({ stack: stack.slice(), inIdx });
  });
  // does a subtree contain a terminal?
  const hasT = n => n.t || n.kids.some(c => hasT(nodes[c]));
  nodes.forEach(n => { n.real = hasT(n); });
  return { nodes, states, toks };
}
const RULE_NOTES = {
  'cmd ::= select': ['sqlite3Select', 'This reduction runs sqlite3Select(): name resolution, query planning AND bytecode generation all happen right here, inside the parser\'s action for this rule.'],
  'oneselect': ['sqlite3SelectNew', 'The action builds the Select object (sqlite3SelectNew) from the pieces collected so far.'],
  'expr ::= expr': ['sqlite3PExpr', 'The action builds an Expr node for this operator (sqlite3PExpr).'],
  'seltablist': ['sqlite3SrcListAppendFromTerm', 'The action adds a table to the FROM list (sqlite3SrcListAppendFromTerm).'],
  'selcollist': ['sqlite3ExprListAppend', 'The action appends a result column to the ExprList (sqlite3ExprListAppend).'],
  'expr ::= ID': ['tokenExpr', 'A bare identifier becomes a TK_ID Expr; it is matched to a real column only later, during name resolution.'],
};
function ruleNote(text) {
  for (const [k, v] of Object.entries(RULE_NOTES)) if (text.startsWith(k)) return v;
  return null;
}

function renderParse(root) {
  const acts = parseParserTrace(S.T.parser);
  if (!acts.length) { root.append(h('div', { class: 'banner' }, 'No parser trace was recorded.')); return; }
  const P = buildParse(acts);
  const nShift = acts.filter(a => a.k === 'shift').length, nRed = acts.filter(a => a.k === 'reduce').length;
  if (acts.some(a => a.k === 'error')) root.append(h('div', { class: 'banner' }, `The parser rejected this SQL: ${S.T.compile_error || 'syntax error'}. Step through to see the exact token where no grammar rule matched.`));
  root.append(explainBox('c',
    h('p', null, 'SQLite\'s parser is generated by ', h('b', null, 'Lemon'), ' (an LALR(1) parser generator) from the grammar in parse.y. It works with a ', h('b', null, 'stack'),
      '. For each token it either ', h('b', { style: { color: 'var(--k2)' } }, 'SHIFTs'), ' (pushes the token) or ', h('b', { style: { color: 'var(--k1)' } }, 'REDUCEs'),
      ' (recognises a grammar rule on top of the stack, pops its right-hand side and pushes its left-hand side). Every reduce runs a small C action that builds the parse objects: Select, Expr, SrcList. ',
      `This statement took ${nShift} shifts and ${nRed} reduces. The tree below grows bottom-up as rules are reduced; drag the slider or press play.`),
    h('p', { class: 'small' }, 'Engine: ', fnLink('sqlite3Parser'), ' / ', fnLink('yy_reduce'), ' · Driver: ', fnLink('sqlite3RunParser'))));
  let hideEps = true;
  const stackEl = h('div', { class: 'pstack' });
  const actEl = h('div', { class: 'paction' });
  const sqlEl = h('div', { class: 'sqlbig', style: { fontSize: '15px', lineHeight: '2.2', padding: '8px 14px' } });
  const treeEl = h('div', { class: 'ptree' });
  const epsBox = h('label', { class: 'small', style: { marginLeft: '8px' } }, h('input', { type: 'checkbox', checked: true, onchange: e => { hideEps = e.target.checked; draw(cur); } }), ' hide empty (ε) rules');
  let cur = acts.length - 1;
  const draw = i => {
    cur = i;
    const a = acts[i], st = P.states[i];
    // stack
    stackEl.innerHTML = '';
    stackEl.append(h('span', { class: 'bottom' }, 'bottom ▸'));
    st.stack.forEach((id, k) => {
      const n = P.nodes[id];
      stackEl.append(h('span', { class: `sym ${n.t ? 't' : 'nt'} ${n.born === i ? 'new' : ''}`, title: n.t ? `token "${n.text}"` : n.ruleText }, n.sym));
    });
    stackEl.append(h('span', { class: 'bottom' }, '◂ top'));
    // action
    actEl.innerHTML = '';
    const tk = P.toks[st.inIdx];
    if (a.k === 'input') actEl.append(h('span', { class: 'k input' }, 'INPUT'), `next token from the tokenizer: ${a.sym}${tk ? ` "${tk.text}"` : ' (end of input)'}${a.state != null ? `  ·  parser state ${a.state}` : ''}`);
    else if (a.k === 'shift') actEl.append(h('span', { class: 'k shift' }, 'SHIFT'), `push ${a.sym} onto the stack`);
    else if (a.k === 'reduce') {
      const note = ruleNote(`${a.lhs} ::= ${a.rhs.join(' ')}`) || ruleNote(a.lhs);
      actEl.append(h('span', { class: 'k reduce' }, 'REDUCE'), `rule ${a.rule}:  ${a.lhs} ::= ${a.rhs.join(' ') || 'ε (nothing)'}`,
        h('div', { class: 'small', style: { fontFamily: 'var(--sans)', marginTop: '3px' } },
          a.rhs.length ? `pop ${a.rhs.length} symbol${a.rhs.length > 1 ? 's' : ''}, push ${a.lhs}. ` : `pop nothing, push ${a.lhs}: an optional part of the grammar that is absent here. `,
          note ? h('span', { style: { color: 'var(--k4)' } }, note[1], ' ', fnLink(note[0])) : null));
    } else if (a.k === 'pop') {
      const hadErr = acts.slice(0, i).some(x => x.k === 'error');
      actEl.append(h('span', { class: 'k other' }, hadErr ? 'DISCARD' : 'ACCEPT'), hadErr ? `give up after the syntax error: pop ${a.sym} off the stack` : `the input is a complete command; clean up the stack (pop ${a.sym})`);
    } else if (a.k === 'error') {
      actEl.append(h('span', { class: 'k other', style: { color: 'var(--bad)' } }, 'SYNTAX ERROR'), `no grammar rule allows ${tk ? '"' + tk.text + '"' : 'this token'} here, so sqlite3RunParser stops and reports: ${S.T.compile_error || 'syntax error'}`);
    }
    else actEl.append(h('span', { class: 'k other' }, a.k.toUpperCase()), a.text || '');
    // sql highlight
    sqlEl.innerHTML = '';
    const s = stmtText();
    let at = 0;
    P.toks.forEach((t, k) => {
      if (t.start > at) sqlEl.append(s.slice(at, t.start));
      const sp = h('span', { class: `tk k-${tokClass(t.name, t.text)} ${k === st.inIdx ? 'on' : ''}` }, s.slice(t.start, t.end));
      if (k > st.inIdx) { sp.style.opacity = .35; sp.style.borderBottomColor = 'transparent'; }
      sqlEl.append(sp);
      at = t.end;
    });
    if (at < s.length) sqlEl.append(s.slice(at));
    drawParseTree(treeEl, P, i, hideEps);
  };
  root.append(makeStepper(acts.length, acts.length - 1, draw, { speed: 260, extra: epsBox }),
    h('div', { class: 'grid2' },
      h('div', null, h('h3', null, 'Input (the highlighted token is the lookahead)'), sqlEl),
      h('div', null, h('h3', null, 'Parser stack'), stackEl, actEl)),
    h('h3', { style: { marginTop: '12px' } }, 'Parse tree (built bottom-up; leaves are tokens, inner nodes are reduced rules)'), treeEl);
}

function drawParseTree(el, P, upto, hideEps) {
  const vis = n => n.born <= upto && (!hideEps || n.real);
  const nodes = P.nodes.filter(vis);
  const kidsOf = n => n.kids.map(c => P.nodes[c]).filter(vis);
  const w = n => Math.max(30, (n.t ? Math.max(n.sym.length, n.text.length) : n.sym.length) * 7 + 14);
  const height = new Map();
  const hgt = n => {
    if (height.has(n.id)) return height.get(n.id);
    const ks = kidsOf(n);
    const v = ks.length ? 1 + Math.max(...ks.map(hgt)) : 0;
    height.set(n.id, v);
    return v;
  };
  const roots = nodes.filter(n => n.parent == null || P.nodes[n.parent].born > upto || !vis(P.nodes[n.parent]));
  roots.sort((a, b) => a.id - b.id);
  let x = 10;
  const pos = new Map();
  const place = n => {
    const ks = kidsOf(n);
    if (!ks.length) {
      pos.set(n.id, x + w(n) / 2);
      x += w(n) + 8;
      return;
    }
    const x0 = x;
    ks.forEach(place);
    let cx = (pos.get(ks[0].id) + pos.get(ks[ks.length - 1].id)) / 2;
    if (x - x0 < w(n) + 8) { x = x0 + w(n) + 8; cx = x0 + w(n) / 2; }
    pos.set(n.id, cx);
  };
  roots.forEach(place);
  const maxH = Math.max(0, ...nodes.map(hgt));
  const NH = 22, VG = 30, top = 16;
  const W = x + 10, H = top + (maxH + 1) * (NH + VG) + 18;
  const y = n => top + (maxH - hgt(n)) * (NH + VG);
  const svg = sv('svg', { width: W, height: H });
  for (const n of nodes) for (const k of kidsOf(n)) {
    const x1 = pos.get(n.id), y1 = y(n) + NH, x2 = pos.get(k.id), y2 = y(k);
    svg.append(sv('path', { d: `M${x1} ${y1} C${x1} ${y1 + VG / 2}, ${x2} ${y2 - VG / 2}, ${x2} ${y2}` }));
  }
  for (const n of nodes) {
    const isSel = n.sym === 'cmd' && kidsOf(n).some(k => k.sym === 'select');
    const g = sv('g', { class: `n ${n.t ? 't' : ''} ${n.born === upto ? 'new' : ''} ${isSel ? 'select' : ''}`, transform: `translate(${pos.get(n.id) - w(n) / 2},${y(n)})` });
    g.append(sv('rect', { width: w(n), height: NH, rx: 5, ...(n.real ? {} : { 'stroke-dasharray': '3 2', opacity: .6 }) }));
    g.append(sv('text', { x: w(n) / 2, y: 15, 'text-anchor': 'middle' }, n.sym));
    if (n.t && n.text && n.text !== n.sym) g.append(sv('text', { x: w(n) / 2, y: NH + 12, 'text-anchor': 'middle', class: 'tok-text' }, n.text.length > 18 ? n.text.slice(0, 17) + '…' : n.text));
    const title = sv('title', null, n.t ? `token ${n.sym} "${n.text}"` : `rule ${n.rule}: ${n.ruleText}${isSel ? '\n→ sqlite3Select() runs when this is reduced' : ''}`);
    g.append(title);
    svg.append(g);
  }
  el.innerHTML = '';
  el.append(svg);
  const newest = nodes.find(n => n.born === upto);
  if (newest) {
    const nx = pos.get(newest.id);
    if (nx < el.scrollLeft + 40 || nx > el.scrollLeft + el.clientWidth - 40) el.scrollLeft = nx - el.clientWidth / 2;
  }
}

/* ===================================================================
   5. RESOLVE NAMES / AST stages (treetrace)
   =================================================================== */
function parseTreeTrace(txt) {
  const stages = [];
  let cur = null;
  for (const l of (txt || '').split('\n')) {
    const m = l.match(/^(\d+)\/(-?\d+)\/\S*: (.*)$/);
    if (m) { cur = { sel: m[1], title: m[3].replace(/:\s*$/, ''), lines: [] }; stages.push(cur); continue; }
    if (cur && l.trim() && /^(\||'|\s)/.test(l)) cur.lines.push(l);
  }
  return stages;
}
function treeFromLines(lines) {
  const root = { label: '', kids: [], level: -1 };
  const stack = [root];
  for (const l of lines) {
    const m = l.match(/^((?:\|   |    )*)(\|-- |'-- )(.*)$/);
    if (!m) { const last = stack[stack.length - 1]; if (last !== root) last.label += ' ' + l.trim(); continue; }
    const node = { label: m[3], kids: [], level: m[1].length / 4 };
    while (stack.length > 1 && stack[stack.length - 1].level >= node.level) stack.pop();
    stack[stack.length - 1].kids.push(node);
    stack.push(node);
  }
  return root.kids;
}
function cursorTables(stages) {
  const map = new Map();
  for (const st of stages) for (const l of st.lines) {
    const m = l.match(/\{(\d+):\*\}\s+(\S+)(?:\s+AS\s+(\S+))?.*?tab='([^']+)'/);
    if (m) map.set(+m[1], { tab: m[4], alias: m[3] || m[2] });
  }
  return map;
}
const AST_KW = /\b(SELECT|FROM|WHERE|result-set|ORDERBY|GROUPBY|HAVING|LIMIT|OFFSET|AS|EQ|NE|GT|GE|LT|LE|AND|OR|NOT|ID|AGG_FUNCTION|FUNCTION|SPAN|ON|USING|JOIN|LEFT|INNER|DISTINCT|MULT|PLUS|MINUS|COLUMN|AGG_COLUMN|IN|BETWEEN|CASE|DESC|ASC|NULL|STAR|VALUES|INSERT|UPDATE|DELETE|INTO)\b/g;
function astLabel(label, curTabs) {
  let html = esc(label)
    .replace(/(pTab=\S+|fg\.af=\S+|selFlags=\S+|nSelectRow=\S+|ptr=\S+|nCol=\S+|used=\S+|iDb=\S+)/g, '<span class="noise">$1</span>')
    .replace(/(&quot;[^&]*?&quot;|'[^']*')/g, '<span class="str">$1</span>')
    .replace(AST_KW, '<span class="kw">$1</span>');
  const anns = [];
  html = html.replace(/\{(\d+):(-?\d+)\}/g, (m0, c, k) => {
    const ct = curTabs.get(+c);
    if (ct) {
      const cols = S.tableCols.get(ct.tab) || [];
      anns.push(`${ct.alias}.${+k < 0 ? 'rowid' : (cols[+k] || 'col' + k)}`);
    }
    return `<span class="ref">{${c}:${k}}</span>`;
  });
  html = html.replace(/\{(\d+):\*\}/g, (m0, c) => `<span class="ref">{${c}:*}</span>`);
  if (anns.length) html += `<span class="ann">= ${esc(anns.join(', '))}</span>`;
  return html;
}
function renderAst(root) {
  const stages = parseTreeTrace(S.T.tree);
  const curTabs = cursorTables(stages);
  root.append(explainBox('c',
    h('p', null, 'When the parser reduces the top rule, ', fnLink('sqlite3Select'), ' takes the Select object and transforms it in passes before generating code. The most important pass is ',
      h('b', null, 'name resolution'), ' (', fnLink('sqlite3ResolveSelectNames'), '): every identifier is looked up in the schema and replaced by a reference ',
      code('{cursor:column}'), '. After that, SQLite no longer uses names at all: ', code('{0:1}'), ' means "cursor 0, column 1", and column -1 means the rowid.'),
    h('p', { class: 'small' }, 'Below: the tree after each pass, as printed by SQLite\'s own TREETRACE debug output. Boxes outlined in amber changed since the previous pass.')));
  if (!stages.length) { root.append(h('div', { class: 'note' }, 'No AST trace for this statement (TREETRACE covers SELECT, and the SELECT parts of INSERT/UPDATE/DELETE).')); return; }
  const withTree = stages.map((s, i) => ({ ...s, i, tree: treeFromLines(s.lines) }));
  const pills = h('div', { class: 'pills' });
  const view = h('div', { class: 'panel' });
  const msgs = h('div', { class: 'small', style: { marginTop: '10px' } });
  let sel = withTree.map(s => s.lines.length > 0).lastIndexOf(true);
  const prevTreeOf = i => { for (let k = i - 1; k >= 0; k--) if (withTree[k].lines.length) return withTree[k]; return null; };
  const draw = () => {
    pills.innerHTML = '';
    withTree.forEach((s, i) => {
      if (!s.lines.length) return;
      pills.append(h('span', { class: 'pill' + (i === sel ? ' on' : ''), onclick: () => { sel = i; draw(); } }, `${s.title}`, h('span', { class: 'cnt' }, `#${s.sel}`)));
    });
    const s = withTree[sel];
    const prev = prevTreeOf(sel);
    const prevSet = new Set();
    if (prev) (function walk(ns) { for (const n of ns) { prevSet.add(n.level + '|' + n.label); walk(n.kids); } })(prev.tree);
    view.innerHTML = '';
    view.append(h('h3', null, `SELECT #${s.sel} · ${s.title}`));
    const mk = ns => h('ul', { class: 'tree' }, ns.map(n => h('li', null,
      h('span', { class: 'anode' + (prev && !prevSet.has(n.level + '|' + n.label) ? ' changed' : ''), html: astLabel(n.label, curTabs) }),
      n.kids.length ? mk(n.kids) : null)));
    view.append(mk(s.tree));
    msgs.innerHTML = '';
    msgs.append(h('b', null, 'Passes and messages, in order: '), ...withTree.map((x, i) => h('span', { style: { color: i === sel ? 'var(--k1)' : x.lines.length ? 'var(--ink)' : 'var(--muted-2)', fontWeight: i === sel ? 800 : 400 } }, x.title, i < withTree.length - 1 ? ' → ' : '')));
  };
  draw();
  const legend = h('div', { class: 'ast-notes' },
    curTabs.size ? h('div', null, h('b', null, 'Cursor numbers in this query: '), [...curTabs].map(([c, t]) => `{${c}:…} = ${t.tab}${t.alias !== t.tab ? ' (' + t.alias + ')' : ''}`).join(' · ')) : null);
  root.append(pills, view, msgs, legend);
}

/* ===================================================================
   6. PLAN (query planner, where.c)
   =================================================================== */
const logEst = x => Math.pow(2, x / 10);
function fmtEst(x) {
  const v = logEst(x);
  if (v < 10) return v.toFixed(1);
  if (v < 1e4) return fmtN(Math.round(v));
  if (v < 1e6) return (v / 1e3).toFixed(0) + 'K';
  if (v < 1e9) return (v / 1e6).toFixed(1) + 'M';
  return (v / 1e9).toFixed(1) + 'G';
}
function loopDesc(name, flags) {
  const f = parseInt(flags, 16);
  const idx = name.includes('.') ? name.slice(name.indexOf('.') + 1) : null;
  if (f & 0x4000) return 'build an automatic index';
  if (idx) return `index ${idx}${f & 0x40 ? ' (covering)' : ''}${f & 0x1 ? ', equality' : ''}${f & 0x2 ? ', range' : ''}`;
  if ((f & 0x100) && (f & 0x1)) return 'rowid lookup (rowid = ?)';
  if ((f & 0x100) && (f & 0x2)) return 'rowid range';
  return 'full table scan';
}
function parseWhere(txt) {
  const re = /^\s*(?:([a-z][a-z-]*):)?\s*(\S)\s*(\d+)\.[0-9a-f]+\.[0-9a-f]+\s+(\S+)\s+(?:\S+\s+)?f\s+([0-9a-f]+)\s+N\s+(\d+)\s+cost\s+(-?\d+),(-?\d+),(-?\d+)/i;
  const cands = [];
  let afterSolution = false;
  const solutions = [];
  for (const l of (txt || '').split('\n')) {
    if (/^\*\*\* Optimizer Start/.test(l)) afterSolution = false;
    const sm = l.match(/^---- Solution cost=(-?\d+), nRow=(-?\d+)/);
    if (sm) { afterSolution = true; solutions.push({ cost: +sm[1], nRow: +sm[2] }); continue; }
    if (/^\*\*\* Optimizer Finished/.test(l)) afterSolution = false;
    const m = l.match(re);
    if (!m) continue;
    const c = { act: m[1] || (afterSolution ? 'chosen' : 'loop'), tab: m[4].split('.')[0], name: m[4], flags: m[5], setup: +m[7], run: +m[8], out: +m[9] };
    cands.push(c);
  }
  return { cands, solutions };
}
function eqpExplain(d) {
  if (/^SCAN (\S+)( USING (COVERING )?INDEX (\S+))?/.test(d)) {
    const m = d.match(/^SCAN (\S+)( USING (COVERING )?INDEX (\S+))?/);
    return m[2] ? ['⟳', `Walk the whole index ${m[4]} in order${m[3] ? '; it holds every needed column, so the table itself is never read' : ''}.`]
      : ['⟳', `Full scan: visit every row of ${m[1]} in rowid order, leaf page after leaf page.`];
  }
  if (/^SEARCH (\S+) USING INTEGER PRIMARY KEY/.test(d)) return ['⌖', 'Jump straight to the row by its rowid: one binary search down the table b-tree (O(log n) pages).'];
  if (/^SEARCH (\S+) USING (COVERING )?INDEX (\S+)/.test(d)) {
    const m = d.match(/^SEARCH (\S+) USING (COVERING )?INDEX (\S+)/);
    return ['⌖', `Binary-search index ${m[3]} for the matching entries${m[2] ? ' (covering: the index has all needed columns)' : `, then fetch each row from ${m[1]} by rowid`}.`];
  }
  if (/TEMP B-TREE FOR ORDER BY/.test(d)) return ['⇅', 'The rows come out in the wrong order, so they go into a sorter and are sorted at the end.'];
  if (/TEMP B-TREE FOR GROUP BY/.test(d)) return ['⇅', 'Rows are sorted by the GROUP BY key so equal keys end up next to each other, then aggregated group by group.'];
  if (/TEMP B-TREE FOR DISTINCT/.test(d)) return ['⇅', 'A temporary b-tree remembers rows already output, to drop duplicates.'];
  if (/AUTOMATIC/.test(d)) return ['⚙', 'SQLite builds a temporary index just for this query, because that is cheaper than repeated scans.'];
  if (/CO-ROUTINE|SUBQUERY|MATERIALIZE/.test(d)) return ['↻', 'A subquery, run as a co-routine or stored in a temporary table.'];
  return ['•', ''];
}
function renderPlan(root) {
  const T = S.T;
  root.append(explainBox('c',
    h('p', null, 'Inside sqlite3Select, ', fnLink('sqlite3WhereBegin'), ' runs the ', h('b', null, 'query planner'),
      '. For every table in the FROM clause it lists the possible ways to read it (full scan, rowid lookup, each usable index), estimates the cost of each, and then a solver (',
      fnLink('wherePathSolver'), ') picks the cheapest order and access method for the whole join.'),
    h('p', { class: 'small' }, 'Costs are "LogEst" numbers: 10 × log2(x), so +10 means twice as expensive. Without ANALYZE statistics the planner assumes every table has about 1,048,576 rows (',
      fnLink('sqlite3StartTable'), ' sets nRowLogEst = 200), which is why the estimates are much larger than the real row counts.')));
  const eqp = h('div', { class: 'eqp' });
  const byId = new Map(T.eqp.map(r => [r[0], r]));
  const depthOf = r => { let d = 0, p = r[1]; while (p && byId.has(p) && d < 20) { d++; p = byId.get(p)[1]; } return d; };
  T.eqp.forEach(r => {
    const [ic, tx] = eqpExplain(r[2]);
    const scan = /^SCAN/.test(r[2]) && !/INDEX/.test(r[2]);
    eqp.append(h('div', { class: 'eqpn', style: { marginLeft: depthOf(r) * 26 + 'px', '--lc': scan ? 'var(--c4)' : /TEMP|AUTOMATIC/.test(r[2]) ? 'var(--cs)' : 'var(--c3)' } },
      h('div', { class: 'ic' }, ic), h('div', { class: 'tx' }, h('b', null, r[2]), h('span', null, tx))));
  });
  if (!T.eqp.length) eqp.append(h('div', { class: 'muted' }, 'This statement has no query plan (no tables are searched).'));
  const W = parseWhere(T.where);
  const candPanel = h('div', { class: 'panel' }, h('h3', null, 'Every access path the planner considered'));
  if (W.cands.length) {
    const chosen = new Set(W.cands.filter(c => c.act === 'chosen').map(c => c.name + '|' + c.flags));
    const byTab = new Map();
    for (const c of W.cands) {
      if (c.act === 'chosen') continue;
      const key = c.name + '|' + c.flags + '|' + c.run;
      if (!byTab.has(c.tab)) byTab.set(c.tab, new Map());
      byTab.get(c.tab).set(key, c);
    }
    if (!byTab.size) for (const c of W.cands) { if (!byTab.has(c.tab)) byTab.set(c.tab, new Map()); byTab.get(c.tab).set(c.name + c.flags, c); }
    for (const [tab, m] of byTab) {
      const list = [...m.values()];
      const max = Math.max(...list.map(c => c.run), 1);
      candPanel.append(h('div', { style: { margin: '10px 0 3px', fontWeight: 800 } }, tab));
      for (const c of list) {
        const win = chosen.has(c.name + '|' + c.flags);
        const row = h('div', { class: 'cand' + (win ? ' win' : '') },
          h('div', { class: 'nm', title: c.name }, (win ? '✔ ' : '') + loopDesc(c.name, c.flags)),
          h('div', { class: 'bar' }, h('i', { style: { width: Math.max(2, c.run / max * 100) + '%' } })),
          h('div', { class: 'cost' }, `cost ${c.run} ≈ ${fmtEst(c.run)} · rows ≈ ${fmtEst(c.out)}`));
        tip(row, `<b>${esc(c.name)}</b> flags=0x${c.flags}<br>setup ${c.setup} · run ${c.run} (≈${fmtEst(c.run)}) · rows out ${c.out} (≈${fmtEst(c.out)})<br><span class="muted">${c.act}</span>`);
        candPanel.append(row);
      }
    }
    if (W.solutions.length) candPanel.append(h('div', { class: 'small', style: { marginTop: '8px' } }, `Solver result: total cost ${W.solutions[W.solutions.length - 1].cost} (≈${fmtEst(W.solutions[W.solutions.length - 1].cost)}), estimated ${fmtEst(W.solutions[W.solutions.length - 1].nRow)} output rows. ✔ = chosen.`));
  } else candPanel.append(h('div', { class: 'muted' }, 'No planner trace for this statement.'));
  const raw = h('pre', { class: 'raw' });
  raw.innerHTML = esc(T.where || '').replace(/^(.*(Solution|Optimizer).*)$/gm, '<span class="hl">$1</span>').replace(/^(\s*(add|replace|with|skip):.*)$/gm, '<span class="hl2">$1</span>');
  root.append(h('div', { class: 'grid2' },
    h('div', { class: 'panel' }, h('h3', null, 'The chosen plan (EXPLAIN QUERY PLAN)'), eqp),
    candPanel),
    h('details', null, h('summary', null, 'Raw planner trace (WHERETRACE output from where.c)'), raw));
}

/* ===================================================================
   7. BYTECODE PROGRAM
   =================================================================== */
function renderCode(root) {
  const T = S.T, prog = S.prog;
  if (!T.program) { root.append(h('div', { class: 'banner' }, T.compile_error || 'No program.')); return; }
  const initT = prog[0]?.name === 'Init' ? prog[0].p2 : null;
  root.append(explainBox('x',
    h('p', null, 'sqlite3Select did not build a tree to interpret. It wrote a ', h('b', null, 'program'), ' for the VDBE, a virtual machine with registers ',
      code('r[1]..r[' + T.program.nMem + ']'), ' and cursors. This one has ', h('b', null, plural(T.program.nOp, 'instruction')), ', ',
      plural(T.program.nCursor, 'cursor'), '. ', fnLink('sqlite3VdbeExec'), ' runs it with one big switch statement: one ', code('case OP_…:'), ' per opcode.'),
    h('p', { class: 'small' }, 'Arrows on the left are jumps (amber = backward, which makes a loop; shaded rows are loop bodies). ',
      initT != null ? `Instruction 0 (Init) jumps to ${initT}: the setup block at the end starts the transaction and loads constants, then jumps back to 1. ` : '',
      'Hover an instruction for an explanation; click an opcode name to read its source.')));
  const info = h('div', { class: 'panel', style: { position: 'sticky', top: '0' } }, h('h3', null, 'Selected instruction'), h('div', { class: 'muted' }, 'Click an instruction.'));
  const showInfo = a => {
    const op = prog[a];
    info.innerHTML = '';
    info.append(h('h3', null, 'Selected instruction'),
      h('div', { style: { fontSize: '15px', marginBottom: '6px' } }, h('b', { class: 'mono' }, `${a}  `), opLink(op.name), h('span', { class: 'muted mono' }, `  p1=${op.p1} p2=${op.p2} p3=${op.p3}${op.p4 ? ' p4=' + op.p4 : ''} p5=${op.p5}`)),
      h('p', null, opDoc(op)),
      op.comment ? h('p', { class: 'small' }, 'Comment from the code generator: ', code(op.comment)) : null,
      op.jump ? h('p', { class: 'small' }, `Can jump to ${op.p2}.`) : null);
  };
  const L = makeListing(prog, { onClick: showInfo });
  L.el.style.maxHeight = 'clamp(340px, calc(100vh - 330px), 900px)';
  // cursors table
  const curs = h('div', { class: 'panel' }, h('h3', null, 'Cursors this program opens'));
  prog.filter(op => /^(OpenRead|OpenWrite|OpenEphemeral|OpenAutoindex|OpenPseudo|SorterOpen|OpenDup)$/.test(op.name)).forEach(op => {
    let what = op.name === 'SorterOpen' ? 'sorter (temporary sort space)' : op.name === 'OpenPseudo' ? `pseudo-table over r[${op.p2}]` : op.name === 'OpenEphemeral' ? 'temporary b-tree' : objAt(op.p2) + ` (root page ${op.p2})`;
    curs.append(h('div', { style: { margin: '3px 0' } }, h('b', { class: 'mono' }, `cursor ${op.p1}`), ' → ', what, h('span', { class: 'dim' }, `  (opened at ${op.addr})`)));
  });
  const cats = h('div', { class: 'panel' }, h('h3', null, 'Opcode colors'),
    ...[['cursor', 'moves a b-tree cursor (B-Tree layer)'], ['sorter', 'sorter'], ['flow', 'control flow / comparisons'], ['data', 'registers & values'], ['result', 'returns a row'], ['txn', 'transaction / locks'], ['misc', 'markers']]
      .map(([c, t]) => h('div', null, h('b', { class: 'mono oc-' + c }, c.padEnd(7, ' ')), ' ', h('span', { class: 'small' }, t))));
  root.append(h('div', { class: 'codegrid' },
    L.el, h('div', { class: 'cols' }, info, curs, cats)));
  showInfo(0);
}
