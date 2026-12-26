// Same arithmetic as ../spectral_norm.ic.
fn a(i: usize, j: usize) -> f64 { 1.0 / ((i + j) * (i + j + 1) / 2 + i + 1) as f64 }
fn mul_av(u: &[f64], out: &mut [f64]) {
    for (i, o) in out.iter_mut().enumerate() {
        let mut sum = 0.0;
        for (j, x) in u.iter().enumerate() { sum += a(i, j) * x; }
        *o = sum;
    }
}
fn mul_atv(u: &[f64], out: &mut [f64]) {
    for (i, o) in out.iter_mut().enumerate() {
        let mut sum = 0.0;
        for (j, x) in u.iter().enumerate() { sum += a(j, i) * x; }
        *o = sum;
    }
}
fn main() {
    const N: usize = 2000;
    let (mut u, mut v, mut tmp) = (vec![1.0; N], vec![0.0; N], vec![0.0; N]);
    for _ in 0..10 {
        mul_av(&u, &mut tmp); mul_atv(&tmp, &mut v);
        mul_av(&v, &mut tmp); mul_atv(&tmp, &mut u);
    }
    let (mut vbv, mut vv) = (0.0, 0.0);
    for i in 0..N { vbv += u[i] * v[i]; vv += v[i] * v[i]; }
    println!("{}", ((vbv / vv as f64).sqrt() * 1e9).floor() as i64);
}
