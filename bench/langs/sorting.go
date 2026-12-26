// Same data and the same stable sorts as ../sorting.ic.
package main

import (
	"cmp"
	"fmt"
	"slices"
	"strconv"
)

func rng(s *uint64) uint64 {
	*s = *s*6364136223846793005 + 1442695040888963407
	return *s >> 33
}

type rec struct {
	key  uint64
	name string
}

func main() {
	var s uint64 = 42
	nums := make([]uint64, 1_000_000)
	for i := range nums {
		nums[i] = rng(&s)
	}
	byKey := slices.Clone(nums)
	slices.Sort(nums) // equal integers cannot be told apart
	slices.SortStableFunc(byKey, func(a, b uint64) int { return cmp.Compare(b%1_000_003, a%1_000_003) })
	recs := make([]rec, 300_000)
	for i := range recs {
		recs[i] = rec{rng(&s) % 1000, "rec " + strconv.Itoa(i)}
	}
	slices.SortStableFunc(recs, func(a, b rec) int { return cmp.Compare(a.key, b.key) })
	words := make([]string, 300_000)
	for i := range words {
		words[i] = "w" + strconv.FormatUint(rng(&s), 10)
	}
	slices.Sort(words)
	fmt.Println(nums[1000], nums[999_999])
	fmt.Println(byKey[0]%1_000_003, byKey[999_999]%1_000_003)
	fmt.Println(recs[0].name, recs[299_999].name)
	fmt.Println(words[0], words[299_999])
}
