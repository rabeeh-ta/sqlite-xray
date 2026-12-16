/* SQLite X-Ray, online demo.
 *
 * The real app asks a local server (server.py) to trace each query with an instrumented sqlite3.c.
 * GitHub Pages can only serve files, so tools/build_site.py records the traces in advance and this
 * file answers the app's /api/ requests from those recordings. It is loaded before core.js, only in
 * the site build. Nothing here runs when you use the app on your own computer.
 */
(() => {
  'use strict';
  const REPO = 'https://github.com/rabeeh-ta/sqlite-xray';
  const DATA = new URL('data/', document.baseURI);
  const SRC_CHUNK = 2000; // lines of sqlite3.c per file in data/src/
  const realFetch = window.fetch.bind(window);

  window.XRAY_STATIC = { repo: REPO };
  document.documentElement.dataset.static = '';

  /* ---- loading recorded files ---- */
  const texts = new Map();
  function getText(path) {
    if (!texts.has(path)) {
      texts.set(path, realFetch(new URL(path, DATA)).then(r => {
        if (!r.ok) throw new Error(`could not load ${path} (${r.status})`);
        return r.text();
      }));
      texts.get(path).catch(() => texts.delete(path));
    }
    return texts.get(path);
  }
  const getJSON = async path => JSON.parse(await getText(path));
  const reply = (body, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body),
    { status, headers: { 'content-type': 'application/json' } });
  const normSql = s => String(s || '').replace(/\s+/g, ' ').trim().replace(/[\s;]+$/, '');

  const LOCAL = `To trace any SQL, or to use your own database, run SQLite X-Ray on your computer: ${REPO}`;
  const NOT_RECORDED = 'This online demo replays traces that were recorded in advance: the example queries on the left, '
    + 'and "X-Ray this query" for the first page of each table in Tables mode. This query was not recorded. ' + LOCAL;
  const READ_ONLY = 'The online demo is read-only. ' + LOCAL;

  /* ---- SQLite value order and literals, for sorting and searching rows in Tables mode ---- */
  const cls = v => v === null ? 0 : typeof v === 'number' || (v && v.$int !== undefined) ? 1 : typeof v === 'string' ? 2 : 3;
  const num = v => typeof v === 'number' ? v : Number(v.$int);
  function cmp(a, b) {
    const ca = cls(a), cb = cls(b);
    if (ca !== cb) return ca - cb;
    if (ca === 0) return 0;
    if (ca === 1) {
      if (a.$int !== undefined && b.$int !== undefined) { const x = BigInt(a.$int), y = BigInt(b.$int); return x < y ? -1 : x > y ? 1 : 0; }
      return num(a) - num(b);
    }
    const x = ca === 2 ? a : a.$blob, y = ca === 2 ? b : b.$blob;
    return x < y ? -1 : x > y ? 1 : 0;
  }
  function same(a, b) { return cls(a) === cls(b) && cmp(a, b) === 0; }
  function lit(v) {
    if (v === null) return 'NULL';
    if (typeof v === 'number') return String(v);
    if (typeof v === 'string') return "'" + v.replace(/'/g, "''") + "'";
    if (v.$int !== undefined) return v.$int;
    return "X'" + v.$blob + "'";
  }
  const lowerAscii = s => s.replace(/[A-Z]/g, c => c.toLowerCase()); // LIKE ignores case for ASCII only

  /* GET /api/rows, the same answer server.py's api_rows gives, computed from the whole recorded table. */
  async function rows(p) {
    const names = await getJSON('rows/index.json');
    const file = names[p.get('table')];
    if (file === undefined) throw new Error(`no table or view named '${p.get('table')}'`);
    const d = await getJSON(`rows/${file}`);
    const limit = Math.max(1, Math.min(parseInt(p.get('limit'), 10) || 100, 1000));
    const offset = Math.max(0, parseInt(p.get('offset'), 10) || 0);
    let idx = d.rows.map((_, i) => i);
    const shown = [];
    if (p.get('fcol')) {
      const c = d.columns.indexOf(p.get('fcol'));
      if (c < 0) throw new Error('unknown column');
      const v = JSON.parse(p.get('fval') || 'null');
      if (v === null) { idx = idx.filter(i => d.rows[i][c] === null); shown.push(`${d.qcols[c]} IS NULL`); }
      else { idx = idx.filter(i => same(d.rows[i][c], v)); shown.push(`${d.qcols[c]} = ${lit(v)}`); }
    }
    const text = (p.get('q') || '').trim();
    if (text && d.columns.length) {
      const needle = lowerAscii(text);
      idx = idx.filter(i => d.texts[i].some(t => t !== null && lowerAscii(t).includes(needle)));
      const pat = '%' + text.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_') + '%';
      const esc = pat.slice(1, -1) !== text ? " ESCAPE '\\'" : '';
      shown.push('(' + d.qcols.map(q => `${q} LIKE ${lit(pat)}${esc}`).join(' OR ') + ')');
    }
    let order = d.korder ? ` ORDER BY ${d.korder}` : '';
    const oc = d.columns.indexOf(p.get('order'));
    if (oc >= 0) {
      const desc = p.get('dir') === 'desc';
      idx.sort((i, j) => (desc ? -1 : 1) * cmp(d.rows[i][oc], d.rows[j][oc]) || i - j);
      order = ` ORDER BY ${d.qcols[oc]} ${desc ? 'DESC' : 'ASC'}` + (d.korder ? ', ' + d.korder : '');
    }
    const page = idx.slice(offset, offset + limit);
    const where = shown.length ? ' WHERE ' + shown.join(' AND ') : '';
    return {
      table: d.table, columns: d.columns, rows: page.map(i => d.rows[i]), keys: page.map(i => d.keys[i]),
      total: idx.length, offset, limit,
      sql: `SELECT * FROM ${d.q}${where}${order} LIMIT ${limit}${offset ? ' OFFSET ' + offset : ''};`,
    };
  }

  /* GET /api/source: lines of sqlite3.c, stored in chunks of SRC_CHUNK lines. */
  async function source(p) {
    const meta = await getJSON('meta.json');
    const a = Math.max(1, parseInt(p.get('from'), 10) || 1);
    const b = Math.min(meta.source_lines, parseInt(p.get('to'), 10) || a + 40, a + 400);
    const lines = [];
    for (let k = Math.floor((a - 1) / SRC_CHUNK); k <= Math.floor((b - 1) / SRC_CHUNK); k++) {
      const chunk = await getJSON(`src/${k}.json`);
      const first = k * SRC_CHUNK + 1;
      for (let n = Math.max(a, first); n <= Math.min(b, first + chunk.length - 1); n++) lines.push(chunk[n - first]);
    }
    return { from: a, lines };
  }

  /* POST /api/trace: a recorded trace, if this exact query (ignoring spacing) was recorded. */
  async function trace(body) {
    const req = JSON.parse(body || '{}');
    const index = await getJSON('traces/index.json');
    const file = index[normSql(req.sql)];
    if (!file) return reply({ error: NOT_RECORDED }, 404);
    return reply(await getText(`traces/${file}`));
  }

  async function answer(path, url, opts) {
    const p = url.searchParams;
    switch (path) {
      case '/api/meta': return reply(await getText('meta.json'));
      case '/api/examples': return reply(await getText('examples.json'));
      case '/api/tables': return reply(await getText('tables.json'));
      case '/api/rows': return reply(await rows(p));
      case '/api/source': return reply(await source(p));
      case '/api/trace': return trace(opts.body);
      case '/api/file': return realFetch(new URL((await getJSON('meta.json')).dbs[0].name, DATA));
      case '/api/edit': case '/api/upload': return reply({ error: READ_ONLY }, 400);
      default: return reply({ error: 'not found' }, 404);
    }
  }

  window.fetch = async (input, opts = {}) => {
    const s = typeof input === 'string' ? input : input.url;
    if (!s.startsWith('/api/')) return realFetch(input, opts);
    const url = new URL(s, location.origin);
    try {
      return await answer(url.pathname, url, opts);
    } catch (e) {
      return reply({ error: e.message || String(e) }, 400);
    }
  };

  /* ---- page changes: no Upload, a link to the code instead ---- */
  const style = document.createElement('style');
  style.textContent = ':root[data-static] #upload, :root[data-static] #dropzone { display: none !important; }'
    + ' :root[data-static] a.tool { text-decoration: none; }';
  document.head.append(style);
  document.addEventListener('DOMContentLoaded', () => {
    const up = document.getElementById('upload');
    if (!up) return;
    const a = document.createElement('a');
    a.className = 'tool';
    a.href = REPO;
    a.target = '_blank';
    a.rel = 'noopener';
    a.title = 'The code, and how to run SQLite X-Ray on your own computer and databases';
    a.innerHTML = '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38v-1.33c-2.23.48-2.7-1.07-2.7-1.07-.36-.92-.89-1.17-.89-1.17-.73-.5.06-.49.06-.49.8.06 1.23.83 1.23.83.72 1.22 1.87.87 2.33.66.07-.52.28-.87.5-1.07-1.78-.2-3.65-.89-3.65-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.6 7.6 0 0 1 4 0c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48v2.19c0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"/></svg>Run it locally';
    up.after(a);
  });
})();
