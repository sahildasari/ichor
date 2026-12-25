/* Ichor core runtime. See ic_rt.h. */
#define _POSIX_C_SOURCE 200809L
#include "ic_rt.h"

#include <time.h>

#include <setjmp.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* ------------------------------------------------------------------ test-runner state */

static bool ic_in_test = false;
static jmp_buf ic_test_jmp;
/* detail lines of the current test's failure */
static ic_str ic_test_detail = {0, 0, 0};
/* console output captured while a test runs */
static ic_str ic_test_output = {0, 0, 0};

/* ------------------------------------------------------------------ allocation */

void *ic_alloc(uint64_t size) {
  void *p = malloc(size ? (size_t)size : 1);
  if (!p) {
    fputs("panic: out of memory\n", stderr);
    exit(70);
  }
  return p;
}

void *ic_realloc(void *p, uint64_t size) {
  void *q = realloc(p, size ? (size_t)size : 1);
  if (!q) {
    fputs("panic: out of memory\n", stderr);
    exit(70);
  }
  return q;
}

void ic_free(void *p) { free(p); }

/* ------------------------------------------------------------------ strings */

static void ic_str_reserve(ic_str *s, uint64_t extra) {
  uint64_t need = s->len + extra;
  if (need < s->len) {
    fputs("panic: string too large\n", stderr);
    exit(70);
  }
  if (s->cap >= need && s->cap != 0) return;
  uint64_t cap = s->cap ? s->cap * 2 : 16;
  if (cap < need) cap = need;
  /* Always a fresh buffer; the old one is deliberately NOT released. Until the move checker
     exists (M2), a program can still read a string after moving it (`let b = a`), and both
     variables then share one buffer: releasing it here would be a use-after-free. Once moves
     are checked, a heap-owned buffer (cap != 0) can be grown with ic_realloc instead. */
  uint8_t *p = ic_alloc(cap);
  if (s->len) memcpy(p, s->ptr, (size_t)s->len);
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

void ic_str_push_char(ic_str *s, uint32_t c) {
  uint8_t buf[4];
  int n = ic_utf8_encode(c, buf);
  ic_str_push_bytes(s, (const char *)buf, (uint64_t)n);
}

void ic_str_clear(ic_str *s) { s->len = 0; }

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
  if (sub.len > s.len) return -1;
  for (uint64_t i = from; i + sub.len <= s.len; i++) {
    if (s.ptr[i] == sub.ptr[0] && memcmp(s.ptr + i, sub.ptr, (size_t)sub.len) == 0) return (int64_t)i;
  }
  return -1;
}

bool ic_str_contains(ic_str s, ic_str sub) { return ic_str_find_from(s, sub, 0) >= 0; }

bool ic_str_starts_with(ic_str s, ic_str p) {
  return p.len <= s.len && (p.len == 0 || memcmp(s.ptr, p.ptr, (size_t)p.len) == 0);
}

bool ic_str_ends_with(ic_str s, ic_str p) {
  return p.len <= s.len && (p.len == 0 || memcmp(s.ptr + (s.len - p.len), p.ptr, (size_t)p.len) == 0);
}

static bool ic_is_space(uint8_t c) { return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\v' || c == '\f'; }

ic_str ic_str_trim(ic_str s) {
  uint64_t a = 0, b = s.len;
  while (a < b && ic_is_space(s.ptr[a])) a++;
  while (b > a && ic_is_space(s.ptr[b - 1])) b--;
  return ic_str_from_bytes(s.ptr + a, b - a);
}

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

ic_str ic_str_slice(ic_str s, uint64_t a, uint64_t b, const char *loc) {
  if (a > b || b > s.len) {
    char msg[128];
    snprintf(msg, sizeof msg, "slice %llu..%llu is out of range for a string of length %llu",
             (unsigned long long)a, (unsigned long long)b, (unsigned long long)s.len);
    ic_panic(msg, loc);
  }
  if (!ic_utf8_is_boundary(s, a) || !ic_utf8_is_boundary(s, b)) {
    ic_panic("slice is not on a char boundary", loc);
  }
  return ic_str_from_bytes(s.ptr + a, b - a);
}

uint8_t ic_str_byte(ic_str s, uint64_t i, const char *loc) {
  if (i >= s.len) {
    char msg[128];
    snprintf(msg, sizeof msg, "index out of bounds: byte %llu of a string of length %llu",
             (unsigned long long)i, (unsigned long long)s.len);
    ic_panic(msg, loc);
  }
  return s.ptr[i];
}

/* ------------------------------------------------------------------ Show */

static void ic_push_cstr(ic_str *out, const char *s) { ic_str_push_bytes(out, s, (uint64_t)strlen(s)); }

void ic_show_i64(ic_str *out, int64_t v) {
  char buf[32];
  int n = snprintf(buf, sizeof buf, "%lld", (long long)v);
  ic_str_push_bytes(out, buf, (uint64_t)n);
}

void ic_show_u64(ic_str *out, uint64_t v) {
  char buf[32];
  int n = snprintf(buf, sizeof buf, "%llu", (unsigned long long)v);
  ic_str_push_bytes(out, buf, (uint64_t)n);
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
  char sci[40];
  int max = single ? 9 : 17;
  for (int prec = 1; prec <= max; prec++) {
    snprintf(sci, sizeof sci, "%.*e", prec - 1, v);
    if (single ? (strtof(sci, NULL) == (float)v) : (strtod(sci, NULL) == v)) break;
  }
  /* sci is [-]d[.ddd]e[+-]XX : split into digits and exponent */
  char digits[24];
  int nd = 0;
  const char *p = sci;
  bool neg = false;
  if (*p == '-') {
    neg = true;
    p++;
  }
  for (; *p && *p != 'e'; p++) {
    if (*p != '.') digits[nd++] = *p;
  }
  int e10 = atoi(p + 1);
  while (nd > 1 && digits[nd - 1] == '0') nd--;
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
    ic_str_push(&ic_test_output, s);
    return;
  }
  if (s.len) fwrite(s.ptr, 1, (size_t)s.len, stdout);
}

void ic_println(ic_str s) {
  if (ic_in_test) {
    ic_str_push(&ic_test_output, s);
    ic_str_push_bytes(&ic_test_output, "\n", 1);
    return;
  }
  if (s.len) fwrite(s.ptr, 1, (size_t)s.len, stdout);
  fputc('\n', stdout);
}

void ic_eprintln(ic_str s) {
  if (ic_in_test) {
    ic_str_push(&ic_test_output, s);
    ic_str_push_bytes(&ic_test_output, "\n", 1);
    return;
  }
  fflush(stdout);
  if (s.len) fwrite(s.ptr, 1, (size_t)s.len, stderr);
  fputc('\n', stderr);
}

void ic_dbg(const char *loc, const char *text, ic_str shown) {
  fflush(stdout);
  fprintf(stderr, "[%s] %s = %.*s\n", loc, text, (int)shown.len, (const char *)shown.ptr);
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

uint64_t ic_clock_now_ms(void) {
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

uint64_t ic_random_u64(void) {
  if (!ic_rand_seeded) {
    FILE *f = fopen("/dev/urandom", "rb");
    bool ok = f != NULL && fread(ic_rand_state, sizeof ic_rand_state, 1, f) == 1;
    if (f != NULL) fclose(f);
    if (!ok || (ic_rand_state[0] | ic_rand_state[1] | ic_rand_state[2] | ic_rand_state[3]) == 0) {
      uint64_t z = ic_clock_now_ms() ^ 0x9e3779b97f4a7c15u;
      for (int i = 0; i < 4; i++) {
        z += 0x9e3779b97f4a7c15u;
        uint64_t x = z;
        x = (x ^ (x >> 30)) * 0xbf58476d1ce4e5b9u;
        x = (x ^ (x >> 27)) * 0x94d049bb133111ebu;
        ic_rand_state[i] = x ^ (x >> 31);
      }
    }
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
  return result;
}

_Noreturn void ic_exit(int32_t code) {
  fflush(stdout);
  fflush(stderr);
  exit((int)code);
}

/* ------------------------------------------------------------------ panics and asserts */

static _Noreturn void ic_fail(ic_str msg, const char *loc, bool is_panic) {
  if (ic_in_test) {
    ic_test_detail.len = 0;
    if (is_panic) ic_push_cstr(&ic_test_detail, "panic: ");
    ic_str_push(&ic_test_detail, msg);
    ic_push_cstr(&ic_test_detail, "\n  at ");
    ic_push_cstr(&ic_test_detail, loc);
    ic_push_cstr(&ic_test_detail, "\n");
    longjmp(ic_test_jmp, 1);
  }
  fflush(stdout);
  fprintf(stderr, "panic: %.*s\n  at %s\n", (int)msg.len, (const char *)msg.ptr, loc);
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

/* ------------------------------------------------------------------ program and test entry */

void ic_rt_init(int argc, char **argv) {
  (void)argc;
  (void)argv;
}

int ic_rt_finish(void) {
  fflush(stdout);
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

int ic_test_main(int argc, char **argv, const ic_test_case *cases, int count) {
  const char *filter = NULL;
  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "-k") == 0 && i + 1 < argc) filter = argv[++i];
  }
  int passed = 0, failed = 0;
  for (int i = 0; i < count; i++) {
    if (filter && !strstr(cases[i].name, filter)) continue;
    ic_test_detail.len = 0;
    ic_test_output.len = 0;
    ic_in_test = true;
    /* volatile: read after longjmp */
    volatile bool ok = true;
    if (setjmp(ic_test_jmp) == 0) {
      cases[i].fn();
    } else {
      ok = false;
    }
    ic_in_test = false;
    if (ok) {
      passed++;
      printf("ok   %s\n", cases[i].name);
    } else {
      failed++;
      printf("FAIL %s\n", cases[i].name);
      ic_print_indented(ic_test_detail, "    ");
      if (ic_test_output.len) {
        fputs("    output:\n", stdout);
        ic_print_indented(ic_test_output, "      ");
      }
    }
    fflush(stdout);
  }
  printf("tests: %d passed, %d failed\n", passed, failed);
  fflush(stdout);
  return failed == 0 ? 0 : 1;
}
