'use strict';
/* =====================================================================
   exec.js — stage 8: the VDBE debugger.
   A run is recorded in full by the tracer; here you move through it:
   position X.pos = index of the last EXECUTED instruction (-1 = before
   the first one). Everything on screen is the state right after it.
   ===================================================================== */

const X = {
  pos: -1, playing: false, timer: null, bps: new Set(),
  breakOn: { read: false, miss: false, row: true, seek: false, write: false },
  speed: 350, regs: new Map(), curs: new Map(), at: -1, ui: null,
};
const F_BT = 1, F_HIT = 2, F_MISS = 4, F_READ = 8, F_WRITE = 16, F_ROW = 32, F_SEEK = 64, F_JUMP = 128;

function bytesOf(e) {
  const m = e.d.match(/(\d+) bytes/);
  if (m) return +m[1];
  if (/100-byte/.test(e.d)) return 100;
  if (/bytes 24-39/.test(e.d)) return 16;
  return 0;
}

/* Called once per new trace. */
function execPrepare() {
  const T = S.T, n = T.steps.length;
  X.pos = -1; X.at = -1; X.regs = new Map(); X.curs = new Map();
  stopPlay();
  X.flags = new Uint8Array(n);
  X.rowStep = [];
  X.firstLoad = new Map();
  X.sorter = new Map();
  X.usedRegs = new Set();
  const cum = { gets: new Int32Array(n + 1), miss: new Int32Array(n + 1), reads: new Int32Array(n + 1), rbytes: new Float64Array(n + 1), writes: new Int32Array(n + 1), rows: new Int32Array(n + 1) };
  for (const ph of [0, 1]) for (const e of S.evPh[ph]) if (e.fn === 'sqlite3PagerGet' && !e.t && !X.firstLoad.has(e.pg)) X.firstLoad.set(e.pg, -1);
  const regs = new Map();
  const so = i => { if (!X.sorter.has(i)) X.sorter.set(i, { ins: [], reads: [], sortAt: Infinity }); return X.sorter.get(i); };
  T.steps.forEach((st, k) => {
    let f = 0;
    let g = 0, mi = 0, rd = 0, rb = 0, wr = 0;
    for (const e of S.evStep[k] || []) {
      if (e.l === 'b') { f |= F_BT; if (/Moveto|First|Last/.test(e.fn)) f |= F_SEEK; }
      if (e.fn === 'sqlite3PagerGet' && !e.t) {
        g++;
        if (e.m === 1) { f |= F_MISS; mi++; } else f |= F_HIT;
        if (!X.firstLoad.has(e.pg)) X.firstLoad.set(e.pg, k);
      }
      if (e.fn === 'unixRead') { f |= F_READ; rd++; rb += bytesOf(e); }
      if (e.fn === 'unixWrite') { f |= F_WRITE; wr++; }
    }
    if (st.row >= 0) { f |= F_ROW; X.rowStep[st.row] = k; }
    const nx = T.steps[k + 1];
    if (nx && nx.pc !== st.pc + 1) f |= F_JUMP;
    X.flags[k] = f;
    cum.gets[k + 1] = cum.gets[k] + g; cum.miss[k + 1] = cum.miss[k] + mi; cum.reads[k + 1] = cum.reads[k] + rd;
    cum.rbytes[k + 1] = cum.rbytes[k] + rb; cum.writes[k + 1] = cum.writes[k] + wr; cum.rows[k + 1] = cum.rows[k] + (st.row >= 0 ? 1 : 0);
    for (const [r, t, v] of st.r) { regs.set(r, { t, v }); X.usedRegs.add(r); }
    if (st.op === 'SorterInsert') so(st.p1).ins.push({ k, rec: regs.get(st.p2)?.v || '?' });
    if (st.op === 'SorterData') so(st.p1).reads.push({ k, rec: regs.get(st.p2)?.v || '?' });
    if ((st.op === 'SorterSort' || st.op === 'Sort') && so(st.p1).sortAt === Infinity) so(st.p1).sortAt = k;
  });
  X.cum = cum;
  X.usedRegs = [...X.usedRegs].sort((a, b) => a - b);
}

/* Registers and cursors right after step `pos`. */
function stateAt(pos) {
  const steps = S.T.steps;
  if (pos < X.at) { X.regs = new Map(); X.curs = new Map(); X.at = -1; }
  for (let k = X.at + 1; k <= pos; k++) {
    const st = steps[k];
    for (const [r, t, v] of st.r) X.regs.set(r, { t, v, k });
    for (const [c, o] of st.c) {
      const prev = X.curs.get(c);
      const seen = !!(o && ((prev && prev.o && prev.seen) || o.st === 0 || o.deferred != null));
      X.curs.set(c, { o, k, seen });
    }
  }
  X.at = pos;
}

/* ---------------- movement ---------------- */
function N() { return S.T.steps.length; }
function go(p) {
  X.pos = clamp(p, -1, N() - 1);
  renderPos();
}
function hitsBreak(k) {
  const st = S.T.steps[k];
  if (!st) return false;
  if (X.bps.has(st.pc)) return true;
  const f = X.flags[k], b = X.breakOn;
  return (b.read && (f & F_READ)) || (b.miss && (f & F_MISS)) || (b.row && (f & F_ROW)) || (b.seek && (f & F_SEEK)) || (b.write && (f & F_WRITE));
}
function cont() {
  stopPlay();
  for (let k = X.pos + 1; k < N(); k++) if (hitsBreak(k)) return go(k);
  go(N() - 1);
}
function runTo(pc) {
  stopPlay();
  for (let k = X.pos + 1; k < N(); k++) if (S.T.steps[k].pc === pc) return go(k);
}
function play() {
  if (X.playing) return stopPlay();
  if (X.pos >= N() - 1) X.pos = -1;
  X.playing = true;
  updatePlayBtn();
  const tick = () => {
    if (!X.playing) return;
    if (X.pos >= N() - 1) return stopPlay();
    go(X.pos + 1);
    if (hitsBreak(X.pos)) return stopPlay();
    X.timer = setTimeout(tick, X.speed);
  };
  tick();
}
function stopPlay() { X.playing = false; clearTimeout(X.timer); updatePlayBtn(); }
function updatePlayBtn() { if (X.ui) X.ui.playBtn.textContent = X.playing ? '❚❚ Pause' : '▶ Run'; }

document.addEventListener('keydown', e => {
  if (S.stage !== 'exec' || !S.T || document.documentElement.dataset.mode === 'tables') return;
  if (/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName) && document.activeElement.type !== 'checkbox' && document.activeElement.type !== 'range') return;
  if (e.key === 'ArrowRight' || e.key === 'F10') { e.preventDefault(); stopPlay(); go(X.pos + 1); }
  else if (e.key === 'ArrowLeft') { e.preventDefault(); stopPlay(); go(X.pos - 1); }
  else if (e.key === ' ') { e.preventDefault(); play(); }
  else if (e.key === 'F8') { e.preventDefault(); cont(); }
  else if (e.key === 'Home') { e.preventDefault(); stopPlay(); go(-1); }
  else if (e.key === 'End') { e.preventDefault(); stopPlay(); go(N() - 1); }
});

/* ---------------- the view ---------------- */
function renderExec(root) {
  const T = S.T;
  if (!T.program) { root.append(h('div', { class: 'banner' }, T.compile_error || 'The statement did not compile, so there is nothing to execute.')); return; }
  if (!N()) {
    root.append(h('div', { class: 'note' }, T.program.explain ? 'This is an EXPLAIN statement: sqlite3_step() lists the program instead of running it, so the VDBE loop never runs.' : 'No instructions were executed.'));
    return;
  }
  const ui = X.ui = {};
  ui.listing = makeListing(S.prog, {
    heat: true,
    onBp: a => { X.bps.has(a) ? X.bps.delete(a) : X.bps.add(a); ui.listing.setBps(X.bps); drawTimeline(); },
    onDbl: a => runTo(a),
  });
  ui.listing.setBps(X.bps);

  ui.playBtn = h('button', { class: 'tool primary', title: 'run / pause (Space)', onclick: play }, '▶ Run');
  const speed = h('select', { class: 'tool', title: 'animation speed', onchange: e => { X.speed = +e.target.value; } },
    [[900, 'slow'], [350, 'normal'], [120, 'fast'], [25, 'very fast'], [1, 'max']].map(([v, t]) => h('option', { value: v, selected: v === X.speed }, t)));
  const bo = (k, label, title) => {
    const b = h('button', { class: 'tool sm' + (X.breakOn[k] ? ' is-on' : ''), title, 'aria-pressed': String(X.breakOn[k]) }, label);
    b.onclick = () => { X.breakOn[k] = !X.breakOn[k]; b.classList.toggle('is-on', X.breakOn[k]); b.setAttribute('aria-pressed', String(X.breakOn[k])); drawTimeline(); };
    return b;
  };
  ui.timeline = h('canvas');
  ui.hud = h('div', { class: 'hudrow' });
  ui.hudEls = null;
  const tools = h('div', { class: 'xr-tools' },
    h('button', { class: 'tool', title: 'restart (Home)', onclick: () => { stopPlay(); go(-1); } }, '⏮'),
    h('button', { class: 'tool', title: 'step back (←)', onclick: () => { stopPlay(); go(X.pos - 1); } }, '◀ Back'),
    ui.playBtn,
    h('button', { class: 'tool', title: 'execute one instruction (→ or F10)', onclick: () => { stopPlay(); go(X.pos + 1); } }, 'Step ▶|'),
    h('button', { class: 'tool', title: 'run to the next breakpoint or pause point (F8)', onclick: cont }, 'Continue ⏭'),
    h('button', { class: 'tool', title: 'jump to the end (End)', onclick: () => { stopPlay(); go(N() - 1); } }, '⏩'),
    speed);
  const brk = h('div', { class: 'xr-break' }, h('span', { class: 'lab' }, 'Pause on'),
    bo('row', 'result row', 'stop when a row is returned to the application'),
    bo('read', 'disk read', 'stop when the VFS reads from the file'),
    bo('miss', 'cache miss', 'stop when the pager does not have a page in memory'),
    bo('seek', 'b-tree seek', 'stop when a cursor searches a b-tree'),
    bo('write', 'disk write', 'stop when the VFS writes to a file'));

  ui.seq = h('div');
  ui.bt = h('div', { class: 'cols' });
  ui.regs = h('div', { class: 'regs' });
  ui.res = h('div', { style: { maxHeight: '300px', overflow: 'auto' } });
  ui.pm = new PageMap();
  const sec = (t, sub) => h('div', { class: 'sec-title' }, h('b', null, t), sub ? h('span', null, sub) : null);

  ui.root = h('div', { class: 'xr' },
    ui.hud,
    h('div', { class: 'panel tight', style: { display: 'flex', flexDirection: 'column', gap: '8px' } }, tools, brk,
      h('div', { class: 'xr-tl', title: 'every recorded step; tall bars = disk reads, green = b-tree work, orange ticks = result rows. Click or drag to jump.' }, ui.timeline),
      T.truncated ? h('div', { class: 'note', style: { margin: 0 } }, `Recorded the first ${fmtN(N())} of ${fmtN(T.total_steps)} instructions (raise "record up to" in the query panel to see more). The query itself ran to completion.`) : null),
    h('div', { class: 'xr-main' },
      h('div', { class: 'panel tight' }, sec('Program', '● breakpoint · double-click: run to here'), ui.listing.el),
      h('div', { class: 'xr-side' },
        h('div', { class: 'panel' }, sec('Cursors', 'where each one is in its b-tree'), ui.bt),
        h('div', { class: 'panel' }, sec('Registers', 'the VM\'s variables'), ui.regs))),
    h('div', null, sec('Down the layers', 'every call this instruction made, VDBE → B-Tree → Pager → VFS → disk'), ui.seq),
    h('div', { class: 'xr-low' },
      h('div', { class: 'panel' }, sec('Rows returned so far'), ui.res),
      h('div', { class: 'panel' }, sec('The database file', `${S.file ? fmtN(S.file.nPages) + ' pages · ' : ''}bright = in the page cache`), ui.pm.el)));
  root.append(ui.root);

  // the right rail's second card shows the C source of the current opcode
  ui.srcTitle = h('div', { class: 'small', style: { marginTop: '4px' } });
  ui.src = h('div', { class: 'src srcpeek' });
  setSide(h('div', null, h('div', { class: 'eyebrow' }, 'In sqlite3.c'), ui.srcTitle, ui.src));

  ui.timeline.addEventListener('mousedown', e => {
    const seek = ev => { const r = ui.timeline.getBoundingClientRect(); stopPlay(); go(Math.floor(clamp((ev.clientX - r.left) / r.width, 0, .99999) * N())); };
    seek(e);
    const mv = ev => seek(ev), up = () => { window.removeEventListener('mousemove', mv); window.removeEventListener('mouseup', up); };
    window.addEventListener('mousemove', mv); window.addEventListener('mouseup', up);
  });
  ui.timeline.addEventListener('mousemove', e => {
    const r = ui.timeline.getBoundingClientRect();
    const k = Math.floor(clamp((e.clientX - r.left) / r.width, 0, .99999) * N());
    const st = S.T.steps[k];
    const f = X.flags[k];
    showTip(e, `step ${k + 1}: <b>${st.pc} ${st.op}</b>${f & F_READ ? ' · disk read' : ''}${f & F_MISS ? ' · cache miss' : ''}${f & F_ROW ? ' · result row' : ''}${f & F_WRITE ? ' · disk write' : ''}`);
  });
  ui.timeline.addEventListener('mouseleave', hideTip);
  new ResizeObserver(() => drawTimeline()).observe(ui.timeline);
  renderPos();
}

function drawTimeline() {
  const ui = X.ui;
  if (!ui || !ui.timeline.isConnected) return;
  const cv = ui.timeline, n = N();
  const dpr = window.devicePixelRatio || 1;
  const W = cv.clientWidth || 400, H = cv.clientHeight || 40;
  cv.width = W * dpr; cv.height = H * dpr;
  const g = cv.getContext('2d');
  g.scale(dpr, dpr);
  const C = { bg: cssv('--well'), write: cssv('--bad'), read: cssv('--c5'), miss: cssv('--c4'), hit: cssv('--k4'), bt: cssv('--c3'), op: cssv('--c2'), row: cssv('--cr'), ink: cssv('--ink') };
  g.fillStyle = C.bg; g.fillRect(0, 0, W, H);
  const cols = Math.min(W, n);
  const per = n / cols, bw = W / cols;
  for (let c = 0; c < cols; c++) {
    let f = 0, bp = false;
    for (let k = Math.floor(c * per); k < Math.floor((c + 1) * per) || k === Math.floor(c * per); k++) {
      if (k >= n) break;
      f |= X.flags[k];
      if (X.bps.has(S.T.steps[k].pc)) bp = true;
    }
    const col = f & F_WRITE ? C.write : f & F_READ ? C.read : f & F_MISS ? C.miss : f & F_HIT ? C.hit : f & F_BT ? C.bt : C.op;
    const hh = f & (F_READ | F_WRITE) ? H - 14 : f & F_MISS ? H - 18 : f & F_BT ? H / 2 - 2 : 8;
    g.globalAlpha = f & (F_BT | F_READ | F_WRITE | F_MISS | F_HIT) ? 1 : .45;
    g.fillStyle = col;
    g.fillRect(c * bw, H - 6 - hh, Math.max(1, bw - (bw > 3 ? 1 : 0)), hh);
    g.globalAlpha = 1;
    if (f & F_ROW) { g.fillStyle = C.row; g.fillRect(c * bw, 1, Math.max(1.5, bw - 1), 4); }
    if (bp) { g.fillStyle = C.write; g.fillRect(c * bw, H - 4, Math.max(2, bw), 4); }
  }
  if (X.pos >= 0) {
    const x = (X.pos + .5) / n * W;
    g.fillStyle = C.ink; g.fillRect(x - 1, 0, 2, H);
    g.beginPath(); g.moveTo(x - 5, 0); g.lineTo(x + 5, 0); g.lineTo(x, 6); g.closePath(); g.fill();
  }
}

/* ---------------- per-position render ---------------- */
function renderPos() {
  const ui = X.ui;
  if (!ui || !ui.root || !ui.root.isConnected) return;
  const T = S.T, pos = X.pos, steps = T.steps;
  stateAt(pos);
  const st = steps[pos], nx = steps[pos + 1];
  ui.listing.setCurrent(st ? st.pc : null, nx ? nx.pc : null);
  const heat = [];
  for (let k = 0; k <= pos; k++) heat[steps[k].pc] = (heat[steps[k].pc] || 0) + 1;
  ui.listing.setHeat(heat);
  drawTimeline();
  renderStory();
  renderSeq();
  renderSrc();
  renderCursors();
  renderRegs();
  renderRows();
  renderPages();
  renderCounters();
}

function stepOp(st) { return S.prog[st.pc] && !st.sub ? S.prog[st.pc] : { addr: st.pc, name: st.op, p1: st.p1, p2: st.p2, p3: st.p3, p4: '', p5: 0, comment: '' }; }

function describeCursor(i, c, seen) {
  if (!c) return `cursor ${i} is closed.`;
  if (c.k === 'sorter') return `sorter ${i} is open.`;
  if (c.k === 'pseudo') return `pseudo-cursor ${i} reads the record held in r[${c.reg}].`;
  if (c.k === 'vtab') return `virtual-table cursor ${i}.`;
  const o = S.objByRoot.get(c.root);
  const name = c.eph ? 'a temporary b-tree' : o ? o.name : `b-tree ${c.root}`;
  if (c.deferred != null) return `cursor ${i} (${name}) has NOT moved yet: it will seek to rowid ${c.deferred} only if a column is actually needed (deferred seek).`;
  if (c.st === 0 && c.pg) {
    return `cursor ${i} (${name}) is on page ${c.pg}, cell ${c.cell} of ${c.n}${c.path && c.path.length > 1 ? ` (path from the root: ${c.path.map(p => p[0]).join(' → ')})` : ''}` +
      (c.key != null ? `, rowid ${c.key}` : '') + (c.rec ? `: ${c.rec}` : '') + '.';
  }
  if (c.st === 1) return seen ? `cursor ${i} (${name}) has moved past its last entry: there is nothing more to read, so the loop is over.` : `cursor ${i} (${name}) is open but not positioned yet (Rewind or a Seek will place it).`;
  if (c.st === 3) return `cursor ${i} (${name}) saved its position and must re-seek before it is used again.`;
  return `cursor ${i} (${name}).`;
}

function storyLine(layer, kids, cls) {
  const lt = layer === 'row' ? 'var(--tr)' : layer === 's' ? 'var(--t1)' : LAYERS[layer]?.tile || 'var(--card)';
  const name = layer === 'row' ? 'result' : layer === 's' ? 'sql' : LAYERS[layer]?.name || '';
  return h('div', { class: 'sl ' + (cls || ''), style: { '--lt': lt } }, h('span', { class: 'lt' }, name), h('div', { class: 'tx' }, kids));
}

const CAT_TAG = { cursor: 'b-tree cursor', sorter: 'sorter', flow: 'control flow', data: 'registers', result: 'result row', txn: 'transaction', misc: 'marker' };
const EXEC_HINT = '<kbd>←</kbd><kbd>→</kbd> step · <kbd>Space</kbd> run · <kbd>F8</kbd> continue · <kbd>Home</kbd> restart';

/* The guide card on the right explains the current instruction. */
function renderStory() {
  const T = S.T, pos = X.pos, n = N();
  const body = h('div', { class: 'story' });
  const st = T.steps[pos], nx = T.steps[pos + 1];
  let title, tag, tagCls;
  if (pos < 0) {
    title = 'Ready to run the program';
    tag = 'VDBE'; tagCls = 'chapter--x';
    body.append(h('p', { class: 'lead' }, 'The application has called ', code('sqlite3_step()'), '. ', fnLink('sqlite3VdbeExec'), ' starts at instruction 0 and runs until it has a row to return or reaches Halt.'),
      h('ol', { class: 'steps' },
        h('li', null, 'Press ', h('b', null, 'Next'), ' (or →) to execute one instruction.'),
        h('li', null, h('b', null, 'Run'), ' animates the program; it pauses at each result row and at breakpoints.'),
        h('li', null, 'Watch the cursor cards, the page map and the counters change as you go.')));
    const pre = (S.evStep[-1] || []);
    if (pre.length) body.append(storyLine('x', `${pre.length} call(s) happened before the first instruction.`));
    body.append(callout('tip', '◆', 'Tip', 'Double-click any instruction in the program to run straight to it.'));
  } else {
    const op = stepOp(st);
    const cat = opCat(op.name);
    title = [h('span', { class: 'dim' }, `${st.pc} · `), opLink(op.name)];
    tag = CAT_TAG[cat] || cat; tagCls = 'chapter--' + cat;
    body.append(h('p', { class: 'lead' }, opDoc(op)),
      h('div', { class: 'small' }, `p1=${op.p1} p2=${op.p2} p3=${op.p3}${op.p4 ? '  p4=' + op.p4 : ''}${op.comment ? '  ·  ' + op.comment : ''}`));
    if (nx && nx.pc !== st.pc + 1) body.append(storyLine('x', h('span', null, `↪ execution continues at instruction ${nx.pc}`, nx.pc < st.pc ? ' (backwards: the loop runs again)' : '', '.')));
    if (!nx && st.op === 'Halt') body.append(storyLine('x', 'The program has finished: sqlite3_step() returns SQLITE_DONE.'));
    const evs = S.evStep[pos] || [];
    evs.slice(0, 14).forEach(e => {
      body.append(storyLine(e.l, [e.l === 's' ? 'runs: ' : fnLink(e.fn, e.ln, e.fn + '()'), e.l === 's' ? code(e.d) : ' ' + e.d,
        e.m === 1 ? h('span', { class: 'badge miss', style: { marginLeft: '6px' } }, 'MISS') : null, e.m === 0 ? h('span', { class: 'badge hit', style: { marginLeft: '6px' } }, 'HIT') : null]));
    });
    if (evs.length > 14) body.append(storyLine('x', `… and ${evs.length - 14} more calls (see "Down the layers").`));
    if (!evs.length && cat === 'cursor' && !/^Open|Close|NullRow|DeferredSeek/.test(op.name)) body.append(storyLine('b', 'No B-tree call this time: the VDBE used what it had already cached for this cursor (the decoded record of the current row).'));
    if (!evs.length && cat !== 'cursor') body.append(storyLine('x', h('span', { class: 'muted' }, 'This instruction only works on registers: no B-tree, pager or disk activity.')));
    if (st.r.length) body.append(storyLine('x', ['registers: ', st.r.map(([r, t, v], k) => h('span', null, k ? ', ' : '', `r[${r}] = `, h('b', null, v || '∅')))]));
    for (const [i, c] of st.c) body.append(storyLine(c && c.k === 'sorter' ? 'x' : 'b', describeCursor(i, c, X.curs.get(i)?.seen)));
    if (st.row >= 0) {
      const row = T.rows[st.row];
      body.append(callout('tip', '↩', `Result row ${st.row + 1}`, ['sqlite3_step() returns SQLITE_ROW with ', h('b', null, row ? '(' + row.map(v => v == null ? 'NULL' : v).join(', ') + ')' : '…'), '. The VM pauses here until the application calls sqlite3_step() again.']));
    }
    if (pos === n - 1) {
      const fin = S.evPh[4];
      if (fin.length) body.append(storyLine('p', `Afterwards, sqlite3_finalize() and sqlite3_close() made ${fin.length} more calls (release locks, close files): ${[...new Set(fin.map(e => e.fn))].join(', ')}.`));
    }
  }
  setGuide({
    eyebrow: pos < 0 ? `Step 0 / ${fmtN(n)}` : `Step ${fmtN(pos + 1)} / ${fmtN(n)}`,
    tag, tagCls, title, body: [body],
    backLabel: 'Back', backDisabled: pos < 0, onBack: () => { stopPlay(); go(X.pos - 1); },
    nextLabel: nx ? `Next: ${nx.pc} · ${nx.op}` : 'Finished · restart',
    onNext: () => { stopPlay(); nx ? go(X.pos + 1) : go(-1); },
    hint: EXEC_HINT, animate: !X.playing,
  });
}

function renderSeq() {
  const ui = X.ui, pos = X.pos;
  ui.seq.innerHTML = '';
  if (pos < 0) { ui.seq.append(h('div', { class: 'panel small' }, 'Nothing has run yet. Each step\'s calls through the layers are drawn here.')); return; }
  const st = S.T.steps[pos], op = stepOp(st);
  ui.seq.append(seqDiagram(S.evStep[pos] || [], {
    max: 60,
    op: () => h('div', { class: 'ev op', style: { '--lc': 'var(--c2)' } }, h('span', { class: 'opn' }, op.name), h('span', { class: 'cd' }, `instruction ${st.pc} · p1=${op.p1} p2=${op.p2} p3=${op.p3}`)),
  }));
}

const srcCache = new Map();
async function renderSrc() {
  const ui = X.ui, pos = X.pos;
  if (pos < 0) { ui.srcTitle.textContent = 'The C code of each instruction appears here as you step.'; ui.src.innerHTML = ''; ui.src.dataset.line = ''; ui.src.classList.add('hidden'); return; }
  ui.src.classList.remove('hidden');
  const op = S.T.steps[pos].op;
  const line = S.meta.opcodes[op];
  ui.srcTitle.innerHTML = '';
  ui.srcTitle.append(h('b', { style: { color: 'var(--ink)' } }, `case OP_${op}:`), ' ', line ? h('span', { class: 'fn', onclick: () => openSource(line, 'OP_' + op) }, `line ${fmtN(line)} ↗`) : '');
  if (!line) { ui.src.innerHTML = ''; ui.src.dataset.line = ''; ui.src.classList.add('hidden'); ui.srcTitle.append(h('div', { class: 'small' }, 'This opcode has no case of its own in sqlite3VdbeExec (it is a no-op or shares another opcode\'s code).')); return; }
  if (ui.src.dataset.line === String(line)) return;
  ui.src.dataset.line = line;
  let j = srcCache.get(line);
  if (!j) { j = await api(`/api/source?from=${line}&to=${line + 70}`); srcCache.set(line, j); }
  if (ui.src.dataset.line !== String(line)) return;
  ui.src.innerHTML = '';
  j.lines.forEach((t, k) => {
    ui.src.append(h('div', { class: 'ln' + (k === 0 ? ' hl' : ''), html: `<span class="n">${j.from + k}</span><span class="c">${hlC(t) || ' '}</span>` }));
  });
  // stop at the next opcode
  const lns = [...ui.src.children];
  const cut = lns.findIndex((d, k) => k > 2 && /case OP_/.test(d.textContent) && !/case OP_/.test(lns[k - 1].textContent));
  if (cut > 0) lns.slice(cut).forEach(d => d.remove());
  ui.src.scrollTop = 0;
}

function slotsFor(P, idx) {
  const n = P.nCell, interior = !P.leaf;
  const total = n + (interior ? 1 : 0);
  let ids;
  if (total <= 15) ids = [...Array(total).keys()];
  else {
    const set = new Set([0, 1, total - 2, total - 1]);
    for (let k = idx - 4; k <= idx + 4; k++) if (k >= 0 && k < total) set.add(k);
    ids = [...set].sort((a, b) => a - b);
  }
  const out = [];
  ids.forEach((k, j) => {
    if (j && k !== ids[j - 1] + 1) out.push(h('span', { class: 'slot gap' }, '…'));
    const label = k < n ? S.file.cellLabel(P, P.cells[k]) : '→';
    const el = h('span', { class: 'slot' + (k === idx ? ' cur' : '') + (k < n && interior ? ' rc' : '') }, label);
    tip(el, () => k < n
      ? `cell ${k}${P.cells[k].child ? ` · child page ${P.cells[k].child}` : ''}${P.intKey ? ` · rowid ${P.leaf ? '' : '≤ '}${P.cells[k].key}` : ''}${P.cells[k].rec ? '<br>' + esc('(' + P.cells[k].rec.vals.map(v => v.t).join(', ') + ')') : ''}`
      : `right-most child pointer → page ${P.right}`);
    out.push(el);
  });
  return out;
}

function pageBoxView(pg, idx, nLive) {
  const P = S.file ? S.file.page(pg) : null;
  if (!P || !P.kind.includes('e')) return h('div', { class: 'pbox', onclick: () => openPage(pg) }, h('div', { class: 'ph' }, h('b', null, `page ${pg}`)));
  return h('div', { class: 'pbox', onclick: () => openPage(pg), title: 'open the page inspector' },
    h('div', { class: 'ph' }, h('span', null, h('b', null, `page ${pg}`), ` · ${P.kind}`), h('span', null, `${P.nCell} cells`)),
    h('div', { class: 'slots' }, slotsFor(P, idx)),
    nLive != null && nLive !== P.nCell ? h('div', { class: 'small', style: { marginTop: '4px', color: 'var(--k4)' } }, `Drawn from the file as it was before this statement. In memory this page now has ${nLive} cells: the statement changed it, and the change reaches the file at commit.`) : null);
}

function sorterView(i) {
  const so = X.sorter.get(i) || { ins: [], reads: [], sortAt: Infinity };
  const pos = X.pos;
  const ins = so.ins.filter(x => x.k <= pos);
  const sorted = pos >= so.sortAt;
  const colIn = h('div', { class: 'col' }, h('h4', null, `put in, in arrival order (${ins.length})`));
  ins.slice(-12).forEach(x => colIn.append(h('div', { class: 'rec' + (x.k === pos ? ' new' : ''), title: x.rec }, x.rec)));
  if (ins.length > 12) colIn.prepend(h('div', { class: 'small' }, `… ${ins.length - 12} earlier`));
  const colOut = h('div', { class: 'col' }, h('h4', null, sorted ? 'read back in sorted order' : 'not sorted yet'));
  if (sorted) {
    let cur = -1;
    so.reads.forEach((x, k) => { if (x.k <= pos) cur = k; });
    const from = Math.max(0, cur - 5);
    so.reads.slice(from, from + 12).forEach((x, k) => colOut.append(h('div', { class: 'rec ' + (from + k === cur ? 'read' : from + k < cur ? 'done' : ''), title: x.rec }, x.rec)));
    if (!so.reads.length) colOut.append(h('div', { class: 'small' }, 'sorted; nothing read yet'));
  } else colOut.append(h('div', { class: 'small' }, 'SorterSort has not run: records are only collected so far.'));
  return h('div', { class: 'sorter' }, colIn, colOut);
}

function renderCursors() {
  const ui = X.ui, pos = X.pos;
  ui.bt.innerHTML = '';
  const ids = [...X.curs.keys()].sort((a, b) => a - b);
  if (!ids.length) { ui.bt.append(h('div', { class: 'muted small' }, 'No cursor is open yet. OpenRead / OpenWrite / SorterOpen create them.')); return; }
  const changed = new Set((S.T.steps[pos]?.c || []).map(c => c[0]));
  for (const i of ids) {
    const c = X.curs.get(i).o;
    const card = h('div', { class: 'btcard' + (changed.has(i) ? ' flash' : '') });
    if (!c) { card.append(h('div', { class: 'bthead' }, h('b', { class: 'dim' }, `cursor ${i}`), h('span', { class: 'small' }, 'closed'))); ui.bt.append(card); continue; }
    if (c.k === 'sorter') {
      card.append(h('div', { class: 'bthead' }, h('b', { style: { color: 'var(--ks)' } }, `cursor ${i} · sorter`), h('span', { class: 'small' }, 'temporary sort space (vdbesort.c)')), sorterView(i));
      ui.bt.append(card); continue;
    }
    if (c.k === 'pseudo') {
      const r = X.regs.get(c.reg);
      card.append(h('div', { class: 'bthead' }, h('b', null, `cursor ${i} · pseudo-table`), h('span', { class: 'small' }, `one row, from r[${c.reg}]`)),
        h('div', { class: 'btrow' }, r ? r.v : '(empty)'));
      ui.bt.append(card); continue;
    }
    const o = S.objByRoot.get(c.root);
    card.append(h('div', { class: 'bthead' },
      h('b', null, `cursor ${i} · `, c.eph ? 'temporary b-tree' : o ? `${o.type} ${o.name}` : `b-tree ${c.root}`),
      h('span', { class: 'small' }, c.eph ? 'temp file' : `root page ${c.root}`)));
    if (c.eph) card.append(h('div', { class: 'small' }, 'This b-tree lives in a temporary file, not in the database; its pages are not drawn.'));
    else if (c.path && c.path.length) {
      c.path.forEach(([pg, idx], j) => {
        card.append(pageBoxView(pg, idx, j === c.path.length - 1 ? c.n : null));
        if (j < c.path.length - 1) card.append(h('div', { class: 'btarrow' }, `↓ cell ${idx} points to child page ${c.path[j + 1][0]}`));
      });
      if (c.key != null || c.rec) card.append(h('div', { class: 'btrow' }, c.key != null ? `rowid ${c.key}  ` : 'key ', c.rec || ''));
      const tsql = o && o.type === 'table' ? (S.schema.find(r => r.name === o.name)?.sql || '') : '';
      if (c.rec && /^\(NULL/.test(c.rec) && /INTEGER\s+PRIMARY\s+KEY/i.test(tsql)) {
        card.append(h('div', { class: 'small', style: { marginTop: '4px' } }, 'The first value is NULL because that column is an INTEGER PRIMARY KEY: it is not stored in the record, it is the rowid.'));
      }
      if (o && o.type === 'index' && c.rec) {
        card.append(h('div', { class: 'small', style: { marginTop: '4px' } }, 'An index entry is the indexed value(s) followed by the rowid of the table row it points to.'));
      }
    } else {
      card.append(pageBoxView(c.root, -1));
    }
    card.append(h('div', { class: 'btstate' }, describeCursor(i, c, X.curs.get(i).seen)));
    ui.bt.append(card);
  }
}

function renderRegs() {
  const ui = X.ui, pos = X.pos;
  ui.regs.innerHTML = '';
  const changed = new Set((S.T.steps[pos]?.r || []).map(r => r[0]));
  if (!X.usedRegs.length) { ui.regs.append(h('div', { class: 'muted small' }, 'This program does not use registers.')); return; }
  for (const r of X.usedRegs) {
    const v = X.regs.get(r);
    const t = v ? v.t : 'u';
    const el = h('div', { class: `reg t-${t} ${t === 'u' ? 'u' : ''} ${changed.has(r) ? 'flash' : ''}` },
      h('div', { class: 'rn' }, `r[${r}]`, h('span', { style: { float: 'right', fontWeight: 400 } }, { i: 'int', r: 'real', s: 'text', n: 'null', rec: 'record', b: 'blob', a: 'agg', u: '' }[t])),
      h('div', { class: 'rv' }, v && t !== 'u' ? v.v : '—'));
    tip(el, () => `<b>r[${r}]</b> = ${esc(v ? v.v : 'undefined')}<br><span class="muted">${v && v.k != null ? 'last set at step ' + (v.k + 1) + ' by ' + S.T.steps[v.k].op : 'never set yet'}</span>${t === 'rec' ? '<br><span class="muted">a packed record: the same bytes that get stored in a b-tree cell</span>' : ''}`);
    ui.regs.append(el);
  }
}

function renderRows() {
  const ui = X.ui, T = S.T, pos = X.pos;
  ui.res.innerHTML = '';
  const n = T.nrows ? X.cum.rows[pos + 1] : 0;
  if (!T.columns.length) { ui.res.append(h('div', { class: 'muted small' }, T.result.changes ? `This statement returns no rows; it changed ${T.result.changes} row(s).` : 'This statement returns no rows.')); return; }
  const t = h('table', { class: 'res' }, h('tr', null, h('th', null, '#'), T.columns.map(c => h('th', null, c))));
  const from = Math.max(0, n - 200);
  for (let i = from; i < n && i < T.rows.length; i++) {
    t.append(h('tr', { class: X.rowStep[i] === pos ? 'new' : '' }, h('td', null, i + 1), T.rows[i].map(v => h('td', { title: v == null ? 'NULL' : v }, v == null ? 'NULL' : v))));
  }
  ui.res.append(t);
  if (!n) ui.res.append(h('div', { class: 'muted small', style: { padding: '6px' } }, 'No rows yet.'));
  ui.res.scrollTop = ui.res.scrollHeight;
}

function renderPages() {
  const ui = X.ui, pos = X.pos;
  const now = new Map();
  for (const e of S.evStep[pos] || []) {
    if (e.t || !e.pg) continue;
    if (e.fn === 'sqlite3PagerGet') now.set(e.pg, e.m === 1 ? 'read' : (now.get(e.pg) || 'hit'));
    if (e.fn === 'unixWrite') now.set(e.pg, 'write');
  }
  const cursor = new Set();
  for (const { o } of X.curs.values()) if (o && o.path && !o.eph) o.path.forEach(p => cursor.add(p[0]));
  ui.pm.update({ loaded: { has: pg => X.firstLoad.has(pg) && X.firstLoad.get(pg) <= pos }, now, cursor });
}

function renderCounters() {
  const ui = X.ui, c = X.cum, p = X.pos + 1;
  const items = [
    [`Step of ${fmtN(N())}`, fmtN(p), 'info', 'instructions executed so far'],
    ['Rows out', fmtN(c.rows[p]), c.rows[p] ? 'good' : '', 'rows returned to the application'],
    ['Page gets', fmtN(c.gets[p]), '', 'page requests: sqlite3PagerGet calls from the B-Tree layer'],
    ['Hit / miss', `${fmtN(c.gets[p] - c.miss[p])} / ${fmtN(c.miss[p])}`, c.miss[p] ? 'warn' : c.gets[p] ? 'good' : '', 'a miss means the page had to be read from the file'],
    ['Disk reads', fmtN(c.reads[p]), c.reads[p] ? 'warn' : 'good', 'unixRead calls (the VFS)'],
    ['Bytes read', fmtBytes(c.rbytes[p]), '', 'bytes read from the file'],
    ['Writes', fmtN(c.writes[p]), c.writes[p] ? 'bad' : '', 'unixWrite calls'],
  ];
  const first = !ui.hudEls;
  if (first) {
    ui.hudEls = items.map(([l, , , t]) => {
      const v = h('span', { class: 'hud__value' });
      const el = h('div', { class: 'hud', title: t }, h('span', { class: 'hud__label' }, l), v);
      el.v = v;
      ui.hud.append(el);
      return el;
    });
  }
  items.forEach(([, val, lvl], k) => {
    const el = ui.hudEls[k];
    if (el.dataset.level !== lvl) el.dataset.level = lvl;
    if (el.v.textContent !== val) {
      el.v.textContent = val;
      if (!first && k > 0) { el.classList.remove('is-changed'); void el.offsetWidth; el.classList.add('is-changed'); }
    }
  });
}
