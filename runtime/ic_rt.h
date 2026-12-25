/*
 * Ichor core runtime: strings, panics, checked arithmetic, formatting, test-runner support.
 * Every generated program includes this header and links ic_rt.c.
 * C11; uses the GCC/Clang __builtin_*_overflow intrinsics.
 */
#ifndef IC_RT_H
#define IC_RT_H

#include <math.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* ------------------------------------------------------------------ basic types */

/* `()` */
typedef uint8_t ic_unit;

/*
 * `str`: owned, growable UTF-8 text. `cap == 0` means the bytes are not heap-owned (a string
 * literal or the empty string): such a string is never freed and is copied before it grows.
 */
typedef struct {
  uint8_t *ptr;
  uint64_t len;
  uint64_t cap;
} ic_str;

#define IC_STR(lit, n) ((ic_str){(uint8_t *)(lit), (n), 0})

/* ------------------------------------------------------------------ allocation */

void *ic_alloc(uint64_t size);
void *ic_realloc(void *p, uint64_t size);
void ic_free(void *p);

/* ------------------------------------------------------------------ panics */

/* Prints `panic: <msg>` and the location to stderr and exits with status 70
 * (inside a test: fails the current test instead). `loc` is "file:line". */
_Noreturn void ic_panic(const char *msg, const char *loc);
_Noreturn void ic_panic_str(ic_str msg, const char *loc);
_Noreturn void ic_panic_overflow(const char *loc);
_Noreturn void ic_panic_div_zero(const char *loc);
_Noreturn void ic_panic_shift(const char *loc);

/* A failed `assert`. `left`/`right` are the shown operands of a comparison, `msg` the
 * user's message; each may be NULL. */
_Noreturn void ic_assert_fail(const char *text, const char *loc, const ic_str *left, const ic_str *right,
                              const ic_str *msg);

/* ------------------------------------------------------------------ checked integer arithmetic */

#define IC_INT_COMMON(N, T, UT, BITS)                                                              \
  static inline T ic_add_##N(T a, T b, const char *loc) {                                          \
    T r;                                                                                           \
    if (__builtin_add_overflow(a, b, &r)) ic_panic_overflow(loc);                                  \
    return r;                                                                                      \
  }                                                                                                \
  static inline T ic_sub_##N(T a, T b, const char *loc) {                                          \
    T r;                                                                                           \
    if (__builtin_sub_overflow(a, b, &r)) ic_panic_overflow(loc);                                  \
    return r;                                                                                      \
  }                                                                                                \
  static inline T ic_mul_##N(T a, T b, const char *loc) {                                          \
    T r;                                                                                           \
    if (__builtin_mul_overflow(a, b, &r)) ic_panic_overflow(loc);                                  \
    return r;                                                                                      \
  }                                                                                                \
  static inline T ic_wadd_##N(T a, T b) {                                                          \
    T r;                                                                                           \
    (void)__builtin_add_overflow(a, b, &r);                                                        \
    return r;                                                                                      \
  }                                                                                                \
  static inline T ic_wsub_##N(T a, T b) {                                                          \
    T r;                                                                                           \
    (void)__builtin_sub_overflow(a, b, &r);                                                        \
    return r;                                                                                      \
  }                                                                                                \
  static inline T ic_wmul_##N(T a, T b) {                                                          \
    T r;                                                                                           \
    (void)__builtin_mul_overflow(a, b, &r);                                                        \
    return r;                                                                                      \
  }                                                                                                \
  static inline T ic_shl_##N(T a, T b, const char *loc) {                                          \
    if (b < 0 || (uint64_t)b >= BITS) ic_panic_shift(loc);                                         \
    return (T)((UT)a << (unsigned)b);                                                              \
  }                                                                                                \
  static inline T ic_shr_##N(T a, T b, const char *loc) {                                          \
    if (b < 0 || (uint64_t)b >= BITS) ic_panic_shift(loc);                                         \
    return (T)(a >> (unsigned)b);                                                                  \
  }                                                                                                \
  static inline T ic_min_##N(T a, T b) { return b < a ? b : a; }                                   \
  static inline T ic_max_##N(T a, T b) { return b > a ? b : a; }                                   \
  static inline T ic_clamp_##N(T x, T lo, T hi, const char *loc) {                                 \
    if (lo > hi) ic_panic("clamp: the lower bound is greater than the upper bound", loc);          \
    return x < lo ? lo : x > hi ? hi : x;                                                          \
  }                                                                                                \
  static inline T ic_pow_##N(T base, uint32_t exp, const char *loc) {                              \
    T r = 1;                                                                                       \
    while (exp > 0) {                                                                              \
      if (exp & 1u) {                                                                              \
        if (__builtin_mul_overflow(r, base, &r)) ic_panic_overflow(loc);                           \
      }                                                                                            \
      exp >>= 1;                                                                                   \
      if (exp > 0 && __builtin_mul_overflow(base, base, &base)) ic_panic_overflow(loc);            \
    }                                                                                              \
    return r;                                                                                      \
  }

#define IC_INT_SIGNED(N, T, UT, TMIN, TMAX, BITS)                                                  \
  IC_INT_COMMON(N, T, UT, BITS)                                                                    \
  static inline T ic_div_##N(T a, T b, const char *loc) {                                          \
    if (b == 0) ic_panic_div_zero(loc);                                                            \
    if (b == -1 && a == TMIN) ic_panic_overflow(loc);                                              \
    return (T)(a / b);                                                                             \
  }                                                                                                \
  static inline T ic_rem_##N(T a, T b, const char *loc) {                                          \
    if (b == 0) ic_panic_div_zero(loc);                                                            \
    if (b == -1) return 0;                                                                         \
    return (T)(a % b);                                                                             \
  }                                                                                                \
  static inline T ic_neg_##N(T a, const char *loc) {                                               \
    if (a == TMIN) ic_panic_overflow(loc);                                                         \
    return (T)(-a);                                                                                \
  }                                                                                                \
  static inline T ic_abs_##N(T a, const char *loc) {                                               \
    if (a == TMIN) ic_panic_overflow(loc);                                                         \
    return (T)(a < 0 ? -a : a);                                                                    \
  }                                                                                                \
  static inline T ic_sat_##N##_i(int64_t v) { return v < TMIN ? TMIN : v > TMAX ? TMAX : (T)v; }   \
  static inline T ic_sat_##N##_u(uint64_t v) { return v > (uint64_t)TMAX ? TMAX : (T)v; }          \
  static inline T ic_sat_##N##_f(double v) {                                                       \
    if (v != v) return 0;                                                                          \
    if (v <= (double)TMIN) return TMIN;                                                            \
    if (v >= (double)TMAX) return TMAX;                                                            \
    return (T)v;                                                                                   \
  }

#define IC_INT_UNSIGNED(N, T, TMAX, BITS)                                                          \
  IC_INT_COMMON(N, T, T, BITS)                                                                     \
  static inline T ic_div_##N(T a, T b, const char *loc) {                                          \
    if (b == 0) ic_panic_div_zero(loc);                                                            \
    return (T)(a / b);                                                                             \
  }                                                                                                \
  static inline T ic_rem_##N(T a, T b, const char *loc) {                                          \
    if (b == 0) ic_panic_div_zero(loc);                                                            \
    return (T)(a % b);                                                                             \
  }                                                                                                \
  static inline T ic_abs_##N(T a, const char *loc) {                                               \
    (void)loc;                                                                                     \
    return a;                                                                                      \
  }                                                                                                \
  static inline T ic_sat_##N##_i(int64_t v) {                                                      \
    return v < 0 ? 0 : (uint64_t)v > (uint64_t)TMAX ? TMAX : (T)v;                                 \
  }                                                                                                \
  static inline T ic_sat_##N##_u(uint64_t v) { return v > (uint64_t)TMAX ? TMAX : (T)v; }          \
  static inline T ic_sat_##N##_f(double v) {                                                       \
    if (v != v) return 0;                                                                          \
    if (v <= 0.0) return 0;                                                                        \
    if (v >= (double)TMAX) return TMAX;                                                            \
    return (T)v;                                                                                   \
  }

#if defined(__GNUC__)
#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wtype-limits"
#endif
IC_INT_SIGNED(i8, int8_t, uint8_t, INT8_MIN, INT8_MAX, 8)
IC_INT_SIGNED(i16, int16_t, uint16_t, INT16_MIN, INT16_MAX, 16)
IC_INT_SIGNED(i32, int32_t, uint32_t, INT32_MIN, INT32_MAX, 32)
IC_INT_SIGNED(i64, int64_t, uint64_t, INT64_MIN, INT64_MAX, 64)
IC_INT_UNSIGNED(u8, uint8_t, UINT8_MAX, 8)
IC_INT_UNSIGNED(u16, uint16_t, UINT16_MAX, 16)
IC_INT_UNSIGNED(u32, uint32_t, UINT32_MAX, 32)
IC_INT_UNSIGNED(u64, uint64_t, UINT64_MAX, 64)
#if defined(__GNUC__)
#pragma GCC diagnostic pop
#endif

static inline double ic_clamp_f64(double x, double lo, double hi, const char *loc) {
  if (!(lo <= hi)) ic_panic("clamp: the lower bound is greater than the upper bound", loc);
  return x < lo ? lo : x > hi ? hi : x;
}
static inline float ic_clamp_f32(float x, float lo, float hi, const char *loc) {
  if (!(lo <= hi)) ic_panic("clamp: the lower bound is greater than the upper bound", loc);
  return x < lo ? lo : x > hi ? hi : x;
}

/* three-way comparisons used by derived `Ord` */
#define IC_CMP(a, b) (((a) > (b)) - ((a) < (b)))

/* ------------------------------------------------------------------ strings */

ic_str ic_str_clone(ic_str s);
ic_str ic_str_concat(ic_str a, ic_str b);
bool ic_str_eq(ic_str a, ic_str b);
int ic_str_cmp(ic_str a, ic_str b);
bool ic_str_contains(ic_str s, ic_str sub);
bool ic_str_starts_with(ic_str s, ic_str prefix);
bool ic_str_ends_with(ic_str s, ic_str suffix);
ic_str ic_str_trim(ic_str s);
ic_str ic_str_to_upper(ic_str s);
ic_str ic_str_to_lower(ic_str s);
ic_str ic_str_repeat(ic_str s, uint64_t n, const char *loc);
ic_str ic_str_replace(ic_str s, ic_str from, ic_str to);
ic_str ic_str_slice(ic_str s, uint64_t a, uint64_t b, const char *loc);
uint8_t ic_str_byte(ic_str s, uint64_t i, const char *loc);
void ic_str_push(ic_str *s, ic_str t);
void ic_str_push_char(ic_str *s, uint32_t c);
void ic_str_clear(ic_str *s);
void ic_str_push_bytes(ic_str *s, const char *bytes, uint64_t n);

/* Encodes one Unicode scalar value as UTF-8 into buf (at least 4 bytes); returns the length. */
int ic_utf8_encode(uint32_t c, uint8_t *buf);
/* Is byte offset i of s on a character boundary? */
bool ic_utf8_is_boundary(ic_str s, uint64_t i);

/* ------------------------------------------------------------------ Show: append text to *out */

void ic_show_i64(ic_str *out, int64_t v);
void ic_show_u64(ic_str *out, uint64_t v);
void ic_show_f64(ic_str *out, double v);
void ic_show_f32(ic_str *out, float v);
void ic_show_bool(ic_str *out, bool v);
void ic_show_char(ic_str *out, uint32_t v);
void ic_show_str(ic_str *out, ic_str v);
void ic_show_unit(ic_str *out, ic_unit v);

/* ------------------------------------------------------------------ console */

void ic_print(ic_str s);
void ic_println(ic_str s);
void ic_eprintln(ic_str s);
void ic_dbg(const char *loc, const char *text, ic_str shown);

/* swap(&a, &b): exchanges two values of `size` bytes (the places never partly overlap) */
void ic_swap(void *a, void *b, size_t size);

/* host interfaces Clock, Random, Env (SPEC.md section 9) */
uint64_t ic_clock_now_ms(void);
void ic_clock_sleep(uint64_t ms);
uint64_t ic_random_u64(void);
_Noreturn void ic_exit(int32_t code);

/* ------------------------------------------------------------------ program and test entry */

void ic_rt_init(int argc, char **argv);
/* Flushes output; returns the process exit status. */
int ic_rt_finish(void);

typedef struct {
  const char *name;
  void (*fn)(void);
} ic_test_case;

/* Runs the tests (honouring `-k TEXT`), prints `ok`/`FAIL` lines and the summary line
 * `tests: N passed, M failed`; returns the exit status. */
int ic_test_main(int argc, char **argv, const ic_test_case *cases, int count);

#endif
