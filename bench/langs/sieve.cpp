// Same sieve as ../sieve.ic, one byte per number.
#include <cstdint>
#include <cstdio>
#include <vector>

int main() {
    const uint64_t LIMIT = 10'000'000;
    uint64_t count = 0, sum = 0, rounds = 0;
    for (int r = 0; r < 10; r++) {
        std::vector<unsigned char> composite(LIMIT + 1);
        count = sum = 0;
        for (uint64_t i = 2; i <= LIMIT; i++) {
            if (!composite[i]) {
                count++;
                sum += i;
                for (uint64_t j = i * i; j <= LIMIT; j += i) composite[j] = 1;
            }
        }
        rounds++;
    }
    printf("%lu\n%lu\n%lu\n", count, sum, rounds);
}
