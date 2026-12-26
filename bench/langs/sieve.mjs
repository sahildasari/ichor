// Same sieve as ../sieve.ic, one byte per number.
const LIMIT = 10_000_000;
function sieve() {
  const composite = new Uint8Array(LIMIT + 1);
  let count = 0, sum = 0;
  for (let i = 2; i <= LIMIT; i++) {
    if (composite[i] === 0) {
      count++;
      sum += i;
      for (let j = i * i; j <= LIMIT; j += i) composite[j] = 1;
    }
  }
  return [count, sum];
}
let out, rounds = 0;
for (let r = 0; r < 10; r++) { out = sieve(); rounds++; }
console.log(out[0]);
console.log(out[1]);
console.log(rounds);
