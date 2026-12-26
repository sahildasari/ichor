// Same trees as ../binary_trees.ic, owned by Box.
enum Tree { Leaf, Node(Box<Tree>, Box<Tree>) }
use Tree::*;

fn build(depth: u64) -> Tree {
    if depth == 0 { Leaf } else { Node(Box::new(build(depth - 1)), Box::new(build(depth - 1))) }
}
fn count(t: &Tree) -> u64 {
    match t { Leaf => 1, Node(l, r) => 1 + count(l) + count(r) }
}
fn main() {
    const MIN: u64 = 4;
    const MAX: u64 = 16;
    println!("{} {}", MAX + 1, count(&build(MAX + 1)));
    let long_lived = build(MAX);
    for depth in (MIN..=MAX).step_by(2) {
        let iterations = 1u64 << (MAX - depth + MIN);
        let total: u64 = (0..iterations).map(|_| count(&build(depth))).sum();
        println!("{iterations} {depth} {total}");
    }
    println!("{MAX} {}", count(&long_lived));
}
