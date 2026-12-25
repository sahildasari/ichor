/* word_count.c -- reference for word_count.ic.
 *
 * Generates WORDS pseudo-random lowercase words from a 64-bit linear congruential
 * generator (skewed so that some words are far more common than others), counts them in a
 * hash map, and prints three order-independent figures: the number of distinct words, the
 * largest count, and the sum of the squares of the counts.
 *
 * The Ichor version uses the built-in Map<str, u64> (SipHash, insertion ordered). This
 * version uses a plain open-addressing table with linear probing and FNV-1a, which is
 * what a C programmer would write by hand. The word stream and the three printed numbers
 * are identical; the hash function and table layout are not.
 *
 * Build: gcc -O2 -std=c11 word_count.c
 */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define WORDS 3000000ull
#define VOCAB 200000ull

typedef struct {
    char *key; /* NULL = empty slot */
    uint64_t len;
    uint64_t hash;
    uint64_t count;
} Slot;

typedef struct {
    Slot *slots;
    uint64_t cap; /* a power of two */
    uint64_t used;
} Table;

static uint64_t fnv1a(const char *s, uint64_t len) {
    uint64_t h = 14695981039346656037ull;
    for (uint64_t i = 0; i < len; i++) {
        h ^= (unsigned char)s[i];
        h *= 1099511628211ull;
    }
    return h;
}

static void table_init(Table *t, uint64_t cap) {
    t->slots = calloc(cap, sizeof(Slot));
    if (!t->slots) exit(1);
    t->cap = cap;
    t->used = 0;
}

static void table_grow(Table *t) {
    Table bigger;
    table_init(&bigger, t->cap * 2);
    for (uint64_t i = 0; i < t->cap; i++) {
        Slot *s = &t->slots[i];
        if (!s->key) continue;
        uint64_t at = s->hash & (bigger.cap - 1);
        while (bigger.slots[at].key) at = (at + 1) & (bigger.cap - 1);
        bigger.slots[at] = *s;
    }
    bigger.used = t->used;
    free(t->slots);
    *t = bigger;
}

/* Adds one to the count of `word`, inserting a copy of it on first sight. */
static void table_bump(Table *t, const char *word, uint64_t len) {
    if ((t->used + 1) * 4 > t->cap * 3) table_grow(t);
    uint64_t h = fnv1a(word, len);
    uint64_t at = h & (t->cap - 1);
    for (;;) {
        Slot *s = &t->slots[at];
        if (!s->key) {
            s->key = malloc(len ? len : 1);
            if (!s->key) exit(1);
            memcpy(s->key, word, len);
            s->len = len;
            s->hash = h;
            s->count = 1;
            t->used += 1;
            return;
        }
        if (s->hash == h && s->len == len && memcmp(s->key, word, len) == 0) {
            s->count += 1;
            return;
        }
        at = (at + 1) & (t->cap - 1);
    }
}

int main(void) {
    Table table;
    table_init(&table, 16);

    uint64_t state = 2463534242ull;
    char word[32];
    for (uint64_t n = 0; n < WORDS; n++) {
        state = state * 6364136223846793005ull + 1442695040888963407ull;
        uint64_t x = (state >> 33) % VOCAB;
        uint64_t k = x * x / VOCAB; /* skew towards small numbers */
        uint64_t len = 0;
        for (;;) {
            word[len++] = (char)(97 + k % 26);
            k /= 26;
            if (k == 0) break;
        }
        table_bump(&table, word, len);
    }

    uint64_t distinct = 0, largest = 0, squares = 0;
    for (uint64_t i = 0; i < table.cap; i++) {
        Slot *s = &table.slots[i];
        if (!s->key) continue;
        distinct += 1;
        if (s->count > largest) largest = s->count;
        squares += s->count * s->count;
        free(s->key);
    }
    free(table.slots);

    printf("%llu\n", (unsigned long long)distinct);
    printf("%llu\n", (unsigned long long)largest);
    printf("%llu\n", (unsigned long long)squares);
    return 0;
}
