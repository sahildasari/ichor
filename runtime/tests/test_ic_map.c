/*
 * test_ic_map.c — tests for runtime/ic_map.{h,c}: the SipHash-1-3 hasher and
 * the insertion-ordered hash map.  Build and run: see runtime/tests/README.md.
 *
 * The map tests are differential: every operation is mirrored on a trivial
 * reference (an array of pairs in insertion order, searched linearly) and the
 * two are compared, together with white-box checks of the map's invariants.
 */
#define _POSIX_C_SOURCE 200809L

#include "../ic_map.h"

#include <inttypes.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

#define CHECK(cond)                                                           \
    do {                                                                      \
        if (!(cond)) {                                                        \
            fprintf(stderr, "%s:%d: CHECK failed: %s\n", __FILE__, __LINE__,  \
                    #cond);                                                   \
            exit(1);                                                          \
        }                                                                     \
    } while (0)

static void *xmalloc(size_t n) {
    void *p = malloc(n ? n : 1);
    CHECK(p != NULL);
    return p;
}

/* ---- deterministic PRNG (xorshift64*) ---------------------------------- */

static uint64_t rng_next(uint64_t *s) {
    uint64_t x = *s;
    x ^= x >> 12;
    x ^= x << 25;
    x ^= x >> 27;
    *s = x;
    return x * UINT64_C(0x2545F4914F6CDD1D);
}

static uint64_t g_rng = UINT64_C(0x9E3779B97F4A7C15);

static uint64_t rnd(void) { return rng_next(&g_rng); }

static uint32_t rnd_below(uint32_t n) {
    return (uint32_t)(((rnd() >> 32) * (uint64_t)n) >> 32);
}

/* ======================================================================== */
/* SipHash                                                                  */
/* ======================================================================== */

/* Straight, non-streaming transcription of SipHash-c-d from the paper, used
 * as the reference for the streaming implementation under test. */
static uint64_t ref_rotl(uint64_t x, int b) { return (x << b) | (x >> (64 - b)); }

#define REF_ROUND()                                                           \
    do {                                                                      \
        v0 += v1; v1 = ref_rotl(v1, 13); v1 ^= v0; v0 = ref_rotl(v0, 32);     \
        v2 += v3; v3 = ref_rotl(v3, 16); v3 ^= v2;                            \
        v0 += v3; v3 = ref_rotl(v3, 21); v3 ^= v0;                            \
        v2 += v1; v1 = ref_rotl(v1, 17); v1 ^= v2; v2 = ref_rotl(v2, 32);     \
    } while (0)

static uint64_t ref_siphash(int c, int d, uint64_t k0, uint64_t k1,
                            const unsigned char *in, size_t n) {
    uint64_t v0 = k0 ^ UINT64_C(0x736f6d6570736575);
    uint64_t v1 = k1 ^ UINT64_C(0x646f72616e646f6d);
    uint64_t v2 = k0 ^ UINT64_C(0x6c7967656e657261);
    uint64_t v3 = k1 ^ UINT64_C(0x7465646279746573);
    size_t i = 0;
    for (; i + 8 <= n; i += 8) {
        uint64_t m = 0;
        for (int j = 0; j < 8; j++) m |= (uint64_t)in[i + j] << (8 * j);
        v3 ^= m;
        for (int r = 0; r < c; r++) REF_ROUND();
        v0 ^= m;
    }
    uint64_t b = (uint64_t)n << 56;
    for (int j = 0; i + (size_t)j < n; j++) b |= (uint64_t)in[i + j] << (8 * j);
    v3 ^= b;
    for (int r = 0; r < c; r++) REF_ROUND();
    v0 ^= b;
    v2 ^= 0xff;
    for (int r = 0; r < d; r++) REF_ROUND();
    return v0 ^ v1 ^ v2 ^ v3;
}

/* Key 00 01 .. 0f, message 00 01 .. (n-1), for n = 0..15. */
#define VEC_K0 UINT64_C(0x0706050403020100)
#define VEC_K1 UINT64_C(0x0f0e0d0c0b0a0908)

/* Official SipHash-2-4 test vectors (first 16 of the reference
 * implementation's table; n = 15 is the worked example of the SipHash paper).
 * They validate ref_siphash, which shares its round function with 1-3. */
static const uint64_t sip24_vectors[16] = {
    UINT64_C(0x726fdb47dd0e0e31), UINT64_C(0x74f839c593dc67fd),
    UINT64_C(0x0d6c8009d9a94f5a), UINT64_C(0x85676696d7fb7e2d),
    UINT64_C(0xcf2794e0277187b7), UINT64_C(0x18765564cd99a68d),
    UINT64_C(0xcbc9466e58fee3ce), UINT64_C(0xab0200f58b01d137),
    UINT64_C(0x93f5f5799a932462), UINT64_C(0x9e0082df0ba9e4b0),
    UINT64_C(0x7a5dbbc594ddb9f3), UINT64_C(0xf4b32f46226bada7),
    UINT64_C(0x751e8fbc860ee5fb), UINT64_C(0x14ea5627c0843d90),
    UINT64_C(0xf723ca908e7af2ee), UINT64_C(0xa129ca6149be45e5),
};

/* SipHash-1-3.  n = 0..7 are the values published in the Rust standard
 * library's SipHash-1-3 test table (written down from memory, and reproduced
 * bit for bit by both the reference above and the implementation under
 * test).  n = 8..15 are regression values produced by ref_siphash(1, 3). */
static const uint64_t sip13_vectors[16] = {
    UINT64_C(0xabac0158050fc4dc), UINT64_C(0xc9f49bf37d57ca93),
    UINT64_C(0x82cb9b024dc7d44d), UINT64_C(0x8bf80ab8e7ddf7fb),
    UINT64_C(0xcf75576088d38328), UINT64_C(0xdef9d52f49533b67),
    UINT64_C(0xc50d2b50c59f22a7), UINT64_C(0xd3927d989bb11140),
    UINT64_C(0x369095118d299a8e), UINT64_C(0x25a48eb36c063de4),
    UINT64_C(0x79de85ee92ff097f), UINT64_C(0x70c118c1f94dc352),
    UINT64_C(0x78a384b157b4d9a2), UINT64_C(0x306f760c1229ffa7),
    UINT64_C(0x605aa111c0f95d34), UINT64_C(0xd320d86d2a519956),
};

static uint64_t sip13_oneshot(uint64_t k0, uint64_t k1, const void *p, size_t n) {
    ic_hasher h;
    ic_hasher_init_keyed(&h, k0, k1);
    ic_hasher_write(&h, p, n);
    return ic_hasher_finish(&h);
}

static int popcount64(uint64_t x) {
    int n = 0;
    while (x) {
        x &= x - 1;
        n++;
    }
    return n;
}

static void test_siphash_vectors(void) {
    unsigned char msg[16];
    for (int i = 0; i < 16; i++) msg[i] = (unsigned char)i;
    for (size_t n = 0; n < 16; n++) {
        CHECK(ref_siphash(2, 4, VEC_K0, VEC_K1, msg, n) == sip24_vectors[n]);
        CHECK(ref_siphash(1, 3, VEC_K0, VEC_K1, msg, n) == sip13_vectors[n]);
        CHECK(sip13_oneshot(VEC_K0, VEC_K1, msg, n) == sip13_vectors[n]);
    }
}

/* Every way of cutting the byte stream into writes gives the reference
 * result. */
static void test_siphash_streaming(void) {
    enum { MAXLEN = 300 };
    unsigned char msg[MAXLEN];
    for (int round = 0; round < 6; round++) {
        uint64_t k0 = rnd(), k1 = rnd();
        for (size_t i = 0; i < MAXLEN; i++) msg[i] = (unsigned char)rnd();
        for (size_t n = 0; n <= MAXLEN; n++) {
            uint64_t want = ref_siphash(1, 3, k0, k1, msg, n);
            ic_hasher h;

            CHECK(sip13_oneshot(k0, k1, msg, n) == want);

            ic_hasher_init_keyed(&h, k0, k1); /* byte by byte, two ways */
            for (size_t i = 0; i < n; i++) ic_hasher_write(&h, msg + i, 1);
            CHECK(ic_hasher_finish(&h) == want);
            ic_hasher_init_keyed(&h, k0, k1);
            for (size_t i = 0; i < n; i++) ic_hasher_write_u8(&h, msg[i]);
            CHECK(ic_hasher_finish(&h) == want);

            ic_hasher_init_keyed(&h, k0, k1); /* random raw chunks */
            for (size_t i = 0; i < n;) {
                size_t take = rnd_below(20);
                if (take > n - i) take = n - i;
                ic_hasher_write(&h, msg + i, take); /* includes empty writes */
                i += take;
            }
            CHECK(ic_hasher_finish(&h) == want);

            ic_hasher_init_keyed(&h, k0, k1); /* random typed / raw mixture */
            for (size_t i = 0; i < n;) {
                size_t left = n - i;
                uint32_t kind = rnd_below(5);
                if (kind == 0 && left >= 8) {
                    uint64_t x = 0;
                    for (int j = 0; j < 8; j++) x |= (uint64_t)msg[i + j] << (8 * j);
                    ic_hasher_write_u64(&h, x);
                    i += 8;
                } else if (kind == 1 && left >= 4) {
                    uint32_t x = 0;
                    for (int j = 0; j < 4; j++) x |= (uint32_t)msg[i + j] << (8 * j);
                    ic_hasher_write_u32(&h, x);
                    i += 4;
                } else if (kind == 2 && left >= 2) {
                    ic_hasher_write_u16(&h, (uint16_t)(msg[i] | msg[i + 1] << 8));
                    i += 2;
                } else if (kind == 3) {
                    ic_hasher_write_u8(&h, msg[i]);
                    i += 1;
                } else {
                    size_t take = 1 + rnd_below(11);
                    if (take > left) take = left;
                    ic_hasher_write(&h, msg + i, take);
                    i += take;
                }
            }
            CHECK(ic_hasher_finish(&h) == want);
        }
    }
    /* A NULL pointer with length 0 is accepted. */
    ic_hasher h;
    ic_hasher_init_keyed(&h, 1, 2);
    ic_hasher_write(&h, NULL, 0);
    CHECK(ic_hasher_finish(&h) == ref_siphash(1, 3, 1, 2, NULL, 0));
}

static void test_hasher_semantics(void) {
    /* finish() does not consume or disturb the hasher. */
    ic_hasher a, b;
    ic_hasher_init_keyed(&a, 11, 22);
    ic_hasher_init_keyed(&b, 11, 22);
    ic_hasher_write(&a, "hello", 5);
    ic_hasher_write(&b, "hello", 5);
    uint64_t mid = ic_hasher_finish(&a);
    CHECK(mid == ic_hasher_finish(&a));
    ic_hasher_write(&a, " world!", 7);
    ic_hasher_write(&b, " world!", 7);
    CHECK(ic_hasher_finish(&a) == ic_hasher_finish(&b));
    CHECK(ic_hasher_finish(&a) != mid);
    CHECK(ic_hasher_finish(&a) == ref_siphash(1, 3, 11, 22, (const unsigned char *)"hello world!", 12));

    /* A copy continues independently. */
    ic_hasher c = a;
    ic_hasher_write_u8(&c, 1);
    CHECK(ic_hasher_finish(&c) != ic_hasher_finish(&a));
    CHECK(ic_hasher_finish(&a) == ic_hasher_finish(&b));

    /* write_str = u64 length, then the bytes; field boundaries matter. */
    ic_hasher s1, s2;
    ic_hasher_init_keyed(&s1, 5, 6);
    ic_hasher_init_keyed(&s2, 5, 6);
    ic_hasher_write_str(&s1, "ichor", 5);
    ic_hasher_write_u64(&s2, 5);
    ic_hasher_write(&s2, "ichor", 5);
    CHECK(ic_hasher_finish(&s1) == ic_hasher_finish(&s2));
    ic_hasher_init_keyed(&s1, 5, 6);
    ic_hasher_init_keyed(&s2, 5, 6);
    ic_hasher_write_str(&s1, "ab", 2);
    ic_hasher_write_str(&s1, "c", 1);
    ic_hasher_write_str(&s2, "a", 1);
    ic_hasher_write_str(&s2, "bc", 2);
    CHECK(ic_hasher_finish(&s1) != ic_hasher_finish(&s2));
    ic_hasher_init_keyed(&s1, 5, 6);
    ic_hasher_init_keyed(&s2, 5, 6);
    ic_hasher_write_str(&s1, "", 0);
    CHECK(ic_hasher_finish(&s1) != ic_hasher_finish(&s2));

    /* Integer writes are little-endian byte strings of the stated width. */
    static const unsigned char le[15] = {0x01, 0x03, 0x02, 0x07, 0x06, 0x05, 0x04, 0x0f,
                                         0x0e, 0x0d, 0x0c, 0x0b, 0x0a, 0x09, 0x08};
    ic_hasher t;
    ic_hasher_init_keyed(&t, 7, 8);
    ic_hasher_write_u8(&t, 0x01);
    ic_hasher_write_u16(&t, 0x0203);
    ic_hasher_write_u32(&t, 0x04050607);
    ic_hasher_write_u64(&t, UINT64_C(0x08090a0b0c0d0e0f));
    CHECK(ic_hasher_finish(&t) == ref_siphash(1, 3, 7, 8, le, sizeof le));

    /* Messages of zero bytes of different lengths hash differently. */
    unsigned char zeros[64] = {0};
    uint64_t hz[65];
    for (size_t n = 0; n <= 64; n++) hz[n] = sip13_oneshot(3, 4, zeros, n);
    for (size_t i = 0; i <= 64; i++)
        for (size_t j = i + 1; j <= 64; j++) CHECK(hz[i] != hz[j]);
}

/* Flipping any single key bit or message bit changes the hash, and about
 * half of the output bits flip on average. */
static void test_siphash_avalanche(void) {
    unsigned char msg[40];
    uint64_t flips = 0, trials = 0;
    uint64_t per_bit[64] = {0};
    for (int round = 0; round < 8; round++) {
        uint64_t k0 = rnd(), k1 = rnd();
        for (size_t n = 1; n <= sizeof msg; n++) {
            for (size_t i = 0; i < n; i++) msg[i] = (unsigned char)rnd();
            uint64_t base = sip13_oneshot(k0, k1, msg, n);
            for (size_t bit = 0; bit < n * 8; bit++) {
                msg[bit / 8] ^= (unsigned char)(1u << (bit % 8));
                uint64_t diff = base ^ sip13_oneshot(k0, k1, msg, n);
                msg[bit / 8] ^= (unsigned char)(1u << (bit % 8));
                CHECK(diff != 0);
                flips += (uint64_t)popcount64(diff);
                trials++;
                for (int o = 0; o < 64; o++) per_bit[o] += (diff >> o) & 1;
            }
            for (int bit = 0; bit < 128; bit++) { /* key sensitivity */
                uint64_t f0 = bit < 64 ? UINT64_C(1) << bit : 0;
                uint64_t f1 = bit < 64 ? 0 : UINT64_C(1) << (bit - 64);
                uint64_t diff = base ^ sip13_oneshot(k0 ^ f0, k1 ^ f1, msg, n);
                CHECK(diff != 0);
                flips += (uint64_t)popcount64(diff);
                trials++;
                for (int o = 0; o < 64; o++) per_bit[o] += (diff >> o) & 1;
            }
        }
    }
    double mean = (double)flips / (double)trials;
    CHECK(mean > 31.0 && mean < 33.0);
    for (int o = 0; o < 64; o++) {
        double p = (double)per_bit[o] / (double)trials;
        CHECK(p > 0.47 && p < 0.53);
    }
}

/* Consecutive integers spread evenly over the low bits (what the map's index
 * uses).  Fixed key, so this is deterministic. */
static void test_siphash_distribution(void) {
    enum { BUCKETS = 1024, N = 200000 };
    static uint32_t count[BUCKETS];
    memset(count, 0, sizeof count);
    for (uint64_t i = 0; i < N; i++) {
        ic_hasher h;
        ic_hasher_init_keyed(&h, 0x1234, 0x5678);
        ic_hasher_write_u64(&h, i);
        count[ic_hasher_finish(&h) % BUCKETS]++;
    }
    double expect = (double)N / BUCKETS;
    for (int b = 0; b < BUCKETS; b++) {
        CHECK(count[b] > expect * 0.6 && count[b] < expect * 1.4);
    }
}

/* ---- process key ------------------------------------------------------- */

#define PROBE_VALUE UINT64_C(0x1234abcd5678ef09)

enum { NTHREADS = 8 };
static pthread_barrier_t g_barrier;
static uint64_t g_thread_hash[NTHREADS];

static bool u64_eq(const void *a, const void *b, void *ctx) {
    (void)ctx;
    return *(const uint64_t *)a == *(const uint64_t *)b;
}

static void *thread_main(void *arg) {
    size_t self = (size_t)(uintptr_t)arg;
    pthread_barrier_wait(&g_barrier);
    /* All threads race to create the process key here. */
    ic_hasher h;
    ic_hasher_init(&h);
    ic_hasher_write_u64(&h, PROBE_VALUE);
    g_thread_hash[self] = ic_hasher_finish(&h);

    /* Independent maps on independent threads need no locking. */
    ic_map m;
    ic_map_init(&m, sizeof(uint64_t), sizeof(uint64_t));
    uint64_t rng = 0x1000 + self;
    uint64_t sum = 0, live = 0;
    for (int i = 0; i < 20000; i++) {
        uint64_t k = rng_next(&rng) % 512, v = k * 3 + self, old;
        if (rng_next(&rng) % 3 != 0) {
            if (!ic_map_insert(&m, ic_hash_u64(k), &k, &v, u64_eq, NULL, &old)) {
                sum += k;
                live++;
            }
        } else if (ic_map_remove(&m, ic_hash_u64(k), &k, u64_eq, NULL, NULL, &old)) {
            CHECK(old == v);
            sum -= k;
            live--;
        }
    }
    CHECK(ic_map_len(&m) == live);
    size_t cur = 0;
    void *kp, *vp;
    uint64_t seen = 0;
    while (ic_map_next(&m, &cur, &kp, &vp)) {
        seen += *(uint64_t *)kp;
        CHECK(*(uint64_t *)vp == *(uint64_t *)kp * 3 + self);
    }
    CHECK(seen == sum);
    ic_map_free(&m, NULL, NULL);
    return NULL;
}

/* Must run before anything else touches the process key. */
static void test_threads(void) {
    pthread_t th[NTHREADS];
    CHECK(pthread_barrier_init(&g_barrier, NULL, NTHREADS) == 0);
    for (size_t i = 0; i < NTHREADS; i++) {
        CHECK(pthread_create(&th[i], NULL, thread_main, (void *)(uintptr_t)i) == 0);
    }
    for (size_t i = 0; i < NTHREADS; i++) CHECK(pthread_join(th[i], NULL) == 0);
    pthread_barrier_destroy(&g_barrier);
    for (size_t i = 1; i < NTHREADS; i++) CHECK(g_thread_hash[i] == g_thread_hash[0]);
    CHECK(ic_hash_u64(PROBE_VALUE) == g_thread_hash[0]);
}

static void test_process_key(const char *self_path) {
    /* The one-shot helpers equal init + write + finish. */
    ic_hasher h;
    ic_hasher_init(&h);
    ic_hasher_write(&h, "abcdefghijk", 11);
    CHECK(ic_hasher_finish(&h) == ic_hash_bytes("abcdefghijk", 11));
    ic_hasher_init(&h);
    ic_hasher_write_str(&h, "abcdefghijk", 11);
    CHECK(ic_hasher_finish(&h) == ic_hash_str("abcdefghijk", 11));
    CHECK(ic_hash_str("abcdefghijk", 11) != ic_hash_bytes("abcdefghijk", 11));
    ic_hasher_init(&h);
    ic_hasher_write_u64(&h, 99);
    CHECK(ic_hasher_finish(&h) == ic_hash_u64(99));
    CHECK(ic_hash_u64(99) == ic_hash_u64(99));
    CHECK(ic_hash_bytes(NULL, 0) == ic_hash_bytes("", 0));

    /* The key is not the all-zero key, and differs from process to process
     * (each comparison fails by chance with probability 2^-64). */
    uint64_t zero_keyed;
    ic_hasher_init_keyed(&h, 0, 0);
    ic_hasher_write_u64(&h, PROBE_VALUE);
    zero_keyed = ic_hasher_finish(&h);
    uint64_t mine = ic_hash_u64(PROBE_VALUE);
    CHECK(mine != zero_keyed);

    if (strchr(self_path, '\'') != NULL) {
        printf("     (skipping the cross-process check: quote in program path)\n");
        return;
    }
    uint64_t other[2];
    for (int i = 0; i < 2; i++) {
        char cmd[4200], line[64];
        int n = snprintf(cmd, sizeof cmd, "'%s' --print-hash", self_path);
        CHECK(n > 0 && (size_t)n < sizeof cmd);
        fflush(NULL);
        FILE *p = popen(cmd, "r");
        CHECK(p != NULL);
        CHECK(fgets(line, sizeof line, p) != NULL);
        CHECK(pclose(p) == 0);
        char *end;
        other[i] = strtoull(line, &end, 16);
        CHECK(end == line + 16);
    }
    CHECK(other[0] != mine && other[1] != mine && other[0] != other[1]);
}

/* The default IC_PANIC prints "panic: <msg>" to stderr and exits with 70. */
static void test_default_panic(void) {
    int fds[2];
    CHECK(pipe(fds) == 0);
    fflush(NULL);
    pid_t pid = fork();
    CHECK(pid >= 0);
    if (pid == 0) {
        close(fds[0]);
        dup2(fds[1], 2);
        close(fds[1]);
        ic_map m;
        ic_map_init_aligned(&m, 8, 3, 0, 1); /* 3 is not a power of two */
        _exit(0);
    }
    close(fds[1]);
    char buf[256];
    size_t got = 0;
    for (;;) {
        ssize_t r = read(fds[0], buf + got, sizeof buf - 1 - got);
        if (r <= 0) break;
        got += (size_t)r;
    }
    buf[got] = 0;
    close(fds[0]);
    int status = 0;
    CHECK(waitpid(pid, &status, 0) == pid);
    CHECK(WIFEXITED(status) && WEXITSTATUS(status) == 70);
    CHECK(strcmp(buf, "panic: ic_map_init: invalid alignment\n") == 0);
}

/* ======================================================================== */
/* Map: reference model and white-box invariants                            */
/* ======================================================================== */

typedef struct {
    uint32_t id;  /* identifies the key   */
    uint32_t ver; /* identifies the value */
} ref_ent;

typedef struct {
    ref_ent *v;
    size_t len, cap;
} ref_map;

static size_t ref_find(const ref_map *r, uint32_t id) {
    for (size_t i = 0; i < r->len; i++)
        if (r->v[i].id == id) return i;
    return SIZE_MAX;
}

static void ref_push(ref_map *r, uint32_t id, uint32_t ver) {
    if (r->len == r->cap) {
        r->cap = r->cap ? r->cap * 2 : 16;
        r->v = realloc(r->v, r->cap * sizeof *r->v);
        CHECK(r->v != NULL);
    }
    r->v[r->len].id = id;
    r->v[r->len].ver = ver;
    r->len++;
}

static void ref_remove(ref_map *r, size_t i) {
    memmove(&r->v[i], &r->v[i + 1], (r->len - i - 1) * sizeof *r->v);
    r->len--;
}

static uint64_t tag_at(const ic_map *m, size_t i) {
    uint64_t t;
    memcpy(&t, m->entries + i * m->stride, sizeof t);
    return t;
}

/* Structural invariants of the representation documented in ic_map.h. */
static void check_invariants(const ic_map *m) {
    CHECK(m->len <= m->used && m->used <= m->cap && m->head <= m->used);
    CHECK((m->entries == NULL) == (m->cap == 0));
    size_t live = 0;
    for (size_t i = 0; i < m->used; i++) {
        uint64_t t = tag_at(m, i);
        if (t != 0) {
            CHECK(t >> 63);
            CHECK(i >= m->head);
            live++;
        }
    }
    CHECK(live == m->len);
    if (m->len == 0) {
        CHECK(m->used == 0 && m->head == 0);
    } else {
        CHECK(tag_at(m, m->head) != 0);     /* head is exact */
        CHECK(tag_at(m, m->used - 1) != 0); /* no trailing tombstones */
    }
    /* Tombstones never outnumber live entries by much, so iteration and
     * memory stay O(len). */
    size_t tombs = m->used - m->len;
    CHECK(!(tombs > m->len && tombs >= 16));

    if (m->index == NULL) {
        CHECK(m->index_mask == 0);
        return;
    }
    size_t cells = m->index_mask + 1;
    CHECK((cells & m->index_mask) == 0);
    CHECK(m->cap <= cells * 2 / 3); /* load factor bound */
    size_t filled = 0;
    for (size_t pos = 0; pos < cells; pos++) {
        uint64_t cell = m->index[pos];
        if (cell == 0) continue;
        filled++;
        size_t slot = (size_t)(uint32_t)cell - 1;
        CHECK(slot < m->used);
        uint64_t t = tag_at(m, slot);
        CHECK(t != 0 && (uint32_t)t == (uint32_t)(cell >> 32));
        /* Reachable: no empty cell between the home position and here. */
        for (size_t p = (size_t)(cell >> 32) & m->index_mask; p != pos;
             p = (p + 1) & m->index_mask) {
            CHECK(m->index[p] != 0);
        }
    }
    CHECK(filled == m->len); /* with the per-cell checks: a bijection */
}

/* ======================================================================== */
/* Map: differential test with plain-bytes keys and values                  */
/* ======================================================================== */

typedef enum {
    H_SIP,    /* the real thing                                             */
    H_MOD7,   /* 7 distinct hashes: long equal-hash chains                  */
    H_HIGH,   /* equal low 32 bits: one index run, distinguished by the tag */
    H_ZERO,   /* every hash is 0                                            */
    H_TOPBIT, /* pairs of hashes that differ only in bit 63                 */
    H_SEQ,    /* consecutive hashes: contiguous index runs                  */
    H_SHIFT,  /* multiples of 2^28: same home in every small table          */
    H_WRAP    /* homes at the very end of the table: runs wrap around       */
} hash_mode;

typedef struct {
    const char *name;
    size_t ks, ka; /* key size / alignment (ka == 0: let ic_map_init decide) */
    size_t vs, va;
    hash_mode hm;
    bool eq_callback; /* false: pass eq == NULL (bitwise comparison) */
    uint32_t max_range;
    uint32_t ops;
} pod_cfg;

typedef struct {
    size_t ks;
    uint64_t calls;
    const void *expect_probe;
} eq_ctx;

static bool pod_eq(const void *probe, const void *stored, void *ctx) {
    eq_ctx *c = ctx;
    c->calls++;
    CHECK(probe == c->expect_probe); /* argument order: (probe, stored) */
    CHECK(stored != probe);
    return memcmp(probe, stored, c->ks) == 0;
}

/* Keys differ only in their last bytes, so comparing or copying a prefix
 * would be caught. */
static void make_key(unsigned char *buf, size_t ks, uint32_t id) {
    for (size_t i = 0; i < ks; i++) buf[i] = (unsigned char)(0xA5 ^ (i * 13));
    size_t n = ks < 4 ? ks : 4;
    for (size_t j = 0; j < n; j++) buf[ks - n + j] = (unsigned char)(id >> (8 * j));
}

static void make_val(unsigned char *buf, size_t vs, uint32_t ver) {
    for (size_t i = 0; i < vs; i++) {
        buf[i] = (unsigned char)((ver >> (8 * (i & 3))) ^ (i * 29));
    }
}

static uint64_t pod_hash(hash_mode hm, const unsigned char *key, size_t ks, uint32_t id) {
    switch (hm) {
    case H_SIP: return ic_hash_bytes(key, ks);
    case H_MOD7: return id % 7;
    case H_HIGH: return ((uint64_t)id << 32) | 5;
    case H_ZERO: return 0;
    case H_TOPBIT: return ((uint64_t)(id & 1) << 63) | (id >> 1);
    case H_SEQ: return id;
    case H_SHIFT: return (uint64_t)id << 28;
    case H_WRAP: return UINT64_MAX - id;
    }
    return 0;
}

static size_t implied_align(size_t size) {
    size_t a = 1;
    while (a < _Alignof(max_align_t) && size != 0 && size % (a * 2) == 0) a *= 2;
    return a;
}

typedef struct {
    const pod_cfg *cfg;
    ic_map m;
    ref_map ref;
    ic_map_eq_fn eq;
    eq_ctx ectx;
    size_t ka, va; /* effective alignments */
    uint64_t inserts, removes;
    unsigned char *kbuf, *vbuf, *kout, *vout, *expect;
} pod_state;

static uint64_t pod_key(pod_state *s, uint32_t id) {
    make_key(s->kbuf, s->cfg->ks, id);
    return pod_hash(s->cfg->hm, s->kbuf, s->cfg->ks, id);
}

static void pod_check_entry(pod_state *s, const void *k, const void *v, const ref_ent *e) {
    size_t ks = s->cfg->ks, vs = s->cfg->vs;
    CHECK((uintptr_t)k % s->ka == 0);
    make_key(s->expect, ks, e->id);
    CHECK(ks == 0 || memcmp(k, s->expect, ks) == 0);
    if (vs) {
        CHECK((uintptr_t)v % s->va == 0);
        CHECK((const unsigned char *)v >= (const unsigned char *)k + ks);
        make_val(s->expect, vs, e->ver);
        CHECK(memcmp(v, s->expect, vs) == 0);
    } else {
        CHECK(v == k); /* a set's "value" is the key's address */
    }
}

/* Same entries, same order, by iteration and by lookup. */
static void pod_verify(pod_state *s, const ic_map *m) {
    check_invariants(m);
    CHECK(ic_map_len(m) == s->ref.len);
    CHECK(ic_map_is_empty(m) == (s->ref.len == 0));
    size_t cur = 0, n = 0;
    void *k, *v;
    while (ic_map_next(m, &cur, &k, &v)) {
        CHECK(n < s->ref.len);
        pod_check_entry(s, k, v, &s->ref.v[n]);
        CHECK(ic_map_val_of(m, k) == v && ic_map_key_of(m, v) == k);
        n++;
    }
    CHECK(n == s->ref.len);
    CHECK(!ic_map_next(m, &cur, &k, &v)); /* stays at the end */
    CHECK(!ic_map_next(m, &cur, NULL, NULL));
    size_t cur2 = 0, n2 = 0; /* output pointers are optional */
    while (ic_map_next(m, &cur2, NULL, NULL)) n2++;
    CHECK(n2 == n);
    for (size_t i = 0; i < s->ref.len; i++) {
        uint64_t h = pod_key(s, s->ref.v[i].id);
        void *fv = ic_map_find(m, h, s->kbuf, s->eq, &s->ectx);
        CHECK(fv != NULL);
        pod_check_entry(s, ic_map_key_of(m, fv), fv, &s->ref.v[i]);
    }
}

static void pod_op_insert(pod_state *s, uint32_t id, uint32_t ver, bool via_entry) {
    size_t vs = s->cfg->vs;
    uint64_t h = pod_key(s, id);
    size_t at = ref_find(&s->ref, id);
    make_val(s->vbuf, vs, ver);
    if (via_entry) {
        bool existed = !(at != SIZE_MAX);
        unsigned char *p = ic_map_entry(&s->m, h, s->kbuf, s->eq, &s->ectx, &existed);
        CHECK(p != NULL);
        CHECK(existed == (at != SIZE_MAX));
        if (existed) pod_check_entry(s, ic_map_key_of(&s->m, p), p, &s->ref.v[at]);
        if (vs) memcpy(p, s->vbuf, vs);
    } else {
        bool want_old = rnd_below(4) != 0;
        memset(s->vout, 0xEE, vs + 1);
        bool existed = ic_map_insert(&s->m, h, s->kbuf, vs ? s->vbuf : NULL, s->eq,
                                     &s->ectx, want_old ? s->vout : NULL);
        CHECK(existed == (at != SIZE_MAX));
        if (existed && want_old && vs) {
            make_val(s->expect, vs, s->ref.v[at].ver);
            CHECK(memcmp(s->vout, s->expect, vs) == 0);
        } else {
            for (size_t i = 0; i < vs; i++) CHECK(s->vout[i] == 0xEE);
        }
        CHECK(s->vout[vs] == 0xEE); /* never writes past val_size */
    }
    if (at != SIZE_MAX) {
        s->ref.v[at].ver = ver;
    } else {
        ref_push(&s->ref, id, ver);
        s->inserts++;
    }
}

static void pod_op_remove(pod_state *s, uint32_t id) {
    size_t ks = s->cfg->ks, vs = s->cfg->vs;
    uint64_t h = pod_key(s, id);
    size_t at = ref_find(&s->ref, id);
    bool want_key = rnd_below(4) != 0, want_val = rnd_below(4) != 0;
    memset(s->kout, 0xEE, ks + 1);
    memset(s->vout, 0xEE, vs + 1);
    bool removed = ic_map_remove(&s->m, h, s->kbuf, s->eq, &s->ectx,
                                 want_key ? s->kout : NULL, want_val ? s->vout : NULL);
    CHECK(removed == (at != SIZE_MAX));
    if (removed && want_key && ks) {
        make_key(s->expect, ks, id);
        CHECK(memcmp(s->kout, s->expect, ks) == 0);
    } else {
        for (size_t i = 0; i < ks; i++) CHECK(s->kout[i] == 0xEE);
    }
    if (removed && want_val && vs) {
        make_val(s->expect, vs, s->ref.v[at].ver);
        CHECK(memcmp(s->vout, s->expect, vs) == 0);
    } else {
        for (size_t i = 0; i < vs; i++) CHECK(s->vout[i] == 0xEE);
    }
    CHECK(s->kout[ks] == 0xEE && s->vout[vs] == 0xEE);
    if (removed) {
        ref_remove(&s->ref, at);
        s->removes++;
        CHECK(ic_map_find(&s->m, h, s->kbuf, s->eq, &s->ectx) == NULL);
    }
}

static void pod_op_find(pod_state *s, uint32_t id) {
    uint64_t h = pod_key(s, id);
    size_t at = ref_find(&s->ref, id);
    void *v = ic_map_find(&s->m, h, s->kbuf, s->eq, &s->ectx);
    void *k = ic_map_find_key(&s->m, h, s->kbuf, s->eq, &s->ectx);
    CHECK((v != NULL) == (at != SIZE_MAX));
    CHECK((k != NULL) == (at != SIZE_MAX));
    if (at != SIZE_MAX) {
        CHECK(ic_map_val_of(&s->m, k) == v);
        pod_check_entry(s, k, v, &s->ref.v[at]);
    }
}

typedef enum { MIX_GROW, MIX_STEADY, MIX_DRAIN_RANDOM, MIX_DRAIN_FRONT, MIX_DRAIN_BACK } op_mix;

static op_mix pick_mix(void) {
    static const op_mix table[9] = {MIX_GROW,         MIX_GROW,        MIX_GROW,
                                    MIX_STEADY,       MIX_STEADY,      MIX_STEADY,
                                    MIX_DRAIN_RANDOM, MIX_DRAIN_FRONT, MIX_DRAIN_BACK};
    return table[rnd_below(9)];
}

static uint32_t pick_range(uint32_t max_range) {
    static const uint32_t table[7] = {2, 7, 20, 60, 250, 900, 2000};
    uint32_t r = table[rnd_below(7)];
    return r > max_range ? max_range : r;
}

/* Which key a removal targets: mostly existing ones in drain phases. */
static uint32_t pick_victim(const ref_map *ref, op_mix mix, uint32_t range) {
    uint32_t existing_pct = mix >= MIX_DRAIN_RANDOM ? 92 : 50;
    if (ref->len == 0 || rnd_below(100) >= existing_pct) return rnd_below(range);
    switch (mix) {
    case MIX_DRAIN_FRONT: return ref->v[0].id;
    case MIX_DRAIN_BACK: return ref->v[ref->len - 1].id;
    default: return ref->v[rnd_below((uint32_t)ref->len)].id;
    }
}

static void run_pod(const pod_cfg *cfg) {
    pod_state st, *s = &st;
    memset(s, 0, sizeof *s);
    s->cfg = cfg;
    size_t ks = cfg->ks, vs = cfg->vs;
    if (cfg->ka) {
        ic_map_init_aligned(&s->m, ks, cfg->ka, vs, cfg->va);
        s->ka = cfg->ka;
        s->va = cfg->va;
    } else {
        ic_map_init(&s->m, ks, vs);
        s->ka = implied_align(ks);
        s->va = implied_align(vs);
    }
    CHECK(s->m.entries == NULL && s->m.index == NULL); /* init allocates nothing */
    size_t big = (ks > vs ? ks : vs) + 1;
    s->kbuf = xmalloc(ks + 1);
    s->vbuf = xmalloc(vs + 1);
    s->kout = xmalloc(ks + 1);
    s->vout = xmalloc(vs + 1);
    s->expect = xmalloc(big);
    s->eq = cfg->eq_callback ? pod_eq : NULL;
    s->ectx.ks = ks;
    s->ectx.expect_probe = s->kbuf;

    uint32_t ver = 0, range = 2;
    op_mix mix = MIX_GROW;
    uint64_t max_len = 0;
    for (uint32_t op = 0; op < cfg->ops; op++) {
        if (op % 2000 == 0) {
            range = pick_range(cfg->max_range);
            mix = pick_mix();
        }
        uint32_t p_ins, p_ent, p_rem, p_find;
        switch (mix) {
        case MIX_GROW: p_ins = 45, p_ent = 15, p_rem = 8, p_find = 25; break;
        case MIX_STEADY: p_ins = 30, p_ent = 10, p_rem = 28, p_find = 25; break;
        default: p_ins = 4, p_ent = 2, p_rem = 75, p_find = 12; break;
        }
        uint32_t r = rnd_below(100);
        if (r < p_ins + p_ent) {
            pod_op_insert(s, rnd_below(range), ++ver, r >= p_ins);
        } else if (r < p_ins + p_ent + p_rem) {
            pod_op_remove(s, pick_victim(&s->ref, mix, range));
        } else if (r < p_ins + p_ent + p_rem + p_find) {
            pod_op_find(s, rnd_below(range));
        } else {
            uint32_t sub = rnd_below(16);
            if (sub < 5) {
                size_t extra = rnd_below(64);
                ic_map_reserve(&s->m, extra);
                CHECK(s->m.cap - s->m.used >= extra);
                unsigned char *base = s->m.entries;
                size_t cap = s->m.cap;
                /* ...and the promised insertions do not re-allocate. */
                for (size_t i = 0; i < extra; i++) {
                    pod_op_insert(s, rnd_below(range), ++ver, (i & 1) != 0);
                    CHECK(s->m.entries == base && s->m.cap == cap);
                }
            } else if (sub < 8) {
                ic_map c;
                memset(&c, 0x5A, sizeof c); /* clone's destination is uninitialised */
                ic_map_clone(&c, &s->m, NULL, NULL, NULL);
                CHECK(c.used == c.len); /* a clone has no removed slots */
                pod_verify(s, &c);
                pod_verify(s, &s->m);
                if (rnd_below(2)) { /* carry on with the copy */
                    ic_map_free(&s->m, NULL, NULL);
                    s->m = c;
                } else {
                    ic_map_free(&c, NULL, NULL);
                }
            } else if (sub == 8 && rnd_below(3) == 0) {
                size_t cap = s->m.cap;
                ic_map_clear(&s->m, NULL, NULL);
                CHECK(s->m.cap == cap); /* capacity is kept */
                s->ref.len = 0;
                pod_verify(s, &s->m);
            } else {
                pod_verify(s, &s->m);
            }
        }
        CHECK(ic_map_len(&s->m) == s->ref.len);
        if (s->ref.len > max_len) max_len = s->ref.len;
        if (op % 97 == 0 || s->ref.len < 6) pod_verify(s, &s->m);
    }
    pod_verify(s, &s->m);
    if (cfg->eq_callback && cfg->hm == H_SIP) CHECK(s->ectx.calls > 0);

    ic_map_free(&s->m, NULL, NULL);
    CHECK(s->m.entries == NULL && s->m.index == NULL && ic_map_len(&s->m) == 0);
    ic_map_free(&s->m, NULL, NULL); /* harmless */
    uint64_t inserts = s->inserts, removes = s->removes;
    s->ref.len = 0;
    pod_op_insert(s, 1, ++ver, false); /* usable again after free */
    pod_verify(s, &s->m);
    ic_map_free(&s->m, NULL, NULL);

    printf("     %-34s %6u ops, %6" PRIu64 " inserted, %6" PRIu64 " removed, max len %" PRIu64 "\n",
           cfg->name, cfg->ops, inserts, removes, max_len);
    CHECK(inserts > 0 && removes > 0);
    free(s->kbuf);
    free(s->vbuf);
    free(s->kout);
    free(s->vout);
    free(s->expect);
    free(s->ref.v);
}

static void test_pod_differential(void) {
    static const pod_cfg cfgs[] = {
        {"u64 -> u64, siphash, bitwise eq", 8, 0, 8, 0, H_SIP, false, 2000, 100000},
        {"u64 -> u64, siphash, eq callback", 8, 0, 8, 0, H_SIP, true, 2000, 40000},
        {"set of u32", 4, 0, 0, 0, H_SIP, true, 2000, 40000},
        {"set of u8", 1, 0, 0, 0, H_SIP, false, 200, 20000},
        {"13-byte key -> 3-byte value", 13, 1, 3, 1, H_SIP, true, 2000, 20000},
        {"200-byte key -> 1000-byte value", 200, 0, 1000, 0, H_SIP, true, 900, 20000},
        {"16-aligned key -> u64", 16, 16, 8, 8, H_SIP, true, 900, 20000},
        {"u32 -> 16-aligned value", 4, 4, 16, 16, H_SIP, false, 900, 20000},
        {"24-byte key -> u16", 24, 0, 2, 0, H_SIP, true, 900, 20000},
        {"set of 4096-byte keys", 4096, 0, 0, 0, H_SIP, true, 250, 10000},
        {"hash = id % 7", 8, 0, 8, 0, H_MOD7, true, 250, 20000},
        {"hash differs in high bits only", 8, 0, 8, 0, H_HIGH, true, 250, 20000},
        {"hash = 0", 8, 0, 8, 0, H_ZERO, true, 60, 20000},
        {"hash pairs differing in bit 63", 8, 0, 8, 0, H_TOPBIT, true, 900, 20000},
        {"hash = id (contiguous runs)", 8, 0, 4, 0, H_SEQ, false, 2000, 30000},
        {"hash = id << 28", 8, 0, 8, 0, H_SHIFT, true, 250, 20000},
        {"hash = ~id (runs wrap around)", 4, 0, 0, 0, H_WRAP, false, 2000, 30000},
    };
    for (size_t i = 0; i < sizeof cfgs / sizeof cfgs[0]; i++) run_pod(&cfgs[i]);
}

/* ======================================================================== */
/* Map: differential test with owned keys and values                        */
/* ======================================================================== */

typedef struct {
    char *ptr; /* heap, not NUL-terminated */
    size_t len;
} tstr;

typedef struct {
    uint32_t *box; /* heap */
} tbox;

static long g_live_keys, g_live_vals;
static uint64_t g_drop_calls, g_clone_calls;

static size_t id_text(char *buf, uint32_t id) {
    return (size_t)sprintf(buf, "key-%" PRIu32 "-%" PRIu32, id, id * 7919u);
}

static tstr tstr_make(uint32_t id) {
    char buf[48];
    tstr s;
    s.len = id_text(buf, id);
    s.ptr = xmalloc(s.len);
    memcpy(s.ptr, buf, s.len);
    g_live_keys++;
    return s;
}

static void tstr_free(tstr s) {
    free(s.ptr);
    g_live_keys--;
}

static tbox tbox_make(uint32_t ver) {
    tbox b;
    b.box = xmalloc(sizeof *b.box);
    *b.box = ver;
    g_live_vals++;
    return b;
}

static void tbox_free(tbox b) {
    free(b.box);
    g_live_vals--;
}

static bool tstr_eq(const void *probe, const void *stored, void *ctx) {
    const tstr *a = probe, *b = stored;
    ++*(uint64_t *)ctx;
    return a->len == b->len && memcmp(a->ptr, b->ptr, a->len) == 0;
}

static void *const OWNED_CTX = (void *)(uintptr_t)0xC0FFEE;

static void owned_drop(void *key, void *val, void *ctx) {
    CHECK(ctx == OWNED_CTX);
    tstr_free(*(tstr *)key);
    tbox_free(*(tbox *)val);
    g_drop_calls++;
}

static void owned_set_drop(void *key, void *val, void *ctx) {
    CHECK(ctx == OWNED_CTX);
    (void)val;
    tstr_free(*(tstr *)key);
    g_drop_calls++;
}

static void tstr_clone(void *dst, const void *src, void *ctx) {
    CHECK(ctx == OWNED_CTX);
    const tstr *s = src;
    tstr d;
    d.len = s->len;
    d.ptr = xmalloc(d.len);
    memcpy(d.ptr, s->ptr, d.len);
    g_live_keys++;
    g_clone_calls++;
    memcpy(dst, &d, sizeof d);
}

static void tbox_clone(void *dst, const void *src, void *ctx) {
    CHECK(ctx == OWNED_CTX);
    tbox d = tbox_make(*((const tbox *)src)->box);
    memcpy(dst, &d, sizeof d);
}

static void owned_verify(const ic_map *m, const ref_map *ref) {
    check_invariants(m);
    CHECK(ic_map_len(m) == ref->len);
    size_t cur = 0, n = 0;
    void *k, *v;
    char buf[48];
    while (ic_map_next(m, &cur, &k, &v)) {
        CHECK(n < ref->len);
        const tstr *ks = k;
        size_t len = id_text(buf, ref->v[n].id);
        CHECK(ks->len == len && memcmp(ks->ptr, buf, len) == 0);
        CHECK(*((const tbox *)v)->box == ref->v[n].ver);
        n++;
    }
    CHECK(n == ref->len);
}

static void test_owned_differential(void) {
    enum { OPS = 100000 };
    ic_map m;
    ref_map ref = {0};
    uint64_t eq_calls = 0;
    ic_map_init(&m, sizeof(tstr), sizeof(tbox));
    uint32_t ver = 0, range = 2;
    op_mix mix = MIX_GROW;
    uint64_t replaced = 0, clears = 0, clones = 0;

    for (uint32_t op = 0; op < OPS; op++) {
        if (op % 2000 == 0) {
            range = pick_range(2000);
            mix = pick_mix();
        }
        uint32_t p_ins, p_ent, p_rem, p_find;
        switch (mix) {
        case MIX_GROW: p_ins = 45, p_ent = 15, p_rem = 8, p_find = 25; break;
        case MIX_STEADY: p_ins = 30, p_ent = 10, p_rem = 28, p_find = 25; break;
        default: p_ins = 4, p_ent = 2, p_rem = 75, p_find = 12; break;
        }
        uint32_t r = rnd_below(100);
        if (r < p_ins) {
            /* Map.insert(own k, own v) -> V? */
            uint32_t id = rnd_below(range);
            size_t at = ref_find(&ref, id);
            tstr k = tstr_make(id);
            tbox v = tbox_make(++ver), old = {NULL};
            if (ic_map_insert(&m, ic_hash_str(k.ptr, k.len), &k, &v, tstr_eq, &eq_calls, &old)) {
                CHECK(at != SIZE_MAX);
                CHECK(*old.box == ref.v[at].ver); /* the old value comes back */
                tbox_free(old);
                tstr_free(k); /* the new key was not consumed */
                ref.v[at].ver = ver;
                replaced++;
            } else {
                CHECK(at == SIZE_MAX && old.box == NULL);
                ref_push(&ref, id, ver);
            }
        } else if (r < p_ins + p_ent) {
            /* m[k] = v through the entry API */
            uint32_t id = rnd_below(range);
            size_t at = ref_find(&ref, id);
            tstr k = tstr_make(id);
            bool existed;
            tbox *slot = ic_map_entry(&m, ic_hash_str(k.ptr, k.len), &k, tstr_eq, &eq_calls, &existed);
            CHECK(existed == (at != SIZE_MAX));
            if (existed) {
                CHECK(*slot->box == ref.v[at].ver);
                tbox_free(*slot);
                tstr_free(k);
                ref.v[at].ver = ++ver;
            } else {
                ref_push(&ref, id, ++ver);
            }
            *slot = tbox_make(ver);
        } else if (r < p_ins + p_ent + p_rem) {
            /* Map.remove(k) -> V?  with a borrowed probe key */
            uint32_t id = pick_victim(&ref, mix, range);
            size_t at = ref_find(&ref, id);
            char buf[48];
            tstr probe = {buf, id_text(buf, id)};
            tstr rk = {NULL, 0};
            tbox rv = {NULL};
            if (ic_map_remove(&m, ic_hash_str(probe.ptr, probe.len), &probe, tstr_eq, &eq_calls, &rk, &rv)) {
                CHECK(at != SIZE_MAX);
                CHECK(rk.ptr != buf && rk.len == probe.len && memcmp(rk.ptr, buf, rk.len) == 0);
                CHECK(*rv.box == ref.v[at].ver);
                tstr_free(rk);
                tbox_free(rv);
                ref_remove(&ref, at);
            } else {
                CHECK(at == SIZE_MAX && rk.ptr == NULL && rv.box == NULL);
            }
        } else if (r < p_ins + p_ent + p_rem + p_find) {
            uint32_t id = rnd_below(range);
            size_t at = ref_find(&ref, id);
            char buf[48];
            tstr probe = {buf, id_text(buf, id)};
            tbox *v = ic_map_find(&m, ic_hash_str(probe.ptr, probe.len), &probe, tstr_eq, &eq_calls);
            CHECK((v != NULL) == (at != SIZE_MAX));
            if (v) {
                CHECK(*v->box == ref.v[at].ver);
                *v->box = ref.v[at].ver = ++ver; /* m[k] = ... in place */
            }
        } else {
            uint32_t sub = rnd_below(16);
            if (sub < 1) {
                ic_map c;
                long keys = g_live_keys, vals = g_live_vals;
                ic_map_clone(&c, &m, tstr_clone, tbox_clone, OWNED_CTX);
                CHECK(g_live_keys == keys + (long)ref.len && g_live_vals == vals + (long)ref.len);
                owned_verify(&c, &ref);
                /* Deep: no storage is shared between the two maps. */
                size_t c1 = 0, c2 = 0;
                void *k1, *v1, *k2, *v2;
                while (ic_map_next(&m, &c1, &k1, &v1)) {
                    CHECK(ic_map_next(&c, &c2, &k2, &v2));
                    CHECK(((tstr *)k1)->ptr != ((tstr *)k2)->ptr);
                    CHECK(((tbox *)v1)->box != ((tbox *)v2)->box);
                }
                if (rnd_below(2)) {
                    ic_map_free(&m, owned_drop, OWNED_CTX);
                    m = c; /* a map is moved by copying the struct */
                } else {
                    ic_map_free(&c, owned_drop, OWNED_CTX);
                }
                CHECK(g_live_keys == keys && g_live_vals == vals);
                clones++;
            } else if (sub == 1 && rnd_below(3) == 0) {
                uint64_t drops = g_drop_calls;
                ic_map_clear(&m, owned_drop, OWNED_CTX);
                CHECK(g_drop_calls == drops + ref.len);
                ref.len = 0;
                clears++;
            } else if (sub < 8) {
                ic_map_reserve(&m, rnd_below(50));
            } else {
                owned_verify(&m, &ref);
            }
        }
        CHECK(ic_map_len(&m) == ref.len);
        CHECK(g_live_keys == (long)ref.len && g_live_vals == (long)ref.len);
        if (op % 97 == 0 || ref.len < 6) owned_verify(&m, &ref);
    }
    owned_verify(&m, &ref);
    CHECK(replaced > 1000 && clones > 100 && eq_calls > 0);

    uint64_t drops = g_drop_calls;
    ic_map_free(&m, owned_drop, OWNED_CTX);
    CHECK(g_drop_calls == drops + ref.len);
    CHECK(g_live_keys == 0 && g_live_vals == 0); /* nothing leaked or dropped twice */
    free(ref.v);
    printf("     owned str -> box                   %6d ops, %" PRIu64 " replaced, %" PRIu64
           " clones, %" PRIu64 " clears\n",
           OPS, replaced, clones, clears);
}

/* Set<str> with owned elements: the protocol of Set.insert / Set.remove. */
static void test_owned_set(void) {
    ic_map s;
    uint64_t eq_calls = 0;
    ic_map_init(&s, sizeof(tstr), 0);
    for (uint32_t round = 0; round < 3; round++) {
        for (uint32_t id = 0; id < 500; id++) {
            tstr k = tstr_make(id);
            bool existed = ic_map_insert(&s, ic_hash_str(k.ptr, k.len), &k, NULL, tstr_eq, &eq_calls, NULL);
            CHECK(existed == (round > 0));
            if (existed) tstr_free(k);
        }
    }
    CHECK(ic_map_len(&s) == 500 && g_live_keys == 500);
    for (uint32_t id = 0; id < 500; id += 2) {
        char buf[48];
        tstr probe = {buf, id_text(buf, id)}, out;
        CHECK(ic_map_remove(&s, ic_hash_str(buf, probe.len), &probe, tstr_eq, &eq_calls, &out, NULL));
        tstr_free(out);
        CHECK(!ic_map_remove(&s, ic_hash_str(buf, probe.len), &probe, tstr_eq, &eq_calls, &out, NULL));
    }
    ic_map c;
    ic_map_clone(&c, &s, tstr_clone, NULL, OWNED_CTX);
    CHECK(ic_map_len(&c) == 250 && g_live_keys == 500);
    size_t cur = 0;
    void *k, *v;
    uint32_t id = 1;
    while (ic_map_next(&c, &cur, &k, &v)) {
        char buf[48];
        size_t len = id_text(buf, id);
        CHECK(v == k && ((tstr *)k)->len == len && memcmp(((tstr *)k)->ptr, buf, len) == 0);
        id += 2;
    }
    CHECK(id == 501);
    ic_map_free(&s, owned_set_drop, OWNED_CTX);
    ic_map_free(&c, owned_set_drop, OWNED_CTX);
    CHECK(g_live_keys == 0 && g_live_vals == 0);
}

/* ======================================================================== */
/* Map: directed tests                                                      */
/* ======================================================================== */

static bool u32_insert(ic_map *m, uint32_t k, uint32_t v) {
    return ic_map_insert(m, ic_hash_u64(k), &k, &v, NULL, NULL, NULL);
}

static uint32_t *u32_find(const ic_map *m, uint32_t k) {
    return ic_map_find(m, ic_hash_u64(k), &k, NULL, NULL);
}

static bool u32_remove(ic_map *m, uint32_t k) {
    return ic_map_remove(m, ic_hash_u64(k), &k, NULL, NULL, NULL, NULL);
}

/* The keys of m in iteration order must be exactly want[0..n). */
static void expect_keys(const ic_map *m, const uint32_t *want, size_t n) {
    size_t cur = 0, i = 0;
    void *k, *v;
    check_invariants(m);
    CHECK(ic_map_len(m) == n);
    while (ic_map_next(m, &cur, &k, &v)) {
        CHECK(i < n && *(uint32_t *)k == want[i]);
        i++;
    }
    CHECK(i == n);
}

static void test_order_after_removals(void) {
    enum { N = 1000 };
    ic_map m;
    uint32_t want[N + 8];
    size_t n = 0;
    ic_map_init(&m, sizeof(uint32_t), sizeof(uint32_t));
    for (uint32_t i = 0; i < N; i++) CHECK(!u32_insert(&m, i, i * 10));

    /* Removing every even key leaves the odd ones in their original order. */
    for (uint32_t i = 0; i < N; i += 2) CHECK(u32_remove(&m, i));
    for (uint32_t i = 1; i < N; i += 2) want[n++] = i;
    expect_keys(&m, want, n);

    /* Replacing a value does not move the key. */
    CHECK(u32_insert(&m, 501, 7));
    CHECK(u32_insert(&m, 1, 8));
    CHECK(u32_insert(&m, N - 1, 9));
    expect_keys(&m, want, n);
    CHECK(*u32_find(&m, 501) == 7 && *u32_find(&m, 1) == 8 && *u32_find(&m, N - 1) == 9);

    /* A removed key that is inserted again goes to the end. */
    CHECK(!u32_insert(&m, 4, 40));
    CHECK(!u32_insert(&m, 0, 0));
    want[n++] = 4;
    want[n++] = 0;
    expect_keys(&m, want, n);
    CHECK(u32_remove(&m, 501) && !u32_insert(&m, 501, 1));
    size_t at = 0;
    while (want[at] != 501) at++;
    memmove(&want[at], &want[at + 1], (n - at - 1) * sizeof want[0]);
    want[n - 1] = 501;
    expect_keys(&m, want, n);

    /* Remove from the front, the back and the middle until one is left. */
    size_t lo = 0, hi = n;
    while (hi - lo > 1) {
        CHECK(u32_remove(&m, want[lo]));
        lo++;
        if (hi - lo > 1) {
            CHECK(u32_remove(&m, want[hi - 1]));
            hi--;
        }
        if (hi - lo > 2) {
            size_t mid = lo + (hi - lo) / 2;
            CHECK(u32_remove(&m, want[mid]));
            memmove(&want[mid], &want[mid + 1], (hi - mid - 1) * sizeof want[0]);
            hi--;
        }
        expect_keys(&m, want + lo, hi - lo);
    }
    CHECK(u32_remove(&m, want[lo]));
    expect_keys(&m, want, 0);
    CHECK(m.used == 0); /* an emptied map starts over */

    /* Order of a fresh sequence after emptying. */
    for (uint32_t i = 0; i < 20; i++) {
        CHECK(!u32_insert(&m, 100 - i, i));
        want[i] = 100 - i;
    }
    expect_keys(&m, want, 20);
    ic_map_free(&m, NULL, NULL);
}

static void test_growth(void) {
    enum { N = 300000 };
    ic_map m;
    ic_map_init(&m, sizeof(uint64_t), sizeof(uint64_t));
    for (uint64_t i = 0; i < N; i++) {
        uint64_t k = i * UINT64_C(0x9E3779B97F4A7C15), v = i;
        CHECK(!ic_map_insert(&m, ic_hash_u64(k), &k, &v, u64_eq, NULL, NULL));
        if ((i & (i - 1)) == 0) check_invariants(&m);
    }
    CHECK(ic_map_len(&m) == N);
    check_invariants(&m);
    for (uint64_t i = 0; i < N; i++) {
        uint64_t k = i * UINT64_C(0x9E3779B97F4A7C15), absent = k + 1;
        uint64_t *v = ic_map_find(&m, ic_hash_u64(k), &k, u64_eq, NULL);
        CHECK(v != NULL && *v == i);
        CHECK(ic_map_find(&m, ic_hash_u64(absent), &absent, u64_eq, NULL) == NULL);
    }
    size_t cur = 0;
    void *kp, *vp;
    uint64_t n = 0;
    while (ic_map_next(&m, &cur, &kp, &vp)) {
        CHECK(*(uint64_t *)vp == n && *(uint64_t *)kp == n * UINT64_C(0x9E3779B97F4A7C15));
        n++;
    }
    CHECK(n == N);

    /* Remove two thirds, check the rest, then grow again. */
    for (uint64_t i = 0; i < N; i++) {
        if (i % 3 == 0) continue;
        uint64_t k = i * UINT64_C(0x9E3779B97F4A7C15), out;
        CHECK(ic_map_remove(&m, ic_hash_u64(k), &k, u64_eq, NULL, NULL, &out));
        CHECK(out == i);
    }
    check_invariants(&m);
    CHECK(ic_map_len(&m) == N / 3);
    cur = 0;
    n = 0;
    while (ic_map_next(&m, &cur, &kp, &vp)) {
        CHECK(*(uint64_t *)vp == n);
        n += 3;
    }
    CHECK(n == N);
    for (uint64_t i = N; i < 2 * N; i++) {
        uint64_t k = i * UINT64_C(0x9E3779B97F4A7C15), v = i;
        CHECK(!ic_map_insert(&m, ic_hash_u64(k), &k, &v, u64_eq, NULL, NULL));
    }
    check_invariants(&m);
    CHECK(ic_map_len(&m) == N / 3 + N);
    for (uint64_t i = 0; i < 2 * N; i++) {
        uint64_t k = i * UINT64_C(0x9E3779B97F4A7C15);
        uint64_t *v = ic_map_find(&m, ic_hash_u64(k), &k, u64_eq, NULL);
        CHECK((v != NULL) == (i >= N || i % 3 == 0));
        if (v) CHECK(*v == i);
    }
    ic_map_free(&m, NULL, NULL);
}

/* The equality callback only runs for keys with the same hash, so with
 * SipHash a lookup costs one comparison on a hit and none on a miss. */
static uint64_t g_counting_eq_calls;

static bool counting_u64_eq(const void *a, const void *b, void *ctx) {
    (void)ctx;
    g_counting_eq_calls++;
    return *(const uint64_t *)a == *(const uint64_t *)b;
}

static void test_eq_call_count(void) {
    enum { N = 20000 };
    ic_map m;
    ic_map_init(&m, sizeof(uint64_t), 0);
    g_counting_eq_calls = 0;
    for (uint64_t k = 0; k < N; k++) {
        CHECK(!ic_map_insert(&m, ic_hash_u64(k), &k, NULL, counting_u64_eq, NULL, NULL));
    }
    CHECK(g_counting_eq_calls == 0);
    for (uint64_t k = 0; k < N; k++) {
        CHECK(ic_map_find(&m, ic_hash_u64(k), &k, counting_u64_eq, NULL) != NULL);
    }
    CHECK(g_counting_eq_calls == N);
    for (uint64_t k = N; k < 2 * N; k++) {
        CHECK(ic_map_find(&m, ic_hash_u64(k), &k, counting_u64_eq, NULL) == NULL);
    }
    CHECK(g_counting_eq_calls == N);
    ic_map_free(&m, NULL, NULL);

    /* Hashes that agree in their low 32 bits (all the index cell keeps) but
     * differ above are still told apart without calling eq. */
    enum { M = 300 };
    ic_map_init(&m, sizeof(uint64_t), 0);
    g_counting_eq_calls = 0;
    for (uint64_t k = 0; k < M; k++) {
        CHECK(!ic_map_insert(&m, k << 32 | 5, &k, NULL, counting_u64_eq, NULL, NULL));
    }
    for (uint64_t k = M; k < 2 * M; k++) {
        CHECK(ic_map_find(&m, k << 32 | 5, &k, counting_u64_eq, NULL) == NULL);
    }
    CHECK(g_counting_eq_calls == 0);
    for (uint64_t k = 0; k < M; k++) {
        CHECK(ic_map_find(&m, k << 32 | 5, &k, counting_u64_eq, NULL) != NULL);
    }
    CHECK(g_counting_eq_calls == M);
    ic_map_free(&m, NULL, NULL);
}

static void test_set_mode(void) {
    ic_map s;
    ic_map_init(&s, sizeof(uint32_t), 0);
    CHECK(s.val_off == 0 && s.stride == 16);
    uint32_t want[64];
    for (uint32_t i = 0; i < 64; i++) {
        uint32_t k = i * i;
        want[i] = k;
        CHECK(!ic_map_insert(&s, ic_hash_u64(k), &k, NULL, NULL, NULL, NULL)); /* new */
        CHECK(ic_map_insert(&s, ic_hash_u64(k), &k, NULL, NULL, NULL, NULL));  /* present */
        void *f = ic_map_find(&s, ic_hash_u64(k), &k, NULL, NULL);
        CHECK(f != NULL && f == ic_map_find_key(&s, ic_hash_u64(k), &k, NULL, NULL));
        CHECK(*(uint32_t *)f == k);
        CHECK(ic_map_key_of(&s, f) == f && ic_map_val_of(&s, f) == f);
    }
    expect_keys(&s, want, 64);
    uint32_t absent = 5, out = 0;
    CHECK(ic_map_find(&s, ic_hash_u64(absent), &absent, NULL, NULL) == NULL);
    CHECK(!ic_map_remove(&s, ic_hash_u64(absent), &absent, NULL, NULL, &out, NULL));
    uint32_t nine = 9;
    CHECK(ic_map_remove(&s, ic_hash_u64(nine), &nine, NULL, NULL, &out, NULL));
    CHECK(out == 9);
    memmove(&want[3], &want[4], 60 * sizeof want[0]);
    expect_keys(&s, want, 63);
    bool existed = true;
    void *e = ic_map_entry(&s, ic_hash_u64(nine), &nine, NULL, NULL, &existed);
    CHECK(!existed && *(uint32_t *)e == 9);
    CHECK(ic_map_entry(&s, ic_hash_u64(nine), &nine, NULL, NULL, NULL) == e);
    want[63] = 9;
    expect_keys(&s, want, 64);
    ic_map_free(&s, NULL, NULL);
}

/* Unit keys (key_size 0): at most one entry. */
static void test_zero_size_keys(void) {
    ic_map m;
    uint32_t v = 1, old = 0;
    ic_map_init(&m, 0, sizeof(uint32_t));
    CHECK(ic_map_find(&m, 0, NULL, NULL, NULL) == NULL);
    CHECK(!ic_map_insert(&m, 0, NULL, &v, NULL, NULL, &old));
    v = 2;
    CHECK(ic_map_insert(&m, 0, NULL, &v, NULL, NULL, &old) && old == 1);
    CHECK(ic_map_len(&m) == 1 && *(uint32_t *)ic_map_find(&m, 0, NULL, NULL, NULL) == 2);
    size_t cur = 0;
    void *k, *vp;
    CHECK(ic_map_next(&m, &cur, &k, &vp) && *(uint32_t *)vp == 2);
    CHECK(!ic_map_next(&m, &cur, &k, &vp));
    ic_map c;
    ic_map_clone(&c, &m, NULL, NULL, NULL);
    CHECK(ic_map_len(&c) == 1 && *(uint32_t *)ic_map_find(&c, 0, NULL, NULL, NULL) == 2);
    ic_map_free(&c, NULL, NULL);
    CHECK(ic_map_remove(&m, 0, NULL, NULL, NULL, NULL, &old) && old == 2);
    CHECK(ic_map_is_empty(&m));
    ic_map_free(&m, NULL, NULL);

    ic_map unit_set;
    ic_map_init(&unit_set, 0, 0);
    CHECK(!ic_map_insert(&unit_set, 0, NULL, NULL, NULL, NULL, NULL));
    CHECK(ic_map_insert(&unit_set, 0, NULL, NULL, NULL, NULL, NULL));
    CHECK(ic_map_len(&unit_set) == 1 && ic_map_find(&unit_set, 0, NULL, NULL, NULL) != NULL);
    CHECK(ic_map_remove(&unit_set, 0, NULL, NULL, NULL, NULL, NULL));
    CHECK(!ic_map_remove(&unit_set, 0, NULL, NULL, NULL, NULL, NULL));
    ic_map_free(&unit_set, NULL, NULL);
}

/* Returned pointers can be used as the real C types (UBSan checks the
 * alignment of every typed access here). */
typedef struct {
    long double big;
    char tag;
} wide_key;

typedef struct {
    char c;
    double d;
    short s;
} mixed_val;

static bool wide_eq(const void *a, const void *b, void *ctx) {
    const wide_key *x = a, *y = b;
    (void)ctx;
    return x->big == y->big && x->tag == y->tag;
}

static uint64_t wide_hash(const wide_key *k) {
    ic_hasher h;
    ic_hasher_init(&h);
    ic_hasher_write_u64(&h, (uint64_t)(int64_t)k->big);
    ic_hasher_write_u8(&h, (uint8_t)k->tag);
    return ic_hasher_finish(&h);
}

static void test_typed_access(void) {
    ic_map m;
    ic_map_init(&m, sizeof(wide_key), sizeof(mixed_val));
    for (int i = 0; i < 200; i++) {
        wide_key k;
        memset(&k, 0, sizeof k);
        k.big = (long double)i * 3;
        k.tag = (char)('a' + i % 26);
        bool existed;
        mixed_val *v = ic_map_entry(&m, wide_hash(&k), &k, wide_eq, NULL, &existed);
        CHECK(!existed);
        CHECK((uintptr_t)v % _Alignof(mixed_val) == 0);
        v->c = (char)i;
        v->d = i * 0.5;
        v->s = (short)-i;
    }
    size_t cur = 0;
    void *kp, *vp;
    int i = 0;
    while (ic_map_next(&m, &cur, &kp, &vp)) {
        const wide_key *k = kp;
        mixed_val *v = vp;
        CHECK((uintptr_t)kp % _Alignof(wide_key) == 0);
        CHECK(k->big == (long double)i * 3 && k->tag == (char)('a' + i % 26));
        CHECK(v->c == (char)i && v->d == i * 0.5 && v->s == (short)-i);
        v->d += 1.0; /* values are mutable in place during iteration */
        i++;
    }
    CHECK(i == 200);
    wide_key probe;
    memset(&probe, 0, sizeof probe);
    probe.big = 30;
    probe.tag = 'k';
    mixed_val *v = ic_map_find(&m, wide_hash(&probe), &probe, wide_eq, NULL);
    CHECK(v != NULL && v->d == 6.0 && v->s == -10);
    ic_map_free(&m, NULL, NULL);

    /* Explicit alignment 1 packs a 3-byte key and a 5-byte value tightly. */
    ic_map packed;
    ic_map_init_aligned(&packed, 3, 1, 5, 1);
    CHECK(packed.key_off == 8 && packed.val_off == 3 && packed.stride == 16);
    ic_map_free(&packed, NULL, NULL);
    /* The implied alignment of a size is its largest power-of-two factor. */
    ic_map implied;
    ic_map_init(&implied, 12, 2);
    CHECK(implied.key_off == 8 && implied.val_off == 12 && implied.stride == 24);
    ic_map_init(&implied, 16, 16);
    CHECK(implied.key_off == 16 && implied.val_off == 16 && implied.stride == 48);
}

static void test_reserve(void) {
    ic_map m;
    ic_map_init(&m, sizeof(uint32_t), sizeof(uint32_t));
    ic_map_reserve(&m, 0);
    CHECK(m.entries == NULL); /* nothing to reserve, nothing allocated */

    ic_map_reserve(&m, 1000);
    unsigned char *base = m.entries;
    uint64_t *index = m.index;
    CHECK(base != NULL && m.cap >= 1000);
    CHECK(!u32_insert(&m, 0, 0));
    uint32_t *first = u32_find(&m, 0);
    for (uint32_t i = 1; i < 1000; i++) CHECK(!u32_insert(&m, i, i));
    CHECK(m.entries == base && m.index == index);
    CHECK(u32_find(&m, 0) == first && *first == 0); /* pointers stayed valid */

    /* Reserving what is already free changes nothing. */
    size_t cap = m.cap;
    ic_map_reserve(&m, cap - m.used);
    CHECK(m.cap == cap && m.entries == base);

    /* With removed slots around, reserve still guarantees the room. */
    for (uint32_t i = 0; i < 1000; i += 3) CHECK(u32_remove(&m, i));
    ic_map_reserve(&m, 700);
    CHECK(m.cap - m.used >= 700);
    base = m.entries;
    for (uint32_t i = 5000; i < 5700; i++) CHECK(!u32_insert(&m, i, i));
    CHECK(m.entries == base);
    check_invariants(&m);
    for (uint32_t i = 0; i < 1000; i++) CHECK((u32_find(&m, i) != NULL) == (i % 3 != 0));
    for (uint32_t i = 5000; i < 5700; i++) CHECK(*u32_find(&m, i) == i);
    ic_map_free(&m, NULL, NULL);
}

/* Queue and stack usage must stay O(1) per operation and bounded in memory;
 * a quadratic implementation would not finish these loops in reasonable
 * time. */
static void test_fifo_lifo(void) {
    enum { LIVE = 20000, ROUNDS = 400000 };
    ic_map m;
    ic_map_init(&m, sizeof(uint32_t), sizeof(uint32_t));
    uint32_t next = 0, oldest = 0;
    for (; next < LIVE; next++) CHECK(!u32_insert(&m, next, next));
    for (int i = 0; i < ROUNDS; i++) {
        size_t cur = 0;
        void *k, *v;
        CHECK(ic_map_next(&m, &cur, &k, &v)); /* the oldest entry */
        CHECK(*(uint32_t *)k == oldest && *(uint32_t *)v == oldest);
        CHECK(u32_remove(&m, oldest));
        oldest++;
        CHECK(!u32_insert(&m, next, next));
        next++;
    }
    CHECK(ic_map_len(&m) == LIVE);
    CHECK(m.cap <= 4 * LIVE); /* slots of removed entries are recycled */
    check_invariants(&m);
    uint32_t want = oldest;
    size_t cur = 0;
    void *k, *v;
    while (ic_map_next(&m, &cur, &k, &v)) CHECK(*(uint32_t *)k == want++);
    CHECK(want == next);

    /* Stack: push and pop at the back never accumulates removed slots. */
    size_t cap = m.cap;
    for (int i = 0; i < ROUNDS; i++) {
        CHECK(u32_remove(&m, next - 1));
        CHECK(!u32_insert(&m, next - 1, 0));
        if (i % 1000 == 0) {
            CHECK(!u32_insert(&m, next, 0));
            CHECK(u32_remove(&m, next));
        }
    }
    CHECK(m.cap == cap && m.used - m.len <= LIVE);
    ic_map_free(&m, NULL, NULL);

    /* A sliding window much smaller than the map's history. */
    ic_map w;
    ic_map_init(&w, sizeof(uint32_t), sizeof(uint32_t));
    for (uint32_t i = 0; i < 300000; i++) {
        CHECK(!u32_insert(&w, i, i));
        if (i >= 10) CHECK(u32_remove(&w, i - 10));
    }
    CHECK(ic_map_len(&w) == 10 && w.cap <= 64);
    ic_map_free(&w, NULL, NULL);
}

/* Replacing entries (remove one, insert another) must cost O(1) amortised
 * and bounded memory.  At exactly full capacity the next insertion grows the
 * map geometrically rather than squeezing out the single removed slot; when
 * removed slots make up a good part of the array they are reclaimed in place
 * and the capacity stops growing. */
static void test_churn_capacity(void) {
    ic_map m;
    ic_map_init(&m, sizeof(uint32_t), sizeof(uint32_t));
    uint32_t next = 0;
    while (next < 1000 || m.used < m.cap) {
        CHECK(!u32_insert(&m, next, next));
        next++;
    }
    size_t full = m.cap;
    CHECK(ic_map_len(&m) == full);

    CHECK(u32_remove(&m, 500)); /* one removed slot in a full map */
    CHECK(!u32_insert(&m, next, next));
    next++;
    size_t grown = m.cap;
    CHECK(grown >= 2 * full - 2);

    /* Fill to 70% of the new capacity, then replace entries for a long time. */
    while (ic_map_len(&m) < grown * 7 / 10) {
        CHECK(!u32_insert(&m, next, next));
        next++;
    }
    size_t n = 0;
    uint32_t *live = xmalloc(ic_map_len(&m) * sizeof *live);
    for (uint32_t k = 0; k < next; k++) {
        if (k != 500) live[n++] = k;
    }
    CHECK(n == ic_map_len(&m) && m.cap == grown);
    for (size_t step = 0; step < 30 * grown; step++) {
        uint32_t at = rnd_below((uint32_t)n);
        CHECK(u32_remove(&m, live[at]));
        CHECK(!u32_insert(&m, next, next));
        live[at] = next++;
        CHECK(m.cap == grown);
    }
    check_invariants(&m);
    CHECK(ic_map_len(&m) == n);
    for (size_t i = 0; i < n; i++) CHECK(*u32_find(&m, live[i]) == live[i]);
    free(live);
    ic_map_free(&m, NULL, NULL);
}

static void test_clear_and_clone_edges(void) {
    ic_map m, c;
    ic_map_init(&m, sizeof(uint32_t), sizeof(uint32_t));

    /* Empty maps: iteration, lookup, removal, clear, clone, free. */
    size_t cur = 0;
    void *k, *v;
    uint32_t probe = 1;
    CHECK(!ic_map_next(&m, &cur, &k, &v) && cur == 0);
    CHECK(u32_find(&m, probe) == NULL && !u32_remove(&m, probe));
    ic_map_clear(&m, NULL, NULL);
    ic_map_clone(&c, &m, NULL, NULL, NULL);
    CHECK(ic_map_is_empty(&c) && c.entries == NULL);
    CHECK(!u32_insert(&c, 3, 4) && *u32_find(&c, 3) == 4); /* same layout as m */
    ic_map_free(&c, NULL, NULL);

    /* Clearing a big table that holds few entries empties the index. */
    for (uint32_t i = 0; i < 12000; i++) CHECK(!u32_insert(&m, i, i));
    for (uint32_t i = 0; i < 12000; i++) {
        if (i % 3000 != 7) CHECK(u32_remove(&m, i));
    }
    CHECK(ic_map_len(&m) == 4 && m.index != NULL);
    size_t cap = m.cap;
    ic_map_clear(&m, NULL, NULL);
    CHECK(m.cap == cap && ic_map_is_empty(&m));
    for (size_t i = 0; i <= m.index_mask; i++) CHECK(m.index[i] == 0);
    check_invariants(&m);
    /* ...and so does clearing a full one. */
    for (uint32_t i = 0; i < 12000; i++) CHECK(!u32_insert(&m, i, i + 1));
    ic_map_clear(&m, NULL, NULL);
    for (size_t i = 0; i <= m.index_mask; i++) CHECK(m.index[i] == 0);
    for (uint32_t i = 0; i < 100; i++) CHECK(u32_find(&m, i) == NULL);
    for (uint32_t i = 0; i < 100; i++) CHECK(!u32_insert(&m, i, i + 2));
    for (uint32_t i = 0; i < 100; i++) CHECK(*u32_find(&m, i) == i + 2);
    check_invariants(&m);

    /* A clone of a map with removed slots is compact, equal and independent. */
    for (uint32_t i = 0; i < 100; i += 2) CHECK(u32_remove(&m, i));
    ic_map_clone(&c, &m, NULL, NULL, NULL);
    CHECK(ic_map_len(&c) == 50 && c.used == 50 && c.cap < m.cap);
    *u32_find(&c, 1) = 1000;
    CHECK(u32_remove(&c, 3) && !u32_insert(&c, 7777, 1));
    CHECK(*u32_find(&m, 1) == 3 && u32_find(&m, 3) != NULL && u32_find(&m, 7777) == NULL);
    check_invariants(&c);
    ic_map_free(&c, NULL, NULL);
    ic_map_free(&m, NULL, NULL);
}

/* ======================================================================== */

static void run(const char *name, void (*fn)(void)) {
    fn();
    printf("ok   %s\n", name);
    fflush(stdout);
}

/* ------------------------------------------------------------------------ */
/* String-key maps (ic_map_init_str) and the specialised inline lookups       */
/* ------------------------------------------------------------------------ */

enum { SK_IDS = 700, SK_OPS = 60000 };

/* Text number id: lengths 0..24 around the 8 bytes kept in the slot, many texts that share
 * their first 8 bytes or differ only in length, and zero bytes. */
static size_t sk_text(char *buf, uint32_t id) {
    uint32_t n = id / 7;
    switch (id % 7) {
    case 0: return (size_t)sprintf(buf, "%u", n);                    /* 1..3 bytes */
    case 1: return (size_t)sprintf(buf, "abcd%03u", n % 1000);       /* 7 */
    case 2: return (size_t)sprintf(buf, "abcde%03u", n % 1000);      /* 8 */
    case 3: return (size_t)sprintf(buf, "abcdefgh%u", n);            /* 9.., one common head */
    case 4: return (size_t)sprintf(buf, "abcdefghijklmnop%u", n);    /* 17.. */
    case 5: memset(buf, 0, 24); return n % 25;                       /* only zero bytes: 0..24 long */
    default: memcpy(buf, "z\0\0\0", 4); return 4 + (size_t)sprintf(buf + 4, "%u", n);
    }
}

static tstr sk_make(uint32_t id) { /* exactly len bytes, so that the sanitizer sees any overread */
    char buf[48];
    tstr s;
    s.len = sk_text(buf, id);
    s.ptr = malloc(s.len);
    CHECK(s.ptr != NULL || s.len == 0);
    if (s.len) memcpy(s.ptr, buf, s.len);
    return s;
}

static bool sk_eq(const void *a, const void *b, void *ctx) {
    const tstr *x = a, *y = b;
    (void)ctx;
    return x->len == y->len && (x->len == 0 || memcmp(x->ptr, y->ptr, x->len) == 0);
}

static void sk_drop(void *k, void *v, void *ctx) {
    (void)v; (void)ctx;
    free(((tstr *)k)->ptr);
}

static void sk_clone(void *dst, const void *src, void *ctx) {
    const tstr *s = src;
    tstr d = {malloc(s->len), s->len};
    (void)ctx;
    if (s->len) memcpy(d.ptr, s->ptr, s->len);
    memcpy(dst, &d, sizeof d);
}

typedef struct { bool in; uint64_t val, seq; } sk_ref;

static void sk_verify(const ic_map *m, const sk_ref *ref) {
    check_invariants(m);
    size_t cur = 0, n = 0, expect = 0;
    uint64_t last = 0;
    void *k, *v;
    for (uint32_t id = 0; id < SK_IDS; id++) expect += ref[id].in;
    CHECK(ic_map_len(m) == expect);
    while (ic_map_next(m, &cur, &k, &v)) {
        uint64_t pair[2]; /* id, version */
        memcpy(pair, v, sizeof pair);
        CHECK(pair[0] < SK_IDS && ref[pair[0]].in && ref[pair[0]].val == pair[1]);
        CHECK(ref[pair[0]].seq > last); /* insertion order */
        last = ref[pair[0]].seq;
        char buf[48];
        size_t len = sk_text(buf, (uint32_t)pair[0]);
        const tstr *ks = k;
        CHECK(ks->len == len && (len == 0 || memcmp(ks->ptr, buf, len) == 0));
        uint64_t head, tag;
        memcpy(&head, (unsigned char *)k - 8, 8);
        memcpy(&tag, (unsigned char *)k - 16, 8);
        CHECK(head == ic_priv_head8((const unsigned char *)buf, len) && tag != 0);
        n++;
    }
    CHECK(n == expect);
}

/* mask: which bits of the hash are kept. 0 makes every key collide. */
static void sk_differential(uint64_t mask, uint32_t ids, uint32_t ops) {
    ic_map m;
    static sk_ref ref[SK_IDS];
    uint32_t canon[SK_IDS]; /* the zero-byte texts repeat: the first id with the same text */
    memset(ref, 0, sizeof ref);
    for (uint32_t i = 0; i < SK_IDS; i++) {
        char a[48], b[48];
        size_t la = sk_text(a, i);
        canon[i] = i;
        for (uint32_t j = 0; j < i; j++) {
            if (sk_text(b, j) == la && memcmp(a, b, la) == 0) { canon[i] = j; break; }
        }
    }
    ic_map_init_str(&m, sizeof(tstr), 2 * sizeof(uint64_t));
    CHECK(m.key_off == 16 && m.str_keys);
    uint64_t seq = 0;
    for (uint32_t op = 0; op < ops; op++) {
        /* phases: mostly inserting, then mostly removing */
        bool growing = (op / 4000) % 2 == 0;
        uint32_t id = canon[rnd_below(ids)], what = rnd_below(10);
        tstr k = sk_make(id);
        uint64_t h = ic_hash_bytes_inline(k.ptr, k.len) & mask;
        CHECK((ic_hash_bytes(k.ptr, k.len) & mask) == h);
        if (what < (growing ? 6u : 2u)) {
            bool existed;
            uint64_t *v = op % 2 ? ic_map_entry_inline(&m, h, &k, sk_eq, sizeof(tstr), 16, true, &existed)
                                 : ic_map_entry(&m, h, &k, sk_eq, NULL, &existed);
            CHECK(existed == ref[id].in);
            v[0] = id;
            v[1] = op;
            if (existed) {
                free(k.ptr);
            } else {
                tstr *stored = ic_map_key_of(&m, v); /* replaced by a copy, as `update` does */
                sk_clone(stored, &k, NULL);
                free(k.ptr);
                ref[id].seq = ++seq;
            }
            ref[id].in = true;
            ref[id].val = op;
        } else if (what < 8) {
            tstr rk;
            uint64_t rv[2];
            bool had = ic_map_remove(&m, h, &k, sk_eq, NULL, &rk, rv);
            CHECK(had == ref[id].in);
            if (had) {
                CHECK(sk_eq(&rk, &k, NULL) && rv[0] == id && rv[1] == ref[id].val);
                free(rk.ptr);
            }
            ref[id].in = false;
            free(k.ptr);
        } else {
            uint64_t *a = ic_map_find_inline(&m, h, &k, sk_eq, sizeof(tstr), 16, true);
            CHECK(a == ic_map_find(&m, h, &k, sk_eq, NULL));
            CHECK((a != NULL) == ref[id].in);
            if (a) CHECK(a[0] == id && a[1] == ref[id].val);
            free(k.ptr);
        }
        if (op % 1999 == 0) sk_verify(&m, ref);
    }
    sk_verify(&m, ref);
    ic_map copy;
    ic_map_clone(&copy, &m, sk_clone, NULL, NULL);
    sk_verify(&copy, ref);
    for (uint32_t i = 0; i < ids; i++) {
        tstr k = sk_make(canon[i]);
        uint64_t h = ic_hash_bytes(k.ptr, k.len) & mask;
        CHECK((ic_map_find_inline(&copy, h, &k, sk_eq, sizeof(tstr), 16, true) != NULL) == ref[canon[i]].in);
        free(k.ptr);
    }
    ic_map_free(&copy, sk_drop, NULL);
    ic_map_clear(&m, sk_drop, NULL);
    CHECK(ic_map_len(&m) == 0);
    tstr k = sk_make(3);
    CHECK(ic_map_find_inline(&m, 0, &k, sk_eq, sizeof(tstr), 16, true) == NULL);
    free(k.ptr);
    ic_map_free(&m, sk_drop, NULL);
}

static void test_str_keys(void) {
    sk_differential(UINT64_MAX, SK_IDS, SK_OPS);       /* real hashes */
    sk_differential(UINT64_C(0xF), SK_IDS, SK_OPS / 4); /* 16 hash values */
    sk_differential(0, 200, SK_OPS / 6);               /* every key collides */
    sk_differential(UINT64_MAX, 6, SK_OPS / 4);        /* small maps, without an index */
    ic_map s; /* a set */
    ic_map_init_str(&s, sizeof(tstr), 0);
    for (uint32_t i = 0; i < 60; i += 2) {
        tstr k = sk_make(i * 7 + 3);
        bool existed;
        ic_map_entry_inline(&s, ic_hash_bytes(k.ptr, k.len), &k, sk_eq, sizeof(tstr), 0, true, &existed);
        CHECK(!existed);
    }
    for (uint32_t i = 0; i < 60; i++) {
        tstr k = sk_make(i * 7 + 3);
        CHECK((ic_map_find_inline(&s, ic_hash_bytes(k.ptr, k.len), &k, sk_eq, sizeof(tstr), 0, true) != NULL) == (i % 2 == 0));
        free(k.ptr);
    }
    ic_map_free(&s, sk_drop, NULL);
}

static bool u64_key_eq(const void *a, const void *b, void *ctx) {
    (void)ctx;
    return memcmp(a, b, 8) == 0;
}

/* The inline lookups for keys that are not strings agree with the shared ones. */
static void test_inline_lookup(void) {
    for (uint64_t mask = 0;; mask = mask ? UINT64_MAX : 3) {
        ic_map m;
        ic_map_init(&m, 8, 4);
        for (uint32_t op = 0; op < 20000; op++) {
            uint64_t k = rnd_below(mask == UINT64_MAX ? 3000 : 60), h = ic_hash_u64(k) & mask;
            uint32_t *a = ic_map_find_inline(&m, h, &k, u64_key_eq, 8, 4, false);
            CHECK(a == ic_map_find(&m, h, &k, u64_key_eq, NULL));
            CHECK(!a || *a == (uint32_t)k * 3);
            if (rnd_below(3)) {
                bool existed;
                uint32_t *v = ic_map_entry_inline(&m, h, &k, u64_key_eq, 8, 4, false, &existed);
                CHECK(existed == (a != NULL));
                *v = (uint32_t)k * 3;
            } else {
                CHECK(ic_map_remove(&m, h, &k, u64_key_eq, NULL, NULL, NULL) == (a != NULL));
            }
        }
        check_invariants(&m);
        ic_map_free(&m, NULL, NULL);
        if (mask == UINT64_MAX) break;
    }
}

int main(int argc, char **argv) {
    if (argc > 1 && strcmp(argv[1], "--print-hash") == 0) {
        printf("%016" PRIx64 "\n", ic_hash_u64(PROBE_VALUE));
        return 0;
    }
    /* Usage: test_ic_map [--threads] [SEED]
     *   --threads  only the tests that involve threads and the process key
     *              (the part that is interesting under -fsanitize=thread)
     *   SEED       seed of the PRNG driving the randomised tests */
    bool threads_only = argc > 1 && strcmp(argv[1], "--threads") == 0;
    if (!threads_only && argc > 1) g_rng = strtoull(argv[1], NULL, 0) | 1;

    run("threads: process key and per-thread maps", test_threads); /* first */
    test_process_key(argv[0]);
    printf("ok   process key\n");
    if (threads_only) {
        printf("all ic_map thread tests passed\n");
        return 0;
    }
    run("default panic", test_default_panic);
    run("siphash: reference vectors", test_siphash_vectors);
    run("siphash: streaming equals reference", test_siphash_streaming);
    run("hasher semantics", test_hasher_semantics);
    run("siphash: avalanche and key sensitivity", test_siphash_avalanche);
    run("siphash: distribution of low bits", test_siphash_distribution);
    run("map: order after removals", test_order_after_removals);
    run("map: set mode", test_set_mode);
    run("map: zero-size keys", test_zero_size_keys);
    run("map: typed access and layout", test_typed_access);
    run("map: reserve", test_reserve);
    run("map: clear and clone edge cases", test_clear_and_clone_edges);
    run("map: equality callback call count", test_eq_call_count);
    run("map: growth", test_growth);
    run("map: fifo / lifo / sliding window", test_fifo_lifo);
    run("map: churn at full capacity", test_churn_capacity);
    run("map: differential, plain keys and values", test_pod_differential);
    run("map: differential, owned keys and values", test_owned_differential);
    run("map: owned set", test_owned_set);
    run("map: string keys", test_str_keys);
    run("map: inline lookups", test_inline_lookup);
    printf("all ic_map tests passed\n");
    return 0;
}
