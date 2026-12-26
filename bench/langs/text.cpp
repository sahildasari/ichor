// Same text and the same passes as ../text.ic.
#include <algorithm>
#include <charconv>
#include <cstdint>
#include <cstdio>
#include <string>
#include <string_view>

int main() {
    std::string text;
    uint64_t s = 7;
    for (int i = 0; i < 400'000; i++) {
        s = s * 6364136223846793005u + 1442695040888963407u;
        text += std::to_string(i);
        text += ",item";
        text += std::to_string(s >> 50);
        text += ',';
        text += std::to_string(s >> 40);
        text += '\n';
    }
    uint64_t sum = 0, sevens = 0;
    size_t longest = 0;
    for (int round = 0; round < 5; round++) {
        std::string_view rest = text;
        while (!rest.empty()) {
            size_t end = rest.find('\n');
            std::string_view line = rest.substr(0, end);
            rest.remove_prefix(end + 1);
            size_t a = line.find(','), b = line.find(',', a + 1);
            uint64_t n = 0;
            std::from_chars(line.data() + b + 1, line.data() + line.size(), n);
            sum += n;
            longest = std::max(longest, b - a - 1);
        }
        for (char c : text) sevens += c == '7';
    }
    printf("%zu\n%lu\n%zu\n%lu\n", text.size(), sum, longest, sevens);
}
