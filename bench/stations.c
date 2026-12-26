/* stations.c -- reference for stations.ic: getline and a small open-addressing table (FNV-1a).
 *
 * Build: gcc -O3 -std=c11 stations.c
 */
#define _POSIX_C_SOURCE 200809L
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct { char *name; size_t len; long low, sum, high, count; } Station;
enum { SLOTS = 4096 }; /* plenty for a few hundred stations; a power of two */
static Station table[SLOTS];

static Station *find(const char *name, size_t len) {
    uint64_t h = 14695981039346656037u;
    for (size_t i = 0; i < len; i++) h = (h ^ (unsigned char)name[i]) * 1099511628211u;
    for (size_t i = h % SLOTS;; i = (i + 1) % SLOTS) {
        Station *s = &table[i];
        if (!s->name) {
            s->name = malloc(len + 1);
            if (!s->name) exit(1);
            memcpy(s->name, name, len);
            s->name[len] = 0;
            s->len = len;
            s->low = 9999;
            s->high = -9999;
            return s;
        }
        if (s->len == len && memcmp(s->name, name, len) == 0) return s;
    }
}
static int by_name(const void *a, const void *b) {
    const Station *x = a, *y = b;
    if (!x->name || !y->name) return !x->name - !y->name;
    return strcmp(x->name, y->name);
}

int main(void) {
    char *line = NULL;
    size_t cap = 0;
    ssize_t len;
    while ((len = getline(&line, &cap, stdin)) > 0) {
        char *sep = memchr(line, ';', len), *p = sep + 1;
        long t = 0;
        for (; p < line + len; p++) if (*p >= '0' && *p <= '9') t = t * 10 + (*p - '0');
        if (sep[1] == '-') t = -t;
        Station *s = find(line, sep - line);
        if (t < s->low) s->low = t;
        if (t > s->high) s->high = t;
        s->sum += t;
        s->count++;
    }
    qsort(table, SLOTS, sizeof *table, by_name);
    for (Station *s = table; s->name; s++) printf("%s %ld %ld %ld %ld\n", s->name, s->low, s->sum, s->high, s->count);
    free(line);
}
