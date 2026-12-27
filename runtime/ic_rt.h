/*
 * Ichor core runtime: strings, panics, checked arithmetic, formatting, test-runner support.
 * Every generated program includes this header and links ic_rt.c.
 * C11; uses the GCC/Clang __builtin_*_overflow intrinsics.
 */
#ifndef IC_RT_H
#define IC_RT_H

#include <float.h>
#include <math.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

/*
 * ic_map.c reads this header as its configuration (-DIC_MAP_CONFIG_H='"ic_rt.h"'): the map
 * takes its memory from the runtime (ic_alloc / ic_realloc / ic_free).
 */
#ifdef IC_MAP_CONFIG_H
#define IC_MALLOC(size) ic_alloc((uint64_t)(size))
#define IC_REALLOC(ptr, size) ic_realloc((ptr), (uint64_t)(size))
#define IC_FREE(ptr) ic_free(ptr)
#endif

#include "ic_map.h"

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

/* See ic_mem.c. Running out of memory is a panic; these functions never return NULL. */
void *ic_alloc_slow(uint64_t size);
void *ic_alloc_zeroed(uint64_t size);
void *ic_realloc(void *p, uint64_t size);
void ic_free_slow(void *p);

#ifndef IC_POOLS
#if defined(__SANITIZE_ADDRESS__) || defined(__SANITIZE_THREAD__) || UINTPTR_MAX < UINT64_MAX
#define IC_POOLS 0
#else
#define IC_POOLS 1
#endif
#endif

#if IC_POOLS
#define IC_POOL_MAX 1024u              /* the largest block, in bytes */
#define IC_POOL_CLASSES (IC_POOL_MAX / 16)
#define IC_POOL_RUN ((uintptr_t)65536) /* one run holds blocks of one size */
#define IC_POOL_CHAIN 256u
/* A free block. The first of a shared chain also links to the next chain. */
typedef struct ic_pool_block {
  struct ic_pool_block *next, *chain;
} ic_pool_block;
typedef struct ic_pool_local {
  ic_pool_block *cur, *full;
  char *run, *run_end; /* the part of the thread's run that was never used */
  uint64_t count;      /* the length of cur, or more */
} ic_pool_local;
extern _Thread_local ic_pool_local ic_pools[IC_POOL_CLASSES];
extern uintptr_t ic_pool_base, ic_pool_size;
extern uint8_t ic_pool_class[];
void ic_pool_rotate(uint32_t c);

static inline void *ic_alloc(uint64_t size) {
  if (__builtin_expect(size - 1 < IC_POOL_MAX, 1)) {
    ic_pool_local *l = &ic_pools[(size - 1) / 16];
    ic_pool_block *b = l->cur;
    if (__builtin_expect(b != 0, 1)) {
      l->cur = b->next;
      l->count--;
      return b;
    }
  }
  return ic_alloc_slow(size);
}
static inline void ic_free(void *p) {
  uintptr_t at = (uintptr_t)p - ic_pool_base;
  if (__builtin_expect(at >= ic_pool_size, 0)) {
    ic_free_slow(p);
    return;
  }
  uint32_t c = ic_pool_class[at / IC_POOL_RUN];
  ic_pool_local *l = &ic_pools[c];
  ic_pool_block *b = (ic_pool_block *)p;
  b->next = l->cur;
  l->cur = b;
  if (__builtin_expect(++l->count >= IC_POOL_CHAIN, 0)) ic_pool_rotate(c);
}
#else
static inline void *ic_alloc(uint64_t size) { return ic_alloc_slow(size); }
static inline void ic_free(void *p) { ic_free_slow(p); }
#endif

/* ------------------------------------------------------------------ deep structures */

/*
 * Destroying a value of a recursive type (a long chain of boxes, closures that capture
 * closures) must not need stack in proportion to its depth. Each generated destructor that can
 * recurse goes through ic_drop_enter / ic_drop_leave: past IC_DROP_DEPTH nested levels it puts
 * the value on a list (ic_drop_later) that the outermost destructor empties.
 *
 * Where the compiler can see the whole recursion (no closures or maps in it), only its
 * outermost call does that: the levels below receive their depth as an argument, starting from
 * ic_drop_depth, and compare it with IC_DROP_DEPTH.
 */
#define IC_DROP_DEPTH 200
typedef void (*ic_drop_fn)(void *value);
extern _Thread_local uint32_t ic_drop_depth;
extern _Thread_local uint64_t ic_drop_waiting;
/* Takes the value (at most 32 bytes) at `value`; `fn` will destroy it. */
void ic_drop_later(ic_drop_fn fn, const void *value, size_t size);
void ic_drop_drain(void);
static inline bool ic_drop_enter(void) {
  if (ic_drop_depth >= IC_DROP_DEPTH) return false;
  ic_drop_depth++;
  return true;
}
static inline void ic_drop_leave(void) {
  if (ic_drop_depth == 1 && ic_drop_waiting != 0) ic_drop_drain();
  ic_drop_depth--;
}

/*
 * Any other recursion that is too deep (in the program, or in the generated clone / == / show
 * of a deep value) ends with `panic: stack overflow` and status 70: the guard page below the
 * stack is hit, and the signal handler, which runs on a stack of its own, reports it.
 * Every thread calls ic_stack_guard_enter with memory for that stack, and _leave at its end.
 */
#define IC_SIGNAL_STACK 65536
typedef struct ic_stack_guard {
  void *old_sp;
  size_t old_size;
  int old_flags;
} ic_stack_guard;
void ic_stack_guard_enter(ic_stack_guard *g, void *memory, size_t size);
void ic_stack_guard_leave(const ic_stack_guard *g);

/* ------------------------------------------------------------------ function values */

/*
 * A value of an `fn(..) -> R` type: a code pointer and an environment pointer. The code is
 * always called as `R code(void *env, args...)`; a named function used as a value gets a
 * generated thunk of that shape and a null environment.
 *
 * Every environment starts with an `ic_env_hdr`. The environment of an escaping closure is one
 * heap block (`ic_alloc`) that owns the captured values; `clone` makes a deep copy of it.
 * `drop` destroys the captures and frees the block (ic_closure_drop). The environment of a non-escaping closure lives on the stack of the function
 * that wrote the closure and holds pointers to the captured variables; its header is zero.
 */
typedef void (*ic_fnptr)(void);

typedef struct ic_env_hdr {
  void *(*clone)(const void *env);
  void (*drop)(void *env);
} ic_env_hdr;

typedef struct ic_closure {
  ic_fnptr fn;
  void *env;
} ic_closure;

void ic_closure_drop_void(void *closure);
/* Destroys a function value: an escaping environment destroys its captures and frees itself. */
static inline void ic_closure_drop(ic_closure *c) {
  if (c->env != 0 && ((ic_env_hdr *)c->env)->drop != 0) {
    if (ic_drop_enter()) {
      ((ic_env_hdr *)c->env)->drop(c->env);
      ic_drop_leave();
    } else {
      ic_drop_later(ic_closure_drop_void, c, sizeof *c);
    }
  }
  c->env = 0;
}

static inline ic_closure ic_closure_clone(ic_closure c) {
  if (c.env != 0 && ((ic_env_hdr *)c.env)->clone != 0) c.env = ((ic_env_hdr *)c.env)->clone(c.env);
  return c;
}

/*
 * Blocks that are never released, for containers. The compiler does not check moves yet
 * (milestone M2), so after `let b = a` both variables may still be used and share storage:
 * growing one of them must leave the other's storage intact. ic_keep_realloc therefore
 * returns a new block with the old contents and leaves the old block alone.
 */
void *ic_keep_alloc(size_t size);
void *ic_keep_realloc(void *p, size_t size);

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

/*
 * Unsigned + and -: the test is on the overflow flag, but the result is an ordinary sum or
 * difference, not the value the builtin computed (it is the same number and costs no second
 * addition). gcc knows the range of an ordinary sum and nothing about the other: this lets it
 * remove the checks and index checks that follow from earlier ones, and treat `i = i + 1` as a
 * loop counter.
 */
#define IC_INT_ADD_SUB_UNSIGNED(N, T)                                                              \
  static inline T ic_add_##N(T a, T b, const char *loc) {                                          \
    T unused;                                                                                      \
    if (__builtin_add_overflow(a, b, &unused)) ic_panic_overflow(loc);                             \
    return (T)(a + b);                                                                             \
  }                                                                                                \
  static inline T ic_sub_##N(T a, T b, const char *loc) {                                          \
    if (a < b) ic_panic_overflow(loc);                                                             \
    return (T)(a - b);                                                                             \
  }

#define IC_INT_ADD_SUB_SIGNED(N, T)                                                                \
  static inline T ic_add_##N(T a, T b, const char *loc) {                                          \
    T r;                                                                                           \
    if (__builtin_add_overflow(a, b, &r)) ic_panic_overflow(loc);                                  \
    return r;                                                                                      \
  }                                                                                                \
  static inline T ic_sub_##N(T a, T b, const char *loc) {                                          \
    T r;                                                                                           \
    if (__builtin_sub_overflow(a, b, &r)) ic_panic_overflow(loc);                                  \
    return r;                                                                                      \
  }

#define IC_INT_SIGNED(N, T, UT, TMIN, TMAX, BITS)                                                  \
  IC_INT_COMMON(N, T, UT, BITS)                                                                    \
  IC_INT_ADD_SUB_SIGNED(N, T)                                                                      \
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
  IC_INT_ADD_SUB_UNSIGNED(N, T)                                                                    \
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
/* -1, 0 or 1 for a negative, zero or positive int */
#define IC_SIGN(x) (((x) > 0) - ((x) < 0))
/* The tag of the `Ordering` of a negative, zero or positive int: Less, Equal, Greater. Written so
 * that gcc reduces a later `== Less` to the comparison that made x. */
static inline uint32_t ic_order(int x) { return x < 0 ? 0u : x == 0 ? 1u : 2u; }
#define IC_ORDER(a, b) ((uint32_t)((a) >= (b)) + (uint32_t)((a) > (b)))

/*
 * ic_fits_<T>_<i|u|f>(v): is the i64 / u64 / f64 value v exactly representable in T?
 * (`T.try(x)`, SPEC.md section 2.)
 */
#define IC_FITS_INT(N, T, TMIN, TMAX)                                                              \
  static inline bool ic_fits_##N##_i(int64_t v) {                                                  \
    return v >= (int64_t)TMIN && (v < 0 || (uint64_t)v <= (uint64_t)TMAX);                         \
  }                                                                                                \
  static inline bool ic_fits_##N##_u(uint64_t v) { return v <= (uint64_t)TMAX; }                   \
  static inline bool ic_fits_##N##_f(double v) {                                                   \
    /* (double)TMAX + 1.0 is the exact power of two above the range (also for 64 bits) */          \
    return v == trunc(v) && v >= (double)TMIN && v < (double)TMAX + 1.0;                           \
  }
IC_FITS_INT(i8, int8_t, INT8_MIN, INT8_MAX)
IC_FITS_INT(i16, int16_t, INT16_MIN, INT16_MAX)
IC_FITS_INT(i32, int32_t, INT32_MIN, INT32_MAX)
IC_FITS_INT(i64, int64_t, INT64_MIN, INT64_MAX)
IC_FITS_INT(u8, uint8_t, 0, UINT8_MAX)
IC_FITS_INT(u16, uint16_t, 0, UINT16_MAX)
IC_FITS_INT(u32, uint32_t, 0, UINT32_MAX)
IC_FITS_INT(u64, uint64_t, 0, UINT64_MAX)

/* a Unicode scalar value: no surrogates (there is no conversion from a float) */
static inline bool ic_fits_char_u(uint64_t v) { return v < 0xD800 || (v >= 0xE000 && v <= 0x10FFFF); }
static inline bool ic_fits_char_i(int64_t v) { return v >= 0 && ic_fits_char_u((uint64_t)v); }

static inline bool ic_fits_f64_i(int64_t v) {
  double d = (double)v;
  return d >= -9223372036854775808.0 && d < 9223372036854775808.0 && (int64_t)d == v;
}
static inline bool ic_fits_f64_u(uint64_t v) {
  double d = (double)v;
  return d < 18446744073709551616.0 && (uint64_t)d == v;
}
static inline bool ic_fits_f64_f(double v) {
  (void)v;
  return true;
}
static inline bool ic_fits_f32_i(int64_t v) {
  float d = (float)v;
  return d >= -9223372036854775808.0f && d < 9223372036854775808.0f && (int64_t)d == v;
}
static inline bool ic_fits_f32_u(uint64_t v) {
  float d = (float)v;
  return d < 18446744073709551616.0f && (uint64_t)d == v;
}
static inline bool ic_fits_f32_f(double v) {
  if (v != v || v == INFINITY || v == -INFINITY) return true;
  if (v > (double)FLT_MAX || v < -(double)FLT_MAX) return false;
  return (double)(float)v == v;
}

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
_Noreturn void ic_panic_byte(uint64_t i, uint64_t len, const char *loc);
static inline uint8_t ic_str_byte(ic_str s, uint64_t i, const char *loc) {
  if (__builtin_expect(i >= s.len, 0)) ic_panic_byte(i, s.len, loc);
  return (uint8_t)s.ptr[i];
}
void ic_str_push(ic_str *s, ic_str t);
void ic_str_push_char_slow(ic_str *s, uint32_t c);
/* An ASCII character into spare capacity (cap != 0, so the bytes are heap-owned) is one store. */
static inline void ic_str_push_char(ic_str *s, uint32_t c) {
  if (c < 0x80 && s->len < s->cap) s->ptr[s->len++] = (uint8_t)c;
  else ic_str_push_char_slow(s, c);
}
static inline void ic_str_clear(ic_str *s) { s->len = 0; }
void ic_str_push_bytes(ic_str *s, const char *bytes, uint64_t n);

/* Encodes one Unicode scalar value as UTF-8 into buf (at least 4 bytes); returns the length. */
int ic_utf8_encode(uint32_t c, uint8_t *buf);
/* Is byte offset i of s on a character boundary? */
bool ic_utf8_is_boundary(ic_str s, uint64_t i);

/* ------------------------------------------------------------------ List<T>, Box<T>, Map, Set */

/*
 * `List<T>`: `len` elements of one size, stored inline in `ptr`. The element type is erased:
 * every function that moves elements takes `size` = sizeof(T). Storage is never released
 * (see ic_keep_alloc), so a pointer to an element stays readable for the life of the program.
 */
typedef struct {
  void *ptr;
  uint64_t len;
  uint64_t cap;
} ic_list;

/* Uninitialised storage for n (not 0) elements. */
void *ic_list_alloc(uint64_t n, size_t size);
__attribute__((always_inline)) static inline ic_list ic_list_with_capacity(uint64_t cap, size_t size) {
  return (ic_list){cap ? ic_list_alloc(cap, size) : 0, 0, cap};
}
/* Storage holding n (not 0) copies of a value of `size` bytes. */
void *ic_list_fill(uint64_t n, const void *value, size_t size);
/* A list of n copies of a value that owns nothing. Inline, so that the C compiler sees the
 * length of the list where it is made, and can drop index checks against it. */
__attribute__((always_inline)) static inline ic_list ic_list_filled(uint64_t n, const void *value, size_t size) {
  return (ic_list){n ? ic_list_fill(n, value, size) : 0, n, n};
}
/* The same for a value that has to be cloned: clone(dst, src) makes the copy at dst. */
ic_list ic_list_filled_clone(uint64_t n, const void *value, size_t size, void (*clone)(void *, const void *));
/* Panics with "<what>: the index is i but the length is len". */
_Noreturn void ic_panic_index(const char *what, uint64_t i, uint64_t len, const char *loc);
/* Pointer to element i; panics when i >= len. Inline: it is the body of every `xs[i]`. */
static inline void *ic_list_at(ic_list *l, uint64_t i, size_t size, const char *loc) {
  if (__builtin_expect(i >= l->len, 0)) ic_panic_index("index out of range", i, l->len, loc);
  return (unsigned char *)l->ptr + i * size;
}
/* Makes room for `extra` more elements. */
void ic_list_reserve(ic_list *l, uint64_t extra, size_t size);
/* Inline: a push into spare capacity is one copy of known size. */
static inline void ic_list_push(ic_list *l, const void *elem, size_t size) {
  if (__builtin_expect(l->len >= l->cap, 0)) ic_list_reserve(l, 1, size);
  memcpy((unsigned char *)l->ptr + l->len * size, elem, size);
  l->len++;
}
/* Appends the elements of `other` (moved, in order). */
void ic_list_extend(ic_list *l, ic_list other, size_t size);
void ic_list_insert(ic_list *l, uint64_t i, const void *elem, size_t size, const char *loc);
/* Moves element i to *out and closes the gap; panics when i >= len. */
void ic_list_remove(ic_list *l, uint64_t i, void *out, size_t size, const char *loc);
/* Drops the elements from index n on (nothing happens when n >= len). */
void ic_list_truncate(ic_list *l, uint64_t n);
void ic_swap(void *a, void *b, size_t size);
static inline void ic_list_swap(ic_list *l, uint64_t i, uint64_t j, size_t size, const char *loc) {
  /* j first: loops that swap from both ends know i < j, which makes the check of i redundant */
  if (__builtin_expect(j >= l->len || i >= l->len, 0)) {
    ic_panic_index("swap index out of range", i >= l->len ? i : j, l->len, loc);
  }
  unsigned char *a = (unsigned char *)l->ptr + i * size;
  unsigned char *b = (unsigned char *)l->ptr + j * size;
  if (size <= 16) { /* the usual element: two fixed-size copies once `size` is known */
    unsigned char ta[16], tb[16];
    memcpy(ta, a, size);
    memcpy(tb, b, size);
    memcpy(a, tb, size);
    memcpy(b, ta, size);
  } else {
    ic_swap(a, b, size);
  }
}
void ic_list_reverse(ic_list *l, size_t size);
/*
 * Sorting: ic_sort.h defines a stable sort for one type. Equal integers cannot be told apart, so
 * long lists of them are sorted by their bytes: these return false, with the list unchanged,
 * where comparing is the better way.
 */
bool ic_sort_bytes_1(ic_list *l, bool is_signed);
bool ic_sort_bytes_2(ic_list *l, bool is_signed);
bool ic_sort_bytes_4(ic_list *l, bool is_signed);
bool ic_sort_bytes_8(ic_list *l, bool is_signed);
/* Sorts a List<str>. */
void ic_sort_str(ic_list *l);

/* Building blocks of List.sort_by (std/prelude.ic). They copy the bytes of elements without
 * destroying or cloning anything; the positions are in range by construction. */
static inline void ic_list_copy_to(const ic_list *l, ic_list *dst, uint64_t from, uint64_t to, uint64_t n, size_t size) {
  if (n) memcpy((unsigned char *)dst->ptr + to * size, (unsigned char *)l->ptr + from * size, (size_t)(n * size));
}
/* `other` has the capacity for all elements and holds a copy of each: it becomes the storage of
 * the list, and `other` an empty list with the old storage. */
static inline void ic_list_adopt(ic_list *l, ic_list *other) {
  ic_list t = *l;
  *l = (ic_list){other->ptr, t.len, other->cap};
  *other = (ic_list){t.ptr, 0, t.cap};
}
/* Moves element i to position `at` (at <= i); those between move up by one. */
void ic_list_move_down(ic_list *l, uint64_t i, uint64_t at, size_t size);
/* A `List<str>` joined with a separator. */
ic_str ic_list_join(ic_list l, ic_str sep);

/* `Box<T>`: a pointer to one heap value. */
typedef void *ic_box;
ic_box ic_box_new(const void *value, size_t size);

/*
 * Ownership (SPEC.md §6): the compiler destroys every owned value exactly once. These are the
 * primitives its generated drop functions use. `drop` destroys one element in place (NULL when
 * the element type owns nothing).
 */
typedef void (*ic_drop_fn)(void *elem);
/* Releases the buffer of a string (nothing for a literal: cap == 0). */
static inline void ic_str_drop(ic_str *s) {
  if (s->cap) ic_free(s->ptr);
}
/* Releases the storage of a list whose elements were already destroyed or moved out. */
static inline void ic_list_free(ic_list *l) {
  if (l->cap) ic_free(l->ptr);
}
/* Destroys the elements from index n on, then shortens the list. */
void ic_list_truncate_drop(ic_list *l, uint64_t n, size_t size, ic_drop_fn drop);
/* Releases the heap cell of a box whose contents were already destroyed or moved out. */
static inline void ic_box_free(ic_box b) { ic_free(b); }

/*
 * `Map<K, V>` and `Set<T>` are handles (`ic_map *`) to a heap map from ic_map.h, so every
 * copy of the handle sees the same entries.
 */
ic_map *ic_map_new(size_t key_size, size_t val_size);
/* A map whose keys are `str` (see ic_map_init_str). */
ic_map *ic_map_new_str(size_t key_size, size_t val_size);
/* The result of a lookup for `m[k]`: panics when the key is missing. */
_Noreturn void ic_map_no_key(const char *loc);
static inline void *ic_map_must(void *val, const char *loc) {
  if (__builtin_expect(val == 0, 0)) ic_map_no_key(loc);
  return val;
}
/* Destroys every entry (through `drop`, which may be NULL) and releases the map itself. */
void ic_map_destroy(ic_map *m, ic_map_drop_fn drop);
/* Removes a key that must be present, moving its key and value out. */

/* Feeds a string to a hasher (length, then bytes). */
static inline void ic_hash_str_into(ic_hasher *h, ic_str s) { ic_hasher_write_str(h, s.ptr, (size_t)s.len); }

/* str methods that produce lists, and their inverse */
ic_list ic_str_chars(ic_str s);
ic_list ic_str_bytes(ic_str s);
ic_list ic_str_split(ic_str s, ic_str sep);
ic_list ic_str_lines(ic_str s);
/*
 * The same without copying: the strings are views, whose bytes are those of `s` (cap == 0, like
 * the bytes of a literal). The compiler uses these where it can see that `s` stays as it is while
 * they exist (src/emit_view.ts). `sep` is not empty.
 */
ic_list ic_str_split_view(ic_str s, ic_str sep);
ic_list ic_str_lines_view(ic_str s);
/* The same pieces into caller storage: the count, or UINT64_MAX when they do not fit (the
 * caller makes the list the ordinary way then). The compiler emits this where the list is
 * only read (src/emit_view.ts): `ic_list{buf, n, 0}` is not heap storage, like a literal's. */
uint64_t ic_str_split_view_n(ic_str s, ic_str sep, ic_str *out, uint64_t cap);
uint64_t ic_str_lines_view_n(ic_str s, ic_str *out, uint64_t cap);
ic_str ic_str_trim_view(ic_str s);
ic_str ic_str_slice_view(ic_str s, uint64_t a, uint64_t b, const char *loc);
/* One piece at a time, starting with *pos == 0; false when there is none left. */
bool ic_str_next_line(ic_str s, uint64_t *pos, ic_str *line);
bool ic_str_next_part(ic_str s, ic_str sep, uint64_t *pos, ic_str *part);
bool ic_str_find(ic_str s, ic_str sub, uint64_t *at);
ic_str ic_str_from_chars(ic_list chars);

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

/* host interfaces Console, Clock, Random, Env, Fs, Net (SPEC.md section 9) */
/* How many of the n bytes at p, from the start, are valid UTF-8: n if all are. */
uint64_t ic_utf8_valid(const uint8_t *p, uint64_t n);
/* Reads one line from standard input without its line end; false at the end of input. */
bool ic_read_line(ic_str *out);
/* The command-line arguments after the program name, as a `List<str>`. */
ic_list ic_env_args(void);
bool ic_env_get(ic_str name, ic_str *out);
bool ic_fs_exists(ic_str path);
bool ic_fs_is_dir(ic_str path);
bool ic_fs_is_link(ic_str path);
uint64_t ic_clock_now_ms(void);
void ic_clock_sleep(uint64_t ms);
uint64_t ic_random_u64(void);
_Noreturn void ic_exit(int32_t code);
/* Fallible file operations: false on failure, with the reason stored in *reason. */
bool ic_fs_read(ic_str path, ic_str *out, ic_str *reason);
bool ic_fs_write(ic_str path, ic_str data, bool append, ic_str *reason);
bool ic_fs_remove(ic_str path, ic_str *reason);
/* The names in a directory (without `.` and `..`), sorted. */
bool ic_fs_list(ic_str path, ic_list *out, ic_str *reason);
/* One HTTP request. `headers` is name, value, name, value, ..; *out gets the headers of the
 * response in the same form and then its body. */
bool ic_net_send(ic_str url, ic_str method, ic_list headers, ic_str body, uint64_t timeout_ms, int64_t *status, ic_list *out,
                 ic_str *reason);

/* T.parse(s): the whole text must be a number that fits the type. */
bool ic_parse_i8(ic_str s, int8_t *out);
bool ic_parse_i16(ic_str s, int16_t *out);
bool ic_parse_i32(ic_str s, int32_t *out);
bool ic_parse_i64(ic_str s, int64_t *out);
bool ic_parse_u8(ic_str s, uint8_t *out);
bool ic_parse_u16(ic_str s, uint16_t *out);
bool ic_parse_u32(ic_str s, uint32_t *out);
bool ic_parse_u64(ic_str s, uint64_t *out);
bool ic_parse_f32(ic_str s, float *out);
bool ic_parse_f64(ic_str s, double *out);
/* str.from_utf8(bytes): false if the bytes (a List<u8>) are not valid UTF-8. */
bool ic_str_from_utf8(ic_list bytes, ic_str *out);

/* ------------------------------------------------------------------ capabilities and errors */

/* Handler evidence (SPEC.md section 9): what `with I = h { .. }` installs and what a function
 * that `uses I` receives as a hidden parameter. `self` points at the handler value, `vt` at
 * the table of the impl's methods for the interface (a generated `ic_vt_<Interface>`), and
 * `env` at the evidence the impl's own methods use: the handlers in scope at the `with`.
 * `busy` (interfaces with a method that takes a function value, else null) counts the calls of
 * such methods that are running: a closure handed to one can call back into the handler, which
 * must not modify itself under the running method's feet. While the running method itself may
 * modify the handler (`inout self`), the count holds IC_BUSY_WRITER and nothing may call back:
 * the closure may have been given a mutable borrow of a part of the handler. */
#define IC_BUSY_WRITER 0x80000000u

typedef struct ic_ev {
  void *self;
  const void *vt;
  const struct ic_ev *const *env;
  uint32_t *busy;
} ic_ev;

/* An error that escaped `main`: prints `error: <shown>` on stderr and exits with status 1. */
_Noreturn void ic_main_error(ic_str shown);
/* An error that escaped a test body (`?` / `raise` in a test): fails the test. */
_Noreturn void ic_test_error(ic_str shown, const char *loc);

/*
 * Support for property tests (ic_proptest.c), used inside a test.
 * ic_test_trap runs fn(ctx) catching panics, failed asserts and escaped errors: false if one
 * happened, and ic_test_failure() then describes it (a view, valid until the next failure).
 * The captured console output can be cut back to an earlier length. ic_test_fail_report
 * fails the current test with these detail lines and takes ownership of them.
 */
bool ic_test_trap(void (*fn)(void *ctx), void *ctx);
ic_str ic_test_failure(void);
uint64_t ic_test_output_length(void);
void ic_test_output_truncate(uint64_t len);
_Noreturn void ic_test_fail_report(ic_str report);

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
/* Called by programs that start tasks, before ic_test_main (each test runs in its own process).
 * `on_task_thread` says whether the caller is a task. */
void ic_test_isolate(bool (*on_task_thread)(void), size_t (*live_tasks)(void));
int ic_test_main(int argc, char **argv, const ic_test_case *cases, int count);

#endif
