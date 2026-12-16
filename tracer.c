/*
** tracer.c — run ONE SQL statement and record what every layer of SQLite
** does while it runs, as JSON, for the visual debugger (server.py + web/).
**
** server.py builds this file. It first writes build/sqlite3_traced.c: a copy
** of ../sqlite3.c with hook calls appended to existing lines. No line is
** added or removed, so __LINE__ inside the copy is the line in sqlite3.c.
**
**   usage: tracer DB SQLFILE OUT.json [max_steps] [max_rows]
**
** Phases recorded:
**   open     sqlite3_open_v2()          VFS open + header read
**   schema   sqlite3Init()              read sqlite_schema, parse CREATEs
**   compile  sqlite3_prepare_v2()       tokens, LALR parser trace, AST
**                                       stages, planner trace, bytecode
**   exec     sqlite3_step() loop        one record per VDBE opcode with the
**                                       register / cursor changes it made
**                                       and the B-tree, pager and VFS calls
**                                       made while it ran
**   final    sqlite3_finalize/close
*/
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdarg.h>
#include <unistd.h>
#include <fcntl.h>
#include <sys/time.h>

/* Hooks called from the patched sqlite3 source. */
static void dbg_op(void *pVdbe, int pc);
static void dbg_bt(const char *zFn, int iLine, const char *zFmt, ...);
static void dbg_btc(void *pCur, const char *zFn, int iLine, const char *zFmt, ...);
static void dbg_pg(void *pPager, const char *zFn, int iLine, const char *zFmt, ...);
static int  dbg_pg_begin(void *pPager, unsigned pgno, int iLine);
static void dbg_pg_end(int iEv, int rc, int bMiss);
static const char *dbg_key(void *pUnpacked);

#include "sqlite3_traced.c"

/* ------------------------------------------------------------------ */
/* Growable string                                                     */
/* ------------------------------------------------------------------ */
typedef struct DxBuf { char *z; size_t n, cap; } DxBuf;

static void dx_grow(DxBuf *s, size_t add){
  if( s->n + add + 1 > s->cap ){
    size_t c = s->cap ? s->cap*2 : 256;
    while( c < s->n + add + 1 ) c *= 2;
    s->z = realloc(s->z, c);
    s->cap = c;
  }
}
static void dx_put(DxBuf *s, const char *z, size_t n){
  dx_grow(s, n);
  memcpy(s->z + s->n, z, n);
  s->n += n;
  s->z[s->n] = 0;
}
static void dx_puts(DxBuf *s, const char *z){ dx_put(s, z, strlen(z)); }
static void dx_printf(DxBuf *s, const char *zFmt, ...){
  char buf[512];
  va_list ap;
  int n;
  va_start(ap, zFmt);
  n = vsnprintf(buf, sizeof buf, zFmt, ap);
  va_end(ap);
  if( n<0 ) return;
  if( (size_t)n < sizeof buf ){ dx_put(s, buf, n); return; }
  {
    char *b = malloc(n+1);
    va_start(ap, zFmt);
    vsnprintf(b, n+1, zFmt, ap);
    va_end(ap);
    dx_put(s, b, n);
    free(b);
  }
}
/* Append z (n bytes, or strlen if n<0) as a quoted JSON string. */
static void dx_json(DxBuf *s, const char *z, long n){
  long i;
  if( z==0 ){ dx_puts(s, "null"); return; }
  if( n<0 ) n = (long)strlen(z);
  dx_put(s, "\"", 1);
  for(i=0; i<n; i++){
    unsigned char c = (unsigned char)z[i];
    switch( c ){
      case '"':  dx_put(s, "\\\"", 2); break;
      case '\\': dx_put(s, "\\\\", 2); break;
      case '\n': dx_put(s, "\\n", 2); break;
      case '\r': dx_put(s, "\\r", 2); break;
      case '\t': dx_put(s, "\\t", 2); break;
      default:
        if( c<0x20 || c==0x7f ){
          char b[8];
          snprintf(b, sizeof b, "\\u%04x", c);
          dx_put(s, b, 6);
        }else{
          dx_put(s, (const char*)&c, 1);
        }
    }
  }
  dx_put(s, "\"", 1);
}

static double dx_now(void){
  struct timeval tv;
  gettimeofday(&tv, 0);
  return tv.tv_sec*1000.0 + tv.tv_usec/1000.0;
}

/* ------------------------------------------------------------------ */
/* Value formatting                                                    */
/* ------------------------------------------------------------------ */

/* Read a varint from p[0..n-1]. Returns bytes used or 0 if truncated. */
static int dx_varint(const unsigned char *p, long n, u64 *v){
  u64 x = 0;
  int i;
  for(i=0; i<9; i++){
    if( i>=n ) return 0;
    if( i==8 ){ x = (x<<8) | p[i]; *v = x; return 9; }
    x = (x<<7) | (p[i] & 0x7f);
    if( (p[i] & 0x80)==0 ){ *v = x; return i+1; }
  }
  return 0;
}

static void dx_text(DxBuf *s, const char *z, int n, int max){
  int i, k = n<max ? n : max;
  dx_put(s, "'", 1);
  for(i=0; i<k; i++){
    char c = z[i];
    if( c=='\n' || c=='\r' || c=='\t' ) c = ' ';
    dx_put(s, &c, 1);
  }
  if( n>max ) dx_puts(s, "...");
  dx_put(s, "'", 1);
}

static void dx_hex(DxBuf *s, const unsigned char *a, int n, int max){
  int i, k = n<max ? n : max;
  dx_puts(s, "x'");
  for(i=0; i<k; i++) dx_printf(s, "%02x", a[i]);
  if( n>max ) dx_puts(s, "...");
  dx_puts(s, "'");
}

/*
** Decode a SQLite record. a[0..nLocal-1] is in memory, nTotal is the full
** record size (larger if part of it lives on overflow pages).
** Returns 1 and appends "(v1, v2, ...)" if it decodes cleanly.
*/
static int dx_record(DxBuf *s, const unsigned char *a, long nLocal, long nTotal){
  u64 hdr, t;
  long pos, off;
  int k, first = 1;
  size_t start = s->n;
  if( nLocal<1 ) return 0;
  k = dx_varint(a, nLocal, &hdr);
  if( k==0 || hdr<(u64)k || hdr>(u64)nLocal || hdr>(u64)nTotal ) return 0;
  pos = k;
  off = (long)hdr;
  dx_put(s, "(", 1);
  while( pos<(long)hdr ){
    long sz;
    k = dx_varint(a+pos, (long)hdr-pos, &t);
    if( k==0 ) goto bad;
    pos += k;
    if( t==10 || t==11 ) goto bad;
    if( t>=12 ) sz = (long)((t-12)/2);
    else{
      static const int aSz[] = {0,1,2,3,4,6,8,8,0,0};
      sz = aSz[t];
    }
    if( off+sz>nTotal ) goto bad;
    if( !first ) dx_puts(s, ", ");
    first = 0;
    if( off+sz>nLocal ){
      dx_puts(s, "<overflow>");
    }else if( t==0 ){
      dx_puts(s, "NULL");
    }else if( t>=1 && t<=6 ){
      i64 v = (a[off] & 0x80) ? -1 : 0;
      long j;
      for(j=0; j<sz; j++) v = (i64)(((u64)v<<8) | a[off+j]);
      dx_printf(s, "%lld", (long long)v);
    }else if( t==7 ){
      u64 x = 0; double d;
      long j;
      for(j=0; j<8; j++) x = (x<<8) | a[off+j];
      memcpy(&d, &x, 8);
      dx_printf(s, "%.15g", d);
    }else if( t==8 ){
      dx_puts(s, "0");
    }else if( t==9 ){
      dx_puts(s, "1");
    }else if( t%2==0 ){
      dx_hex(s, a+off, (int)sz, 8);
    }else{
      dx_text(s, (const char*)a+off, (int)sz, 24);
    }
    off += sz;
  }
  if( off!=nTotal ) goto bad;
  dx_put(s, ")", 1);
  return 1;
bad:
  s->n = start;
  if( s->z ) s->z[start] = 0;
  return 0;
}

/* Format a VDBE register. Returns a short type tag. */
static const char *dx_mem(Mem *m, DxBuf *s){
  u16 f = m->flags;
  if( f & MEM_Agg ){
    dx_printf(s, "agg %s()", (m->u.pDef && m->u.pDef->zName) ? m->u.pDef->zName : "");
    return "a";
  }
  if( f & MEM_Null ){ dx_puts(s, "NULL"); return "n"; }
  if( f & MEM_Int ){ dx_printf(s, "%lld", (long long)m->u.i); return "i"; }
  if( f & MEM_IntReal ){ dx_printf(s, "%lld.0", (long long)m->u.i); return "r"; }
  if( f & MEM_Real ){ dx_printf(s, "%.15g", m->u.r); return "r"; }
  if( f & MEM_Str ){ dx_text(s, m->z, m->n, 40); return "s"; }
  if( f & MEM_Blob ){
    if( f & MEM_Zero ){ dx_printf(s, "zeroblob(%d)", m->n + m->u.nZero); return "b"; }
    if( m->n>0 && dx_record(s, (const unsigned char*)m->z, m->n, m->n) ) return "rec";
    dx_hex(s, (const unsigned char*)m->z, m->n, 12);
    return "b";
  }
  return "u";
}

/* ------------------------------------------------------------------ */
/* Recorded events and steps                                           */
/* ------------------------------------------------------------------ */
#define PH_OPEN    0
#define PH_SCHEMA  1
#define PH_COMPILE 2
#define PH_EXEC    3
#define PH_FINAL   4

typedef struct DxEv {
  char l;              /* 'b' btree  'p' pager  'v' vfs  's' sql */
  signed char miss;    /* page fetch: 1 miss, 0 hit, -1 n/a */
  unsigned char ph;    /* PH_* */
  unsigned char tmp;   /* 1 if on a temp/ephemeral file, not the main db */
  int st;              /* step index (exec phase) or -1 */
  int line;            /* sqlite3.c line, 0 if unknown */
  int pg;              /* page number involved, 0 if none */
  int root;            /* root page of the b-tree involved, 0 if none */
  const char *fn;
  char *d;
} DxEv;

typedef struct DxStep {
  int pc, opcode, p1, p2, p3, row;
  unsigned char sub;   /* running inside a trigger sub-program */
  DxBuf r;             /* register changes made by this op (JSON items) */
  DxBuf c;             /* cursor changes made by this op (JSON items) */
} DxStep;

static int g_on = 0;
static int g_ph = PH_OPEN;
static Vdbe *g_stmt = 0;
static BtShared *g_mainBt = 0;
static Pager *g_mainPager = 0;

#define DX_MAX_EV  400000
static DxEv *g_ev = 0;
static int g_nEv = 0, g_capEv = 0, g_evDropped = 0;

static DxStep *g_st = 0;
static int g_nSt = 0, g_capSt = 0;
static int g_maxSt = 20000, g_maxRow = 500, g_trunc = 0;
static long long g_total = 0, g_otherOps = 0, g_phOps[5];
static int g_pgsz = 4096;

#define DX_MAXREG 512
#define DX_MAXCUR 64
static char *g_regSh[DX_MAXREG+1];
static char *g_curSh[DX_MAXCUR];

static int dx_addv(char l, const char *zFn, int iLine, int pg, int root,
                   int tmp, const char *zFmt, va_list ap){
  DxEv *e;
  char buf[480];
  if( !g_on ) return -1;
  if( g_ph==PH_EXEC && g_trunc ) return -1;
  if( g_nEv>=DX_MAX_EV ){ g_evDropped++; return -1; }
  if( g_nEv==g_capEv ){
    g_capEv = g_capEv ? g_capEv*2 : 1024;
    g_ev = realloc(g_ev, g_capEv*sizeof(DxEv));
  }
  vsnprintf(buf, sizeof buf, zFmt, ap);
  e = &g_ev[g_nEv];
  e->l = l;
  e->miss = -1;
  e->ph = (unsigned char)g_ph;
  e->tmp = (unsigned char)tmp;
  e->st = g_ph==PH_EXEC ? g_nSt-1 : -1;
  e->line = iLine;
  e->pg = pg;
  e->root = root;
  e->fn = zFn;
  e->d = strdup(buf);
  return g_nEv++;
}
static int dx_add(char l, const char *zFn, int iLine, int pg, int root,
                  int tmp, const char *zFmt, ...){
  va_list ap;
  int r;
  va_start(ap, zFmt);
  r = dx_addv(l, zFn, iLine, pg, root, tmp, zFmt, ap);
  va_end(ap);
  return r;
}

/* ---- B-tree hooks ---- */
static void dbg_bt(const char *zFn, int iLine, const char *zFmt, ...){
  va_list ap;
  if( !g_on ) return;
  va_start(ap, zFmt);
  dx_addv('b', zFn, iLine, 0, 0, 0, zFmt, ap);
  va_end(ap);
}
static void dbg_btc(void *pv, const char *zFn, int iLine, const char *zFmt, ...){
  BtCursor *c = (BtCursor*)pv;
  va_list ap;
  int pg = 0;
  if( !g_on ) return;
  if( c->eState==CURSOR_VALID && c->pPage ) pg = (int)c->pPage->pgno;
  va_start(ap, zFmt);
  dx_addv('b', zFn, iLine, pg, (int)c->pgnoRoot, c->pBt!=g_mainBt, zFmt, ap);
  va_end(ap);
}
static const char *dbg_key(void *pv){
  static char out[200];
  UnpackedRecord *r = (UnpackedRecord*)pv;
  DxBuf s = {0};
  int i;
  dx_puts(&s, "(");
  for(i=0; r && i<r->nField; i++){
    if( i ) dx_puts(&s, ", ");
    dx_mem(&r->aMem[i], &s);
  }
  dx_puts(&s, ")");
  snprintf(out, sizeof out, "%s", s.z);
  free(s.z);
  return out;
}

/* ---- Pager hooks ---- */
static void dbg_pg(void *pPager, const char *zFn, int iLine, const char *zFmt, ...){
  va_list ap;
  if( !g_on ) return;
  va_start(ap, zFmt);
  dx_addv('p', zFn, iLine, 0, 0, pPager!=(void*)g_mainPager, zFmt, ap);
  va_end(ap);
}
static int dbg_pg_begin(void *pPager, unsigned pgno, int iLine){
  if( !g_on ) return -1;
  return dx_add('p', "sqlite3PagerGet", iLine, (int)pgno, 0,
                pPager!=(void*)g_mainPager, "fetch page %u", pgno);
}
static void dbg_pg_end(int iEv, int rc, int bMiss){
  char buf[200];
  DxEv *e;
  if( iEv<0 || iEv>=g_nEv ) return;
  e = &g_ev[iEv];
  e->miss = bMiss ? 1 : 0;
  if( rc ){
    snprintf(buf, sizeof buf, "fetch page %d failed (rc=%d)", e->pg, rc);
  }else if( bMiss ){
    snprintf(buf, sizeof buf, "page %d is not in the page cache: read it from the file", e->pg);
  }else{
    snprintf(buf, sizeof buf, "page %d found in the page cache (hit, no I/O)", e->pg);
  }
  free(e->d);
  e->d = strdup(buf);
}

/* ---- VDBE hook ---- */
static void dx_cursor(Vdbe *p, int i, DxBuf *s){
  VdbeCursor *pC = p->apCsr[i];
  if( pC==0 ){ dx_puts(s, "null"); return; }
  switch( pC->eCurType ){
    case CURTYPE_BTREE: {
      BtCursor *c = pC->uc.pCursor;
      dx_printf(s, "{\"k\":\"%s\",\"root\":%u,\"eph\":%d",
                pC->isTable ? "table" : "index", (unsigned)pC->pgnoRoot,
                (int)pC->isEphemeral || (c && c->pBt!=g_mainBt));
      if( pC->nullRow ) dx_puts(s, ",\"nullrow\":1");
      if( pC->deferredMoveto ){
        dx_printf(s, ",\"deferred\":%lld", (long long)pC->movetoTarget);
      }
      if( c ){
        dx_printf(s, ",\"st\":%d", c->eState);
        if( c->eState==CURSOR_VALID && c->pPage ){
          MemPage *pg = c->pPage;
          int d;
          dx_printf(s, ",\"pg\":%u,\"cell\":%d,\"n\":%d,\"leaf\":%d,\"path\":[",
                    (unsigned)pg->pgno, c->ix, pg->nCell, pg->leaf);
          for(d=0; d<c->iPage; d++){
            dx_printf(s, "%s[%u,%d]", d ? "," : "",
                      (unsigned)c->apPage[d]->pgno, c->aiIdx[d]);
          }
          dx_printf(s, "%s[%u,%d]]", c->iPage ? "," : "", (unsigned)pg->pgno, c->ix);
          if( c->ix<pg->nCell && pg->nOverflow==0 ){
            u8 *pCell = findCell(pg, c->ix);
            CellInfo info;
            pg->xParseCell(pg, pCell, &info);
            if( pg->intKey ) dx_printf(s, ",\"key\":%lld", (long long)info.nKey);
            if( pg->leaf || !pg->intKey ){
              DxBuf r = {0};
              if( dx_record(&r, info.pPayload, info.nLocal, info.nPayload) ){
                dx_puts(s, ",\"rec\":");
                dx_json(s, r.z, -1);
              }
              free(r.z);
            }
          }
        }
      }
      dx_puts(s, "}");
      break;
    }
    case CURTYPE_SORTER: dx_puts(s, "{\"k\":\"sorter\"}"); break;
    case CURTYPE_PSEUDO: dx_printf(s, "{\"k\":\"pseudo\",\"reg\":%d}", pC->seekResult); break;
    default:             dx_puts(s, "{\"k\":\"vtab\"}"); break;
  }
}

/*
** Compare registers and cursors with the shadow copy. Differences are
** appended to step s (if not NULL) and the shadow is updated.
*/
static void dx_snap(DxStep *s, Vdbe *p, int withRegs){
  int i, nReg, nC;
  if( withRegs && p->aMem ){
    nReg = p->nCursor>0 ? p->nMem - p->nCursor : p->nMem - 1;
    if( nReg>DX_MAXREG ) nReg = DX_MAXREG;
    for(i=1; i<=nReg; i++){
      DxBuf v = {0};
      const char *tag = dx_mem(&p->aMem[i], &v);
      DxBuf key = {0};
      dx_printf(&key, "%s|", tag);
      if( v.z ) dx_puts(&key, v.z);
      if( g_regSh[i]==0 || strcmp(g_regSh[i], key.z)!=0 ){
        free(g_regSh[i]);
        g_regSh[i] = key.z;
        key.z = 0;
        if( s ){
          if( s->r.n ) dx_put(&s->r, ",", 1);
          dx_printf(&s->r, "[%d,\"%s\",", i, tag);
          dx_json(&s->r, v.z ? v.z : "", -1);
          dx_put(&s->r, "]", 1);
        }
      }
      free(key.z);
      free(v.z);
    }
  }
  nC = p->nCursor;
  if( nC>DX_MAXCUR ) nC = DX_MAXCUR;
  for(i=0; i<nC; i++){
    DxBuf d = {0};
    dx_cursor(p, i, &d);
    if( g_curSh[i]==0 || strcmp(g_curSh[i], d.z)!=0 ){
      free(g_curSh[i]);
      g_curSh[i] = strdup(d.z);
      if( s ){
        if( s->c.n ) dx_put(&s->c, ",", 1);
        dx_printf(&s->c, "[%d,%s]", i, d.z);
      }
    }
    free(d.z);
  }
}

static void dbg_op(void *pv, int pc){
  Vdbe *p = (Vdbe*)pv;
  DxStep *s;
  Op *op;
  if( !g_on ) return;
  if( g_ph!=PH_EXEC || p!=g_stmt ){ g_otherOps++; g_phOps[g_ph]++; return; }
  g_total++;
  if( g_trunc ) return;
  dx_snap(g_nSt>0 ? &g_st[g_nSt-1] : 0, p, 1);
  if( g_nSt>=g_maxSt ){ g_trunc = 1; return; }
  if( g_nSt==g_capSt ){
    g_capSt = g_capSt ? g_capSt*2 : 1024;
    g_st = realloc(g_st, g_capSt*sizeof(DxStep));
  }
  s = &g_st[g_nSt++];
  memset(s, 0, sizeof(*s));
  op = &p->aOp[pc];
  s->pc = pc;
  s->opcode = op->opcode;
  s->p1 = op->p1;
  s->p2 = op->p2;
  s->p3 = op->p3;
  s->row = -1;
  s->sub = p->pFrame!=0;
}

/* ---- statement trace: shows internal SQL such as the schema query ---- */
static int dx_trace(unsigned t, void *ctx, void *P, void *X){
  (void)ctx;
  if( t==SQLITE_TRACE_STMT && g_on && P!=(void*)g_stmt ){
    const char *z = (const char*)X;
    dx_add('s', "sqlite3_step", 0, 0, 0, 0, "%s", z ? z : "");
  }
  return 0;
}

/* ------------------------------------------------------------------ */
/* VFS shim: wraps the real "unix" VFS and logs every call             */
/* ------------------------------------------------------------------ */
typedef struct DxFile {
  sqlite3_file base;
  sqlite3_file *pReal;
  int kind;
  char zName[96];
} DxFile;

static sqlite3_vfs *dx_real = 0;
static sqlite3_vfs dx_vfs;

static const char *dx_kind(int k){
  if( k & SQLITE_OPEN_MAIN_DB )        return "main database";
  if( k & SQLITE_OPEN_MAIN_JOURNAL )   return "rollback journal";
  if( k & SQLITE_OPEN_WAL )            return "write-ahead log";
  if( k & SQLITE_OPEN_TEMP_DB )        return "temp database";
  if( k & SQLITE_OPEN_TRANSIENT_DB )   return "transient database (sorter/temp b-tree)";
  if( k & SQLITE_OPEN_TEMP_JOURNAL )   return "temp journal";
  if( k & SQLITE_OPEN_SUBJOURNAL )     return "statement sub-journal";
  if( k & SQLITE_OPEN_SUPER_JOURNAL )  return "super-journal";
  return "file";
}
static const char *dx_lock(int e){
  switch( e ){
    case SQLITE_LOCK_NONE:      return "NONE";
    case SQLITE_LOCK_SHARED:    return "SHARED";
    case SQLITE_LOCK_RESERVED:  return "RESERVED";
    case SQLITE_LOCK_PENDING:   return "PENDING";
    case SQLITE_LOCK_EXCLUSIVE: return "EXCLUSIVE";
  }
  return "?";
}
static void dx_vev(DxFile *p, const char *zFn, int pg, const char *zFmt, ...){
  va_list ap;
  va_start(ap, zFmt);
  dx_addv('v', zFn, 0, pg, 0, p ? !(p->kind & SQLITE_OPEN_MAIN_DB) : 0, zFmt, ap);
  va_end(ap);
}

static int dxClose(sqlite3_file *f){
  DxFile *p = (DxFile*)f;
  int rc = p->pReal->pMethods ? p->pReal->pMethods->xClose(p->pReal) : SQLITE_OK;
  dx_vev(p, "unixClose", 0, "close %s", p->zName);
  return rc;
}
static void dx_where(DxFile *p, int n, sqlite3_int64 off, int *pPg, char *z, int nz, int bWrite){
  *pPg = 0;
  if( (p->kind & SQLITE_OPEN_MAIN_DB) ){
    if( !bWrite && off==0 && n==100 ){
      snprintf(z, nz, "the 100-byte database header");
      return;
    }
    if( !bWrite && off==24 && n==16 ){
      snprintf(z, nz, "bytes 24-39 (file change counter): has another connection changed the file?");
      return;
    }
    if( g_pgsz>0 && n==g_pgsz && off%g_pgsz==0 ){
      *pPg = (int)(off/g_pgsz) + 1;
      snprintf(z, nz, "page %d (%d bytes at offset %lld)", *pPg, n, (long long)off);
      return;
    }
  }
  snprintf(z, nz, "%d bytes at offset %lld", n, (long long)off);
}
static int dxRead(sqlite3_file *f, void *z, int n, sqlite3_int64 off){
  DxFile *p = (DxFile*)f;
  int rc = p->pReal->pMethods->xRead(p->pReal, z, n, off);
  char w[200];
  int pg;
  dx_where(p, n, off, &pg, w, sizeof w, 0);
  dx_vev(p, "unixRead", pg, "read %s from %s%s", w, p->zName,
         rc==SQLITE_IOERR_SHORT_READ ? " (short read: past end of file)" : "");
  return rc;
}
static int dxWrite(sqlite3_file *f, const void *z, int n, sqlite3_int64 off){
  DxFile *p = (DxFile*)f;
  int rc = p->pReal->pMethods->xWrite(p->pReal, z, n, off);
  char w[200];
  int pg;
  dx_where(p, n, off, &pg, w, sizeof w, 1);
  dx_vev(p, "unixWrite", pg, "write %s to %s", w, p->zName);
  return rc;
}
static int dxTruncate(sqlite3_file *f, sqlite3_int64 size){
  DxFile *p = (DxFile*)f;
  dx_vev(p, "unixTruncate", 0, "truncate %s to %lld bytes", p->zName, (long long)size);
  return p->pReal->pMethods->xTruncate(p->pReal, size);
}
static int dxSync(sqlite3_file *f, int flags){
  DxFile *p = (DxFile*)f;
  dx_vev(p, "unixSync", 0, "fsync %s: force it onto the disk", p->zName);
  return p->pReal->pMethods->xSync(p->pReal, flags);
}
static int dxFileSize(sqlite3_file *f, sqlite3_int64 *pSize){
  DxFile *p = (DxFile*)f;
  int rc = p->pReal->pMethods->xFileSize(p->pReal, pSize);
  dx_vev(p, "unixFileSize", 0, "size of %s = %lld bytes", p->zName, (long long)*pSize);
  return rc;
}
static int dxLock(sqlite3_file *f, int e){
  DxFile *p = (DxFile*)f;
  int rc = p->pReal->pMethods->xLock(p->pReal, e);
  dx_vev(p, "unixLock", 0, "acquire %s lock on %s%s", dx_lock(e), p->zName, rc ? " (BUSY)" : "");
  return rc;
}
static int dxUnlock(sqlite3_file *f, int e){
  DxFile *p = (DxFile*)f;
  dx_vev(p, "unixUnlock", 0, "lower lock on %s to %s", p->zName, dx_lock(e));
  return p->pReal->pMethods->xUnlock(p->pReal, e);
}
static int dxCheckReservedLock(sqlite3_file *f, int *pRes){
  DxFile *p = (DxFile*)f;
  int rc = p->pReal->pMethods->xCheckReservedLock(p->pReal, pRes);
  dx_vev(p, "unixCheckReservedLock", 0, "does another process hold a RESERVED lock on %s? %s",
         p->zName, *pRes ? "yes" : "no");
  return rc;
}
static int dxFileControl(sqlite3_file *f, int op, void *pArg){
  return ((DxFile*)f)->pReal->pMethods->xFileControl(((DxFile*)f)->pReal, op, pArg);
}
static int dxSectorSize(sqlite3_file *f){
  return ((DxFile*)f)->pReal->pMethods->xSectorSize(((DxFile*)f)->pReal);
}
static int dxDeviceCharacteristics(sqlite3_file *f){
  return ((DxFile*)f)->pReal->pMethods->xDeviceCharacteristics(((DxFile*)f)->pReal);
}
static int dxShmMap(sqlite3_file *f, int i, int sz, int b, void volatile **pp){
  return ((DxFile*)f)->pReal->pMethods->xShmMap(((DxFile*)f)->pReal, i, sz, b, pp);
}
static int dxShmLock(sqlite3_file *f, int off, int n, int flags){
  return ((DxFile*)f)->pReal->pMethods->xShmLock(((DxFile*)f)->pReal, off, n, flags);
}
static void dxShmBarrier(sqlite3_file *f){
  ((DxFile*)f)->pReal->pMethods->xShmBarrier(((DxFile*)f)->pReal);
}
static int dxShmUnmap(sqlite3_file *f, int del){
  return ((DxFile*)f)->pReal->pMethods->xShmUnmap(((DxFile*)f)->pReal, del);
}
static int dxFetch(sqlite3_file *f, sqlite3_int64 off, int n, void **pp){
  return ((DxFile*)f)->pReal->pMethods->xFetch(((DxFile*)f)->pReal, off, n, pp);
}
static int dxUnfetch(sqlite3_file *f, sqlite3_int64 off, void *pp){
  return ((DxFile*)f)->pReal->pMethods->xUnfetch(((DxFile*)f)->pReal, off, pp);
}

static const sqlite3_io_methods dx_io = {
  3, dxClose, dxRead, dxWrite, dxTruncate, dxSync, dxFileSize, dxLock,
  dxUnlock, dxCheckReservedLock, dxFileControl, dxSectorSize,
  dxDeviceCharacteristics, dxShmMap, dxShmLock, dxShmBarrier, dxShmUnmap,
  dxFetch, dxUnfetch
};

static int dxOpen(sqlite3_vfs *v, const char *zName, sqlite3_file *f, int flags, int *pOut){
  DxFile *p = (DxFile*)f;
  const char *b;
  int rc;
  (void)v;
  memset(p, 0, sizeof(*p));
  p->pReal = (sqlite3_file*)&p[1];
  p->kind = flags & (SQLITE_OPEN_MAIN_DB|SQLITE_OPEN_TEMP_DB|SQLITE_OPEN_TRANSIENT_DB
                    |SQLITE_OPEN_MAIN_JOURNAL|SQLITE_OPEN_TEMP_JOURNAL
                    |SQLITE_OPEN_SUBJOURNAL|SQLITE_OPEN_SUPER_JOURNAL|SQLITE_OPEN_WAL);
  b = zName ? strrchr(zName, '/') : 0;
  snprintf(p->zName, sizeof p->zName, "%s", zName ? (b ? b+1 : zName) : "(nameless temp file)");
  rc = dx_real->xOpen(dx_real, zName, p->pReal, flags, pOut);
  p->base.pMethods = p->pReal->pMethods ? &dx_io : 0;
  dx_vev(p, "unixOpen", 0, "open %s as the %s%s", p->zName, dx_kind(p->kind), rc ? " (failed)" : "");
  return rc;
}
static int dxDelete(sqlite3_vfs *v, const char *z, int sync){
  const char *b = strrchr(z, '/');
  (void)v;
  dx_vev(0, "unixDelete", 0, "delete %s", b ? b+1 : z);
  return dx_real->xDelete(dx_real, z, sync);
}
static int dxAccess(sqlite3_vfs *v, const char *z, int flags, int *pRes){
  const char *b = strrchr(z, '/');
  int rc = dx_real->xAccess(dx_real, z, flags, pRes);
  (void)v;
  dx_vev(0, "unixAccess", 0, "does %s exist%s? %s", b ? b+1 : z,
         flags==SQLITE_ACCESS_EXISTS ? "" : " and is it accessible", *pRes ? "yes" : "no");
  return rc;
}
static int dxFullPathname(sqlite3_vfs *v, const char *z, int n, char *out){
  (void)v; return dx_real->xFullPathname(dx_real, z, n, out);
}
static void *dxDlOpen(sqlite3_vfs *v, const char *z){ (void)v; return dx_real->xDlOpen(dx_real, z); }
static void dxDlError(sqlite3_vfs *v, int n, char *z){ (void)v; dx_real->xDlError(dx_real, n, z); }
static void (*dxDlSym(sqlite3_vfs *v, void *p, const char *z))(void){ (void)v; return dx_real->xDlSym(dx_real, p, z); }
static void dxDlClose(sqlite3_vfs *v, void *p){ (void)v; dx_real->xDlClose(dx_real, p); }
static int dxRandomness(sqlite3_vfs *v, int n, char *z){ (void)v; return dx_real->xRandomness(dx_real, n, z); }
static int dxSleep(sqlite3_vfs *v, int n){ (void)v; return dx_real->xSleep(dx_real, n); }
static int dxCurrentTime(sqlite3_vfs *v, double *p){ (void)v; return dx_real->xCurrentTime(dx_real, p); }
static int dxGetLastError(sqlite3_vfs *v, int n, char *z){ (void)v; return dx_real->xGetLastError(dx_real, n, z); }
static int dxCurrentTimeInt64(sqlite3_vfs *v, sqlite3_int64 *p){ (void)v; return dx_real->xCurrentTimeInt64(dx_real, p); }
static int dxSetSystemCall(sqlite3_vfs *v, const char *z, sqlite3_syscall_ptr f){ (void)v; return dx_real->xSetSystemCall(dx_real, z, f); }
static sqlite3_syscall_ptr dxGetSystemCall(sqlite3_vfs *v, const char *z){ (void)v; return dx_real->xGetSystemCall(dx_real, z); }
static const char *dxNextSystemCall(sqlite3_vfs *v, const char *z){ (void)v; return dx_real->xNextSystemCall(dx_real, z); }

static void dx_install_vfs(void){
  dx_real = sqlite3_vfs_find(0);
  memset(&dx_vfs, 0, sizeof dx_vfs);
  dx_vfs.iVersion = dx_real->iVersion<3 ? dx_real->iVersion : 3;
  dx_vfs.szOsFile = (int)sizeof(DxFile) + dx_real->szOsFile;
  dx_vfs.mxPathname = dx_real->mxPathname;
  dx_vfs.zName = "dx-trace";
  dx_vfs.xOpen = dxOpen;
  dx_vfs.xDelete = dxDelete;
  dx_vfs.xAccess = dxAccess;
  dx_vfs.xFullPathname = dxFullPathname;
  dx_vfs.xDlOpen = dxDlOpen;
  dx_vfs.xDlError = dxDlError;
  dx_vfs.xDlSym = dxDlSym;
  dx_vfs.xDlClose = dxDlClose;
  dx_vfs.xRandomness = dxRandomness;
  dx_vfs.xSleep = dxSleep;
  dx_vfs.xCurrentTime = dxCurrentTime;
  dx_vfs.xGetLastError = dxGetLastError;
  dx_vfs.xCurrentTimeInt64 = dxCurrentTimeInt64;
  dx_vfs.xSetSystemCall = dxSetSystemCall;
  dx_vfs.xGetSystemCall = dxGetSystemCall;
  dx_vfs.xNextSystemCall = dxNextSystemCall;
  sqlite3_vfs_register(&dx_vfs, 1);
}

/* ------------------------------------------------------------------ */
/* Compile-phase helpers                                               */
/* ------------------------------------------------------------------ */
static char *dx_slurp(const char *z, long *pn){
  FILE *f = fopen(z, "rb");
  char *b;
  long n;
  if( !f ){ *pn = 0; return strdup(""); }
  fseek(f, 0, SEEK_END);
  n = ftell(f);
  fseek(f, 0, SEEK_SET);
  b = malloc(n+1);
  n = (long)fread(b, 1, n, f);
  b[n] = 0;
  fclose(f);
  *pn = n;
  return b;
}

/* Prepare zSql with one of SQLite's debug tracers on; return what it printed. */
static char *dx_capture(sqlite3 *db, const char *zSql, int mode, const char *zCap){
  sqlite3_stmt *st = 0;
  int saved, fd;
  long n;
  char *z;
  fflush(stdout);
  saved = dup(1);
  fd = open(zCap, O_RDWR|O_CREAT|O_TRUNC, 0600);
  if( saved<0 || fd<0 ) return strdup("");
  dup2(fd, 1);
  close(fd);
  if( mode==1 ) db->flags |= SQLITE_ParserTrace;
  if( mode==2 ) sqlite3TreeTrace = 0x0014ffff;   /* all stages, pointers as 0 */
  if( mode==3 ) sqlite3WhereTrace = 0x00104fff;  /* planner, pointers as 0 */
  sqlite3_prepare_v2(db, zSql, -1, &st, 0);
  db->flags &= ~SQLITE_ParserTrace;
  sqlite3TreeTrace = 0;
  sqlite3WhereTrace = 0;
  sqlite3_finalize(st);
  fflush(stdout);
  dup2(saved, 1);
  close(saved);
  z = dx_slurp(zCap, &n);
  unlink(zCap);
  if( n>4000000 ){ z[4000000] = 0; }
  return z;
}

static void dx_col(DxBuf *o, sqlite3_stmt *st, int i){
  switch( sqlite3_column_type(st, i) ){
    case SQLITE_NULL: dx_puts(o, "null"); break;
    case SQLITE_BLOB: {
      DxBuf b = {0};
      dx_hex(&b, sqlite3_column_blob(st, i), sqlite3_column_bytes(st, i), 16);
      dx_json(o, b.z, -1);
      free(b.z);
      break;
    }
    default: {
      const char *z = (const char*)sqlite3_column_text(st, i);
      int n = sqlite3_column_bytes(st, i);
      dx_json(o, z, n>2000 ? 2000 : n);
    }
  }
}

static const char *dx_trim(const char *z){
  while( *z==' ' || *z=='\t' || *z=='\n' || *z=='\r' ) z++;
  return z;
}

/* ------------------------------------------------------------------ */
int main(int argc, char **argv){
  const char *zDb, *zSqlFile, *zOut;
  char *zSql, *zCap;
  long nSql;
  DxBuf o = {0};
  sqlite3 *db = 0, *snap = 0;
  sqlite3_stmt *st = 0, *q = 0;
  int rc, i, nPage = 0, first;
  double t0, tOpen = 0, tSchema = 0, tCompile = 0, tExec = 0, tFinal = 0;
  const char *zStmt = 0, *zTail = 0;
  char *zParser = 0, *zTree = 0, *zWhere = 0, *zCompileErr = 0, *zSchemaErr = 0;
  int nRows = 0, stepRc = 0, nChanges = 0;
  char *zExecErr = 0;
  DxBuf rows = {0}, cols = {0};

  if( argc<4 ){
    fprintf(stderr, "usage: %s DB SQLFILE OUT.json [max_steps] [max_rows]\n", argv[0]);
    return 2;
  }
  zDb = argv[1]; zSqlFile = argv[2]; zOut = argv[3];
  if( argc>4 ) g_maxSt = atoi(argv[4]);
  if( argc>5 ) g_maxRow = atoi(argv[5]);
  if( g_maxSt<1 ) g_maxSt = 1;
  zSql = dx_slurp(zSqlFile, &nSql);
  zCap = sqlite3_mprintf("%s.capture", zOut);

  dx_puts(&o, "{\"version\":");
  dx_json(&o, sqlite3_libversion(), -1);
  dx_puts(&o, ",\"source_id\":");
  dx_json(&o, sqlite3_sourceid(), -1);

  /* ---- 1. Untraced snapshot: schema, page owners, header ---------- */
  rc = sqlite3_open_v2(zDb, &snap, SQLITE_OPEN_READONLY, 0);
  dx_puts(&o, ",\"db\":{");
  {
    FILE *f = fopen(zDb, "rb");
    unsigned char hdr[100];
    long fsz = 0;
    size_t got = 0;
    if( f ){
      got = fread(hdr, 1, 100, f);
      fseek(f, 0, SEEK_END);
      fsz = ftell(f);
      fclose(f);
    }
    dx_printf(&o, "\"file_size\":%ld,\"header\":\"", fsz);
    for(i=0; i<(int)got; i++) dx_printf(&o, "%02x", hdr[i]);
    dx_puts(&o, "\"");
  }
  if( rc==SQLITE_OK ){
    static const char *aPragma[] = {
      "page_size", "page_count", "journal_mode", "encoding", "freelist_count",
      "schema_version", "user_version", "auto_vacuum", "cache_size"
    };
    for(i=0; i<(int)(sizeof(aPragma)/sizeof(aPragma[0])); i++){
      char *z = sqlite3_mprintf("PRAGMA %s", aPragma[i]);
      if( sqlite3_prepare_v2(snap, z, -1, &q, 0)==SQLITE_OK && sqlite3_step(q)==SQLITE_ROW ){
        dx_printf(&o, ",\"%s\":", aPragma[i]);
        dx_col(&o, q, 0);
        if( i==0 ) g_pgsz = sqlite3_column_int(q, 0);
        if( i==1 ) nPage = sqlite3_column_int(q, 0);
      }
      sqlite3_finalize(q); q = 0;
      sqlite3_free(z);
    }
  }else{
    dx_puts(&o, ",\"open_error\":");
    dx_json(&o, sqlite3_errmsg(snap), -1);
  }
  dx_puts(&o, "}");

  dx_puts(&o, ",\"schema\":[");
  if( rc==SQLITE_OK && sqlite3_prepare_v2(snap,
        "SELECT type,name,tbl_name,rootpage,sql FROM sqlite_schema ORDER BY rowid",
        -1, &q, 0)==SQLITE_OK ){
    first = 1;
    while( sqlite3_step(q)==SQLITE_ROW ){
      dx_puts(&o, first ? "[" : ",[");
      first = 0;
      for(i=0; i<5; i++){ if( i ) dx_puts(&o, ","); dx_col(&o, q, i); }
      dx_puts(&o, "]");
    }
  }
  sqlite3_finalize(q); q = 0;
  dx_puts(&o, "]");

  dx_puts(&o, ",\"pages\":[");
  if( rc==SQLITE_OK && nPage>0 && nPage<=60000 && sqlite3_prepare_v2(snap,
        "SELECT name,pageno,pagetype,ncell,payload,unused,path FROM dbstat ORDER BY pageno",
        -1, &q, 0)==SQLITE_OK ){
    first = 1;
    while( sqlite3_step(q)==SQLITE_ROW ){
      dx_puts(&o, first ? "[" : ",[");
      first = 0;
      for(i=0; i<7; i++){ if( i ) dx_puts(&o, ","); dx_col(&o, q, i); }
      dx_puts(&o, "]");
    }
  }
  sqlite3_finalize(q); q = 0;
  dx_puts(&o, "]");
  sqlite3_close(snap);
  if( g_pgsz<=0 ) g_pgsz = 4096;

  /* ---- 2. Traced run ---------------------------------------------- */
  dx_install_vfs();
  g_on = 1;

  /* Phase: open */
  g_ph = PH_OPEN;
  t0 = dx_now();
  rc = sqlite3_open_v2(zDb, &db, SQLITE_OPEN_READWRITE, 0);
  if( rc!=SQLITE_OK ){
    sqlite3_close(db);
    db = 0;
    rc = sqlite3_open_v2(zDb, &db, SQLITE_OPEN_READONLY, 0);
  }
  tOpen = dx_now() - t0;
  if( rc==SQLITE_OK ){
    sqlite3_trace_v2(db, SQLITE_TRACE_STMT, dx_trace, 0);
    if( db->aDb[0].pBt ){
      g_mainBt = db->aDb[0].pBt->pBt;
      g_mainPager = sqlite3BtreePager(db->aDb[0].pBt);
    }

    /* Phase: schema */
    g_ph = PH_SCHEMA;
    t0 = dx_now();
    {
      char *zErr = 0;
      sqlite3BtreeEnterAll(db);
      if( sqlite3Init(db, &zErr)!=SQLITE_OK ){
        zSchemaErr = zErr ? strdup(zErr) : strdup("schema load failed");
      }
      sqlite3BtreeLeaveAll(db);
      sqlite3DbFree(db, zErr);
    }
    tSchema = dx_now() - t0;

    /* Phase: compile */
    g_ph = PH_COMPILE;
    t0 = dx_now();
    zTail = zSql;
    for(;;){
      st = 0;
      rc = sqlite3_prepare_v2(db, zTail, -1, &st, &zTail);
      if( rc!=SQLITE_OK || st || zTail==0 || *dx_trim(zTail)==0 ) break;
    }
    if( rc!=SQLITE_OK ){
      zCompileErr = strdup(sqlite3_errmsg(db));
      zStmt = dx_trim(zSql);
      zTail = "";
    }else if( st ){
      zStmt = sqlite3_sql(st);
    }else{
      zCompileErr = strdup("no SQL statement found");
      zStmt = "";
      zTail = "";
    }
    zParser = dx_capture(db, zStmt, 1, zCap);
    zTree   = dx_capture(db, zStmt, 2, zCap);
    zWhere  = dx_capture(db, zStmt, 3, zCap);
    tCompile = dx_now() - t0;
  }else{
    zCompileErr = sqlite3_mprintf("cannot open database: %s", sqlite3_errmsg(db));
    zStmt = dx_trim(zSql);
    zTail = "";
  }

  dx_puts(&o, ",\"sql\":{\"text\":");
  dx_json(&o, zSql, -1);
  dx_puts(&o, ",\"stmt\":");
  dx_json(&o, zStmt ? zStmt : "", -1);
  dx_puts(&o, ",\"rest\":");
  dx_json(&o, zTail ? dx_trim(zTail) : "", -1);
  dx_puts(&o, "}");

  /* Tokens, straight from the tokenizer (sqlite3GetToken). */
  dx_puts(&o, ",\"tokens\":[");
  if( zStmt ){
    const unsigned char *z = (const unsigned char*)zStmt;
    i64 off = 0;
    int n = 0;
    first = 1;
    while( z[off] && n<20000 ){
      int tt = 0;
      i64 len = sqlite3GetToken(z+off, &tt);
      if( len<=0 ) break;
      if( tt!=TK_SPACE && tt!=TK_COMMENT ){
        int nName = (int)(sizeof(yyTokenName)/sizeof(yyTokenName[0]));
        dx_printf(&o, "%s[%lld,%lld,", first ? "" : ",", (long long)off, (long long)len);
        dx_json(&o, (tt>=0 && tt<nName) ? yyTokenName[tt] : "?", -1);
        dx_puts(&o, "]");
        first = 0;
        n++;
      }
      if( tt==TK_ILLEGAL ) break;
      off += len;
    }
  }
  dx_puts(&o, "]");
  dx_puts(&o, ",\"parser\":"); dx_json(&o, zParser ? zParser : "", -1);
  dx_puts(&o, ",\"tree\":");   dx_json(&o, zTree ? zTree : "", -1);
  dx_puts(&o, ",\"where\":");  dx_json(&o, zWhere ? zWhere : "", -1);
  dx_puts(&o, ",\"compile_error\":"); dx_json(&o, zCompileErr, -1);
  dx_puts(&o, ",\"schema_error\":");  dx_json(&o, zSchemaErr, -1);

  /* EXPLAIN QUERY PLAN */
  dx_puts(&o, ",\"eqp\":[");
  if( st && !sqlite3_stmt_isexplain(st) ){
    char *z = sqlite3_mprintf("EXPLAIN QUERY PLAN %s", zStmt);
    first = 1;
    if( sqlite3_prepare_v2(db, z, -1, &q, 0)==SQLITE_OK ){
      while( sqlite3_step(q)==SQLITE_ROW ){
        dx_printf(&o, "%s[%d,%d,", first ? "" : ",",
                  sqlite3_column_int(q, 0), sqlite3_column_int(q, 1));
        dx_col(&o, q, 3);
        dx_puts(&o, "]");
        first = 0;
      }
    }
    sqlite3_finalize(q); q = 0;
    sqlite3_free(z);
  }
  dx_puts(&o, "]");

  /* The bytecode program, read from the prepared statement itself. */
  dx_puts(&o, ",\"program\":");
  if( st ){
    Vdbe *v = (Vdbe*)st;
    int nReg = v->nMem;
    dx_printf(&o, "{\"nOp\":%d,\"nMem\":%d,\"nCursor\":%d,\"explain\":%d,\"ops\":[",
              v->nOp, nReg, v->nCursor, sqlite3_stmt_isexplain(st));
    for(i=0; i<v->nOp; i++){
      Op *op = &v->aOp[i];
      char *zP4 = sqlite3VdbeDisplayP4(db, op);
      char *zCom = sqlite3VdbeDisplayComment(db, op, zP4);
      int fl = sqlite3OpcodeProperty[op->opcode];
      dx_printf(&o, "%s[%d,\"%s\",%d,%d,%d,", i ? "," : "", i,
                sqlite3OpcodeName(op->opcode), op->p1, op->p2, op->p3);
      dx_json(&o, zP4 ? zP4 : "", -1);
      dx_printf(&o, ",%d,", op->p5);
      dx_json(&o, zCom ? zCom : "", -1);
      dx_printf(&o, ",%d]", (fl & (OPFLG_JUMP|OPFLG_JUMP0)) ? 1 : 0);
      sqlite3_free(zP4);
      sqlite3_free(zCom);
    }
    dx_puts(&o, "]}");
  }else{
    dx_puts(&o, "null");
  }

  /* Phase: exec */
  if( st ){
    int nCol = sqlite3_column_count(st);
    for(i=0; i<nCol; i++){
      if( i ) dx_puts(&cols, ",");
      dx_json(&cols, sqlite3_column_name(st, i), -1);
    }
    g_ph = PH_EXEC;
    g_stmt = (Vdbe*)st;
    t0 = dx_now();
    while( (stepRc = sqlite3_step(st))==SQLITE_ROW ){
      if( !g_trunc && g_nSt>0 ) dx_snap(&g_st[g_nSt-1], (Vdbe*)st, 1);
      if( nRows<g_maxRow ){
        if( !g_trunc && g_nSt>0 ) g_st[g_nSt-1].row = nRows;
        if( rows.n ) dx_puts(&rows, ",");
        dx_puts(&rows, "[");
        for(i=0; i<nCol; i++){ if( i ) dx_puts(&rows, ","); dx_col(&rows, st, i); }
        dx_puts(&rows, "]");
      }
      nRows++;
    }
    if( !g_trunc && g_nSt>0 ) dx_snap(&g_st[g_nSt-1], (Vdbe*)st, 0);
    tExec = dx_now() - t0;
    if( stepRc!=SQLITE_DONE ) zExecErr = strdup(sqlite3_errmsg(db));
    nChanges = sqlite3_changes(db);

    g_ph = PH_FINAL;
    t0 = dx_now();
    sqlite3_finalize(st);
    st = 0;
    tFinal = dx_now() - t0;
  }
  g_ph = PH_FINAL;
  sqlite3_close(db);
  g_on = 0;

  /* ---- 3. Write it all out --------------------------------------- */
  dx_puts(&o, ",\"events\":[");
  for(i=0; i<g_nEv; i++){
    DxEv *e = &g_ev[i];
    dx_printf(&o, "%s{\"ph\":%d,\"st\":%d,\"l\":\"%c\",\"fn\":\"%s\",\"ln\":%d,\"pg\":%d,\"root\":%d,\"m\":%d,\"t\":%d,\"d\":",
              i ? "," : "", e->ph, e->st, e->l, e->fn, e->line, e->pg, e->root, e->miss, e->tmp);
    dx_json(&o, e->d, -1);
    dx_puts(&o, "}");
  }
  dx_puts(&o, "]");

  dx_puts(&o, ",\"steps\":[");
  for(i=0; i<g_nSt; i++){
    DxStep *s = &g_st[i];
    dx_printf(&o, "%s{\"pc\":%d,\"op\":\"%s\",\"p1\":%d,\"p2\":%d,\"p3\":%d,\"row\":%d,\"sub\":%d,\"r\":[%s],\"c\":[%s]}",
              i ? "," : "", s->pc, sqlite3OpcodeName(s->opcode), s->p1, s->p2, s->p3,
              s->row, s->sub, s->r.z ? s->r.z : "", s->c.z ? s->c.z : "");
  }
  dx_puts(&o, "]");
  dx_printf(&o, ",\"total_steps\":%lld,\"truncated\":%d,\"max_steps\":%d",
            g_total, g_trunc, g_maxSt);
  dx_printf(&o, ",\"columns\":[%s],\"rows\":[%s],\"nrows\":%d,\"max_rows\":%d",
            cols.z ? cols.z : "", rows.z ? rows.z : "", nRows, g_maxRow);
  dx_printf(&o, ",\"result\":{\"rc\":%d,\"rcname\":", stepRc);
  dx_json(&o, stepRc==SQLITE_DONE ? "SQLITE_DONE" : stepRc==SQLITE_ROW ? "SQLITE_ROW" : sqlite3_errstr(stepRc), -1);
  dx_puts(&o, ",\"err\":");
  dx_json(&o, zExecErr, -1);
  dx_printf(&o, ",\"changes\":%d}", nChanges);
  dx_printf(&o, ",\"other_ops\":%lld,\"schema_ops\":%lld,\"events_dropped\":%d", g_otherOps, g_phOps[PH_SCHEMA], g_evDropped);
  dx_printf(&o, ",\"timing\":{\"open\":%.3f,\"schema\":%.3f,\"compile\":%.3f,\"exec\":%.3f,\"final\":%.3f}",
            tOpen, tSchema, tCompile, tExec, tFinal);
  dx_puts(&o, "}\n");

  {
    FILE *f = fopen(zOut, "wb");
    if( !f ){ fprintf(stderr, "cannot write %s\n", zOut); return 1; }
    fwrite(o.z, 1, o.n, f);
    fclose(f);
  }
  return 0;
}
