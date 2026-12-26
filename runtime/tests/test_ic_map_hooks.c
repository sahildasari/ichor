/*
 * test_ic_map_hooks.c — tests of ic_map.c's build-time hooks and of code that
 * is only reachable from inside the translation unit: this file overrides
 * IC_MALLOC / IC_REALLOC / IC_FREE / IC_PANIC and then includes ic_map.c
 * itself (so it must NOT be linked with ic_map.c).  It checks that
 *   - every allocation goes through the hooks and is released,
 *   - allocation failure at any point is reported as a panic "out of memory",
 *   - misuse is reported through IC_PANIC with the documented messages,
 *   - the fallback sources of the process key work.
 * Build and run: see runtime/tests/README.md.
 */
#define _POSIX_C_SOURCE 200809L

#include <setjmp.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define CHECK(cond)                                                           \
    do {                                                                      \
        if (!(cond)) {                                                        \
            fprintf(stderr, "%s:%d: CHECK failed: %s\n", __FILE__, __LINE__,  \
                    #cond);                                                   \
            exit(1);                                                          \
        }                                                                     \
    } while (0)

/* ---- tracking allocator ------------------------------------------------ */

enum { MAX_LIVE = 64 };
static void *g_live[MAX_LIVE];
static size_t g_nlive;
static unsigned long g_alloc_calls, g_free_calls;
static long g_fail_countdown = -1; /* >= 0: the (n+1)-th allocation fails */

static int should_fail(void) {
    if (g_fail_countdown < 0) return 0;
    return g_fail_countdown-- == 0;
}

static void track(void *p) {
    CHECK(g_nlive < MAX_LIVE);
    g_live[g_nlive++] = p;
}

static void untrack(void *p) {
    for (size_t i = 0; i < g_nlive; i++) {
        if (g_live[i] == p) {
            g_live[i] = g_live[--g_nlive];
            return;
        }
    }
    CHECK(!"freeing a pointer that did not come from the hooks");
}

static void *t_malloc(size_t n) {
    g_alloc_calls++;
    CHECK(n > 0);
    if (should_fail()) return NULL;
    void *p = malloc(n);
    CHECK(p != NULL);
    track(p);
    return p;
}

static void *t_realloc(void *old, size_t n) {
    g_alloc_calls++;
    CHECK(old != NULL && n > 0);
    if (should_fail()) return NULL; /* like realloc: the old block survives */
    untrack(old);
    void *p = realloc(old, n);
    CHECK(p != NULL);
    track(p);
    return p;
}

static void t_free(void *p) {
    g_free_calls++;
    CHECK(p != NULL); /* documented: never called with NULL */
    untrack(p);
    free(p);
}

static void release_leftovers(void) {
    while (g_nlive) free(g_live[--g_nlive]);
}

/* ---- panic hook -------------------------------------------------------- */

static jmp_buf g_panic_jmp;
static const char *g_panic_msg;

static void t_panic(const char *msg) {
    g_panic_msg = msg;
    longjmp(g_panic_jmp, 1);
}

#define IC_MALLOC(size) t_malloc(size)
#define IC_REALLOC(ptr, size) t_realloc((ptr), (size))
#define IC_FREE(ptr) t_free(ptr)
#define IC_PANIC(msg) t_panic(msg)

#include "../ic_map.c"

/* Runs `stmt`, which must panic with exactly `msg`. */
#define EXPECT_PANIC(stmt, msg)                                               \
    do {                                                                      \
        g_panic_msg = NULL;                                                   \
        if (setjmp(g_panic_jmp) == 0) {                                       \
            stmt;                                                             \
            CHECK(!"expected a panic");                                       \
        }                                                                     \
        CHECK(g_panic_msg != NULL && strcmp(g_panic_msg, (msg)) == 0);        \
    } while (0)

/* ---- workload ---------------------------------------------------------- */

/* Inserts, removes, reserve, clone and clear: touches every allocation site.
 * Returns a checksum of the surviving entries. */
static uint64_t workload(ic_map *m, ic_map *copy) {
    ic_map_init(m, sizeof(uint64_t), sizeof(uint32_t));
    for (uint64_t k = 0; k < 600; k++) {
        uint32_t v = (uint32_t)k * 2;
        CHECK(!ic_map_insert(m, ic_hash_u64(k), &k, &v, NULL, NULL, NULL));
    }
    for (uint64_t k = 0; k < 600; k += 2) {
        CHECK(ic_map_remove(m, ic_hash_u64(k), &k, NULL, NULL, NULL, NULL));
    }
    ic_map_reserve(m, 2000);
    ic_map_clone(copy, m, NULL, NULL, NULL);
    ic_map_clear(m, NULL, NULL);
    for (uint64_t k = 1000; k < 1010; k++) {
        uint32_t v = 1;
        CHECK(!ic_map_insert(m, ic_hash_u64(k), &k, &v, NULL, NULL, NULL));
    }
    uint64_t sum = 0;
    size_t cur = 0;
    void *k, *v;
    while (ic_map_next(copy, &cur, &k, &v)) sum += *(uint64_t *)k * 1000 + *(uint32_t *)v;
    cur = 0;
    while (ic_map_next(m, &cur, &k, &v)) sum += *(uint64_t *)k;
    return sum;
}

static void test_hooks_see_everything(void) {
    ic_map m, copy;
    g_alloc_calls = g_free_calls = 0;
    uint64_t sum = workload(&m, &copy);
    uint64_t want = 0;
    for (uint64_t k = 1; k < 600; k += 2) want += k * 1000 + k * 2;
    for (uint64_t k = 1000; k < 1010; k++) want += k;
    CHECK(sum == want);
    CHECK(g_alloc_calls >= 6);
    CHECK(g_nlive == 4); /* two maps, each with a slot array and an index */
    ic_map_free(&m, NULL, NULL);
    ic_map_free(&copy, NULL, NULL);
    CHECK(g_nlive == 0 && g_free_calls >= 4);
    unsigned long frees = g_free_calls;
    ic_map_free(&m, NULL, NULL); /* a second free releases nothing */
    CHECK(g_free_calls == frees);
}

/* One run of the workload in which allocation number `fail_at` fails.
 * Returns 1 if the workload finished (it made fewer allocations). */
static int run_with_failure(long fail_at) {
    static ic_map m, copy; /* static: not clobbered by longjmp */
    g_panic_msg = NULL;
    g_fail_countdown = fail_at;
    if (setjmp(g_panic_jmp) != 0) {
        g_fail_countdown = -1;
        CHECK(g_panic_msg != NULL && strcmp(g_panic_msg, "out of memory") == 0);
        release_leftovers(); /* the maps are abandoned mid-operation */
        return 0;
    }
    (void)workload(&m, &copy);
    g_fail_countdown = -1;
    CHECK(g_panic_msg == NULL);
    ic_map_free(&m, NULL, NULL);
    ic_map_free(&copy, NULL, NULL);
    CHECK(g_nlive == 0);
    return 1;
}

static void test_out_of_memory(void) {
    long fail_at = 0;
    while (!run_with_failure(fail_at)) fail_at++;
    CHECK(fail_at >= 6); /* every allocation site was made to fail once */
}

static void test_misuse_panics(void) {
    ic_map m;
    unsigned long allocs = g_alloc_calls;

    EXPECT_PANIC(ic_map_init_aligned(&m, 8, 3, 0, 1), "ic_map_init: invalid alignment");
    EXPECT_PANIC(ic_map_init_aligned(&m, 8, 0, 0, 1), "ic_map_init: invalid alignment");
    EXPECT_PANIC(ic_map_init_aligned(&m, 8, 8, 4, 0), "ic_map_init: invalid alignment");
    EXPECT_PANIC(ic_map_init_aligned(&m, 6, 4, 0, 1), "ic_map_init: invalid alignment");
    EXPECT_PANIC(ic_map_init_aligned(&m, 8, 8, 6, 4), "ic_map_init: invalid alignment");
    EXPECT_PANIC(ic_map_init_aligned(&m, 64, 2 * _Alignof(max_align_t), 0, 1),
                 "ic_map_init: invalid alignment");
    EXPECT_PANIC(ic_map_init(&m, SIZE_MAX / 2, 0), "map capacity overflow");
    EXPECT_PANIC(ic_map_init(&m, 8, (SIZE_MAX / 4 + 1) & ~(size_t)15), "map capacity overflow");

    /* More entries than the index can address. */
    ic_map_init(&m, 8, 8);
    EXPECT_PANIC(ic_map_reserve(&m, SIZE_MAX), "map too large");
    EXPECT_PANIC(ic_map_reserve(&m, (size_t)2863311531u), "map too large");

    /* A slot array whose byte size does not fit in size_t. */
    ic_map_init(&m, (SIZE_MAX / 4) & ~(size_t)15, 0);
    EXPECT_PANIC(ic_map_reserve(&m, 1), "map capacity overflow");
    EXPECT_PANIC(ic_map_entry(&m, 1, &m, NULL, NULL, NULL), "map capacity overflow");
#if SIZE_MAX > 0xFFFFFFFFu
    ic_map_init(&m, (size_t)1 << 34, 0);
    EXPECT_PANIC(ic_map_reserve(&m, (size_t)1 << 31), "map capacity overflow");
#endif

    CHECK(g_alloc_calls == allocs && g_nlive == 0); /* all rejected before allocating */
}

/* The key sources behind ic_hasher_init: whichever is used, successive
 * requests give different, non-trivial keys. */
static void test_key_sources(void) {
    unsigned char a[16], b[16], zero[16] = {0};
    if (icm_key_from_getrandom(a, sizeof a)) {
        CHECK(icm_key_from_getrandom(b, sizeof b));
        CHECK(memcmp(a, b, 16) != 0 && memcmp(a, zero, 16) != 0);
    } else {
        printf("     (getrandom unavailable here)\n");
    }
    if (icm_key_from_urandom(a, sizeof a)) {
        CHECK(icm_key_from_urandom(b, sizeof b));
        CHECK(memcmp(a, b, 16) != 0 && memcmp(a, zero, 16) != 0);
    } else {
        printf("     (/dev/urandom unavailable here)\n");
    }
    uint64_t k1[2] = {0, 0}, k2[2] = {0, 0};
    icm_key_from_mixing(k1);
    struct timespec pause = {0, 2000000}; /* 2 ms: the clocks move on */
    nanosleep(&pause, NULL);
    icm_key_from_mixing(k2);
    CHECK(k1[0] != k1[1] && k2[0] != k2[1]);
    CHECK(k1[0] != k2[0] && k1[1] != k2[1]);
    CHECK(k1[0] != 0 && k1[1] != 0);

    /* The key actually installed is one of these kinds: not all zero. */
    ic_hasher h;
    ic_hasher_init(&h);
    CHECK(ic_hash_priv_key[0] != 0 || ic_hash_priv_key[1] != 0);
}

int main(void) {
    test_hooks_see_everything();
    printf("ok   hooks: all memory goes through IC_MALLOC / IC_REALLOC / IC_FREE\n");
    test_out_of_memory();
    printf("ok   hooks: allocation failure panics with \"out of memory\"\n");
    test_misuse_panics();
    printf("ok   hooks: misuse panics\n");
    test_key_sources();
    printf("ok   process key sources\n");
    printf("all ic_map hook tests passed\n");
    return 0;
}
