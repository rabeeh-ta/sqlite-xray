# SQLite X-Ray

A visual, step-through debugger for the `sqlite3.c` in the folder above. It shows what each layer
(compiler, VDBE, B-tree, pager, VFS) does while your query runs.

**Try it online: https://rabeeh-ta.github.io/sqlite-xray/**. The online demo replays traces that were recorded in
advance on `shop.db`, a small made-up database: the example queries, plus the first page of each table in
Tables mode. It is read-only. To trace any SQL, or to use your own databases, run it on your computer (below).

## Setup

The app traces a real copy of SQLite, so it must sit inside the SQLite **3.55.0** amalgamation folder
(`sqlite3.c` and `sqlite3.h` in the folder above it). The patches match exact lines of that release, so
use 3.55.0.

1. Download `sqlite-amalgamation-3550000.zip` from https://sqlite.org/download.html and unzip it.
2. Clone this repository inside that folder:

       cd sqlite-amalgamation-3550000
       git clone https://github.com/rabeeh-ta/sqlite-xray.git

Any `.db` file you put in the amalgamation folder shows up in the database picker. You can also upload one
from the page.

## Run

    python3 sqlite-xray/server.py          # builds the tracer on first run (~15 s), opens the browser
    python3 sqlite-xray/server.py --no-open --port 8765

Then open http://127.0.0.1:8765/. The server only listens on this computer (127.0.0.1).
It needs Python 3 and a C compiler (`cc`). There are no other dependencies.

## How it works

1. `server.py` copies `../sqlite3.c` to `build/sqlite3_traced.c` and appends hook calls to the ends of
   about 30 existing lines (b-tree, pager and VDBE functions). Line numbers stay identical to your file.
2. `tracer.c` `#include`s that copy, so it can read SQLite's internal structs. It wraps the `unix` VFS to log
   every open, read, write, lock and sync. It compiles with `SQLITE_DEBUG`, `TREETRACE` and `WHERETRACE`.
3. For each query, the database is copied to `runs/<id>/`. The tracer then opens the copy, loads the schema,
   compiles the statement (recording tokens, parser actions, AST passes and planner choices), and runs it.
   At every VDBE instruction it records the register and cursor changes, plus the
   b-tree, page-cache and disk calls that instruction caused.
4. The browser replays that recording. Pausing, stepping backwards and breakpoints all act on the recording
   (a "time-travel" debugger). The query itself has already finished.

In X-Ray mode your `sqlite3.c` and your `.db` files are never modified: writes such as INSERT happen on
the copy only. The one exception is Tables mode with Editing switched on (below).

## Tables mode

The **X-Ray | Tables** switch in the top bar (next to the theme button) opens a table browser for the same
database, in the same style:

- **Left**: the tables and views (with row counts), a filter box, and facts about the file.
- **Centre**: the rows in a grid. Click a heading to sort (ascending, descending, off), search across every
  column, page through 50 to 500 rows at a time. The arrow button next to a foreign-key value opens the row it
  refers to. **Structure** shows the columns (declared type and affinity), indexes, foreign keys and the CREATE
  statement. **X-Ray this query** traces the SELECT behind the current page in X-Ray mode.
- **Right**: the selected row with all its fields, and the rows in other tables that refer to it.

Editing is **off** every time you open the page or change database. Switch it on in the right panel to
double-click a cell and change it, edit a row's fields (including setting NULL), add rows and delete rows
(delete asks for a second click). These changes are written to the database file itself, in a transaction
with `PRAGMA foreign_keys = ON`. Before the first change to a file in a server session, a full copy is saved
in `backups/`. Every change is listed as the SQL that made it. Views, virtual tables and tables without a usable
key are read-only.

Keyboard in Tables mode: ↑/↓ rows, PageUp/PageDown pages, `/` search, Esc clears the selection; in the row
panel ⌘↵ saves and Esc undoes your edits; in a cell Enter saves and Esc cancels.

## Your own database and its example queries

Choose a database in the top bar, or press **Upload** (or drop a file on the page) to bring your own.
The examples in the left sidebar are then written for that database's own schema. `GET /api/examples`
opens the file read-only (`mode=ro&immutable=1`) and picks:

- **Primary-key lookup**: a table with an INTEGER PRIMARY KEY (else `rowid`), using a key that really exists.
- **Index search**: the first column of an index, with a value that is really in the table.
- **Full table scan**: the smallest table (`LIMIT 20` if it is large).
- **Filter + sort**: a numeric column with no index, filtered at its average.
- **Join + aggregate**: a declared foreign key, or a `*_id` column whose name matches another table.
- **Group + count**: a column with only a few distinct values.
- **File & schema**: `PRAGMA page_size`, `PRAGMA page_count`, `sqlite_schema`.
- **INSERT / UPDATE / DELETE**: on the main table, with fresh values for unique columns (run on a copy).

Examples that a schema cannot support (for example, no index) are left out, with a note.

## The online demo (GitHub Pages)

GitHub Pages only serves files, so `tools/build_site.py` does ahead of time what `server.py` does on request.
It makes `shop.db` (made-up customers, products and orders), traces its example queries with the same
instrumented `sqlite3.c`, and writes the traces, the table data and `sqlite3.c` (in chunks) as JSON in `_site/`.
`site/static.js` is added to the page there: it answers the app's `/api/` requests from those files.

    python3 sqlite-xray/tools/build_site.py             # build _site/ (test it with: python3 -m http.server -d sqlite-xray/_site)
    python3 sqlite-xray/tools/build_site.py --publish   # build, then push _site/ to the gh-pages branch

## Files

    server.py        build + HTTP API (trace, upload, example queries, source lines)
    tracer.c         the instrumented runner (writes one JSON trace per run)
    web/             the UI (plain HTML/CSS/JS, no libraries; JetBrains Mono, OFL, in web/fonts)
    site/static.js   online demo only: answers the UI's API requests from recorded files
    tools/           build_site.py, which builds the online demo into _site/
    build/           generated: patched source + tracer binary
    runs/            generated: the 12 most recent runs (copies of the DB + trace JSON)
    uploads/         databases you uploaded
    backups/         a full copy of each database, made just before Tables mode first writes to it

## Layout

- **Top bar**: database picker, Upload, layer legend, the sidebar button, the light/dark theme button and the
  X-Ray | Tables switch.
- **Left sidebar**: the query editor, the example queries for the selected database, and stages seen.
- **Centre sheet**: the current stage, with the 8-stage rail ("In this query") at the bottom. Click a dot to jump.
- **Right rail**: a guide card that explains the current stage (or, in Execute, the current instruction),
  with Back/Next. Below it: the numbers for this run, or in Execute, the C source of the current opcode.

On narrow windows the Execute stage hides the sidebar to make room; the sidebar button brings it back.

Keyboard in X-Ray mode: ←/→ change stage (in Execute: step back / step), `[` `]` change stage anywhere, Space run/pause,
F8 continue to the next breakpoint, Home/End jump to the start or end. Double-click an instruction to run to it.
