// Same loops as ../fannkuch.ic.
#include <cstdint>
#include <cstdio>
#include <utility>
#include <vector>

int main() {
    const uint64_t n = 10;
    std::vector<uint64_t> perm(n), perm1(n), count(n);
    for (uint64_t i = 0; i < n; i++) perm1[i] = i;
    int64_t checksum = 0, max_flips = 0;
    uint64_t perm_count = 0, r = n;
    for (;;) {
        while (r != 1) { count[r - 1] = r; r--; }
        for (uint64_t i = 0; i < n; i++) perm[i] = perm1[i];
        int64_t flips = 0;
        for (uint64_t k = perm[0]; k != 0; k = perm[0]) {
            for (uint64_t i = 0, j = k; i < j; i++, j--) std::swap(perm[i], perm[j]);
            flips++;
        }
        if (flips > max_flips) max_flips = flips;
        checksum += perm_count % 2 == 0 ? flips : -flips;
        for (;;) {
            if (r == n) { printf("%ld\n%ld\n", checksum, max_flips); return 0; }
            uint64_t head = perm1[0];
            for (uint64_t i = 0; i < r; i++) perm1[i] = perm1[i + 1];
            perm1[r] = head;
            if (--count[r] > 0) break;
            r++;
        }
        perm_count++;
    }
}
