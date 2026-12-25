/* ic_tape.c -- choice tapes, shrinking and the property-test driver.
 * See ic_tape.h for the API contract. This file depends only on the C
 * standard library and must not include ic_rt.h. */

#ifdef IC_TAPE_CONFIG_H
#include IC_TAPE_CONFIG_H
#endif

#include "ic_tape.h"

#include <float.h>
#include <string.h>

#if !defined(IC_MALLOC) || !defined(IC_REALLOC) || !defined(IC_FREE) || !defined(IC_PANIC)
#include <stdio.h>
#include <stdlib.h>
#endif

#ifndef IC_MALLOC
#define IC_MALLOC(n) malloc(n)
#endif
#ifndef IC_REALLOC
#define IC_REALLOC(p, n) realloc((p), (n))
#endif
#ifndef IC_FREE
#define IC_FREE(p) free(p)
#endif
#ifndef IC_PANIC
#define IC_PANIC(msg) (fprintf(stderr, "panic: %s\n", (msg)), exit(70))
#endif

enum { MODE_GENERATE = 0, MODE_REPLAY = 1 };
enum { SPAN_ELEMENT = 0, SPAN_EXPLICIT = 1, SPAN_STOP = 2 };

/* ------------------------------------------------------------- utilities -- */

static void *xmalloc(size_t n)
{
    void *p = IC_MALLOC(n ? n : 1);
    if (!p) IC_PANIC("ic_tape: out of memory");
    return p;
}

static void *xrealloc(void *old, size_t n)
{
    void *p = IC_REALLOC(old, n ? n : 1);
    if (!p) IC_PANIC("ic_tape: out of memory");
    return p;
}

static uint64_t *dup_choices(const uint64_t *c, size_t n)
{
    uint64_t *p = xmalloc((n ? n : 1) * sizeof *p);
    if (n) memcpy(p, c, n * sizeof *p);
    return p;
}

/* Number of bits needed to write x (0 for 0). */
static unsigned bit_length(uint64_t x)
{
    unsigned n = 0;
    while (x) { n++; x >>= 1; }
    return n;
}

/* uint64 -> int64 by two's complement, without implementation-defined
 * conversion. */
static int64_t u2i(uint64_t x)
{
    return x <= (uint64_t)INT64_MAX ? (int64_t)x : -(int64_t)(~x) - 1;
}

/* ------------------------------------------------------------------ PRNG -- */

static uint64_t splitmix64_next(uint64_t *state)
{
    uint64_t z = (*state += UINT64_C(0x9E3779B97F4A7C15));
    z = (z ^ (z >> 30)) * UINT64_C(0xBF58476D1CE4E5B9);
    z = (z ^ (z >> 27)) * UINT64_C(0x94D049BB133111EB);
    return z ^ (z >> 31);
}

static uint64_t rotl64(uint64_t x, unsigned k)
{
    return (x << k) | (x >> (64 - k));
}

/* xoshiro256** */
static uint64_t rng_next(ic_tape *t)
{
    uint64_t *s = t->s;
    uint64_t result = rotl64(s[1] * 5, 7) * 9;
    uint64_t x = s[1] << 17;
    s[2] ^= s[0];
    s[3] ^= s[1];
    s[1] ^= s[2];
    s[0] ^= s[3];
    s[2] ^= x;
    s[3] = rotl64(s[3], 45);
    return result;
}

/* Uniform in [0, max]: mask to the bit length of max, reject what is above. */
static uint64_t rng_upto(ic_tape *t, uint64_t max)
{
    uint64_t mask, x;
    if (max == 0) return 0;
    mask = max;
    mask |= mask >> 1;
    mask |= mask >> 2;
    mask |= mask >> 4;
    mask |= mask >> 8;
    mask |= mask >> 16;
    mask |= mask >> 32;
    do {
        x = rng_next(t) & mask;
    } while (x > max);
    return x;
}

static bool rng_coin(ic_tape *t)
{
    return (rng_next(t) >> 63) != 0;
}

/* ------------------------------------------------------------- tape core -- */

static void tape_update_limit(ic_tape *t)
{
    if (t->mode == MODE_REPLAY) {
        t->limit = SIZE_MAX;
    } else if (t->size == 0) {
        t->limit = 0;
    } else {
        size_t by_size = (size_t)t->size * 64 + 64;
        t->limit = by_size < t->max_choices ? by_size : t->max_choices;
    }
}

static void tape_init_common(ic_tape *t, int mode)
{
    memset(t, 0, sizeof *t);
    t->mode = (uint8_t)mode;
    t->size = IC_TAPE_DEFAULT_SIZE;
    t->max_choices = IC_TAPE_DEFAULT_MAX_CHOICES;
    tape_update_limit(t);
}

void ic_tape_init_generate(ic_tape *t, uint64_t seed)
{
    uint64_t sm = seed;
    tape_init_common(t, MODE_GENERATE);
    t->s[0] = splitmix64_next(&sm);
    t->s[1] = splitmix64_next(&sm);
    t->s[2] = splitmix64_next(&sm);
    t->s[3] = splitmix64_next(&sm);
}

void ic_tape_init_replay(ic_tape *t, const uint64_t *choices, size_t n)
{
    tape_init_common(t, MODE_REPLAY);
    t->in = choices;
    t->in_len = choices ? n : 0;
}

void ic_tape_free(ic_tape *t)
{
    if (t->rec) IC_FREE(t->rec);
    if (t->spans) IC_FREE(t->spans);
    t->rec = NULL;
    t->spans = NULL;
    t->len = t->cap = 0;
    t->nspans = t->spans_cap = 0;
    t->in = NULL;
    t->in_len = t->in_pos = 0;
    t->depth = 0;
}

void ic_tape_set_size(ic_tape *t, uint32_t size)
{
    t->size = size > IC_TAPE_MAX_SIZE ? IC_TAPE_MAX_SIZE : size;
    tape_update_limit(t);
}

void ic_tape_set_max_choices(ic_tape *t, uint32_t max_choices)
{
    t->max_choices = max_choices ? max_choices : IC_TAPE_DEFAULT_MAX_CHOICES;
    tape_update_limit(t);
}

uint32_t ic_tape_size(const ic_tape *t)
{
    return t->size;
}

void ic_tape_discard(ic_tape *t)
{
    t->discarded = true;
}

bool ic_tape_discarded(const ic_tape *t)
{
    return t->discarded;
}

const uint64_t *ic_tape_choices(const ic_tape *t, size_t *n)
{
    size_t len = t->len;
    while (len > 0 && t->rec[len - 1] == 0) len--;
    if (n) *n = len;
    return t->rec;
}

/* Every draw passes through here once, so that a generator which does not
 * terminate on an exhausted tape is reported instead of spinning forever. */
static void tape_count(ic_tape *t)
{
    if (++t->draws > IC_TAPE_HARD_MAX_DRAWS)
        IC_PANIC("ic_tape: generator does not terminate (too many draws)");
}

/* True when this draw should be generated from the PRNG. */
static bool tape_live(const ic_tape *t)
{
    return t->mode == MODE_GENERATE && t->len < t->limit;
}

static void tape_push(ic_tape *t, uint64_t k)
{
    if (t->len == t->cap) {
        size_t cap = t->cap ? t->cap * 2 : 32;
        t->rec = xrealloc(t->rec, cap * sizeof *t->rec);
        t->cap = cap;
    }
    t->rec[t->len++] = k;
}

/* Generate mode: record a generated choice. If the case has used up its
 * budget the choice is dropped and reads as 0. */
static uint64_t tape_emit(ic_tape *t, uint64_t k)
{
    if (t->len >= t->limit) return 0;
    tape_push(t, k);
    return k;
}

/* Replay mode: fetch the next input choice, if any. */
static bool tape_read(ic_tape *t, uint64_t *raw)
{
    if (t->mode == MODE_REPLAY && t->in_pos < t->in_len) {
        *raw = t->in[t->in_pos++];
        return true;
    }
    return false;
}

/* Not generating: the next input choice clamped to max (and recorded in that
 * canonical form), or 0 when there is none. */
static uint64_t tape_take(ic_tape *t, uint64_t max)
{
    uint64_t k;
    if (!tape_read(t, &k)) return 0;
    if (k > max) k = max;
    tape_push(t, k);
    return k;
}

/* A draw whose result is fixed. It still occupies one choice so that the
 * choices after it keep their positions. */
static void tape_forced(ic_tape *t)
{
    tape_count(t);
    if (tape_live(t)) tape_emit(t, 0);
    else tape_take(t, 0);
}

/* ----------------------------------------------------------------- spans -- */

static void span_open(ic_tape *t, int kind)
{
    if (t->depth < IC_TAPE_MAX_OPEN_SPANS) {
        t->open[t->depth] = t->len;
        t->open_kind[t->depth] = (uint8_t)kind;
    }
    t->depth++;
}

static void span_close(ic_tape *t)
{
    size_t start;
    if (t->depth == 0) return;
    t->depth--;
    if (t->depth >= IC_TAPE_MAX_OPEN_SPANS) return;
    start = t->open[t->depth];
    if (t->len <= start) return;            /* empty: nothing to delete */
    if (t->nspans == t->spans_cap) {
        size_t cap = t->spans_cap ? t->spans_cap * 2 : 16;
        t->spans = xrealloc(t->spans, cap * sizeof *t->spans);
        t->spans_cap = cap;
    }
    t->spans[t->nspans].start = start;
    t->spans[t->nspans].end = t->len;
    t->spans[t->nspans].kind = t->open_kind[t->depth];
    t->nspans++;
}

void ic_tape_span_begin(ic_tape *t)
{
    span_open(t, SPAN_EXPLICIT);
}

void ic_tape_span_end(ic_tape *t)
{
    span_close(t);
}

/* -------------------------------------------------------------- integers -- */

uint64_t ic_tape_draw(ic_tape *t, uint64_t max)
{
    tape_count(t);
    if (tape_live(t)) return tape_emit(t, rng_upto(t, max));
    return tape_take(t, max);
}

/* The generators below return the choice (the index of the value in the
 * shrink order), not the value. They pick a class of value from 4 random
 * bits; a class that cannot produce a value inside the range falls back to
 * the uniform draw. */

static uint64_t gen_u64_choice(ic_tape *t, uint64_t lo, uint64_t hi)
{
    uint64_t span = hi - lo, v;
    unsigned cls;
    if (span < 16) return rng_upto(t, span);
    cls = (unsigned)(rng_next(t) >> 60);
    switch (cls) {
    case 0:
        return 0;                                        /* lo */
    case 1:
        return span;                                     /* hi */
    case 2: {                                            /* next to an end */
        uint64_t d = rng_upto(t, 2);
        return rng_coin(t) ? span - d : d;
    }
    case 3: case 4: {                                    /* 2^j - 1, 2^j, 2^j + 1 */
        unsigned j = (unsigned)rng_upto(t, bit_length(hi) - 1);
        v = (UINT64_C(1) << j) + rng_upto(t, 2) - 1;
        if (v >= lo && v <= hi) return v - lo;
        break;
    }
    case 5: case 6: case 7: {                            /* small */
        uint64_t m = t->size < span ? t->size : span;
        return rng_upto(t, m);
    }
    case 8: case 9: case 10: {                           /* log-uniform */
        unsigned w = (unsigned)rng_upto(t, bit_length(span));
        uint64_t k = w ? rng_next(t) >> (64 - w) : 0;
        if (k <= span) return k;
        break;
    }
    default:
        break;
    }
    return rng_upto(t, span);
}

uint64_t ic_tape_u64_in(ic_tape *t, uint64_t lo, uint64_t hi)
{
    uint64_t k;
    if (lo > hi) {
        IC_PANIC("ic_tape_u64_in: empty range (lo > hi)");
        return lo;
    }
    tape_count(t);
    if (tape_live(t)) k = tape_emit(t, gen_u64_choice(t, lo, hi));
    else k = tape_take(t, hi - lo);
    return lo + k;
}

uint64_t ic_tape_u64(ic_tape *t)
{
    return ic_tape_u64_in(t, 0, UINT64_MAX);
}

/* Signed ranges. Order: the value nearest zero first; across zero, all the
 * non-negative values in increasing order, then the negative ones by
 * increasing magnitude. Precondition for both: lo <= hi, lo <= v <= hi. */

static uint64_t i64_to_choice(int64_t lo, int64_t hi, int64_t v)
{
    if (lo >= 0) return (uint64_t)v - (uint64_t)lo;
    if (hi <= 0) return (uint64_t)hi - (uint64_t)v;
    return v >= 0 ? (uint64_t)v : (uint64_t)hi - (uint64_t)v;
}

static int64_t i64_from_choice(int64_t lo, int64_t hi, uint64_t k)
{
    if (lo >= 0) return u2i((uint64_t)lo + k);
    if (hi <= 0) return u2i((uint64_t)hi - k);
    return k <= (uint64_t)hi ? (int64_t)k : u2i((uint64_t)hi - k);
}

/* |x| as an unsigned value (correct for INT64_MIN). */
static uint64_t i64_magnitude(int64_t x)
{
    return x < 0 ? (uint64_t)0 - (uint64_t)x : (uint64_t)x;
}

/* Is the value (negative ? -mag : mag) inside [lo, hi]? If so store it. */
static bool i64_in_range(int64_t lo, int64_t hi, bool negative, uint64_t mag, int64_t *out)
{
    if (mag == 0) negative = false;
    if (!negative) {
        if (hi < 0 || mag > (uint64_t)hi) return false;
        if (lo > 0 && mag < (uint64_t)lo) return false;
        *out = (int64_t)mag;
        return true;
    }
    if (lo >= 0 || mag > i64_magnitude(lo)) return false;
    if (hi < 0 && mag < i64_magnitude(hi)) return false;
    *out = u2i((uint64_t)0 - mag);
    return true;
}

static uint64_t gen_i64_choice(ic_tape *t, int64_t lo, int64_t hi)
{
    uint64_t span = (uint64_t)hi - (uint64_t)lo;
    uint64_t maxmag, mag = 0;
    bool negative = false;
    unsigned cls;
    int64_t v;
    if (span < 16) return rng_upto(t, span);
    maxmag = i64_magnitude(lo) > i64_magnitude(hi) ? i64_magnitude(lo) : i64_magnitude(hi);
    cls = (unsigned)(rng_next(t) >> 60);
    switch (cls) {
    case 0:
        return i64_to_choice(lo, hi, lo);
    case 1:
        return i64_to_choice(lo, hi, hi);
    case 2: {                                 /* next to an end, or -1, 0, 1 */
        uint64_t d = rng_upto(t, 2);
        uint64_t which = rng_upto(t, 2);
        if (which == 0) return i64_to_choice(lo, hi, u2i((uint64_t)lo + d));
        if (which == 1) return i64_to_choice(lo, hi, u2i((uint64_t)hi - d));
        mag = d == 0 ? 0 : 1;
        negative = d == 2;
        break;
    }
    case 3: case 4: {                         /* +-(2^j - 1), +-2^j, +-(2^j + 1) */
        unsigned j = (unsigned)rng_upto(t, bit_length(maxmag) - 1);
        mag = (UINT64_C(1) << j) + rng_upto(t, 2) - 1;
        negative = rng_coin(t);
        break;
    }
    case 5: case 6: case 7:                   /* small */
        mag = rng_upto(t, t->size);
        negative = rng_coin(t);
        if (!i64_in_range(lo, hi, negative, mag, &v)) {
            /* a range away from zero: small means near its simplest value */
            return rng_upto(t, t->size < span ? t->size : span);
        }
        return i64_to_choice(lo, hi, v);
    case 8: case 9: case 10: {                /* log-uniform magnitude */
        unsigned w = (unsigned)rng_upto(t, bit_length(maxmag));
        mag = w ? rng_next(t) >> (64 - w) : 0;
        negative = rng_coin(t);
        break;
    }
    default:
        return rng_upto(t, span);
    }
    if (i64_in_range(lo, hi, negative, mag, &v)) return i64_to_choice(lo, hi, v);
    return rng_upto(t, span);
}

int64_t ic_tape_i64_in(ic_tape *t, int64_t lo, int64_t hi)
{
    uint64_t k;
    if (lo > hi) {
        IC_PANIC("ic_tape_i64_in: empty range (lo > hi)");
        return lo;
    }
    tape_count(t);
    if (tape_live(t)) k = tape_emit(t, gen_i64_choice(t, lo, hi));
    else k = tape_take(t, (uint64_t)hi - (uint64_t)lo);
    return i64_from_choice(lo, hi, k);
}

int64_t ic_tape_i64(ic_tape *t)
{
    return ic_tape_i64_in(t, INT64_MIN, INT64_MAX);
}

/* ------------------------------------------------- booleans, collections -- */

bool ic_tape_bool(ic_tape *t, double p)
{
    if (!(p > 0.0)) {                 /* also NaN */
        tape_forced(t);
        return false;
    }
    if (p >= 1.0) {
        tape_forced(t);
        return true;
    }
    tape_count(t);
    if (tape_live(t)) {
        /* 53 random bits scaled to [0, 1): both operations are exact. */
        double u = (double)(rng_next(t) >> 11) * (1.0 / 9007199254740992.0);
        return tape_emit(t, u < p ? 1 : 0) != 0;
    }
    return tape_take(t, 1) != 0;
}

bool ic_tape_more(ic_tape *t, uint64_t count, uint64_t min, uint64_t max)
{
    bool more;
    if (min > max) {
        IC_PANIC("ic_tape_more: min > max");
        return false;
    }
    if (count > 0) span_close(t);     /* the previous element ends here */
    span_open(t, SPAN_ELEMENT);       /* the flag opens the element it announces */
    if (count < min) {
        tape_forced(t);
        more = true;
    } else if (count >= max) {
        tape_forced(t);
        more = false;
    } else {
        tape_count(t);
        if (tape_live(t)) {
            /* continue with probability size / (size + 4) */
            uint64_t r = rng_upto(t, (uint64_t)t->size + 3);
            more = tape_emit(t, r < t->size ? 1 : 0) != 0;
        } else {
            more = tape_take(t, 1) != 0;
        }
    }
    if (!more) {
        /* the stop flag is not part of any element: a span of its own */
        if (t->depth <= IC_TAPE_MAX_OPEN_SPANS) t->open_kind[t->depth - 1] = SPAN_STOP;
        span_close(t);
    }
    return more;
}

/* ---------------------------------------------------------------- floats -- */
/*
 * A float is two choices: a 64-bit code for the magnitude, then a sign bit.
 * Codes are ordered so that a smaller code is a simpler magnitude:
 *
 *   bit 63 clear   the non-negative integer held in the low 53 bits;
 *   bit 63 set     bits 62..52 rank the exponent (0, 1, ..., 1023, then
 *                  -1, -2, ..., -1022, subnormal, and last infinity/NaN);
 *                  bits 51..0 hold the mantissa with its fraction bits in
 *                  reverse order, so that fewer fraction bits is smaller.
 *
 * The canonical code of a magnitude is f64_encode(magnitude); decoding any
 * code and re-encoding the result gives its canonical form.
 */

#define F_TAG       (UINT64_C(1) << 63)
#define F_MANT_MASK ((UINT64_C(1) << 52) - 1)
#define F_INF_BITS  UINT64_C(0x7FF0000000000000)
#define F_NAN_BITS  UINT64_C(0x7FF8000000000000)

static uint64_t f64_to_bits(double d)
{
    uint64_t u;
    memcpy(&u, &d, sizeof u);
    return u;
}

static double f64_of_bits(uint64_t u)
{
    double d;
    memcpy(&d, &u, sizeof d);
    return d;
}

static double f32_bits_to_f64(uint32_t u)
{
    float f;
    memcpy(&f, &u, sizeof f);
    return (double)f;
}

/* NaN test on the representation, so that it does not depend on how the
 * compiler was told to treat floating-point comparisons. */
static bool f64_is_nan(double d)
{
    return (f64_to_bits(d) & ~F_TAG) > F_INF_BITS;
}

static uint64_t reverse_bits(uint64_t x, unsigned n)
{
    uint64_t r = 0;
    unsigned i;
    for (i = 0; i < n; i++) {
        r = (r << 1) | (x & 1);
        x >>= 1;
    }
    return r;
}

/* Reverse the fraction bits of a mantissa whose unbiased exponent is e.
 * It is its own inverse. */
static uint64_t f_mantissa_swap(int e, uint64_t m)
{
    unsigned nfrac;
    uint64_t fmask;
    if (e <= 0) return reverse_bits(m, 52);
    if (e >= 52) return m;
    nfrac = (unsigned)(52 - e);
    fmask = (UINT64_C(1) << nfrac) - 1;
    return (m & ~fmask) | reverse_bits(m & fmask, nfrac);
}

/* Canonical code of |v|. */
static uint64_t f64_encode(double v)
{
    uint64_t b = f64_to_bits(v) & ~F_TAG;
    uint64_t be = b >> 52, m = b & F_MANT_MASK, rank;
    int e;
    if (be == 2047) return F_TAG | (UINT64_C(2047) << 52) | (m ? 1 : 0);
    if (b == 0) return 0;
    e = (int)be - 1023;
    if (e >= 0 && e <= 52) {
        unsigned nfrac = (unsigned)(52 - e);
        if ((m & ((UINT64_C(1) << nfrac) - 1)) == 0)
            return ((UINT64_C(1) << 52) | m) >> nfrac;     /* an integer below 2^53 */
    }
    rank = be >= 1023 ? be - 1023 : 2046 - be;
    return F_TAG | (rank << 52) | f_mantissa_swap(e, m);
}

static double f64_decode(uint64_t code)
{
    uint64_t rank, mx, be;
    if (!(code & F_TAG)) return (double)(code & ((UINT64_C(1) << 53) - 1));
    rank = (code >> 52) & 0x7FF;
    mx = code & F_MANT_MASK;
    if (rank == 2047) return f64_of_bits(mx ? F_NAN_BITS : F_INF_BITS);
    be = rank <= 1023 ? rank + 1023 : 2046 - rank;
    return f64_of_bits((be << 52) | f_mantissa_swap((int)be - 1023, mx));
}

/* Edge magnitudes, as bit patterns so that no rounding is involved. */
static const uint64_t F64_EDGES[] = {
    UINT64_C(0x0000000000000000), /* 0 */
    UINT64_C(0x0000000000000000), /* 0 again: with a sign this is also -0 */
    UINT64_C(0x3FF0000000000000), /* 1 */
    UINT64_C(0x4000000000000000), /* 2 */
    UINT64_C(0x3FE0000000000000), /* 0.5 */
    UINT64_C(0x3FB999999999999A), /* 0.1 */
    UINT64_C(0x0000000000000001), /* smallest subnormal */
    UINT64_C(0x000FFFFFFFFFFFFF), /* largest subnormal */
    UINT64_C(0x0010000000000000), /* smallest normal */
    UINT64_C(0x7FEFFFFFFFFFFFFF), /* largest finite */
    UINT64_C(0x7FF0000000000000), /* infinity, three times as likely */
    UINT64_C(0x7FF0000000000000),
    UINT64_C(0x7FF0000000000000),
    UINT64_C(0x7FF8000000000000), /* NaN, three times as likely */
    UINT64_C(0x7FF8000000000000),
    UINT64_C(0x7FF8000000000000),
    UINT64_C(0x3CB0000000000000), /* epsilon */
    UINT64_C(0x3FF0000000000001), /* 1 + epsilon */
    UINT64_C(0x3FEFFFFFFFFFFFFF), /* largest below 1 */
    UINT64_C(0x433FFFFFFFFFFFFF), /* 2^53 - 1 */
    UINT64_C(0x4340000000000000), /* 2^53 */
    UINT64_C(0x41E0000000000000), /* 2^31 */
    UINT64_C(0x41F0000000000000), /* 2^32 */
    UINT64_C(0x43E0000000000000), /* 2^63 */
    UINT64_C(0x43F0000000000000), /* 2^64 */
};

static const uint32_t F32_EDGES[] = {
    0x00000000u, /* 0 */
    0x00000000u, /* 0 again */
    0x3F800000u, /* 1 */
    0x40000000u, /* 2 */
    0x3F000000u, /* 0.5 */
    0x3DCCCCCDu, /* 0.1 */
    0x00000001u, /* smallest subnormal */
    0x007FFFFFu, /* largest subnormal */
    0x00800000u, /* smallest normal */
    0x7F7FFFFFu, /* largest finite */
    0x7F800000u, /* infinity, three times as likely */
    0x7F800000u,
    0x7F800000u,
    0x7FC00000u, /* NaN, three times as likely */
    0x7FC00000u,
    0x7FC00000u,
    0x34000000u, /* epsilon */
    0x3F800001u, /* 1 + epsilon */
    0x3F7FFFFFu, /* largest below 1 */
    0x4B7FFFFFu, /* 2^24 - 1 */
    0x4B800000u, /* 2^24 */
    0x4F000000u, /* 2^31 */
    0x4F800000u, /* 2^32 */
    0x5F000000u, /* 2^63 */
    0x5F800000u, /* 2^64 */
};

#define COUNT_OF(a) (sizeof(a) / sizeof((a)[0]))

/* A magnitude (non-negative, or NaN) exactly representable in the format. */
static double gen_float_magnitude(ic_tape *t, bool is32)
{
    const unsigned mant = is32 ? 23 : 52;
    const uint64_t bias = is32 ? 127 : 1023;
    const uint64_t be_max = is32 ? 255 : 2047;
    unsigned cls = (unsigned)(rng_next(t) >> 60);
    uint64_t be, m;
    switch (cls) {
    case 0: case 1: case 2: case 3:                   /* edge values */
        if (is32) return f32_bits_to_f64(F32_EDGES[rng_upto(t, COUNT_OF(F32_EDGES) - 1)]);
        return f64_of_bits(F64_EDGES[rng_upto(t, COUNT_OF(F64_EDGES) - 1)]);
    case 4: case 5: case 6:                           /* small integers */
        return (double)rng_upto(t, t->size);
    case 7: case 8: case 9: {                         /* short binary fractions */
        unsigned nbits;
        be = bias - 8 + rng_upto(t, 24);              /* 2^-8 .. 2^16 */
        nbits = (unsigned)rng_upto(t, 10);
        m = nbits ? (rng_next(t) >> (64 - nbits)) << (mant - nbits) : 0;
        break;
    }
    case 10: case 11: case 12:                        /* mid-range, full mantissa */
        be = is32 ? bias - 32 + rng_upto(t, 64) : bias - 64 + rng_upto(t, 128);
        m = rng_next(t) >> (64 - mant);
        break;
    default:                                          /* any bit pattern */
        be = rng_upto(t, be_max);
        m = rng_next(t) >> (64 - mant);
        break;
    }
    if (is32) return f32_bits_to_f64((uint32_t)((be << 23) | m));
    return f64_of_bits((be << 52) | m);
}

/* Bring a decoded magnitude into the requested format. */
static double f_fit(double v, bool is32, bool finite_only)
{
    const double top = is32 ? (double)FLT_MAX : DBL_MAX;
    if (f64_is_nan(v)) return finite_only ? top : v;
    if (v > top) return finite_only ? top : f64_of_bits(F_INF_BITS);
    if (is32) v = (double)(float)v;                   /* in range: rounds, never traps */
    return v;
}

static double tape_float(ic_tape *t, bool is32, bool finite_only)
{
    uint64_t raw = 0;
    bool have, want_negative = false, negative;
    double v;

    tape_count(t);
    if (tape_live(t)) {
        raw = f64_encode(gen_float_magnitude(t, is32));
        want_negative = rng_coin(t);
        have = true;
    } else {
        have = tape_read(t, &raw);
        if (!have) raw = 0;
    }
    v = f_fit(f64_decode(raw), is32, finite_only);
    if (have) tape_push(t, f64_encode(v));

    if (f64_is_nan(v)) {                              /* NaN carries no sign */
        tape_forced(t);
        return v;
    }
    tape_count(t);
    if (t->mode == MODE_GENERATE) negative = tape_live(t) && tape_emit(t, want_negative ? 1 : 0) != 0;
    else negative = tape_take(t, 1) != 0;
    return negative ? -v : v;
}

double ic_tape_f64(ic_tape *t)
{
    return tape_float(t, false, false);
}

double ic_tape_f64_finite(ic_tape *t)
{
    return tape_float(t, false, true);
}

float ic_tape_f32(ic_tape *t)
{
    return (float)tape_float(t, true, false);
}

float ic_tape_f32_finite(ic_tape *t)
{
    return (float)tape_float(t, true, true);
}

/* ------------------------------------------------------------ characters -- */

#define CHAR_MAX_CHOICE (UINT64_C(0x110000) - 0x800 - 1)   /* scalar values - 1 */

/* The 128 ASCII characters from simplest to least simple. */
static const unsigned char ASCII_ORDER[129] =
    "abcdefghijklmnopqrstuvwxyz"
    "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
    "0123456789"
    " "
    "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~"
    "\n\t\r"
    "\x00" "\x01" "\x02" "\x03" "\x04" "\x05" "\x06" "\x07" "\x08"
    "\x0b" "\x0c"
    "\x0e" "\x0f" "\x10" "\x11" "\x12" "\x13" "\x14" "\x15" "\x16"
    "\x17" "\x18" "\x19" "\x1a" "\x1b" "\x1c" "\x1d" "\x1e" "\x1f"
    "\x7f";

static uint32_t char_from_choice(uint64_t k)
{
    if (k < 128) return ASCII_ORDER[k];
    if (k < 0xD800) return (uint32_t)k;
    return (uint32_t)k + 0x800;
}

static uint64_t char_to_choice(uint32_t c)
{
    if (c < 128) {
        uint64_t k;
        for (k = 0; k < 128; k++)
            if (ASCII_ORDER[k] == c) return k;
        return 0;
    }
    if (c < 0xD800) return c;
    return (uint64_t)c - 0x800;
}

static const uint32_t CHAR_EDGES[] = {
    0x0000,  0x007F,  0x0080,  0x00E9,  0x00DF,  0x0130,  0x0301,  0x07FF,
    0x0800,  0x200B,  0x200D,  0x202E,  0x2028,  0xD7FF,  0xE000,  0xFEFF,
    0xFFFD,  0xFFFF,  0x10000, 0x1F600, 0x10FFFF,
};

static uint32_t gen_char(ic_tape *t)
{
    uint64_t r = rng_upto(t, 99);
    if (r < 68) return 32 + (uint32_t)rng_upto(t, 94);              /* printable ASCII */
    if (r < 75) return (uint32_t)rng_upto(t, 127);                  /* any ASCII */
    if (r < 83) return 0x80 + (uint32_t)rng_upto(t, 0x7FF - 0x80);  /* 2 bytes */
    if (r < 91) {                                                   /* 3 bytes */
        uint32_t c = 0x800 + (uint32_t)rng_upto(t, 0xFFFF - 0x800 - 0x800);
        return c >= 0xD800 ? c + 0x800 : c;
    }
    if (r < 96) return 0x10000 + (uint32_t)rng_upto(t, 0xFFFFF);    /* 4 bytes */
    return CHAR_EDGES[rng_upto(t, COUNT_OF(CHAR_EDGES) - 1)];
}

uint32_t ic_tape_char(ic_tape *t)
{
    uint64_t k;
    tape_count(t);
    if (tape_live(t)) k = tape_emit(t, char_to_choice(gen_char(t)));
    else k = tape_take(t, CHAR_MAX_CHOICE);
    return char_from_choice(k);
}

size_t ic_tape_utf8_encode(uint32_t c, char out[4])
{
    if (c < 0x80) {
        out[0] = (char)c;
        return 1;
    }
    if (c < 0x800) {
        out[0] = (char)(0xC0 | (c >> 6));
        out[1] = (char)(0x80 | (c & 0x3F));
        return 2;
    }
    if (c < 0x10000) {
        out[0] = (char)(0xE0 | (c >> 12));
        out[1] = (char)(0x80 | ((c >> 6) & 0x3F));
        out[2] = (char)(0x80 | (c & 0x3F));
        return 3;
    }
    out[0] = (char)(0xF0 | ((c >> 18) & 0x07));
    out[1] = (char)(0x80 | ((c >> 12) & 0x3F));
    out[2] = (char)(0x80 | ((c >> 6) & 0x3F));
    out[3] = (char)(0x80 | (c & 0x3F));
    return 4;
}

/* ------------------------------------------------------------------ seeds -- */

static uint64_t mix64(uint64_t z)
{
    z = (z ^ (z >> 30)) * UINT64_C(0xBF58476D1CE4E5B9);
    z = (z ^ (z >> 27)) * UINT64_C(0x94D049BB133111EB);
    return z ^ (z >> 31);
}

uint64_t ic_tape_seed_from_str(const char *s, size_t n)
{
    uint64_t h = UINT64_C(0xCBF29CE484222325);
    size_t i;
    for (i = 0; i < n; i++) {
        h ^= (unsigned char)s[i];
        h *= UINT64_C(0x100000001B3);
    }
    return mix64(h);
}

/* --------------------------------------------------------------- running -- */

static int case_status(const ic_tape *t, int returned)
{
    if (t->discarded || returned == IC_PROP_DISCARD) return IC_PROP_DISCARD;
    return returned == IC_PROP_PASS ? IC_PROP_PASS : IC_PROP_FAIL;
}

int ic_prop_replay_choices(const uint64_t *choices, size_t n, uint32_t size,
                           ic_prop_fn test, void *ctx)
{
    ic_tape t;
    int st;
    if (!test) {
        IC_PANIC("ic_prop_replay: no test function");
        return IC_PROP_FAIL;
    }
    ic_tape_init_replay(&t, choices, n);
    ic_tape_set_size(&t, size);
    st = case_status(&t, test(&t, ctx));
    ic_tape_free(&t);
    return st;
}

int ic_prop_replay(const ic_prop_result *r, ic_prop_fn test, void *ctx)
{
    return ic_prop_replay_choices(r->choices, r->n_choices, r->case_size, test, ctx);
}

/* -------------------------------------------------------------- shrinker -- */

#define SEEN_MAX_ENTRIES 32768u

typedef struct shrinker {
    ic_prop_fn    test;
    void         *ctx;
    uint32_t      size;
    uint64_t     *best;          /* smallest failing sequence so far */
    size_t        n, best_cap;
    ic_tape_span *spans;         /* spans of best, in closing order */
    size_t        nspans, spans_cap;
    uint8_t      *is_flag;       /* best[i] is a collection's continue/stop flag */
    size_t        is_flag_cap;
    uint64_t     *cand;          /* scratch for the candidate being built */
    size_t        cand_cap;
    uint64_t     *seen;          /* hashes of candidates already run; 0 = empty */
    size_t        seen_cap, seen_count;
    uint32_t      calls, budget, steps;
} shrinker;

static bool shortlex_less(const uint64_t *a, size_t na, const uint64_t *b, size_t nb)
{
    size_t i;
    if (na != nb) return na < nb;
    for (i = 0; i < na; i++)
        if (a[i] != b[i]) return a[i] < b[i];
    return false;
}

static uint64_t hash_choices(const uint64_t *c, size_t n)
{
    uint64_t h = UINT64_C(0x9E3779B97F4A7C15) ^ (uint64_t)n;
    size_t i;
    for (i = 0; i < n; i++) h = mix64(h ^ c[i]) + UINT64_C(0x9E3779B97F4A7C15);
    h = mix64(h);
    return h ? h : 1;
}

/* Returns false if the hash was already present. When the table is full,
 * candidates are simply no longer remembered. */
static bool seen_insert(shrinker *s, uint64_t h)
{
    size_t mask = s->seen_cap - 1, i = (size_t)h & mask;
    while (s->seen[i]) {
        if (s->seen[i] == h) return false;
        i = (i + 1) & mask;
    }
    if (s->seen_count < s->seen_cap / 2) {
        s->seen[i] = h;
        s->seen_count++;
    }
    return true;
}

static bool sh_done(const shrinker *s)
{
    return s->calls >= s->budget;
}

/* Run the test on c[0..m). If it fails, and (unless `force`) the canonical
 * form of what it consumed is smaller than the current best, adopt it. */
static bool sh_exec(shrinker *s, const uint64_t *c, size_t m, bool force, int *status)
{
    ic_tape t;
    int st;
    bool adopted = false;

    ic_tape_init_replay(&t, c, m);
    ic_tape_set_size(&t, s->size);
    st = case_status(&t, s->test(&t, s->ctx));
    s->calls++;
    if (status) *status = st;
    if (st == IC_PROP_FAIL) {
        size_t rn, i, k = 0;
        const uint64_t *r = ic_tape_choices(&t, &rn);
        if (force || shortlex_less(r, rn, s->best, s->n)) {
            if (rn > s->best_cap) {
                s->best = xrealloc(s->best, rn * sizeof *s->best);
                s->best_cap = rn;
            }
            if (rn) memcpy(s->best, r, rn * sizeof *r);
            s->n = rn;
            if (t.nspans > s->spans_cap) {
                s->spans = xrealloc(s->spans, t.nspans * sizeof *s->spans);
                s->spans_cap = t.nspans;
            }
            if (rn > s->is_flag_cap) {
                s->is_flag = xrealloc(s->is_flag, rn);
                s->is_flag_cap = rn;
            }
            if (rn) memset(s->is_flag, 0, rn);
            for (i = 0; i < t.nspans; i++) {
                ic_tape_span sp = t.spans[i];
                if (sp.end > rn) sp.end = rn;
                if (sp.start >= sp.end) continue;
                if (sp.kind != SPAN_EXPLICIT) s->is_flag[sp.start] = 1;
                if (sp.kind != SPAN_STOP) s->spans[k++] = sp;
            }
            s->nspans = k;
            adopted = true;
        }
    }
    ic_tape_free(&t);
    return adopted;
}

/* Try the candidate in s->cand[0..m). True if it became the new best. */
static bool sh_try(shrinker *s, size_t m)
{
    while (m > 0 && s->cand[m - 1] == 0) m--;
    if (!shortlex_less(s->cand, m, s->best, s->n)) return false;
    if (sh_done(s)) return false;
    if (!seen_insert(s, hash_choices(s->cand, m))) return false;
    if (sh_exec(s, s->cand, m, false, NULL)) {
        s->steps++;
        return true;
    }
    return false;
}

static void sh_copy_best(shrinker *s)
{
    if (s->n > s->cand_cap) {
        s->cand = xrealloc(s->cand, s->n * sizeof *s->cand);
        s->cand_cap = s->n;
    }
    if (s->n) memcpy(s->cand, s->best, s->n * sizeof *s->best);
}

/* best without [i, i + k) */
static bool sh_try_delete(shrinker *s, size_t i, size_t k)
{
    if (i >= s->n || k == 0) return false;
    if (k > s->n - i) k = s->n - i;
    sh_copy_best(s);
    memmove(s->cand + i, s->cand + i + k, (s->n - i - k) * sizeof *s->cand);
    return sh_try(s, s->n - k);
}

static bool sh_try_set(shrinker *s, size_t i, uint64_t v)
{
    if (i >= s->n) return false;
    sh_copy_best(s);
    s->cand[i] = v;
    return sh_try(s, s->n);
}

static bool sh_try_set2(shrinker *s, size_t i, uint64_t vi, size_t j, uint64_t vj)
{
    if (i >= s->n || j >= s->n) return false;
    sh_copy_best(s);
    s->cand[i] = vi;
    s->cand[j] = vj;
    return sh_try(s, s->n);
}

/* Pass: delete chunks of k choices, walking from the end toward the start. */
static void sh_delete_sweep(shrinker *s, size_t k, size_t step)
{
    size_t i;
    if (k == 0 || k > s->n) return;
    i = s->n - k;
    while (!sh_done(s)) {
        if (sh_try_delete(s, i, k)) {
            if (s->n < k) return;
            if (i > s->n - k) i = s->n - k;
            continue;
        }
        if (i == 0) return;
        i = i > step ? i - step : 0;
    }
}

static void pass_delete_coarse(shrinker *s)
{
    size_t k;
    for (k = s->n / 2; k > 8; k /= 2) sh_delete_sweep(s, k, k);
}

static void pass_delete_fine(shrinker *s)
{
    size_t k;
    for (k = 8; k >= 1; k--) sh_delete_sweep(s, k, 1);
}

/* Pass: delete each span (collection element or explicit span), from the end
 * of the tape toward the start, longer spans first at the same start. */
static void pass_delete_spans(shrinker *s)
{
    size_t cur_start = SIZE_MAX, cur_len = SIZE_MAX;
    while (!sh_done(s)) {
        bool found = false;
        size_t bs = 0, bl = 0, i;
        for (i = 0; i < s->nspans; i++) {
            size_t st = s->spans[i].start, ln = s->spans[i].end - st;
            if (st > cur_start || (st == cur_start && ln >= cur_len)) continue;
            if (!found || st > bs || (st == bs && ln > bl)) {
                found = true;
                bs = st;
                bl = ln;
            }
        }
        if (!found) break;
        cur_start = bs;
        /* after a deletion the next sibling slides into this position */
        cur_len = sh_try_delete(s, bs, bl) ? SIZE_MAX : bl;
    }
}

/* Pass: replace an explicit span by an explicit span nested directly inside
 * it (a tree by one of its subtrees). */
static void pass_hoist(shrinker *s)
{
    unsigned attempts = 0;
    size_t i = s->nspans;
    while (i > 0 && !sh_done(s) && attempts < 512) {
        ic_tape_span outer;
        size_t j;
        bool hoisted = false;
        i--;
        outer = s->spans[i];
        if (outer.kind != SPAN_EXPLICIT) continue;
        j = i;
        while (j > 0 && s->spans[j - 1].start >= outer.start && !sh_done(s) && attempts < 512) {
            ic_tape_span inner = s->spans[j - 1];
            size_t inner_len = inner.end - inner.start;
            if (inner.kind != SPAN_EXPLICIT || inner_len == outer.end - outer.start) {
                j--;                      /* look inside it */
                continue;
            }
            /* best[0..outer.start) + inner + best[outer.end..n) */
            sh_copy_best(s);
            memmove(s->cand + outer.start, s->best + inner.start, inner_len * sizeof *s->cand);
            memmove(s->cand + outer.start + inner_len, s->best + outer.end,
                    (s->n - outer.end) * sizeof *s->cand);
            attempts++;
            if (sh_try(s, s->n - (outer.end - outer.start) + inner_len)) {
                hoisted = true;
                break;
            }
            /* skip the descendants of this child */
            j--;
            while (j > 0 && s->spans[j - 1].start >= inner.start) j--;
        }
        if (hoisted) i = s->nspans;       /* the spans changed: start over */
    }
}

/* Pass: set chunks of choices to zero. */
static void pass_zero_chunks(shrinker *s)
{
    size_t k;
    for (k = s->n / 2; k >= 2; k /= 2) {
        size_t i;
        for (i = 0; i < s->n && !sh_done(s); i += k) {
            size_t end = i + k < s->n ? i + k : s->n, j;
            bool nonzero = false;
            for (j = i; j < end; j++)
                if (s->best[j]) nonzero = true;
            if (!nonzero) continue;
            sh_copy_best(s);
            for (j = i; j < end; j++) s->cand[j] = 0;
            sh_try(s, s->n);
        }
    }
}

/* Lower best[i] in steps of d for as long as it keeps failing: values that
 * fail only in one residue class (odd, x % 10 == 3, ...) or that are
 * discarded outside it cannot be reached by plain bisection. */
static void sh_minimize_stride(shrinker *s, size_t i)
{
    int round;
    for (round = 0; round < 4 && i < s->n && !sh_done(s); round++) {
        uint64_t v = s->best[i], d, base, steps, lo = 0, hi;
        bool found = false;
        for (d = 1; d <= 16 && d <= v; d++) {
            if (sh_try_set(s, i, v - d)) {
                found = true;
                break;
            }
        }
        if (!found) return;
        if (i >= s->n || s->best[i] != v - d) continue;
        base = v - d;
        steps = base / d;
        if (steps == 0) continue;
        if (sh_try_set(s, i, base - steps * d)) continue;
        hi = steps;
        while (hi - lo > 1 && !sh_done(s)) {
            uint64_t mid = lo + (hi - lo) / 2;
            if (sh_try_set(s, i, base - mid * d)) {
                if (i >= s->n || s->best[i] != base - mid * d) break;
                lo = mid;
            } else {
                hi = mid;
            }
        }
    }
}

/* Pass: lower each choice as far as it goes -- 0, then bisection toward 0,
 * then strides. */
static void pass_minimize(shrinker *s)
{
    size_t i;
    for (i = 0; i < s->n && !sh_done(s); i++) {
        uint64_t lo = 0, hi = s->best[i];
        if (hi == 0) continue;
        if (sh_try_set(s, i, 0)) continue;
        while (hi - lo > 1 && !sh_done(s)) {
            uint64_t mid = lo + (hi - lo) / 2;
            if (sh_try_set(s, i, mid)) {
                if (i >= s->n) break;
                hi = s->best[i];
                if (hi <= lo) break;
            } else {
                lo = mid;
            }
        }
        sh_minimize_stride(s, i);
    }
}

/* Pass: sort small windows, and order pairs that lie 2 or 3 apart (the
 * distance between the values of neighbouring collection elements). This and
 * the two passes after it leave collection flags alone: treating a flag as a
 * number only produces noise. */
static void pass_sort(shrinker *s)
{
    size_t w, g, i;
    for (w = 8; w >= 2; w /= 2) {
        size_t step = w > 2 ? w / 2 : 1;
        for (i = 0; i + w <= s->n && !sh_done(s); i += step) {
            size_t a, b;
            bool sorted = true;
            for (a = i; a < i + w; a++) {
                if (s->is_flag[a]) break;                   /* flags stay where they are */
                if (a > i && s->best[a - 1] > s->best[a]) sorted = false;
            }
            if (a < i + w || sorted) continue;
            sh_copy_best(s);
            for (a = i + 1; a < i + w; a++) {           /* insertion sort */
                uint64_t v = s->cand[a];
                for (b = a; b > i && s->cand[b - 1] > v; b--) s->cand[b] = s->cand[b - 1];
                s->cand[b] = v;
            }
            sh_try(s, s->n);
        }
    }
    for (g = 2; g <= 3; g++) {
        for (i = 0; i + g < s->n && !sh_done(s); i++) {
            if (s->best[i] > s->best[i + g] && !s->is_flag[i] && !s->is_flag[i + g])
                sh_try_set2(s, i, s->best[i + g], i + g, s->best[i]);
        }
    }
}

/* Lower best[i] by d and either raise (up) or lower best[j] by the same d,
 * for the largest d that still fails. */
static void sh_pair_search(shrinker *s, size_t i, size_t j, bool up)
{
    uint64_t a = s->best[i], b = s->best[j];
    uint64_t dmax = a, lo = 0, hi;
    if (up) {
        if (UINT64_MAX - b < dmax) dmax = UINT64_MAX - b;
    } else if (b < dmax) {
        dmax = b;
    }
    if (dmax == 0) return;
    if (sh_try_set2(s, i, a - dmax, j, up ? b + dmax : b - dmax)) return;
    hi = dmax;
    while (hi - lo > 1 && !sh_done(s)) {
        uint64_t mid = lo + (hi - lo) / 2;
        uint64_t vj = up ? b + mid : b - mid;
        if (sh_try_set2(s, i, a - mid, j, vj)) {
            /* stop if replaying rewrote these positions */
            if (j >= s->n || s->best[i] != a - mid || s->best[j] != vj) return;
            lo = mid;
        } else {
            hi = mid;
        }
    }
}

/* Pass: move value from a choice to a later neighbour (so that the earlier
 * one can reach 0 and its element can be deleted). */
static void pass_redistribute(shrinker *s)
{
    size_t g, i;
    for (g = 1; g <= 3; g++)
        for (i = 0; i + g < s->n && !sh_done(s); i++)
            if (s->best[i] != 0 && !s->is_flag[i] && !s->is_flag[i + g])
                sh_pair_search(s, i, i + g, true);
}

/* Pass: lower two neighbouring choices by the same amount. */
static void pass_lower_pairs(shrinker *s)
{
    size_t g, i;
    for (g = 1; g <= 3; g++)
        for (i = 0; i + g < s->n && !sh_done(s); i++)
            if (s->best[i] != 0 && s->best[i + g] != 0 && !s->is_flag[i] && !s->is_flag[i + g])
                sh_pair_search(s, i, i + g, false);
}

void ic_shrink(const uint64_t *choices, size_t n, ic_prop_fn test, void *ctx,
               const ic_shrink_config *cfg, ic_shrink_result *out)
{
    shrinker s;
    size_t stripped = choices ? n : 0;
    size_t want;
    int st = IC_PROP_PASS;

    if (!test) {
        IC_PANIC("ic_shrink: no test function");
        return;
    }
    if (!choices) n = 0;
    memset(out, 0, sizeof *out);
    memset(&s, 0, sizeof s);
    s.test = test;
    s.ctx = ctx;
    s.size = cfg ? cfg->size : 0;
    s.budget = cfg && cfg->budget ? cfg->budget : IC_SHRINK_DEFAULT_BUDGET;

    while (stripped > 0 && choices[stripped - 1] == 0) stripped--;
    s.best = dup_choices(choices, stripped);
    s.n = stripped;
    s.best_cap = stripped ? stripped : 1;
    s.cand = xmalloc((stripped ? stripped : 1) * sizeof *s.cand);
    s.cand_cap = stripped ? stripped : 1;

    want = (size_t)(s.budget < SEEN_MAX_ENTRIES ? s.budget : SEEN_MAX_ENTRIES) * 2 + 2;
    s.seen_cap = 16;
    while (s.seen_cap < want) s.seen_cap *= 2;
    s.seen = xmalloc(s.seen_cap * sizeof *s.seen);
    memset(s.seen, 0, s.seen_cap * sizeof *s.seen);

    /* The input itself: it must fail, and replaying it gives its canonical
     * form and its spans. */
    sh_copy_best(&s);
    if (!sh_exec(&s, s.cand, s.n, true, &st)) {
        out->choices = dup_choices(choices, n);
        out->n = n;
        out->reproduced = false;
        out->calls = s.calls;
    } else {
        uint32_t before;
        sh_try(&s, 0);                      /* the simplest case of all */
        do {
            before = s.steps;
            /* Structure first, values second. The fine-grained deletion
             * comes after the values are minimal: by then most of its
             * candidates coincide and are not run twice. */
            pass_delete_coarse(&s);
            pass_delete_spans(&s);
            pass_hoist(&s);
            pass_zero_chunks(&s);
            pass_minimize(&s);
            pass_delete_fine(&s);
            pass_sort(&s);
            pass_redistribute(&s);
            pass_lower_pairs(&s);
        } while (s.steps != before && !sh_done(&s));
        out->choices = s.best;
        out->n = s.n;
        out->reproduced = true;
        out->steps = s.steps;
        out->calls = s.calls;
        s.best = NULL;
    }
    (void)st;
    if (s.best) IC_FREE(s.best);
    if (s.spans) IC_FREE(s.spans);
    if (s.is_flag) IC_FREE(s.is_flag);
    IC_FREE(s.cand);
    IC_FREE(s.seen);
}

void ic_shrink_result_free(ic_shrink_result *r)
{
    if (r->choices) IC_FREE(r->choices);
    r->choices = NULL;
    r->n = 0;
}

/* ---------------------------------------------------------------- driver -- */

static uint64_t derive_case_seed(uint64_t seed, uint64_t attempt)
{
    return mix64(seed + (attempt + 1) * UINT64_C(0x9E3779B97F4A7C15));
}

ic_prop_outcome ic_prop_run(const ic_prop_config *cfg, ic_prop_fn test, void *ctx,
                            ic_prop_result *out)
{
    ic_prop_config c;
    uint64_t max_discards, attempt;

    memset(&c, 0, sizeof c);
    if (cfg) c = *cfg;
    if (c.cases == 0) c.cases = IC_PROP_DEFAULT_CASES;
    if (c.max_size == 0) c.max_size = IC_PROP_DEFAULT_MAX_SIZE;
    if (c.max_size > IC_TAPE_MAX_SIZE) c.max_size = IC_TAPE_MAX_SIZE;
    if (c.max_discard_ratio == 0) c.max_discard_ratio = IC_PROP_DEFAULT_MAX_DISCARD_RATIO;
    if (c.shrink_budget == 0) c.shrink_budget = IC_SHRINK_DEFAULT_BUDGET;
    if (c.max_choices == 0) c.max_choices = IC_TAPE_DEFAULT_MAX_CHOICES;

    memset(out, 0, sizeof *out);
    out->outcome = IC_PROP_OK;
    out->seed = c.seed;
    if (!test) {
        IC_PANIC("ic_prop_run: no test function");
        return out->outcome;
    }
    max_discards = (uint64_t)c.cases * c.max_discard_ratio;

    for (attempt = 0; out->cases_passed < c.cases; attempt++) {
        ic_tape t;
        uint64_t case_seed = derive_case_seed(c.seed, attempt);
        uint64_t grown = c.cases > 1 ? attempt * c.max_size / (c.cases - 1) : c.max_size;
        uint32_t size = grown < c.max_size ? (uint32_t)grown : c.max_size;
        int st;

        ic_tape_init_generate(&t, case_seed);
        ic_tape_set_size(&t, size);
        ic_tape_set_max_choices(&t, c.max_choices);
        st = case_status(&t, test(&t, ctx));

        if (st == IC_PROP_PASS) {
            out->cases_passed++;
        } else if (st == IC_PROP_DISCARD) {
            out->discards++;
            if (out->discards > max_discards) {
                out->outcome = IC_PROP_GAVE_UP;
                ic_tape_free(&t);
                break;
            }
        } else {
            size_t n;
            const uint64_t *rec = ic_tape_choices(&t, &n);
            out->outcome = IC_PROP_FAILED;
            out->fail_attempt = (uint32_t)attempt;
            out->case_seed = case_seed;
            out->case_size = size;
            out->n_original = n;
            if (c.no_shrink) {
                out->choices = dup_choices(rec, n);
                out->n_choices = n;
            } else {
                ic_shrink_config sc;
                ic_shrink_result sr;
                sc.budget = c.shrink_budget;
                sc.size = size;
                ic_shrink(rec, n, test, ctx, &sc, &sr);
                out->choices = sr.choices;
                out->n_choices = sr.n;
                out->shrink_steps = sr.steps;
                out->shrink_calls = sr.calls;
                out->flaky = !sr.reproduced;
            }
            ic_tape_free(&t);
            break;
        }
        ic_tape_free(&t);
    }
    return out->outcome;
}

void ic_prop_result_free(ic_prop_result *r)
{
    if (r->choices) IC_FREE(r->choices);
    r->choices = NULL;
    r->n_choices = 0;
}
