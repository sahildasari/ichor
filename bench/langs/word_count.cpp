// Same word stream as ../word_count.ic, counted in std::unordered_map.
#include <cstdint>
#include <cstdio>
#include <string>
#include <unordered_map>

int main() {
    const uint64_t WORDS = 3'000'000, VOCAB = 200'000;
    std::unordered_map<std::string, uint64_t> counts;
    uint64_t state = 2463534242;
    std::string word;
    for (uint64_t n = 0; n < WORDS; n++) {
        state = state * 6364136223846793005u + 1442695040888963407u;
        uint64_t x = (state >> 33) % VOCAB, k = x * x / VOCAB;
        word.clear();
        do { word.push_back(char(97 + k % 26)); k /= 26; } while (k);
        counts[word]++;
    }
    uint64_t largest = 0, squares = 0;
    for (const auto &[w, c] : counts) { if (c > largest) largest = c; squares += c * c; }
    printf("%zu\n%lu\n%lu\n", counts.size(), largest, squares);
}
