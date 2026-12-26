// Same as ../stations.ic: std::getline and std::unordered_map.
#include <algorithm>
#include <cstdio>
#include <iostream>
#include <map>
#include <string>
#include <string_view>
#include <unordered_map>

struct Stats { long low = 9999, sum = 0, high = -9999, count = 0; };
struct Hash : std::hash<std::string_view> { using is_transparent = void; };

int main() {
    std::ios::sync_with_stdio(false);
    std::unordered_map<std::string, Stats, Hash, std::equal_to<>> stations;
    std::string line;
    while (std::getline(std::cin, line)) {
        std::string_view all = line;
        size_t sep = all.find(';');
        auto name = all.substr(0, sep), number = all.substr(sep + 1);
        long t = 0;
        for (char c : number) if (c >= '0' && c <= '9') t = t * 10 + (c - '0');
        if (number[0] == '-') t = -t;
        auto it = stations.find(name);
        if (it == stations.end()) it = stations.emplace(name, Stats{}).first;
        Stats &s = it->second;
        s.low = std::min(s.low, t);
        s.high = std::max(s.high, t);
        s.sum += t;
        s.count++;
    }
    std::map<std::string, Stats> sorted(stations.begin(), stations.end());
    for (const auto &[name, s] : sorted) printf("%s %ld %ld %ld %ld\n", name.c_str(), s.low, s.sum, s.high, s.count);
}
