/* sorting.c -- reference for sorting.ic with the C library's qsort.
 *
 * qsort promises no order for equal elements, so the records carry their position as a second
 * key. Integers with equal remainders may end up in another order than in the Ichor version;
 * nothing that is printed depends on it.
 *
 * Build: gcc -O3 -std=c11 sorting.c
 */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define N 1000000
#define M 300000

typedef struct { uint64_t key, at; char *name; } Rec;

static uint64_t rng(uint64_t *s) {
    *s = *s * 6364136223846793005u + 1442695040888963407u;
    return *s >> 33;
}
static void *need(void *p) { if (!p) exit(1); return p; }
static char *text(const char *prefix, uint64_t n) {
    char buf[32];
    int len = snprintf(buf, sizeof buf, "%s%lu", prefix, n);
    return memcpy(need(malloc(len + 1)), buf, len + 1);
}
static int order(uint64_t a, uint64_t b) { return (a > b) - (a < b); }
static int by_value(const void *a, const void *b) { return order(*(const uint64_t *)a, *(const uint64_t *)b); }
static int by_remainder(const void *a, const void *b) { return order(*(const uint64_t *)b % 1000003, *(const uint64_t *)a % 1000003); }
static int by_record(const void *a, const void *b) {
    const Rec *x = a, *y = b;
    return x->key != y->key ? order(x->key, y->key) : order(x->at, y->at);
}
static int by_text(const void *a, const void *b) { return strcmp(*(char *const *)a, *(char *const *)b); }

int main(void) {
    uint64_t s = 42;
    uint64_t *nums = need(malloc(N * sizeof *nums)), *by_key = need(malloc(N * sizeof *by_key));
    for (int i = 0; i < N; i++) nums[i] = rng(&s);
    memcpy(by_key, nums, N * sizeof *nums);
    qsort(nums, N, sizeof *nums, by_value);
    qsort(by_key, N, sizeof *by_key, by_remainder);
    Rec *recs = need(malloc(M * sizeof *recs));
    for (int i = 0; i < M; i++) recs[i] = (Rec){rng(&s) % 1000, i, text("rec ", i)};
    qsort(recs, M, sizeof *recs, by_record);
    char **words = need(malloc(M * sizeof *words));
    for (int i = 0; i < M; i++) words[i] = text("w", rng(&s));
    qsort(words, M, sizeof *words, by_text);
    printf("%lu %lu\n", nums[1000], nums[N - 1]);
    printf("%lu %lu\n", by_key[0] % 1000003, by_key[N - 1] % 1000003);
    printf("%s %s\n%s %s\n", recs[0].name, recs[M - 1].name, words[0], words[M - 1]);
    for (int i = 0; i < M; i++) { free(recs[i].name); free(words[i]); }
    free(nums); free(by_key); free(recs); free(words);
}
