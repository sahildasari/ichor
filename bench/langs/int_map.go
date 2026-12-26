// Same operations as ../int_map.ic on a map.
package main

import "fmt"

func rng(s *uint64) uint64 {
	*s = *s*6364136223846793005 + 1442695040888963407
	return *s >> 33
}

func main() {
	var s uint64 = 42
	m := map[uint64]uint64{}
	for i := 0; i < 3_000_000; i++ {
		m[rng(&s)%500_000]++
	}
	var hits, mix, gone uint64
	for i := 0; i < 3_000_000; i++ {
		hits += m[rng(&s)%1_000_000]
	}
	for i := 0; i < 10; i++ {
		for k, v := range m {
			mix += k * v
		}
	}
	for i := 0; i < 1_000_000; i++ {
		k := rng(&s) % 500_000
		if _, ok := m[k]; ok {
			delete(m, k)
			gone++
		}
	}
	fmt.Println(hits)
	fmt.Println(mix)
	fmt.Println(gone)
	fmt.Println(len(m))
}
