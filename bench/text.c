/* text.c -- reference for text.ic: a growing buffer, memchr and strtoull.
 *
 * Build: gcc -O3 -std=c11 text.c
 */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int main(void) {
    size_t cap = 4096, len = 0;
    char *text = malloc(cap);
    uint64_t s = 7;
    for (int i = 0; i < 400000; i++) {
        s = s * 6364136223846793005u + 1442695040888963407u;
        if (cap - len < 96) text = realloc(text, cap *= 2);
        if (!text) return 1;
        len += snprintf(text + len, 96, "%d,item%lu,%lu\n", i, s >> 50, s >> 40);
    }
    uint64_t sum = 0, sevens = 0;
    size_t longest = 0;
    for (int round = 0; round < 5; round++) {
        const char *p = text, *end = text + len;
        while (p < end) {
            const char *stop = memchr(p, '\n', end - p);
            const char *a = memchr(p, ',', stop - p) + 1;
            const char *b = memchr(a, ',', stop - a) + 1;
            sum += strtoull(b, NULL, 10);
            size_t name = b - a - 1;
            if (name > longest) longest = name;
            p = stop + 1;
        }
        for (size_t i = 0; i < len; i++) sevens += text[i] == '7';
    }
    printf("%zu\n%lu\n%zu\n%lu\n", len, sum, longest, sevens);
    free(text);
}
