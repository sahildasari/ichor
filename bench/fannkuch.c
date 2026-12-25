/* fannkuch.c -- reference for fannkuch.ic: the same loops over the same permutations.
 *
 * For every permutation of 0..N-1, repeatedly reverse the first k+1 elements (k being the
 * first element) until the first element is 0, counting the reversals ("flips").
 * Prints the alternating sum of the flip counts and the largest flip count.
 *
 * Build: gcc -O3 -std=c11 fannkuch.c
 */
#include <stdint.h>
#include <stdio.h>

#define N 10

int main(void) {
    uint64_t n = N;
    uint64_t perm[N], perm1[N], count[N];
    int64_t checksum = 0;
    int64_t max_flips = 0;
    uint64_t perm_count = 0;
    uint64_t r = n;

    for (uint64_t i = 0; i < n; i++) {
        perm1[i] = i;
        count[i] = 0;
    }

    for (;;) {
        while (r != 1) {
            count[r - 1] = r;
            r -= 1;
        }
        for (uint64_t i = 0; i < n; i++) perm[i] = perm1[i];

        int64_t flips = 0;
        uint64_t k = perm[0];
        while (k != 0) {
            uint64_t i = 0, j = k;
            while (i < j) {
                uint64_t t = perm[i];
                perm[i] = perm[j];
                perm[j] = t;
                i += 1;
                j -= 1;
            }
            flips += 1;
            k = perm[0];
        }
        if (flips > max_flips) max_flips = flips;
        if (perm_count % 2 == 0) checksum += flips;
        else checksum -= flips;

        /* Step to the next permutation in the benchmark's rotation order. */
        int done = 0;
        for (;;) {
            if (r == n) {
                done = 1;
                break;
            }
            uint64_t first = perm1[0];
            for (uint64_t i = 0; i < r; i++) perm1[i] = perm1[i + 1];
            perm1[r] = first;
            count[r] -= 1;
            if (count[r] > 0) break;
            r += 1;
        }
        if (done) break;
        perm_count += 1;
    }

    printf("%lld\n", (long long)checksum);
    printf("%lld\n", (long long)max_flips);
    return 0;
}
