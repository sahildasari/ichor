// Same word stream as ../word_count.ic, counted in std's HashMap (SipHash, like Ichor's Map).
use std::collections::HashMap;
fn main() {
    const WORDS: u64 = 3_000_000;
    const VOCAB: u64 = 200_000;
    let mut counts: HashMap<String, u64> = HashMap::new();
    let mut state: u64 = 2463534242;
    let mut word = String::new();
    for _ in 0..WORDS {
        state = state.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        let x = (state >> 33) % VOCAB;
        let mut k = x * x / VOCAB;
        word.clear();
        loop {
            word.push((97 + (k % 26) as u8) as char);
            k /= 26;
            if k == 0 { break; }
        }
        match counts.get_mut(word.as_str()) { // the key is copied on first sight only
            Some(n) => *n += 1,
            None => { counts.insert(word.clone(), 1); }
        }
    }
    println!("{}", counts.len());
    println!("{}", counts.values().max().unwrap());
    println!("{}", counts.values().map(|n| n * n).sum::<u64>());
}
