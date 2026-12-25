/* sieve.c -- reference for sieve.ic: the same sieve, the same number of rounds.
 *
 * Sieve of Eratosthenes over 2..=10^7, one byte per number, repeated ROUNDS times so the
 * run is long enough to time. Prints the number of primes, their sum, and the round count.
 *
 * Build: gcc -O3 -std=c11 sieve.c
 */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define LIMIT 10000000ull
#define ROUNDS 10

int main(void) {
    uint64_t count = 0, sum = 0, rounds = 0;
    for (int round = 0; round < ROUNDS; round++) {
        unsigned char *composite = malloc(LIMIT + 1);
        if (!composite) return 1;
        memset(composite, 0, LIMIT + 1);
        count = 0;
        sum = 0;
        for (uint64_t i = 2; i <= LIMIT; i++) {
            if (!composite[i]) {
                count += 1;
                sum += i;
                uint64_t j = i * i;
                while (j <= LIMIT) {
                    composite[j] = 1;
                    j += i;
                }
            }
        }
        free(composite);
        rounds += 1;
    }
    printf("%llu\n", (unsigned long long)count);
    printf("%llu\n", (unsigned long long)sum);
    printf("%llu\n", (unsigned long long)rounds);
    return 0;
}
