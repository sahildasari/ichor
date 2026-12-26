# Same operations as ../int_map.ic on a dict.
def main():
    mask = (1 << 64) - 1
    s = 42
    m = {}
    for _ in range(3_000_000):
        s = (s * 6364136223846793005 + 1442695040888963407) & mask
        k = (s >> 33) % 500_000
        m[k] = m.get(k, 0) + 1
    hits = 0
    for _ in range(3_000_000):
        s = (s * 6364136223846793005 + 1442695040888963407) & mask
        hits += m.get((s >> 33) % 1_000_000, 0)
    mix = 0
    for _ in range(10):
        for k, v in m.items():
            mix += k * v
    gone = 0
    for _ in range(1_000_000):
        s = (s * 6364136223846793005 + 1442695040888963407) & mask
        if m.pop((s >> 33) % 500_000, None) is not None:
            gone += 1
    print(hits)
    print(mix & mask)
    print(gone)
    print(len(m))

main()
