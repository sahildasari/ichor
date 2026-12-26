// Same arithmetic as ../spectral_norm.ic. The products stay below 2^31, so `>> 1` is exact.
const a = (i, j) => 1 / ((((i + j) * (i + j + 1)) >> 1) + i + 1);
function mulAv(u, out) {
  for (let i = 0; i < u.length; i++) {
    let sum = 0;
    for (let j = 0; j < u.length; j++) sum += a(i, j) * u[j];
    out[i] = sum;
  }
}
function mulAtv(u, out) {
  for (let i = 0; i < u.length; i++) {
    let sum = 0;
    for (let j = 0; j < u.length; j++) sum += a(j, i) * u[j];
    out[i] = sum;
  }
}
const N = 2000;
const u = new Float64Array(N).fill(1), v = new Float64Array(N), tmp = new Float64Array(N);
for (let r = 0; r < 10; r++) {
  mulAv(u, tmp); mulAtv(tmp, v);
  mulAv(v, tmp); mulAtv(tmp, u);
}
let vbv = 0, vv = 0;
for (let i = 0; i < N; i++) { vbv += u[i] * v[i]; vv += v[i] * v[i]; }
console.log(Math.floor(Math.sqrt(vbv / vv) * 1e9));
