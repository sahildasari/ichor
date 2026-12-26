// Same operations as ../int_map.ic on std::unordered_map.
#include <cstdint>
#include <cstdio>
#include <unordered_map>

static uint64_t rng(uint64_t &s) {
    s = s * 6364136223846793005u + 1442695040888963407u;
    return s >> 33;
}

int main() {
    uint64_t s = 42;
    std::unordered_map<uint64_t, uint64_t> m;
    for (int i = 0; i < 3'000'000; i++) m[rng(s) % 500'000]++;
    uint64_t hits = 0, mix = 0, gone = 0;
    for (int i = 0; i < 3'000'000; i++) {
        auto it = m.find(rng(s) % 1'000'000);
        if (it != m.end()) hits += it->second;
    }
    for (int i = 0; i < 10; i++) for (const auto &[k, v] : m) mix += k * v;
    for (int i = 0; i < 1'000'000; i++) gone += m.erase(rng(s) % 500'000);
    printf("%lu\n%lu\n%lu\n%zu\n", hits, mix, gone, m.size());
}
