// Same trees as ../binary_trees.ic, reclaimed by the garbage collector.
class binary_trees {
    static final class Tree {
        final Tree left, right;
        Tree(Tree l, Tree r) { left = l; right = r; }
    }
    static Tree build(int depth) {
        return depth == 0 ? new Tree(null, null) : new Tree(build(depth - 1), build(depth - 1));
    }
    static long count(Tree t) {
        return t.left == null ? 1 : 1 + count(t.left) + count(t.right);
    }
    public static void main(String[] args) {
        final int MIN = 4, MAX = 16;
        System.out.println((MAX + 1) + " " + count(build(MAX + 1)));
        Tree longLived = build(MAX);
        for (int depth = MIN; depth <= MAX; depth += 2) {
            int iterations = 1 << (MAX - depth + MIN);
            long total = 0;
            for (int i = 0; i < iterations; i++) total += count(build(depth));
            System.out.println(iterations + " " + depth + " " + total);
        }
        System.out.println(MAX + " " + count(longLived));
    }
}
