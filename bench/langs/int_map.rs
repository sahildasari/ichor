// Same operations as ../int_map.ic on std's HashMap (SipHash, like Ichor's Map).
use std::collections::HashMap;
fn rng(s: &mut u64) -> u64 {
    *s = s.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
    *s >> 33
}
fn main() {
    let mut s = 42;
    let mut m: HashMap<u64, u64> = HashMap::new();
    for _ in 0..3_000_000 { *m.entry(rng(&mut s) % 500_000).or_insert(0) += 1; }
    let mut hits = 0u64;
    for _ in 0..3_000_000 { if let Some(n) = m.get(&(rng(&mut s) % 1_000_000)) { hits += n; } }
    let mut mix = 0u64;
    for _ in 0..10 { for (k, v) in &m { mix = mix.wrapping_add(k * v); } }
    let mut gone = 0u64;
    for _ in 0..1_000_000 { if m.remove(&(rng(&mut s) % 500_000)).is_some() { gone += 1; } }
    println!("{hits}\n{mix}\n{gone}\n{}", m.len());
}
