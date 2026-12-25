/* White-box tests for runtime/ic_tape.c, and a test of its build hooks.
 *
 * This file defines IC_MALLOC / IC_REALLOC / IC_FREE / IC_PANIC and then
 * includes ic_tape.c itself, so it is compiled WITHOUT ic_tape.c on the
 * command line (see runtime/tests/README.md). It checks that every
 * allocation goes through the hooks and is released, that IC_PANIC receives
 * the misuse reports, and the internal encodings (float codes, signed ranges,
 * characters, spans). */
#include <float.h>
#include <setjmp.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static long live_blocks, total_allocs;
static long fail_after = -1;            /* >= 0: that many allocations succeed, then NULL */
static jmp_buf panic_jmp;
static const char *panic_msg;

static int hook_should_fail(void)
{
    if (fail_after < 0) return 0;
    if (fail_after == 0) return 1;
    fail_after--;
    return 0;
}

static void *hook_malloc(size_t n)
{
    void *p;
    if (hook_should_fail()) return NULL;
    p = malloc(n);
    if (p) {
        live_blocks++;
        total_allocs++;
    }
    return p;
}

static void *hook_realloc(void *old, size_t n)
{
    void *p;
    if (hook_should_fail()) return NULL;
    p = realloc(old, n);
    if (p && !old) live_blocks++;
    if (p) total_allocs++;
    return p;
}

static void hook_free(void *p)
{
    if (p) live_blocks--;
    free(p);
}

static _Noreturn void hook_panic(const char *msg)
{
    panic_msg = msg;
    longjmp(panic_jmp, 1);
}

#define IC_MALLOC(n) hook_malloc(n)
#define IC_REALLOC(p, n) hook_realloc((p), (n))
#define IC_FREE(p) hook_free(p)
#define IC_PANIC(msg) hook_panic(msg)

#include "../ic_tape.c"

static long checks, failures;

#define CHECK(cond)                                                              \
    do {                                                                         \
        checks++;                                                                \
        if (!(cond)) {                                                           \
            failures++;                                                          \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);      \
        }                                                                        \
    } while (0)

static uint64_t test_rand(uint64_t *state)
{
    return splitmix64_next(state);
}

/* ----------------------------------------------------------- float codes -- */

static void test_float_codes(void)
{
    uint64_t rs = 1, n;
    int i;
    static const double ordered[] = {
        0.0, 1.0, 2.0, 1000.0, 9007199254740991.0,         /* integers below 2^53 */
        1.5, 1.25, 1.75, 2.5, 3.5, 9007199254740992.0,     /* then by exponent, fraction bits */
        1e200, 1e300, DBL_MAX,
        0.5, 0.75, 0.25, 0.1, DBL_MIN, DBL_TRUE_MIN,       /* then below one */
    };

    /* every non-NaN magnitude has a code that decodes back to it exactly */
    for (i = 0; i < 300000; i++) {
        uint64_t bits = test_rand(&rs) & ~F_TAG, code;
        double v;
        if (i % 3 == 1) bits >>= (test_rand(&rs) & 63);      /* small exponents and subnormals */
        if (i % 3 == 2) bits &= ~((UINT64_C(1) << (test_rand(&rs) % 53)) - 1);   /* short mantissas */
        v = f64_of_bits(bits);
        code = f64_encode(v);
        if (v != v) {
            CHECK(code == (F_TAG | (UINT64_C(2047) << 52) | 1));
            CHECK(f64_to_bits(f64_decode(code)) == F_NAN_BITS);
        } else {
            CHECK(f64_to_bits(f64_decode(code)) == bits);
        }
    }
    /* every code has a canonical form that is not larger and is stable */
    for (i = 0; i < 300000; i++) {
        uint64_t code = test_rand(&rs), canon;
        if (i % 2) code >>= (test_rand(&rs) & 63);
        canon = f64_encode(f64_decode(code));
        CHECK(canon <= code);
        CHECK(f64_encode(f64_decode(canon)) == canon);
    }
    /* integers below 2^53 are their own code */
    for (n = 0; n < 100000; n++) CHECK(f64_encode((double)n) == n);
    for (i = 0; i < 100000; i++) {
        n = test_rand(&rs) >> 11;
        CHECK(f64_encode((double)n) == n && f64_decode(n) == (double)n);
    }
    CHECK(f64_encode(-3.0) == 3);                           /* the sign is not part of the code */
    for (i = 1; i < (int)COUNT_OF(ordered); i++) CHECK(f64_encode(ordered[i - 1]) < f64_encode(ordered[i]));
    CHECK(f64_encode(DBL_TRUE_MIN) < f64_encode(f64_of_bits(F_INF_BITS)));
    CHECK(f64_encode(f64_of_bits(F_INF_BITS)) < f64_encode(f64_of_bits(F_NAN_BITS)));

    /* the edge tables hold what their comments say */
    CHECK(f64_of_bits(F64_EDGES[2]) == 1.0 && f64_of_bits(F64_EDGES[5]) == 0.1);
    CHECK(f64_of_bits(F64_EDGES[6]) == DBL_TRUE_MIN && f64_of_bits(F64_EDGES[8]) == DBL_MIN);
    CHECK(f64_of_bits(F64_EDGES[9]) == DBL_MAX && f64_of_bits(F64_EDGES[16]) == DBL_EPSILON);
    CHECK(f64_of_bits(F64_EDGES[17]) == 1.0 + DBL_EPSILON && f64_of_bits(F64_EDGES[18]) == 1.0 - DBL_EPSILON / 2);
    CHECK(f64_of_bits(F64_EDGES[19]) == 9007199254740991.0 && f64_of_bits(F64_EDGES[20]) == 9007199254740992.0);
    CHECK(f64_of_bits(F64_EDGES[21]) == 2147483648.0 && f64_of_bits(F64_EDGES[22]) == 4294967296.0);
    CHECK(f64_of_bits(F64_EDGES[23]) == 9223372036854775808.0 && f64_of_bits(F64_EDGES[24]) == 18446744073709551616.0);
    CHECK(COUNT_OF(F64_EDGES) == 25 && COUNT_OF(F32_EDGES) == 25);
    CHECK(f32_bits_to_f64(F32_EDGES[2]) == 1.0 && f32_bits_to_f64(F32_EDGES[5]) == (double)0.1f);
    CHECK(f32_bits_to_f64(F32_EDGES[6]) == (double)FLT_TRUE_MIN && f32_bits_to_f64(F32_EDGES[8]) == (double)FLT_MIN);
    CHECK(f32_bits_to_f64(F32_EDGES[9]) == (double)FLT_MAX && f32_bits_to_f64(F32_EDGES[16]) == (double)FLT_EPSILON);
    CHECK(f32_bits_to_f64(F32_EDGES[17]) == 1.0 + (double)FLT_EPSILON);
    CHECK(f32_bits_to_f64(F32_EDGES[18]) == 1.0 - (double)FLT_EPSILON / 2);
    CHECK(f32_bits_to_f64(F32_EDGES[19]) == 16777215.0 && f32_bits_to_f64(F32_EDGES[20]) == 16777216.0);
    CHECK(f32_bits_to_f64(F32_EDGES[21]) == 2147483648.0 && f32_bits_to_f64(F32_EDGES[22]) == 4294967296.0);
    CHECK(f32_bits_to_f64(F32_EDGES[23]) == 9223372036854775808.0);
    CHECK(f32_bits_to_f64(F32_EDGES[24]) == 18446744073709551616.0);
    for (i = 0; i < 25; i++) {
        double a = f64_of_bits(F64_EDGES[i]), b = f32_bits_to_f64(F32_EDGES[i]);
        CHECK((a != a) == (b != b));                        /* NaN at the same places */
        CHECK((F64_EDGES[i] == F_INF_BITS) == (F32_EDGES[i] == 0x7F800000u));
    }
}

/* ---------------------------------------------------------- signed ranges -- */

static void test_signed_mapping(void)
{
    uint64_t rs = 2;
    int i;
    for (i = 0; i < 300000; i++) {
        int64_t a = u2i(test_rand(&rs) >> (test_rand(&rs) & 63));
        int64_t b = u2i(test_rand(&rs) >> (test_rand(&rs) & 63));
        int64_t lo, hi, v, nearest;
        uint64_t span, k;
        if (test_rand(&rs) & 1) a = a == INT64_MIN ? a : -a;
        if (test_rand(&rs) & 1) b = b == INT64_MIN ? b : -b;
        lo = a < b ? a : b;
        hi = a < b ? b : a;
        span = (uint64_t)hi - (uint64_t)lo;
        k = span == UINT64_MAX ? test_rand(&rs) : test_rand(&rs) % (span + 1);
        if (i % 4 == 0) k = k > 20 ? k % 20 : k;
        v = i64_from_choice(lo, hi, k);
        CHECK(v >= lo && v <= hi);
        CHECK(i64_to_choice(lo, hi, v) == k);
        nearest = lo > 0 ? lo : hi < 0 ? hi : 0;
        CHECK(i64_from_choice(lo, hi, 0) == nearest);
        CHECK(i64_from_choice(lo, hi, span) == (lo < 0 ? lo : hi));
        if (k > 0) {
            /* one step simpler: same sign and nearer to zero, or the last non-negative value */
            int64_t w = i64_from_choice(lo, hi, k - 1);
            if (v >= 0) CHECK(w == v - 1);
            else CHECK(w == v + 1 || (w == hi && v == -1) || (hi < 0 && w == v + 1));
        }
    }
    CHECK(u2i(UINT64_MAX) == -1 && u2i(UINT64_C(1) << 63) == INT64_MIN && u2i(5) == 5);
    CHECK(i64_magnitude(INT64_MIN) == UINT64_C(1) << 63 && i64_magnitude(-5) == 5);
    CHECK(bit_length(0) == 0 && bit_length(1) == 1 && bit_length(255) == 8 && bit_length(UINT64_MAX) == 64);
}

static void test_char_mapping(void)
{
    uint64_t k;
    int bad = 0, seen[128] = { 0 };
    for (k = 0; k <= CHAR_MAX_CHOICE; k++)
        if (char_to_choice(char_from_choice(k)) != k) bad++;
    CHECK(bad == 0);
    for (k = 0; k < 128; k++) {
        CHECK(ASCII_ORDER[k] < 128);
        seen[ASCII_ORDER[k] & 127]++;
    }
    for (k = 0; k < 128; k++) CHECK(seen[k] == 1);
    CHECK(char_from_choice(CHAR_MAX_CHOICE) == 0x10FFFF);
    CHECK(char_from_choice(0xD7FF) == 0xD7FF && char_from_choice(0xD800) == 0xE000);
    for (k = 0; k < COUNT_OF(CHAR_EDGES); k++)
        CHECK(CHAR_EDGES[k] <= 0x10FFFF && !(CHAR_EDGES[k] >= 0xD800 && CHAR_EDGES[k] <= 0xDFFF));
}

static void test_rng(void)
{
    ic_tape t;
    uint64_t rs = 3;
    int i;
    ic_tape_init_generate(&t, 11);
    for (i = 0; i < 200000; i++) {
        uint64_t max = test_rand(&rs) >> (test_rand(&rs) & 63);
        CHECK(rng_upto(&t, max) <= max);
    }
    CHECK(rng_upto(&t, 0) == 0);
    ic_tape_free(&t);
}

/* ----------------------------------------------------------------- spans -- */

static void test_spans(void)
{
    /* List<List<u8>>:  [[5, 6], []]
     *   0: outer flag   1: inner flag  2: 5   3: inner flag  4: 6   5: inner stop
     *   6: outer flag   7: inner stop  8: outer stop */
    static const uint64_t tape[] = { 1, 1, 5, 1, 6, 0, 1, 0, 0 };
    static const struct { size_t start, end; int kind; } want[] = {
        { 1, 3, SPAN_ELEMENT }, { 3, 5, SPAN_ELEMENT }, { 5, 6, SPAN_STOP }, { 0, 6, SPAN_ELEMENT },
        { 7, 8, SPAN_STOP },    { 6, 8, SPAN_ELEMENT }, { 8, 9, SPAN_STOP },
    };
    ic_tape t;
    uint64_t i, j;
    size_t k;

    ic_tape_init_replay(&t, tape, 9);
    for (i = 0; ic_tape_more(&t, i, 0, IC_TAPE_NO_MAX); i++)
        for (j = 0; ic_tape_more(&t, j, 0, IC_TAPE_NO_MAX); j++) (void)ic_tape_u64_in(&t, 0, 255);
    CHECK(i == 2 && t.depth == 0 && t.len == 9);
    CHECK(t.nspans == COUNT_OF(want));
    for (k = 0; k < t.nspans && k < COUNT_OF(want); k++)
        CHECK(t.spans[k].start == want[k].start && t.spans[k].end == want[k].end &&
              t.spans[k].kind == want[k].kind);
    ic_tape_free(&t);

    /* explicit spans: nested, empty ones dropped, unbalanced ends ignored */
    ic_tape_init_generate(&t, 1);
    ic_tape_span_end(&t);
    ic_tape_span_begin(&t);
    (void)ic_tape_draw(&t, 9);
    ic_tape_span_begin(&t);
    ic_tape_span_end(&t);                 /* empty */
    ic_tape_span_begin(&t);
    (void)ic_tape_draw(&t, 9);
    ic_tape_span_end(&t);
    ic_tape_span_end(&t);
    ic_tape_span_end(&t);
    CHECK(t.depth == 0 && t.nspans == 2);
    if (t.nspans == 2) {
        CHECK(t.spans[0].start == 1 && t.spans[0].end == 2 && t.spans[0].kind == SPAN_EXPLICIT);
        CHECK(t.spans[1].start == 0 && t.spans[1].end == 2 && t.spans[1].kind == SPAN_EXPLICIT);
    }
    ic_tape_free(&t);

    /* deeper than the open-span stack: the extra levels are ignored */
    ic_tape_init_generate(&t, 1);
    for (k = 0; k < IC_TAPE_MAX_OPEN_SPANS + 8; k++) {
        ic_tape_span_begin(&t);
        (void)ic_tape_draw(&t, 9);
    }
    for (i = 0; ic_tape_more(&t, i, 2, 2); i++) (void)ic_tape_draw(&t, 9);
    for (k = 0; k < IC_TAPE_MAX_OPEN_SPANS + 8; k++) ic_tape_span_end(&t);
    CHECK(t.depth == 0 && t.nspans == IC_TAPE_MAX_OPEN_SPANS);
    for (k = 0; k < t.nspans; k++) CHECK(t.spans[k].start == IC_TAPE_MAX_OPEN_SPANS - 1 - k);
    ic_tape_free(&t);
}

/* ----------------------------------------------------------------- hooks -- */

typedef struct {
    int      kind;
    long     calls;
} hctx;

static uint64_t tree(ic_tape *t, int depth)
{
    uint64_t r;
    ic_tape_span_begin(t);
    if (depth < 30 && ic_tape_draw(t, 2) != 0) {
        uint64_t a = tree(t, depth + 1), b = tree(t, depth + 1);
        r = a > b ? a : b;
    } else {
        r = ic_tape_u64_in(t, 0, 255);
    }
    ic_tape_span_end(t);
    return r;
}

static int prop_hooks(ic_tape *t, void *ctx)
{
    hctx *c = ctx;
    uint64_t i, j;
    int64_t sum = 0;
    c->calls++;
    switch (c->kind) {
    case 0:                              /* fails: sum of a list */
        for (i = 0; ic_tape_more(t, i, 0, IC_TAPE_NO_MAX); i++) sum += ic_tape_i64_in(t, -1000, 1000);
        return sum < 100 ? IC_PROP_PASS : IC_PROP_FAIL;
    case 1:                              /* fails: tree */
        return tree(t, 0) > 7 ? IC_PROP_FAIL : IC_PROP_PASS;
    case 2:                              /* passes: nested strings and floats */
        for (i = 0; ic_tape_more(t, i, 0, IC_TAPE_NO_MAX); i++) {
            for (j = 0; ic_tape_more(t, j, 0, IC_TAPE_NO_MAX); j++) (void)ic_tape_char(t);
            (void)ic_tape_f64(t);
            (void)ic_tape_f32(t);
        }
        return IC_PROP_PASS;
    case 3:                              /* gives up */
        (void)ic_tape_i64(t);
        ic_tape_discard(t);
        return IC_PROP_PASS;
    default:                             /* flaky: fails once */
        (void)ic_tape_i64(t);
        (void)ic_tape_i64(t);
        return c->calls == 3 ? IC_PROP_FAIL : IC_PROP_PASS;
    }
}

static void test_allocation_hooks(void)
{
    static const ic_prop_outcome want[5] = { IC_PROP_FAILED, IC_PROP_FAILED, IC_PROP_OK, IC_PROP_GAVE_UP,
                                             IC_PROP_FAILED };
    uint64_t seed;
    long before = total_allocs;
    CHECK(live_blocks == 0);
    for (seed = 1; seed <= 12; seed++) {
        int kind;
        for (kind = 0; kind < 5; kind++) {
            hctx c = { 0, 0 };
            ic_prop_config cfg;
            ic_prop_result r;
            c.kind = kind;
            memset(&cfg, 0, sizeof cfg);
            cfg.seed = seed;
            cfg.no_shrink = seed % 4 == 0;
            CHECK(ic_prop_run(&cfg, prop_hooks, &c, &r) == want[kind]);
            if (kind == 4) CHECK(r.flaky || cfg.no_shrink);
            if (r.outcome == IC_PROP_FAILED) {
                CHECK(live_blocks == 1);                 /* just the reported choices */
                if (kind < 2) CHECK(ic_prop_replay(&r, prop_hooks, &c) == IC_PROP_FAIL);
            } else {
                CHECK(live_blocks == 0);
            }
            ic_prop_result_free(&r);
            CHECK(live_blocks == 0);
            ic_prop_result_free(&r);                     /* freeing twice is harmless */
        }
    }
    CHECK(total_allocs > before + 100);

    {   /* ic_shrink on its own */
        static const uint64_t start[] = { 1, 900, 1, 800, 1, 700 };
        hctx c = { 0, 0 };
        ic_shrink_result sr;
        ic_shrink(start, 6, prop_hooks, &c, NULL, &sr);
        CHECK(sr.reproduced && sr.n == 2 && sr.choices[0] == 1 && sr.choices[1] == 100);
        CHECK(live_blocks == 1);
        ic_shrink_result_free(&sr);
        CHECK(live_blocks == 0);
    }
}

static void test_panic_hook(void)
{
    static ic_tape t;                    /* static: it is modified between setjmp and longjmp */
    volatile int stage = 0;

    ic_tape_init_replay(&t, NULL, 0);
    panic_msg = NULL;
    if (setjmp(panic_jmp) == 0) {
        (void)ic_tape_u64_in(&t, 2, 1);
        stage = 1;
    }
    CHECK(stage == 0 && panic_msg && strstr(panic_msg, "lo > hi"));

    panic_msg = NULL;
    if (setjmp(panic_jmp) == 0) {
        (void)ic_tape_i64_in(&t, 0, -1);
        stage = 1;
    }
    CHECK(stage == 0 && panic_msg && strstr(panic_msg, "lo > hi"));

    panic_msg = NULL;
    if (setjmp(panic_jmp) == 0) {
        (void)ic_tape_more(&t, 0, 2, 1);
        stage = 1;
    }
    CHECK(stage == 0 && panic_msg && strstr(panic_msg, "min > max"));

    panic_msg = NULL;
    if (setjmp(panic_jmp) == 0) {
        ic_prop_result r;
        ic_prop_run(NULL, NULL, NULL, &r);
        stage = 1;
    }
    CHECK(stage == 0 && panic_msg && strstr(panic_msg, "no test function"));
    ic_tape_free(&t);

    /* out of memory is a panic too, and leaves the tape in a state that can be freed */
    {
        volatile long allowed;
        for (allowed = 0; allowed < 3; allowed++) {
            volatile int drawn = 0;
            ic_tape_init_generate(&t, 5);
            ic_tape_set_size(&t, 100);
            panic_msg = NULL;
            fail_after = allowed;
            if (setjmp(panic_jmp) == 0) {
                for (;;) {
                    (void)ic_tape_draw(&t, UINT64_MAX);
                    drawn = drawn + 1;
                }
            }
            fail_after = -1;
            CHECK(panic_msg && strstr(panic_msg, "out of memory"));
            CHECK(allowed == 0 ? drawn == 0 : drawn >= 32);
            ic_tape_free(&t);
            CHECK(live_blocks == 0);
        }
    }
}

int main(void)
{
    static const struct {
        const char *name;
        void (*fn)(void);
    } tests[] = {
        { "float codes", test_float_codes },
        { "signed range mapping", test_signed_mapping },
        { "char mapping", test_char_mapping },
        { "rng bounds", test_rng },
        { "spans", test_spans },
        { "allocation hooks", test_allocation_hooks },
        { "panic hook", test_panic_hook },
    };
    size_t i;
    for (i = 0; i < sizeof tests / sizeof tests[0]; i++) {
        long before = failures;
        tests[i].fn();
        printf("%s %s\n", failures == before ? "ok  " : "FAIL", tests[i].name);
        fflush(stdout);
    }
    if (failures) {
        printf("ic_tape internals: %ld of %ld checks FAILED\n", failures, checks);
        return 1;
    }
    printf("ic_tape internals: all %ld checks passed\n", checks);
    return 0;
}
