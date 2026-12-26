// Same arithmetic as ../spectral_norm.ic.
package main

import (
	"fmt"
	"math"
)

func a(i, j int) float64 { return 1.0 / float64((i+j)*(i+j+1)/2+i+1) }

func mulAv(u, out []float64) {
	for i := range out {
		sum := 0.0
		for j, x := range u {
			sum += a(i, j) * x
		}
		out[i] = sum
	}
}

func mulAtv(u, out []float64) {
	for i := range out {
		sum := 0.0
		for j, x := range u {
			sum += a(j, i) * x
		}
		out[i] = sum
	}
}

func main() {
	const n = 2000
	u, v, tmp := make([]float64, n), make([]float64, n), make([]float64, n)
	for i := range u {
		u[i] = 1
	}
	for i := 0; i < 10; i++ {
		mulAv(u, tmp)
		mulAtv(tmp, v)
		mulAv(v, tmp)
		mulAtv(tmp, u)
	}
	vbv, vv := 0.0, 0.0
	for i := range u {
		vbv += u[i] * v[i]
		vv += v[i] * v[i]
	}
	fmt.Println(int64(math.Floor(math.Sqrt(vbv/vv) * 1e9)))
}
