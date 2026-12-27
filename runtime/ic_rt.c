/* Ichor core runtime. See ic_rt.h. */
#define _GNU_SOURCE /* the registers of a signal context: ic_on_segv */
#include "ic_rt.h"
#include "ic_pow10.h"
#include "ic_record.h"
#include "ic_order.h"
#include "ic_step.h"

#include <dirent.h>
#include <pthread.h>
#include <errno.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include <setjmp.h>
#include <signal.h>
#include <ucontext.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* ------------------------------------------------------------------ test-runner state */

static bool ic_in_test = false;
static jmp_buf ic_test_jmp;
/* where a failure goes: the current test, or a trap inside it (ic_test_trap) */
static jmp_buf *ic_fail_jmp = &ic_test_jmp;
/* detail lines of the current test's failure */
static ic_str ic_test_detail = {0, 0, 0};
/* console output captured while a test runs */
static ic_str ic_test_output = {0, 0, 0};
/* Tasks print and fail too (SPEC.md section 11): guards the captured output. */
static pthread_mutex_t ic_output_mu = PTHREAD_MUTEX_INITIALIZER;
/* Set by programs that start tasks: a panic on a task's thread cannot be caught and unwound into
 * the runner, so it ends the process of the test. */
static bool (*ic_on_task_thread)(void) = NULL;
static size_t (*ic_live_tasks)(void) = NULL;
static const char *ic_test_name = "";

void ic_test_isolate(bool (*on_task_thread)(void), size_t (*live_tasks)(void)) {
  ic_on_task_thread = on_task_thread;
  ic_live_tasks = live_tasks;
}

static void ic_print_indented(ic_str s, const char *indent);

/* this thread is inside a stdio call on stdout or changes the captured output */
static _Thread_local volatile sig_atomic_t ic_in_output = 0;

static void ic_capture(ic_str s, bool newline) {
  pthread_mutex_lock(&ic_output_mu);
  ic_in_output++;
  ic_str_push(&ic_test_output, s);
  if (newline) ic_str_push_bytes(&ic_test_output, "\n", 1);
  ic_in_output--;
  pthread_mutex_unlock(&ic_output_mu);
}

static void ic_report_failure(const char *name) {
  printf("FAIL %s\n", name);
  ic_print_indented(ic_test_detail, "    ");
  if (ic_test_output.len) {
    fputs("    output:\n", stdout);
    ic_print_indented(ic_test_output, "      ");
  }
}

/* ------------------------------------------------------------------ allocation */

/* A kept block is preceded by its size, so that it can be copied when it "grows". */
#define IC_KEEP_HEADER (sizeof(max_align_t) > 16 ? sizeof(max_align_t) : 16)

void *ic_keep_alloc(size_t size) {
  if (size > SIZE_MAX - IC_KEEP_HEADER) {
    ic_order_last('M');
    fputs("panic: out of memory\n", stderr);
    exit(70);
  }
  unsigned char *base = ic_alloc((uint64_t)(size + IC_KEEP_HEADER));
  memcpy(base, &size, sizeof size);
  return base + IC_KEEP_HEADER;
}

void *ic_keep_realloc(void *p, size_t size) {
  void *q = ic_keep_alloc(size);
  if (p) {
    size_t old;
    memcpy(&old, (unsigned char *)p - IC_KEEP_HEADER, sizeof old);
    memcpy(q, p, old < size ? old : size);
  }
  return q;
}

/* ------------------------------------------------------------------ deep structures */

typedef struct ic_drop_entry {
  ic_drop_fn fn;
  _Alignas(max_align_t) unsigned char value[32];
} ic_drop_entry;

_Thread_local uint32_t ic_drop_depth = 0;
_Thread_local uint64_t ic_drop_waiting = 0;
static _Thread_local uint64_t ic_drop_cap = 0;
static _Thread_local ic_drop_entry *ic_drop_list = NULL;

void ic_drop_later(ic_drop_fn fn, const void *value, size_t size) {
  if (ic_drop_waiting == ic_drop_cap) {
    ic_drop_cap = ic_drop_cap ? ic_drop_cap * 2 : 16;
    ic_drop_list = ic_realloc(ic_drop_list, ic_drop_cap * sizeof *ic_drop_list);
  }
  ic_drop_entry *e = &ic_drop_list[ic_drop_waiting++];
  if (size > sizeof e->value) abort(); /* a handle: box, list, map, closure */
  e->fn = fn;
  memcpy(e->value, value, size);
}

/* Called by the outermost destructor, with ic_drop_depth == 1. */
void ic_drop_drain(void) {
  ic_drop_depth = 2; /* what is destroyed here adds to the list and does not start on it */
  while (ic_drop_waiting > 0) {
    ic_drop_entry e = ic_drop_list[--ic_drop_waiting];
    e.fn(e.value);
  }
  ic_free(ic_drop_list);
  ic_drop_list = NULL;
  ic_drop_cap = 0;
  ic_drop_depth = 1;
}

void ic_closure_drop_void(void *closure) { ic_closure_drop((ic_closure *)closure); }

/* ------------------------------------------------------------------ stack overflow */

static struct sigaction ic_old_segv, ic_old_bus;

static void ic_write_err(const char *s) {
  size_t n = strlen(s);
  while (n > 0) {
    ssize_t k = write(2, s, n);
    if (k <= 0) return;
    s += k;
    n -= (size_t)k;
  }
}

/* Is the fault at `addr` a push or a stack probe just past the end of the stack? */
static bool ic_near_stack_pointer(uintptr_t addr, void *context) {
  uintptr_t sp;
#if defined(__x86_64__) && defined(__linux__)
  sp = (uintptr_t)((ucontext_t *)context)->uc_mcontext.gregs[REG_RSP];
#elif defined(__aarch64__) && defined(__linux__)
  sp = (uintptr_t)((ucontext_t *)context)->uc_mcontext.sp;
#else
  (void)context;
  return true; /* the only invalid access a checked program makes */
#endif
  return addr + 65536 >= sp && addr <= sp + 65536;
}

_Noreturn void ic_stack_overflow_exit(void) {
  if (!ic_in_output) fflush(stdout);
  ic_write_err("panic: stack overflow\n  at runtime\n");
  ic_step_ends("panic: stack overflow", NULL, 0, NULL);
  ic_step_report();
  ic_record_finish();
  _exit(70);
}

static void ic_on_segv(int sig, siginfo_t *info, void *context) {
  if (!ic_near_stack_pointer((uintptr_t)info->si_addr, context)) {
    /* not ours: the previous handler (a sanitizer's, or the default) sees the fault again */
    sigaction(sig, sig == SIGBUS ? &ic_old_bus : &ic_old_segv, NULL);
    return;
  }
  /* The fault may have hit inside malloc or stdio, so nothing here allocates, and output that
   * this thread was in the middle of producing is left alone. The process ends. */
  if (ic_in_test) {
    static const char text[] = "panic: stack overflow\n  at runtime\n";
    ic_test_detail = (ic_str){(uint8_t *)text, sizeof text - 1, 0};
    if (ic_in_output || pthread_mutex_trylock(&ic_output_mu) != 0) ic_test_output.len = 0;
    ic_report_failure(ic_test_name);
    fflush(stdout);
    _exit(1);
  }
  ic_order_last('S');
  ic_stack_overflow_exit();
}

void ic_stack_guard_enter(ic_stack_guard *g, void *memory, size_t size) {
  stack_t ss = {0}, old = {0};
  ss.ss_sp = memory;
  ss.ss_size = size;
  sigaltstack(&ss, &old);
  g->old_sp = old.ss_sp;
  g->old_size = old.ss_size;
  g->old_flags = old.ss_flags;
}

void ic_stack_guard_leave(const ic_stack_guard *g) {
  stack_t ss = {0};
  ss.ss_sp = g->old_sp;
  ss.ss_size = g->old_size;
  ss.ss_flags = g->old_flags;
  sigaltstack(&ss, NULL);
}

/* ------------------------------------------------------------------ strings */

static void ic_str_reserve(ic_str *s, uint64_t extra) {
  uint64_t need = s->len + extra;
  if (need < s->len) {
    ic_order_last('P');
    fputs("panic: string too large\n", stderr);
    exit(70);
  }
  if (s->cap >= need && s->cap != 0) return;
  uint64_t cap = s->cap ? s->cap * 2 : 16;
  if (cap < need) cap = need;
  /* a heap-owned buffer (cap != 0) grows in place; a literal's bytes are copied out first */
  uint8_t *p;
  if (s->cap != 0) {
    p = ic_realloc(s->ptr, cap);
  } else {
    p = ic_alloc(cap);
    if (s->len) memcpy(p, s->ptr, (size_t)s->len);
  }
  s->ptr = p;
  s->cap = cap;
}

void ic_str_push_bytes(ic_str *s, const char *bytes, uint64_t n) {
  if (n == 0) return;
  /* the source may live inside *s (s.push(s)): remember its offset across the reallocation */
  const uint8_t *src = (const uint8_t *)bytes;
  bool inside = s->cap != 0 && src >= s->ptr && src < s->ptr + s->len;
  uint64_t off = inside ? (uint64_t)(src - s->ptr) : 0;
  ic_str_reserve(s, n);
  if (inside) src = s->ptr + off;
  memmove(s->ptr + s->len, src, (size_t)n);
  s->len += n;
}

void ic_str_push(ic_str *s, ic_str t) { ic_str_push_bytes(s, (const char *)t.ptr, t.len); }

int ic_utf8_encode(uint32_t c, uint8_t *buf) {
  if (c < 0x80) {
    buf[0] = (uint8_t)c;
    return 1;
  }
  if (c < 0x800) {
    buf[0] = (uint8_t)(0xC0 | (c >> 6));
    buf[1] = (uint8_t)(0x80 | (c & 0x3F));
    return 2;
  }
  if (c < 0x10000) {
    buf[0] = (uint8_t)(0xE0 | (c >> 12));
    buf[1] = (uint8_t)(0x80 | ((c >> 6) & 0x3F));
    buf[2] = (uint8_t)(0x80 | (c & 0x3F));
    return 3;
  }
  buf[0] = (uint8_t)(0xF0 | (c >> 18));
  buf[1] = (uint8_t)(0x80 | ((c >> 12) & 0x3F));
  buf[2] = (uint8_t)(0x80 | ((c >> 6) & 0x3F));
  buf[3] = (uint8_t)(0x80 | (c & 0x3F));
  return 4;
}

bool ic_utf8_is_boundary(ic_str s, uint64_t i) {
  if (i == 0 || i == s.len) return true;
  if (i > s.len) return false;
  return (s.ptr[i] & 0xC0) != 0x80;
}

void ic_str_push_char_slow(ic_str *s, uint32_t c) {
  uint8_t buf[4];
  int n = ic_utf8_encode(c, buf);
  ic_str_push_bytes(s, (const char *)buf, (uint64_t)n);
}

static ic_str ic_str_from_bytes(const uint8_t *p, uint64_t n) {
  ic_str r = {0, 0, 0};
  if (n == 0) return r;
  r.ptr = ic_alloc(n);
  memcpy(r.ptr, p, (size_t)n);
  r.len = n;
  r.cap = n;
  return r;
}

ic_str ic_str_clone(ic_str s) { return ic_str_from_bytes(s.ptr, s.len); }

ic_str ic_str_concat(ic_str a, ic_str b) {
  ic_str r = {0, 0, 0};
  uint64_t n = a.len + b.len;
  if (n == 0) return r;
  r.ptr = ic_alloc(n);
  if (a.len) memcpy(r.ptr, a.ptr, (size_t)a.len);
  if (b.len) memcpy(r.ptr + a.len, b.ptr, (size_t)b.len);
  r.len = n;
  r.cap = n;
  return r;
}

bool ic_str_eq(ic_str a, ic_str b) {
  return a.len == b.len && (a.len == 0 || memcmp(a.ptr, b.ptr, (size_t)a.len) == 0);
}

int ic_str_cmp(ic_str a, ic_str b) {
  uint64_t n = a.len < b.len ? a.len : b.len;
  int c = n ? memcmp(a.ptr, b.ptr, (size_t)n) : 0;
  if (c != 0) return c < 0 ? -1 : 1;
  return a.len < b.len ? -1 : a.len > b.len ? 1 : 0;
}

/* Byte offset of the first occurrence of sub in s at or after `from`, or -1. */
static int64_t ic_str_find_from(ic_str s, ic_str sub, uint64_t from) {
  if (sub.len == 0) return from <= s.len ? (int64_t)from : -1;
  if (sub.len > s.len || from > s.len - sub.len) return -1;
  const uint8_t *p = s.ptr;
  uint64_t last = s.len - sub.len; /* last start that still fits */
  uint64_t i = from;
  for (;;) {
    const uint8_t *hit = memchr(p + i, sub.ptr[0], (size_t)(last - i + 1));
    if (hit == NULL) return -1;
    i = (uint64_t)(hit - p);
    if (sub.len == 1 || memcmp(p + i, sub.ptr, (size_t)sub.len) == 0) return (int64_t)i;
    i++;
  }
}

bool ic_str_contains(ic_str s, ic_str sub) { return ic_str_find_from(s, sub, 0) >= 0; }

bool ic_str_starts_with(ic_str s, ic_str p) {
  return p.len <= s.len && (p.len == 0 || memcmp(s.ptr, p.ptr, (size_t)p.len) == 0);
}

bool ic_str_ends_with(ic_str s, ic_str p) {
  return p.len <= s.len && (p.len == 0 || memcmp(s.ptr + (s.len - p.len), p.ptr, (size_t)p.len) == 0);
}

static bool ic_is_space(uint8_t c) { return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\v' || c == '\f'; }

ic_str ic_str_trim_view(ic_str s) {
  uint64_t a = 0, b = s.len;
  while (a < b && ic_is_space(s.ptr[a])) a++;
  while (b > a && ic_is_space(s.ptr[b - 1])) b--;
  return (ic_str){s.ptr + a, b - a, 0};
}
ic_str ic_str_trim(ic_str s) { return ic_str_clone(ic_str_trim_view(s)); }

/* Case mapping covers ASCII letters only; other characters are left unchanged. */
ic_str ic_str_to_upper(ic_str s) {
  ic_str r = ic_str_clone(s);
  for (uint64_t i = 0; i < r.len; i++) {
    if (r.ptr[i] >= 'a' && r.ptr[i] <= 'z') r.ptr[i] = (uint8_t)(r.ptr[i] - 32);
  }
  return r;
}

ic_str ic_str_to_lower(ic_str s) {
  ic_str r = ic_str_clone(s);
  for (uint64_t i = 0; i < r.len; i++) {
    if (r.ptr[i] >= 'A' && r.ptr[i] <= 'Z') r.ptr[i] = (uint8_t)(r.ptr[i] + 32);
  }
  return r;
}

ic_str ic_str_repeat(ic_str s, uint64_t n, const char *loc) {
  ic_str r = {0, 0, 0};
  uint64_t total;
  if (__builtin_mul_overflow(s.len, n, &total)) ic_panic("repeat: the result is too large", loc);
  if (total == 0) return r;
  r.ptr = ic_alloc(total);
  for (uint64_t i = 0; i < n; i++) memcpy(r.ptr + i * s.len, s.ptr, (size_t)s.len);
  r.len = total;
  r.cap = total;
  return r;
}

ic_str ic_str_replace(ic_str s, ic_str from, ic_str to) {
  if (from.len == 0) return ic_str_clone(s);
  ic_str r = {0, 0, 0};
  uint64_t pos = 0;
  for (;;) {
    int64_t at = ic_str_find_from(s, from, pos);
    if (at < 0) break;
    ic_str_push_bytes(&r, (const char *)s.ptr + pos, (uint64_t)at - pos);
    ic_str_push_bytes(&r, (const char *)to.ptr, to.len);
    pos = (uint64_t)at + from.len;
  }
  ic_str_push_bytes(&r, (const char *)s.ptr + pos, s.len - pos);
  return r;
}

ic_str ic_str_slice_view(ic_str s, uint64_t a, uint64_t b, const char *loc) {
  if (a > b || b > s.len) {
    char msg[128];
    snprintf(msg, sizeof msg, "slice %llu..%llu is out of range for a string of length %llu",
             (unsigned long long)a, (unsigned long long)b, (unsigned long long)s.len);
    ic_panic(msg, loc);
  }
  if (!ic_utf8_is_boundary(s, a) || !ic_utf8_is_boundary(s, b)) {
    ic_panic("slice is not on a char boundary", loc);
  }
  return (ic_str){s.ptr + a, b - a, 0};
}
ic_str ic_str_slice(ic_str s, uint64_t a, uint64_t b, const char *loc) {
  return ic_str_clone(ic_str_slice_view(s, a, b, loc));
}

void ic_panic_byte(uint64_t i, uint64_t len, const char *loc) {
  char msg[128];
  snprintf(msg, sizeof msg, "index out of bounds: byte %llu of a string of length %llu", (unsigned long long)i,
           (unsigned long long)len);
  ic_panic(msg, loc);
}

/* ------------------------------------------------------------------ List<T> */

_Noreturn void ic_panic_index(const char *what, uint64_t i, uint64_t len, const char *loc) {
  char msg[128];
  snprintf(msg, sizeof msg, "%s: the index is %llu but the length is %llu", what, (unsigned long long)i,
           (unsigned long long)len);
  ic_panic(msg, loc);
}

static uint64_t ic_list_bytes(uint64_t n, size_t size) {
  uint64_t bytes;
  if (__builtin_mul_overflow(n, (uint64_t)size, &bytes) || bytes > (uint64_t)SIZE_MAX / 2) {
    ic_panic("list too large", "runtime");
  }
  return bytes;
}

/* Makes room for `extra` more elements. */
void ic_list_reserve(ic_list *l, uint64_t extra, size_t size) {
  uint64_t need;
  if (__builtin_add_overflow(l->len, extra, &need)) ic_panic("list too large", "runtime");
  if (need <= l->cap) return;
  uint64_t cap = l->cap ? l->cap * 2 : 4;
  if (cap < need) cap = need;
  uint64_t bytes = ic_list_bytes(cap, size);
  l->ptr = l->cap ? ic_realloc(l->ptr, bytes) : ic_alloc(bytes);
  l->cap = cap;
}

void *ic_list_alloc(uint64_t n, size_t size) { return ic_alloc(ic_list_bytes(n, size)); }

void *ic_list_fill(uint64_t n, const void *value, size_t size) {
  uint64_t bytes = ic_list_bytes(n, size);
  const unsigned char *v = value;
  bool zero = true;
  for (size_t i = 0; i < size && zero; i++) zero = v[i] == 0;
  if (zero) { /* fresh pages from the system are zero already */
    return ic_alloc_zeroed(bytes);
  }
  unsigned char *p = ic_alloc(bytes);
  if (size == 1) {
    memset(p, v[0], (size_t)n);
  } else if (size == 8) {
    for (uint64_t i = 0; i < n; i++) memcpy(p + i * 8, v, 8);
  } else {
    for (uint64_t i = 0; i < n; i++) memcpy(p + i * size, v, size);
  }
  return p;
}

ic_list ic_list_filled_clone(uint64_t n, const void *value, size_t size, void (*clone)(void *, const void *)) {
  ic_list l = ic_list_with_capacity(n, size);
  for (; l.len < n; l.len++) clone((unsigned char *)l.ptr + l.len * size, value);
  return l;
}

static inline unsigned char *ic_list_slot(const ic_list *l, uint64_t i, size_t size) {
  return (unsigned char *)l->ptr + i * size;
}

void ic_list_extend(ic_list *l, ic_list other, size_t size) {
  /* `other` is owned by this call: its elements move over, its storage is released */
  if (other.len != 0) {
    ic_list_reserve(l, other.len, size);
    memcpy(ic_list_slot(l, l->len, size), other.ptr, (size_t)(other.len * size));
    l->len += other.len;
  }
  ic_list_free(&other);
}

void ic_list_insert(ic_list *l, uint64_t i, const void *elem, size_t size, const char *loc) {
  if (i > l->len) ic_panic_index("insert index out of range", i, l->len, loc);
  ic_list_reserve(l, 1, size);
  unsigned char *at = ic_list_slot(l, i, size);
  memmove(at + size, at, (size_t)((l->len - i) * size));
  memcpy(at, elem, size);
  l->len++;
}

void ic_list_remove(ic_list *l, uint64_t i, void *out, size_t size, const char *loc) {
  if (i >= l->len) ic_panic_index("remove index out of range", i, l->len, loc);
  unsigned char *at = ic_list_slot(l, i, size);
  memcpy(out, at, size);
  memmove(at, at + size, (size_t)((l->len - i - 1) * size));
  l->len--;
}

void ic_list_truncate(ic_list *l, uint64_t n) {
  if (n < l->len) l->len = n;
}

void ic_list_truncate_drop(ic_list *l, uint64_t n, size_t size, ic_drop_fn drop) {
  if (n >= l->len) return;
  if (drop) {
    for (uint64_t i = n; i < l->len; i++) drop(ic_list_slot(l, i, size));
  }
  l->len = n;
}

void ic_list_reverse(ic_list *l, size_t size) {
  if (l->len < 2) return;
  for (uint64_t i = 0, j = l->len - 1; i < j; i++, j--) {
    ic_swap(ic_list_slot(l, i, size), ic_list_slot(l, j, size), size);
  }
}

/*
 * Least significant byte first, one pass per byte that differs between elements. A pass costs
 * about as much as two levels of a quicksort.
 */
#define IC_SORT_BYTES(BYTES, T)                                                                    \
  bool ic_sort_bytes_##BYTES(ic_list *l, bool is_signed) {                                         \
    size_t n = (size_t)l->len, down = 0, i = 1, levels = 0, passes = 0;                            \
    if (n < 256) return false;                                                                     \
    T *v = l->ptr, *src = v, varying = 0;                                                          \
    T sign = is_signed ? (T)((T)1 << (BYTES * 8 - 1)) : 0; /* negative numbers come first */       \
    for (; i < n && down <= 4 + i / 16; i++) down += (T)(v[i] ^ sign) < (T)(v[i - 1] ^ sign);      \
    if (i == n) return false; /* mostly in order */                                                \
    for (i = 0; i < n; i++) varying |= v[i] ^ v[0];                                                \
    for (int b = 0; b < BYTES; b++) passes += (varying >> (8 * b) & 0xFF) != 0;                    \
    for (size_t k = n; k > 1; k /= 2) levels++;                                                    \
    if (2 * passes > levels) return false;                                                         \
    T *s = ic_alloc((uint64_t)n * sizeof(T)), *dst = s;                                            \
    for (int b = 0; b < BYTES; b++) {                                                              \
      if ((varying >> (8 * b) & 0xFF) == 0) continue;                                              \
      size_t at[256] = {0}, sum = 0;                                                               \
      for (i = 0; i < n; i++) at[(src[i] ^ sign) >> (8 * b) & 0xFF]++;                             \
      for (int k = 0; k < 256; k++) {                                                              \
        size_t c = at[k];                                                                          \
        at[k] = sum;                                                                               \
        sum += c;                                                                                  \
      }                                                                                            \
      for (i = 0; i < n; i++) dst[at[(src[i] ^ sign) >> (8 * b) & 0xFF]++] = src[i];               \
      T *t = src;                                                                                  \
      src = dst;                                                                                   \
      dst = t;                                                                                     \
    }                                                                                              \
    if (src != v) memcpy(v, src, n * sizeof(T));                                                   \
    ic_free(s);                                                                                    \
    return true;                                                                                   \
  }
IC_SORT_BYTES(1, uint8_t)
IC_SORT_BYTES(2, uint16_t)
IC_SORT_BYTES(4, uint32_t)
IC_SORT_BYTES(8, uint64_t)

/* A string with its first 8 bytes as a number that orders like them: most comparisons are
 * decided without following the pointer. */
typedef struct {
  uint64_t head;
  ic_str s;
} ic_headed_str;

static inline uint64_t ic_str_head(ic_str s) {
  uint64_t h = 0;
  if (s.len >= 8) {
    memcpy(&h, s.ptr, 8);
  } else if (s.len > 0) {
    memcpy(&h, s.ptr, (size_t)s.len);
  }
#if __BYTE_ORDER__ == __ORDER_LITTLE_ENDIAN__
  h = __builtin_bswap64(h);
#endif
  return h;
}

static inline bool ic_headed_less(const ic_headed_str *a, const ic_headed_str *b) {
  if (a->head != b->head) return a->head < b->head;
  return ic_str_cmp(a->s, b->s) < 0;
}

#define IC_SORT_T ic_str
#define IC_SORT_FN(part) ic_sort_plain_str_##part
#define IC_SORT_CTX int
#define IC_SORT_LESS(a, b) (ic_str_cmp(*(a), *(b)) < 0)
#include "ic_sort.h"
#define IC_SORT_T ic_headed_str
#define IC_SORT_FN(part) ic_sort_headed_str_##part
#define IC_SORT_CTX int
#define IC_SORT_LESS(a, b) ic_headed_less((a), (b))
#include "ic_sort.h"

void ic_sort_str(ic_list *l) {
  uint64_t n = l->len;
  if (n < 64) {
    ic_sort_plain_str_list(l, 0);
    return;
  }
  ic_str *v = l->ptr;
  ic_headed_str *h = ic_list_alloc(n, sizeof *h);
  for (uint64_t i = 0; i < n; i++) h[i] = (ic_headed_str){ic_str_head(v[i]), v[i]};
  ic_list hl = {h, n, n};
  ic_sort_headed_str_list(&hl, 0);
  for (uint64_t i = 0; i < n; i++) v[i] = h[i].s;
  ic_free(h);
}

/* Stable bottom-up merge sort between the list's storage and one scratch buffer. */
void ic_list_move_down(ic_list *l, uint64_t i, uint64_t at, size_t size) {
  unsigned char small[64];
  unsigned char *t = size <= sizeof small ? small : ic_alloc(size);
  unsigned char *base = l->ptr;
  memcpy(t, base + i * size, size);
  memmove(base + (at + 1) * size, base + at * size, (size_t)((i - at) * size));
  memcpy(base + at * size, t, size);
  if (t != small) ic_free(t);
}

ic_str ic_list_join(ic_list l, ic_str sep) {
  ic_str r = {0, 0, 0};
  const ic_str *items = l.ptr;
  for (uint64_t i = 0; i < l.len; i++) {
    if (i > 0) ic_str_push(&r, sep);
    ic_str_push(&r, items[i]);
  }
  return r;
}

ic_box ic_box_new(const void *value, size_t size) {
  void *p = ic_alloc(size);
  memcpy(p, value, size);
  return p;
}

/* ------------------------------------------------------------------ Map<K, V>, Set<T> */

ic_map *ic_map_new(size_t key_size, size_t val_size) {
  ic_map *m = ic_alloc(sizeof *m);
  ic_map_init(m, key_size, val_size);
  return m;
}

ic_map *ic_map_new_str(size_t key_size, size_t val_size) {
  ic_map *m = ic_alloc(sizeof *m);
  ic_map_init_str(m, key_size, val_size);
  return m;
}

_Noreturn void ic_map_no_key(const char *loc) { ic_panic("key not found in the map", loc); }

void ic_map_destroy(ic_map *m, ic_map_drop_fn drop) {
  if (!m) return;
  ic_map_free(m, drop, NULL);
  ic_free(m);
}

/* ------------------------------------------------------------------ strings and lists */

/* A string that shares the bytes of another (never freed, copied before it grows). */
static ic_str ic_str_copy_of(const uint8_t *p, uint64_t n) { return ic_str_from_bytes(p, n); }

ic_list ic_str_chars(ic_str s) {
  ic_list l = ic_list_with_capacity(s.len, sizeof(uint32_t));
  uint32_t *cs = l.ptr;
  uint64_t i = 0, n_out = 0;
  while (i < s.len) {
    if (i + 8 <= s.len) { /* eight ASCII characters at a time */
      uint64_t w;
      memcpy(&w, s.ptr + i, 8);
      if ((w & UINT64_C(0x8080808080808080)) == 0) {
        for (int k = 0; k < 8; k++) cs[n_out + (uint64_t)k] = (uint8_t)s.ptr[i + (uint64_t)k];
        n_out += 8;
        i += 8;
        continue;
      }
    }
    uint8_t b = (uint8_t)s.ptr[i];
    uint32_t c;
    int n;
    if (b < 0x80) {
      c = b;
      n = 1;
    } else if (b < 0xE0) {
      c = b & 0x1Fu;
      n = 2;
    } else if (b < 0xF0) {
      c = b & 0x0Fu;
      n = 3;
    } else {
      c = b & 0x07u;
      n = 4;
    }
    for (int k = 1; k < n && i + (uint64_t)k < s.len; k++) c = (c << 6) | (s.ptr[i + (uint64_t)k] & 0x3Fu);
    cs[n_out++] = c;
    i += (uint64_t)n;
  }
  l.len = n_out;
  return l;
}

ic_list ic_str_bytes(ic_str s) {
  ic_list l = ic_list_with_capacity(s.len, 1);
  if (s.len) memcpy(l.ptr, s.ptr, (size_t)s.len);
  l.len = s.len;
  return l;
}

/* Byte length of the character starting at s.ptr[i]. */
static uint64_t ic_utf8_len_at(ic_str s, uint64_t i) {
  uint8_t b = s.ptr[i];
  uint64_t n = b < 0x80 ? 1 : b < 0xE0 ? 2 : b < 0xF0 ? 3 : 4;
  return i + n <= s.len ? n : s.len - i;
}

/* The first byte `b` at or after s.ptr[from], or s.len. A word-at-a-time scan covers the
 * first 32 bytes (pieces are often short); memchr, which is SIMD, takes over beyond that.
 * The zero-byte test can only borrow upward from a real match, so the lowest flagged byte
 * is always a true one. */
static inline uint64_t ic_str_byte_from(ic_str s, uint64_t from, uint8_t b) {
  const uint8_t *p = s.ptr;
  uint64_t left = s.len - from;
#if defined(__BYTE_ORDER__) && __BYTE_ORDER__ == __ORDER_LITTLE_ENDIAN__
  uint64_t near = left < 32 ? left : 32;
  const uint64_t ones = UINT64_C(0x0101010101010101);
  const uint64_t highs = UINT64_C(0x8080808080808080);
  const uint64_t pat = ones * b;
  uint64_t i = 0;
  while (i + 8 <= near) {
    uint64_t w, x, m;
    memcpy(&w, p + from + i, 8);
    x = w ^ pat;
    m = (x - ones) & ~x & highs;
    if (m) return from + i + ((uint64_t)__builtin_ctzll(m) >> 3);
    i += 8;
  }
  for (; i < near; i++) {
    if (p[from + i] == b) return from + i;
  }
  if (left <= 32) return s.len;
  const uint8_t *at = memchr(p + from + 32, b, (size_t)(left - 32));
  return at ? (uint64_t)(at - p) : s.len;
#else
  uint64_t near = left < 16 ? s.len : from + 16;
  for (; from < near; from++) {
    if (p[from] == b) return from;
  }
  if (from == s.len) return from;
  const uint8_t *at = memchr(p + from, b, (size_t)(s.len - from));
  return at ? (uint64_t)(at - p) : s.len;
#endif
}

/* No empty line after a final line end; "\r\n" ends a line too. */
bool ic_str_next_line(ic_str s, uint64_t *pos, ic_str *line) {
  uint64_t start = *pos;
  if (start >= s.len) return false;
  uint64_t end = ic_str_byte_from(s, start, '\n');
  *pos = end + 1;
  if (end > start && s.ptr[end - 1] == '\r') end--;
  *line = (ic_str){s.ptr + start, end - start, 0};
  return true;
}

/* n separators make n + 1 parts; *pos is UINT64_MAX after the last one. */
bool ic_str_next_part(ic_str s, ic_str sep, uint64_t *pos, ic_str *part) {
  uint64_t start = *pos, end;
  if (start == UINT64_MAX) return false;
  if (sep.len == 1) {
    end = ic_str_byte_from(s, start, sep.ptr[0]);
  } else {
    int64_t at = ic_str_find_from(s, sep, start);
    end = at < 0 ? s.len : (uint64_t)at;
  }
  *pos = end == s.len ? UINT64_MAX : end + sep.len;
  *part = (ic_str){s.ptr + start, end - start, 0};
  return true;
}

ic_list ic_str_split(ic_str s, ic_str sep) {
  ic_list l = {0, 0, 0};
  if (sep.len == 0) {
    /* an empty separator splits between characters */
    for (uint64_t i = 0; i < s.len;) {
      uint64_t n = ic_utf8_len_at(s, i);
      ic_str part = ic_str_copy_of(s.ptr + i, n);
      ic_list_push(&l, &part, sizeof part);
      i += n;
    }
    return l;
  }
  uint64_t pos = 0;
  ic_str part;
  while (ic_str_next_part(s, sep, &pos, &part)) {
    part = ic_str_clone(part);
    ic_list_push(&l, &part, sizeof part);
  }
  return l;
}

ic_list ic_str_split_view(ic_str s, ic_str sep) {
  ic_list l = {0, 0, 0};
  uint64_t pos = 0;
  ic_str part;
  while (ic_str_next_part(s, sep, &pos, &part)) ic_list_push(&l, &part, sizeof part);
  return l;
}

ic_list ic_str_lines(ic_str s) {
  ic_list l = {0, 0, 0};
  uint64_t pos = 0;
  ic_str line;
  while (ic_str_next_line(s, &pos, &line)) {
    line = ic_str_clone(line);
    ic_list_push(&l, &line, sizeof line);
  }
  return l;
}

ic_list ic_str_lines_view(ic_str s) {
  ic_list l = {0, 0, 0};
  uint64_t pos = 0;
  ic_str line;
  while (ic_str_next_line(s, &pos, &line)) ic_list_push(&l, &line, sizeof line);
  return l;
}

/* The pieces of a split into caller storage: the count, or UINT64_MAX when they do not fit
 * (the caller makes the list the ordinary way then; `out` holds the first `cap` pieces). */
uint64_t ic_str_split_view_n(ic_str s, ic_str sep, ic_str *out, uint64_t cap) {
  uint64_t pos = 0, n = 0;
  ic_str part;
  while (ic_str_next_part(s, sep, &pos, &part)) {
    if (n == cap) return UINT64_MAX;
    out[n++] = part;
  }
  return n;
}

uint64_t ic_str_lines_view_n(ic_str s, ic_str *out, uint64_t cap) {
  uint64_t pos = 0, n = 0;
  ic_str line;
  while (ic_str_next_line(s, &pos, &line)) {
    if (n == cap) return UINT64_MAX;
    out[n++] = line;
  }
  return n;
}

bool ic_str_find(ic_str s, ic_str sub, uint64_t *at) {
  int64_t i = ic_str_find_from(s, sub, 0);
  if (i < 0) return false;
  *at = (uint64_t)i;
  return true;
}

ic_str ic_str_from_chars(ic_list chars) {
  ic_str r = {0, 0, 0};
  const uint32_t *cs = chars.ptr;
  for (uint64_t i = 0; i < chars.len; i++) ic_str_push_char(&r, cs[i]);
  return r;
}

/* ------------------------------------------------------------------ Show */

static void ic_push_cstr(ic_str *out, const char *s) { ic_str_push_bytes(out, s, (uint64_t)strlen(s)); }

static const char ic_two_digits[201] =
    "00010203040506070809101112131415161718192021222324252627282930313233343536373839404142434445464748495051525354"
    "555657585960616263646566676869707172737475767778798081828384858687888990919293949596979899";

/* Writes v in decimal so that it ends just before `end`; returns the first character. */
static char *ic_digits_back(char *end, uint64_t v) {
  while (v >= 100) {
    end -= 2;
    memcpy(end, ic_two_digits + 2 * (v % 100), 2);
    v /= 100;
  }
  if (v >= 10) {
    end -= 2;
    memcpy(end, ic_two_digits + 2 * v, 2);
  } else {
    *--end = (char)('0' + v);
  }
  return end;
}

void ic_show_i64(ic_str *out, int64_t v) {
  char buf[24];
  char *end = buf + sizeof buf;
  char *p = ic_digits_back(end, v < 0 ? 0 - (uint64_t)v : (uint64_t)v);
  if (v < 0) *--p = '-';
  ic_str_push_bytes(out, p, (uint64_t)(end - p));
}

void ic_show_u64(ic_str *out, uint64_t v) {
  char buf[24];
  char *end = buf + sizeof buf;
  char *p = ic_digits_back(end, v);
  ic_str_push_bytes(out, p, (uint64_t)(end - p));
}

/* The upper 64 bits of g * c, with every lower bit folded into the last one. */
static uint64_t ic_round_to_odd(const uint64_t g[2], uint64_t c) {
  unsigned __int128 low = (unsigned __int128)g[1] * c;
  unsigned __int128 high = (unsigned __int128)g[0] * c + (uint64_t)(low >> 64);
  return (uint64_t)(high >> 64) | ((uint64_t)high > 1);
}

/*
 * The shortest decimal d * 10^k that reads back as c * 2^q, and of those the closest to it
 * (Raffaello Giulietti's Schubfach algorithm). `edge`: the next value below is only half as far
 * away as the next one above (c is the smallest significand of its exponent).
 */
static uint64_t ic_shortest(uint64_t c, int q, bool edge, int *k_out) {
  bool even = (c & 1) == 0;
  int k = (q * 1262611 - (edge ? 524031 : 0)) >> 22;    /* floor(log10(2^q)), or of 3/4 of it */
  int h = q + ((-k * 1741647) >> 19) + 1;               /* q + floor(log2(10^-k)) + 1 */
  const uint64_t *g = ic_pow10_table[-k - IC_POW10_MIN];
  /* four times: the lower bound, the value and the upper bound, in units of 10^k */
  uint64_t lower = ic_round_to_odd(g, (4 * c - 2 + edge) << h) + !even;
  uint64_t value = ic_round_to_odd(g, (4 * c) << h);
  uint64_t upper = ic_round_to_odd(g, (4 * c + 2) << h) - !even;
  uint64_t s = value / 4;
  if (s >= 10) { /* one digit fewer? */
    uint64_t t = s / 10;
    bool down = lower <= 40 * t, up = 40 * t + 40 <= upper;
    if (down != up) {
      *k_out = k + 1;
      return t + up;
    }
  }
  *k_out = k;
  bool down = lower <= 4 * s, up = 4 * s + 4 <= upper;
  if (down != up) return s + up;
  uint64_t mid = 4 * s + 2;
  return s + (value > mid || (value == mid && (s & 1)));
}

/*
 * Shortest text that reads back as the same value, always with a `.` or an exponent:
 * 1.0, 0.1, 1e21, 1.5e-7. `single` formats an f32 (shortest that round-trips as float).
 */
static void ic_show_float(ic_str *out, double v, bool single) {
  if (v != v) {
    ic_push_cstr(out, "NaN");
    return;
  }
  if (v == INFINITY || v == -INFINITY) {
    ic_push_cstr(out, v > 0 ? "inf" : "-inf");
    return;
  }
  bool neg = signbit(v);
  char text[24];
  char *digits = text + sizeof text; /* the significant digits: nd of them, no zeros at the end */
  int nd = 1, e10 = 0;               /* e10: the exponent of the first digit */
  if (v == 0) {
    *--digits = '0';
  } else {
    uint64_t bits, frac;
    int exp, k;
    if (single) {
      float f = (float)v;
      uint32_t b;
      memcpy(&b, &f, sizeof b);
      frac = b & 0x7FFFFF;
      exp = (int)(b >> 23 & 0xFF);
      bits = 23;
    } else {
      uint64_t b;
      memcpy(&b, &v, sizeof b);
      frac = b & UINT64_C(0xFFFFFFFFFFFFF);
      exp = (int)(b >> 52 & 0x7FF);
      bits = 52;
    }
    int bias = (single ? 127 : 1023) + (int)bits;
    uint64_t c = exp ? frac | UINT64_C(1) << bits : frac;
    int q = (exp ? exp : 1) - bias;
    uint64_t d;
    if (q <= 0 && q >= -(int)bits && (c & ((UINT64_C(1) << -q) - 1)) == 0) {
      d = c >> -q; /* a whole number below 2^53 (2^24): its own digits are the shortest */
      k = 0;
    } else {
      d = ic_shortest(c, q, frac == 0 && exp > 1, &k);
    }
    while (d % 10 == 0) {
      d /= 10;
      k++;
    }
    digits = ic_digits_back(digits, d);
    nd = (int)(text + sizeof text - digits);
    e10 = k + nd - 1;
  }
  char buf[64];
  int n = 0;
  if (neg) buf[n++] = '-';
  if (e10 >= -6 && e10 < 21) {
    if (e10 >= nd - 1) {
      for (int i = 0; i < nd; i++) buf[n++] = digits[i];
      for (int i = nd - 1; i < e10; i++) buf[n++] = '0';
      buf[n++] = '.';
      buf[n++] = '0';
    } else if (e10 >= 0) {
      for (int i = 0; i <= e10; i++) buf[n++] = digits[i];
      buf[n++] = '.';
      for (int i = e10 + 1; i < nd; i++) buf[n++] = digits[i];
    } else {
      buf[n++] = '0';
      buf[n++] = '.';
      for (int i = -1; i > e10; i--) buf[n++] = '0';
      for (int i = 0; i < nd; i++) buf[n++] = digits[i];
    }
  } else {
    buf[n++] = digits[0];
    if (nd > 1) {
      buf[n++] = '.';
      for (int i = 1; i < nd; i++) buf[n++] = digits[i];
    }
    n += snprintf(buf + n, sizeof buf - (size_t)n, "e%d", e10);
  }
  ic_str_push_bytes(out, buf, (uint64_t)n);
}

void ic_show_f64(ic_str *out, double v) { ic_show_float(out, v, false); }
void ic_show_f32(ic_str *out, float v) { ic_show_float(out, (double)v, true); }
void ic_show_bool(ic_str *out, bool v) { ic_push_cstr(out, v ? "true" : "false"); }
void ic_show_char(ic_str *out, uint32_t v) { ic_str_push_char(out, v); }
void ic_show_str(ic_str *out, ic_str v) { ic_str_push(out, v); }
void ic_show_unit(ic_str *out, ic_unit v) {
  (void)v;
  ic_push_cstr(out, "()");
}

/* ------------------------------------------------------------------ console */

void ic_print(ic_str s) {
  if (ic_in_test) {
    ic_capture(s, false);
    return;
  }
  ic_order_output(s.ptr, s.len, NULL, 0);
  ic_in_output++;
  if (s.len) fwrite(s.ptr, 1, (size_t)s.len, stdout);
  ic_in_output--;
  ic_order_end();
}

void ic_println(ic_str s) {
  if (ic_in_test) {
    ic_capture(s, true);
    return;
  }
  ic_order_output(s.ptr, s.len, NULL, 0);
  ic_in_output++;
  flockfile(stdout); /* the line and its end in one step: other tasks print too */
  if (s.len) fwrite(s.ptr, 1, (size_t)s.len, stdout);
  fputc('\n', stdout);
  funlockfile(stdout);
  ic_in_output--;
  ic_order_end();
}

void ic_eprintln(ic_str s) {
  if (ic_in_test) {
    ic_capture(s, true);
    return;
  }
  ic_order_output(s.ptr, s.len, NULL, 0);
  fflush(stdout);
  flockfile(stderr);
  if (s.len) fwrite(s.ptr, 1, (size_t)s.len, stderr);
  fputc('\n', stderr);
  funlockfile(stderr);
  ic_order_end();
}

/* The text and a line end to standard error. (Not with `%s`, which would end at a NUL.) */
static void ic_say(ic_str text) {
  if (text.len > 0) fwrite(text.ptr, 1, (size_t)text.len, stderr);
  fputc('\n', stderr);
}

void ic_dbg(const char *loc, const char *text, ic_str shown) {
  ic_order_output(text, strlen(text), shown.ptr, shown.len);
  fflush(stdout);
  flockfile(stderr);
  fprintf(stderr, "[%s] %s = ", loc, text);
  ic_say(shown);
  funlockfile(stderr);
  ic_order_end();
}

void ic_swap(void *a, void *b, size_t size) {
  unsigned char *p = a, *q = b;
  if (p == q) return;
  for (size_t i = 0; i < size; i++) {
    unsigned char t = p[i];
    p[i] = q[i];
    q[i] = t;
  }
}

/* ------------------------------------------------------------------ host interfaces */

uint64_t ic_host_clock_now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_REALTIME, &ts);
  return (uint64_t)ts.tv_sec * 1000u + (uint64_t)ts.tv_nsec / 1000000u;
}

void ic_clock_sleep(uint64_t ms) {
  struct timespec ts;
  ts.tv_sec = (time_t)(ms / 1000u);
  ts.tv_nsec = (long)(ms % 1000u) * 1000000L;
  fflush(stdout);
  while (nanosleep(&ts, &ts) != 0) {
  }
}

/* xoshiro256** seeded once from the operating system */
static uint64_t ic_rand_state[4];
static bool ic_rand_seeded = false;

static uint64_t ic_rotl(uint64_t x, int k) { return (x << k) | (x >> (64 - k)); }

static pthread_mutex_t ic_rand_mu = PTHREAD_MUTEX_INITIALIZER;

uint64_t ic_random_u64(void) {
  ic_order_begin('u');
  pthread_mutex_lock(&ic_rand_mu);
  if (!ic_rand_seeded) {
    FILE *f = fopen("/dev/urandom", "rb");
    bool ok = f != NULL && fread(ic_rand_state, sizeof ic_rand_state, 1, f) == 1;
    if (f != NULL) fclose(f);
    if (!ok || (ic_rand_state[0] | ic_rand_state[1] | ic_rand_state[2] | ic_rand_state[3]) == 0) {
      uint64_t z = ic_host_clock_now_ms() ^ 0x9e3779b97f4a7c15u;
      for (int i = 0; i < 4; i++) {
        z += 0x9e3779b97f4a7c15u;
        uint64_t x = z;
        x = (x ^ (x >> 30)) * 0xbf58476d1ce4e5b9u;
        x = (x ^ (x >> 27)) * 0x94d049bb133111ebu;
        ic_rand_state[i] = x ^ (x >> 31);
      }
    }
    ic_record_seed(ic_rand_state);
    ic_rand_seeded = true;
  }
  uint64_t *s = ic_rand_state;
  uint64_t result = ic_rotl(s[1] * 5, 7) * 9;
  uint64_t t = s[1] << 17;
  s[2] ^= s[0];
  s[3] ^= s[1];
  s[1] ^= s[2];
  s[0] ^= s[3];
  s[2] ^= t;
  s[3] = ic_rotl(s[3], 45);
  pthread_mutex_unlock(&ic_rand_mu);
  ic_order_end();
  return result;
}

/* The length of the UTF-8 sequence at p, 0 if there is none; n > 0 bytes are left. */
static int ic_utf8_step(const uint8_t *p, uint64_t n) {
  uint8_t b = p[0];
  uint32_t cp;
  int extra;
  if (b < 0x80) return 1;
  if ((b & 0xe0) == 0xc0) {
    cp = b & 0x1f;
    extra = 1;
  } else if ((b & 0xf0) == 0xe0) {
    cp = b & 0x0f;
    extra = 2;
  } else if ((b & 0xf8) == 0xf0) {
    cp = b & 0x07;
    extra = 3;
  } else {
    return 0;
  }
  if (n <= (uint64_t)extra) return 0;
  for (int k = 1; k <= extra; k++) {
    if ((p[k] & 0xc0) != 0x80) return 0;
    cp = (cp << 6) | (p[k] & 0x3f);
  }
  /* overlong forms, surrogates, and values past the last scalar value */
  if ((extra == 1 && cp < 0x80) || (extra == 2 && cp < 0x800) || (extra == 3 && cp < 0x10000)) return 0;
  if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return 0;
  return extra + 1;
}

/* How many bytes at the start of p[0..n) are valid UTF-8 (n if all of them are). */
uint64_t ic_utf8_valid(const uint8_t *p, uint64_t n) {
  uint64_t i = 0;
  while (i < n) {
    uint64_t w;
    if (n - i >= 8 && (memcpy(&w, p + i, 8), (w & UINT64_C(0x8080808080808080)) == 0)) {
      i += 8;
      continue;
    }
    int step = ic_utf8_step(p + i, n - i);
    if (step == 0) return i;
    i += (uint64_t)step;
  }
  return n;
}

/* Text from outside the program: each byte that is not part of valid UTF-8 becomes U+FFFD. */
static ic_str ic_str_lossy(const uint8_t *p, uint64_t n) {
  uint64_t ok = ic_utf8_valid(p, n);
  if (ok == n) return ic_str_from_bytes(p, n);
  ic_str out = {0, 0, 0};
  while (n > 0) {
    ic_str_push_bytes(&out, (const char *)p, ok);
    p += ok;
    n -= ok;
    if (n == 0) break;
    ic_str_push_bytes(&out, "\xEF\xBF\xBD", 3);
    p++;
    n--;
    ok = ic_utf8_valid(p, n);
  }
  return out;
}

/* Standard input, read in blocks. A line that crosses a block is collected in `line`. */
bool ic_host_read_line(ic_str *out) {
  static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
  static uint8_t buf[65536]; /* guarded by lock, like the two positions */
  static size_t at = 0, end = 0;
  ic_str line = {0, 0, 0};
  bool any = false;
  pthread_mutex_lock(&lock);
  for (;;) {
    if (at == end) {
      fflush(stdout); /* a prompt has to be visible before the program waits */
      ssize_t got;
      do got = read(STDIN_FILENO, buf, sizeof buf);
      while (got < 0 && errno == EINTR);
      if (got <= 0) break;
      at = 0;
      end = (size_t)got;
    }
    any = true;
    uint8_t *from = buf + at;
    uint8_t *stop = memchr(from, '\n', end - at);
    size_t n = stop ? (size_t)(stop - from) : end - at;
    at += stop ? n + 1 : n;
    if (stop && line.len == 0) { /* the usual case: the whole line is in the buffer */
      if (n > 0 && from[n - 1] == '\r') n--;
      *out = ic_str_lossy(from, n);
      pthread_mutex_unlock(&lock);
      return true;
    }
    ic_str_push_bytes(&line, (const char *)from, n);
    if (stop) break;
  }
  pthread_mutex_unlock(&lock);
  if (!any) return false;
  if (line.len > 0 && line.ptr[line.len - 1] == '\r') line.len--;
  if (ic_utf8_valid(line.ptr, line.len) == line.len) {
    *out = line;
  } else {
    *out = ic_str_lossy(line.ptr, line.len);
    ic_free(line.ptr);
  }
  return true;
}

static int ic_argc = 0;
static char **ic_argv = NULL;

ic_list ic_host_env_args(void) {
  ic_list l = {0, 0, 0};
  for (int i = 1; i < ic_argc; i++) {
    ic_str a = ic_str_lossy((const uint8_t *)ic_argv[i], (uint64_t)strlen(ic_argv[i]));
    ic_list_push(&l, &a, sizeof a);
  }
  return l;
}

/* A NUL-terminated copy of s (the caller frees it); NULL if s contains a NUL byte. */
static char *ic_cstring(ic_str s) {
  if (s.len && memchr(s.ptr, 0, (size_t)s.len)) return NULL;
  char *c = ic_alloc(s.len + 1);
  if (s.len) memcpy(c, s.ptr, (size_t)s.len);
  c[s.len] = 0;
  return c;
}

bool ic_host_env_get(ic_str name, ic_str *out) {
  char *c = ic_cstring(name);
  if (!c) return false;
  const char *v = getenv(c);
  ic_free(c);
  if (!v) return false;
  *out = ic_str_lossy((const uint8_t *)v, (uint64_t)strlen(v));
  return true;
}

bool ic_host_fs_exists(ic_str path) {
  char *c = ic_cstring(path);
  if (!c) return false;
  bool ok = access(c, F_OK) == 0;
  ic_free(c);
  return ok;
}

/* Follows symbolic links, as reading the directory would. */
bool ic_host_fs_is_dir(ic_str path) {
  char *c = ic_cstring(path);
  if (!c) return false;
  struct stat st;
  bool ok = stat(c, &st) == 0 && S_ISDIR(st.st_mode);
  ic_free(c);
  return ok;
}

bool ic_host_fs_is_link(ic_str path) {
  char *c = ic_cstring(path);
  if (!c) return false;
  struct stat st;
  bool ok = lstat(c, &st) == 0 && S_ISLNK(st.st_mode);
  ic_free(c);
  return ok;
}

_Noreturn void ic_exit(int32_t code) {
  ic_order_last('E');
  fflush(stdout);
  fflush(stderr);
  ic_step_exits(code);
  exit((int)code);
}

/* ------------------------------------------------------------------ panics and asserts */

static _Noreturn void ic_fail(ic_str msg, const char *loc, bool is_panic) {
  /* one failing thread reports; the others that fail meanwhile wait here until the exit */
  static pthread_mutex_t fail_mu = PTHREAD_MUTEX_INITIALIZER;
  bool on_task = ic_on_task_thread != NULL && ic_on_task_thread();
  if (ic_in_test) {
    if (on_task) pthread_mutex_lock(&fail_mu);
    ic_test_detail.len = 0;
    if (is_panic) ic_push_cstr(&ic_test_detail, "panic: ");
    ic_str_push(&ic_test_detail, msg);
    ic_push_cstr(&ic_test_detail, "\n  at ");
    ic_push_cstr(&ic_test_detail, loc);
    ic_push_cstr(&ic_test_detail, "\n");
    /* A task cannot unwind into the runner, and a property trap cannot be left while tasks
     * still use this thread's stack: report and end the test's process. */
    if (on_task || (ic_on_task_thread != NULL && ic_fail_jmp != &ic_test_jmp && ic_live_tasks() > 0)) {
      pthread_mutex_lock(&ic_output_mu);
      ic_report_failure(ic_test_name);
      fflush(stdout);
      _exit(1);
    }
    longjmp(*ic_fail_jmp, 1);
  }
  ic_order_last('P');
  pthread_mutex_lock(&fail_mu);
  fflush(stdout);
  flockfile(stderr);
  fputs("panic: ", stderr);
  ic_say(msg);
  fprintf(stderr, "  at %s\n", loc);
  funlockfile(stderr);
  ic_step_ends("panic: ", msg.ptr, msg.len, loc);
  exit(70);
}

_Noreturn void ic_panic_str(ic_str msg, const char *loc) { ic_fail(msg, loc, true); }

_Noreturn void ic_panic(const char *msg, const char *loc) {
  ic_str s = {(uint8_t *)msg, (uint64_t)strlen(msg), 0};
  ic_fail(s, loc, true);
}

_Noreturn void ic_panic_overflow(const char *loc) { ic_panic("integer overflow", loc); }
_Noreturn void ic_panic_div_zero(const char *loc) { ic_panic("division by zero", loc); }
_Noreturn void ic_panic_shift(const char *loc) { ic_panic("shift count out of range", loc); }

_Noreturn void ic_assert_fail(const char *text, const char *loc, const ic_str *left, const ic_str *right,
                              const ic_str *msg) {
  ic_str m = {0, 0, 0};
  ic_push_cstr(&m, "assertion failed: ");
  ic_push_cstr(&m, text);
  if (msg) {
    ic_push_cstr(&m, "\n  message: ");
    ic_str_push(&m, *msg);
  }
  if (left && right) {
    ic_push_cstr(&m, "\n  left:  ");
    ic_str_push(&m, *left);
    ic_push_cstr(&m, "\n  right: ");
    ic_str_push(&m, *right);
  }
  /* outside a test a failed assert is a panic */
  ic_fail(m, loc, !ic_in_test);
}

_Noreturn void ic_main_error(ic_str shown) {
  fflush(stdout);
  fputs("error: ", stderr);
  ic_say(shown);
  fflush(stderr);
  ic_step_ends("error: ", shown.ptr, shown.len, NULL);
  exit(1);
}

_Noreturn void ic_test_error(ic_str shown, const char *loc) {
  ic_str m = {0, 0, 0};
  ic_push_cstr(&m, "error: ");
  ic_str_push(&m, shown);
  ic_fail(m, loc, false);
}

bool ic_test_trap(void (*fn)(void *ctx), void *ctx) {
  jmp_buf here;
  jmp_buf *outer = ic_fail_jmp;
  ic_fail_jmp = &here;
  /* volatile: read after longjmp */
  volatile bool returned = true;
  if (setjmp(here) == 0) {
    fn(ctx);
  } else {
    returned = false;
  }
  ic_fail_jmp = outer;
  return returned;
}

ic_str ic_test_failure(void) { return (ic_str){ic_test_detail.ptr, ic_test_detail.len, 0}; }

uint64_t ic_test_output_length(void) { return ic_test_output.len; }

void ic_test_output_truncate(uint64_t len) {
  if (len < ic_test_output.len) ic_test_output.len = len;
}

_Noreturn void ic_test_fail_report(ic_str report) {
  ic_test_detail.len = 0;
  ic_str_push(&ic_test_detail, report);
  ic_str_drop(&report);
  longjmp(*ic_fail_jmp, 1);
}

/* ------------------------------------------------------------------ files */

static void ic_set_reason(ic_str *reason, const char *text) {
  reason->len = 0;
  ic_push_cstr(reason, text);
}

bool ic_host_fs_read(ic_str path, ic_str *out, ic_str *reason) {
  char *c = ic_cstring(path);
  if (!c) {
    ic_set_reason(reason, "the path contains a NUL byte");
    return false;
  }
  FILE *f = fopen(c, "rb");
  ic_free(c);
  if (!f) {
    ic_set_reason(reason, strerror(errno));
    return false;
  }
  ic_str data = {0, 0, 0};
  char buf[65536];
  size_t n;
  while ((n = fread(buf, 1, sizeof buf, f)) > 0) ic_str_push_bytes(&data, buf, (uint64_t)n);
  bool failed = ferror(f) != 0;
  int err = errno;
  fclose(f);
  if (failed) {
    if (data.ptr) ic_free(data.ptr);
    ic_set_reason(reason, strerror(err));
    return false;
  }
  if (ic_utf8_valid(data.ptr, data.len) != data.len) {
    ic_free(data.ptr);
    ic_set_reason(reason, "the file is not valid UTF-8");
    return false;
  }
  *out = data;
  return true;
}

bool ic_host_fs_write(ic_str path, ic_str data, bool append, ic_str *reason) {
  char *c = ic_cstring(path);
  if (!c) {
    ic_set_reason(reason, "the path contains a NUL byte");
    return false;
  }
  FILE *f = fopen(c, append ? "ab" : "wb");
  ic_free(c);
  if (!f) {
    ic_set_reason(reason, strerror(errno));
    return false;
  }
  bool ok = data.len == 0 || fwrite(data.ptr, 1, (size_t)data.len, f) == (size_t)data.len;
  int err = errno;
  if (fclose(f) != 0 && ok) {
    ok = false;
    err = errno;
  }
  if (!ok) ic_set_reason(reason, strerror(err));
  return ok;
}

bool ic_host_fs_remove(ic_str path, ic_str *reason) {
  char *c = ic_cstring(path);
  if (!c) {
    ic_set_reason(reason, "the path contains a NUL byte");
    return false;
  }
  bool ok = remove(c) == 0;
  if (!ok) ic_set_reason(reason, strerror(errno));
  ic_free(c);
  return ok;
}

static int ic_cmp_names(const void *a, const void *b) {
  const ic_str *x = a, *y = b;
  uint64_t n = x->len < y->len ? x->len : y->len;
  int c = n ? memcmp(x->ptr, y->ptr, (size_t)n) : 0;
  if (c != 0) return c;
  return x->len < y->len ? -1 : x->len > y->len;
}

bool ic_host_fs_list(ic_str path, ic_list *out, ic_str *reason) {
  char *c = ic_cstring(path);
  if (!c) {
    ic_set_reason(reason, "the path contains a NUL byte");
    return false;
  }
  DIR *d = opendir(c);
  ic_free(c);
  if (!d) {
    ic_set_reason(reason, strerror(errno));
    return false;
  }
  ic_list names = {0, 0, 0};
  struct dirent *ent;
  while ((ent = readdir(d)) != NULL) {
    if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) continue;
    ic_str name = ic_str_lossy((const uint8_t *)ent->d_name, (uint64_t)strlen(ent->d_name));
    ic_list_push(&names, &name, sizeof name);
  }
  closedir(d);
  if (names.len > 1) qsort(names.ptr, (size_t)names.len, sizeof(ic_str), ic_cmp_names);
  *out = names;
  return true;
}

/* ------------------------------------------------------------------ parsing */

bool ic_str_from_utf8(ic_list bytes, ic_str *out) {
  if (ic_utf8_valid(bytes.ptr, bytes.len) != bytes.len) return false;
  *out = ic_str_from_bytes(bytes.ptr, bytes.len);
  return true;
}

/* An optional sign and decimal digits; false if there is anything else or the value does not fit 64 bits. */
static bool ic_parse_int(ic_str s, bool *negative, uint64_t *magnitude) {
  uint64_t i = 0;
  *negative = false;
  if (i < s.len && (s.ptr[i] == '-' || s.ptr[i] == '+')) {
    *negative = s.ptr[i] == '-';
    i++;
  }
  if (i == s.len) return false;
  uint64_t v = 0;
  for (; i < s.len; i++) {
    uint8_t ch = s.ptr[i];
    if (ch < '0' || ch > '9') return false;
    if (__builtin_mul_overflow(v, (uint64_t)10, &v) || __builtin_add_overflow(v, (uint64_t)(ch - '0'), &v)) return false;
  }
  *magnitude = v;
  return true;
}

#define IC_PARSE_SIGNED(T, NAME, TMAX)                                                             \
  bool ic_parse_##NAME(ic_str s, T *out) {                                                         \
    bool neg;                                                                                      \
    uint64_t m;                                                                                    \
    if (!ic_parse_int(s, &neg, &m)) return false;                                                  \
    if (m > (uint64_t)(TMAX) + (neg ? 1u : 0u)) return false;                                      \
    *out = neg ? (T)(-(int64_t)(m - 1) - 1) : (T)m;                                                \
    return true;                                                                                   \
  }
#define IC_PARSE_UNSIGNED(T, NAME, TMAX)                                                           \
  bool ic_parse_##NAME(ic_str s, T *out) {                                                         \
    bool neg;                                                                                      \
    uint64_t m;                                                                                    \
    if (!ic_parse_int(s, &neg, &m)) return false;                                                  \
    if ((neg && m != 0) || m > (uint64_t)(TMAX)) return false;                                     \
    *out = (T)m;                                                                                   \
    return true;                                                                                   \
  }
IC_PARSE_SIGNED(int8_t, i8, INT8_MAX)
IC_PARSE_SIGNED(int16_t, i16, INT16_MAX)
IC_PARSE_SIGNED(int32_t, i32, INT32_MAX)
IC_PARSE_SIGNED(int64_t, i64, INT64_MAX)
IC_PARSE_UNSIGNED(uint8_t, u8, UINT8_MAX)
IC_PARSE_UNSIGNED(uint16_t, u16, UINT16_MAX)
IC_PARSE_UNSIGNED(uint32_t, u32, UINT32_MAX)
IC_PARSE_UNSIGNED(uint64_t, u64, UINT64_MAX)

bool ic_parse_f64(ic_str s, double *out) {
  /* decimal notation only: digits, one `.`, an exponent; plus `inf` and `nan` are refused */
  if (s.len == 0 || s.len > 400) return false;
  bool digits = false;
  for (uint64_t i = 0; i < s.len; i++) {
    uint8_t ch = s.ptr[i];
    if (ch >= '0' && ch <= '9') digits = true;
    else if (ch != '-' && ch != '+' && ch != '.' && ch != 'e' && ch != 'E') return false;
  }
  if (!digits) return false;
  char buf[401];
  memcpy(buf, s.ptr, (size_t)s.len);
  buf[s.len] = 0;
  char *end = NULL;
  double v = strtod(buf, &end);
  if (end != buf + s.len) return false;
  *out = v;
  return true;
}

bool ic_parse_f32(ic_str s, float *out) {
  double v;
  if (!ic_parse_f64(s, &v)) return false;
  *out = (float)v;
  return true;
}

/* ------------------------------------------------------------------ program and test entry */

void ic_rt_init(int argc, char **argv) {
  ic_argc = argc;
  ic_argv = argv;
  static _Alignas(16) unsigned char signal_stack[IC_SIGNAL_STACK];
  ic_stack_guard main_guard; /* never left: main ends with the process */
  ic_stack_guard_enter(&main_guard, signal_stack, sizeof signal_stack);
  struct sigaction sa = {0};
  sa.sa_sigaction = ic_on_segv;
  sa.sa_flags = SA_SIGINFO | SA_ONSTACK;
  sigemptyset(&sa.sa_mask);
  sigaction(SIGSEGV, &sa, &ic_old_segv);
  sigaction(SIGBUS, &sa, &ic_old_bus);
}

int ic_rt_finish(void) {
  fflush(stdout);
  ic_step_ends("the program ends", NULL, 0, NULL);
  return 0;
}

/* Prints text with every line indented. */
static void ic_print_indented(ic_str s, const char *indent) {
  uint64_t start = 0;
  for (uint64_t i = 0; i <= s.len; i++) {
    if (i == s.len || s.ptr[i] == '\n') {
      if (i > start || i < s.len) {
        fputs(indent, stdout);
        fwrite(s.ptr + start, 1, (size_t)(i - start), stdout);
        fputc('\n', stdout);
      }
      start = i + 1;
    }
  }
}

static bool ic_run_test(const ic_test_case *test) {
  ic_test_detail.len = 0;
  ic_test_output.len = 0;
  ic_test_name = test->name;
  ic_in_test = true;
  /* volatile: read after longjmp */
  volatile bool ok = true;
  if (setjmp(ic_test_jmp) == 0) {
    test->fn();
  } else {
    ok = false;
  }
  ic_in_test = false;
  if (ok) printf("ok   %s\n", test->name);
  else ic_report_failure(test->name);
  fflush(stdout);
  return ok;
}

int ic_test_main(int argc, char **argv, const ic_test_case *cases, int count) {
  /* a buffer that exists already: the report of a stack overflow (ic_on_segv) must not allocate.
   * The output is flushed after every test. */
  static char out_buffer[65536];
  setvbuf(stdout, out_buffer, _IOFBF, sizeof out_buffer);
  const char *filter = NULL;
  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "-k") == 0 && i + 1 < argc) filter = argv[++i];
  }
  int passed = 0, failed = 0;
  for (int i = 0; i < count; i++) {
    if (filter && !strstr(cases[i].name, filter)) continue;
    fflush(stdout);
    pid_t child = fork();
    if (child == 0) {
      bool ok = ic_run_test(&cases[i]);
      fflush(stdout);
      _exit(ok ? 0 : 1);
    }
    int status = 0;
    while (child > 0 && waitpid(child, &status, 0) < 0 && errno == EINTR) {
    }
    if (child > 0 && WIFEXITED(status) && WEXITSTATUS(status) == 0) {
      passed++;
    } else {
      failed++;
      if (child < 0 || !WIFEXITED(status) || WEXITSTATUS(status) != 1)
        printf("FAIL %s\n    the test process crashed\n", cases[i].name);
    }
    fflush(stdout);
  }
  printf("tests: %d passed, %d failed\n", passed, failed);
  fflush(stdout);
  return failed == 0 ? 0 : 1;
}
