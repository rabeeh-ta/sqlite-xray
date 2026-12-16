#!/usr/bin/env python3
"""
SQLite visual debugger: local server.

    python3 sqlite-xray/server.py            # then open http://127.0.0.1:8765

On start it builds build/tracer from ../sqlite3.c:
  1. copies sqlite3.c to build/sqlite3_traced.c and appends hook calls to a
     few existing lines (no line is added, so line numbers stay identical);
  2. compiles tracer.c, which #includes that copy, with SQLITE_DEBUG on.

Each query runs on a fresh copy of the chosen database in runs/<id>/, so the
original file is never modified, even by INSERT/UPDATE/DELETE.
Only listens on 127.0.0.1.
"""
import argparse
import hashlib
import json
import os
import random
import re
import shutil
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.parse
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
SRC_DIR = HERE.parent
SQLITE_C = SRC_DIR / "sqlite3.c"
BUILD = HERE / "build"
RUNS = HERE / "runs"
UPLOADS = HERE / "uploads"
WEB = HERE / "web"
TRACER = BUILD / "tracer"
DB_EXTS = (".db", ".sqlite", ".sqlite3", ".db3")
MAX_UPLOAD = 512 * 1024 * 1024

# --------------------------------------------------------------------------
# Hooks appended to function bodies: (function name, C statement).
# --------------------------------------------------------------------------
FUNC_HOOKS = [
    # B-tree layer
    ("sqlite3BtreeCursor", 'dbg_bt("sqlite3BtreeCursor",__LINE__,"open a %s cursor on the b-tree whose root is page %u",wrFlag?"write":"read",(unsigned)iTable);'),
    ("sqlite3BtreeTableMoveto", 'dbg_btc(pCur,"sqlite3BtreeTableMoveto",__LINE__,"binary-search the table b-tree for rowid %lld",(long long)intKey);'),
    ("sqlite3BtreeIndexMoveto", 'dbg_btc(pCur,"sqlite3BtreeIndexMoveto",__LINE__,"binary-search the index b-tree for key %s",dbg_key(pIdxKey));'),
    ("sqlite3BtreeFirst", 'dbg_btc(pCur,"sqlite3BtreeFirst",__LINE__,"move the cursor to the first entry");'),
    ("sqlite3BtreeLast", 'dbg_btc(pCur,"sqlite3BtreeLast",__LINE__,"move the cursor to the last entry");'),
    ("sqlite3BtreeNext", 'dbg_btc(pCur,"sqlite3BtreeNext",__LINE__,"advance the cursor to the next entry");'),
    ("sqlite3BtreePrevious", 'dbg_btc(pCur,"sqlite3BtreePrevious",__LINE__,"move the cursor back to the previous entry");'),
    ("sqlite3BtreeInsert", 'dbg_btc(pCur,"sqlite3BtreeInsert",__LINE__,"insert an entry (key %lld, %d bytes of data)",(long long)pX->nKey,(int)(pX->nData+pX->nZero));'),
    ("sqlite3BtreeDelete", 'dbg_btc(pCur,"sqlite3BtreeDelete",__LINE__,"delete the entry under the cursor");'),
    ("moveToRoot", 'dbg_btc(pCur,"moveToRoot",__LINE__,"start at the root page %u",(unsigned)pCur->pgnoRoot);'),
    ("moveToChild", 'dbg_btc(pCur,"moveToChild",__LINE__,"descend into child page %u",(unsigned)newPgno);'),
    ("moveToParent", 'dbg_btc(pCur,"moveToParent",__LINE__,"climb back up to the parent page");'),
    ("balance", 'dbg_btc(pCur,"balance",__LINE__,"rebalance the b-tree (split or merge pages) after a change");'),
    ("sqlite3BtreePayloadFetch", 'dbg_btc(pCur,"sqlite3BtreePayloadFetch",__LINE__,"get a pointer to the record stored in the current cell");'),
    ("allocateBtreePage", 'dbg_bt("allocateBtreePage",__LINE__,"allocate a new page for the b-tree (near page %u)",(unsigned)nearby);'),
    ("lockBtree", 'dbg_bt("lockBtree",__LINE__,"read page 1 and check the database header");'),
    ("sqlite3BtreeBeginTrans", 'dbg_bt("sqlite3BtreeBeginTrans",__LINE__,"begin a %s transaction",wrflag?"write":"read");'),
    ("sqlite3BtreeCommitPhaseOne", 'dbg_bt("sqlite3BtreeCommitPhaseOne",__LINE__,"commit, phase one");'),
    ("sqlite3BtreeCommitPhaseTwo", 'dbg_bt("sqlite3BtreeCommitPhaseTwo",__LINE__,"commit, phase two: end the transaction");'),
    ("sqlite3BtreeRollback", 'dbg_bt("sqlite3BtreeRollback",__LINE__,"roll back the transaction");'),
    # Pager layer
    ("sqlite3PagerSharedLock", 'dbg_pg(pPager,"sqlite3PagerSharedLock",__LINE__,"take a SHARED lock so the file can be read, and check if cached pages are still valid");'),
    ("sqlite3PagerBegin", 'dbg_pg(pPager,"sqlite3PagerBegin",__LINE__,"start a write transaction: take the RESERVED lock");'),
    ("sqlite3PagerWrite", 'dbg_pg(pPg->pPager,"sqlite3PagerWrite",__LINE__,"page %u is about to change: save its original copy in the journal",(unsigned)pPg->pgno);'),
    ("pager_open_journal", 'dbg_pg(pPager,"pager_open_journal",__LINE__,"create the rollback journal file");'),
    ("syncJournal", 'dbg_pg(pPager,"syncJournal",__LINE__,"make sure the journal is safely on disk before touching the database");'),
    ("pager_write_pagelist", 'dbg_pg(pPager,"pager_write_pagelist",__LINE__,"write the changed (dirty) pages into the database file");'),
    ("sqlite3PagerCommitPhaseOne", 'dbg_pg(pPager,"sqlite3PagerCommitPhaseOne",__LINE__,"commit phase one: journal synced, dirty pages written");'),
    ("sqlite3PagerCommitPhaseTwo", 'dbg_pg(pPager,"sqlite3PagerCommitPhaseTwo",__LINE__,"commit phase two: delete the journal; the change is now permanent");'),
    ("sqlite3PagerRollback", 'dbg_pg(pPager,"sqlite3PagerRollback",__LINE__,"roll back: restore pages from the journal");'),
    ("pager_unlock", 'dbg_pg(pPager,"pager_unlock",__LINE__,"release the database file lock");'),
]

# Exact-line replacements: (line as it appears in sqlite3.c, replacement).
LINE_HOOKS = [
    # Every VDBE instruction, just before it executes (sqlite3VdbeExec loop).
    ("    nVmStep++;", "    nVmStep++; dbg_op(p,(int)(pOp-aOp));"),
    # Every page request, with hit/miss taken from the pager's own counter.
    ("  return pPager->xGet(pPager, pgno, ppPage, flags);",
     "  { int rc_; int e_ = dbg_pg_begin(pPager,(unsigned)pgno,__LINE__); u32 m_ = pPager->aStat[PAGER_STAT_MISS]; "
     "rc_ = pPager->xGet(pPager, pgno, ppPage, flags); dbg_pg_end(e_, rc_, pPager->aStat[PAGER_STAT_MISS]!=m_); return rc_; }"),
]

CFLAGS = [
    "-O1", "-g",
    "-DSQLITE_DEBUG",
    "-DSQLITE_ENABLE_EXPLAIN_COMMENTS",
    "-DSQLITE_ENABLE_TREETRACE",
    "-DSQLITE_ENABLE_WHERETRACE",
    "-DSQLITE_ENABLE_DBSTAT_VTAB",
    "-DSQLITE_THREADSAFE=0",
    "-DSQLITE_DEFAULT_MEMSTATUS=0",
    "-DSQLITE_OMIT_LOAD_EXTENSION",
    "-Wno-unused-function",
]

DEF_RE = re.compile(r"^(?:SQLITE_PRIVATE|SQLITE_API|static)\b[^;=]*?[\s*](\w+)\(")
OPCODE_RE = re.compile(r"^case OP_(\w+):")


def index_source(lines):
    """Map function name -> list of (signature line idx, body '{' line idx)."""
    defs = {}
    for i, ln in enumerate(lines):
        if not ln.startswith(("SQLITE_PRIVATE", "SQLITE_API", "static")):
            continue
        m = DEF_RE.match(ln)
        if not m:
            continue
        for j in range(i, min(i + 16, len(lines))):
            s = lines[j].rstrip()
            if s.endswith(";"):
                break
            if s.endswith("{"):
                defs.setdefault(m.group(1), []).append((i, j))
                break
    return defs


def read_source():
    return SQLITE_C.read_text(encoding="utf-8", errors="replace").splitlines(keepends=True)


def patch_source(lines):
    out = list(lines)
    defs = index_source(lines)
    for name, code in FUNC_HOOKS:
        found = defs.get(name, [])
        if len(found) != 1:
            raise SystemExit(f"patch: expected one definition of {name}, found {len(found)}")
        _, j = found[0]
        out[j] = out[j].rstrip("\n") + " " + code + "\n"
    for old, new in LINE_HOOKS:
        hits = [i for i, ln in enumerate(lines) if ln.rstrip("\n") == old]
        if len(hits) != 1:
            raise SystemExit(f"patch: expected the line {old.strip()!r} once, found {len(hits)}")
        out[hits[0]] = new + "\n"
    assert len(out) == len(lines)
    return out


def fingerprint():
    h = hashlib.sha1()
    st = SQLITE_C.stat()
    h.update(f"{st.st_size}:{st.st_mtime_ns}".encode())
    h.update((HERE / "tracer.c").read_bytes())
    h.update(json.dumps([FUNC_HOOKS, LINE_HOOKS, CFLAGS]).encode())
    return h.hexdigest()


def build(force=False):
    BUILD.mkdir(exist_ok=True)
    stamp = BUILD / "stamp"
    fp = fingerprint()
    if not force and TRACER.exists() and stamp.exists() and stamp.read_text() == fp:
        return
    print("building tracer from", SQLITE_C, flush=True)
    lines = read_source()
    (BUILD / "sqlite3_traced.c").write_text("".join(patch_source(lines)), encoding="utf-8")
    cc = os.environ.get("CC", "cc")
    cmd = [cc, *CFLAGS, "-I", str(BUILD), "-I", str(SRC_DIR), str(HERE / "tracer.c"),
           "-o", str(TRACER), "-lm"]
    t = time.time()
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        sys.stderr.write(r.stderr[-8000:])
        raise SystemExit("compile failed")
    stamp.write_text(fp)
    print(f"built {TRACER} in {time.time() - t:.1f}s", flush=True)


# --------------------------------------------------------------------------
# Source index served to the UI
# --------------------------------------------------------------------------
SRC_LINES = []
FUNC_LINES = {}
OPCODE_LINES = {}


def load_index():
    global SRC_LINES, FUNC_LINES, OPCODE_LINES
    SRC_LINES = [ln.rstrip("\n") for ln in read_source()]
    defs = index_source(SRC_LINES)
    FUNC_LINES = {k: v[0][0] + 1 for k, v in defs.items()}
    OPCODE_LINES = {}
    for i, ln in enumerate(SRC_LINES):
        m = OPCODE_RE.match(ln)
        if m and m.group(1) not in OPCODE_LINES:
            OPCODE_LINES[m.group(1)] = i + 1


# --------------------------------------------------------------------------
# Databases
# --------------------------------------------------------------------------
def list_dbs():
    out = []
    for where, d in (("project", SRC_DIR), ("uploaded", UPLOADS)):
        if not d.exists():
            continue
        for p in sorted(d.iterdir()):
            if p.is_file() and p.suffix.lower() in DB_EXTS:
                out.append({"id": f"{where}:{p.name}", "name": p.name, "where": where,
                            "size": p.stat().st_size})
    return out


def resolve_db(db_id):
    for d in list_dbs():
        if d["id"] == db_id:
            base = SRC_DIR if d["where"] == "project" else UPLOADS
            return base / d["name"]
    raise ValueError("unknown database")


# --------------------------------------------------------------------------
# Example queries generated from the selected database's own schema
# --------------------------------------------------------------------------
SQL_KEYWORDS = set("""ABORT ACTION ADD AFTER ALL ALTER ALWAYS ANALYZE AND AS ASC ATTACH AUTOINCREMENT BEFORE BEGIN
BETWEEN BY CASCADE CASE CAST CHECK COLLATE COLUMN COMMIT CONFLICT CONSTRAINT CREATE CROSS CURRENT CURRENT_DATE
CURRENT_TIME CURRENT_TIMESTAMP DATABASE DEFAULT DEFERRABLE DEFERRED DELETE DESC DETACH DISTINCT DO DROP EACH ELSE END
ESCAPE EXCEPT EXCLUDE EXCLUSIVE EXISTS EXPLAIN FAIL FILTER FIRST FOLLOWING FOR FOREIGN FROM FULL GENERATED GLOB GROUP
GROUPS HAVING IF IGNORE IMMEDIATE IN INDEX INDEXED INITIALLY INNER INSERT INSTEAD INTERSECT INTO IS ISNULL JOIN KEY
LAST LEFT LIKE LIMIT MATCH MATERIALIZED NATURAL NO NOT NOTHING NOTNULL NULL NULLS OF OFFSET ON OR ORDER OTHERS OUTER
OVER PARTITION PLAN PRAGMA PRECEDING PRIMARY QUERY RAISE RANGE RECURSIVE REFERENCES REGEXP REINDEX RELEASE RENAME
REPLACE RESTRICT RETURNING RIGHT ROLLBACK ROW ROWS SAVEPOINT SELECT SET TABLE TEMP TEMPORARY THEN TIES TO TRANSACTION
TRIGGER UNBOUNDED UNION UNIQUE UPDATE USING VACUUM VALUES VIEW VIRTUAL WHEN WHERE WINDOW WITH WITHOUT""".split())
EXAMPLE_CACHE = {}


def qi(name):
    """Quote an identifier only when it needs it."""
    if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name) and name.upper() not in SQL_KEYWORDS:
        return name
    return '"' + name.replace('"', '""') + '"'


def lit(v):
    """An SQL literal for a Python value read from the database."""
    if v is None:
        return "NULL"
    if isinstance(v, bool):
        return str(int(v))
    if isinstance(v, int):
        return str(v)
    if isinstance(v, float):
        return repr(v)
    if isinstance(v, bytes):
        return "X'" + v.hex() + "'"
    return "'" + str(v).replace("'", "''") + "'"


def affinity(decl):
    """SQLite's column-affinity rules (section 3.1 of datatype3.html)."""
    d = (decl or "").upper()
    if "INT" in d:
        return "INTEGER"
    if any(k in d for k in ("CHAR", "CLOB", "TEXT")):
        return "TEXT"
    if "BLOB" in d or not d:
        return "BLOB"
    if any(k in d for k in ("REAL", "FLOA", "DOUB")):
        return "REAL"
    return "NUMERIC"


def read_schema(con):
    tables = []
    rows = con.execute("SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' "
                       "ORDER BY rowid").fetchall()
    for name, sql in rows:
        sql = sql or ""
        if re.match(r"\s*CREATE\s+VIRTUAL", sql, re.I):
            continue
        t = {"name": name, "q": qi(name), "rowid": not re.search(r"WITHOUT\s+ROWID\s*;?\s*$", sql, re.I)}
        cols = [c for c in con.execute(f"PRAGMA table_xinfo({qi(name)})").fetchall() if c[6] == 0]
        t["cols"] = [{"name": c[1], "q": qi(c[1]), "type": c[2] or "", "aff": affinity(c[2]), "notnull": bool(c[3]),
                      "pk": c[5]} for c in cols]
        pk = sorted((c for c in t["cols"] if c["pk"]), key=lambda c: c["pk"])
        t["pk"] = pk
        t["ipk"] = pk[0] if (t["rowid"] and len(pk) == 1 and pk[0]["type"].upper() == "INTEGER") else None
        t["indexes"] = []
        for seq, iname, unique, origin, partial in con.execute(f"PRAGMA index_list({qi(name)})").fetchall():
            if partial:
                continue
            icols = [r[2] for r in con.execute(f"PRAGMA index_info({qi(iname)})").fetchall()]
            if icols and icols[0] is not None:
                t["indexes"].append({"name": iname, "unique": bool(unique), "origin": origin, "cols": icols})
        t["fks"] = [{"table": r[2], "from": r[3], "to": r[4]} for r in con.execute(f"PRAGMA foreign_key_list({qi(name)})").fetchall()]
        t["n"] = con.execute(f"SELECT count(*) FROM {t['q']}").fetchone()[0]
        tables.append(t)
    return tables


def make_examples(path):
    st = path.stat()
    key = (str(path), st.st_mtime_ns, st.st_size)
    if key in EXAMPLE_CACHE:
        return EXAMPLE_CACHE[key]
    # read-only and immutable: nothing is ever written next to the user's file
    con = sqlite3.connect(path.resolve().as_uri() + "?mode=ro&immutable=1", uri=True)
    try:
        out = _make_examples(con)
    finally:
        con.close()
    out["db"] = path.name
    EXAMPLE_CACHE[key] = out
    return out


def _make_examples(con):
    tables = read_schema(con)
    by_name = {t["name"].lower(): t for t in tables}
    notes = []

    def one(sql, *args):
        r = con.execute(sql, args).fetchone()
        return r[0] if r else None

    def key_col(t):  # how to address one row: the INTEGER PRIMARY KEY, else rowid, else the first PK column
        if t["ipk"]:
            return t["ipk"]["q"]
        return "rowid" if t["rowid"] else (t["pk"][0]["q"] if t["pk"] else t["cols"][0]["q"])

    def label_col(t):  # a human-readable column: a name-like text column, else the first text column
        for c in t["cols"]:
            if c["aff"] == "TEXT" and not c["pk"] and re.search(r"name|title|label|email", c["name"], re.I):
                return c
        for c in t["cols"]:
            if c["aff"] == "TEXT" and not c["pk"]:
                return c
        for c in t["cols"]:
            if not c["pk"]:
                return c
        return t["cols"][0] if t["cols"] else None

    def middle(t, expr, where=""):
        return one(f"SELECT {expr} FROM {t['q']} {where} LIMIT 1 OFFSET ?", max(0, t["n"] // 2))

    def indexed(t, cname):
        return any(ix["cols"][0] == cname for ix in t["indexes"])

    def numeric_col(t):
        for c in t["cols"]:
            if c["aff"] in ("INTEGER", "REAL", "NUMERIC") and not c["pk"] and not indexed(t, c["name"]) \
                    and not any(fk["from"] == c["name"] for fk in t["fks"]) and not re.search(r"id$", c["name"], re.I):
                if one(f"SELECT typeof({c['q']}) FROM {t['q']} WHERE {c['q']} IS NOT NULL LIMIT 1") in ("integer", "real"):
                    return c
        return None

    usable = [t for t in tables if t["cols"]]
    with_rows = [t for t in usable if t["n"] > 0]
    groups = []
    reading, joining, writing = [], [], []

    if not usable:
        notes.append("This database has no tables yet, so only the file and schema examples apply.")
    else:
        main = max(with_rows or usable, key=lambda t: (t["rowid"], t["n"]))

        # 1. point lookup by key: one descent of the table b-tree
        def named(t):
            lc = label_col(t)
            return bool(lc and re.search(r"name|title|label|email", lc["name"], re.I))
        look = max([t for t in with_rows if t["ipk"]] or with_rows or [main], key=lambda t: (named(t), t["n"]))
        kc = key_col(look)
        kv = middle(look, kc) if look["n"] else 1
        lab = label_col(look)
        reading.append({"label": "Primary-key lookup", "table": look["name"],
                        "sql": f"SELECT {lab['q'] if lab else '*'} FROM {look['q']} WHERE {kc} = {lit(kv)};",
                        "why": "One binary search from the root page down the table b-tree."})

        # 2. search through an index (then fetch the row by rowid)
        cands = []
        for t in with_rows:
            for ix in t["indexes"]:
                if t["rowid"] or ix["origin"] != "pk":
                    cands.append((ix["origin"] == "c", not ix["unique"], t["n"], t, ix))
        if cands:
            *_, t, ix = max(cands, key=lambda c: c[:3])
            col = ix["cols"][0]
            v = middle(t, qi(col), f"WHERE {qi(col)} IS NOT NULL")
            if v is not None:
                reading.append({"label": "Index search", "table": t["name"],
                                "sql": f"SELECT * FROM {t['q']} WHERE {qi(col)} = {lit(v)};",
                                "why": f"Binary-search the index {ix['name']}, then jump to each row by its rowid."})
        else:
            notes.append("No table has an index besides its primary key, so there is no index-search example. "
                         "Try one after CREATE INDEX on a copy.")

        # 3. full scan of a small table
        small = min(with_rows or usable, key=lambda t: t["n"])
        reading.append({"label": "Full table scan", "table": small["name"],
                        "sql": f"SELECT * FROM {small['q']}{' LIMIT 20' if small['n'] > 500 else ''};",
                        "why": "A cursor walks every leaf page of the table b-tree, cell by cell."})

        # 4. filter + sort: no index helps, so a sorter is used
        num = numeric_col(main)
        lab = label_col(main)
        if num and main["n"]:
            avg = one(f"SELECT avg({num['q']}) FROM {main['q']}")
            thr = int(avg) if num["aff"] == "INTEGER" and avg is not None else round(avg or 0, 2)
            cols = num["q"] if not lab or lab["name"] == num["name"] else f"{lab['q']}, {num['q']}"
            reading.append({"label": "Filter + sort", "table": main["name"],
                            "sql": f"SELECT {cols} FROM {main['q']} WHERE {num['q']} > {lit(thr)} ORDER BY {num['q']} DESC;",
                            "why": "Scan, test each row, and push the matches into a sorter."})
        elif lab:
            reading.append({"label": "Sort by a column", "table": main["name"],
                            "sql": f"SELECT {lab['q']} FROM {main['q']} ORDER BY {lab['q']} DESC LIMIT 20;",
                            "why": "No index gives this order, so the rows go through a sorter."})

        # 5. join along a foreign key (declared, or guessed from a *_id column name)
        links = []
        for t in with_rows:
            for fk in t["fks"]:
                p = by_name.get(fk["table"].lower())
                if p and p["cols"]:
                    links.append((t, fk["from"], p, fk["to"]))
        if not links:
            for t in with_rows:
                for c in t["cols"]:
                    m = re.fullmatch(r"(.+?)_?id", c["name"], re.I)
                    if not m or c["pk"]:
                        continue
                    base = m.group(1).lower()
                    for cand in (base, base + "s", base + "es", base[:-1] + "ies" if base.endswith("y") else None):
                        p = by_name.get(cand) if cand else None
                        if p and p is not t and p["cols"]:
                            links.append((t, c["name"], p, None))
                            break
        if links:
            child, fcol, parent, pcol = max(links, key=lambda l: (l[0]["n"], l[2]["n"]))
            pkey = qi(pcol) if pcol else key_col(parent)
            plab = label_col(parent)
            a, b = ("c", "p") if child is not parent else ("a", "b")
            num = numeric_col(child)
            gl = f"{b}.{plab['q']}" if plab else f"{b}.{pkey}"
            agg = f"COUNT(*) AS n" + (f", SUM({a}.{num['q']}) AS total" if num else "")
            joining.append({"label": "Join + aggregate", "table": child["name"],
                            "sql": f"SELECT {gl}, {agg}\nFROM {child['q']} {a}\nJOIN {parent['q']} {b} ON {b}.{pkey} = {a}.{qi(fcol)}\n"
                                   f"GROUP BY {gl}\nORDER BY n DESC\nLIMIT 10;",
                            "why": f"Nested loops: for each {child['name']} row, look up its {parent['name']} row; then group."})

        # 6. group + count on a low-cardinality column
        best = None
        for t in with_rows:
            for c in t["cols"]:
                if c["pk"] or c["aff"] not in ("TEXT", "NUMERIC", "INTEGER"):
                    continue
                d = one(f"SELECT count(DISTINCT {c['q']}) FROM (SELECT {c['q']} FROM {t['q']} LIMIT 2000)")
                if d and 1 < d <= 50:
                    score = (c["aff"] == "TEXT", t["n"], -d)
                    if not best or score > best[0]:
                        best = (score, t, c)
        if best:
            _, t, c = best
            joining.append({"label": "Group + count", "table": t["name"],
                            "sql": f"SELECT {c['q']}, COUNT(*) AS n\nFROM {t['q']}\nGROUP BY {c['q']}\nORDER BY n DESC;",
                            "why": "Rows are sorted by the group key so equal keys meet, then counted group by group."})

        # 7. writes, always on a copy of the file
        w = look if look["rowid"] else main
        vals, names = [], []
        for c in w["cols"]:
            if w["ipk"] and c is w["ipk"]:
                continue
            uniq = c["pk"] or any(ix["unique"] and c["name"] in ix["cols"] for ix in w["indexes"])
            sample = middle(w, c["q"], f"WHERE {c['q']} IS NOT NULL") if w["n"] else None
            if c["aff"] == "INTEGER" or isinstance(sample, int):
                v = (one(f"SELECT max({c['q']}) FROM {w['q']}") or 0) + 1 if uniq else (sample if sample is not None else 1)
                v = v if isinstance(v, (int, float)) else 1
            elif c["aff"] == "REAL" or isinstance(sample, float):
                v = sample if isinstance(sample, (int, float)) else 1.5
            elif isinstance(sample, bytes) or c["aff"] == "BLOB" and sample is None:
                v = b"\x00" if c["notnull"] or uniq else None
            elif isinstance(sample, str) and re.fullmatch(r"\d{4}-\d\d-\d\d", sample):
                v = time.strftime("%Y-%m-%d")
            elif isinstance(sample, str) and re.fullmatch(r"\d{4}-\d\d-\d\d[ T]\d\d:\d\d(:\d\d(\.\d+)?)?", sample):
                v = time.strftime("%Y-%m-%d %H:%M:%S")
            else:
                v = "X-Ray test" + (" %d" % int(time.time()) if uniq else "")
            names.append(c["q"])
            vals.append(lit(v))
        if names:
            writing.append({"label": "INSERT a row", "table": w["name"],
                            "sql": f"INSERT INTO {w['q']} ({', '.join(names)})\nVALUES ({', '.join(vals)});",
                            "why": "Find the right leaf page and add a cell; the pager journals the page first."})
        if w["n"]:
            kc = key_col(w)
            kv = middle(w, kc)
            num = numeric_col(w)
            lab = label_col(w)
            if num:
                writing.append({"label": "UPDATE a row", "table": w["name"],
                                "sql": f"UPDATE {w['q']} SET {num['q']} = {num['q']} + 1 WHERE {kc} = {lit(kv)};",
                                "why": "Seek to the row, build a new record, and overwrite its cell."})
            elif lab:
                writing.append({"label": "UPDATE a row", "table": w["name"],
                                "sql": f"UPDATE {w['q']} SET {lab['q']} = {lab['q']} WHERE {kc} = {lit(kv)};",
                                "why": "Seek to the row, build a new record, and overwrite its cell."})
            writing.append({"label": "DELETE a row", "table": w["name"],
                            "sql": f"DELETE FROM {w['q']} WHERE {kc} = {lit(kv)};",
                            "why": "Seek to the row and remove its cell (and its index entries)."})

    if reading:
        groups.append({"name": "Reading rows", "color": "blue", "items": reading})
    if joining:
        groups.append({"name": "Joining & grouping", "color": "violet", "items": joining})
    groups.append({"name": "The file & schema", "color": "sand", "items": [
        {"label": "PRAGMA page_size", "sql": "PRAGMA page_size;", "why": "Read bytes 16-17 of the header."},
        {"label": "PRAGMA page_count", "sql": "PRAGMA page_count;", "why": "Read bytes 28-31 of the header."},
        {"label": "sqlite_schema", "sql": "SELECT type, name, rootpage, sql FROM sqlite_schema;",
         "why": "Scan the b-tree on page 1 that lists every table and index."}]})
    if writing:
        groups.append({"name": "Writing (on a copy)", "color": "rose", "items": writing})
    return {"groups": groups, "notes": notes,
            "tables": [{"name": t["name"], "rows": t["n"], "indexes": len(t["indexes"]), "fks": len(t["fks"])} for t in tables]}


# --------------------------------------------------------------------------
# Table browser: read rows, and (when the user turns editing on) change them.
# Reads use a read-only connection. Before the first write to a database in a
# server session, a full backup is made in backups/.
# --------------------------------------------------------------------------
BACKUPS = HERE / "backups"
BACKED_UP = {}
WRITE_LOCK = threading.Lock()
MAX_SAFE = 2 ** 53


def b_out(v, full=False):
    """A database value as JSON: big integers and blobs get a marker object."""
    if isinstance(v, int) and not isinstance(v, bool) and abs(v) >= MAX_SAFE:
        return {"$int": str(v)}
    if isinstance(v, bytes):
        return {"$blob": (v if full else v[:48]).hex(), "n": len(v)}
    return v


def b_in(v):
    if isinstance(v, dict):
        if "$int" in v:
            return int(v["$int"])
        if "$blob" in v:
            return bytes.fromhex(v["$blob"])
        raise ValueError("bad value")
    if isinstance(v, (list, bool)):
        raise ValueError("bad value")
    return v


def b_open(path, write=False):
    if write:
        con = sqlite3.connect(path, timeout=5, isolation_level=None)
        con.execute("PRAGMA foreign_keys = ON")
    else:
        con = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=5)
    deadline = time.monotonic() + 8
    con.set_progress_handler(lambda: 1 if time.monotonic() > deadline else 0, 20000)
    return con


def b_table(con, name):
    row = con.execute("SELECT type, sql, rootpage FROM sqlite_schema WHERE name = ? AND type IN ('table','view')",
                      (name,)).fetchone()
    if not row:
        raise ValueError(f"no table or view named {name!r}")
    typ, sql, root = row
    sql = sql or ""
    t = {"name": name, "q": qi(name), "type": typ, "sql": sql, "root": root,
         "virtual": bool(re.match(r"\s*CREATE\s+VIRTUAL", sql, re.I)),
         "strict": bool(re.search(r"\)\s*(WITHOUT\s+ROWID\s*,\s*)?STRICT\b", sql, re.I)),
         "rowid": typ == "table" and not re.search(r"WITHOUT\s+ROWID", sql[sql.rfind(")"):] if ")" in sql else "", re.I)}
    cols = []
    for c in con.execute(f"PRAGMA table_xinfo({t['q']})").fetchall():
        if c[6] == 1:
            continue
        cols.append({"name": c[1], "type": c[2] or "", "aff": affinity(c[2]), "notnull": bool(c[3]),
                     "dflt": c[4], "pk": c[5], "gen": c[6] in (2, 3)})
    t["cols"] = cols
    names = {c["name"].lower() for c in cols}
    if t["rowid"] and not t["virtual"]:
        alias = next((a for a in ("rowid", "_rowid_", "oid") if a not in names), None)
        t["key"] = {"kind": "rowid", "cols": [alias]} if alias else None
    elif typ == "table" and not t["virtual"]:
        pk = sorted((c for c in cols if c["pk"]), key=lambda c: c["pk"])
        t["key"] = {"kind": "pk", "cols": [c["name"] for c in pk]} if pk else None
    else:
        t["key"] = None
    t["editable"] = typ == "table" and not t["virtual"] and t["key"] is not None
    t["indexes"], t["fks"] = [], []
    if typ == "table":
        for seq, iname, unique, origin, partial in con.execute(f"PRAGMA index_list({t['q']})").fetchall():
            icols = [r[2] for r in con.execute(f"PRAGMA index_info({qi(iname)})").fetchall()]
            isql = one_val(con, "SELECT sql FROM sqlite_schema WHERE name = ?", iname)
            t["indexes"].append({"name": iname, "unique": bool(unique), "origin": origin, "partial": bool(partial),
                                 "cols": [c if c is not None else "<expr>" for c in icols], "sql": isql})
        t["fks"] = [{"table": r[2], "from": r[3], "to": r[4], "on_update": r[5], "on_delete": r[6]}
                    for r in con.execute(f"PRAGMA foreign_key_list({t['q']})").fetchall()]
    return t


def one_val(con, sql, *args):
    r = con.execute(sql, args).fetchone()
    return r[0] if r else None


def b_keysel(t):
    if not t["key"]:
        return ""
    if t["key"]["kind"] == "rowid":
        return f"{t['key']['cols'][0]} AS __k0, "
    return "".join(f"{qi(c)} AS __k{i}, " for i, c in enumerate(t["key"]["cols"]))


def b_keywhere(t, key):
    cols = t["key"]["cols"]
    if not isinstance(key, list) or len(key) != len(cols):
        raise ValueError("bad row key")
    cond = " AND ".join(f"{c if t['key']['kind'] == 'rowid' else qi(c)} = ?" for c in cols)
    return cond, [b_in(k) for k in key]


def api_tables(path):
    con = b_open(path)
    try:
        out = []
        for (name,) in con.execute("SELECT name FROM sqlite_schema WHERE type IN ('table','view') "
                                   "ORDER BY type = 'view', name COLLATE NOCASE").fetchall():
            try:
                t = b_table(con, name)
                try:
                    t["rows"] = one_val(con, f"SELECT count(*) FROM {t['q']}")
                except sqlite3.Error:
                    t["rows"] = None
            except sqlite3.Error as e:
                t = {"name": name, "type": "table", "error": str(e), "cols": [], "rows": None, "editable": False}
            t.pop("q", None)
            out.append(t)
        info = {k: one_val(con, f"PRAGMA {k}") for k in
                ("page_size", "page_count", "freelist_count", "encoding", "journal_mode", "user_version", "auto_vacuum")}
        info["size"] = path.stat().st_size
        return {"db": path.name, "tables": out, "info": info, "backup": BACKED_UP.get(str(path))}
    finally:
        con.close()


def api_rows(path, q):
    con = b_open(path)
    try:
        t = b_table(con, q.get("table", ""))
        limit = max(1, min(int(q.get("limit", 100)), 1000))
        offset = max(0, int(q.get("offset", 0)))
        colnames = [c["name"] for c in t["cols"]]
        where, args, shown = [], [], []
        if q.get("fcol"):
            if q["fcol"] not in colnames:
                raise ValueError("unknown column")
            v = b_in(json.loads(q.get("fval", "null")))
            if v is None:
                where.append(f"{qi(q['fcol'])} IS NULL"); shown.append(f"{qi(q['fcol'])} IS NULL")
            else:
                where.append(f"{qi(q['fcol'])} = ?"); args.append(v); shown.append(f"{qi(q['fcol'])} = {lit(v)}")
        text = q.get("q", "").strip()
        if text and colnames:
            pat = "%" + text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
            where.append("(" + " OR ".join(f"CAST({qi(c)} AS TEXT) LIKE ? ESCAPE '\\'" for c in colnames) + ")")
            args += [pat] * len(colnames)
            esc_ = " ESCAPE '\\'" if pat[1:-1] != text else ""
            shown.append("(" + " OR ".join(f"{qi(c)} LIKE {lit(pat)}{esc_}" for c in colnames) + ")")
        wsql = (" WHERE " + " AND ".join(where)) if where else ""
        wshown = (" WHERE " + " AND ".join(shown)) if shown else ""
        order = ""
        if q.get("order") in colnames:
            order = f" ORDER BY {qi(q['order'])} {'DESC' if q.get('dir') == 'desc' else 'ASC'}"
            if t["key"]:
                order += ", " + ", ".join(c if t["key"]["kind"] == "rowid" else qi(c) for c in t["key"]["cols"])
        elif t["key"]:
            order = " ORDER BY " + ", ".join(c if t["key"]["kind"] == "rowid" else qi(c) for c in t["key"]["cols"])
        total = one_val(con, f"SELECT count(*) FROM {t['q']}{wsql}", *args)
        cur = con.execute(f"SELECT {b_keysel(t)}* FROM {t['q']}{wsql}{order} LIMIT ? OFFSET ?", args + [limit, offset])
        nk = len(t["key"]["cols"]) if t["key"] else 0
        names = [d[0] for d in cur.description][nk:]
        rows, keys = [], []
        for r in cur.fetchall():
            keys.append([b_out(v, full=True) for v in r[:nk]])
            rows.append([b_out(v) for v in r[nk:]])
        return {"table": t["name"], "columns": names, "rows": rows, "keys": keys, "total": total,
                "offset": offset, "limit": limit,
                "sql": f"SELECT * FROM {t['q']}{wshown}{order} LIMIT {limit}{f' OFFSET {offset}' if offset else ''};"}
    finally:
        con.close()


def b_backup(path):
    key = str(path)
    if key in BACKED_UP:
        return BACKED_UP[key]
    BACKUPS.mkdir(exist_ok=True)
    dest = BACKUPS / f"{path.stem}-{time.strftime('%Y%m%d-%H%M%S')}{path.suffix or '.db'}"
    src = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)
    dst = sqlite3.connect(dest)
    try:
        src.backup(dst)
    finally:
        dst.close()
        src.close()
    BACKED_UP[key] = str(dest.relative_to(HERE))
    return BACKED_UP[key]


def api_edit(path, req):
    op = req.get("op")
    if op not in ("update", "insert", "delete"):
        raise ValueError("unknown operation")
    with WRITE_LOCK:
        con = b_open(path, write=True)
        try:
            t = b_table(con, str(req.get("table", "")))
            if not t["editable"]:
                raise ValueError(f"{t['name']} cannot be edited here (a view, a virtual table, or no key)")
            cols = {c["name"]: c for c in t["cols"]}
            sets = req.get("set") or {}
            for name in sets:
                if name not in cols:
                    raise ValueError(f"unknown column {name!r}")
                if cols[name]["gen"]:
                    raise ValueError(f"{name} is a generated column")
            vals = {k: b_in(v) for k, v in sets.items()}
            backup = b_backup(path)
            if op == "update":
                if not vals:
                    raise ValueError("nothing to change")
                cond, kargs = b_keywhere(t, req.get("key"))
                stmt = f"UPDATE {t['q']} SET " + ", ".join(f"{qi(k)} = ?" for k in vals) + f" WHERE {cond}"
                args = list(vals.values()) + kargs
                shown = f"UPDATE {t['q']} SET " + ", ".join(f"{qi(k)} = {lit(v)}" for k, v in vals.items()) + \
                        " WHERE " + " AND ".join(f"{c if t['key']['kind'] == 'rowid' else qi(c)} = {lit(v)}"
                                                 for c, v in zip(t["key"]["cols"], kargs)) + ";"
            elif op == "delete":
                cond, kargs = b_keywhere(t, req.get("key"))
                stmt, args = f"DELETE FROM {t['q']} WHERE {cond}", kargs
                shown = f"DELETE FROM {t['q']} WHERE " + " AND ".join(
                    f"{c if t['key']['kind'] == 'rowid' else qi(c)} = {lit(v)}" for c, v in zip(t["key"]["cols"], kargs)) + ";"
            else:
                if vals:
                    stmt = f"INSERT INTO {t['q']} (" + ", ".join(qi(k) for k in vals) + ") VALUES (" + \
                           ", ".join("?" for _ in vals) + ")"
                    shown = f"INSERT INTO {t['q']} (" + ", ".join(qi(k) for k in vals) + ") VALUES (" + \
                            ", ".join(lit(v) for v in vals.values()) + ");"
                else:
                    stmt = shown = f"INSERT INTO {t['q']} DEFAULT VALUES"
                    shown += ";"
                args = list(vals.values())
            con.execute("BEGIN IMMEDIATE")
            try:
                cur = con.execute(stmt, args)
                if op != "insert" and cur.rowcount != 1:
                    raise ValueError(f"expected to change 1 row, but {cur.rowcount} matched; nothing was changed")
                if op == "insert":
                    if t["key"]["kind"] == "rowid":
                        newkey = [cur.lastrowid]
                    else:
                        newkey = [vals.get(c) for c in t["key"]["cols"]]
                else:
                    newkey = [b_in(k) for k in req["key"]]
                    if op == "update":  # the key itself may have changed
                        newkey = [vals.get(c, k) if t["key"]["kind"] == "pk" else k
                                  for c, k in zip(t["key"]["cols"], newkey)]
                con.execute("COMMIT")
            except Exception:
                con.execute("ROLLBACK")
                raise
            row = None
            if op != "delete":
                cond, kargs = b_keywhere(t, newkey)
                r = con.execute(f"SELECT {b_keysel(t)}* FROM {t['q']} WHERE {cond}", kargs).fetchone()
                if r:
                    nk = len(t["key"]["cols"])
                    row = {"key": [b_out(v, full=True) for v in r[:nk]], "values": [b_out(v) for v in r[nk:]]}
        finally:
            con.close()
    EXAMPLE_CACHE.clear()
    return {"ok": True, "op": op, "sql": shown, "row": row, "backup": backup, "dbs": list_dbs()}


# --------------------------------------------------------------------------
# Runs
# --------------------------------------------------------------------------
RUN_ID_RE = re.compile(r"^[0-9a-z-]{6,40}$")


def new_run(db_path, sql, max_steps):
    RUNS.mkdir(exist_ok=True)
    run_id = time.strftime("%Y%m%d-%H%M%S") + "-" + "%06x" % random.getrandbits(24)
    rd = RUNS / run_id
    (rd / "orig").mkdir(parents=True)
    work = rd / db_path.name
    for suffix in ("", "-wal", "-journal"):
        src = Path(str(db_path) + suffix)
        if src.exists():
            shutil.copyfile(src, Path(str(work) + suffix))
            shutil.copyfile(src, rd / "orig" / (db_path.name + suffix))
    (rd / "query.sql").write_text(sql, encoding="utf-8")
    out = rd / "trace.json"
    t = time.time()
    try:
        r = subprocess.run([str(TRACER), str(work), str(rd / "query.sql"), str(out),
                            str(max_steps), "500"],
                           cwd=rd, capture_output=True, timeout=120)
        stderr = r.stderr.decode("utf-8", "replace")
        code = r.returncode
    except subprocess.TimeoutExpired:
        stderr, code = "tracer timed out after 120 s", -1
    elapsed = time.time() - t
    prune_runs()
    return run_id, out, code, stderr, elapsed


def prune_runs(keep=12):
    runs = sorted((p for p in RUNS.iterdir() if p.is_dir()), key=lambda p: p.name)
    for p in runs[:-keep]:
        shutil.rmtree(p, ignore_errors=True)


def run_file(run_id, which):
    if not RUN_ID_RE.match(run_id or ""):
        raise ValueError("bad run id")
    rd = RUNS / run_id
    folder = rd / "orig" if which == "orig" else rd
    for p in folder.iterdir():
        if p.is_file() and p.suffix.lower() in DB_EXTS:
            return p
    raise ValueError("no database in run")


# --------------------------------------------------------------------------
# HTTP
# --------------------------------------------------------------------------
MIME = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".json": "application/json",
        ".woff2": "font/woff2", ".png": "image/png"}
BUILD_LOCK = threading.Lock()


class Handler(BaseHTTPRequestHandler):
    server_version = "sqlite-debugger"

    def log_message(self, fmt, *args):
        if "/api/trace" in self.path:
            sys.stderr.write("%s %s\n" % (time.strftime("%H:%M:%S"), fmt % args))

    # -- helpers --
    def send(self, code, body, ctype="application/json", extra=None):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def json(self, obj, code=200):
        self.send(code, json.dumps(obj))

    def body(self, limit=4 * 1024 * 1024):
        n = int(self.headers.get("Content-Length") or 0)
        if n > limit:
            raise ValueError("request too large")
        return self.rfile.read(n)

    # -- routes --
    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        q = dict(urllib.parse.parse_qsl(u.query))
        try:
            if u.path == "/api/meta":
                return self.json({"dbs": list_dbs(), "funcs": FUNC_LINES, "opcodes": OPCODE_LINES,
                                  "source_lines": len(SRC_LINES), "source": str(SQLITE_C)})
            if u.path == "/api/tables":
                return self.json(api_tables(resolve_db(q.get("db", ""))))
            if u.path == "/api/rows":
                return self.json(api_rows(resolve_db(q.get("db", "")), q))
            if u.path == "/api/examples":
                return self.json(make_examples(resolve_db(q.get("db", ""))))
            if u.path == "/api/source":
                a = max(1, int(q.get("from", 1)))
                b = min(len(SRC_LINES), int(q.get("to", a + 40)), a + 400)
                return self.json({"from": a, "lines": SRC_LINES[a - 1:b]})
            if u.path == "/api/file":
                p = run_file(q.get("run"), q.get("which", "orig"))
                if p.stat().st_size > 128 * 1024 * 1024:
                    return self.json({"error": "file too large to send to the browser"}, 413)
                return self.send(200, p.read_bytes(), "application/octet-stream")
            path = "index.html" if u.path in ("/", "") else u.path.lstrip("/")
            f = (WEB / path).resolve()
            if WEB not in f.parents or not f.is_file():
                return self.send(404, "not found", "text/plain")
            return self.send(200, f.read_bytes(), MIME.get(f.suffix, "application/octet-stream"))
        except Exception as e:  # noqa: BLE001
            return self.json({"error": str(e)}, 400)

    def do_POST(self):
        u = urllib.parse.urlparse(self.path)
        q = dict(urllib.parse.parse_qsl(u.query))
        try:
            if u.path == "/api/trace":
                req = json.loads(self.body() or b"{}")
                db = resolve_db(req.get("db", ""))
                sql = str(req.get("sql", ""))[:200000]
                max_steps = max(50, min(int(req.get("max_steps", 20000)), 200000))
                with BUILD_LOCK:
                    build()
                run_id, out, code, stderr, elapsed = new_run(db, sql, max_steps)
                if not out.exists():
                    return self.json({"run": run_id, "error": "tracer failed (exit %s)" % code,
                                      "stderr": stderr[-6000:]}, 500)
                head = json.dumps({"run": run_id, "db": db.name, "exit": code,
                                   "stderr": stderr[-6000:], "elapsed": elapsed})
                body = head[:-1].encode() + b',"trace":' + out.read_bytes().rstrip() + b"}"
                return self.send(200, body)
            if u.path == "/api/edit":
                req = json.loads(self.body() or b"{}")
                return self.json(api_edit(resolve_db(req.get("db", "")), req))
            if u.path == "/api/upload":
                name = Path(q.get("name", "upload.db")).name
                name = re.sub(r"[^A-Za-z0-9._-]", "_", name)[:80] or "upload.db"
                if not name.lower().endswith(DB_EXTS):
                    name += ".db"
                data = self.body(MAX_UPLOAD)
                if not data:
                    return self.json({"error": "the file is empty (0 bytes)"}, 400)
                if not data.startswith(b"SQLite format 3\x00"):
                    return self.json({"error": "that file is not an SQLite database"}, 400)
                UPLOADS.mkdir(exist_ok=True)
                (UPLOADS / name).write_bytes(data)
                return self.json({"id": f"uploaded:{name}", "dbs": list_dbs()})
            return self.json({"error": "not found"}, 404)
        except Exception as e:  # noqa: BLE001
            return self.json({"error": str(e)}, 400)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--no-open", action="store_true", help="do not open a browser tab")
    ap.add_argument("--rebuild", action="store_true", help="force a rebuild of the tracer")
    ap.add_argument("--build-only", action="store_true")
    args = ap.parse_args()
    if not SQLITE_C.exists():
        raise SystemExit(f"cannot find {SQLITE_C}\n"
                         "This app must sit inside the SQLite 3.55.0 amalgamation folder (sqlite3.c in the "
                         "folder above it). See Setup in README.md.")
    build(force=args.rebuild)
    if args.build_only:
        return
    load_index()
    srv = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    url = f"http://127.0.0.1:{args.port}/"
    print(f"SQLite visual debugger on {url}  (Ctrl-C to stop)", flush=True)
    if not args.no_open:
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
