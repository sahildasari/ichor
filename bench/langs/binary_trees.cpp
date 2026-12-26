// Same trees as ../binary_trees.ic, owned by std::unique_ptr.
#include <cstdint>
#include <cstdio>
#include <memory>

struct Tree {
    std::unique_ptr<Tree> left, right;
};

static void build_into(Tree &t, uint64_t depth) {
    if (depth == 0) return;
    t.left = std::make_unique<Tree>();
    build_into(*t.left, depth - 1);
    t.right = std::make_unique<Tree>();
    build_into(*t.right, depth - 1);
}
static Tree build(uint64_t depth) { Tree t; build_into(t, depth); return t; }

static uint64_t count_nodes(const Tree &t) {
    if (!t.left) return 1;
    return 1 + count_nodes(*t.left) + count_nodes(*t.right);
}

int main() {
    const uint64_t MIN = 4, MAX = 16;
    {
        Tree stretch = build(MAX + 1);
        printf("%lu %lu\n", MAX + 1, count_nodes(stretch));
    }
    Tree long_lived = build(MAX);
    for (uint64_t depth = MIN; depth <= MAX; depth += 2) {
        uint64_t iterations = uint64_t{1} << (MAX - depth + MIN), total = 0;
        for (uint64_t i = 0; i < iterations; i++) {
            Tree t = build(depth);
            total += count_nodes(t);
        }
        printf("%lu %lu %lu\n", iterations, depth, total);
    }
    printf("%lu %lu\n", MAX, count_nodes(long_lived));
}
