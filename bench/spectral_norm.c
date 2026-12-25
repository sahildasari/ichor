/* spectral_norm.c -- reference for spectral_norm.ic: the same arithmetic in the same order.
 *
 * Approximates the largest singular value of the infinite matrix A, where
 * A[i][j] = 1 / ((i + j)(i + j + 1) / 2 + i + 1), by ten rounds of the power method on its
 * leading N x N block. Prints the result scaled by 1e9 and floored.
 *
 * Build: gcc -O2 -std=c11 spectral_norm.c -lm
 */
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#define N 2000

static double eval_a(uint64_t i, uint64_t j) {
    return 1.0 / (double)((i + j) * (i + j + 1) / 2 + i + 1);
}

/* out = A * u */
static void mul_av(const double *u, double *out, uint64_t n) {
    for (uint64_t i = 0; i < n; i++) {
        double sum = 0.0;
        for (uint64_t j = 0; j < n; j++) sum += eval_a(i, j) * u[j];
        out[i] = sum;
    }
}

/* out = transpose(A) * u */
static void mul_atv(const double *u, double *out, uint64_t n) {
    for (uint64_t i = 0; i < n; i++) {
        double sum = 0.0;
        for (uint64_t j = 0; j < n; j++) sum += eval_a(j, i) * u[j];
        out[i] = sum;
    }
}

int main(void) {
    uint64_t n = N;
    double *u = malloc(n * sizeof(double));
    double *v = malloc(n * sizeof(double));
    double *tmp = malloc(n * sizeof(double));
    if (!u || !v || !tmp) return 1;
    for (uint64_t i = 0; i < n; i++) {
        u[i] = 1.0;
        v[i] = 0.0;
        tmp[i] = 0.0;
    }
    for (int round = 0; round < 10; round++) {
        mul_av(u, tmp, n);
        mul_atv(tmp, v, n);
        mul_av(v, tmp, n);
        mul_atv(tmp, u, n);
    }
    double vbv = 0.0, vv = 0.0;
    for (uint64_t i = 0; i < n; i++) {
        vbv += u[i] * v[i];
        vv += v[i] * v[i];
    }
    printf("%lld\n", (long long)floor(sqrt(vbv / vv) * 1.0e9));
    free(u);
    free(v);
    free(tmp);
    return 0;
}
