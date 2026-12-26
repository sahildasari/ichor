// Same loops as ../fannkuch.ic.
fn fannkuch(n: usize) -> (i64, i64) {
    let mut perm = vec![0usize; n];
    let mut perm1: Vec<usize> = (0..n).collect();
    let mut count = vec![0usize; n];
    let (mut checksum, mut max_flips, mut perm_count, mut r) = (0i64, 0i64, 0u64, n);
    loop {
        while r != 1 { count[r - 1] = r; r -= 1; }
        perm.copy_from_slice(&perm1);
        let mut flips = 0;
        loop {
            let k = perm[0];
            if k == 0 { break; }
            perm[..=k].reverse();
            flips += 1;
        }
        max_flips = max_flips.max(flips);
        if perm_count % 2 == 0 { checksum += flips } else { checksum -= flips }
        loop {
            if r == n { return (checksum, max_flips); }
            let head = perm1[0];
            for i in 0..r { perm1[i] = perm1[i + 1]; }
            perm1[r] = head;
            count[r] -= 1;
            if count[r] > 0 { break; }
            r += 1;
        }
        perm_count += 1;
    }
}
fn main() {
    let (checksum, max_flips) = fannkuch(10);
    println!("{checksum}\n{max_flips}");
}
