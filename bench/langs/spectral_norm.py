# Same arithmetic as ../spectral_norm.ic, in plain Python (no NumPy).
from math import floor, sqrt

def a(i, j):
    return 1.0 / ((i + j) * (i + j + 1) // 2 + i + 1)

def mul_av(u, out):
    n = len(u)
    for i in range(n):
        s = 0.0
        for j in range(n):
            s += a(i, j) * u[j]
        out[i] = s

def mul_atv(u, out):
    n = len(u)
    for i in range(n):
        s = 0.0
        for j in range(n):
            s += a(j, i) * u[j]
        out[i] = s

def main():
    n = 2000
    u, v, tmp = [1.0] * n, [0.0] * n, [0.0] * n
    for _ in range(10):
        mul_av(u, tmp); mul_atv(tmp, v)
        mul_av(v, tmp); mul_atv(tmp, u)
    vbv = vv = 0.0
    for i in range(n):
        vbv += u[i] * v[i]
        vv += v[i] * v[i]
    print(floor(sqrt(vbv / vv) * 1e9))

main()
