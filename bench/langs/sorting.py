# Same data and the same stable sorts as ../sorting.ic.
def main():
    mask = (1 << 64) - 1
    s = 42
    def rng():
        nonlocal s
        s = (s * 6364136223846793005 + 1442695040888963407) & mask
        return s >> 33
    nums = [rng() for _ in range(1_000_000)]
    by_key = nums.copy()
    nums.sort()
    by_key.sort(key=lambda x: -(x % 1_000_003))
    recs = [(rng() % 1000, f"rec {i}") for i in range(300_000)]
    recs.sort(key=lambda r: r[0])
    words = [f"w{rng()}" for _ in range(300_000)]
    words.sort()
    print(nums[1000], nums[999_999])
    print(by_key[0] % 1_000_003, by_key[999_999] % 1_000_003)
    print(recs[0][1], recs[299_999][1])
    print(words[0], words[299_999])

main()
