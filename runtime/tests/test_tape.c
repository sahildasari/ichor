/* Tests for runtime/ic_tape.{h,c}. Build and run: see runtime/tests/README.md.
 * Exit status 0 and a final line "ic_tape: all N checks passed" on success. */
#define _POSIX_C_SOURCE 200809L

#include "../ic_tape.h"

#include <float.h>
#include <math.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

static long checks, failures;

#define CHECK(cond)                                                              \
    do {                                                                         \
        checks++;                                                                \
        if (!(cond)) {                                                           \
            failures++;                                                          \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);      \
        }                                                                        \
    } while (0)

#define CHECK_MSG(cond, ...)                                                     \
    do {                                                                         \
        checks++;                                                                \
        if (!(cond)) {                                                           \
            failures++;                                                          \
            fprintf(stderr, "FAIL %s:%d: %s -- ", __FILE__, __LINE__, #cond);    \
            fprintf(stderr, __VA_ARGS__);                                        \
            fprintf(stderr, "\n");                                               \
        }                                                                        \
    } while (0)

/* ------------------------------------------------------------- helpers -- */

static uint64_t bits_of(double d)
{
    uint64_t u;
    memcpy(&u, &d, sizeof u);
    return u;
}

static uint32_t bits_of_f(float f)
{
    uint32_t u;
    memcpy(&u, &f, sizeof u);
    return u;
}

/* Finite and without a fractional part (no libm needed). */
static bool is_integral(double d)
{
    if (!isfinite(d)) return false;
    if (d >= 9007199254740992.0 || d <= -9007199254740992.0) return true;
    return d == (double)(int64_t)d;
}

/* An independent little PRNG for the tests' own randomness. */
static uint64_t test_rand(uint64_t *state)
{
    uint64_t z = (*state += UINT64_C(0x9E3779B97F4A7C15));
    z = (z ^ (z >> 30)) * UINT64_C(0xBF58476D1CE4E5B9);
    z = (z ^ (z >> 27)) * UINT64_C(0x94D049BB133111EB);
    return z ^ (z >> 31);
}

typedef struct {
    unsigned char *p;
    size_t n, cap;
} buf;

static void buf_put(buf *b, const void *data, size_t n)
{
    if (b->n + n > b->cap) {
        b->cap = (b->n + n) * 2 + 64;
        b->p = realloc(b->p, b->cap);
        if (!b->p) abort();
    }
    memcpy(b->p + b->n, data, n);
    b->n += n;
}

static void put_u64(buf *b, uint64_t v) { buf_put(b, &v, sizeof v); }

static ic_prop_result run_prop(uint64_t seed, ic_prop_fn f, void *ctx)
{
    ic_prop_config c;
    ic_prop_result r;
    memset(&c, 0, sizeof c);
    c.seed = seed;
    ic_prop_run(&c, f, ctx, &r);
    return r;
}

/* ---------------------------------------------------------- generators -- */

#define MAXN 4096

typedef struct {
    int64_t lo, hi;          /* element range */
    int64_t v[MAXN];
    size_t  n;
    long    calls;
} ilist;

static void gen_ilist(ic_tape *t, ilist *l)
{
    uint64_t i;
    l->n = 0;
    for (i = 0; ic_tape_more(t, i, 0, MAXN); i++) l->v[l->n++] = ic_tape_i64_in(t, l->lo, l->hi);
}

static int64_t sat_add(int64_t a, int64_t b)
{
    if (b > 0 && a > INT64_MAX - b) return INT64_MAX;
    if (b < 0 && a < INT64_MIN - b) return INT64_MIN;
    return a + b;
}

static int prop_sum_below_100(ic_tape *t, void *ctx)
{
    ilist *l = ctx;
    int64_t sum = 0;
    size_t i;
    l->calls++;
    gen_ilist(t, l);
    for (i = 0; i < l->n; i++) sum = sat_add(sum, l->v[i]);
    return sum < 100 ? IC_PROP_PASS : IC_PROP_FAIL;
}

static int prop_none_above_7(ic_tape *t, void *ctx)
{
    ilist *l = ctx;
    size_t i;
    l->calls++;
    gen_ilist(t, l);
    for (i = 0; i < l->n; i++)
        if (l->v[i] > 7) return IC_PROP_FAIL;
    return IC_PROP_PASS;
}

static int prop_none_below_minus_7(ic_tape *t, void *ctx)
{
    ilist *l = ctx;
    size_t i;
    l->calls++;
    gen_ilist(t, l);
    for (i = 0; i < l->n; i++)
        if (l->v[i] < -7) return IC_PROP_FAIL;
    return IC_PROP_PASS;
}

static int prop_sorted(ic_tape *t, void *ctx)
{
    ilist *l = ctx;
    size_t i;
    l->calls++;
    gen_ilist(t, l);
    for (i = 0; i + 1 < l->n; i++)
        if (l->v[i] > l->v[i + 1]) return IC_PROP_FAIL;
    return IC_PROP_PASS;
}

static int prop_distinct(ic_tape *t, void *ctx)
{
    ilist *l = ctx;
    size_t i, j;
    l->calls++;
    gen_ilist(t, l);
    for (i = 0; i < l->n; i++)
        for (j = i + 1; j < l->n; j++)
            if (l->v[i] == l->v[j]) return IC_PROP_FAIL;
    return IC_PROP_PASS;
}

/* passes unless the list contains a 1, a 2 and a 3 */
static int prop_lacks_1_2_3(ic_tape *t, void *ctx)
{
    ilist *l = ctx;
    size_t i;
    unsigned seen = 0;
    l->calls++;
    gen_ilist(t, l);
    for (i = 0; i < l->n; i++)
        if (l->v[i] >= 1 && l->v[i] <= 3) seen |= 1u << l->v[i];
    return seen == 14 ? IC_PROP_FAIL : IC_PROP_PASS;
}

static int prop_shorter_than_5(ic_tape *t, void *ctx)
{
    ilist *l = ctx;
    l->calls++;
    gen_ilist(t, l);
    return l->n < 5 ? IC_PROP_PASS : IC_PROP_FAIL;
}

static int prop_always_passes(ic_tape *t, void *ctx)
{
    ilist *l = ctx;
    l->calls++;
    gen_ilist(t, l);
    return IC_PROP_PASS;
}

#define MAXS 4096

typedef struct {
    uint32_t c[MAXS];
    size_t   n;
    int      kind;
} ustr;

static void gen_ustr(ic_tape *t, ustr *s)
{
    uint64_t i;
    s->n = 0;
    for (i = 0; ic_tape_more(t, i, 0, MAXS); i++) s->c[s->n++] = ic_tape_char(t);
}

/* kind 0: fewer than 3 characters
 * kind 1: only ASCII
 * kind 2: not both an upper-case letter and a digit
 * kind 3: no 'x' */
static int prop_string(ic_tape *t, void *ctx)
{
    ustr *s = ctx;
    size_t i;
    bool upper = false, digit = false;
    gen_ustr(t, s);
    switch (s->kind) {
    case 0:
        return s->n < 3 ? IC_PROP_PASS : IC_PROP_FAIL;
    case 1:
        for (i = 0; i < s->n; i++)
            if (s->c[i] >= 0x80) return IC_PROP_FAIL;
        return IC_PROP_PASS;
    case 2:
        for (i = 0; i < s->n; i++) {
            if (s->c[i] >= 'A' && s->c[i] <= 'Z') upper = true;
            if (s->c[i] >= '0' && s->c[i] <= '9') digit = true;
        }
        return upper && digit ? IC_PROP_FAIL : IC_PROP_PASS;
    default:
        for (i = 0; i < s->n; i++)
            if (s->c[i] == 'x') return IC_PROP_FAIL;
        return IC_PROP_PASS;
    }
}

/* ------------------------------------------------------------- the PRNG -- */

static void test_prng_reference(void)
{
    /* xoshiro256** seeded with four splitmix64 outputs; values computed
     * independently of ic_tape.c. A full-range draw is one raw output. */
    static const uint64_t seeds[3] = { 0, 42, UINT64_MAX };
    static const uint64_t want[3][4] = {
        { UINT64_C(0x99ec5f36cb75f2b4), UINT64_C(0xbf6e1f784956452a),
          UINT64_C(0x1a5f849d4933e6e0), UINT64_C(0x6aa594f1262d2d2c) },
        { UINT64_C(0x15780b2e0c2ec716), UINT64_C(0x6104d9866d113a7e),
          UINT64_C(0xae17533239e499a1), UINT64_C(0xecb8ad4703b360a1) },
        { UINT64_C(0x8f5520d52a7ead08), UINT64_C(0xc476a018caa1802d),
          UINT64_C(0x81de31c0d260469e), UINT64_C(0xbf658d7e065f3c2f) },
    };
    int i, j;
    for (i = 0; i < 3; i++) {
        ic_tape t;
        ic_tape_init_generate(&t, seeds[i]);
        for (j = 0; j < 4; j++) CHECK(ic_tape_draw(&t, UINT64_MAX) == want[i][j]);
        ic_tape_free(&t);
    }
    CHECK(ic_tape_seed_from_str("", 0) == UINT64_C(0xf52a15e9a9b5e89b));
    CHECK(ic_tape_seed_from_str("a", 1) == UINT64_C(0x02c0bdbf481420f8));
    CHECK(ic_tape_seed_from_str("reversing twice is the identity", 31) == UINT64_C(0x74fce938c790cbff));
}

static void test_uniform_draw(void)
{
    ic_tape t;
    long counts[7] = { 0 };
    int i;
    ic_tape_init_generate(&t, 7);
    ic_tape_set_size(&t, 1000);
    ic_tape_set_max_choices(&t, 1000000);
    for (i = 0; i < 64000; i++) {
        uint64_t v = ic_tape_draw(&t, 6);
        CHECK(v <= 6);
        if (v <= 6) counts[v]++;
    }
    for (i = 0; i < 7; i++) CHECK_MSG(counts[i] > 8000 && counts[i] < 10300, "bucket %d: %ld", i, counts[i]);
    CHECK(ic_tape_draw(&t, 0) == 0);
    ic_tape_free(&t);
}

/* ------------------------------------------- one of everything, recorded -- */

static uint64_t gen_tree(ic_tape *t, int depth, unsigned *nodes, unsigned *height)
{
    uint64_t r;
    unsigned h = 1;
    ic_tape_span_begin(t);
    (*nodes)++;
    if (depth < 40 && ic_tape_draw(t, 2) != 0) {
        unsigned ha = 0, hb = 0;
        uint64_t a = gen_tree(t, depth + 1, nodes, &ha);
        uint64_t b = gen_tree(t, depth + 1, nodes, &hb);
        r = a > b ? a : b;
        h = 1 + (ha > hb ? ha : hb);
    } else {
        r = ic_tape_u64_in(t, 0, 255);
    }
    ic_tape_span_end(t);
    *height = h;
    return r;
}

/* Draw from every primitive and write the values to `b`. */
static void gen_everything(ic_tape *t, buf *b)
{
    uint64_t i, j;
    unsigned nodes = 0, height = 0;
    double d;
    float f;

    put_u64(b, ic_tape_draw(t, 9));
    put_u64(b, (uint64_t)ic_tape_i64_in(t, -128, 127));
    put_u64(b, ic_tape_u64_in(t, 1000, 2000));
    put_u64(b, (uint64_t)ic_tape_i64_in(t, -5000, -4000));
    put_u64(b, (uint64_t)ic_tape_i64_in(t, 17, 17));
    put_u64(b, (uint64_t)ic_tape_i64(t));
    put_u64(b, ic_tape_u64(t));
    put_u64(b, ic_tape_bool(t, 0.3));
    put_u64(b, ic_tape_bool(t, 0.0));
    put_u64(b, ic_tape_bool(t, 1.0));
    d = ic_tape_f64(t);
    put_u64(b, bits_of(d));
    f = ic_tape_f32(t);
    put_u64(b, bits_of_f(f));
    d = ic_tape_f64_finite(t);
    put_u64(b, bits_of(d));
    f = ic_tape_f32_finite(t);
    put_u64(b, bits_of_f(f));
    put_u64(b, ic_tape_char(t));

    for (i = 0; ic_tape_more(t, i, 1, 12); i++) {
        put_u64(b, 0xAAAA);
        for (j = 0; ic_tape_more(t, j, 0, IC_TAPE_NO_MAX); j++)
            put_u64(b, (uint64_t)ic_tape_i64_in(t, -3, 300));
        put_u64(b, 0xBBBB);
        for (j = 0; ic_tape_more(t, j, 0, 40); j++) put_u64(b, ic_tape_char(t));
        ic_tape_span_begin(t);
        if (ic_tape_bool(t, 0.8)) put_u64(b, bits_of(ic_tape_f64(t)));
        else put_u64(b, 0xCCCC);
        ic_tape_span_end(t);
        put_u64(b, bits_of_f(ic_tape_f32(t)));
    }
    put_u64(b, gen_tree(t, 0, &nodes, &height));
    put_u64(b, nodes);
    put_u64(b, ic_tape_size(t));
}

static void test_determinism_and_replay(void)
{
    uint64_t seed;
    long total_choices = 0;
    for (seed = 0; seed < 400; seed++) {
        uint32_t size = (uint32_t)(seed % 101);
        ic_tape a, b, r, r2;
        buf va = { 0 }, vb = { 0 }, vr = { 0 }, vr2 = { 0 };
        const uint64_t *ca, *cb, *cr, *cr2;
        uint64_t *copy;
        size_t na, nb, nr, nr2;

        ic_tape_init_generate(&a, seed);
        ic_tape_set_size(&a, size);
        gen_everything(&a, &va);
        ca = ic_tape_choices(&a, &na);
        total_choices += (long)na;

        /* equal seeds: equal choices and equal values */
        ic_tape_init_generate(&b, seed);
        ic_tape_set_size(&b, size);
        gen_everything(&b, &vb);
        cb = ic_tape_choices(&b, &nb);
        CHECK(na == nb && (na == 0 || memcmp(ca, cb, na * sizeof *ca) == 0));
        CHECK(va.n == vb.n && memcmp(va.p, vb.p, va.n) == 0);

        /* replaying the choices gives the same values and the same choices */
        ic_tape_init_replay(&r, ca, na);
        ic_tape_set_size(&r, size);
        gen_everything(&r, &vr);
        cr = ic_tape_choices(&r, &nr);
        CHECK_MSG(va.n == vr.n && memcmp(va.p, vr.p, va.n) == 0, "seed %llu", (unsigned long long)seed);
        CHECK(nr == na && (na == 0 || memcmp(ca, cr, na * sizeof *ca) == 0));

        /* a copy with redundant trailing zeros replays identically */
        copy = calloc(na + 5, sizeof *copy);
        if (na) memcpy(copy, ca, na * sizeof *ca);
        ic_tape_init_replay(&r2, copy, na + 5);
        ic_tape_set_size(&r2, size);
        gen_everything(&r2, &vr2);
        cr2 = ic_tape_choices(&r2, &nr2);
        CHECK(va.n == vr2.n && memcmp(va.p, vr2.p, va.n) == 0);
        CHECK(nr2 == na && (na == 0 || memcmp(ca, cr2, na * sizeof *ca) == 0));

        ic_tape_free(&a);
        ic_tape_free(&b);
        ic_tape_free(&r);
        ic_tape_free(&r2);
        free(copy);
        free(va.p);
        free(vb.p);
        free(vr.p);
        free(vr2.p);
    }
    CHECK(total_choices > 4000);

    /* different seeds give different cases */
    {
        ic_tape a, b;
        buf va = { 0 }, vb = { 0 };
        ic_tape_init_generate(&a, 1);
        ic_tape_init_generate(&b, 2);
        gen_everything(&a, &va);
        gen_everything(&b, &vb);
        CHECK(va.n != vb.n || memcmp(va.p, vb.p, va.n) != 0);
        ic_tape_free(&a);
        ic_tape_free(&b);
        free(va.p);
        free(vb.p);
    }
}

/* The values generated from a seed are part of the contract ("the seed to
 * replay" must mean the same thing on every platform and after every
 * rebuild), so they are pinned here. If a deliberate change to a generator's
 * distribution changes this number, update it -- and say so in the commit,
 * because every seed a user wrote down stops reproducing. */
static void test_golden_values(void)
{
    uint64_t h = 0, hc = 0, seed;
    for (seed = 0; seed < 64; seed++) {
        ic_tape t;
        buf v = { 0 };
        const uint64_t *c;
        size_t n, i;
        ic_tape_init_generate(&t, seed * UINT64_C(0x2545F4914F6CDD1D));
        ic_tape_set_size(&t, (uint32_t)(seed * 3 % 101));
        gen_everything(&t, &v);
        for (i = 0; i + 8 <= v.n; i += 8) {
            uint64_t x;
            memcpy(&x, v.p + i, 8);
            h = (h ^ x) * UINT64_C(0x100000001B3) + 1;
        }
        c = ic_tape_choices(&t, &n);
        for (i = 0; i < n; i++) hc = (hc ^ c[i]) * UINT64_C(0x100000001B3) + 1;
        ic_tape_free(&t);
        free(v.p);
    }
    CHECK_MSG(h == UINT64_C(0xd1ab284f982595eb) && hc == UINT64_C(0xa57a2db4f7820aeb),
              "values 0x%016llx, choices 0x%016llx", (unsigned long long)h, (unsigned long long)hc);
}

/* Any buffer at all is a valid tape. Replaying it yields a canonical tape,
 * and replaying THAT yields the same values and the same tape again: this is
 * what lets the shrinker trust the sequences it reports. */
static void test_canonical_form(void)
{
    uint64_t rs = 12345;
    int round;
    for (round = 0; round < 600; round++) {
        uint64_t raw[160];
        size_t n = (size_t)(test_rand(&rs) % 160), i, n1, n2;
        ic_tape t1, t2;
        buf v1 = { 0 }, v2 = { 0 };
        const uint64_t *c1, *c2;
        for (i = 0; i < n; i++) {
            uint64_t r = test_rand(&rs);
            switch (r & 7) {
            case 0: raw[i] = 0; break;
            case 1: raw[i] = 1; break;
            case 2: raw[i] = r >> 60; break;
            case 3: raw[i] = r >> 40; break;
            case 4: raw[i] = (r >> 3) | (UINT64_C(1) << 63); break;
            default: raw[i] = r >> ((r >> 8) & 63); break;
            }
        }
        ic_tape_init_replay(&t1, raw, n);
        ic_tape_set_size(&t1, 50);
        gen_everything(&t1, &v1);
        c1 = ic_tape_choices(&t1, &n1);
        CHECK(n1 <= n);
        CHECK(n1 == 0 || c1[n1 - 1] != 0);

        ic_tape_init_replay(&t2, c1, n1);
        ic_tape_set_size(&t2, 50);
        gen_everything(&t2, &v2);
        c2 = ic_tape_choices(&t2, &n2);
        CHECK_MSG(v1.n == v2.n && memcmp(v1.p, v2.p, v1.n) == 0, "round %d", round);
        CHECK_MSG(n1 == n2 && (n1 == 0 || memcmp(c1, c2, n1 * sizeof *c1) == 0), "round %d", round);

        ic_tape_free(&t1);
        ic_tape_free(&t2);
        free(v1.p);
        free(v2.p);
    }
}

/* ------------------------------------------------------- the empty tape -- */

static void test_simplest_case(void)
{
    ic_tape t;
    size_t n;
    char utf8[4];
    double d;

    ic_tape_init_replay(&t, NULL, 0);
    CHECK(ic_tape_draw(&t, 100) == 0);
    CHECK(ic_tape_u64_in(&t, 5, 10) == 5);
    CHECK(ic_tape_i64_in(&t, 5, 10) == 5);
    CHECK(ic_tape_i64_in(&t, -10, -5) == -5);
    CHECK(ic_tape_i64_in(&t, -10, 10) == 0);
    CHECK(ic_tape_i64_in(&t, INT64_MIN, INT64_MAX) == 0);
    CHECK(ic_tape_i64(&t) == 0 && ic_tape_u64(&t) == 0);
    CHECK(ic_tape_bool(&t, 0.5) == false);
    CHECK(ic_tape_bool(&t, 1.0) == true);
    CHECK(ic_tape_bool(&t, 0.0) == false);
    CHECK(ic_tape_more(&t, 0, 0, 10) == false);
    CHECK(ic_tape_more(&t, 0, 2, 10) == true);
    CHECK(ic_tape_more(&t, 1, 2, 10) == true);
    CHECK(ic_tape_more(&t, 2, 2, 10) == false);
    d = ic_tape_f64(&t);
    CHECK(d == 0.0 && !signbit(d));
    CHECK(ic_tape_f32(&t) == 0.0f);
    CHECK(ic_tape_char(&t) == 'a');
    CHECK(!ic_tape_discarded(&t));
    ic_tape_discard(&t);
    CHECK(ic_tape_discarded(&t));
    (void)ic_tape_choices(&t, &n);
    CHECK(n == 0);
    ic_tape_free(&t);

    /* a generating tape of size 0 behaves the same and records nothing */
    ic_tape_init_generate(&t, 99);
    ic_tape_set_size(&t, 0);
    CHECK(ic_tape_size(&t) == 0);
    CHECK(ic_tape_draw(&t, 100) == 0);
    CHECK(ic_tape_i64_in(&t, -10, 10) == 0);
    CHECK(ic_tape_more(&t, 0, 0, 10) == false);
    CHECK(ic_tape_f64(&t) == 0.0);
    CHECK(ic_tape_char(&t) == 'a');
    (void)ic_tape_choices(&t, &n);
    CHECK(n == 0);
    ic_tape_free(&t);

    CHECK(ic_tape_utf8_encode('a', utf8) == 1 && utf8[0] == 'a');
    CHECK(ic_tape_utf8_encode(0xE9, utf8) == 2 && memcmp(utf8, "\xC3\xA9", 2) == 0);
    CHECK(ic_tape_utf8_encode(0x20AC, utf8) == 3 && memcmp(utf8, "\xE2\x82\xAC", 3) == 0);
    CHECK(ic_tape_utf8_encode(0x1F600, utf8) == 4 && memcmp(utf8, "\xF0\x9F\x98\x80", 4) == 0);
    CHECK(ic_tape_utf8_encode(0x10FFFF, utf8) == 4 && memcmp(utf8, "\xF4\x8F\xBF\xBF", 4) == 0);
}

/* -------------------------------------------------------------- integers -- */

static int64_t replay_i64(int64_t lo, int64_t hi, uint64_t choice)
{
    ic_tape t;
    int64_t v;
    ic_tape_init_replay(&t, &choice, 1);
    v = ic_tape_i64_in(&t, lo, hi);
    ic_tape_free(&t);
    return v;
}

static uint64_t replay_u64(uint64_t lo, uint64_t hi, uint64_t choice)
{
    ic_tape t;
    uint64_t v;
    ic_tape_init_replay(&t, &choice, 1);
    v = ic_tape_u64_in(&t, lo, hi);
    ic_tape_free(&t);
    return v;
}

static void test_integer_order(void)
{
    uint64_t k;
    /* across zero: 0, 1, ..., hi, -1, ..., lo */
    static const int64_t want[9] = { 0, 1, 2, 3, 4, 5, -1, -2, -3 };
    for (k = 0; k < 9; k++) CHECK(replay_i64(-3, 5, k) == want[k]);
    CHECK(replay_i64(-3, 5, 9) == -3);                 /* clamped */
    CHECK(replay_i64(-3, 5, UINT64_MAX) == -3);
    /* one side of zero: nearest zero first */
    CHECK(replay_i64(10, 20, 0) == 10 && replay_i64(10, 20, 3) == 13 && replay_i64(10, 20, 99) == 20);
    CHECK(replay_i64(-20, -10, 0) == -10 && replay_i64(-20, -10, 3) == -13 && replay_i64(-20, -10, 99) == -20);
    /* the full range */
    CHECK(replay_i64(INT64_MIN, INT64_MAX, (uint64_t)INT64_MAX) == INT64_MAX);
    CHECK(replay_i64(INT64_MIN, INT64_MAX, (uint64_t)INT64_MAX + 1) == -1);
    CHECK(replay_i64(INT64_MIN, INT64_MAX, UINT64_MAX) == INT64_MIN);
    CHECK(replay_i64(INT64_MIN, 0, UINT64_C(1) << 63) == INT64_MIN);
    CHECK(replay_i64(INT64_MIN, INT64_MIN, 5) == INT64_MIN);
    CHECK(replay_u64(7, 9, 0) == 7 && replay_u64(7, 9, 2) == 9 && replay_u64(7, 9, 3) == 9);
    CHECK(replay_u64(0, UINT64_MAX, UINT64_MAX) == UINT64_MAX);
    CHECK(replay_u64(UINT64_MAX, UINT64_MAX, 1) == UINT64_MAX);
}

static void test_integer_ranges(void)
{
    static const int64_t ranges[][2] = {
        { 0, 0 },          { 0, 1 },         { -1, 1 },          { -128, 127 },
        { 0, 500 },        { 1000, 2000 },   { -2000, -1000 },   { -32768, 32767 },
        { INT64_MIN, -1 }, { 0, INT64_MAX }, { INT64_MIN, INT64_MAX },
        { INT64_MIN, INT64_MIN + 20 },       { INT64_MAX - 20, INT64_MAX },
        { -7, 1000000 },
    };
    size_t r;
    for (r = 0; r < sizeof ranges / sizeof ranges[0]; r++) {
        int64_t lo = ranges[r][0], hi = ranges[r][1];
        bool saw_lo = false, saw_hi = false;
        ic_tape t;
        const uint64_t *c;
        size_t n, i;
        int64_t *vals = malloc(4000 * sizeof *vals);
        ic_tape rp;
        ic_tape_init_generate(&t, 1000 + r);
        ic_tape_set_size(&t, 100);
        for (i = 0; i < 4000; i++) {
            int64_t v = ic_tape_i64_in(&t, lo, hi);
            vals[i] = v;
            if (v < lo || v > hi) {
                CHECK_MSG(false, "range %zu: %lld outside", r, (long long)v);
                break;
            }
            if (v == lo) saw_lo = true;
            if (v == hi) saw_hi = true;
        }
        CHECK_MSG(saw_lo && saw_hi, "range %zu: ends not generated", r);
        /* one choice per draw, and the choices replay to the same values */
        c = ic_tape_choices(&t, &n);
        CHECK(n <= 4000);
        ic_tape_init_replay(&rp, c, n);
        for (i = 0; i < 4000; i++)
            if (ic_tape_i64_in(&rp, lo, hi) != vals[i]) break;
        CHECK_MSG(i == 4000, "range %zu: replay differs at %zu", r, i);
        ic_tape_free(&rp);
        ic_tape_free(&t);
        free(vals);
    }
    /* unsigned ranges that do not fit a signed value */
    {
        ic_tape t;
        int i;
        uint64_t lo = UINT64_MAX - 1000, hi = UINT64_MAX;
        bool saw_lo = false, saw_hi = false;
        ic_tape_init_generate(&t, 5);
        ic_tape_set_size(&t, 100);
        for (i = 0; i < 4000; i++) {
            uint64_t v = ic_tape_u64_in(&t, lo, hi);
            CHECK(v >= lo);
            if (v == lo) saw_lo = true;
            if (v == hi) saw_hi = true;
        }
        CHECK(saw_lo && saw_hi);
        ic_tape_free(&t);
    }
}

static void test_integer_edge_cases(void)
{
    ic_tape t;
    bool zero = false, one = false, minus1 = false, min = false, max = false;
    bool umax = false, uzero = false, uone = false;
    int pow2 = 0, upow2 = 0, big = 0, small = 0, negative = 0, i;
    bool pow2_seen[64] = { false };

    for (i = 0; i < 20000; i++) {
        int64_t v;
        uint64_t u, mag;
        if (i % 1000 == 0) {          /* a fresh case every 2000 choices */
            if (i) ic_tape_free(&t);
            ic_tape_init_generate(&t, 2024 + (uint64_t)i);
            ic_tape_set_size(&t, 100);
        }
        v = ic_tape_i64(&t);
        u = ic_tape_u64(&t);
        mag = v < 0 ? (uint64_t)0 - (uint64_t)v : (uint64_t)v;
        if (v == 0) zero = true;
        if (v == 1) one = true;
        if (v == -1) minus1 = true;
        if (v == INT64_MIN) min = true;
        if (v == INT64_MAX) max = true;
        if (v < 0) negative++;
        if (mag > (UINT64_C(1) << 40)) big++;
        if (mag <= 100) small++;
        if (mag >= 4 && (mag & (mag - 1)) == 0) {
            int b = 0;
            while ((mag >> b) != 1) b++;
            if (!pow2_seen[b]) pow2++;
            pow2_seen[b] = true;
        }
        if (u == 0) uzero = true;
        if (u == 1) uone = true;
        if (u == UINT64_MAX) umax = true;
        if (u >= 4 && (u & (u - 1)) == 0) upow2++;
    }
    CHECK(zero && one && minus1 && min && max);
    CHECK(uzero && uone && umax);
    CHECK_MSG(pow2 >= 40, "distinct powers of two: %d", pow2);
    CHECK(upow2 > 100);
    CHECK_MSG(big > 5000, "large magnitudes: %d of 20000", big);
    CHECK_MSG(small > 2000, "small magnitudes: %d of 20000", small);
    CHECK_MSG(negative > 5000 && negative < 12000, "negative: %d of 20000", negative);
    ic_tape_free(&t);
}

static void test_bool(void)
{
    ic_tape t;
    int i, trues = 0;
    uint64_t ones[3] = { 1, 1, 1 }, big = 77;
    const uint64_t *c;
    size_t n;

    ic_tape_init_generate(&t, 3);
    ic_tape_set_size(&t, 1000);
    ic_tape_set_max_choices(&t, 1000000);
    for (i = 0; i < 20000; i++) trues += ic_tape_bool(&t, 0.25);
    CHECK_MSG(trues > 4500 && trues < 5500, "p=0.25 gave %d of 20000", trues);
    for (i = 0; i < 100; i++) {
        CHECK(ic_tape_bool(&t, 0.0) == false);
        CHECK(ic_tape_bool(&t, 1.0) == true);
        CHECK(ic_tape_bool(&t, -3.0) == false);
        CHECK(ic_tape_bool(&t, 7.0) == true);
        CHECK(ic_tape_bool(&t, (double)NAN) == false);
    }
    ic_tape_free(&t);

    /* replay: forced results ignore the tape, and are recorded as 0 */
    ic_tape_init_replay(&t, ones, 3);
    CHECK(ic_tape_bool(&t, 0.0) == false);
    CHECK(ic_tape_bool(&t, 0.5) == true);
    CHECK(ic_tape_bool(&t, 1.0) == true);
    c = ic_tape_choices(&t, &n);
    CHECK(n == 2 && c[0] == 0 && c[1] == 1);
    ic_tape_free(&t);

    ic_tape_init_replay(&t, &big, 1);       /* clamped to 1 */
    CHECK(ic_tape_bool(&t, 0.5) == true);
    c = ic_tape_choices(&t, &n);
    CHECK(n == 1 && c[0] == 1);
    ic_tape_free(&t);
}

/* ----------------------------------------------------------- collections -- */

static size_t gen_len(ic_tape *t, uint64_t min, uint64_t max)
{
    uint64_t i;
    for (i = 0; ic_tape_more(t, i, min, max); i++) (void)ic_tape_draw(t, 9);
    return (size_t)i;
}

static void test_collection_sizes(void)
{
    uint64_t seed;
    double mean_small = 0, mean_large = 0;
    size_t longest = 0;
    bool saw[6] = { false };
    for (seed = 0; seed < 2000; seed++) {
        ic_tape t;
        size_t n;
        ic_tape_init_generate(&t, seed);
        ic_tape_set_size(&t, 100);
        n = gen_len(&t, 3, 5);
        CHECK(n >= 3 && n <= 5);
        if (n <= 5) saw[n] = true;
        n = gen_len(&t, 0, IC_TAPE_NO_MAX);
        mean_large += (double)n;
        if (n > longest) longest = n;
        CHECK(gen_len(&t, 4, 4) == 4);
        CHECK(gen_len(&t, 0, 0) == 0);
        ic_tape_free(&t);

        ic_tape_init_generate(&t, seed);
        ic_tape_set_size(&t, 4);
        mean_small += (double)gen_len(&t, 0, IC_TAPE_NO_MAX);
        ic_tape_free(&t);
    }
    mean_small /= 2000;
    mean_large /= 2000;
    CHECK(saw[3] && saw[4] && saw[5]);
    CHECK_MSG(mean_large > 20 && mean_large < 30, "mean length at size 100: %f", mean_large);
    CHECK_MSG(mean_small > 0.7 && mean_small < 1.3, "mean length at size 4: %f", mean_small);
    CHECK_MSG(longest > 100, "longest: %zu", longest);

    /* the structure of a replayed collection: [flag, element]* then stop */
    {
        static const uint64_t tape[] = { 1, 7, 1, 8, 9, 3, 0, 5 };   /* 9 is clamped to 1 */
        ic_tape t;
        uint64_t got[8], i;
        const uint64_t *c;
        size_t n;
        ic_tape_init_replay(&t, tape, 8);
        for (i = 0; ic_tape_more(&t, i, 0, IC_TAPE_NO_MAX); i++) got[i] = ic_tape_draw(&t, 9);
        CHECK(i == 3 && got[0] == 7 && got[1] == 8 && got[2] == 3);
        c = ic_tape_choices(&t, &n);
        CHECK(n == 6 && c[4] == 1);            /* consumed prefix, canonical, stop flag stripped */
        ic_tape_free(&t);
    }
}

/* A generator that never stops by itself is cut off by the choice budget. */
static void test_choice_budget(void)
{
    uint64_t seed;
    for (seed = 0; seed < 50; seed++) {
        ic_tape t;
        unsigned nodes = 0, height = 0;
        size_t n, total = 0;
        uint64_t i, j;
        ic_tape_init_generate(&t, seed);
        ic_tape_set_size(&t, 100);
        ic_tape_set_max_choices(&t, 500);
        for (i = 0; ic_tape_more(&t, i, 0, IC_TAPE_NO_MAX); i++)
            for (j = 0; ic_tape_more(&t, j, 3, IC_TAPE_NO_MAX); j++) {
                (void)gen_tree(&t, 0, &nodes, &height);
                total++;
            }
        (void)ic_tape_choices(&t, &n);
        CHECK(n <= 500);
        CHECK(total < 100000);
        ic_tape_free(&t);

        /* the default budget grows with the size */
        ic_tape_init_generate(&t, seed);
        ic_tape_set_size(&t, 1);
        for (i = 0; i < 1000; i++) (void)ic_tape_draw(&t, UINT64_MAX);
        (void)ic_tape_choices(&t, &n);
        CHECK(n == 128);                       /* 64 * size + 64 */
        ic_tape_free(&t);
    }
}

/* ---------------------------------------------------------------- floats -- */

static double replay_f64(uint64_t mag, uint64_t sign)
{
    uint64_t c[2];
    ic_tape t;
    double d;
    c[0] = mag;
    c[1] = sign;
    ic_tape_init_replay(&t, c, 2);
    d = ic_tape_f64(&t);
    ic_tape_free(&t);
    return d;
}

static void test_float_order(void)
{
    double d;
    uint64_t tag = UINT64_C(1) << 63;
    d = replay_f64(0, 0);
    CHECK(d == 0.0 && !signbit(d));
    d = replay_f64(0, 1);
    CHECK(d == 0.0 && signbit(d));
    CHECK(replay_f64(1, 0) == 1.0);
    CHECK(replay_f64(5, 1) == -5.0);
    CHECK(replay_f64(5, 99) == -5.0);
    CHECK(replay_f64((UINT64_C(1) << 53) - 1, 0) == 9007199254740991.0);
    CHECK(replay_f64(tag | 1, 0) == 1.5);                  /* simplest non-integer */
    CHECK(replay_f64(tag | 2, 0) == 1.25);
    CHECK(replay_f64(tag | 3, 0) == 1.75);
    CHECK(replay_f64(tag | (UINT64_C(1) << 52) | 1, 0) == 2.5);
    CHECK(replay_f64(tag | (UINT64_C(1024) << 52), 0) == 0.5);
    CHECK(replay_f64(tag | (UINT64_C(1025) << 52), 0) == 0.25);
    CHECK(replay_f64(tag | (UINT64_C(2046) << 52) | (UINT64_C(1) << 51), 0) == DBL_TRUE_MIN);
    CHECK(isinf(replay_f64(tag | (UINT64_C(2047) << 52), 0)));
    CHECK(replay_f64(tag | (UINT64_C(2047) << 52), 1) < 0);
    CHECK(isnan(replay_f64(tag | (UINT64_C(2047) << 52) | 12345, 0)));
    CHECK(isnan(replay_f64(UINT64_MAX, 1)));
    CHECK(bits_of(replay_f64(UINT64_MAX, 1)) == UINT64_C(0x7FF8000000000000));

    /* canonical forms: a non-canonical code for 1.0, and NaN's sign */
    {
        uint64_t c[2] = { tag, 1 }, c2[2] = { UINT64_MAX, 1 };
        const uint64_t *r;
        size_t n;
        ic_tape t;
        ic_tape_init_replay(&t, c, 2);
        CHECK(ic_tape_f64(&t) == -1.0);
        r = ic_tape_choices(&t, &n);
        CHECK(n == 2 && r[0] == 1 && r[1] == 1);
        ic_tape_free(&t);

        ic_tape_init_replay(&t, c2, 2);
        CHECK(isnan(ic_tape_f64(&t)));
        r = ic_tape_choices(&t, &n);
        CHECK(n == 1 && r[0] == (tag | (UINT64_C(2047) << 52) | 1));
        ic_tape_free(&t);

        /* finite forms clamp, f32 rounds to a float */
        ic_tape_init_replay(&t, c2, 2);
        CHECK(ic_tape_f64_finite(&t) == -DBL_MAX);
        ic_tape_free(&t);
        c2[0] = tag | (UINT64_C(2047) << 52);
        ic_tape_init_replay(&t, c2, 2);
        CHECK(ic_tape_f32_finite(&t) == -FLT_MAX);
        ic_tape_free(&t);
        c2[0] = tag | (UINT64_C(1000) << 52);                 /* 2^1000 */
        ic_tape_init_replay(&t, c2, 2);
        CHECK(isinf(ic_tape_f32(&t)));
        ic_tape_free(&t);
    }
}

static void test_float_generation(void)
{
    ic_tape t;
    int i;
    bool pz = false, nz = false, one = false, pinf = false, ninf = false, nan_ = false;
    bool tiny = false, denorm = false, huge = false, neg = false, frac = false;
    bool fpz = false, fnz = false, fone = false, finf = false, fnan = false;
    bool ftiny = false, fdenorm = false, fhuge = false;
    int integers = 0, negatives = 0;

    for (i = 0; i < 30000; i++) {
        double d, df;
        float f, ff;
        if (i % 500 == 0) {           /* a fresh case every 4000 choices */
            if (i) ic_tape_free(&t);
            ic_tape_init_generate(&t, 31337 + (uint64_t)i);
            ic_tape_set_size(&t, 100);
        }
        d = ic_tape_f64(&t);
        f = ic_tape_f32(&t);
        df = ic_tape_f64_finite(&t);
        ff = ic_tape_f32_finite(&t);
        if (isnan(d)) {
            nan_ = true;
            CHECK(bits_of(d) == UINT64_C(0x7FF8000000000000));
        } else {
            if (d == 0.0 && !signbit(d)) pz = true;
            if (d == 0.0 && signbit(d)) nz = true;
            if (d == 1.0) one = true;
            if (isinf(d) && d > 0) pinf = true;
            if (isinf(d) && d < 0) ninf = true;
            if (d == DBL_MIN) tiny = true;
            if (d == DBL_TRUE_MIN) denorm = true;
            if (d == DBL_MAX || d == -DBL_MAX) huge = true;
            if (d < 0) neg = true;
            if (signbit(d)) negatives++;
            if (isfinite(d) && !is_integral(d)) frac = true;
            if (is_integral(d)) integers++;
        }
        if (isnan(f)) {
            fnan = true;
            CHECK(bits_of_f(f) == 0x7FC00000u);
        } else {
            if (f == 0.0f && !signbit(f)) fpz = true;
            if (f == 0.0f && signbit(f)) fnz = true;
            if (f == 1.0f) fone = true;
            if (isinf(f)) finf = true;
            if (f == FLT_MIN || f == -FLT_MIN) ftiny = true;
            if (f == FLT_TRUE_MIN || f == -FLT_TRUE_MIN) fdenorm = true;
            if (f == FLT_MAX || f == -FLT_MAX) fhuge = true;
        }
        CHECK(isfinite(df));
        CHECK(isfinite(ff));
    }
    CHECK(pz && nz && one && pinf && ninf && nan_ && tiny && denorm && huge && neg && frac);
    CHECK(fpz && fnz && fone && finf && fnan && ftiny && fdenorm && fhuge);
    CHECK_MSG(integers > 6000 && integers < 21000, "integer-valued: %d of 30000", integers);
    CHECK_MSG(negatives > 13000 && negatives < 16000, "negative: %d of 30000", negatives);
    ic_tape_free(&t);
}

typedef struct {
    int    kind;
    double x;
    float  xf;
} fctx;

/* kind 0: x < 1000.5      kind 1: x is finite      kind 2: x == x
 * kind 3: x >= 0 or NaN   kind 4: x is an integer or not finite
 * kind 5 (f32): x > -3.25 or NaN */
static int prop_float(ic_tape *t, void *ctx)
{
    fctx *c = ctx;
    if (c->kind == 5) {
        c->xf = ic_tape_f32(t);
        return (c->xf > -3.25f || isnan(c->xf)) ? IC_PROP_PASS : IC_PROP_FAIL;
    }
    c->x = ic_tape_f64(t);
    switch (c->kind) {
    case 0: return (c->x < 1000.5 || isnan(c->x)) ? IC_PROP_PASS : IC_PROP_FAIL;
    case 1: return isfinite(c->x) ? IC_PROP_PASS : IC_PROP_FAIL;
    case 2: return c->x == c->x ? IC_PROP_PASS : IC_PROP_FAIL;
    case 3: return (c->x >= 0 || isnan(c->x)) && !signbit(c->x) ? IC_PROP_PASS : IC_PROP_FAIL;
    default: return (!isfinite(c->x) || is_integral(c->x)) ? IC_PROP_PASS : IC_PROP_FAIL;
    }
}

static void test_float_shrinking(void)
{
    static const char *const names[6] = { "x < 1000.5", "finite", "x == x", "x >= 0", "integer", "f32 > -3.25" };
    int found[6] = { 0 }, kind;
    uint64_t seed;
    for (seed = 1; seed <= 40; seed++) {
        for (kind = 0; kind < 6; kind++) {
            fctx c;
            ic_prop_result r;
            bool ok;
            c.kind = kind;
            c.x = 0;
            c.xf = 0;
            r = run_prop(seed, prop_float, &c);
            if (r.outcome != IC_PROP_FAILED) {
                CHECK(r.outcome == IC_PROP_OK);
                ic_prop_result_free(&r);
                continue;
            }
            found[kind]++;
            CHECK(ic_prop_replay(&r, prop_float, &c) == IC_PROP_FAIL);
            switch (kind) {
            case 0: ok = c.x == 1001.0; break;
            case 1: ok = isinf(c.x) && c.x > 0; break;
            case 2: ok = isnan(c.x); break;
            case 3: ok = c.x == 0.0 && signbit(c.x); break;
            /* 1.5 has the smallest code; 0.5 is where bisection stops when
             * it comes from a fraction below one */
            case 4: ok = c.x == 1.5 || c.x == 0.5; break;
            default: ok = c.xf == -4.0f; break;
            }
            CHECK_MSG(ok, "%s, seed %llu: shrunk to %.17g / %.9g", names[kind],
                      (unsigned long long)seed, c.x, (double)c.xf);
            ic_prop_result_free(&r);
        }
    }
    /* one float per case: infinity and NaN each turn up in most runs of 100 */
    CHECK(found[0] == 40 && found[3] == 40 && found[4] == 40 && found[5] == 40);
    CHECK_MSG(found[1] >= 36 && found[2] >= 32, "non-finite found in %d, NaN in %d of 40 runs",
              found[1], found[2]);
    if (getenv("IC_TAPE_TEST_VERBOSE"))
        fprintf(stderr, "  floats: non-finite found in %d, NaN in %d of 40 runs\n", found[1], found[2]);
}

/* ------------------------------------------------------------ characters -- */

static void test_char_mapping(void)
{
    const uint64_t count = UINT64_C(0x110000) - 0x800;     /* scalar values */
    unsigned char *seen = calloc(0x110000, 1);
    uint64_t k, distinct = 0;
    bool ok = true;
    static const char first[] = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 !";
    for (k = 0; k < count + 3; k++) {
        ic_tape t;
        uint32_t c;
        uint64_t choice = k;
        ic_tape_init_replay(&t, &choice, 1);
        c = ic_tape_char(&t);
        ic_tape_free(&t);
        if (c > 0x10FFFF || (c >= 0xD800 && c <= 0xDFFF)) {
            ok = false;
            break;
        }
        if (k < count) {
            if (seen[c]) {
                ok = false;
                break;
            }
            seen[c] = 1;
            distinct++;
        } else if (c != 0x10FFFF) {       /* beyond the last choice: clamped */
            ok = false;
        }
        if (k < sizeof first - 1 && c != (uint32_t)first[k]) ok = false;
        if (k >= 128 && k < 0xD800 && c != k) ok = false;
    }
    CHECK(ok);
    CHECK(distinct == count);              /* every scalar value, exactly once */
    free(seen);
}

static void test_char_generation(void)
{
    int batch, i, ascii = 0, printable = 0, two = 0, three = 0, four = 0;
    bool nul = false, last = false;
    uint32_t *vals = malloc(4000 * sizeof *vals);

    for (batch = 0; batch < 10; batch++) {
        ic_tape t, r;
        const uint64_t *c;
        size_t n;
        ic_tape_init_generate(&t, 404 + (uint64_t)batch);
        ic_tape_set_size(&t, 100);
        for (i = 0; i < 4000; i++) {
            uint32_t ch = ic_tape_char(&t);
            vals[i] = ch;
            CHECK(ch <= 0x10FFFF && !(ch >= 0xD800 && ch <= 0xDFFF));
            if (ch < 0x80) ascii++;
            if (ch >= 0x20 && ch < 0x7F) printable++;
            if (ch >= 0x80 && ch < 0x800) two++;
            if (ch >= 0x800 && ch < 0x10000) three++;
            if (ch >= 0x10000) four++;
            if (ch == 0) nul = true;
            if (ch == 0x10FFFF) last = true;
        }
        c = ic_tape_choices(&t, &n);
        ic_tape_init_replay(&r, c, n);
        for (i = 0; i < 4000; i++)
            if (ic_tape_char(&r) != vals[i]) break;
        CHECK(i == 4000);
        ic_tape_free(&r);
        ic_tape_free(&t);
    }
    CHECK_MSG(ascii > 28000 && ascii < 33000, "ASCII: %d of 40000", ascii);
    CHECK_MSG(printable > 26000, "printable: %d of 40000", printable);
    CHECK(two > 1500 && three > 1500 && four > 1000);
    CHECK(nul && last);
    free(vals);
}

/* ---------------------------------------------------------------- driver -- */

typedef struct {
    uint32_t sizes[4096];
    size_t   n;
} size_log;

static int prop_log_sizes(ic_tape *t, void *ctx)
{
    size_log *l = ctx;
    if (l->n < 4096) l->sizes[l->n] = ic_tape_size(t);
    l->n++;
    (void)ic_tape_draw(t, 10);
    return IC_PROP_PASS;
}

static void test_driver_passing(void)
{
    ilist *l = calloc(1, sizeof *l);
    size_log *log = calloc(1, sizeof *log);
    ic_prop_result r;
    ic_prop_config c;
    size_t i;

    l->lo = -1000;
    l->hi = 1000;
    r = run_prop(1, prop_always_passes, l);
    CHECK(r.outcome == IC_PROP_OK);
    CHECK(r.cases_passed == 100 && r.discards == 0 && l->calls == 100);
    CHECK(r.choices == NULL && r.n_choices == 0 && r.seed == 1);
    ic_prop_result_free(&r);

    /* NULL config: the defaults */
    l->calls = 0;
    CHECK(ic_prop_run(NULL, prop_always_passes, l, &r) == IC_PROP_OK);
    CHECK(r.cases_passed == 100 && l->calls == 100 && r.seed == 0);
    ic_prop_result_free(&r);

    /* sizes: 0 first, growing, max_size last */
    r = run_prop(2, prop_log_sizes, log);
    CHECK(log->n == 100 && log->sizes[0] == 0 && log->sizes[1] == 1 && log->sizes[99] == 100);
    for (i = 1; i < 100; i++) CHECK(log->sizes[i] >= log->sizes[i - 1]);
    ic_prop_result_free(&r);

    memset(&c, 0, sizeof c);
    c.cases = 7;
    c.max_size = 30;
    log->n = 0;
    CHECK(ic_prop_run(&c, prop_log_sizes, log, &r) == IC_PROP_OK);
    CHECK(r.cases_passed == 7 && log->n == 7 && log->sizes[0] == 0 && log->sizes[6] == 30);
    ic_prop_result_free(&r);

    c.cases = 1;
    log->n = 0;
    CHECK(ic_prop_run(&c, prop_log_sizes, log, &r) == IC_PROP_OK);
    CHECK(log->n == 1 && log->sizes[0] == 30);
    ic_prop_result_free(&r);

    c.cases = 1000;
    c.max_size = 0;
    log->n = 0;
    CHECK(ic_prop_run(&c, prop_log_sizes, log, &r) == IC_PROP_OK);
    CHECK(log->n == 1000 && log->sizes[0] == 0 && log->sizes[999] == 100);
    ic_prop_result_free(&r);

    free(l);
    free(log);
}

static bool list_is(const ilist *l, size_t n, const int64_t *want)
{
    size_t i;
    if (l->n != n) return false;
    for (i = 0; i < n; i++)
        if (l->v[i] != want[i]) return false;
    return true;
}

static void print_list(const char *what, uint64_t seed, const ilist *l)
{
    size_t i;
    fprintf(stderr, "  %s, seed %llu: [", what, (unsigned long long)seed);
    for (i = 0; i < l->n && i < 12; i++) fprintf(stderr, "%s%lld", i ? ", " : "", (long long)l->v[i]);
    fprintf(stderr, "%s]\n", l->n > 12 ? ", ..." : "");
}

/* Run `prop` over lists with elements in [lo, hi] for many seeds; every
 * failure found must shrink to one of the two expected lists. Returns how
 * many seeds found a failure. */
static int expect_minimal(const char *what, ic_prop_fn prop, int64_t lo, int64_t hi,
                          size_t n1, const int64_t *want1, size_t n2, const int64_t *want2)
{
    ilist *l = calloc(1, sizeof *l);
    uint64_t seed;
    int found = 0;
    long worst_calls = 0;
    for (seed = 1; seed <= 60; seed++) {
        ic_prop_result r;
        l->lo = lo;
        l->hi = hi;
        r = run_prop(seed, prop, l);
        if (r.outcome == IC_PROP_FAILED) {
            bool ok;
            found++;
            CHECK(!r.flaky);
            CHECK(r.shrink_calls <= IC_SHRINK_DEFAULT_BUDGET);
            CHECK(r.n_choices <= r.n_original);
            if ((long)r.shrink_calls > worst_calls) worst_calls = (long)r.shrink_calls;
            CHECK(ic_prop_replay(&r, prop, l) == IC_PROP_FAIL);
            ok = list_is(l, n1, want1) || (want2 && list_is(l, n2, want2));
            CHECK_MSG(ok, "%s: not minimal", what);
            if (!ok) print_list(what, seed, l);
        } else {
            CHECK(r.outcome == IC_PROP_OK);
        }
        ic_prop_result_free(&r);
    }
    CHECK_MSG(found >= 55, "%s: only %d of 60 seeds found a failure", what, found);
    if (getenv("IC_TAPE_TEST_VERBOSE"))
        fprintf(stderr, "  %-34s found %2d/60, most shrink calls %ld\n", what, found, worst_calls);
    free(l);
    return found;
}

static void test_known_minimal_counterexamples(void)
{
    static const int64_t l100[] = { 100 }, l8[] = { 8 }, lm8[] = { -8 };
    static const int64_t l10[] = { 1, 0 }, l0m1[] = { 0, -1 }, l00[] = { 0, 0 };
    static const int64_t l4060[] = { 40, 60 }, l00000[] = { 0, 0, 0, 0, 0 };
    static const int64_t lm10m11[] = { -10, -11 }, l123[] = { 1, 2, 3 };

    /* "sum < 100" shrinks to the single element 100 */
    expect_minimal("sum<100 in [-1000,1000]", prop_sum_below_100, -1000, 1000, 1, l100, 0, NULL);
    expect_minimal("sum<100 in [0,10000]", prop_sum_below_100, 0, 10000, 1, l100, 0, NULL);
    expect_minimal("sum<100 in i64", prop_sum_below_100, INT64_MIN, INT64_MAX, 1, l100, 0, NULL);
    /* ... and when no single element can reach 100, to the smallest pair */
    expect_minimal("sum<100 in [0,60]", prop_sum_below_100, 0, 60, 2, l4060, 0, NULL);

    /* "no element > 7" shrinks to [8] */
    expect_minimal("none>7 in [-1000,1000]", prop_none_above_7, -1000, 1000, 1, l8, 0, NULL);
    expect_minimal("none>7 in i64", prop_none_above_7, INT64_MIN, INT64_MAX, 1, l8, 0, NULL);
    expect_minimal("none>7 in [0,255]", prop_none_above_7, 0, 255, 1, l8, 0, NULL);
    expect_minimal("none<-7 in i64", prop_none_below_minus_7, INT64_MIN, INT64_MAX, 1, lm8, 0, NULL);

    /* "the list is sorted" shrinks to [1, 0]; with negative numbers [0, -1]
     * is the other list of two that cannot be made simpler */
    expect_minimal("sorted in [0,1000]", prop_sorted, 0, 1000, 2, l10, 0, NULL);
    expect_minimal("sorted in u63", prop_sorted, 0, INT64_MAX, 2, l10, 0, NULL);
    expect_minimal("sorted in [-1000,1000]", prop_sorted, -1000, 1000, 2, l10, 2, l0m1);
    expect_minimal("sorted in i64", prop_sorted, INT64_MIN, INT64_MAX, 2, l10, 2, l0m1);
    expect_minimal("sorted in [-50,-10]", prop_sorted, -50, -10, 2, lm10m11, 0, NULL);

    /* needs two choices lowered together */
    expect_minimal("distinct in [-20,20]", prop_distinct, -20, 20, 2, l00, 0, NULL);
    /* needs the elements put in order */
    expect_minimal("lacks 1,2,3 in [0,9]", prop_lacks_1_2_3, 0, 9, 3, l123, 0, NULL);
    /* needs elements deleted but not too many */
    expect_minimal("len<5 in i64", prop_shorter_than_5, INT64_MIN, INT64_MAX, 5, l00000, 0, NULL);
}

static void test_string_properties(void)
{
    uint64_t seed;
    int found[4] = { 0 };
    ustr *s = calloc(1, sizeof *s);
    for (seed = 1; seed <= 40; seed++) {
        int kind;
        for (kind = 0; kind < 4; kind++) {
            ic_prop_result r;
            s->kind = kind;
            r = run_prop(seed, prop_string, s);
            if (r.outcome != IC_PROP_FAILED) {
                ic_prop_result_free(&r);
                continue;
            }
            found[kind]++;
            CHECK(ic_prop_replay(&r, prop_string, s) == IC_PROP_FAIL);
            switch (kind) {
            case 0:
                CHECK_MSG(s->n == 3 && s->c[0] == 'a' && s->c[1] == 'a' && s->c[2] == 'a',
                          "seed %llu: len %zu", (unsigned long long)seed, s->n);
                break;
            case 1:
                CHECK_MSG(s->n == 1 && s->c[0] == 0x80, "seed %llu: len %zu, U+%04X",
                          (unsigned long long)seed, s->n, (unsigned)s->c[0]);
                break;
            case 2:
                CHECK_MSG(s->n == 2 && s->c[0] == 'A' && s->c[1] == '0', "seed %llu: len %zu, %c%c",
                          (unsigned long long)seed, s->n, (int)s->c[0], (int)s->c[1]);
                break;
            default:
                CHECK_MSG(s->n == 1 && s->c[0] == 'x', "seed %llu: len %zu", (unsigned long long)seed, s->n);
                break;
            }
            ic_prop_result_free(&r);
        }
    }
    CHECK(found[0] == 40 && found[1] == 40);
    CHECK_MSG(found[2] >= 36 && found[3] >= 30, "found %d and %d of 40", found[2], found[3]);
    free(s);
}

/* ------------------------------------------------------------- discards -- */

typedef struct {
    uint64_t x;
    long     calls, discards;
    int      kind;
} dctx;

/* kind 0: assume(x % 10 == 3); assert x < 500      (minimal: 503)
 * kind 1: assume(x % 4 == 0);  always passes
 * kind 2: assume(false)
 * kind 3: as kind 0, but discards by return value instead of marking */
static int prop_discarding(ic_tape *t, void *ctx)
{
    dctx *c = ctx;
    c->calls++;
    c->x = ic_tape_u64_in(t, 0, 100000);
    switch (c->kind) {
    case 0:
        if (c->x % 10 != 3) {
            c->discards++;
            ic_tape_discard(t);
            return IC_PROP_PASS;         /* the mark wins over the return value */
        }
        return c->x < 500 ? IC_PROP_PASS : IC_PROP_FAIL;
    case 1:
        if (c->x % 4 != 0) {
            ic_tape_discard(t);
            return IC_PROP_FAIL;         /* here too */
        }
        return IC_PROP_PASS;
    case 2:
        return IC_PROP_DISCARD;
    default:
        if (c->x % 10 != 3) return IC_PROP_DISCARD;
        return c->x < 500 ? IC_PROP_PASS : IC_PROP_FAIL;
    }
}

static void test_discards(void)
{
    uint64_t seed;
    for (seed = 1; seed <= 30; seed++) {
        dctx c;
        ic_prop_result r;
        ic_prop_config cfg;

        memset(&c, 0, sizeof c);
        c.kind = 0;
        r = run_prop(seed, prop_discarding, &c);
        CHECK(r.outcome == IC_PROP_FAILED);
        if (r.outcome == IC_PROP_FAILED) {
            CHECK(r.discards > 0);
            CHECK(ic_prop_replay(&r, prop_discarding, &c) == IC_PROP_FAIL);
            CHECK_MSG(c.x == 503, "seed %llu: %llu", (unsigned long long)seed, (unsigned long long)c.x);
        }
        ic_prop_result_free(&r);

        memset(&c, 0, sizeof c);
        c.kind = 3;
        r = run_prop(seed, prop_discarding, &c);
        CHECK(r.outcome == IC_PROP_FAILED);
        if (r.outcome == IC_PROP_FAILED) {
            CHECK(ic_prop_replay(&r, prop_discarding, &c) == IC_PROP_FAIL);
            CHECK(c.x == 503);
        }
        ic_prop_result_free(&r);

        /* three cases in four are discarded, yet 100 cases pass */
        memset(&c, 0, sizeof c);
        c.kind = 1;
        r = run_prop(seed, prop_discarding, &c);
        CHECK(r.outcome == IC_PROP_OK);
        CHECK(r.cases_passed == 100);
        CHECK_MSG(r.discards > 100 && r.discards < 600, "discards: %u", r.discards);
        CHECK(c.calls == (long)r.cases_passed + (long)r.discards);
        ic_prop_result_free(&r);

        /* nothing satisfies the assumption: give up after cases * 10 discards */
        memset(&c, 0, sizeof c);
        c.kind = 2;
        r = run_prop(seed, prop_discarding, &c);
        CHECK(r.outcome == IC_PROP_GAVE_UP);
        CHECK(r.cases_passed == 0 && r.discards == 1001 && c.calls == 1001);
        CHECK(r.choices == NULL);
        ic_prop_result_free(&r);

        memset(&cfg, 0, sizeof cfg);
        cfg.seed = seed;
        cfg.cases = 20;
        cfg.max_discard_ratio = 3;
        memset(&c, 0, sizeof c);
        c.kind = 2;
        CHECK(ic_prop_run(&cfg, prop_discarding, &c, &r) == IC_PROP_GAVE_UP);
        CHECK(r.discards == 61 && c.calls == 61);
        ic_prop_result_free(&r);
    }
}

/* ----------------------------------------------------------------- trees -- */

typedef struct {
    int      kind;       /* 0: no leaf above 7;  1: height below 3;       */
    uint64_t max_leaf;   /* 2: no leaf above 7, or the value after the    */
    unsigned nodes, height; /*  tree is not 5                             */
    uint64_t after;
} tctx;

static int prop_tree(ic_tape *t, void *ctx)
{
    tctx *c = ctx;
    c->nodes = 0;
    c->height = 0;
    c->max_leaf = gen_tree(t, 0, &c->nodes, &c->height);
    if (c->kind == 0) return c->max_leaf > 7 ? IC_PROP_FAIL : IC_PROP_PASS;
    if (c->kind == 1) return c->height >= 3 ? IC_PROP_FAIL : IC_PROP_PASS;
    c->after = ic_tape_draw(t, 9);
    return c->max_leaf > 7 && c->after == 5 ? IC_PROP_FAIL : IC_PROP_PASS;
}

/* The same shape of tree, where left and right are not interchangeable:
 * `*bad` is set if some inner node has a leaf above 7 as its LEFT child.
 * Returns the leaf value, or UINT64_MAX for an inner node. */
static uint64_t gen_sided_tree(ic_tape *t, int depth, unsigned *nodes, bool *bad)
{
    uint64_t r = UINT64_MAX;
    ic_tape_span_begin(t);
    (*nodes)++;
    if (depth < 40 && ic_tape_draw(t, 2) != 0) {
        uint64_t left = gen_sided_tree(t, depth + 1, nodes, bad);
        (void)gen_sided_tree(t, depth + 1, nodes, bad);
        if (left != UINT64_MAX && left > 7) *bad = true;
    } else {
        r = ic_tape_u64_in(t, 0, 255);
    }
    ic_tape_span_end(t);
    return r;
}

typedef struct {
    unsigned nodes;
    uint64_t after;
} sctx;

static int prop_sided_tree(ic_tape *t, void *ctx)
{
    sctx *c = ctx;
    bool bad = false;
    c->nodes = 0;
    (void)gen_sided_tree(t, 0, &c->nodes, &bad);
    c->after = ic_tape_draw(t, 9);
    return bad && c->after == 5 ? IC_PROP_FAIL : IC_PROP_PASS;
}

/* A list of records of twelve fields, then one more value. */
typedef struct {
    size_t   n;
    uint64_t first[12];      /* the fields of the first record */
    uint64_t after;
} rctx;

static int prop_records(ic_tape *t, void *ctx)
{
    rctx *c = ctx;
    uint64_t i;
    int f;
    bool bad = false;
    for (i = 0; ic_tape_more(t, i, 0, IC_TAPE_NO_MAX); i++) {
        for (f = 0; f < 12; f++) {
            uint64_t v = ic_tape_u64_in(t, 0, 255);
            if (i == 0) c->first[f] = v;
            if (f == 0 && v > 7) bad = true;
        }
    }
    c->n = (size_t)i;
    c->after = ic_tape_draw(t, 9);
    return bad && c->after == 5 ? IC_PROP_FAIL : IC_PROP_PASS;
}

static void test_tree_shrinking(void)
{
    uint64_t seed;
    for (seed = 1; seed <= 40; seed++) {
        tctx c;
        ic_prop_result r;

        /* a tree shrinks to the one leaf that matters: spans are hoisted */
        c.kind = 0;
        r = run_prop(seed, prop_tree, &c);
        CHECK(r.outcome == IC_PROP_FAILED);
        if (r.outcome == IC_PROP_FAILED) {
            CHECK(ic_prop_replay(&r, prop_tree, &c) == IC_PROP_FAIL);
            CHECK_MSG(c.nodes == 1 && c.max_leaf == 8, "seed %llu: %u nodes, max leaf %llu",
                      (unsigned long long)seed, c.nodes, (unsigned long long)c.max_leaf);
            CHECK(r.n_choices == 2 && r.choices[0] == 0 && r.choices[1] == 8);
        }
        ic_prop_result_free(&r);

        /* the smallest tree of height 3: Node(Node(0, 0), 0) */
        c.kind = 1;
        r = run_prop(seed, prop_tree, &c);
        CHECK(r.outcome == IC_PROP_FAILED);
        if (r.outcome == IC_PROP_FAILED) {
            CHECK(ic_prop_replay(&r, prop_tree, &c) == IC_PROP_FAIL);
            CHECK_MSG(c.nodes == 5 && c.height == 3 && c.max_leaf == 0, "seed %llu: %u nodes, height %u",
                      (unsigned long long)seed, c.nodes, c.height);
            CHECK(r.n_choices == 2 && r.choices[0] == 1 && r.choices[1] == 1);
        }
        ic_prop_result_free(&r);
    }
}

/* Structure in the middle of a case: what follows it must stay in place, so
 * deleting a tail is not enough. A subtree has to be hoisted into the place
 * of its parent, and a whole record has to be deleted as one span. */
static void test_shrinking_inside_a_case(void)
{
    uint64_t seed;
    int found_tree = 0, found_records = 0, found_sided = 0;
    for (seed = 1; seed <= 60; seed++) {
        tctx c;
        rctx rc;
        sctx sc;
        ic_prop_result r;
        int f;

        /* Node(Leaf 8, Leaf 0) then 5: reached only by hoisting a subtree */
        r = run_prop(seed, prop_sided_tree, &sc);
        if (r.outcome == IC_PROP_FAILED) {
            static const uint64_t want[6] = { 1, 0, 8, 0, 0, 5 };
            found_sided++;
            CHECK(ic_prop_replay(&r, prop_sided_tree, &sc) == IC_PROP_FAIL);
            CHECK_MSG(sc.nodes == 3 && r.n_choices == 6 && memcmp(r.choices, want, sizeof want) == 0,
                      "seed %llu: %u nodes, %zu choices", (unsigned long long)seed, sc.nodes, r.n_choices);
        }
        ic_prop_result_free(&r);

        c.kind = 2;
        r = run_prop(seed, prop_tree, &c);
        if (r.outcome == IC_PROP_FAILED) {
            found_tree++;
            CHECK(ic_prop_replay(&r, prop_tree, &c) == IC_PROP_FAIL);
            CHECK_MSG(c.nodes == 1 && c.max_leaf == 8 && c.after == 5, "seed %llu: %u nodes, max leaf %llu",
                      (unsigned long long)seed, c.nodes, (unsigned long long)c.max_leaf);
            CHECK(r.n_choices == 3 && r.choices[0] == 0 && r.choices[1] == 8 && r.choices[2] == 5);
        }
        ic_prop_result_free(&r);

        memset(&rc, 0, sizeof rc);
        r = run_prop(seed, prop_records, &rc);
        if (r.outcome == IC_PROP_FAILED) {
            bool rest_zero = true;
            found_records++;
            CHECK(ic_prop_replay(&r, prop_records, &rc) == IC_PROP_FAIL);
            for (f = 1; f < 12; f++)
                if (rc.first[f] != 0) rest_zero = false;
            CHECK_MSG(rc.n == 1 && rc.first[0] == 8 && rest_zero && rc.after == 5,
                      "seed %llu: %zu records, first field %llu", (unsigned long long)seed, rc.n,
                      (unsigned long long)rc.first[0]);
        }
        ic_prop_result_free(&r);
    }
    CHECK_MSG(found_tree >= 45 && found_records >= 45 && found_sided >= 35, "found %d, %d and %d of 60",
              found_tree, found_records, found_sided);
}

/* -------------------------------------------------------- shrinker, direct -- */

typedef struct {
    int     kind;
    int64_t a, b;
    long    calls;
    int     fail_first_n;     /* flaky test: fail only this many times */
    ilist  *l;
} zctx;

/* A family of arbitrary predicates, to check the shrinker's guarantees
 * rather than particular answers. */
static int prop_fuzz(ic_tape *t, void *ctx)
{
    zctx *c = ctx;
    ilist *l = c->l;
    size_t i, count = 0;
    int64_t sum = 0, x = 0;
    double d;
    c->calls++;
    gen_ilist(t, l);
    d = ic_tape_f64(t);
    for (i = 0; i < l->n; i++) {
        sum += l->v[i];
        x ^= l->v[i];
        if (l->v[i] >= c->a) count++;
    }
    switch (c->kind) {
    case 0: return count >= (size_t)c->b ? IC_PROP_FAIL : IC_PROP_PASS;
    case 1: return l->n >= 2 && sum % (c->a + 2) == c->b % (c->a + 2) ? IC_PROP_FAIL : IC_PROP_PASS;
    case 2: return l->n >= (size_t)c->b && l->v[l->n - 1] < l->v[0] ? IC_PROP_FAIL : IC_PROP_PASS;
    case 3:
        if (l->n % 2 == 1) return IC_PROP_DISCARD;
        return x == c->a && l->n > 0 ? IC_PROP_FAIL : IC_PROP_PASS;
    case 4: return d > (double)c->a + 0.5 && l->n >= 1 ? IC_PROP_FAIL : IC_PROP_PASS;
    case 5:
        if (sum < 0) ic_tape_discard(t);
        return sum * sum > c->a * 50 ? IC_PROP_FAIL : IC_PROP_PASS;
    default: return (uint64_t)sum % 7 == 3 ? IC_PROP_FAIL : IC_PROP_PASS;
    }
}

static void test_shrinker_guarantees(void)
{
    uint64_t rs = 777;
    int round, failed = 0;
    ilist *l = calloc(1, sizeof *l);
    l->lo = -50;
    l->hi = 50;
    for (round = 0; round < 210; round++) {
        zctx c;
        ic_prop_config cfg;
        ic_prop_result r, r2;
        static const uint32_t budgets[3] = { 0, 150, 12 };

        memset(&c, 0, sizeof c);
        c.l = l;
        c.kind = round % 7;
        c.a = (int64_t)(test_rand(&rs) % 40);
        c.b = (int64_t)(test_rand(&rs) % 5) + 1;
        memset(&cfg, 0, sizeof cfg);
        cfg.seed = test_rand(&rs);
        cfg.shrink_budget = budgets[round % 3];

        ic_prop_run(&cfg, prop_fuzz, &c, &r);
        if (r.outcome == IC_PROP_FAILED) {
            uint32_t budget = cfg.shrink_budget ? cfg.shrink_budget : IC_SHRINK_DEFAULT_BUDGET;
            long before = c.calls;
            failed++;
            /* never a passing or discarded sequence */
            CHECK(!r.flaky);
            CHECK_MSG(ic_prop_replay(&r, prop_fuzz, &c) == IC_PROP_FAIL, "round %d", round);
            CHECK(ic_prop_replay_choices(r.choices, r.n_choices, r.case_size, prop_fuzz, &c) == IC_PROP_FAIL);
            CHECK(c.calls == before + 2);
            /* within budget, and never larger than what it started from */
            CHECK_MSG(r.shrink_calls <= budget, "round %d: %u calls", round, r.shrink_calls);
            CHECK(r.n_choices <= r.n_original);
            CHECK(r.n_choices == 0 || r.choices[r.n_choices - 1] != 0);

            /* deterministic: the same run again gives the same answer */
            ic_prop_run(&cfg, prop_fuzz, &c, &r2);
            CHECK(r2.outcome == IC_PROP_FAILED && r2.n_choices == r.n_choices &&
                  r2.shrink_steps == r.shrink_steps && r2.shrink_calls == r.shrink_calls &&
                  r2.case_seed == r.case_seed && r2.case_size == r.case_size &&
                  r2.fail_attempt == r.fail_attempt && r2.n_original == r.n_original);
            CHECK(r2.n_choices != r.n_choices || r.n_choices == 0 ||
                  memcmp(r.choices, r2.choices, r.n_choices * sizeof *r.choices) == 0);
            ic_prop_result_free(&r2);
        }
        ic_prop_result_free(&r);
    }
    CHECK_MSG(failed > 120, "only %d of 210 fuzz properties failed", failed);
    free(l);
}

static int prop_flaky(ic_tape *t, void *ctx)
{
    zctx *c = ctx;
    c->calls++;
    (void)ic_tape_u64(t);
    (void)ic_tape_u64(t);
    return c->calls <= c->fail_first_n ? IC_PROP_FAIL : IC_PROP_PASS;
}

static int prop_count_only(ic_tape *t, void *ctx)
{
    zctx *c = ctx;
    c->calls++;
    c->a = (int64_t)ic_tape_u64_in(t, 0, 1000000);
    c->b = (int64_t)ic_tape_u64_in(t, 0, 1000000);
    return c->a + c->b >= 1500 ? IC_PROP_FAIL : IC_PROP_PASS;
}

static void test_shrink_api(void)
{
    static const uint64_t start[] = { 123456, 654321, 0, 0 };
    static const uint64_t passing[] = { 3, 4, 0 };
    ic_shrink_result sr;
    ic_shrink_config sc;
    zctx c;
    uint32_t budget;

    /* default config */
    memset(&c, 0, sizeof c);
    ic_shrink(start, 4, prop_count_only, &c, NULL, &sr);
    CHECK(sr.reproduced && sr.steps > 0 && sr.calls == (uint32_t)c.calls);
    CHECK(sr.calls <= IC_SHRINK_DEFAULT_BUDGET);
    /* a = 1500, b = 0: one choice, because trailing zeros are not part of a tape */
    CHECK_MSG(sr.n == 1 && sr.choices[0] == 1500, "n=%zu [%llu, ...]", sr.n,
              (unsigned long long)(sr.n > 0 ? sr.choices[0] : 0));
    ic_shrink_result_free(&sr);
    CHECK(sr.choices == NULL);

    /* the budget is a hard limit on calls, whatever it is */
    for (budget = 1; budget <= 40; budget++) {
        memset(&c, 0, sizeof c);
        sc.budget = budget;
        sc.size = 10;
        ic_shrink(start, 4, prop_count_only, &c, &sc, &sr);
        CHECK(sr.reproduced);
        CHECK(sr.calls <= budget && (uint32_t)c.calls == sr.calls);
        CHECK(ic_prop_replay_choices(sr.choices, sr.n, 10, prop_count_only, &c) == IC_PROP_FAIL);
        ic_shrink_result_free(&sr);
    }

    /* an input that does not fail is handed back untouched */
    memset(&c, 0, sizeof c);
    ic_shrink(passing, 3, prop_count_only, &c, NULL, &sr);
    CHECK(!sr.reproduced && sr.steps == 0 && sr.calls == 1 && c.calls == 1);
    CHECK(sr.n == 3 && memcmp(sr.choices, passing, sizeof passing) == 0);
    ic_shrink_result_free(&sr);

    /* an empty failing input */
    memset(&c, 0, sizeof c);
    c.fail_first_n = 1000000;
    ic_shrink(NULL, 0, prop_flaky, &c, NULL, &sr);
    CHECK(sr.reproduced && sr.n == 0 && sr.steps == 0);
    ic_shrink_result_free(&sr);

    /* a test that fails once and then never again: reported as flaky */
    {
        ic_prop_result r;
        memset(&c, 0, sizeof c);
        c.fail_first_n = 1;
        r = run_prop(9, prop_flaky, &c);
        CHECK(r.outcome == IC_PROP_FAILED && r.flaky && r.shrink_steps == 0);
        CHECK(r.n_choices == r.n_original && r.fail_attempt == 0);
        ic_prop_result_free(&r);

        /* fails three times, then passes: whatever was reached did fail */
        memset(&c, 0, sizeof c);
        c.fail_first_n = 3;
        r = run_prop(9, prop_flaky, &c);
        CHECK(r.outcome == IC_PROP_FAILED && !r.flaky);
        ic_prop_result_free(&r);
    }
}

/* 600 values, of which only number 300 matters */
static int prop_wide(ic_tape *t, void *ctx)
{
    zctx *c = ctx;
    uint64_t v = 0;
    int i;
    c->calls++;
    for (i = 0; i < 600; i++) {
        uint64_t x = ic_tape_draw(t, 1000);
        if (i == 300) v = x;
    }
    return v > 7 ? IC_PROP_FAIL : IC_PROP_PASS;
}

/* Large cases must not be shrunk one choice at a time: whole runs of
 * elements are deleted, and whole runs of values are zeroed, in few calls. */
static void test_shrink_efficiency(void)
{
    enum { N = 1500 };
    uint64_t *tape = malloc((2 * N + 600) * sizeof *tape);
    ilist *l = calloc(1, sizeof *l);
    ic_shrink_config sc;
    ic_shrink_result sr;
    zctx c;
    uint64_t rs = 99;
    size_t i;

    /* a list of 1500 elements; one of them, in the middle, is above 7 */
    for (i = 0; i < N; i++) {
        tape[2 * i] = 1;
        tape[2 * i + 1] = i == 700 ? 200 : test_rand(&rs) % 8;
    }
    l->lo = 0;
    l->hi = 255;
    sc.budget = 300;
    sc.size = 100;
    ic_shrink(tape, 2 * N, prop_none_above_7, l, &sc, &sr);
    CHECK(sr.reproduced && sr.calls <= 300);
    CHECK_MSG(sr.n == 2 && sr.choices[0] == 1 && sr.choices[1] == 8, "left with %zu choices after %u calls",
              sr.n, sr.calls);
    ic_shrink_result_free(&sr);

    /* 600 independent values */
    for (i = 0; i < 600; i++) tape[i] = 1 + test_rand(&rs) % 1000;
    memset(&c, 0, sizeof c);
    sc.budget = 200;
    ic_shrink(tape, 600, prop_wide, &c, &sc, &sr);
    CHECK(sr.reproduced && sr.calls <= 200);
    CHECK_MSG(sr.n == 301 && sr.choices[300] == 8, "left with %zu choices after %u calls", sr.n, sr.calls);
    for (i = 0; i < 300 && i < sr.n; i++)
        if (sr.choices[i] != 0) break;
    CHECK(i == 300);
    ic_shrink_result_free(&sr);

    free(tape);
    free(l);
}

static void test_no_shrink_and_regeneration(void)
{
    ilist *l = calloc(1, sizeof *l);
    ic_prop_config cfg;
    ic_prop_result r;
    l->lo = -1000;
    l->hi = 1000;
    memset(&cfg, 0, sizeof cfg);
    cfg.seed = 4242;
    cfg.no_shrink = true;
    CHECK(ic_prop_run(&cfg, prop_sum_below_100, l, &r) == IC_PROP_FAILED);
    if (r.outcome == IC_PROP_FAILED) {
        ic_tape t;
        const uint64_t *c;
        size_t n;
        CHECK(r.n_choices == r.n_original && r.shrink_steps == 0 && r.shrink_calls == 0);
        CHECK(ic_prop_replay(&r, prop_sum_below_100, l) == IC_PROP_FAIL);
        CHECK((long)r.fail_attempt + 1 == l->calls - 1);
        /* the reported seed and size regenerate the original case */
        ic_tape_init_generate(&t, r.case_seed);
        ic_tape_set_size(&t, r.case_size);
        CHECK(prop_sum_below_100(&t, l) == IC_PROP_FAIL);
        c = ic_tape_choices(&t, &n);
        CHECK(n == r.n_choices && (n == 0 || memcmp(c, r.choices, n * sizeof *c) == 0));
        ic_tape_free(&t);
    }
    ic_prop_result_free(&r);
    free(l);
}

/* ---------------------------------------------------------------- panics -- */

static void panic_u64_range(void)
{
    ic_tape t;
    ic_tape_init_replay(&t, NULL, 0);
    (void)ic_tape_u64_in(&t, 5, 4);
}

static void panic_i64_range(void)
{
    ic_tape t;
    ic_tape_init_replay(&t, NULL, 0);
    (void)ic_tape_i64_in(&t, 1, -1);
}

static void panic_more(void)
{
    ic_tape t;
    ic_tape_init_replay(&t, NULL, 0);
    (void)ic_tape_more(&t, 0, 3, 2);
}

static void panic_endless(void)
{
    ic_tape t;
    uint64_t i;
    ic_tape_init_replay(&t, NULL, 0);
    for (i = 0; ic_tape_more(&t, i, UINT64_MAX, UINT64_MAX); i++) {
    }
}

static void expect_panic(void (*fn)(void), const char *needle)
{
    int fds[2];
    pid_t pid;
    char out[512];
    size_t len = 0;
    int status = 0;

    if (pipe(fds) != 0) {
        CHECK(false);
        return;
    }
    fflush(NULL);
    pid = fork();
    if (pid == 0) {
        dup2(fds[1], 2);
        close(fds[0]);
        close(fds[1]);
        fn();
        _exit(0);
    }
    close(fds[1]);
    for (;;) {
        ssize_t got = read(fds[0], out + len, sizeof out - 1 - len);
        if (got <= 0) break;
        len += (size_t)got;
        if (len == sizeof out - 1) break;
    }
    out[len] = 0;
    close(fds[0]);
    CHECK(pid > 0 && waitpid(pid, &status, 0) == pid);
    CHECK_MSG(WIFEXITED(status) && WEXITSTATUS(status) == 70, "status %d, stderr: %s", status, out);
    CHECK_MSG(strncmp(out, "panic: ", 7) == 0 && strstr(out, needle) != NULL, "stderr: %s", out);
}

static void test_panics(void)
{
    expect_panic(panic_u64_range, "lo > hi");
    expect_panic(panic_i64_range, "lo > hi");
    expect_panic(panic_more, "min > max");
    if (!getenv("IC_TAPE_TEST_SKIP_SLOW")) expect_panic(panic_endless, "does not terminate");
}

/* --------------------------------------------------------------- threads -- */

typedef struct {
    uint64_t seed;
    uint64_t digest;
} worker;

static uint64_t digest_result(uint64_t h, const ic_prop_result *r)
{
    size_t i;
    h = h * 1000003 + (uint64_t)r->outcome;
    h = h * 1000003 + r->cases_passed;
    h = h * 1000003 + r->discards;
    h = h * 1000003 + r->case_seed;
    h = h * 1000003 + r->shrink_steps;
    h = h * 1000003 + r->shrink_calls;
    for (i = 0; i < r->n_choices; i++) h = h * 1000003 + r->choices[i];
    return h;
}

static void *worker_main(void *arg)
{
    worker *w = arg;
    ilist *l = calloc(1, sizeof *l);
    ustr *s = calloc(1, sizeof *s);
    tctx tc;
    ic_prop_result r;
    uint64_t h = 0;

    l->lo = -1000;
    l->hi = 1000;
    r = run_prop(w->seed, prop_sum_below_100, l);
    h = digest_result(h, &r);
    ic_prop_result_free(&r);
    r = run_prop(w->seed, prop_sorted, l);
    h = digest_result(h, &r);
    ic_prop_result_free(&r);
    s->kind = 2;
    r = run_prop(w->seed, prop_string, s);
    h = digest_result(h, &r);
    ic_prop_result_free(&r);
    tc.kind = 0;
    r = run_prop(w->seed, prop_tree, &tc);
    h = digest_result(h, &r);
    ic_prop_result_free(&r);
    r = run_prop(w->seed, prop_always_passes, l);
    h = digest_result(h, &r);
    ic_prop_result_free(&r);

    w->digest = h;
    free(l);
    free(s);
    return NULL;
}

/* Property runs share no state: running them at the same time on several
 * threads gives exactly the results of running them one after another. */
static void test_threads(void)
{
    enum { N = 8 };
    worker alone[N], together[N];
    pthread_t th[N];
    int i;
    for (i = 0; i < N; i++) {
        alone[i].seed = together[i].seed = (uint64_t)(i % 4) + 1;   /* seeds repeat on purpose */
        alone[i].digest = together[i].digest = 0;
        worker_main(&alone[i]);
    }
    for (i = 0; i < N; i++) CHECK(pthread_create(&th[i], NULL, worker_main, &together[i]) == 0);
    for (i = 0; i < N; i++) CHECK(pthread_join(th[i], NULL) == 0);
    for (i = 0; i < N; i++) CHECK(alone[i].digest == together[i].digest && alone[i].digest != 0);
    CHECK(alone[0].digest == alone[4].digest && alone[0].digest != alone[1].digest);
}

/* ------------------------------------------------------------------ main -- */

int main(void)
{
    static const struct {
        const char *name;
        void (*fn)(void);
    } tests[] = {
        { "prng reference values", test_prng_reference },
        { "uniform draw", test_uniform_draw },
        { "determinism and replay", test_determinism_and_replay },
        { "golden values", test_golden_values },
        { "canonical form", test_canonical_form },
        { "simplest case", test_simplest_case },
        { "integer order", test_integer_order },
        { "integer ranges", test_integer_ranges },
        { "integer edge cases", test_integer_edge_cases },
        { "bool", test_bool },
        { "collection sizes", test_collection_sizes },
        { "choice budget", test_choice_budget },
        { "float order", test_float_order },
        { "float generation", test_float_generation },
        { "float shrinking", test_float_shrinking },
        { "char mapping", test_char_mapping },
        { "char generation", test_char_generation },
        { "driver, passing properties", test_driver_passing },
        { "known minimal counterexamples", test_known_minimal_counterexamples },
        { "string properties", test_string_properties },
        { "discards", test_discards },
        { "tree shrinking", test_tree_shrinking },
        { "shrinking inside a case", test_shrinking_inside_a_case },
        { "shrinker guarantees", test_shrinker_guarantees },
        { "shrink api", test_shrink_api },
        { "shrink efficiency", test_shrink_efficiency },
        { "no_shrink and regeneration", test_no_shrink_and_regeneration },
        { "panics", test_panics },
        { "threads", test_threads },
    };
    size_t i;
    for (i = 0; i < sizeof tests / sizeof tests[0]; i++) {
        long before = failures;
        tests[i].fn();
        printf("%s %s\n", failures == before ? "ok  " : "FAIL", tests[i].name);
        fflush(stdout);
    }
    if (failures) {
        printf("ic_tape: %ld of %ld checks FAILED\n", failures, checks);
        return 1;
    }
    printf("ic_tape: all %ld checks passed\n", checks);
    return 0;
}
