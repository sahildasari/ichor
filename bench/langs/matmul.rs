// Same product as ../matmul.ic: rows in their own vectors, i-k-j order.
fn main() {
    let n = 600;
    let a: Vec<Vec<f64>> = (0..n).map(|i| (0..n).map(|j| (i + j) as f64).collect()).collect();
    let b: Vec<Vec<f64>> = (0..n).map(|i| (0..n).map(|j| (i * j % 7) as f64).collect()).collect();
    let mut c = vec![vec![0.0f64; n]; n];
    for _ in 0..3 {
        for i in 0..n { for k in 0..n {
            let f = a[i][k];
            for (x, y) in c[i].iter_mut().zip(&b[k]) { *x += f * y; }
        } }
    }
    let mut trace = 0.0;
    for i in 0..n { trace += c[i][i]; }
    println!("{}", trace as i64);
}
