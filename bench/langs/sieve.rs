// Same sieve as ../sieve.ic, one byte per number.
fn sieve(limit: usize) -> (u64, u64) {
    let mut composite = vec![false; limit + 1];
    let (mut count, mut sum) = (0u64, 0u64);
    for i in 2..=limit {
        if !composite[i] {
            count += 1;
            sum += i as u64;
            let mut j = i * i;
            while j <= limit { composite[j] = true; j += i; }
        }
    }
    (count, sum)
}
fn main() {
    let (mut out, mut rounds) = ((0, 0), 0);
    for _ in 0..10 { out = sieve(10_000_000); rounds += 1; }
    println!("{}\n{}\n{rounds}", out.0, out.1);
}
