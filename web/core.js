'use strict';
/* =====================================================================
   core.js — helpers, shared state, the database-file decoder, opcode
   explanations and the reusable visual components.
   ===================================================================== */

/* ---------------- DOM helpers ---------------- */
function h(tag, props, ...kids) {
  const e = document.createElement(tag);
  if (props) for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'style' && typeof v === 'object') {
      for (const [sk, sv2] of Object.entries(v)) {
        if (sv2 == null) continue;
        if (sk.startsWith('--')) e.style.setProperty(sk, sv2); else e.style[sk] = sv2;
      }
    }
    else if (k === 'html') e.innerHTML = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  addKids(e, kids);
  return e;
}
function addKids(e, kids) {
  for (const k of kids.flat(Infinity)) {
    if (k == null || k === false) continue;
    e.append(k instanceof Node ? k : document.createTextNode(String(k)));
  }
}
const SVGNS = 'http://www.w3.org/2000/svg';
function sv(tag, attrs, ...kids) {
  const e = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs || {})) if (v != null) e.setAttribute(k, v);
  addKids(e, kids);
  return e;
}
const $ = (s, r = document) => r.querySelector(s);
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmtN = n => Number(n).toLocaleString('en-US');
function fmtBytes(n) {
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
  return (n / 1048576).toFixed(1) + ' MB';
}
function plural(n, w, ws) { return `${fmtN(n)} ${n === 1 ? w : (ws || w + 's')}`; }

async function api(path, opts) {
  const r = await fetch(path, opts);
  const ct = r.headers.get('content-type') || '';
  if (ct.includes('json')) {
    const j = await r.json();
    if (!r.ok) throw Object.assign(new Error(j.error || r.statusText), { body: j });
    return j;
  }
  if (!r.ok) throw new Error(r.statusText);
  return r;
}

/* ---------------- shared state ---------------- */
const S = {
  meta: null, dbs: [], run: null, T: null, file: null, stage: null,
  prog: [], evPh: [[], [], [], [], []], evStep: [], schema: [], objByRoot: new Map(),
  pageOwner: new Map(), ownerColor: new Map(), tableCols: new Map(),
};

const LAYERS = {
  c: { name: 'Compiler', n: 1, color: 'var(--c1)', tile: 'var(--t1)', ink: 'var(--k1)', desc: 'tokenizer, parser, name resolution, query planner, code generator' },
  x: { name: 'VDBE', n: 2, color: 'var(--c2)', tile: 'var(--t2)', ink: 'var(--k2)', desc: 'the bytecode virtual machine that runs the compiled program' },
  b: { name: 'B-Tree', n: 3, color: 'var(--c3)', tile: 'var(--t3)', ink: 'var(--k3)', desc: 'tables and indexes as b-trees of pages; cursors move through them' },
  p: { name: 'Pager', n: 4, color: 'var(--c4)', tile: 'var(--t4)', ink: 'var(--k4)', desc: 'page cache, locking, transactions and the rollback journal' },
  v: { name: 'VFS', n: 5, color: 'var(--c5)', tile: 'var(--t5)', ink: 'var(--k5)', desc: 'the OS interface: open, read, write, lock, fsync (os_unix.c)' },
};
const LANE_ORDER = ['x', 'b', 'p', 'v'];
const PHASES = ['open', 'schema', 'compile', 'exec', 'final'];

/* Read a CSS custom property of the current theme (canvas drawing needs real colors). */
function cssv(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#888'; }

/* Colors for database objects (page owners): pastel tiles that read on paper and on dark. */
const OBJ_COLORS = ['#7fb3e6', '#9fd28f', '#f3b47f', '#e7a3c4', '#b79ce6', '#7fcfc4', '#efb041', '#c5d37a', '#d9a3f0', '#8fd3e8', '#f0c987', '#f08f8f'];
function ownerColor(name) {
  if (!name) return '#d8cfc2';
  if (name === 'sqlite_schema' || name === 'sqlite_master') return '#c6bbac';
  if (!S.ownerColor.has(name)) S.ownerColor.set(name, OBJ_COLORS[S.ownerColor.size % OBJ_COLORS.length]);
  return S.ownerColor.get(name);
}

/* ---------------- source links ---------------- */
function fnLine(fn, ln) {
  if (ln > 0) return ln;
  return (S.meta && S.meta.funcs[fn]) || 0;
}
function fnLink(fn, ln, label) {
  const line = fnLine(fn, ln);
  return h('span', { class: 'fn', title: line ? `sqlite3.c:${line} — click to read the source` : fn,
    onclick: e => { e.stopPropagation(); if (line) openSource(line, fn); } }, label || fn);
}
function opLink(name) {
  const line = S.meta && S.meta.opcodes[name];
  return h('span', { class: 'fn', title: line ? `case OP_${name}: at sqlite3.c:${line}` : name,
    onclick: e => { e.stopPropagation(); if (line) openSource(line, 'OP_' + name); } }, name);
}

/* ---------------- tooltip ---------------- */
const tipEl = () => $('#tip');
function showTip(e, html) {
  const t = tipEl();
  t.innerHTML = html;
  t.classList.remove('hidden');
  const x = Math.min(e.clientX + 14, window.innerWidth - t.offsetWidth - 8);
  const y = Math.min(e.clientY + 14, window.innerHeight - t.offsetHeight - 8);
  t.style.left = x + 'px';
  t.style.top = y + 'px';
}
function hideTip() { tipEl().classList.add('hidden'); }
function tip(el, html) {
  el.addEventListener('mousemove', e => showTip(e, typeof html === 'function' ? html() : html));
  el.addEventListener('mouseleave', hideTip);
  return el;
}

/* =====================================================================
   Database file decoder (reads the original .db bytes in the browser)
   ===================================================================== */
class DbFile {
  constructor(buf) {
    this.b = new Uint8Array(buf);
    this.dv = new DataView(buf);
    const ps = this.b.length >= 18 ? this.dv.getUint16(16) : 4096;
    this.pageSize = ps === 1 ? 65536 : (ps || 4096);
    this.reserved = this.b[20] || 0;
    this.usable = this.pageSize - this.reserved;
    this.nPages = Math.floor(this.b.length / this.pageSize);
    this.cache = new Map();
    this.td = new TextDecoder();
  }
  varint(o) {
    let v = 0;
    for (let i = 0; i < 9; i++) {
      const c = this.b[o + i];
      if (c === undefined) return [v, i || 1];
      if (i === 8) return [v * 256 + c, 9];
      v = v * 128 + (c & 0x7f);
      if (!(c & 0x80)) return [v, i + 1];
    }
    return [v, 9];
  }
  value(st, d, sz) {
    const b = this.b;
    if (st === 0) return { t: 'NULL', k: 'n' };
    if (st === 8) return { t: '0', k: 'i' };
    if (st === 9) return { t: '1', k: 'i' };
    if (st >= 1 && st <= 6) {
      if (sz === 8) return { t: this.dv.getBigInt64(d).toString(), k: 'i' };
      let v = 0;
      for (let i = 0; i < sz; i++) v = v * 256 + b[d + i];
      if (b[d] & 0x80) v -= Math.pow(2, 8 * sz);
      return { t: String(v), k: 'i' };
    }
    if (st === 7) return { t: String(this.dv.getFloat64(d)), k: 'r' };
    if (st >= 12 && st % 2 === 0) {
      let hx = '';
      for (let i = 0; i < Math.min(sz, 12); i++) hx += b[d + i].toString(16).padStart(2, '0');
      return { t: `x'${hx}${sz > 12 ? '…' : ''}'`, k: 'b' };
    }
    if (st >= 13) return { t: this.td.decode(b.subarray(d, d + sz)), k: 's' };
    return { t: '?', k: 'u' };
  }
  record(o, nLocal, nTotal) {
    const [hdr, n] = this.varint(o);
    if (hdr > nLocal || hdr < 1) return null;
    let p = o + n, d = o + hdr;
    const vals = [], types = [];
    while (p < o + hdr) {
      const [st, k] = this.varint(p);
      p += k;
      types.push(st);
      const sz = st >= 12 ? Math.floor((st - 12) / 2) : [0, 1, 2, 3, 4, 6, 8, 8, 0, 0, 0, 0][st];
      if (d + sz > o + nLocal) vals.push({ t: '…(overflow)', k: 'o' });
      else vals.push(this.value(st, d, sz));
      d += sz;
    }
    return { hdr, types, vals, start: o, nTotal };
  }
  page(pg) {
    if (this.cache.has(pg)) return this.cache.get(pg);
    const base = (pg - 1) * this.pageSize;
    if (pg < 1 || base + this.pageSize > this.b.length) return null;
    const ho = pg === 1 ? 100 : 0;
    const t = this.b[base + ho];
    const kinds = { 2: 'index interior', 5: 'table interior', 10: 'index leaf', 13: 'table leaf' };
    const P = { pg, base, ho, type: t, kind: kinds[t] || 'not a b-tree page', cells: [] };
    if (kinds[t]) {
      P.leaf = t === 10 || t === 13;
      P.intKey = t === 5 || t === 13;
      P.freeblock = this.dv.getUint16(base + ho + 1);
      P.nCell = this.dv.getUint16(base + ho + 3);
      P.contentStart = this.dv.getUint16(base + ho + 5) || 65536;
      P.frag = this.b[base + ho + 7];
      P.hdrSize = P.leaf ? 8 : 12;
      if (!P.leaf) P.right = this.dv.getUint32(base + ho + 8);
      P.ptrStart = ho + P.hdrSize;
      const U = this.usable;
      for (let i = 0; i < P.nCell && i < 10000; i++) {
        const off = this.dv.getUint16(base + P.ptrStart + 2 * i);
        let o = base + off;
        const c = { i, off };
        if (!P.leaf) { c.child = this.dv.getUint32(o); o += 4; }
        if (t === 5) {
          const [k, n] = this.varint(o); c.key = k; o += n;
          c.size = o - (base + off);
        } else {
          const [plen, n1] = this.varint(o); o += n1; c.plen = plen;
          if (t === 13) { const [rid, n2] = this.varint(o); o += n2; c.key = rid; }
          const X = t === 13 ? U - 35 : Math.floor((U - 12) * 64 / 255) - 23;
          let local;
          if (plen <= X) local = plen;
          else {
            const M = Math.floor((U - 12) * 32 / 255) - 23;
            const K = M + ((plen - M) % (U - 4));
            local = K <= X ? K : M;
          }
          c.local = local;
          c.payloadOff = o - base;
          if (local < plen) c.ovfl = this.dv.getUint32(o + local);
          c.rec = this.record(o, local, plen);
          c.size = (o - (base + off)) + local + (local < plen ? 4 : 0);
        }
        P.cells.push(c);
      }
    }
    this.cache.set(pg, P);
    return P;
  }
  /* A short label for a cell: rowid for tables, the key fields for indexes. */
  cellLabel(P, c) {
    if (!c) return '';
    if (P.intKey) return String(c.key);
    if (!c.rec) return '?';
    return c.rec.vals.map(v => v.k === 's' ? v.t.slice(0, 10) : v.t).join(',');
  }
}

/* =====================================================================
   Opcode explanations
   ===================================================================== */
const OPDOC = {
  Init: 'Program entry. Jump to {p2}, where the one-time setup (start the transaction, load constants) lives, then come back.',
  Goto: 'Unconditional jump to {p2}.',
  Halt: 'Stop. The statement is finished: cursors are closed, and in autocommit mode the transaction ends.',
  Transaction: 'Begin a {txn} transaction on database {p1} and check that the schema cookie is still {p3} (else the statement must be recompiled).',
  TableLock: 'Note a {p3w} lock on table {p4} (root page {p2}). Only matters for shared-cache mode.',
  OpenRead: 'Open read cursor {p1} on the b-tree whose root is page {p2} ({obj2}).',
  OpenWrite: 'Open write cursor {p1} on the b-tree whose root is page {p2} ({obj2}).',
  OpenEphemeral: 'Open cursor {p1} on a brand-new temporary b-tree (lives in memory or a temp file).',
  OpenAutoindex: 'Open cursor {p1} on a temporary "automatic index" the planner decided to build for this query.',
  OpenPseudo: 'Open cursor {p1} as a pseudo-table: a single row whose record is held in register r[{p2}].',
  OpenDup: 'Open cursor {p1} as a second cursor on the same ephemeral table as cursor {p2}.',
  SorterOpen: 'Open sorter {p1}: a structure that collects records and sorts them (used for ORDER BY, GROUP BY, index builds).',
  Explain: 'No-op marker. It carries the EXPLAIN QUERY PLAN line: "{p4}".',
  Rewind: 'Move cursor {p1} to the FIRST entry of its b-tree (walk down the left edge). If the b-tree is empty, jump to {p2}.',
  Last: 'Move cursor {p1} to the LAST entry of its b-tree. If it is empty, jump to {p2}.',
  Next: 'Advance cursor {p1} to the next entry. If there is one, jump back to {p2} (run the loop body again); otherwise fall through: the loop is over.',
  Prev: 'Move cursor {p1} to the previous entry. If there is one, jump back to {p2}.',
  SeekRowid: 'Look up rowid r[{p3}] in the table of cursor {p1}: a binary search from the root page down to a leaf. If it is not there, jump to {p2}.',
  NotExists: 'Look up rowid r[{p3}] in the table of cursor {p1}. If it does not exist, jump to {p2}.',
  SeekGE: 'Position index cursor {p1} on the first entry whose key is >= the key in r[{p3}] (binary search). If there is none, jump to {p2}.',
  SeekGT: 'Position cursor {p1} on the first entry whose key is > the key in r[{p3}]. If there is none, jump to {p2}.',
  SeekLE: 'Position cursor {p1} on the last entry whose key is <= the key in r[{p3}]. If there is none, jump to {p2}.',
  SeekLT: 'Position cursor {p1} on the last entry whose key is < the key in r[{p3}]. If there is none, jump to {p2}.',
  IdxGT: 'Compare the index entry under cursor {p1} with the key in r[{p3}]. If it is greater (we ran past the range), jump to {p2}: the loop ends.',
  IdxGE: 'If the index entry under cursor {p1} is >= the key in r[{p3}], jump to {p2}.',
  IdxLT: 'If the index entry under cursor {p1} is < the key in r[{p3}], jump to {p2}.',
  IdxLE: 'If the index entry under cursor {p1} is <= the key in r[{p3}], jump to {p2}.',
  IdxRowid: 'Read the rowid stored at the end of the index entry under cursor {p1} into r[{p2}].',
  DeferredSeek: 'Remember the rowid from index cursor {p1}. Table cursor {p3} will only seek to it LATER, if a column that is not in the index is actually needed (saves work).',
  FinishSeek: 'Complete a deferred seek on cursor {p1} now.',
  Column: 'Read column {p2} of the row under cursor {p1} into r[{p3}]. The record is decoded from the cell on the current b-tree page.',
  Rowid: 'Copy the rowid of the row under cursor {p1} into r[{p2}].',
  ResultRow: 'Hand registers r[{p1}]..r[{p1+p2-1}] to the application as one result row. sqlite3_step() returns SQLITE_ROW here and the program pauses until the next sqlite3_step().',
  Integer: 'Load the integer {p1} into r[{p2}].',
  Int64: 'Load the 64-bit integer {p4} into r[{p2}].',
  Real: 'Load the number {p4} into r[{p2}].',
  String8: 'Load the string "{p4}" into r[{p2}].',
  String: 'Load the string "{p4}" into r[{p2}].',
  Null: 'Set r[{p2}]{p3range} to NULL.',
  Blob: 'Load a blob into r[{p2}].',
  Variable: 'Copy the value bound to parameter ?{p1} into r[{p2}].',
  Copy: 'Copy r[{p1}] into r[{p2}] (deep copy).',
  SCopy: 'Copy r[{p1}] into r[{p2}] (shallow copy: no new memory).',
  Move: 'Move {p3} value(s) from r[{p1}].. to r[{p2}]..',
  MakeRecord: 'Pack r[{p1}]..r[{p1+p2-1}] into one SQLite record (a header of type codes followed by the values) in r[{p3}]. This is exactly the byte format stored in b-tree cells.',
  SorterInsert: 'Put the record from r[{p2}] into sorter {p1}. Nothing is sorted yet.',
  SorterSort: 'Sort everything collected in sorter {p1} and move to the first record. If it is empty, jump to {p2}.',
  Sort: 'Sort everything in sorter {p1} and move to the first record. If it is empty, jump to {p2}.',
  SorterData: 'Copy the current (sorted) record of sorter {p1} into r[{p2}].',
  SorterNext: 'Move sorter {p1} to its next record in sorted order. If there is one, jump back to {p2}.',
  SorterCompare: 'Compare the current sorter record with r[{p3}]; jump to {p2} if they differ.',
  ResetSorter: 'Empty sorter / temporary table {p1}.',
  Insert: 'Write the record r[{p2}] under rowid r[{p3}] into the table of cursor {p1}. The b-tree finds the right leaf page and inserts a cell (splitting pages if full).',
  IdxInsert: 'Insert key r[{p2}] into the index b-tree of cursor {p1}.',
  NewRowid: 'Choose a new rowid for the table of cursor {p1} (normally the largest rowid + 1, found by moving to the last entry) and store it in r[{p2}].',
  Delete: 'Delete the row under cursor {p1}.',
  IdxDelete: 'Delete the key r[{p2}] from the index of cursor {p1}.',
  Eq: 'Compare: if r[{p3}] == r[{p1}], jump to {p2}.',
  Ne: 'Compare: if r[{p3}] != r[{p1}], jump to {p2} (this row does not match, skip it).',
  Lt: 'Compare: if r[{p3}] < r[{p1}], jump to {p2}.',
  Le: 'Compare: if r[{p3}] <= r[{p1}], jump to {p2}.',
  Gt: 'Compare: if r[{p3}] > r[{p1}], jump to {p2}.',
  Ge: 'Compare: if r[{p3}] >= r[{p1}], jump to {p2}.',
  If: 'If r[{p1}] is true (non-zero), jump to {p2}.',
  IfNot: 'If r[{p1}] is false (zero), jump to {p2}.',
  IfPos: 'If r[{p1}] > 0, subtract {p3} from it and jump to {p2}.',
  IfNotZero: 'If r[{p1}] is not zero, decrement it and jump to {p2}.',
  DecrJumpZero: 'Decrement r[{p1}]; if it becomes zero, jump to {p2}.',
  IsNull: 'If r[{p1}] is NULL, jump to {p2}.',
  NotNull: 'If r[{p1}] is not NULL, jump to {p2}.',
  IfEmpty: 'If the table of cursor {p1} has no rows, jump to {p2} (skip the whole loop).',
  Once: 'Fall through the first time only; every later time, jump to {p2}.',
  Gosub: 'Call the subroutine at {p2}: save the return address in r[{p1}] and jump.',
  Return: 'Return from a subroutine: jump to the address saved in r[{p1}].',
  BeginSubrtn: 'Start of a subroutine: set r[{p2}] (its return-address register) to NULL.',
  InitCoroutine: 'Set up a co-routine starting at {p3}; its resume address lives in r[{p1}].',
  Yield: 'Swap control with the co-routine whose address is in r[{p1}].',
  EndCoroutine: 'End of a co-routine: jump back to whoever yielded to it.',
  AggStep: 'Feed one value into aggregate {p4}. The running state (count so far, sum so far, …) lives in r[{p3}].',
  AggStep1: 'Feed one value into aggregate {p4}. The running state lives in r[{p3}].',
  AggFinal: 'Finish aggregate {p4}: turn the running state in r[{p1}] into its final value.',
  AggValue: 'Get the current value of window aggregate {p4}.',
  Compare: 'Compare the {p3} registers at r[{p1}].. with those at r[{p2}].. and remember the result for the next Jump.',
  Jump: 'Jump to {p1}, {p2} or {p3} depending on whether the last Compare found less, equal or greater.',
  Function: 'Call SQL function {p4}; the arguments start at r[{p2}] and the result goes to r[{p3}].',
  PureFunc: 'Call SQL function {p4}; the arguments start at r[{p2}] and the result goes to r[{p3}].',
  Add: 'r[{p3}] = r[{p2}] + r[{p1}]',
  Subtract: 'r[{p3}] = r[{p2}] - r[{p1}]',
  Multiply: 'r[{p3}] = r[{p2}] × r[{p1}]',
  Divide: 'r[{p3}] = r[{p2}] ÷ r[{p1}]',
  Remainder: 'r[{p3}] = r[{p2}] % r[{p1}]',
  Concat: 'r[{p3}] = r[{p2}] || r[{p1}] (string concatenation)',
  Affinity: 'Apply the column type affinities "{p4}" to r[{p1}]..',
  Cast: 'Convert r[{p1}] to another type.',
  MustBeInt: 'Make sure r[{p1}] is an integer; otherwise jump to {p2} (or raise an error).',
  RealAffinity: 'If r[{p1}] holds an integer, convert it to a real.',
  CollSeq: 'Remember collating sequence {p4} for the next function call.',
  ReleaseReg: 'Debug-build marker: registers r[{p1}].. are no longer needed.',
  Noop: 'Does nothing.',
  Close: 'Close cursor {p1}.',
  NullRow: 'Make cursor {p1} point at a "null row" (every column reads as NULL). Used for LEFT JOINs.',
  Count: 'Count the rows of cursor {p1}\'s table into r[{p2}]. Fast path: it walks the pages and adds up cell counts without decoding rows.',
  Pagecount: 'r[{p2}] = number of pages in the database file.',
  ReadCookie: 'Read a value from the database header into r[{p2}].',
  SetCookie: 'Write a value into the database header.',
  Expire: 'Mark prepared statements as expired, so they recompile before their next run.',
  ParseSchema: 'Re-read part of the schema (after a CREATE/ALTER).',
  CreateBtree: 'Allocate a new, empty b-tree (a new root page) and store its page number in r[{p2}].',
  Found: 'If the key in r[{p3}] exists in cursor {p1}, jump to {p2}.',
  NotFound: 'If the key in r[{p3}] does not exist in cursor {p1}, jump to {p2}.',
  NoConflict: 'If the key r[{p3}] has no match in index {p1} (no UNIQUE conflict), jump to {p2}.',
  IfNoHope: 'If a bloom filter says the key cannot be in cursor {p1}, jump to {p2}.',
  SeekScan: 'Optimization hint: try a few Next steps before doing a full seek.',
  Filter: 'Check the bloom filter in r[{p1}]: if the key definitely is not there, jump to {p2}.',
  FilterAdd: 'Add the key to the bloom filter in r[{p1}].',
  ZeroOrNull: 'r[{p2}] = 0, or NULL if either operand is NULL.',
  IfNullRow: 'If cursor {p1} is on a null row, set r[{p3}] to NULL and jump to {p2}.',
  SeekEnd: 'Move cursor {p1} past the last entry (to append).',
  Sequence: 'Store the next sequence number of cursor {p1} in r[{p2}].',
  AutoCommit: 'Change autocommit mode (BEGIN / COMMIT / ROLLBACK).',
  Savepoint: 'Create, release or roll back a savepoint.',
  Not: 'r[{p2}] = NOT r[{p1}]',
  IsTrue: 'Convert r[{p1}] to a true/false value in r[{p2}].',
  HaltIfNull: 'If r[{p3}] is NULL, stop with an error (NOT NULL constraint failed).',
  Trace: 'Invoke the trace callback.',
};
const OPCAT = {};
for (const n of ['OpenRead', 'OpenWrite', 'OpenEphemeral', 'OpenAutoindex', 'OpenPseudo', 'OpenDup', 'Rewind', 'Last', 'Next', 'Prev', 'SeekRowid', 'NotExists', 'SeekGE', 'SeekGT', 'SeekLE', 'SeekLT', 'IdxGT', 'IdxGE', 'IdxLT', 'IdxLE', 'IdxRowid', 'DeferredSeek', 'FinishSeek', 'Column', 'Rowid', 'Insert', 'IdxInsert', 'NewRowid', 'Delete', 'IdxDelete', 'Close', 'NullRow', 'Count', 'IfEmpty', 'Found', 'NotFound', 'NoConflict', 'SeekEnd', 'SeekScan', 'IfNoHope', 'CreateBtree']) OPCAT[n] = 'cursor';
for (const n of ['SorterOpen', 'SorterInsert', 'SorterSort', 'Sort', 'SorterData', 'SorterNext', 'SorterCompare', 'ResetSorter']) OPCAT[n] = 'sorter';
for (const n of ['Init', 'Goto', 'Halt', 'Gosub', 'Return', 'BeginSubrtn', 'If', 'IfNot', 'IfPos', 'IfNotZero', 'DecrJumpZero', 'IsNull', 'NotNull', 'Eq', 'Ne', 'Lt', 'Le', 'Gt', 'Ge', 'Jump', 'Once', 'Yield', 'InitCoroutine', 'EndCoroutine', 'Compare', 'HaltIfNull', 'Filter', 'IfNullRow', 'MustBeInt']) OPCAT[n] = 'flow';
for (const n of ['ResultRow']) OPCAT[n] = 'result';
for (const n of ['Transaction', 'TableLock', 'AutoCommit', 'ReadCookie', 'SetCookie', 'Savepoint', 'Expire', 'ParseSchema']) OPCAT[n] = 'txn';
for (const n of ['Explain', 'ReleaseReg', 'Noop', 'Trace']) OPCAT[n] = 'misc';
function opCat(name) { return OPCAT[name] || 'data'; }

function objAt(root) {
  const o = S.objByRoot.get(Number(root));
  return o ? `${o.type} ${o.name}` : `page ${root}`;
}
/* Fill an OPDOC template for one instruction. */
function opDoc(op) {
  const tpl = OPDOC[op.name];
  if (!tpl) return `See the source for OP_${op.name} (click the opcode name).`;
  const txn = { 0: 'read', 1: 'write', 2: 'exclusive write' };
  return tpl
    .replace(/\{p1\+p2-1\}/g, op.p1 + op.p2 - 1)
    .replace(/\{p1\}/g, op.p1).replace(/\{p2\}/g, op.p2).replace(/\{p3\}/g, op.p3)
    .replace(/\{p4\}/g, op.p4 || '')
    .replace(/\{obj2\}/g, objAt(op.p2))
    .replace(/\{txn\}/g, txn[op.p2] || 'read')
    .replace(/\{p3w\}/g, op.p3 ? 'write' : 'read')
    .replace(/\{p3range\}/g, op.p3 > op.p2 ? `..r[${op.p3}]` : '');
}

/* =====================================================================
   Source drawer
   ===================================================================== */
const SRC_HOOK_FNS = new Set(['sqlite3BtreeCursor', 'sqlite3BtreeTableMoveto', 'sqlite3BtreeIndexMoveto', 'sqlite3BtreeFirst', 'sqlite3BtreeLast', 'sqlite3BtreeNext', 'sqlite3BtreePrevious', 'sqlite3BtreeInsert', 'sqlite3BtreeDelete', 'moveToRoot', 'moveToChild', 'moveToParent', 'balance', 'sqlite3BtreePayloadFetch', 'allocateBtreePage', 'lockBtree', 'sqlite3BtreeBeginTrans', 'sqlite3BtreeCommitPhaseOne', 'sqlite3BtreeCommitPhaseTwo', 'sqlite3BtreeRollback', 'sqlite3PagerSharedLock', 'sqlite3PagerBegin', 'sqlite3PagerWrite', 'pager_open_journal', 'syncJournal', 'pager_write_pagelist', 'sqlite3PagerCommitPhaseOne', 'sqlite3PagerCommitPhaseTwo', 'sqlite3PagerRollback', 'pager_unlock', 'sqlite3PagerGet']);
const C_KW = /\b(if|else|for|while|do|switch|case|default|break|continue|return|goto|static|const|int|char|void|unsigned|signed|long|short|double|float|struct|union|typedef|sizeof|enum|u8|u16|u32|i8|i16|i64|u64|Pgno|SQLITE_PRIVATE|SQLITE_API)\b/g;
function hlC(line) {
  // order matters: comments, strings, then keywords/numbers on the rest
  let out = '', i = 0;
  const m = line.match(/^(\s*)(#\s*\w+)(.*)$/);
  if (m) return esc(m[1]) + `<span class="pp">${esc(m[2])}</span>` + esc(m[3]);
  const re = /(\/\*.*?(\*\/|$)|^\s*\*\*.*$|^\s*\*\/|\/\/.*$)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g;
  let r;
  while ((r = re.exec(line))) {
    out += kwnum(line.slice(i, r.index));
    out += r[1] ? `<span class="cm">${esc(r[0])}</span>` : `<span class="st">${esc(r[0])}</span>`;
    i = r.index + r[0].length;
  }
  return out + kwnum(line.slice(i));
}
function kwnum(s) {
  return esc(s).replace(C_KW, '<span class="kw">$1</span>').replace(/\b(0x[0-9a-fA-F]+|\d+)\b/g, '<span class="nu">$1</span>');
}
async function openSource(line, title) {
  const d = $('#drawer');
  d.classList.remove('hidden');
  $('#drawerTitle').innerHTML = `<b>${esc(title || '')}</b> <span class="muted mono">sqlite3.c:${line}</span>`;
  const body = $('#drawerBody');
  body.innerHTML = '<div class="muted" style="padding:12px">loading…</div>';
  const from = Math.max(1, line - 6);
  const j = await api(`/api/source?from=${from}&to=${line + 160}`);
  const wrap = h('div', { class: 'src' });
  j.lines.forEach((t, k) => {
    const n = j.from + k;
    const isDef = /^(SQLITE_PRIVATE|static|SQLITE_API)/.test(t) && [...SRC_HOOK_FNS].some(f => t.includes(f + '('));
    wrap.append(h('div', { class: 'ln' + (n === line ? ' hl' : '') + (isDef ? ' hook' : ''), html: `<span class="n">${n}</span><span class="c">${hlC(t) || ' '}</span>` }));
  });
  body.innerHTML = '';
  body.append(h('div', { class: 'small', style: { padding: '8px 14px', borderBottom: '1px solid var(--line)' } },
    'This is your sqlite3.c, unmodified. The tracer appends its hook calls to the end of existing lines in a copy, so these line numbers are exactly the ones that ran.'), wrap);
  const hl = wrap.querySelector('.hl');
  if (hl) hl.scrollIntoView({ block: 'start' });
  body.scrollTop = Math.max(0, body.scrollTop - 40);
}

/* =====================================================================
   Swimlane / sequence diagram:   VDBE | B-Tree | Pager | VFS | Disk
   ===================================================================== */
function seqDiagram(events, opts = {}) {
  const cols = [];
  if (opts.op) cols.push({ kind: 'op' });
  for (const e of events) cols.push({ kind: 'ev', e });
  const max = opts.max || 400;
  const shown = cols.slice(0, max);
  const lanes = [...LANE_ORDER, 'd'];
  const W = opts.colWidth || 178;
  const grid = h('div', { class: 'seq-grid', style: { gridTemplateColumns: `104px repeat(${Math.max(1, shown.length)}, ${W}px)` } });
  const laneInfo = {
    x: ['VDBE', 'bytecode VM'], b: ['B-Tree', 'btree.c'], p: ['Pager', 'pager.c · page cache'],
    v: ['VFS', 'os_unix.c'], d: ['Disk', 'the .db file'],
  };
  for (const ln of lanes) {
    const [name, sub] = laneInfo[ln];
    grid.append(h('div', { class: 'seq-lab', style: { '--lc': ln === 'd' ? 'var(--c6)' : LAYERS[ln].color } }, h('b', null, name), h('span', null, sub)));
    shown.forEach((c, ci) => {
      const lane = c.kind === 'op' ? 'x' : laneOf(c.e);
      const li = lanes.indexOf(lane), mi = lanes.indexOf(ln);
      const cell = h('div', { class: 'seq-cell' });
      if (mi === li) {
        cell.append(c.kind === 'op' ? opts.op() : eventChip(c.e, ci));
        if (mi > 0 && !(c.kind === 'ev' && c.e.l === 's')) cell.classList.add('from');
      } else if (mi < li && !(c.kind === 'op')) {
        cell.classList.add('pass');
      } else if (ln === 'd' && c.kind === 'ev' && c.e.l === 'v' && /read|write/i.test(c.e.fn)) {
        cell.append(diskCell(c.e));
      }
      grid.append(cell);
    });
  }
  const wrap = h('div', { class: 'seq' }, grid);
  if (cols.length > max) wrap.append(h('div', { class: 'small', style: { padding: '6px 10px' } }, `… and ${fmtN(cols.length - max)} more calls (not drawn)`));
  return wrap;
}
function laneOf(e) { return e.l === 's' ? 'x' : e.l; }
function eventChip(e) {
  const lc = e.l === 's' ? 'var(--c1)' : LAYERS[e.l].color;
  const badges = [];
  if (e.pg > 0 && !e.t) badges.push(pageBadge(e.pg));
  if (e.pg > 0 && e.t) badges.push(h('span', { class: 'badge tmp' }, `temp page ${e.pg}`));
  if (e.m === 1) badges.push(h('span', { class: 'badge miss' }, 'MISS'));
  if (e.m === 0) badges.push(h('span', { class: 'badge hit' }, 'HIT'));
  if (e.t && !e.pg) badges.push(h('span', { class: 'badge tmp' }, 'temp file'));
  if (e.fn === 'unixWrite') badges.push(h('span', { class: 'badge write' }, 'WRITE'));
  if (e.root > 0 && e.l === 'b' && !e.t) badges.push(h('span', { class: 'badge' }, S.objByRoot.get(e.root)?.name || `root ${e.root}`));
  return h('div', { class: 'ev', style: { '--lc': lc } },
    e.l === 's' ? h('span', { class: 'cf' }, 'internal SQL') : h('span', { class: 'cf', title: 'click to read the source', onclick: () => { const l = fnLine(e.fn, e.ln); if (l) openSource(l, e.fn); } }, e.fn + '()'),
    h('span', { class: 'cd', title: e.d }, e.d),
    badges.length ? h('div', { class: 'cb' }, badges) : null);
}
function pageBadge(pg) {
  return h('span', { class: 'badge pg', title: 'open the page inspector', onclick: ev => { ev.stopPropagation(); openPage(pg); } }, `page ${pg}`);
}
function diskCell(e) {
  const n = S.file ? S.file.nPages : 0;
  const box = h('div', { style: { width: '100%' } });
  if (e.t || !n) {
    box.append(h('div', { class: 'diskcap' }, e.t ? 'temp / journal file' : ''));
    return box;
  }
  const bar = h('div', { class: 'minifile' });
  const buckets = Math.min(n, 48);
  const on = e.pg > 0 ? Math.floor((e.pg - 1) * buckets / n) : (/header|bytes 24/.test(e.d) ? 0 : -1);
  for (let i = 0; i < buckets; i++) bar.append(h('i', { class: i === on ? (e.fn === 'unixWrite' ? 'on w' : 'on') : '' }));
  box.append(bar, h('div', { class: 'diskcap' }, e.pg > 0 ? `page ${e.pg} of ${n} · offset ${fmtN((e.pg - 1) * S.file.pageSize)}` : (on === 0 ? 'start of file' : '')));
  return box;
}

/* =====================================================================
   Page map: every page of the file as a square, colored by owner
   ===================================================================== */
class PageMap {
  constructor(opts = {}) {
    this.el = h('div', { class: 'pagemap' });
    this.canvas = h('canvas');
    this.el.append(this.canvas);
    this.legend = h('div', { class: 'pm-legend' });
    this.el.append(this.legend);
    this.state = {};
    this.maxWidth = opts.maxWidth || 0;
    this.canvas.addEventListener('mousemove', e => this.hover(e));
    this.canvas.addEventListener('mouseleave', hideTip);
    this.canvas.addEventListener('click', e => { const pg = this.at(e); if (pg) openPage(pg); });
    new ResizeObserver(() => this.draw()).observe(this.el);
  }
  layout() {
    const n = S.file ? S.file.nPages : (S.T?.db?.page_count | 0);
    const w = Math.max(200, this.maxWidth || this.el.clientWidth || 600);
    const cell = n <= 40 ? 40 : n <= 200 ? 22 : n <= 1200 ? 12 : n <= 5000 ? 7 : 4;
    const gap = cell >= 12 ? 3 : 1;
    const perRow = Math.max(1, Math.floor((w + gap) / (cell + gap)));
    const rows = Math.ceil(n / perRow);
    return { n, cell, gap, perRow, rows, w: Math.min(w, perRow * (cell + gap)), hgt: rows * (cell + gap) };
  }
  at(e) {
    const L = this.L; if (!L) return 0;
    const r = this.canvas.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    const c = Math.floor(x / (L.cell + L.gap)), rr = Math.floor(y / (L.cell + L.gap));
    if (c >= L.perRow) return 0;
    const pg = rr * L.perRow + c + 1;
    return pg >= 1 && pg <= L.n ? pg : 0;
  }
  hover(e) {
    const pg = this.at(e);
    if (!pg) return hideTip();
    const o = S.pageOwner.get(pg);
    const st = this.state;
    const bits = [];
    if (st.now?.get(pg)) bits.push({ read: 'read from disk in this step', hit: 'found in the page cache in this step', write: 'written in this step' }[st.now.get(pg)]);
    if (st.loaded?.has(pg)) bits.push('in the page cache'); else bits.push('only on disk so far');
    if (st.cursor?.has(pg)) bits.push('a cursor is on this page');
    showTip(e, `<b>page ${pg}</b> · offset ${fmtN((pg - 1) * (S.file?.pageSize || 4096))}<br>${o ? `${esc(o.name)} · ${esc(o.type)}${o.ncell != null ? ` · ${o.ncell} cells` : ''}` : 'free / unused page'}<br><span class="muted">${bits.join(' · ')}</span><br><span class="dim">click to inspect</span>`);
  }
  update(state) { this.state = state || {}; this.draw(); }
  draw() {
    const L = this.L = this.layout();
    const dpr = window.devicePixelRatio || 1;
    const cv = this.canvas;
    cv.width = Math.max(1, L.w * dpr); cv.height = Math.max(1, L.hgt * dpr);
    cv.style.width = L.w + 'px'; cv.style.height = L.hgt + 'px';
    const g = cv.getContext('2d');
    g.scale(dpr, dpr);
    const st = this.state;
    const hasState = !!st.loaded;
    const C = { read: cssv('--c5'), write: cssv('--bad'), hit: cssv('--c3'), ink: cssv('--ink'), free: cssv('--line'), edge: cssv('--ink-2') };
    for (let pg = 1; pg <= L.n; pg++) {
      const i = pg - 1, x = (i % L.perRow) * (L.cell + L.gap), y = Math.floor(i / L.perRow) * (L.cell + L.gap);
      const o = S.pageOwner.get(pg);
      const col = o ? ownerColor(o.name) : C.free;
      const loaded = !hasState || st.loaded.has(pg);
      g.globalAlpha = loaded ? 1 : 0.28;
      g.fillStyle = col;
      roundRect(g, x, y, L.cell, L.cell, L.cell >= 12 ? 3 : 1);
      g.fill();
      if (L.cell >= 12) { g.lineWidth = 1; g.strokeStyle = C.edge; g.globalAlpha = loaded ? .55 : .18; g.stroke(); }
      if (o && o.type === 'internal' && L.cell >= 12) { g.globalAlpha = loaded ? .75 : .25; g.fillStyle = '#1d1b18'; g.fillRect(x + 3, y + 3, L.cell - 6, 2.5); }
      g.globalAlpha = 1;
      const now = st.now?.get(pg);
      if (now) {
        g.lineWidth = L.cell >= 12 ? 3 : 2;
        g.strokeStyle = now === 'read' ? C.read : now === 'write' ? C.write : C.hit;
        g.shadowColor = g.strokeStyle; g.shadowBlur = 8;
        roundRect(g, x + 1.5, y + 1.5, L.cell - 3, L.cell - 3, 3); g.stroke();
        g.shadowBlur = 0;
      }
      if (st.cursor?.has(pg)) {
        g.fillStyle = C.ink;
        g.beginPath(); g.arc(x + L.cell - Math.max(3, L.cell / 5), y + Math.max(3, L.cell / 5), Math.max(1.8, L.cell / 8), 0, 7); g.fill();
      }
      if (L.cell >= 22) {
        g.globalAlpha = loaded ? 1 : .45;
        g.fillStyle = '#1d1b18';
        g.font = `700 ${L.cell >= 40 ? 13 : 10}px "JetBrains Mono", ui-monospace, Menlo, monospace`;
        g.textAlign = 'center'; g.textBaseline = 'middle';
        g.fillText(String(pg), x + L.cell / 2, y + L.cell / 2 + 1);
        g.globalAlpha = 1;
      }
    }
    this.drawLegend();
  }
  drawLegend() {
    const names = [];
    for (const o of S.pageOwner.values()) if (!names.includes(o.name)) names.push(o.name);
    this.legend.innerHTML = '';
    for (const n of names.slice(0, 14)) this.legend.append(h('span', null, h('i', { style: { background: ownerColor(n) } }), n));
    if (this.state.loaded) {
      this.legend.append(h('span', null, h('i', { style: { background: 'var(--muted-2)', opacity: .3 } }), 'faded = not read yet'));
      this.legend.append(h('span', null, h('i', { style: { background: 'transparent', border: '2px solid var(--c5)' } }), 'read from disk now'));
      this.legend.append(h('span', null, h('i', { style: { background: 'transparent', border: '2px solid var(--c3)' } }), 'cache hit now'));
      this.legend.append(h('span', null, h('i', { style: { background: 'var(--ink)', borderRadius: '50%', width: '8px', height: '8px' } }), 'cursor here'));
    }
  }
}
function roundRect(g, x, y, w, hh, r) {
  g.beginPath();
  g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + hh, r); g.arcTo(x + w, y + hh, x, y + hh, r);
  g.arcTo(x, y + hh, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
}

/* =====================================================================
   Bytecode listing with jump arrows and loop bands
   ===================================================================== */
const ROWH = 22;
function makeListing(prog, opts = {}) {
  const el = h('div', { class: 'listing' });
  const initTarget = prog[0] && prog[0].name === 'Init' ? prog[0].p2 : prog.length;
  // jumps
  const jumps = [];
  prog.forEach(op => {
    if (op.jump && op.p2 > 0 && op.p2 < prog.length && op.p2 !== op.addr) jumps.push({ from: op.addr, to: op.p2 });
  });
  jumps.sort((a, b) => Math.abs(a.from - a.to) - Math.abs(b.from - b.to));
  const laneEnd = [];
  for (const j of jumps) {
    const lo = Math.min(j.from, j.to), hi = Math.max(j.from, j.to);
    let lane = 0;
    while (laneEnd[lane] && laneEnd[lane].some(([a, b]) => !(hi < a || lo > b))) lane++;
    (laneEnd[lane] = laneEnd[lane] || []).push([lo, hi]);
    j.lane = lane;
  }
  const nl = Math.min(12, laneEnd.length);
  const GW = 10 + nl * 7;
  // loops: backward jumps from Next/Prev/SorterNext/Goto inside the body
  const depth = new Array(prog.length).fill(0);
  for (const j of jumps) {
    if (j.to < j.from && j.from < initTarget) for (let a = j.to; a <= j.from; a++) depth[a]++;
  }
  const rows = [];
  const inner = h('div', { style: { position: 'relative', minWidth: 'max-content' } });
  prog.forEach(op => {
    const cat = opCat(op.name);
    const r = h('div', { class: 'lrow' + (op.addr >= initTarget && initTarget > 0 ? ' setup' : ''), 'data-a': op.addr },
      h('span', { class: 'bp', title: 'toggle breakpoint', onclick: e => { e.stopPropagation(); opts.onBp && opts.onBp(op.addr); } }, '●'),
      h('span', { class: 'gut', style: { width: GW + 'px' } }),
      h('span', { class: 'addr' }, op.addr),
      opts.heat ? h('span', { class: 'heat' }) : null,
      h('span', { class: 'opc oc-' + cat, style: { paddingLeft: depth[op.addr] * 10 + 'px' } }, op.name),
      h('span', { class: 'ps' }, `${op.p1} ${op.p2} ${op.p3}`),
      h('span', { class: 'p4', title: op.p4 }, op.p4),
      h('span', { class: 'cm', title: op.comment }, op.comment));
    if (depth[op.addr]) r.style.background = `rgba(232,163,58,${0.07 * depth[op.addr]})`;
    tip(r, () => `<b>${esc(op.addr)} · ${esc(op.name)}</b> <span class="muted">p1=${op.p1} p2=${op.p2} p3=${op.p3}${op.p4 ? ' p4=' + esc(op.p4) : ''} p5=${op.p5}</span><br>${esc(opDoc(op))}`);
    r.addEventListener('click', () => opts.onClick && opts.onClick(op.addr));
    r.addEventListener('dblclick', () => opts.onDbl && opts.onDbl(op.addr));
    rows.push(r);
    inner.append(r);
  });
  const svg = sv('svg', { class: 'lsvg', width: GW, height: prog.length * ROWH });
  svg.append(sv('defs', null,
    sv('marker', { id: 'ah', viewBox: '0 0 6 6', refX: 5, refY: 3, markerWidth: 5, markerHeight: 5, orient: 'auto' }, sv('path', { d: 'M0,0 L6,3 L0,6 z', style: 'fill: var(--muted-2)' })),
    sv('marker', { id: 'ahOn', viewBox: '0 0 6 6', refX: 5, refY: 3, markerWidth: 6, markerHeight: 6, orient: 'auto' }, sv('path', { d: 'M0,0 L6,3 L0,6 z', style: 'fill: var(--ink)' }))));
  const paths = new Map();
  for (const j of jumps) {
    const x = GW - 6 - Math.min(j.lane, 11) * 7;
    const y1 = j.from * ROWH + ROWH / 2, y2 = j.to * ROWH + ROWH / 2;
    const back = j.to < j.from;
    const p = sv('path', { d: `M${GW} ${y1} H${x} V${y2} H${GW - 1}`, style: back ? 'stroke: var(--c4); opacity: .8' : 'stroke: var(--c1); opacity: .6', 'stroke-width': 1.3, fill: 'none', 'marker-end': 'url(#ah)' });
    svg.append(p);
    paths.set(j.from + ':' + j.to, p);
  }
  inner.append(svg);
  el.append(inner);
  let lastCur = null, lastNext = null, lastPath = null;
  return {
    el, rows, initTarget,
    setBps(set) { rows.forEach((r, a) => r.classList.toggle('hasbp', set.has(a))); },
    setHeat(counts) {
      if (!opts.heat) return;
      rows.forEach((r, a) => { const c = counts[a] || 0; const hs = r.querySelector('.heat'); hs.textContent = c ? '×' + c : ''; hs.classList.toggle('hot', c > 1); });
    },
    setCurrent(cur, next) {
      if (lastCur != null) rows[lastCur]?.classList.remove('cur');
      if (lastNext != null) rows[lastNext]?.classList.remove('nxt');
      if (lastPath) { lastPath.setAttribute('stroke-width', 1.3); lastPath.setAttribute('marker-end', 'url(#ah)'); lastPath.style.cssText = lastPath.dataset.st; }
      lastCur = cur; lastNext = next; lastPath = null;
      if (cur != null && rows[cur]) rows[cur].classList.add('cur');
      if (next != null && rows[next]) rows[next].classList.add('nxt');
      if (cur != null && next != null && next !== cur + 1) {
        const p = paths.get(cur + ':' + next);
        if (p) { p.dataset.st = p.style.cssText; p.setAttribute('stroke-width', 2.4); p.style.cssText = 'stroke: var(--ink); opacity: 1'; p.setAttribute('marker-end', 'url(#ahOn)'); lastPath = p; }
      }
      const target = rows[next != null ? next : cur];
      if (target) {
        const top = target.offsetTop, vh = el.clientHeight;
        if (top < el.scrollTop + 30 || top > el.scrollTop + vh - 60) el.scrollTop = top - vh / 3;
      }
    },
  };
}

/* =====================================================================
   Page inspector (modal)
   ===================================================================== */
function closeModal() { $('#modal').classList.add('hidden'); $('#modal').innerHTML = ''; }
function openPage(pg) {
  if (!S.file) return;
  const F = S.file, P = F.page(pg);
  const m = $('#modal');
  m.classList.remove('hidden');
  m.innerHTML = '';
  const box = h('div', { class: 'modal-box' });
  m.append(box);
  m.onclick = e => { if (e.target === m) closeModal(); };
  const o = S.pageOwner.get(pg);
  box.append(h('div', { class: 'modal-head' },
    h('h2', null, `Page ${pg}`, h('span', { class: 'muted', style: { fontWeight: 400, marginLeft: '10px', fontSize: '13px' } },
      `${P ? P.kind : 'beyond end of file'}${o ? ' · belongs to ' + o.name : ''} · bytes ${fmtN((pg - 1) * F.pageSize)}–${fmtN(pg * F.pageSize - 1)} of the file`)),
    h('div', null,
      h('button', { class: 'tool', disabled: pg <= 1, onclick: () => openPage(pg - 1) }, '◀ prev'),
      h('button', { class: 'tool', disabled: pg >= F.nPages, onclick: () => openPage(pg + 1) }, 'next ▶'),
      h('button', { class: 'tool', title: 'close (Esc)', onclick: closeModal }, '✕'))));
  if (!P) return;
  const isBt = !!P.nCell || P.kind.includes('leaf') || P.kind.includes('interior');
  const explain = h('div', { class: 'explain', style: { '--lc': 'var(--c3)' } });
  if (isBt) {
    explain.append(h('p', null,
      `This is a ${P.kind} page. ${P.intKey ? (P.leaf ? 'Each cell holds one table row: its rowid and its record (the column values).' : 'Each cell holds a rowid divider and a pointer to a child page; rowids ≤ the divider live in that child.') : (P.leaf ? 'Each cell holds one index entry: the indexed column values followed by the rowid of the row.' : 'Each cell holds an index key and a pointer to the child page with smaller keys.')} ` +
      `The cell pointer array right after the header lists where each cell starts, sorted by key, so the b-tree can binary-search it. Cells are written from the END of the page backwards; free space sits in between.`));
  } else {
    explain.append(h('p', null, 'This page is not a b-tree page: it is an overflow page (the tail of a large record), a freelist page, or unused.'));
  }
  box.append(explain);
  if (isBt) {
    const hdrEnd = P.ho + P.hdrSize, ptrEnd = hdrEnd + 2 * P.nCell, content = P.contentStart, U = F.usable;
    const seg = (a, b, color, label) => b > a ? h('div', { style: { width: ((b - a) / F.pageSize * 100) + '%', background: color }, title: `${label}: bytes ${a}–${b - 1} (${b - a} bytes)` }, (b - a) / F.pageSize > .06 ? label : '') : null;
    box.append(h('h3', null, 'Page layout (byte 0 → ' + (F.pageSize - 1) + ')'),
      h('div', { class: 'layoutbar' },
        P.ho ? seg(0, 100, 'var(--t6)', 'db header') : null,
        seg(P.ho, hdrEnd, 'var(--t1)', 'page header'),
        seg(hdrEnd, ptrEnd, 'var(--t2)', 'cell pointers'),
        seg(ptrEnd, content, 'var(--well)', 'free space'),
        seg(content, U, 'var(--t3)', 'cells'),
        seg(U, F.pageSize, 'var(--line)', 'reserved')),
      h('div', { class: 'small' }, `${P.nCell} cells · ${content - ptrEnd} bytes free in the middle · ${P.frag} fragmented bytes${P.right ? ` · right-most child pointer → page ${P.right}` : ''}`));
    const t = h('table', { class: 'res', style: { marginTop: '10px' } });
    t.append(h('tr', null, h('th', null, '#'), h('th', null, 'offset'), h('th', null, 'size'),
      !P.leaf ? h('th', null, 'child page') : null,
      P.intKey ? h('th', null, P.leaf ? 'rowid' : 'rowid ≤') : null,
      P.intKey && !P.leaf ? null : h('th', null, 'record (decoded)')));
    for (const c of P.cells.slice(0, 600)) {
      t.append(h('tr', null, h('td', null, c.i), h('td', null, c.off), h('td', null, c.size),
        !P.leaf ? h('td', null, h('span', { class: 'fn', onclick: () => openPage(c.child) }, '→ ' + c.child)) : null,
        P.intKey ? h('td', null, c.key) : null,
        P.intKey && !P.leaf ? null : h('td', { title: c.rec ? c.rec.vals.map(v => v.t).join(' | ') : '' }, c.rec ? '(' + c.rec.vals.map(v => v.k === 's' ? `'${v.t}'` : v.t).join(', ') + ')' + (c.ovfl ? ` + overflow → ${c.ovfl}` : '') : '?')));
    }
    if (P.right) t.append(h('tr', null, h('td', { colspan: 5 }, 'right-most child: ', h('span', { class: 'fn', onclick: () => openPage(P.right) }, '→ ' + P.right))));
    box.append(h('div', { style: { maxHeight: '300px', overflow: 'auto' } }, t));
  }
  // hex dump with regions
  const hd = h('div', { class: 'hexdump' });
  const base = P.base;
  const region = i => {
    if (!isBt) return 'var(--ink-2)';
    if (P.ho && i < 100) return 'var(--k6)';
    if (i < P.ho + P.hdrSize) return 'var(--k1)';
    if (i < P.ho + P.hdrSize + 2 * P.nCell) return 'var(--k2)';
    if (i < P.contentStart) return 'var(--line-strong)';
    return 'var(--k3)';
  };
  let html = '';
  for (let r = 0; r < F.pageSize; r += 16) {
    let hx = '', asc = '';
    for (let k = 0; k < 16; k++) {
      const b = F.b[base + r + k];
      const c = region(r + k);
      hx += `<b style="color:${c}">${b.toString(16).padStart(2, '0')}</b> `;
      asc += b >= 32 && b < 127 ? esc(String.fromCharCode(b)) : '·';
    }
    html += `<div class="r"><span class="o">${(r).toString(16).padStart(4, '0')}</span>  ${hx} <span class="o">${asc}</span></div>`;
  }
  hd.innerHTML = html;
  box.append(h('h3', { style: { marginTop: '12px' } }, 'Raw bytes'), hd);
}
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') { closeModal(); $('#drawer').classList.add('hidden'); }
});
