// Same product as ../matmul.ic: a vector per row, i-k-j order.
#include <cstdio>
#include <vector>

using Matrix = std::vector<std::vector<double>>;
const int N = 600;

template <class F> static Matrix matrix(F f) {
    Matrix rows;
    for (int i = 0; i < N; i++) {
        std::vector<double> row;
        row.reserve(N);
        for (int j = 0; j < N; j++) row.push_back(f(i, j));
        rows.push_back(std::move(row));
    }
    return rows;
}

int main() {
    Matrix a = matrix([](int i, int j) { return double(i + j); });
    Matrix b = matrix([](int i, int j) { return double(i * j % 7); });
    Matrix c = matrix([](int, int) { return 0.0; });
    for (int round = 0; round < 3; round++)
        for (int i = 0; i < N; i++)
            for (int k = 0; k < N; k++) {
                double f = a[i][k], *ci = c[i].data();
                const double *bk = b[k].data();
                for (int j = 0; j < N; j++) ci[j] += f * bk[j];
            }
    double trace = 0;
    for (int i = 0; i < N; i++) trace += c[i][i];
    printf("%ld\n", long(trace));
}
