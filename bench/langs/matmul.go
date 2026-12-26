// Same product as ../matmul.ic: rows in their own slices, i-k-j order.
package main

import "fmt"

const n = 600

func matrix(f func(i, j int) float64) [][]float64 {
	rows := make([][]float64, n)
	for i := range rows {
		rows[i] = make([]float64, n)
		for j := range rows[i] {
			rows[i][j] = f(i, j)
		}
	}
	return rows
}

func main() {
	a := matrix(func(i, j int) float64 { return float64(i + j) })
	b := matrix(func(i, j int) float64 { return float64(i * j % 7) })
	c := matrix(func(i, j int) float64 { return 0 })
	for round := 0; round < 3; round++ {
		for i := range c {
			ci := c[i]
			for k := range b {
				f, bk := a[i][k], b[k][:len(ci)]
				for j := range ci {
					ci[j] += f * bk[j]
				}
			}
		}
	}
	trace := 0.0
	for i := range c {
		trace += c[i][i]
	}
	fmt.Println(int64(trace))
}
