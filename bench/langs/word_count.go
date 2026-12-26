// Same word stream as ../word_count.ic, counted in a map.
package main

import "fmt"

func main() {
	const words, vocab = 3_000_000, 200_000
	counts := map[string]*uint64{}
	var state uint64 = 2463534242
	word := make([]byte, 0, 16)
	for i := 0; i < words; i++ {
		state = state*6364136223846793005 + 1442695040888963407
		x := (state >> 33) % vocab
		k := x * x / vocab
		word = word[:0]
		for {
			word = append(word, 'a'+byte(k%26))
			k /= 26
			if k == 0 {
				break
			}
		}
		if n := counts[string(word)]; n != nil { // the key is copied on first sight only
			*n++
		} else {
			one := uint64(1)
			counts[string(word)] = &one
		}
	}
	var most, squares uint64
	for _, n := range counts {
		most = max(most, *n)
		squares += *n * *n
	}
	fmt.Println(len(counts))
	fmt.Println(most)
	fmt.Println(squares)
}
