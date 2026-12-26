/* stations_gen.c -- writes the input of the stations benchmark and the answer to it.
 *
 *   stations_gen ROWS DATA ANSWER
 *
 * The task follows Gunnar Morling's One Billion Row Challenge: lines of `station;temperature` with
 * one decimal, 413 stations. The names are made up. The answer holds, for each station in byte
 * order, the lowest, total and highest temperature in tenths of a degree, and the count.
 */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define STATIONS 413
typedef struct { char name[32]; long low, high, sum, count, mean; } Station;

static uint64_t state = 2024;
static uint64_t rng(void) {
    state = state * 6364136223846793005u + 1442695040888963407u;
    return state >> 33;
}
static int by_name(const void *a, const void *b) { return strcmp(((const Station *)a)->name, ((const Station *)b)->name); }

int main(int argc, char **argv) {
    static const char *HEAD[] = {"Ar", "Bel", "Cor", "Dun", "El", "Far", "Gra", "Hol", "Is", "Jun", "Kar", "Lo", "Mar", "Nor", "Öst", "Pal", "Qui", "Ros", "São ", "Tor"};
    static const char *TAIL[] = {"a", "berg", "caster", "dale", "enna", "ford", "gate", "ham", "ion", "by the Sea", "kirk", "lund", "mouth", "nes", "ona", "port", "quay", "rick", "stad", "ton", "ünde", "ville"};
    if (argc != 4) return 2;
    static Station st[STATIONS];
    for (int i = 0; i < STATIONS; i++) {
        snprintf(st[i].name, sizeof st[i].name, "%s%s", HEAD[i % 20], TAIL[i / 20]);
        st[i].mean = (long)(rng() % 400) - 100;
        st[i].low = 9999;
        st[i].high = -9999;
    }
    FILE *data = fopen(argv[2], "w"), *answer = fopen(argv[3], "w");
    if (!data || !answer) return 1;
    for (long n = atol(argv[1]); n > 0; n--) {
        Station *s = &st[rng() % STATIONS];
        long t = s->mean + (long)(rng() % 300) + (long)(rng() % 300) - 299;
        if (t < s->low) s->low = t;
        if (t > s->high) s->high = t;
        s->sum += t;
        s->count++;
        fprintf(data, "%s;%s%ld.%ld\n", s->name, t < 0 ? "-" : "", labs(t) / 10, labs(t) % 10);
    }
    qsort(st, STATIONS, sizeof *st, by_name);
    for (int i = 0; i < STATIONS; i++)
        if (st[i].count) fprintf(answer, "%s %ld %ld %ld %ld\n", st[i].name, st[i].low, st[i].sum, st[i].high, st[i].count);
    return fclose(data) || fclose(answer);
}
