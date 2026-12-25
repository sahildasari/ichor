/* ic_tape.h -- the engine behind Ichor property tests (SPEC.md section 11).
 *
 * This file is self-contained: it does not depend on ic_rt.h and exports no
 * macros other than the IC_TAPE_* / IC_PROP_* / IC_SHRINK_* constants below.
 *
 * ============================================================================
 *  THE IDEA
 * ============================================================================
 * Every generated value is drawn from a TAPE: a sequence of `uint64_t`
 * CHOICES. A tape is in one of two modes:
 *
 *   generate  draws come from a seeded PRNG and each one is recorded;
 *   replay    draws are read back from a buffer of choices. When the buffer
 *             runs out every further draw reads 0.
 *
 * A generator is ordinary code that calls the draw functions below. Because a
 * value is a pure function of the choices that produced it, a failing case can
 * be made smaller by editing its choice sequence and replaying it: delete
 * choices, lower them, and keep any edit after which the test still fails.
 * Generators therefore need no hand-written shrinker.
 *
 * "Smaller" is the SHORTLEX order: a shorter sequence is smaller; sequences of
 * equal length compare lexicographically. Every draw function is built so
 * that a smaller choice means a simpler value and choice 0 means the simplest
 * value (0, false, the bound nearest zero, 'a', "stop the collection", the
 * first variant). The empty tape -- every draw reads 0 -- is the simplest case
 * of all, and generators MUST terminate on it (see "Recursive types").
 *
 * ============================================================================
 *  QUICK START (what generated code for one `prop` looks like)
 * ============================================================================
 *
 *     // prop "sum is small" (xs: List<i64>, n: u64 in 0..=500) { ... }
 *     static int prop_body(ic_tape *t, void *ctx) {
 *         List xs = list_new();
 *         for (uint64_t i = 0; ic_tape_more(t, i, 0, IC_TAPE_NO_MAX); i++)
 *             list_push(&xs, ic_tape_i64(t));
 *         uint64_t n = ic_tape_u64_in(t, 0, 500);
 *         // assume(c):  if (!c) { ic_tape_discard(t); cleanup; return IC_PROP_DISCARD; }
 *         // assert(c):  if (!c) { record message; cleanup; return IC_PROP_FAIL; }
 *         return IC_PROP_PASS;
 *     }
 *
 *     ic_prop_config cfg = {0};                 // all-zero means "defaults"
 *     cfg.seed = ic_tape_seed_from_str(name, strlen(name));   // or --seed N
 *     ic_prop_result r;
 *     if (ic_prop_run(&cfg, prop_body, ctx, &r) == IC_PROP_FAILED) {
 *         ctx->verbose = true;                  // caller's own switch
 *         ic_prop_replay(&r, prop_body, ctx);   // minimal case, once more
 *         // print r.seed as "the seed to replay"
 *     }
 *     ic_prop_result_free(&r);
 *
 * ============================================================================
 *  THE TEST CALLBACK
 * ============================================================================
 *   int test(ic_tape *t, void *ctx)
 *
 * draws its inputs from `t`, runs the property and returns IC_PROP_PASS (0),
 * IC_PROP_FAIL (1) or IC_PROP_DISCARD (2). Any other value counts as FAIL.
 * Calling ic_tape_discard(t) at any point makes the case a DISCARD whatever
 * the callback returns, so `assume` can be either a call or a return value.
 *
 * Requirements on the callback:
 *   - It must be DETERMINISTIC: the same choices must give the same outcome.
 *     (If the failing case does not fail again when replayed, shrinking is
 *     skipped and the result is flagged `flaky`.)
 *   - It must draw all values through the tape it is given, and it must
 *     return normally (a panic inside the property body has to be caught by
 *     the caller's own mechanism and turned into IC_PROP_FAIL). It may be
 *     called a few thousand times, so it should not print: enable output only
 *     for the final ic_prop_replay.
 *   - It owns and must free whatever it generates. The tape owns nothing the
 *     callback has to release.
 *
 * ============================================================================
 *  WHICH DRAW FOR WHICH ICHOR TYPE
 * ============================================================================
 *   bool                 ic_tape_bool(t, 0.5)
 *   u8 u16 u32           ic_tape_u64_in(t, 0, T.MAX)
 *   u64                  ic_tape_u64(t)
 *   i8 i16 i32           ic_tape_i64_in(t, T.MIN, T.MAX)
 *   i64                  ic_tape_i64(t)
 *   `x: T in a..=b`      ic_tape_u64_in / ic_tape_i64_in (t, a, b)
 *   `x: T in a..b`       the same with hi = b - 1. The range must not be
 *                        empty: lo > hi is a panic, so check it first.
 *   f64 / f32            ic_tape_f64(t) / ic_tape_f32(t)
 *   char                 ic_tape_char(t)
 *   str                  a collection loop of ic_tape_char
 *   List / Set / Map     for (i = 0; ic_tape_more(t, i, min, max); i++) { element }
 *   Option<T>            ic_tape_bool(t, 0.8) ? Some(gen T) : None
 *   Result<T, E>         ic_tape_draw(t, 1) == 0 ? Ok(gen T) : Err(gen E)
 *   enum with n variants ic_tape_draw(t, n - 1) picks the variant by index;
 *                        index 0 is what a failing case shrinks toward
 *   tuple / struct / Box generate the fields in declaration order
 *   assume(c)            ic_tape_discard(t) and leave the body
 *
 * Every draw function uses exactly ONE choice per call -- also when the
 * result is forced, such as ic_tape_draw(t, 0) or ic_tape_more below its
 * minimum -- except ic_tape_f64/ic_tape_f32 and their _finite forms, which
 * use TWO (magnitude code, then sign). ic_tape_span_begin/end and
 * ic_tape_discard use none. So the choices of one value stay in place when
 * a value before it changes, as long as the generator draws the same things.
 *
 * Recursive types. A generator must terminate when every draw reads 0. Since
 * ic_tape_draw(t, n - 1) reads 0 on an exhausted tape, it is enough that the
 * variant with index 0 -- or, for enums whose first declared variant is
 * recursive, whichever variant the generator maps index 0 to -- does not
 * contain the type itself. The tape enforces termination of generation for
 * such generators: once a case has recorded its budget of choices (see
 * ic_tape_set_size) all further draws read 0. A generator that still does not
 * stop is reported with a panic after IC_TAPE_HARD_MAX_DRAWS draws.
 *
 * Spans (optional, improves shrinking). ic_tape_more already tells the
 * shrinker where each collection element begins and ends. For other
 * structure, bracket the draws of one value with ic_tape_span_begin(t) /
 * ic_tape_span_end(t). The shrinker then tries to delete the whole span and
 * to replace a span by a span nested directly inside it. Bracketing each
 * value of a recursive type lets a tree shrink to one of its subtrees.
 * Spans never affect which values are generated.
 *
 * ============================================================================
 *  DETERMINISM, THREADS, MEMORY, ERRORS
 * ============================================================================
 * - For a given seed and size the sequence of choices and values is the same
 *   on every platform with IEEE-754 binary32/binary64 floats: the PRNG is
 *   xoshiro256** seeded through splitmix64, bounded draws use mask-and-reject,
 *   and no library function with platform-dependent results is used.
 * - There is no global state. A tape must be used by one thread at a time;
 *   different tapes, and concurrent ic_prop_run / ic_shrink calls, are
 *   independent.
 * - ic_tape.c allocates through IC_MALLOC / IC_REALLOC / IC_FREE (defaults:
 *   malloc / realloc / free) and reports fatal misuse and out-of-memory
 *   through IC_PANIC(msg) (default: print "panic: <msg>" to stderr and
 *   exit(70)). Each is defined in ic_tape.c under #ifndef, so override them
 *   with -D on the compiler command line when building ic_tape.c, or define
 *   IC_TAPE_CONFIG_H to the name of a header that defines them (it is
 *   included first). IC_PANIC must not return.
 * - Panics raised here: a draw with lo > hi or min > max, a generator that
 *   does not terminate, out of memory, a NULL test callback.
 */
#ifndef IC_TAPE_H
#define IC_TAPE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* ---------------------------------------------------------------- limits -- */

#define IC_TAPE_DEFAULT_SIZE        30u      /* size of a tape that was never given one   */
#define IC_TAPE_MAX_SIZE            1000u    /* ic_tape_set_size clamps to this           */
#define IC_TAPE_DEFAULT_MAX_CHOICES 8192u    /* most choices one generated case records   */
#define IC_TAPE_HARD_MAX_DRAWS      (UINT64_C(1) << 26) /* then: panic, non-terminating  */
#define IC_TAPE_NO_MAX              UINT64_MAX          /* "no maximum" for ic_tape_more */
#define IC_TAPE_MAX_OPEN_SPANS      32       /* deeper spans are ignored, not an error    */

#define IC_PROP_DEFAULT_CASES        100u
#define IC_PROP_DEFAULT_MAX_SIZE     100u
#define IC_PROP_DEFAULT_MAX_DISCARD_RATIO 10u
#define IC_SHRINK_DEFAULT_BUDGET     2000u

/* ------------------------------------------------------------------ tape -- */

typedef struct ic_tape_span {
    size_t  start, end;      /* choices [start, end) */
    uint8_t kind;            /* 0 collection element, 1 explicit span, 2 stop flag */
} ic_tape_span;

/* A tape. Allocate it anywhere (usually on the stack), initialise it with one
 * of the two init functions, and release it with ic_tape_free. The fields are
 * private: use the functions. */
typedef struct ic_tape {
    uint64_t        s[4];            /* xoshiro256** state                    */
    const uint64_t *in;              /* replay: borrowed input                */
    size_t          in_len, in_pos;
    uint64_t       *rec;             /* choices recorded so far (owned)       */
    size_t          len, cap;
    ic_tape_span   *spans;           /* closed spans, in closing order (owned)*/
    size_t          nspans, spans_cap;
    size_t          open[IC_TAPE_MAX_OPEN_SPANS];
    uint8_t         open_kind[IC_TAPE_MAX_OPEN_SPANS];
    uint32_t        depth;           /* open spans, may exceed the array      */
    size_t          limit;           /* generate: stop recording at this len  */
    uint64_t        draws;
    uint32_t        size, max_choices;
    uint8_t         mode;            /* 0 generate, 1 replay                  */
    bool            discarded;
} ic_tape;

/* Start a tape that generates from `seed`. Size is IC_TAPE_DEFAULT_SIZE. */
void ic_tape_init_generate(ic_tape *t, uint64_t seed);

/* Start a tape that replays `choices[0..n)`. The array is BORROWED: it must
 * stay valid and unchanged until ic_tape_free. `choices` may be NULL if n is
 * 0. Draws beyond the end read 0. A choice larger than the maximum the draw
 * allows is clamped to that maximum. */
void ic_tape_init_replay(ic_tape *t, const uint64_t *choices, size_t n);

/* Release what the tape owns. The tape may be re-initialised afterwards. */
void ic_tape_free(ic_tape *t);

/* The SIZE of a case, 0..IC_TAPE_MAX_SIZE (larger values are clamped). It
 * scales generation only -- replay ignores it except through ic_tape_size:
 *   - collections: ic_tape_more continues with probability size/(size+4), so
 *     the mean length is about size/4 (about 25 at size 100);
 *   - integers and floats: "small" values are drawn from [-size, size];
 *   - a generated case records at most min(max_choices, 64*size + 64) choices
 *     and reads 0 for every draw after that;
 *   - size 0 is special: every draw reads 0, i.e. the simplest case.
 * Call these two before the first draw. */
void     ic_tape_set_size(ic_tape *t, uint32_t size);
void     ic_tape_set_max_choices(ic_tape *t, uint32_t max_choices); /* 0 = default */
uint32_t ic_tape_size(const ic_tape *t);

/* ----------------------------------------------------------------- draws -- */

/* Uniform integer in [0, max]. Shrinks toward 0. Use it for variant indices
 * and any other "pick one of n" decision. */
uint64_t ic_tape_draw(ic_tape *t, uint64_t max);

/* Integer in [lo, hi]; panics if lo > hi. Shrinks toward the value nearest
 * zero inside the range. The order from simplest to least simple is
 *   unsigned:               lo, lo+1, ..., hi
 *   signed, lo >= 0:        lo, lo+1, ..., hi
 *   signed, hi <= 0:        hi, hi-1, ..., lo
 *   signed, lo < 0 < hi:    0, 1, 2, ..., hi, -1, -2, ..., lo
 * (a positive value is always simpler than a negative one, so a threshold
 * property shrinks exactly to its threshold on either side of zero).
 * Generation is uniform over the range for about a third of the draws; the
 * rest are edge cases and small or log-uniformly distributed magnitudes: lo,
 * hi, their neighbours, 0, 1, -1, powers of two and their neighbours, values
 * in [-size, size]. Ranges of fewer than 16 values are always uniform. */
uint64_t ic_tape_u64_in(ic_tape *t, uint64_t lo, uint64_t hi);
int64_t  ic_tape_i64_in(ic_tape *t, int64_t lo, int64_t hi);

/* Any 64-bit value: ic_tape_u64_in(t, 0, UINT64_MAX) and
 * ic_tape_i64_in(t, INT64_MIN, INT64_MAX). All 2^64 values can occur; 0, 1,
 * -1, MIN, MAX and powers of two (plus or minus one) occur often. */
uint64_t ic_tape_u64(ic_tape *t);
int64_t  ic_tape_i64(ic_tape *t);

/* true with probability `p` when generating; shrinks toward false.
 * p <= 0 (or NaN) always gives false, p >= 1 always gives true -- also in
 * replay, whatever the tape holds. */
bool ic_tape_bool(ic_tape *t, double p);

/* Collection lengths. Call before each element; `count` is the number of
 * elements generated so far for THIS collection (the number of times this
 * loop got `true`), and the loop must run until it gets `false`:
 *
 *     for (uint64_t i = 0; ic_tape_more(t, i, min, max); i++) { one element }
 *
 * Returns true while count < min, false once count >= max (pass
 * IC_TAPE_NO_MAX for "no maximum"), and otherwise a recorded continue-flag.
 * Panics if min > max. The flag and the element's own choices form one span,
 * so the shrinker removes whole elements. For Set and Map, count iterations,
 * not distinct keys. */
bool ic_tape_more(ic_tape *t, uint64_t count, uint64_t min, uint64_t max);

/* Any double / float, including -0.0, subnormals, infinities and NaN. One
 * draw in four is an edge value (0, 1, 0.5, 0.1, epsilon, the smallest
 * subnormal and normal, the largest finite value, 2^24/2^53 and other integer
 * conversion boundaries, infinity, NaN -- infinity and NaN each make up about
 * 3% of all draws); the rest are small integers, short binary fractions,
 * mid-range values and arbitrary bit patterns. NaN is always the single quiet
 * NaN with a clear sign bit.
 * Shrink order, simplest first: non-negative integers below 2^53 in
 * increasing order; then other finite values, larger exponents and more
 * fraction bits being less simple; then infinity; then NaN. A non-negative
 * value is simpler than its negation. Records two choices. */
double ic_tape_f64(ic_tape *t);
float  ic_tape_f32(ic_tape *t);

/* The same without infinities and NaN (they become the largest finite
 * magnitude). */
double ic_tape_f64_finite(ic_tape *t);
float  ic_tape_f32_finite(ic_tape *t);

/* A Unicode scalar value: 0..0x10FFFF, never a surrogate (0xD800..0xDFFF).
 * About three quarters of generated characters are ASCII, mostly printable;
 * the rest cover 2-, 3- and 4-byte UTF-8 and a few awkward code points
 * (U+0000, combining marks, zero-width joiner, BOM, U+FFFD, U+10FFFF).
 * Shrink order: a-z, A-Z, 0-9, space, ASCII punctuation, newline, tab, CR,
 * the other control characters, then code points from U+0080 upward. */
uint32_t ic_tape_char(ic_tape *t);

/* Write the UTF-8 encoding of `scalar` to out[0..4) and return its length
 * (1..4). No terminator is written. `scalar` must be a scalar value. */
size_t ic_tape_utf8_encode(uint32_t scalar, char out[4]);

/* ----------------------------------------------------- discard and spans -- */

/* Mark the current case as not satisfying the property's assumptions. The
 * drivers below then count the case as IC_PROP_DISCARD whatever the callback
 * returns. Draws keep working after a discard. */
void ic_tape_discard(ic_tape *t);
bool ic_tape_discarded(const ic_tape *t);

/* Bracket the draws that make up one value (see "Spans" above). Calls must
 * nest properly and balance within one collection element. Nesting deeper
 * than IC_TAPE_MAX_OPEN_SPANS and unbalanced ends are ignored. */
void ic_tape_span_begin(ic_tape *t);
void ic_tape_span_end(ic_tape *t);

/* The choices recorded so far, in canonical form: clamped to what each draw
 * accepted, with trailing zeros removed (they are implied). Replaying them
 * reproduces exactly the values drawn from `t`. The pointer is owned by the
 * tape and is invalidated by the next draw and by ic_tape_free. */
const uint64_t *ic_tape_choices(const ic_tape *t, size_t *n);

/* A stable 64-bit seed from a name (FNV-1a, then mixed). Use it to derive
 * the default seed of a property from its name. */
uint64_t ic_tape_seed_from_str(const char *s, size_t n);

/* --------------------------------------------------------------- testing -- */

enum { IC_PROP_PASS = 0, IC_PROP_FAIL = 1, IC_PROP_DISCARD = 2 };

typedef int (*ic_prop_fn)(ic_tape *t, void *ctx);

/* ---------------------------------------------------------------- shrink -- */

typedef struct ic_shrink_config {
    uint32_t budget;   /* most calls of the test; 0 = IC_SHRINK_DEFAULT_BUDGET */
    uint32_t size;     /* size given to every replay tape (see ic_tape_size)   */
} ic_shrink_config;

typedef struct ic_shrink_result {
    uint64_t *choices;     /* the smallest failing sequence found; owned, free */
    size_t    n;           /*   with ic_shrink_result_free                     */
    uint32_t  steps;       /* how many times a smaller failing case was found  */
    uint32_t  calls;       /* how many times the test was called               */
    bool      reproduced;  /* false: the input did not fail when replayed; the */
                           /*   input is returned unchanged and steps is 0     */
} ic_shrink_result;

/* Given a failing choice sequence, find a smaller one that still fails.
 *
 * The first call replays `choices` itself. If that does not report
 * IC_PROP_FAIL the input is returned as it is with reproduced = false.
 * Otherwise the result is a sequence on which `test` was observed to return
 * IC_PROP_FAIL: a passing or discarded candidate is never returned. The
 * search is deterministic and stops at a fixed point of its passes or when
 * the budget of test calls is used up, whichever comes first. The passes
 * (their order is not part of the contract): delete chunks of decreasing
 * size at every offset, delete spans, replace a span by a span nested inside
 * it, zero chunks, minimise each choice by bisection toward 0 and then in
 * strides of 1..16 (for values that only fail in one residue class), sort
 * small windows, move value from a choice to a later neighbour, lower two
 * neighbouring choices together. Candidates that were already tried are
 * remembered and not run again.
 *
 * What to expect: a list property shrinks to the fewest elements, each as
 * near zero as it can be (e.g. "sum < 100" over integers to [100], "no
 * element > 7" to [8], "is sorted" to [1, 0]). Where several values depend
 * on each other in a way none of the passes can follow (a * b >= 1000, say),
 * the result is a local minimum: no single pass can improve it, but another
 * failing case may be smaller.
 *
 * `cfg` may be NULL for the defaults (budget 2000, size 0). */
void ic_shrink(const uint64_t *choices, size_t n, ic_prop_fn test, void *ctx,
               const ic_shrink_config *cfg, ic_shrink_result *out);
void ic_shrink_result_free(ic_shrink_result *r);

/* ---------------------------------------------------------------- driver -- */

/* An all-zero config means "all defaults, seed 0". */
typedef struct ic_prop_config {
    uint64_t seed;               /* run seed: the same seed repeats the whole run */
    uint32_t cases;              /* cases that must pass; 0 = 100                 */
    uint32_t max_size;           /* size reached by the last case; 0 = 100        */
    uint32_t max_discard_ratio;  /* give up after cases * ratio discards; 0 = 10  */
    uint32_t shrink_budget;      /* test calls spent shrinking; 0 = 2000          */
    uint32_t max_choices;        /* per generated case; 0 = 8192                  */
    bool     no_shrink;          /* report the failing case as generated          */
} ic_prop_config;

typedef enum ic_prop_outcome {
    IC_PROP_OK = 0,       /* `cases` cases passed                              */
    IC_PROP_FAILED = 1,   /* a case failed; see the failure fields             */
    IC_PROP_GAVE_UP = 2   /* too many discards before `cases` cases passed     */
} ic_prop_outcome;

typedef struct ic_prop_result {
    ic_prop_outcome outcome;
    uint64_t  seed;           /* the run seed that was used                     */
    uint32_t  cases_passed;   /* cases that returned IC_PROP_PASS               */
    uint32_t  discards;       /* cases that were discarded                      */
    /* The rest is meaningful only when outcome == IC_PROP_FAILED. */
    uint32_t  fail_attempt;   /* 0-based index of the failing case in the run   */
    uint64_t  case_seed;      /* seed and size of the failing case as it was    */
    uint32_t  case_size;      /*   generated, before shrinking                  */
    uint64_t *choices;        /* the shrunk failing choice sequence; owned,     */
    size_t    n_choices;      /*   free with ic_prop_result_free                */
    size_t    n_original;     /* length of the sequence before shrinking        */
    uint32_t  shrink_steps;   /* times a smaller failing case was found         */
    uint32_t  shrink_calls;   /* test calls spent on shrinking                  */
    bool      flaky;          /* the failing case passed when replayed: nothing */
                              /*   was shrunk, `choices` is the original case   */
} ic_prop_result;

/* Run a property.
 *
 * Case number i (counting discarded cases too) is generated from a seed
 * derived from (cfg->seed, i) at size min(max_size, i * max_size / (cases-1)):
 * case 0 has size 0 and is therefore the simplest case (empty collections,
 * zeros), and sizes grow linearly up to max_size. With cases == 1 the single
 * case has size max_size.
 *
 * - All cases pass:  IC_PROP_OK.
 * - More than cases * max_discard_ratio cases are discarded before enough
 *   have passed:  IC_PROP_GAVE_UP, with the counts so far.
 * - A case fails:  it is shrunk with ic_shrink (unless no_shrink) and the
 *   outcome is IC_PROP_FAILED. `choices` then holds the minimal failing
 *   sequence; replay it with ic_prop_replay. The original, unshrunk case can
 *   be regenerated with ic_tape_init_generate(case_seed) + ic_tape_set_size(
 *   case_size) + ic_tape_set_max_choices(cfg->max_choices).
 *
 * `cfg` may be NULL (defaults, seed 0). `out` is fully written in every case
 * and must be released with ic_prop_result_free. The return value is
 * out->outcome. */
ic_prop_outcome ic_prop_run(const ic_prop_config *cfg, ic_prop_fn test, void *ctx,
                            ic_prop_result *out);

/* Run `test` once more on the failing case stored in `r` (outcome must be
 * IC_PROP_FAILED) and return IC_PROP_PASS / FAIL / DISCARD. Typically called
 * with a ctx that enables output, to print the shrunk arguments and the
 * failing assertion. */
int ic_prop_replay(const ic_prop_result *r, ic_prop_fn test, void *ctx);

/* Run `test` once on an explicit choice sequence at the given size. */
int ic_prop_replay_choices(const uint64_t *choices, size_t n, uint32_t size,
                           ic_prop_fn test, void *ctx);

void ic_prop_result_free(ic_prop_result *r);

#ifdef __cplusplus
}
#endif

#endif /* IC_TAPE_H */
