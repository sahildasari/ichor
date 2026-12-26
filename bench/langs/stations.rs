// Same as ../stations.ic: read_line into one buffer, std's HashMap (SipHash, like Ichor's Map).
use std::collections::HashMap;
use std::io::BufRead;
struct Stats { low: i64, sum: i64, high: i64, count: u64 }
fn tenths(s: &str) -> i64 {
    let mut n = 0;
    for b in s.bytes() { if b.is_ascii_digit() { n = n * 10 + (b - b'0') as i64; } }
    if s.starts_with('-') { -n } else { n }
}
fn main() {
    let mut stations: HashMap<String, Stats> = HashMap::new();
    let mut input = std::io::stdin().lock();
    let mut line = String::new();
    while input.read_line(&mut line).unwrap() > 0 {
        let (name, number) = line.trim_end().split_once(';').unwrap();
        let t = tenths(number);
        if let Some(s) = stations.get_mut(name) {
            s.low = s.low.min(t);
            s.high = s.high.max(t);
            s.sum += t;
            s.count += 1;
        } else {
            stations.insert(name.to_string(), Stats { low: t, sum: t, high: t, count: 1 });
        }
        line.clear();
    }
    let mut rows: Vec<_> = stations.iter().collect();
    rows.sort_by_key(|r| r.0);
    for (name, s) in rows { println!("{name} {} {} {} {}", s.low, s.sum, s.high, s.count); }
}
