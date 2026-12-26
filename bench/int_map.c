/* int_map.c -- reference for int_map.ic: a hand-written open-addressing table.
 *
 * Linear probing, a multiplicative hash, and removal that moves later entries back. Ichor's
 * Map uses SipHash and keeps insertion order; this table does neither.
 *
 * Build: gcc -O3 -std=c11 int_map.c
 */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

typedef struct { uint64_t key, val; } Slot; /* val 0 = empty: every stored count is positive */
typedef struct { Slot *slots; uint64_t mask, used; int shift; } Table;

static uint64_t rng(uint64_t *s) {
    *s = *s * 6364136223846793005u + 1442695040888963407u;
    return *s >> 33;
}
static uint64_t home(const Table *t, uint64_t k) { return k * 0x9E3779B97F4A7C15u >> t->shift; }
static void init(Table *t, int bits) {
    t->slots = calloc((size_t)1 << bits, sizeof(Slot));
    if (!t->slots) exit(1);
    t->mask = ((uint64_t)1 << bits) - 1;
    t->shift = 64 - bits;
    t->used = 0;
}
/* The slot of `k`, or the empty slot where it belongs. */
static Slot *find(const Table *t, uint64_t k) {
    uint64_t i = home(t, k);
    while (t->slots[i].val && t->slots[i].key != k) i = (i + 1) & t->mask;
    return &t->slots[i];
}
static void bump(Table *t, uint64_t k) {
    if ((t->used + 1) * 4 > (t->mask + 1) * 3) {
        Table bigger;
        init(&bigger, 64 - t->shift + 1);
        for (uint64_t i = 0; i <= t->mask; i++)
            if (t->slots[i].val) *find(&bigger, t->slots[i].key) = t->slots[i];
        bigger.used = t->used;
        free(t->slots);
        *t = bigger;
    }
    Slot *s = find(t, k);
    if (!s->val) { s->key = k; t->used++; }
    s->val++;
}
static int drop(Table *t, uint64_t k) {
    Slot *s = find(t, k);
    if (!s->val) return 0;
    uint64_t hole = s - t->slots;
    for (uint64_t i = (hole + 1) & t->mask; t->slots[i].val; i = (i + 1) & t->mask) {
        uint64_t h = home(t, t->slots[i].key);
        if (((i - h) & t->mask) >= ((i - hole) & t->mask)) { t->slots[hole] = t->slots[i]; hole = i; }
    }
    t->slots[hole].val = 0;
    t->used--;
    return 1;
}

int main(void) {
    uint64_t s = 42, hits = 0, mix = 0, gone = 0;
    Table t;
    init(&t, 4);
    for (int i = 0; i < 3000000; i++) bump(&t, rng(&s) % 500000);
    for (int i = 0; i < 3000000; i++) hits += find(&t, rng(&s) % 1000000)->val;
    for (int r = 0; r < 10; r++)
        for (uint64_t i = 0; i <= t.mask; i++) mix += t.slots[i].key * t.slots[i].val;
    for (int i = 0; i < 1000000; i++) gone += drop(&t, rng(&s) % 500000);
    printf("%lu\n%lu\n%lu\n%lu\n", hits, mix, gone, t.used);
    free(t.slots);
}
