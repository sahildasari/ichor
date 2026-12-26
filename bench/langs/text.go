// Same text and the same passes as ../text.ic.
package main

import (
	"fmt"
	"strconv"
	"strings"
)

func main() {
	var b strings.Builder
	var s uint64 = 7
	for i := 0; i < 400_000; i++ {
		s = s*6364136223846793005 + 1442695040888963407
		b.WriteString(strconv.Itoa(i))
		b.WriteString(",item")
		b.WriteString(strconv.FormatUint(s>>50, 10))
		b.WriteByte(',')
		b.WriteString(strconv.FormatUint(s>>40, 10))
		b.WriteByte('\n')
	}
	text := b.String()
	var sum, sevens uint64
	longest := 0
	for round := 0; round < 5; round++ {
		for line := range strings.Lines(text) {
			fields := strings.Split(strings.TrimSuffix(line, "\n"), ",")
			n, _ := strconv.ParseUint(fields[2], 10, 64)
			sum += n
			longest = max(longest, len(fields[1]))
		}
		for i := 0; i < len(text); i++ {
			if text[i] == '7' {
				sevens++
			}
		}
	}
	fmt.Println(len(text))
	fmt.Println(sum)
	fmt.Println(longest)
	fmt.Println(sevens)
}
