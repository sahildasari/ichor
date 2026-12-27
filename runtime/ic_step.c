/*
 * ic_step.c -- see ic_step.h. Linked only into programs built for `ichor replay` with `--trace` or `--step`.
 *
 * The trace is a ring of the last lines. A line for a call is a few words, because a program may make a hundred
 * million of them; its text is made when it is printed. The report may be printed by a signal handler (stack
 * overflow, Ctrl-C), so it allocates nothing and does not use stdio.
 *
 * With tasks, each has its own steps, frames and lines (ic_track). The order of the events that the recording has is the
 * same in every replay, but not what else the other tasks have done by then. So of a task that did not end the program
 * only the steps up to its last event are certain: ic_offered.
 *
 * For `--step` src/step.ts runs the program once for each command. ICHOR_STEP says what for, as `KIND TASK STOP FRAME`; all but
 * the first are about one task, and the others go on as they like:
 *   end               run to the end, and say how many steps there were in each task
 *   show T N K        stop before step N and describe the variables of frame K (0 is the innermost, 1 its caller, ..),
 *                     or the value of the place in ICHOR_PLACE
 *   next T N K        the same at the next step after N in frame K of step N, or in its caller if it ends first
 *   where T N 0       stop before step N and list the calls
 *   output T N 0      stop before step N, when all has been printed that comes before the next event of the task
 *   last T N K DEPTH BORN FROM SLOT
 *                     run to step N and say in which step the place in ICHOR_PLACE last changed. Its variable is the one with that slot in
 *                     frame K, which was called after BORN steps and has DEPTH callers. Changes before step FROM are not seen.
 *   check, dump T N, all T N    only for tests/step.mjs: see ic_step_stop
 * The answer goes to file descriptor 3.
 */
#define _GNU_SOURCE
#include "ic_step.h"
#include "ic_map.h"
#include "ic_rt.h"

#include <signal.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <unistd.h>

#define IC_STEP_TEXT 60       /* characters shown of a text */
#define IC_STEP_INDENT 24     /* levels of calls that are indented */
#define IC_STEP_STACK (56u << 20) /* with the 8 MB more for an answer at most 64, above which AddressSanitizer warns */

struct ic_step_line {
  uint64_t step, depth;
  const char *name; /* of the function; NULL for an answer of the host */
  const ic_site *at; /* where it was called, or NULL */
  char *text;       /* the answer, made by malloc */
};

ic_track ic_main_track = {0};
_Thread_local ic_track *ic_my_track = &ic_main_track;
static ic_track *ic_newest = &ic_main_track; /* changed only by the task with the turn */
static ic_track *_Atomic ic_ender = NULL;    /* the task that ended the program */
static bool ic_all_wait = false;             /* and the others stood still */

static uint64_t ic_lines_max = 0;
static size_t ic_stack_size = 0; /* of main and of each task */
static char ic_ending[512];
static atomic_flag ic_reported = ATOMIC_FLAG_INIT;

/* Only one thread may say how the run ended. */
static bool ic_step_claim(void) { return !atomic_flag_test_and_set(&ic_reported); }

/* ------------------------------------------------------------------ texts */

/* A buffer. When it is full it is written to `fd`, or takes no more if that is 0. */
typedef struct ic_step_buf {
  char *p;
  size_t len, cap;
  int fd;
  size_t gone; /* bytes that were written */
} ic_step_buf;

static void ic_flush(ic_step_buf *b) {
  for (size_t at = 0; at < b->len;) {
    ssize_t k = write(b->fd, b->p + at, b->len - at);
    if (k <= 0) break;
    at += (size_t)k;
  }
  b->gone += b->len;
  b->len = 0;
}

static void ic_put_bytes(ic_step_buf *b, const char *s, size_t n) {
  while (n > b->cap - b->len) {
    size_t part = b->cap - b->len;
    memcpy(b->p + b->len, s, part);
    b->len += part;
    if (b->fd == 0) return;
    ic_flush(b);
    s += part;
    n -= part;
  }
  memcpy(b->p + b->len, s, n);
  b->len += n;
}

static void ic_put(ic_step_buf *b, const char *s) { ic_put_bytes(b, s, strlen(s)); }

static void ic_put_num(ic_step_buf *b, uint64_t v, size_t width) {
  char d[24];
  size_t n = 0;
  do d[sizeof d - ++n] = (char)('0' + v % 10);
  while ((v /= 10) != 0);
  for (; width > n; width--) ic_put(b, " ");
  ic_put_bytes(b, d + sizeof d - n, n);
}

static void ic_put_hex(ic_step_buf *b, uint8_t c) {
  static const char digits[] = "0123456789abcdef";
  if (c >= 16) ic_put_bytes(b, &digits[c >> 4], 1);
  ic_put_bytes(b, &digits[c & 15], 1);
}

/* The first `most` characters of a text. It is valid UTF-8, and is cut between two characters. A character that could
 * end the line or control a terminal is written as an escape. */
static void ic_put_text(ic_step_buf *b, const uint8_t *s, uint64_t len, uint64_t most) {
  uint64_t i = 0;
  for (uint64_t shown = 0; i < len && shown < most; shown++) {
    uint8_t c = s[i];
    uint64_t n = c < 0x80 ? 1 : c < 0xe0 ? 2 : c < 0xf0 ? 3 : 4;
    if (n > len - i) n = len - i;
    if (c == '\n') ic_put(b, "\\n");
    else if (c == '\t') ic_put(b, "\\t");
    else if (c == '\r') ic_put(b, "\\r");
    else if (c == '"' || c == '\\') ic_put(b, "\\"), ic_put_bytes(b, (const char *)&c, 1);
    else if (c < 0x20 || c == 0x7f || (c == 0xc2 && n == 2 && s[i + 1] < 0xa0)) {
      ic_put(b, "\\u{");
      ic_put_hex(b, s[i + n - 1]);
      ic_put(b, "}");
    }
    else ic_put_bytes(b, (const char *)s + i, (size_t)n);
    i += n;
  }
  if (i < len) ic_put(b, "..");
}

/* ------------------------------------------------------------------ values */

/* What is shown of a value: how much of it, and how deep. */
typedef struct ic_show {
  ic_step_buf *b;
  size_t from;    /* what the buffer had taken before the value */
  size_t most;    /* after so many bytes nothing more is begun */
  uint64_t text;  /* characters of a text */
  uint32_t deep;  /* levels */
} ic_show;

static bool ic_is_busy(const void *at, size_t size) {
  uintptr_t p = (uintptr_t)at;
  for (const ic_busy *b = ic_me->busy; b; b = b->outer) {
    if (b->shared && ic_me->running == 0) continue;
    uintptr_t from = (uintptr_t)b->at;
    if (p >= from && p + size <= from + b->size) return true;
  }
  return false;
}

static bool ic_show_more(const ic_show *s) { return s->b->gone + s->b->len - s->from < s->most; }

static void ic_put_count(ic_step_buf *b, uint64_t n) {
  ic_put(b, " (");
  ic_put_num(b, n, 0);
  ic_put(b, ")");
}

static void ic_put_value(const ic_show *s, const ic_type *t, const void *at, unsigned level);

/* The members between brackets. `all`: may any be shown? */
static void ic_put_members(const ic_show *s, const ic_member *m, uint32_t count, bool names, const uint8_t *at, bool all,
                           unsigned level) {
  for (uint32_t i = 0; i < count; i++) {
    if (i > 0) ic_put(s->b, ", ");
    if (!all || (i > 0 && !ic_show_more(s))) {
      ic_put(s->b, "..");
      return;
    }
    if (names) ic_put(s->b, m[i].name), ic_put(s->b, ": ");
    ic_put_value(s, m[i].type, at + m[i].at, level);
  }
}

static void ic_put_named(const ic_show *s, const char *name, uint32_t shape, const ic_member *m, uint32_t count,
                         const uint8_t *at, bool all, unsigned level) {
  ic_put(s->b, name);
  if (shape == IC_SHAPE_UNIT || count == 0) return;
  ic_put(s->b, shape == IC_SHAPE_TUPLE ? "(" : " { ");
  ic_put_members(s, m, count, shape == IC_SHAPE_STRUCT, at, all, level);
  ic_put(s->b, shape == IC_SHAPE_TUPLE ? ")" : " }");
}

static int64_t ic_int_at(const void *at, size_t size) {
  switch (size) {
    case 1: return *(const int8_t *)at;
    case 2: return *(const int16_t *)at;
    case 4: return *(const int32_t *)at;
    default: return *(const int64_t *)at;
  }
}

static uint64_t ic_uint_at(const void *at, size_t size) {
  switch (size) {
    case 1: return *(const uint8_t *)at;
    case 2: return *(const uint16_t *)at;
    case 4: return *(const uint32_t *)at;
    default: return *(const uint64_t *)at;
  }
}

static uint64_t ic_utf8(uint32_t c, uint8_t out[4]) {
  if (c < 0x80) return out[0] = (uint8_t)c, 1;
  if (c < 0x800) return out[0] = (uint8_t)(0xc0 | c >> 6), out[1] = (uint8_t)(0x80 | (c & 63)), 2;
  if (c < 0x10000) {
    out[0] = (uint8_t)(0xe0 | c >> 12), out[1] = (uint8_t)(0x80 | (c >> 6 & 63)), out[2] = (uint8_t)(0x80 | (c & 63));
    return 3;
  }
  out[0] = (uint8_t)(0xf0 | c >> 18), out[1] = (uint8_t)(0x80 | (c >> 12 & 63));
  out[2] = (uint8_t)(0x80 | (c >> 6 & 63)), out[3] = (uint8_t)(0x80 | (c & 63));
  return 4;
}

/* A value of the program. No code of the program runs, a hand-written `Show` neither. */
static void ic_put_value(const ic_show *s, const ic_type *t, const void *at, unsigned level) {
  ic_step_buf *b = s->b;
  if (ic_is_busy(at, t->size)) {
    ic_put(b, "<in use>");
    return;
  }
  bool all = level < s->deep && ic_show_more(s);
  switch (t->kind) {
    case IC_KIND_OPAQUE:
      ic_put(b, "<");
      ic_put(b, t->name);
      ic_put(b, ">");
      return;
    case IC_KIND_INT: {
      int64_t v = ic_int_at(at, t->size);
      if (v < 0) ic_put(b, "-");
      ic_put_num(b, v < 0 ? 0 - (uint64_t)v : (uint64_t)v, 0);
      return;
    }
    case IC_KIND_UINT: ic_put_num(b, ic_uint_at(at, t->size), 0); return;
    case IC_KIND_FLOAT: {
      ic_str text = {0, 0, 0};
      if (t->size == sizeof(float)) ic_show_f32(&text, *(const float *)at);
      else ic_show_f64(&text, *(const double *)at);
      ic_put_bytes(b, (const char *)text.ptr, (size_t)text.len);
      ic_str_drop(&text);
      return;
    }
    case IC_KIND_BOOL: ic_put(b, *(const bool *)at ? "true" : "false"); return;
    case IC_KIND_CHAR: {
      uint8_t bytes[4];
      uint32_t c = *(const uint32_t *)at;
      ic_put(b, c == '\'' ? "'\\" : "'");
      ic_put_text(b, bytes, ic_utf8(c, bytes), 1);
      ic_put(b, "'");
      return;
    }
    case IC_KIND_STR: {
      const ic_str *v = at;
      ic_put(b, "\"");
      ic_put_text(b, v->ptr, v->len, s->text);
      ic_put(b, "\"");
      return;
    }
    case IC_KIND_UNIT: ic_put(b, "()"); return;
    case IC_KIND_BOX:
      if (!all) ic_put(b, "..");
      else ic_put_value(s, t->a, *(ic_box const *)at, level + 1);
      return;
    case IC_KIND_LIST: {
      const ic_list *v = at;
      uint64_t i = 0;
      ic_put(b, "[");
      for (; i < v->len && all && ic_show_more(s); i++) {
        if (i > 0) ic_put(b, ", ");
        ic_put_value(s, t->a, (const uint8_t *)v->ptr + i * t->a->size, level + 1);
      }
      if (i < v->len) ic_put(b, i > 0 ? ", ..]" : "..]"), ic_put_count(b, v->len);
      else ic_put(b, "]");
      return;
    }
    case IC_KIND_MAP:
    case IC_KIND_SET: {
      const ic_map *m = *(ic_map *const *)at;
      uint64_t i = 0, len = ic_map_len(m);
      size_t cursor = 0;
      void *k, *v;
      ic_put(b, "{");
      for (; i < len && all && ic_show_more(s) && ic_map_next(m, &cursor, &k, &v); i++) {
        if (i > 0) ic_put(b, ", ");
        ic_put_value(s, t->a, k, level + 1);
        if (t->kind == IC_KIND_MAP) ic_put(b, ": "), ic_put_value(s, t->b, v, level + 1);
      }
      if (i < len) ic_put(b, i > 0 ? ", ..}" : "..}"), ic_put_count(b, len);
      else ic_put(b, "}");
      return;
    }
    case IC_KIND_TUPLE:
      ic_put(b, "(");
      ic_put_members(s, t->members, t->count, false, at, all, level + 1);
      ic_put(b, t->count == 1 ? ",)" : ")");
      return;
    case IC_KIND_STRUCT:
      ic_put_named(s, t->name, IC_SHAPE_STRUCT, t->members, t->count, at, all, level + 1);
      return;
    case IC_KIND_ENUM: {
      uint32_t tag = *(const uint32_t *)at;
      if (tag >= t->count) {
        ic_put(b, "<?>");
        return;
      }
      const ic_variant *v = &t->variants[tag];
      ic_put_named(s, v->name, v->shape, v->members, v->count, at, all, level + 1);
      return;
    }
  }
}

/* ------------------------------------------------------------------ places */

/* Has the value of the variable been moved away? */
static bool ic_is_moved(const ic_frame *f, const ic_var *v) { return v->live >= 0 && !*(const bool *)f->slots[v->live]; }

/* Is the key at `at` the one written as `want`: `i-12`, `s` and its bytes in hexadecimal, `c` and a code, `b1`? */
static bool ic_is_key(const ic_type *t, const void *at, const char *want) {
  const char *p = want + 1;
  switch (t->kind) {
    case IC_KIND_INT: return *want == 'i' && (*p == '-' || strtoull(p, NULL, 10) <= INT64_MAX) && strtoll(p, NULL, 10) == ic_int_at(at, t->size);
    case IC_KIND_UINT: return *want == 'i' && *p != '-' && strtoull(p, NULL, 10) == ic_uint_at(at, t->size);
    case IC_KIND_BOOL: return *want == 'b' && (*p == '1') == *(const bool *)at;
    case IC_KIND_CHAR: return *want == 'c' && strtoul(p, NULL, 10) == *(const uint32_t *)at;
    case IC_KIND_STR: {
      const ic_str *v = at;
      if (*want != 's' || strlen(p) != 2 * v->len) return false;
      for (uint64_t i = 0; i < v->len; i++) {
        const char byte[3] = {p[2 * i], p[2 * i + 1], 0};
        if (strtoul(byte, NULL, 16) != v->ptr[i]) return false;
      }
      return true;
    }
    default: return false;
  }
}

typedef enum ic_find {
  IC_FIND_VALUE, IC_FIND_MOVED, IC_FIND_BUSY,
  IC_FIND_NO_VARIABLE, IC_FIND_NO_FIELD, IC_FIND_NO_ELEMENT, IC_FIND_NO_KEY, IC_FIND_NO_LIST, IC_FIND_TOO_LONG
} ic_find;
typedef struct ic_found {
  ic_find how;
  const ic_type *type; /* of the value, or of what has no such part */
  const uint8_t *at;
  const char *part;    /* the last part that was looked at */
} ic_found;

/* The value of a place in frame `f`. The place has one part per line: the variable, then `.field` or `[key`, with the key as in
 * ic_is_key. The variable is the one with this slot, or the innermost of the name if `slot` is -1. */
static ic_found ic_find_place(const ic_frame *f, const char *place, int32_t slot) {
  static char part[1024];
  const ic_type *t = NULL;
  const uint8_t *at = NULL;
#define IC_FOUND(how) ((ic_found){how, t, at, part})
  for (const char *p = place; *p;) {
    size_t n = strcspn(p, "\n");
    if (n >= sizeof part) return IC_FOUND(IC_FIND_TOO_LONG);
    memcpy(part, p, n);
    part[n] = 0;
    p += n + (p[n] != 0);
    if (!t) {
      const ic_var *v = NULL;
      for (uint32_t i = 0; f->at && i < f->at->count && !v; i++) {
        const ic_var *w = &f->at->vars[i];
        if (slot >= 0 ? w->at == slot : strcmp(w->name, part) == 0) v = w;
      }
      if (!v) return IC_FOUND(IC_FIND_NO_VARIABLE);
      if (ic_is_moved(f, v)) return IC_FOUND(IC_FIND_MOVED);
      t = v->type;
      at = f->slots[v->at];
      continue;
    }
    while (t->kind == IC_KIND_BOX && !ic_is_busy(at, t->size)) at = *(ic_box const *)at, t = t->a;
    if (ic_is_busy(at, t->size)) return IC_FOUND(IC_FIND_BUSY);
    if (part[0] == '.') {
      const ic_member *all = NULL, *m = NULL;
      uint32_t count = 0;
      if (t->kind == IC_KIND_STRUCT || t->kind == IC_KIND_TUPLE) all = t->members, count = t->count;
      if (t->kind == IC_KIND_ENUM && *(const uint32_t *)(const void *)at < t->count) { /* of the variant that it is */
        const ic_variant *v = &t->variants[*(const uint32_t *)(const void *)at];
        all = v->members, count = v->count;
      }
      for (uint32_t i = 0; i < count && !m; i++) {
        if (strcmp(all[i].name, part + 1) == 0) m = &all[i];
      }
      if (!m) return IC_FOUND(IC_FIND_NO_FIELD);
      at += m->at;
      t = m->type;
    } else if (t->kind == IC_KIND_LIST) {
      const ic_list *v = (const ic_list *)(const void *)at;
      uint64_t i = strtoull(part + 2, NULL, 10);
      if (part[1] != 'i' || part[2] == '-' || i >= v->len) return IC_FOUND(IC_FIND_NO_ELEMENT);
      t = t->a;
      at = (const uint8_t *)v->ptr + i * t->size;
    } else if (t->kind == IC_KIND_MAP) {
      const ic_map *m = *(ic_map *const *)(const void *)at;
      size_t cursor = 0;
      void *k, *v;
      const uint8_t *found = NULL;
      while (!found && ic_map_next(m, &cursor, &k, &v)) {
        if (!ic_is_busy(k, t->a->size) && ic_is_key(t->a, k, part + 1)) found = v;
      }
      if (!found) return IC_FOUND(IC_FIND_NO_KEY);
      t = t->b;
      at = found;
    } else return IC_FOUND(IC_FIND_NO_LIST);
  }
  return IC_FOUND(t ? ic_is_busy(at, t->size) ? IC_FIND_BUSY : IC_FIND_VALUE : IC_FIND_NO_VARIABLE);
#undef IC_FOUND
}

/* The value of a place, or an explanation why there is none. */
static void ic_put_place(const ic_show *s, const ic_frame *f, const char *place) {
  ic_step_buf *b = s->b;
  const ic_found x = ic_find_place(f, place, -1);
  const char *before = "", *name = "", *after = "";
  switch (x.how) {
    case IC_FIND_VALUE: ic_put_value(s, x.type, x.at, 0); return;
    case IC_FIND_NO_ELEMENT:
      ic_put(b, "there is no such element: the length is ");
      ic_put_num(b, ((const ic_list *)(const void *)x.at)->len, 0);
      return;
    case IC_FIND_BUSY: before = "<in use>"; break;
    case IC_FIND_MOVED: before = "`", name = x.part, after = "` was moved"; break;
    case IC_FIND_NO_VARIABLE: before = "there is no variable `", name = x.part, after = "` here"; break;
    case IC_FIND_NO_FIELD: before = "there is no field `", name = x.part + 1, after = "`"; break;
    case IC_FIND_NO_KEY: before = "there is no such key"; break;
    case IC_FIND_NO_LIST: before = "only a list or a map has elements"; break;
    case IC_FIND_TOO_LONG: before = "the key is too long"; break;
  }
  ic_put(b, before);
  ic_put(b, name);
  ic_put(b, after);
}

/* A number for a value, to see whether it changes. */
typedef struct ic_sum {
  uint64_t hash;
  bool busy; /* a part of it is being changed, so the number means nothing */
  bool deep; /* parts were left out */
} ic_sum;
#define IC_SUM_DEEP 10000 /* levels; each needs some stack */

static void ic_sum_add(ic_sum *s, uint64_t v) {
  s->hash = (s->hash ^ v) * 0x9e3779b97f4a7c15u;
  s->hash ^= s->hash >> 32;
}

static void ic_sum_bytes(ic_sum *s, const uint8_t *p, uint64_t n) {
  ic_sum_add(s, n);
  for (; n >= 8; p += 8, n -= 8) {
    uint64_t v;
    memcpy(&v, p, 8);
    ic_sum_add(s, v);
  }
  uint64_t v = 0;
  for (; n > 0; n--) v = v << 8 | p[n - 1];
  ic_sum_add(s, v);
}

static void ic_sum_value(ic_sum *s, const ic_type *t, const void *at, unsigned level);

static void ic_sum_members(ic_sum *s, const ic_member *m, uint32_t count, const uint8_t *at, unsigned level) {
  for (uint32_t i = 0; i < count; i++) ic_sum_value(s, m[i].type, at + m[i].at, level);
}

static void ic_sum_value(ic_sum *s, const ic_type *t, const void *at, unsigned level) {
  if (s->busy) return;
  if (ic_is_busy(at, t->size)) {
    s->busy = true;
    return;
  }
  if (level > IC_SUM_DEEP) {
    s->deep = true;
    return;
  }
  level++;
  switch (t->kind) {
    case IC_KIND_UNIT: return;
    case IC_KIND_BOOL: ic_sum_add(s, *(const bool *)at); return;
    case IC_KIND_INT:
    case IC_KIND_UINT:
    case IC_KIND_CHAR: ic_sum_add(s, ic_uint_at(at, t->size)); return;
    case IC_KIND_FLOAT:
    case IC_KIND_OPAQUE: ic_sum_bytes(s, at, t->size); return; /* which function or channel, not what is in it */
    case IC_KIND_STR: ic_sum_bytes(s, ((const ic_str *)at)->ptr, ((const ic_str *)at)->len); return;
    case IC_KIND_BOX: ic_sum_value(s, t->a, *(ic_box const *)at, level); return;
    case IC_KIND_LIST: {
      const ic_list *v = at;
      ic_sum_add(s, v->len);
      for (uint64_t i = 0; i < v->len && !s->busy; i++) ic_sum_value(s, t->a, (const uint8_t *)v->ptr + i * t->a->size, level);
      return;
    }
    case IC_KIND_MAP:
    case IC_KIND_SET: {
      const ic_map *m = *(ic_map *const *)at;
      size_t cursor = 0;
      void *k, *v;
      ic_sum_add(s, ic_map_len(m));
      while (!s->busy && ic_map_next(m, &cursor, &k, &v)) {
        ic_sum_value(s, t->a, k, level);
        if (t->kind == IC_KIND_MAP) ic_sum_value(s, t->b, v, level);
      }
      return;
    }
    case IC_KIND_TUPLE:
    case IC_KIND_STRUCT: ic_sum_members(s, t->members, t->count, at, level); return;
    case IC_KIND_ENUM: {
      uint32_t tag = *(const uint32_t *)at;
      ic_sum_add(s, tag);
      if (tag < t->count) ic_sum_members(s, t->variants[tag].members, t->variants[tag].count, at, level);
      return;
    }
  }
}

/* ------------------------------------------------------------------ stopping at a step */

typedef enum ic_run { IC_RUN_TRACE, IC_RUN_END, IC_RUN_SHOW, IC_RUN_NEXT, IC_RUN_WHERE, IC_RUN_OUTPUT, IC_RUN_LAST, IC_RUN_CHECK, IC_RUN_DUMP, IC_RUN_ALL } ic_run;
static ic_run ic_kind_of_run = IC_RUN_TRACE;
static uint64_t ic_run_task = 0, ic_run_frame = 0, ic_run_steps = 0;
static const char *ic_place = NULL;

static const char *ic_where(const ic_frame *f) { return f->at ? f->at->where : ""; }

/* The variables of a frame, a line for each. */
static void ic_put_vars(ic_show s, const ic_frame *f) {
  for (uint32_t i = 0; f->at && i < f->at->count; i++) {
    const ic_var *v = &f->at->vars[i];
    if (v->name[0] == 0 && ic_kind_of_run != IC_RUN_ALL) continue;
    ic_put(s.b, "  ");
    ic_put(s.b, v->name);
    ic_put(s.b, " = ");
    s.from = s.b->gone + s.b->len;
    if (ic_is_moved(f, v)) ic_put(s.b, "<moved>");
    else ic_put_value(&s, v->type, f->slots[v->at], 0);
    ic_put(s.b, "\n");
  }
}

/* `name:slot` of each variable, on one line, also of those that are hidden. */
static void ic_put_slots(ic_step_buf *b, const ic_frame *f) {
  for (uint32_t i = 0; f->at && i < f->at->count; i++) {
    if (i > 0) ic_put(b, " ");
    ic_put(b, f->at->vars[i].name);
    ic_put(b, ":");
    ic_put_num(b, (uint64_t)f->at->vars[i].at, 0);
  }
}

static void ic_put_calls(ic_step_buf *b) {
  uint64_t count = ic_me->top->depth + 1;
  uint64_t k = 0;
  for (const ic_frame *f = ic_me->top; f; f = f->caller, k++) {
    if (count > 60 && k == 40) {
      ic_put(b, "  .. ");
      ic_put_num(b, count - 50, 0);
      ic_put(b, " more calls\n");
    }
    if (count > 60 && k >= 40 && k < count - 10) continue;
    ic_put(b, "  ");
    ic_put(b, f->name);
    ic_put(b, " at ");
    ic_put(b, ic_where(f));
    ic_put(b, "\n");
  }
}

/* What `last` looks for, and what it knows. */
static struct {
  uint64_t depth, born, from;
  int32_t slot;
  bool seen;        /* is there an earlier look to compare with? */
  bool deep;        /* a value was nested too deeply to look at all of it */
  ic_find was, now; /* before the last change, and since */
  uint64_t hash;
  uint64_t step;    /* the last change was in this step */
} ic_last;

/* Has the place changed since the last look? Then the step that the top function is in did it: that is still the one
 * before when a step begins, and the last one when a function ends. */
static void ic_look(void) {
  ic_found x = ic_find_place(ic_me->watch, ic_place, ic_last.slot);
  ic_sum sum = {1469598103934665603u, false, false};
  if (x.how == IC_FIND_VALUE) ic_sum_value(&sum, x.type, x.at, 0);
  if (x.how == IC_FIND_BUSY || sum.busy) return;
  if (sum.deep) ic_last.deep = true;
  if (x.how > IC_FIND_BUSY) x.how = IC_FIND_NO_VARIABLE; /* why it is not there does not matter */
  if (x.how != IC_FIND_VALUE) sum.hash = 0;
  if (ic_last.seen && x.how == ic_last.now && sum.hash == ic_last.hash) return;
  if (ic_last.seen) {
    const ic_frame *f = ic_me->top;
    while (f->step == 0 && f->caller) f = f->caller;
    ic_last.step = f->step;
    ic_last.was = ic_last.now;
  }
  ic_last.seen = true;
  ic_last.now = x.how;
  ic_last.hash = sum.hash;
}

void ic_step_left(const ic_frame *f) {
  ic_track *me = ic_me;
  if (ic_kind_of_run == IC_RUN_LAST) {
    if (f == me->watch) me->watch = NULL, me->stop = 0, ic_last.seen = false, ic_last.step = 0;
    else if (ic_last.seen) ic_look();
  } else if (f == me->watch) me->watch = f->caller;
}

static char ic_answer_space[1 << 16];

/* The program may be ending in another task at this moment. */
static void ic_step_take_over(void) {
  while (!ic_step_claim()) pause();
}

/* At step N of `last`. */
static _Noreturn void ic_say_last(void) {
  ic_step_take_over();
  ic_step_buf b = {ic_answer_space, 0, sizeof ic_answer_space, 3, 0};
  ic_found x = ic_find_place(ic_me->watch, ic_place, ic_last.slot);
  ic_sum sum = {0, false, false};
  if (x.how == IC_FIND_VALUE) ic_sum_value(&sum, x.type, x.at, 0);
  ic_put(&b, "last ");
  ic_put_num(&b, ic_last.step, 0);
  if (x.how == IC_FIND_BUSY || sum.busy) ic_put(&b, " busy");
  else if (ic_last.deep) ic_put(&b, " deep");
  else if (x.how == IC_FIND_MOVED) ic_put(&b, " moved");
  else if (x.how != IC_FIND_VALUE) ic_put(&b, " gone");
  else ic_put(&b, ic_last.was == IC_FIND_VALUE ? " changed" : " got");
  ic_put(&b, "\n");
  if (x.how != IC_FIND_VALUE) ic_put_place(&(ic_show){&b, b.len, 1 << 20, 1 << 20, UINT32_MAX}, ic_me->watch, ic_place), ic_put(&b, "\n");
  ic_flush(&b);
  _exit(0);
}

/* `check`: at many steps of every task all variables of the frames, only for the sanitizers to watch. */
static void ic_check(ic_track *me) {
  char space[1 << 14];
  ic_step_buf b = {space, 0, sizeof space, 0, 0};
  uint64_t k = 0;
  for (const ic_frame *f = me->top; f; f = f->caller, k++) {
    if (k >= 20 && f->depth >= 5) continue;
    b.len = 0;
    ic_put_vars((ic_show){&b, 0, 4000, 200, 200}, f);
  }
  me->stop = me->steps + 1 + me->steps / 2000;
}

void ic_step_stop(void) {
  static bool from_here = false;
  ic_track *me = ic_me;
  if (ic_kind_of_run == IC_RUN_CHECK) {
    ic_check(me);
    return;
  }
  if (ic_kind_of_run == IC_RUN_LAST) {
    ic_look();
    if (me->steps == ic_run_steps) ic_say_last();
    me->stop = me->steps + 1;
    return;
  }
  if (ic_kind_of_run >= IC_RUN_DUMP) {
    /* dump: the variables of the innermost frame in full at each of the first steps. all: those of every frame, also the
     * hidden ones, with their slots. */
    ic_step_buf b = {ic_answer_space, 0, sizeof ic_answer_space, 3, 0};
    ic_put(&b, "step ");
    ic_put_num(&b, me->steps, 0);
    ic_put(&b, " ");
    ic_put(&b, ic_where(me->top));
    ic_put(&b, "\n");
    const ic_show s = {&b, 0, 1 << 20, UINT64_MAX, UINT32_MAX};
    if (ic_kind_of_run == IC_RUN_DUMP) ic_put_vars(s, me->top);
    else for (const ic_frame *f = me->top; f; f = f->caller) {
      const uint64_t of[] = {f->depth, f->born, f->step};
      ic_put(&b, "frame");
      for (size_t i = 0; i < 3; i++) ic_put(&b, " "), ic_put_num(&b, of[i], 0);
      ic_put(&b, "\n");
      ic_put_slots(&b, f);
      ic_put(&b, "\n");
      ic_put_vars(s, f);
    }
    ic_flush(&b);
    static size_t said = 0;
    said += b.gone;
    if (me->steps < ic_run_steps && said < 1 << 24) me->stop = me->steps + 1;
    return;
  }
  if (ic_kind_of_run == IC_RUN_NEXT) {
    if (!from_here) {
      from_here = true;
      me->watch = me->top;
      for (uint64_t k = 0; k < ic_run_frame && me->watch->caller; k++) me->watch = me->watch->caller;
      ic_run_frame = 0;
      me->stop = me->steps + 1;
      return;
    }
    if (me->top != me->watch) {
      me->stop = me->steps + 1;
      return;
    }
  }
  if (ic_kind_of_run == IC_RUN_OUTPUT) ic_order_await();
  ic_step_take_over();
  fflush(stdout);
  const ic_frame *f = me->top;
  for (uint64_t k = 0; k < ic_run_frame && f->caller; k++) f = f->caller;
  /* back: the step before this one in the frame that is shown, or the call that led to it */
  uint64_t back = f->step != 0 ? f->step : f->caller ? f->caller->step : 0;
  ic_step_buf b = {ic_answer_space, 0, sizeof ic_answer_space, 3, 0};
  ic_put(&b, "stop ");
  ic_put_num(&b, me->steps, 0);
  ic_put(&b, " ");
  ic_put_num(&b, back, 0);
  ic_put(&b, " ");
  ic_put_num(&b, me->top->depth, 0);
  ic_put(&b, " ");
  ic_put_num(&b, f->born, 0);
  ic_put(&b, "\n");
  ic_put_slots(&b, f);
  const char *head[] = {f->name, ic_where(f), f->caller ? f->caller->name : "", f->caller ? ic_where(f->caller) : ""};
  for (size_t i = 0; i < 4; i++) ic_put(&b, "\n"), ic_put(&b, head[i]);
  ic_put(&b, "\n");
  if (ic_kind_of_run == IC_RUN_WHERE) ic_put_calls(&b);
  else if (ic_place && *ic_place) {
    ic_put_place(&(ic_show){&b, b.len, 1 << 20, 1 << 20, UINT32_MAX}, f, ic_place);
    ic_put(&b, "\n");
  }
  else ic_put_vars((ic_show){&b, 0, IC_STEP_TEXT, IC_STEP_TEXT, 20}, f);
  ic_flush(&b);
  _exit(0);
}

/* ------------------------------------------------------------------ tasks */

ic_track *ic_step_spawn(uint32_t number) {
  ic_track *me = ic_me, *t = calloc(1, sizeof *t);
  if (!t) ic_panic("out of memory", "runtime");
  t->number = number;
  t->parent = me;
  if (me->top) t->by_name = me->top->name, t->by_at = me->top->at;
  me->running++;
  atomic_store(&ic_newest->next, t);
  ic_newest = t;
  return t;
}

/* The track says now what this run wants of its task. */
static void ic_step_wants(ic_track *t) {
  t->thread = pthread_self();
  t->lines.max = ic_lines_max;
  __atomic_store_n(&t->runs, 1, __ATOMIC_RELEASE);
  if (ic_kind_of_run == IC_RUN_CHECK) t->stop = 1;
  else if (t->number == ic_run_task && ic_kind_of_run >= IC_RUN_SHOW) t->stop = ic_kind_of_run >= IC_RUN_DUMP ? 1 : ic_kind_of_run == IC_RUN_LAST ? 0 : ic_run_steps;
}

void ic_step_task_begins(ic_track *t) {
  static _Thread_local ic_track unknown; /* not replayed, so nobody asks for it */
  ic_my_track = t ? t : &unknown;
  if (t) ic_step_wants(t);
}

void ic_step_task_ends(void) {
  ic_track *me = ic_me;
  __atomic_store_n(&me->runs, 0, __ATOMIC_RELEASE);
  me->ended = true;
  ic_step_line *lines = me->lines.lines;
  me->lines.made = 0;
  me->lines.lines = NULL;
  for (uint64_t i = 0; i < me->lines.cap; i++) free(lines[i].text);
  me->lines.cap = 0;
  free(lines);
}

void ic_step_joined(ic_track *t) {
  ic_track *me = ic_me;
  if (!t) return;
  me->running--;
  atomic_store(&t->join_no, ++me->joins);
}

static void ic_publish(ic_track *t) {
  t->sure = t->steps;
  t->sure_joins = t->joins;
  t->at_name = t->top ? t->top->name : NULL;
  t->at = t->top ? t->top->at : NULL;
}

void ic_step_event(void) { ic_publish(ic_me); }

void ic_step_waits(bool yes) { __atomic_store_n(&ic_me->runs, !yes, __ATOMIC_RELAXED); }

void ic_step_over(uint32_t ender, bool all_wait) {
  ic_track *by = &ic_main_track;
  if (ic_kind_of_run == IC_RUN_OUTPUT) { /* the task that was to stop has no event any more, or holds a lock that others need */
    ic_step_take_over();
    fflush(stdout);
    _exit(0);
  }
  for (ic_track *t = &ic_main_track; t; t = atomic_load(&t->next)) {
    if (t->number == ender) by = t;
    if (all_wait) ic_publish(t);
  }
  while (by->ended) by = by->parent; /* only if all wait */
  if (by == ic_me) ic_publish(by);
  ic_all_wait = all_wait;
  atomic_store(&ic_ender, by);
}

size_t ic_step_task_stack(void) { return ic_stack_size; }

/* The steps of a task that happen in every replay. Call it for all tasks by number. */
static uint64_t ic_offered(ic_track *t) {
  uint64_t join = atomic_load(&t->join_no);
  t->done = join != 0 && (t->parent->done || join <= t->parent->sure_joins);
  return t->done || t == atomic_load(&ic_ender) ? t->steps : t->sure;
}

/* A line for each task: `NUMBER STEPS STATE`, then after tabs the function it is in, where, the one that started it,
 * and where. STATE: `ended`, `ends` for the one that ends the program, or `runs`. */
static void ic_put_tasks(ic_step_buf *b) {
  for (ic_track *t = &ic_main_track; t; t = atomic_load(&t->next)) {
    uint64_t steps = ic_offered(t);
    ic_put_num(b, t->number, 0);
    ic_put(b, " ");
    ic_put_num(b, steps, 0);
    ic_put(b, t->done ? " ended" : t == atomic_load(&ic_ender) ? " ends" : " runs");
    const char *of[] = {t->at_name, t->at ? t->at->where : NULL, t->by_name, t->by_at ? t->by_at->where : NULL};
    for (size_t i = 0; i < 4; i++) ic_put(b, "\t"), ic_put(b, of[i] ? of[i] : "");
    ic_put(b, "\n");
  }
}

/* The program ended, or was interrupted, before the step it was to stop at. */
static void ic_step_say_end(const char *how) {
  if (!ic_step_claim()) return;
  static char space[4096];
  const ic_track *by = atomic_load(&ic_ender);
  ic_step_buf b = {space, 0, sizeof space, 3, 0};
  ic_put(&b, how);
  ic_put(&b, " ");
  ic_put_num(&b, by->number, 0);
  ic_put(&b, " ");
  ic_put_num(&b, by->steps, 0);
  ic_put(&b, "\n");
  if (ic_kind_of_run == IC_RUN_END) ic_put_tasks(&b);
  ic_flush(&b);
}

/* ------------------------------------------------------------------ keeping lines */

static ic_step_line *ic_next_line(ic_ring *r) {
  uint64_t k = r->made % r->max;
  if (k == r->cap) {
    uint64_t cap = r->cap ? r->cap * 2 : 16;
    if (cap > r->max) cap = r->max;
    ic_step_line *more = calloc(cap, sizeof *more);
    if (!more) {
      /* the program matters more than its trace: keep as many as there is room for. As many have been
       * made, so the next one takes the place of the first. */
      if (r->cap == 0) return NULL;
      r->max = r->cap;
      k = 0;
    } else {
      if (r->cap) memcpy(more, r->lines, r->cap * sizeof *more);
      ic_step_line *old = r->lines;
      r->lines = more;
      r->cap = cap;
      free(old);
    }
  }
  ic_step_line *l = &r->lines[k];
  if (l->text) {
    char *old = l->text;
    l->text = NULL;
    free(old);
  }
  return l;
}

void ic_step_enter(const ic_frame *f) {
  ic_track *me = ic_me;
  if (ic_kind_of_run == IC_RUN_LAST) {
    /* (functions without a step, called before the one that is meant, can have the same numbers) */
    if (me->number == ic_run_task && f->depth == ic_last.depth && f->born == ic_last.born) {
      me->watch = me->top;
      me->stop = ic_last.from > me->steps ? ic_last.from : me->steps + 1;
    }
    return;
  }
  if (me->lines.max == 0) return;
  ic_step_line *l = ic_next_line(&me->lines);
  if (!l) return;
  /* its first step has not begun */
  *l = (ic_step_line){me->steps + 1, f->depth, f->name, f->caller ? f->caller->at : NULL, NULL};
  me->lines.made = me->lines.made + 1;
}

void ic_step_answer(const char *name, const uint8_t *key, uint64_t key_len, const char *word, const uint8_t *text,
                    uint64_t text_len) {
  ic_track *me = ic_me;
  if (me->lines.max == 0) return;
  char space[1200];
  ic_step_buf b = {space, 0, sizeof space, 0, 0};
  ic_put(&b, name);
  if (key) {
    ic_put(&b, "(\"");
    ic_put_text(&b, key, key_len, IC_STEP_TEXT);
    ic_put(&b, "\")");
  }
  ic_put(&b, " -> ");
  if (word) ic_put(&b, word);
  if (text || !word) {
    if (word) ic_put(&b, " ");
    ic_put(&b, "\"");
    ic_put_text(&b, text, text_len, IC_STEP_TEXT);
    ic_put(&b, "\"");
  }
  char *kept = malloc(b.len + 1);
  ic_step_line *l = kept ? ic_next_line(&me->lines) : NULL;
  if (!l) {
    free(kept);
    return;
  }
  memcpy(kept, b.p, b.len);
  kept[b.len] = 0;
  *l = (ic_step_line){me->steps, me->top ? me->top->depth + 1 : 0, NULL, NULL, kept};
  me->lines.made = me->lines.made + 1;
}

/* ------------------------------------------------------------------ the end */

void ic_step_ends(const char *what, const uint8_t *text, uint64_t len, const char *loc) {
  ic_step_buf b = {ic_ending, 0, sizeof ic_ending - 1, 0, 0};
  ic_put(&b, what);
  const uint8_t *line_end = len ? memchr(text, '\n', len) : NULL;
  if (len) ic_put_text(&b, text, line_end ? (uint64_t)(line_end - text) : len, IC_STEP_TEXT);
  if (loc) {
    ic_put(&b, ", at ");
    ic_put(&b, loc);
  }
  b.p[b.len] = 0;
}

void ic_step_exits(int32_t code) {
  char what[40];
  snprintf(what, sizeof what, "exit(%d)", (int)code);
  ic_step_ends(what, NULL, 0, NULL);
}

static void ic_put_task(ic_step_buf *b, uint32_t number) {
  if (number == 0) ic_put(b, "main");
  else ic_put(b, "task "), ic_put_num(b, number, 0);
}

static void ic_put_at(ic_step_buf *b, const ic_site *at) {
  if (at) ic_put(b, " ("), ic_put(b, at->where), ic_put(b, ")");
}

/* The other tasks that had not ended, a line for each of the first 20. */
static void ic_put_others(ic_step_buf *b) {
  uint64_t count = 0;
  for (ic_track *t = &ic_main_track; t; t = atomic_load(&t->next)) {
    uint64_t steps = ic_offered(t);
    if (t->done || t == atomic_load(&ic_ender)) continue;
    if (count++ == 0) ic_put(b, ic_all_wait ? "other tasks:\n" : "other tasks, at their last recorded event:\n");
    if (count > 20) continue;
    ic_put(b, "  ");
    ic_put_task(b, t->number);
    ic_put(b, ": ");
    if (steps == 0 && !t->at_name) {
      ic_put(b, "no event since its start");
      if (t->by_name) ic_put(b, " in "), ic_put(b, t->by_name);
      ic_put_at(b, t->by_at);
    } else {
      ic_put(b, "step ");
      ic_put_num(b, steps, 0);
      ic_put(b, ", ");
      ic_put(b, t->at_name ? t->at_name : "at its end");
      ic_put_at(b, t->at);
    }
    ic_put(b, "\n");
  }
  if (count > 20) ic_put(b, "  and "), ic_put_num(b, count - 20, 0), ic_put(b, " more\n");
}

/* The calling thread ends the program, or all others wait. */
void ic_step_report(void) {
  ic_track *nobody = NULL;
  atomic_compare_exchange_strong(&ic_ender, &nobody, ic_me);
  if (ic_kind_of_run != IC_RUN_TRACE) {
    ic_step_say_end("end");
    return;
  }
  ic_track *by = atomic_load(&ic_ender);
  const ic_ring *r = &by->lines;
  uint64_t made = r->made;
  if ((made == 0 && by->number == 0) || !ic_step_claim()) return;
  uint64_t first = made > r->max ? made - r->max : 0;
  /* the outermost of the calls shown is not indented */
  uint64_t least = UINT64_MAX;
  for (uint64_t k = first; k < made; k++) {
    const ic_step_line *l = &r->lines[k % r->max];
    if (l->depth < least) least = l->depth;
  }
  static char space[4096];
  ic_step_buf b = {space, 0, sizeof space, 2, 0};
  ic_put_others(&b);
  if (by->number == 0) ic_put(&b, "trace:\n");
  else {
    ic_put(&b, "trace of ");
    ic_put_task(&b, by->number);
    if (by->by_name) ic_put(&b, ", started in "), ic_put(&b, by->by_name);
    ic_put_at(&b, by->by_at);
    ic_put(&b, ":\n");
  }
  if (first > 0) {
    ic_put(&b, "    .. ");
    ic_put_num(&b, first, 0);
    ic_put(&b, first == 1 ? " earlier line\n" : " earlier lines\n");
  }
  for (uint64_t k = first; k < made; k++) {
    const ic_step_line *l = &r->lines[k % r->max];
    ic_put_num(&b, l->step, 6);
    ic_put(&b, "  ");
    uint64_t in = l->depth - least;
    for (uint64_t i = 0; i < (in < IC_STEP_INDENT ? in : IC_STEP_INDENT); i++) ic_put(&b, "  ");
    const char *what = l->name ? l->name : l->text ? l->text : "";
    ic_put(&b, what);
    ic_put_at(&b, l->at);
    ic_put(&b, "\n");
  }
  if (ic_ending[0]) {
    ic_put_num(&b, by->steps, 6);
    ic_put(&b, "  ");
    ic_put(&b, ic_ending);
    ic_put(&b, "\n");
  }
  ic_flush(&b);
}

/* Whichever thread gets the signal, a task that runs should answer, and on its own thread: only there its lines and
 * steps are not being changed. If all wait, the one that got it does. */
static void ic_on_interrupt(int sig) {
  static ic_track *_Atomic chosen = NULL;
  ic_track *me = ic_me;
  if (atomic_load(&ic_ender)) return; /* the program is ending */
  if (atomic_exchange(&chosen, NULL) != me && !__atomic_load_n(&me->runs, __ATOMIC_ACQUIRE)) {
    for (ic_track *t = &ic_main_track; t; t = atomic_load(&t->next)) {
      if (!__atomic_load_n(&t->runs, __ATOMIC_ACQUIRE)) continue;
      atomic_store(&chosen, t);
      if (pthread_kill(t->thread, sig) == 0) return;
      break;
    }
  }
  ic_track *nobody = NULL;
  if (!atomic_compare_exchange_strong(&ic_ender, &nobody, me)) return;
  if (ic_kind_of_run != IC_RUN_TRACE) {
    ic_step_say_end("interrupted");
    _exit(128 + sig);
  }
  ic_step_ends("interrupted", NULL, 0, me->top && me->top->at ? me->top->at->where : NULL);
  ic_step_report();
  signal(sig, SIG_DFL);
  raise(sig);
}

static void ic_raise_stack(rlim_t want) {
  struct rlimit stack;
  if (getrlimit(RLIMIT_STACK, &stack) == 0 && stack.rlim_cur != RLIM_INFINITY && stack.rlim_cur < want) {
    stack.rlim_cur = stack.rlim_max == RLIM_INFINITY || stack.rlim_max > want ? want : stack.rlim_max;
    setrlimit(RLIMIT_STACK, &stack);
  }
}

void ic_step_init(void) {
  const char *step = getenv("ICHOR_STEP"), *lines = getenv("ICHOR_TRACE");
  if (step && *step) {
    static const char *const kinds[] = {"", "end", "show", "next", "where", "output", "last", "check", "dump", "all"};
    size_t n = strcspn(step, " ");
    for (int k = IC_RUN_END; k <= IC_RUN_ALL; k++) {
      if (strlen(kinds[k]) == n && memcmp(kinds[k], step, n) == 0) ic_kind_of_run = (ic_run)k;
    }
    char *rest = (char *)(uintptr_t)step + n;
    ic_run_task = strtoull(rest, &rest, 10);
    ic_run_steps = strtoull(rest, &rest, 10);
    ic_run_frame = strtoull(rest, &rest, 10);
    ic_place = getenv("ICHOR_PLACE");
    ic_last.depth = strtoull(rest, &rest, 10);
    ic_last.born = strtoull(rest, &rest, 10);
    ic_last.from = strtoull(rest, &rest, 10);
    ic_last.slot = (int32_t)strtol(rest, &rest, 10);
  } else {
    ic_lines_max = lines ? strtoull(lines, NULL, 10) : 0;
    if (ic_lines_max == 0) return;
  }
  /* The recorded build may have used less stack for a call. (Where the limit cannot be raised for a
   * running program, a deep recursion ends earlier here than in the recording.) */
  bool stops = ic_kind_of_run != IC_RUN_TRACE && ic_kind_of_run != IC_RUN_END;
  ic_stack_size = stops ? IC_STEP_STACK + (8 << 20) : IC_STEP_STACK; /* the last step before an overflow has to have room for the answer */
  ic_raise_stack(ic_stack_size);
  ic_step_wants(&ic_main_track);
  struct sigaction sa = {0};
  sa.sa_handler = ic_on_interrupt;
  sa.sa_flags = SA_ONSTACK;
  sigemptyset(&sa.sa_mask);
  sigaction(SIGINT, &sa, NULL);
  atexit(ic_step_report);
}
