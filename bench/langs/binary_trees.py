# Same trees as ../binary_trees.ic. A node is a pair; a leaf is (None, None).
def build(d):
    if d == 0:
        return (None, None)
    return (build(d - 1), build(d - 1))

def count(t):
    left, right = t
    if left is None:
        return 1
    return 1 + count(left) + count(right)

def main():
    lo, hi = 4, 16
    print(hi + 1, count(build(hi + 1)))
    long_lived = build(hi)
    for depth in range(lo, hi + 1, 2):
        iterations = 1 << (hi - depth + lo)
        total = 0
        for _ in range(iterations):
            total += count(build(depth))
        print(iterations, depth, total)
    print(hi, count(long_lived))

main()
