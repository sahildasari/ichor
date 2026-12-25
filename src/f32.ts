// Correctly rounded conversions to f32.
//
// JavaScript only has f64 arithmetic. Rounding a decimal literal (or a big integer) to f64 and
// then to f32 rounds twice, and gives the wrong answer when the f64 lands exactly on the
// midpoint of two neighbouring f32 values. These functions decide such cases with exact
// integer arithmetic. The results are f32 values held in a JS number.

const buf = new DataView(new ArrayBuffer(8));

/** The f32 next to `f` in the direction of `toward` (which is not `f`). */
function neighbour(f: number, toward: number): number {
  if (f === Infinity) return 3.4028234663852886e38;
  if (f === -Infinity) return -3.4028234663852886e38;
  if (f === 0) return toward > 0 ? 1.401298464324817e-45 : -1.401298464324817e-45;
  buf.setFloat32(0, f);
  const bits = buf.getUint32(0);
  // away from zero: the bit pattern grows
  const away = f > 0 === toward > f;
  buf.setUint32(0, away ? bits + 1 : bits - 1);
  return buf.getFloat32(0);
}

/** A finite f64 as the exact fraction num / 2^shift (shift >= 0). */
function exact(x: number): { num: bigint; shift: bigint } {
  buf.setFloat64(0, x);
  const hi = buf.getUint32(0);
  const lo = buf.getUint32(4);
  const exp = (hi >>> 20) & 0x7ff;
  let mant = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
  if (exp !== 0) mant |= 1n << 52n;
  const e = BigInt((exp === 0 ? 1 : exp) - 1075);
  if (hi >>> 31) mant = -mant;
  return e >= 0n ? { num: mant << e, shift: 0n } : { num: mant, shift: -e };
}

/**
 * The f32 nearest to the exact value num / den (den > 0), ties to even. `x` is that value
 * correctly rounded to f64.
 */
function roundExact(num: bigint, den: bigint, x: number): number {
  const f = Math.fround(x);
  if (f === x || Number.isNaN(x) || !Number.isFinite(x)) return f;
  const g = neighbour(f, x);
  // f and g are neighbouring f32 values (or the largest one and infinity): the midpoint is an f64
  const mid = Number.isFinite(f) ? f / 2 + g / 2 : g + (g > 0 ? 2 ** 103 : -(2 ** 103));
  if (x !== mid) return f;
  // x sits on the midpoint: the exact value says which side it really is on
  const m = exact(x);
  const lhs = num << m.shift; // num / den  vs  m.num / 2^shift
  const rhs = m.num * den;
  if (lhs === rhs) return f; // a true tie: Math.fround chose the even one
  const above = lhs > rhs;
  const pick = above === g > f ? g : f;
  return Number.isFinite(f) ? pick : above === f > 0 ? f : g;
}

/** A decimal literal (`digits[.digits][e[+-]digits]`, optional leading `-`) as the nearest f32. */
export function f32FromDecimal(text: string): number {
  const m = /^(-?)([0-9]*)(?:\.([0-9]*))?(?:[eE]([+-]?[0-9]+))?$/.exec(text);
  const x = Number(text);
  if (!m || !Number.isFinite(x)) return Math.fround(x);
  const frac = m[3] ?? "";
  let exp = Number(m[4] ?? "0") - frac.length;
  // far outside the f32 range: no midpoint can be involved (and the powers would be huge)
  if (!Number.isFinite(exp) || Math.abs(exp) > 5000) return Math.fround(x);
  let num = BigInt((m[2] ?? "") + frac || "0");
  if (m[1] === "-") num = -num;
  let den = 1n;
  if (exp >= 0) num *= 10n ** BigInt(exp);
  else den = 10n ** BigInt(-exp);
  exp = 0;
  return roundExact(num, den, x);
}

/** An integer as the nearest f32 (what a C cast does at run time). */
export function f32FromBigInt(v: bigint): number {
  return roundExact(v, 1n, Number(v));
}
