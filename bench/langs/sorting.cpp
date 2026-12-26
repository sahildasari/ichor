// Same data and the same stable sorts as ../sorting.ic.
#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <string>
#include <vector>

static uint64_t rng(uint64_t &s) {
    s = s * 6364136223846793005u + 1442695040888963407u;
    return s >> 33;
}
struct Rec { uint64_t key; std::string name; };

int main() {
    uint64_t s = 42;
    std::vector<uint64_t> nums;
    for (int i = 0; i < 1'000'000; i++) nums.push_back(rng(s));
    auto by_key = nums;
    std::sort(nums.begin(), nums.end()); // equal integers cannot be told apart
    std::stable_sort(by_key.begin(), by_key.end(), [](uint64_t a, uint64_t b) { return b % 1'000'003 < a % 1'000'003; });
    std::vector<Rec> recs;
    for (int i = 0; i < 300'000; i++) { uint64_t k = rng(s) % 1000; recs.push_back({k, "rec " + std::to_string(i)}); }
    std::stable_sort(recs.begin(), recs.end(), [](const Rec &a, const Rec &b) { return a.key < b.key; });
    std::vector<std::string> words;
    for (int i = 0; i < 300'000; i++) words.push_back("w" + std::to_string(rng(s)));
    std::sort(words.begin(), words.end());
    printf("%lu %lu\n", nums[1000], nums[999'999]);
    printf("%lu %lu\n", by_key[0] % 1'000'003, by_key[999'999] % 1'000'003);
    printf("%s %s\n", recs[0].name.c_str(), recs[299'999].name.c_str());
    printf("%s %s\n", words[0].c_str(), words[299'999].c_str());
}
