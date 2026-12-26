// Same arithmetic as ../spectral_norm.ic.
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <vector>
using Vec = std::vector<double>;

static double a(uint64_t i, uint64_t j) { return 1.0 / double((i + j) * (i + j + 1) / 2 + i + 1); }
static void mul_av(const Vec &u, Vec &out) {
    for (size_t i = 0; i < u.size(); i++) {
        double sum = 0;
        for (size_t j = 0; j < u.size(); j++) sum += a(i, j) * u[j];
        out[i] = sum;
    }
}
static void mul_atv(const Vec &u, Vec &out) {
    for (size_t i = 0; i < u.size(); i++) {
        double sum = 0;
        for (size_t j = 0; j < u.size(); j++) sum += a(j, i) * u[j];
        out[i] = sum;
    }
}
int main() {
    const size_t N = 2000;
    Vec u(N, 1.0), v(N), tmp(N);
    for (int r = 0; r < 10; r++) {
        mul_av(u, tmp); mul_atv(tmp, v);
        mul_av(v, tmp); mul_atv(tmp, u);
    }
    double vbv = 0, vv = 0;
    for (size_t i = 0; i < N; i++) { vbv += u[i] * v[i]; vv += v[i] * v[i]; }
    printf("%lld\n", (long long)std::floor(std::sqrt(vbv / vv) * 1e9));
}
