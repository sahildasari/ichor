/* matmul.c -- reference for matmul.ic: an allocation per row, i-k-j order.
 *
 * Build: gcc -O3 -std=c11 matmul.c
 */
#include <stdio.h>
#include <stdlib.h>

#define N 600

static double sum(int i, int j) { return i + j; }
static double product(int i, int j) { return i * j % 7; }
static double zero(int i, int j) { (void)i; (void)j; return 0; }

static double **matrix(double (*f)(int, int)) {
    double **rows = malloc(N * sizeof *rows);
    if (!rows) exit(1);
    for (int i = 0; i < N; i++) {
        rows[i] = malloc(N * sizeof **rows);
        if (!rows[i]) exit(1);
        for (int j = 0; j < N; j++) rows[i][j] = f(i, j);
    }
    return rows;
}
static void drop(double **rows) {
    for (int i = 0; i < N; i++) free(rows[i]);
    free(rows);
}

int main(void) {
    double **a = matrix(sum), **b = matrix(product), **c = matrix(zero);
    for (int round = 0; round < 3; round++)
        for (int i = 0; i < N; i++)
            for (int k = 0; k < N; k++) {
                double f = a[i][k], *restrict ci = c[i];
                const double *restrict bk = b[k];
                for (int j = 0; j < N; j++) ci[j] += f * bk[j];
            }
    double trace = 0;
    for (int i = 0; i < N; i++) trace += c[i][i];
    printf("%ld\n", (long)trace);
    drop(a); drop(b); drop(c);
}
