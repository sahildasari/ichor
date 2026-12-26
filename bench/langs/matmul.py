# Same product as ../matmul.ic: lists of lists, i-k-j order.
def main():
    n = 600
    a = [[float(i + j) for j in range(n)] for i in range(n)]
    b = [[float(i * j % 7) for j in range(n)] for i in range(n)]
    c = [[0.0] * n for _ in range(n)]
    for _ in range(3):
        for ai, i in zip(a, range(n)):
            ci = c[i]
            for f, bk in zip(ai, b):
                ci = [x + f * y for x, y in zip(ci, bk)]
            c[i] = ci
    print(int(sum(c[i][i] for i in range(n))))

main()
