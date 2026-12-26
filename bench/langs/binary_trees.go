// Same trees as ../binary_trees.ic; the garbage collector frees them.
package main

import "fmt"

type Tree struct{ left, right *Tree }

func build(depth int) *Tree {
	if depth == 0 {
		return &Tree{}
	}
	return &Tree{build(depth - 1), build(depth - 1)}
}

func (t *Tree) count() uint64 {
	if t.left == nil {
		return 1
	}
	return 1 + t.left.count() + t.right.count()
}

func main() {
	const lo, hi = 4, 16
	fmt.Println(hi+1, build(hi+1).count())
	longLived := build(hi)
	for depth := lo; depth <= hi; depth += 2 {
		iterations := 1 << (hi - depth + lo)
		var total uint64
		for i := 0; i < iterations; i++ {
			total += build(depth).count()
		}
		fmt.Println(iterations, depth, total)
	}
	fmt.Println(hi, longLived.count())
}
