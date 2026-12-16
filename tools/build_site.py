#!/usr/bin/env python3
"""
Build the static online demo of SQLite X-Ray (for GitHub Pages) into _site/.

    python3 tools/build_site.py             # build _site/
    python3 tools/build_site.py --publish   # build, then push _site/ to the gh-pages branch of origin

GitHub Pages only serves files, so this script does ahead of time what server.py does on request:
  1. makes a small demo database, shop.db, with made-up customers, products and orders;
  2. traces every example query for it (and the first page of each table, for "X-Ray this query")
     with the same instrumented sqlite3.c the app uses;
  3. writes those traces, the table data and sqlite3.c (in chunks) as JSON under _site/data/;
  4. copies web/ and adds site/static.js, which answers the app's /api/ requests from those files.

Needs what the app needs: Python 3, a C compiler, and the SQLite 3.55.0 amalgamation in the folder above.
"""
import argparse
import json
import random
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
from datetime import date, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
import server  # noqa: E402  (the app's own build, example and table code)

OUT = ROOT / "_site"
DB_NAME = "shop.db"
SRC_CHUNK = 2000  # must match SRC_CHUNK in site/static.js
MAX_STEPS = 20000  # the app's default
ROWS_LIMIT = 100  # the app's default page size in Tables mode


def norm_sql(s):
    """Must match normSql in site/static.js."""
    return re.sub(r"[\s;]+$", "", re.sub(r"\s+", " ", s).strip())


def dump(path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")


# --------------------------------------------------------------------------
# The demo database: made-up people, products and orders
# --------------------------------------------------------------------------
FIRST = """Amara Bruno Chen Dalia Emeka Farah Goran Hana Ines Jonas Kavya Liam Mei Nikolai Olga Pablo Quinn Rosa
Sami Tara Umar Vera Wen Ximena Yusuf Zoe Aiko Bilal Clara Diego Elif Felix Greta Hugo Ilse Jamal Keiko Luca""".split()
LAST = """Abara Berg Costa Duarte Eriksen Fontaine Garcia Haddad Ivanova Jansen Kato Lindqvist Moreau Novak Okafor
Petrov Quispe Rossi Sato Tanaka Urban Varga Weber Xu Yilmaz Zhang Alves Brennan Castillo Dubois""".split()
CITIES = ["Lisbon", "Osaka", "Nairobi", "Toronto", "Melbourne", "Berlin", "Seoul", "Austin", "Lima", "Oslo"]
PRODUCTS = [
    ("Paper notebook", "Stationery", 4.5), ("Fountain pen", "Stationery", 24.0), ("Desk lamp", "Home", 32.0),
    ("Ceramic mug", "Kitchen", 9.5), ("Chef's knife", "Kitchen", 58.0), ("Cast-iron pan", "Kitchen", 41.0),
    ("Garden gloves", "Garden", 12.0), ("Seed starter kit", "Garden", 18.5), ("Watering can", "Garden", 15.0),
    ("Wireless earbuds", "Audio", 79.0), ("Bookshelf speaker", "Audio", 129.0), ("Puzzle, 1000 pieces", "Toys", 21.0),
    ("Wooden blocks", "Toys", 27.5), ("Yoga mat", "Sport", 30.0), ("Water bottle", "Sport", 14.0),
    ("Rain jacket", "Clothing", 89.0),
]


def make_demo_db(path):
    rnd = random.Random(3550000)
    if path.exists():
        path.unlink()
    con = sqlite3.connect(path)
    con.executescript("""
        CREATE TABLE customers (
            id INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            email TEXT NOT NULL UNIQUE,
            city TEXT NOT NULL,
            signup_date TEXT NOT NULL
        );
        CREATE TABLE products (
            id INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            category TEXT NOT NULL,
            price REAL NOT NULL
        );
        CREATE TABLE orders (
            id INTEGER PRIMARY KEY,
            customer_id INTEGER NOT NULL REFERENCES customers(id),
            product_id INTEGER NOT NULL REFERENCES products(id),
            qty INTEGER NOT NULL,
            order_date TEXT NOT NULL
        );
        CREATE INDEX idx_orders_customer ON orders(customer_id);
        CREATE INDEX idx_orders_date ON orders(order_date);
    """)
    start = date(2025, 1, 1)
    seen = set()
    customers = []
    while len(customers) < 120:
        f, l = rnd.choice(FIRST), rnd.choice(LAST)
        if (f, l) in seen:
            continue
        seen.add((f, l))
        day = start + timedelta(days=rnd.randrange(365))
        customers.append((f"{f} {l}", f"{f}.{l}@example.com".lower(), rnd.choice(CITIES), day.isoformat()))
    con.executemany("INSERT INTO customers (name, email, city, signup_date) VALUES (?, ?, ?, ?)", customers)
    con.executemany("INSERT INTO products (name, category, price) VALUES (?, ?, ?)", PRODUCTS)
    orders = []
    for _ in range(300):
        day = start + timedelta(days=rnd.randrange(365, 365 + 330))
        orders.append((rnd.randint(1, len(customers)), rnd.randint(1, len(PRODUCTS)), rnd.choice((1, 1, 1, 2, 2, 3, 5)),
                       day.isoformat()))
    orders.sort(key=lambda o: o[3])
    con.executemany("INSERT INTO orders (customer_id, product_id, qty, order_date) VALUES (?, ?, ?, ?)", orders)
    con.commit()
    con.execute("VACUUM")
    con.close()


# --------------------------------------------------------------------------
# Tracing, the way server.new_run does it, but in a scratch folder
# --------------------------------------------------------------------------
def record(db, sql, scratch, n):
    rd = Path(tempfile.mkdtemp(prefix="run-", dir=scratch))
    work = rd / db.name
    shutil.copyfile(db, work)
    (rd / "query.sql").write_text(sql, encoding="utf-8")
    out = rd / "trace.json"
    t = time.time()
    r = subprocess.run([str(server.TRACER), str(work), str(rd / "query.sql"), str(out), str(MAX_STEPS), "500"],
                       cwd=rd, capture_output=True, timeout=300)
    elapsed = time.time() - t
    stderr = r.stderr.decode("utf-8", "replace")
    if not out.exists():
        raise SystemExit(f"tracer failed on {sql!r} (exit {r.returncode}):\n{stderr[-3000:]}")
    body = out.read_text(encoding="utf-8")
    for p in {str(rd.resolve()), str(rd)}:  # no local paths in what gets published
        body, stderr = body.replace(p + "/", ""), stderr.replace(p + "/", "")
    head = json.dumps({"run": f"demo-{n}", "db": db.name, "exit": r.returncode, "stderr": stderr[-6000:],
                       "elapsed": elapsed})
    text = head[:-1] + ',"trace":' + body.rstrip() + "}"
    json.loads(text)
    shutil.rmtree(rd, ignore_errors=True)
    return text


# --------------------------------------------------------------------------
# Tables mode data
# --------------------------------------------------------------------------
def table_rows(db, name):
    """The whole table as api_rows returns it, plus each cell as SQLite's CAST(x AS TEXT) for searching."""
    r = server.api_rows(db, {"table": name, "limit": "1000"})
    con = sqlite3.connect(db.resolve().as_uri() + "?mode=ro", uri=True)
    try:
        t = server.b_table(con, name)
        total = server.one_val(con, f"SELECT count(*) FROM {t['q']}")
        if total > 1000:
            raise SystemExit(f"{name} has {total} rows; the demo stores at most 1000 per table")
        korder = ", ".join(c if t["key"]["kind"] == "rowid" else server.qi(c) for c in t["key"]["cols"]) if t["key"] else ""
        cast = ", ".join(f"CAST({server.qi(c)} AS TEXT)" for c in r["columns"]) or "NULL"
        texts = [list(x) for x in con.execute(f"SELECT {cast} FROM {t['q']}" + (f" ORDER BY {korder}" if korder else ""))]
    finally:
        con.close()
    return {"table": r["table"], "q": t["q"], "korder": korder, "columns": r["columns"],
            "qcols": [server.qi(c) for c in r["columns"]], "rows": r["rows"], "keys": r["keys"], "texts": texts}


# --------------------------------------------------------------------------
def build():
    if not server.SQLITE_C.exists():
        raise SystemExit(f"cannot find {server.SQLITE_C}: see Setup in README.md")
    server.build()
    server.load_index()

    if OUT.exists():
        shutil.rmtree(OUT)
    shutil.copytree(ROOT / "web", OUT)
    shutil.copyfile(ROOT / "site" / "static.js", OUT / "static.js")
    (OUT / ".nojekyll").write_text("")
    data = OUT / "data"
    data.mkdir()

    html = (OUT / "index.html").read_text(encoding="utf-8")
    html = html.replace('<script src="core.js"></script>', '<script src="static.js"></script>\n<script src="core.js"></script>', 1)
    desc = ("See inside SQLite: step through one query as it goes through the tokenizer, parser, query planner, "
            "VDBE bytecode, B-tree, pager and VFS of the real sqlite3.c.")
    html = html.replace("</title>", f'</title>\n<meta name="description" content="{desc}">', 1)
    assert 'src="static.js"' in html
    (OUT / "index.html").write_text(html, encoding="utf-8")

    scratch = ROOT / "build" / "site"
    shutil.rmtree(scratch, ignore_errors=True)
    scratch.mkdir(parents=True)
    db = scratch / DB_NAME
    make_demo_db(db)
    shutil.copyfile(db, data / DB_NAME)

    dump(data / "meta.json", {"dbs": [{"id": f"project:{DB_NAME}", "name": DB_NAME, "where": "project",
                                       "size": db.stat().st_size}],
                              "funcs": server.FUNC_LINES, "opcodes": server.OPCODE_LINES,
                              "source_lines": len(server.SRC_LINES), "source": "sqlite3.c"})
    for k in range(0, len(server.SRC_LINES), SRC_CHUNK):
        dump(data / "src" / f"{k // SRC_CHUNK}.json", server.SRC_LINES[k:k + SRC_CHUNK])

    examples = server.make_examples(db)
    dump(data / "examples.json", examples)

    tables = server.api_tables(db)
    tables["backup"] = None
    for t in tables["tables"]:
        t["editable"] = False  # the online demo is read-only
    dump(data / "tables.json", tables)

    queries = [it["sql"] for g in examples["groups"] for it in g["items"]]
    names = {}
    for i, t in enumerate(tables["tables"]):
        if t.get("error"):
            continue
        rows = table_rows(db, t["name"])
        dump(data / "rows" / f"{i}.json", rows)
        names[t["name"]] = f"{i}.json"
        queries.append(server.api_rows(db, {"table": t["name"], "limit": str(ROWS_LIMIT)})["sql"])
    dump(data / "rows" / "index.json", names)

    index = {}
    for n, sql in enumerate(dict.fromkeys(queries)):
        t = time.time()
        text = record(db, sql, scratch, n)
        (data / "traces").mkdir(exist_ok=True)
        (data / "traces" / f"{n}.json").write_text(text, encoding="utf-8")
        index[norm_sql(sql)] = f"{n}.json"
        print(f"  traced {norm_sql(sql)[:70]!r}: {len(text) / 1024:.0f} KB in {time.time() - t:.1f}s", flush=True)
    dump(data / "traces" / "index.json", index)
    shutil.rmtree(scratch, ignore_errors=True)

    # Nothing local may leak into the published files.
    leaks = [str(ROOT), str(Path.home())]
    for f in OUT.rglob("*"):
        if f.is_file() and f.suffix in (".json", ".html", ".js", ".css"):
            s = f.read_text(encoding="utf-8", errors="replace")
            for leak in leaks:
                if leak in s:
                    raise SystemExit(f"{f} contains the local path {leak}")
    size = sum(f.stat().st_size for f in OUT.rglob("*") if f.is_file())
    print(f"built {OUT}: {len(index)} traces, {sum(1 for _ in OUT.rglob('*'))} files, {size / 1048576:.1f} MB")


def publish():
    url = subprocess.run(["git", "-C", str(ROOT), "remote", "get-url", "origin"], capture_output=True, text=True,
                         check=True).stdout.strip()
    sha = subprocess.run(["git", "-C", str(ROOT), "rev-parse", "--short", "HEAD"], capture_output=True, text=True,
                         check=True).stdout.strip()
    git = ["git", "-C", str(OUT)]
    subprocess.run([*git, "init", "-q", "-b", "gh-pages"], check=True)
    subprocess.run([*git, "add", "-A"], check=True)
    subprocess.run([*git, "commit", "-q", "-m", f"Build the online demo from {sha}"], check=True)
    subprocess.run([*git, "push", "-f", url, "gh-pages"], check=True)
    shutil.rmtree(OUT / ".git")
    print(f"pushed _site/ to the gh-pages branch of {url}")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--publish", action="store_true", help="push _site/ to the gh-pages branch of origin")
    args = ap.parse_args()
    build()
    if args.publish:
        publish()


if __name__ == "__main__":
    main()
