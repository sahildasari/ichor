// Same word stream as ../word_count.ic, counted in Map. JavaScript has no 64-bit integer
// other than BigInt, which is slow, so the generator works on four 16-bit limbs.
const WORDS = 3_000_000, VOCAB = 200_000;
const limbs = (n) => [0n, 16n, 32n, 48n].map((b) => Number((n >> b) & 0xffffn));
const [m0, m1, m2, m3] = limbs(6364136223846793005n);
const [a0, a1, a2, a3] = limbs(1442695040888963407n);
const counts = new Map();
let s0 = 2463534242 & 0xffff, s1 = 2463534242 >>> 16, s2 = 0, s3 = 0;
for (let n = 0; n < WORDS; n++) {
  let t = s0 * m0 + a0;
  const r0 = t % 65536; t = Math.floor(t / 65536);
  t += s1 * m0 + s0 * m1 + a1;
  const r1 = t % 65536; t = Math.floor(t / 65536);
  t += s2 * m0 + s1 * m1 + s0 * m2 + a2;
  const r2 = t % 65536; t = Math.floor(t / 65536);
  t += s3 * m0 + s2 * m1 + s1 * m2 + s0 * m3 + a3;
  s0 = r0; s1 = r1; s2 = r2; s3 = t % 65536;
  const x = (((s3 * 65536 + s2) >>> 1)) % VOCAB;       // state >> 33
  let k = Math.floor(x * x / VOCAB), word = '';
  do { word += String.fromCharCode(97 + k % 26); k = Math.floor(k / 26); } while (k !== 0);
  counts.set(word, (counts.get(word) ?? 0) + 1);
}
let largest = 0, squares = 0;
for (const c of counts.values()) { if (c > largest) largest = c; squares += c * c; }
console.log(counts.size);
console.log(largest);
console.log(squares);
