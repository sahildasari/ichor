// Same as ../stations.ic: bufio.Scanner and a map.
package main

import (
	"bufio"
	"bytes"
	"fmt"
	"maps"
	"os"
	"slices"
)

type stats struct {
	low, sum, high int64
	count          uint64
}

func tenths(s []byte) int64 {
	var n int64
	for _, b := range s {
		if b >= '0' && b <= '9' {
			n = n*10 + int64(b-'0')
		}
	}
	if s[0] == '-' {
		return -n
	}
	return n
}

func main() {
	stations := map[string]*stats{}
	in := bufio.NewScanner(os.Stdin)
	for in.Scan() {
		name, number, _ := bytes.Cut(in.Bytes(), []byte{';'})
		t := tenths(number)
		s := stations[string(name)]
		if s == nil {
			s = &stats{low: t, high: t}
			stations[string(name)] = s
		}
		s.low = min(s.low, t)
		s.high = max(s.high, t)
		s.sum += t
		s.count++
	}
	for _, name := range slices.Sorted(maps.Keys(stations)) {
		s := stations[name]
		fmt.Println(name, s.low, s.sum, s.high, s.count)
	}
}
