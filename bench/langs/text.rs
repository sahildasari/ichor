// Same text and the same passes as ../text.ic.
fn main() {
    let mut text = String::new();
    let mut s: u64 = 7;
    for i in 0..400_000u64 {
        s = s.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        text.push_str(&format!("{i},item{},{}\n", s >> 50, s >> 40));
    }
    let (mut sum, mut longest, mut sevens) = (0u64, 0usize, 0u64);
    for _ in 0..5 {
        for line in text.lines() {
            let mut fields = line.split(',');
            let _id = fields.next().unwrap();
            let name = fields.next().unwrap();
            let n: u64 = fields.next().unwrap().parse().unwrap();
            sum += n;
            longest = longest.max(name.len());
        }
        for b in text.bytes() { if b == b'7' { sevens += 1; } }
    }
    println!("{}\n{sum}\n{longest}\n{sevens}", text.len());
}
