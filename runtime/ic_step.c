/*
 * ic_step.c -- see ic_step.h. Linked only into programs built for `ichor replay --trace`.
 *
 * The trace is a ring of the last lines. A line for a call is a few words, because a program may make a hundred
 * million of them; its text is made when it is printed. The report may be printed by a signal handler (stack
 * overflow, Ctrl-C), so it allocates nothing and does not use stdio.
 */
#define _GNU_SOURCE
#include "ic_step.h"
#include "ic_rt.h"

#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <unistd.h>

#define IC_STEP_TEXT 60       /* characters shown of a text */
#define IC_STEP_INDENT 24     /* levels of calls that are indented */
#define IC_STEP_STACK (64u << 20)

typedef struct ic_step_line {
  uint64_t step, depth;
  const char *name; /* of the function; NULL for an answer of the host */
  const char *at;   /* where it was called, or NULL */
  char *text;       /* the answer, made by malloc */
} ic_step_line;

uint64_t ic_steps = 0;
ic_frame *ic_top = NULL;

static ic_step_line *ic_lines = NULL;
static uint64_t ic_lines_cap = 0, ic_lines_max = 0;
static volatile uint64_t ic_lines_made = 0; /* of all lines so far; line k is at k % max */
static char ic_ending[512];
static volatile sig_atomic_t ic_reported = 0;

/* ------------------------------------------------------------------ texts */

/* A buffer that stops taking text when it is full. */
typedef struct ic_step_buf {
  char *p;
  size_t len, cap;
} ic_step_buf;

static void ic_put_bytes(ic_step_buf *b, const char *s, size_t n) {
  if (n > b->cap - b->len) n = b->cap - b->len;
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

/* The first IC_STEP_TEXT characters of a text. It is valid UTF-8, and is cut between two characters. A character that could
 * end the line or control a terminal is written as an escape. */
static void ic_put_text(ic_step_buf *b, const uint8_t *s, uint64_t len) {
  uint64_t i = 0;
  for (unsigned shown = 0; i < len && shown < IC_STEP_TEXT; shown++) {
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

/* ------------------------------------------------------------------ keeping lines */

static ic_step_line *ic_next_line(void) {
  uint64_t k = ic_lines_made % ic_lines_max;
  if (k == ic_lines_cap) {
    uint64_t cap = ic_lines_cap ? ic_lines_cap * 2 : 256;
    if (cap > ic_lines_max) cap = ic_lines_max;
    ic_step_line *more = calloc(cap, sizeof *more);
    if (!more) {
      /* the program matters more than its trace: keep as many as there is room for. As many have been
       * made, so the next one takes the place of the first. */
      if (ic_lines_cap == 0) return NULL;
      ic_lines_max = ic_lines_cap;
      k = 0;
    } else {
      if (ic_lines_cap) memcpy(more, ic_lines, ic_lines_cap * sizeof *more);
      ic_step_line *old = ic_lines;
      ic_lines = more;
      ic_lines_cap = cap;
      free(old);
    }
  }
  ic_step_line *l = &ic_lines[k];
  if (l->text) {
    char *old = l->text;
    l->text = NULL;
    free(old);
  }
  return l;
}

void ic_step_enter(const ic_frame *f) {
  if (ic_lines_max == 0) return;
  ic_step_line *l = ic_next_line();
  if (!l) return;
  /* its first step has not begun */
  *l = (ic_step_line){ic_steps + 1, f->depth, f->name, f->caller ? f->caller->at : NULL, NULL};
  ic_lines_made = ic_lines_made + 1;
}

void ic_step_answer(const char *name, const uint8_t *key, uint64_t key_len, const char *word, const uint8_t *text,
                    uint64_t text_len) {
  if (ic_lines_max == 0) return;
  char space[1200];
  ic_step_buf b = {space, 0, sizeof space};
  ic_put(&b, name);
  if (key) {
    ic_put(&b, "(\"");
    ic_put_text(&b, key, key_len);
    ic_put(&b, "\")");
  }
  ic_put(&b, " -> ");
  if (word) ic_put(&b, word);
  if (text || !word) {
    if (word) ic_put(&b, " ");
    ic_put(&b, "\"");
    ic_put_text(&b, text, text_len);
    ic_put(&b, "\"");
  }
  char *kept = malloc(b.len + 1);
  ic_step_line *l = kept ? ic_next_line() : NULL;
  if (!l) {
    free(kept);
    return;
  }
  memcpy(kept, b.p, b.len);
  kept[b.len] = 0;
  *l = (ic_step_line){ic_steps, ic_top ? ic_top->depth + 1 : 0, NULL, NULL, kept};
  ic_lines_made = ic_lines_made + 1;
}

/* ------------------------------------------------------------------ the end */

void ic_step_ends(const char *what, const uint8_t *text, uint64_t len, const char *loc) {
  ic_step_buf b = {ic_ending, 0, sizeof ic_ending - 1};
  ic_put(&b, what);
  const uint8_t *line_end = len ? memchr(text, '\n', len) : NULL;
  if (len) ic_put_text(&b, text, line_end ? (uint64_t)(line_end - text) : len);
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

static void ic_flush(ic_step_buf *b) {
  for (size_t at = 0; at < b->len;) {
    ssize_t k = write(2, b->p + at, b->len - at);
    if (k <= 0) break;
    at += (size_t)k;
  }
  b->len = 0;
}

void ic_step_report(void) {
  uint64_t made = ic_lines_made;
  if (ic_reported || made == 0) return;
  ic_reported = 1;
  uint64_t first = made > ic_lines_max ? made - ic_lines_max : 0;
  /* the outermost of the calls shown is not indented */
  uint64_t least = UINT64_MAX;
  for (uint64_t k = first; k < made; k++) {
    const ic_step_line *l = &ic_lines[k % ic_lines_max];
    if (l->depth < least) least = l->depth;
  }
  static char space[4096];
  ic_step_buf b = {space, 0, sizeof space};
  ic_put(&b, "trace:\n");
  if (first > 0) {
    ic_put(&b, "    .. ");
    ic_put_num(&b, first, 0);
    ic_put(&b, first == 1 ? " earlier line\n" : " earlier lines\n");
  }
  for (uint64_t k = first; k < made; k++) {
    const ic_step_line *l = &ic_lines[k % ic_lines_max];
    if (b.cap - b.len < 2048) ic_flush(&b);
    ic_put_num(&b, l->step, 6);
    ic_put(&b, "  ");
    uint64_t in = l->depth - least;
    for (uint64_t i = 0; i < (in < IC_STEP_INDENT ? in : IC_STEP_INDENT); i++) ic_put(&b, "  ");
    const char *what = l->name ? l->name : l->text ? l->text : "";
    ic_put(&b, what);
    if (l->at) {
      ic_put(&b, " (");
      ic_put(&b, l->at);
      ic_put(&b, ")");
    }
    ic_put(&b, "\n");
  }
  if (ic_ending[0]) {
    ic_put_num(&b, ic_steps, 6);
    ic_put(&b, "  ");
    ic_put(&b, ic_ending);
    ic_put(&b, "\n");
  }
  ic_flush(&b);
}

static void ic_on_interrupt(int sig) {
  ic_step_ends("interrupted", NULL, 0, ic_top ? ic_top->at : NULL);
  ic_step_report();
  signal(sig, SIG_DFL);
  raise(sig);
}

void ic_step_init(void) {
  const char *lines = getenv("ICHOR_TRACE");
  ic_lines_max = lines ? strtoull(lines, NULL, 10) : 0;
  if (ic_lines_max == 0) return;
  /* The recorded build may have used less stack for a call. (Where the limit cannot be raised for a
   * running program, a deep recursion ends earlier here than in the recording.) */
  struct rlimit stack;
  if (getrlimit(RLIMIT_STACK, &stack) == 0 && stack.rlim_cur != RLIM_INFINITY && stack.rlim_cur < IC_STEP_STACK) {
    stack.rlim_cur = stack.rlim_max == RLIM_INFINITY || stack.rlim_max > IC_STEP_STACK ? IC_STEP_STACK : stack.rlim_max;
    setrlimit(RLIMIT_STACK, &stack);
  }
  struct sigaction sa = {0};
  sa.sa_handler = ic_on_interrupt;
  sa.sa_flags = SA_ONSTACK;
  sigemptyset(&sa.sa_mask);
  sigaction(SIGINT, &sa, NULL);
  atexit(ic_step_report);
}
