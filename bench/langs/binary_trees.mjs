// Same trees as ../binary_trees.ic, reclaimed by the garbage collector.
class Tree { constructor(left, right) { this.left = left; this.right = right; } }
const build = (d) => d === 0 ? new Tree(null, null) : new Tree(build(d - 1), build(d - 1));
const count = (t) => t.left === null ? 1 : 1 + count(t.left) + count(t.right);

const MIN = 4, MAX = 16;
console.log(`${MAX + 1} ${count(build(MAX + 1))}`);
const longLived = build(MAX);
for (let depth = MIN; depth <= MAX; depth += 2) {
  const iterations = 1 << (MAX - depth + MIN);
  let total = 0;
  for (let i = 0; i < iterations; i++) total += count(build(depth));
  console.log(`${iterations} ${depth} ${total}`);
}
console.log(`${MAX} ${count(longLived)}`);
