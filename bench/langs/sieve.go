// Same sieve as ../sieve.ic, one byte per number.
package main

import "fmt"

func sieve(limit int) (count, sum uint64) {
	composite := make([]bool, limit+1)
	for i := 2; i <= limit; i++ {
		if !composite[i] {
			count++
			sum += uint64(i)
			for j := i * i; j <= limit; j += i {
				composite[j] = true
			}
		}
	}
	return
}

func main() {
	var count, sum uint64
	rounds := 0
	for ; rounds < 10; rounds++ {
		count, sum = sieve(10_000_000)
	}
	fmt.Println(count)
	fmt.Println(sum)
	fmt.Println(rounds)
}
