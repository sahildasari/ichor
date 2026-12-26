// Same data and the same three stable sorts as ../sorting.ic.
fn rng(s: &mut u64) -> u64 {
    *s = s.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
    *s >> 33
}
struct Rec { key: u64, name: String }
fn main() {
    let mut s = 42;
    let mut nums: Vec<u64> = (0..1_000_000).map(|_| rng(&mut s)).collect();
    let mut by_key = nums.clone();
    nums.sort();
    by_key.sort_by(|a, b| (b % 1_000_003).cmp(&(a % 1_000_003)));
    let mut recs: Vec<Rec> = (0..300_000).map(|i| Rec { key: rng(&mut s) % 1000, name: format!("rec {i}") }).collect();
    recs.sort_by(|a, b| a.key.cmp(&b.key));
    let mut words: Vec<String> = (0..300_000).map(|_| format!("w{}", rng(&mut s))).collect();
    words.sort();
    println!("{} {}", nums[1000], nums[999_999]);
    println!("{} {}", by_key[0] % 1_000_003, by_key[999_999] % 1_000_003);
    println!("{} {}", recs[0].name, recs[299_999].name);
    println!("{} {}", words[0], words[299_999]);
}
