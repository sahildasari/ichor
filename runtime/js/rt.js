// The runtime of a program compiled to JavaScript (src/emit_js.ts): what runtime/ic_*.c is to
// the C backend. The website puts it in front of the program and runs both in a sandbox
// (site/src/play/sandbox.js); tests/js.mjs runs them in Node.
//
// It is a script, not a module, and refers to nothing outside itself but `$host`:
//   out(text), err(text)      what the program prints
//   readLine()                a promise of one line, or of null at the end of the input
//   args, env                 the arguments (list of str) and the environment (list of [name, value])
//   files                     a Map from path to contents: all the files there are
//
// How values look:
//   integers      a number while |n| < 2^53, else a BigInt: every value has one form, so `===`
//                 and `<` work on both
//   str           a string with one char per byte of the UTF-8 text: lengths, slices and
//                 comparisons are those of bytes
//   struct        an object with a field `_name` per field; tuple: an array
//   enum          { t: index of the variant, _0: .. }
//   List          an array; Map and Set: $Map or $HMap; Box: { v }
//   a place passed with `&`: the object itself if its type is changed in place (a struct, list,
//                 map .. that is not Copy), else an object whose `v` reads and writes the place
// Copy structs, tuples and enums never change: writing to a field makes a new value.

"use strict";

class $Panic {
  constructor(text, loc) {
    this.text = text;
    this.loc = loc;
  }
}
/** A test that failed: an assertion, or an error it did not handle. */
class $Failed extends $Panic {}
class $Exit {
  constructor(status) {
    this.status = status;
  }
}
/** What a function that raised an error returns. */
class $Err {
  constructor(e, k) {
    this.e = e;
    this.k = k;
  }
}
/** A place inside an object: `o[k]`. */
class $Ref {
  constructor(o, k) {
    this.o = o;
    this.k = k;
  }
  get v() {
    return this.o[this.k];
  }
  set v(x) {
    this.o[this.k] = x;
  }
}

function $panic(text, loc) {
  throw new $Panic(text, loc);
}

// ---------------------------------------------------------------- text

function $enc(s) {
  if (/^[\0-\x7f]*$/.test(s)) return s;
  const bytes = new TextEncoder().encode(s);
  let out = "";
  for (let i = 0; i < bytes.length; i += 8192) out += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
  return out;
}

function $dec(s) {
  if (/^[\0-\x7f]*$/.test(s)) return s;
  const bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

/** One char as text. */
function $ch(c) {
  if (c < 0x80) return String.fromCharCode(c);
  if (c < 0x800) return String.fromCharCode(0xc0 | (c >> 6), 0x80 | (c & 63));
  if (c < 0x10000) return String.fromCharCode(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  return String.fromCharCode(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
}

function $chars(s) {
  const out = [];
  for (let i = 0; i < s.length; ) {
    const b = s.charCodeAt(i);
    if (b < 0x80) {
      out.push(b);
      i += 1;
    } else if (b < 0xe0) {
      out.push(((b & 31) << 6) | (s.charCodeAt(i + 1) & 63));
      i += 2;
    } else if (b < 0xf0) {
      out.push(((b & 15) << 12) | ((s.charCodeAt(i + 1) & 63) << 6) | (s.charCodeAt(i + 2) & 63));
      i += 3;
    } else {
      out.push(((b & 7) << 18) | ((s.charCodeAt(i + 1) & 63) << 12) | ((s.charCodeAt(i + 2) & 63) << 6) | (s.charCodeAt(i + 3) & 63));
      i += 4;
    }
  }
  return out;
}

function $from_chars(cs) {
  let out = "";
  for (const c of cs) out += $ch(c);
  return out;
}

function $bytes(s) {
  const out = [];
  for (let i = 0; i < s.length; i++) out.push(s.charCodeAt(i));
  return out;
}

/** The bytes as text, or null if they are not UTF-8. */
function $from_utf8(bs) {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bs));
  } catch {
    return null;
  }
  let out = "";
  for (let i = 0; i < bs.length; i += 8192) out += String.fromCharCode.apply(null, bs.slice(i, i + 8192));
  return out;
}

const $trim = (s) => s.replace(/^[ \t\n\r\v\f]+/, "").replace(/[ \t\n\r\v\f]+$/, "");
const $upper = (s) => s.replace(/[a-z]+/g, (w) => w.toUpperCase());
const $lower = (s) => s.replace(/[A-Z]+/g, (w) => w.toLowerCase());

function $repeat(s, n, loc) {
  if (s.length === 0) return "";
  if (typeof n !== "number" || s.length * n > 0x1fffffe8) $panic("repeat: the result is too large", loc);
  return s.repeat(n);
}

const $replace = (s, from, to) => (from === "" ? s : s.split(from).join(to));

function $slice(s, a, b, loc) {
  if (a > b || b > s.length) $panic(`slice ${a}..${b} is out of range for a string of length ${s.length}`, loc);
  if ((s.charCodeAt(a) & 0xc0) === 0x80 || (s.charCodeAt(b) & 0xc0) === 0x80) $panic("slice is not on a char boundary", loc);
  return s.slice(a, b);
}

function $byte(s, i, loc) {
  if (i < s.length) return s.charCodeAt(i);
  return $panic(`index out of bounds: byte ${i} of a string of length ${s.length}`, loc);
}

const $split = (s, by) => (by === "" ? $chars(s).map($ch) : s.split(by));

function $lines(s) {
  if (s === "") return [];
  const out = s.split("\n");
  if (out[out.length - 1] === "") out.pop();
  return out.map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
}

function $find(s, what) {
  const i = s.indexOf(what);
  return i < 0 ? null : i;
}

function $join(xs, sep, loc) {
  let n = 0;
  for (const x of xs) n += x.length + sep.length;
  if (n > 0x1fffffe8) $panic("out of memory", loc);
  return xs.join(sep);
}

// ---------------------------------------------------------------- integers

const $MAX = Number.MAX_SAFE_INTEGER;
const $POW2 = Array.from({ length: 65 }, (_, i) => 2 ** i);
const $over = (loc) => $panic("integer overflow", loc);

/** A BigInt in the form that values have. */
const $n = (b) => (b <= 9007199254740991n && b >= -9007199254740991n ? Number(b) : b);

const $I64_MIN = -(1n << 63n);
const $I64_MAX = (1n << 63n) - 1n;
const $U64_MAX = (1n << 64n) - 1n;
const $checked_i64 = (b, loc) => (b < $I64_MIN || b > $I64_MAX ? $over(loc) : $n(b));
const $checked_u64 = (b, loc) => (b < 0n || b > $U64_MAX ? $over(loc) : $n(b));

function $add_i64(a, b, loc) {
  if (typeof a === "number" && typeof b === "number") {
    const r = a + b;
    if (r <= $MAX && r >= -$MAX) return r;
  }
  return $checked_i64(BigInt(a) + BigInt(b), loc);
}
function $sub_i64(a, b, loc) {
  if (typeof a === "number" && typeof b === "number") {
    const r = a - b;
    if (r <= $MAX && r >= -$MAX) return r;
  }
  return $checked_i64(BigInt(a) - BigInt(b), loc);
}
function $mul_i64(a, b, loc) {
  if (typeof a === "number" && typeof b === "number") {
    const r = a * b;
    if (r <= $MAX && r >= -$MAX) return r + 0;
  }
  return $checked_i64(BigInt(a) * BigInt(b), loc);
}
function $add_u64(a, b, loc) {
  if (typeof a === "number" && typeof b === "number") {
    const r = a + b;
    if (r <= $MAX) return r;
  }
  return $checked_u64(BigInt(a) + BigInt(b), loc);
}
function $sub_u64(a, b, loc) {
  if (typeof a === "number" && typeof b === "number") {
    const r = a - b;
    if (r >= 0) return r;
    return $over(loc);
  }
  return $checked_u64(BigInt(a) - BigInt(b), loc);
}
function $mul_u64(a, b, loc) {
  if (typeof a === "number" && typeof b === "number") {
    const r = a * b;
    if (r <= $MAX) return r;
  }
  return $checked_u64(BigInt(a) * BigInt(b), loc);
}

/** 32 bits and less: the result is exact enough to tell whether it is in range. */
function $small(r, min, max, loc) {
  if (r >= min && r <= max) return r + 0;
  return $over(loc);
}

function $div(a, b, max, loc) {
  if (typeof a === "number" && typeof b === "number") {
    if (b === 0) $panic("division by zero", loc);
    const r = Math.trunc(a / b) + 0;
    if (r > max) $over(loc);
    // a quotient this large can be rounded up to the next integer
    return r > 4503599627370496 || r < -4503599627370496 ? Number(BigInt(a) / BigInt(b)) : a - r * b === a % b ? r : Number(BigInt(a) / BigInt(b));
  }
  if (b === 0) $panic("division by zero", loc);
  const r = BigInt(a) / BigInt(b);
  return r > BigInt(max) ? $over(loc) : $n(r);
}

function $rem(a, b, loc) {
  if (b === 0) $panic("division by zero", loc);
  if (typeof a === "number" && typeof b === "number") return (a % b) + 0;
  return $n(BigInt(a) % BigInt(b));
}

function $neg(a, max, loc) {
  if (typeof a === "number") return -a > max ? $over(loc) : 0 - a;
  return -a > BigInt(max) ? $over(loc) : $n(-a);
}

/** Two's complement truncation. */
function $wrap(a, bits, signed) {
  if (typeof a === "number") {
    if (bits === 32) return signed ? a | 0 : a >>> 0;
    if (bits === 8) return signed ? (a << 24) >> 24 : a & 255;
    if (bits === 16) return signed ? (a << 16) >> 16 : a & 65535;
    if (signed || a >= 0) return a;
  }
  return $n(signed ? BigInt.asIntN(bits, BigInt(a)) : BigInt.asUintN(bits, BigInt(a)));
}
/** `a +% b` and so on: `r` is the result in floating point, right if it is small. */
function $wadd(a, b, bits, signed) {
  if (typeof a === "number" && typeof b === "number") {
    const r = a + b;
    if (r <= $MAX && r >= -$MAX) return $wrap(r, bits, signed);
  }
  return $wrap(BigInt(a) + BigInt(b), bits, signed);
}
function $wsub(a, b, bits, signed) {
  if (typeof a === "number" && typeof b === "number") {
    const r = a - b;
    if (r <= $MAX && r >= -$MAX) return $wrap(r, bits, signed);
  }
  return $wrap(BigInt(a) - BigInt(b), bits, signed);
}
function $wmul(a, b, bits, signed) {
  if (typeof a === "number" && typeof b === "number") {
    const r = a * b;
    if (r <= $MAX && r >= -$MAX) return $wrap(r + 0, bits, signed);
  }
  return $wrap(BigInt(a) * BigInt(b), bits, signed);
}

/** The halves of a number from 0 to 2^53. */
const $hi = (a) => Math.floor(a / 4294967296);
const $join32 = (hi, lo) => (hi >>> 0) * 4294967296 + (lo >>> 0);
const $isInt = (a) => typeof a === "number" && (a | 0) === a;
const $isNat = (a, b) => typeof a === "number" && typeof b === "number" && a >= 0 && b >= 0;

function $and(a, b) {
  if ($isInt(a) && $isInt(b)) return a & b;
  if ($isNat(a, b)) return $join32($hi(a) & $hi(b), a & b);
  return $n(BigInt(a) & BigInt(b));
}
function $or(a, b) {
  if ($isInt(a) && $isInt(b)) return a | b;
  if ($isNat(a, b)) return $join32($hi(a) | $hi(b), a | b);
  return $n(BigInt(a) | BigInt(b));
}
function $xor(a, b) {
  if ($isInt(a) && $isInt(b)) return a ^ b;
  if ($isNat(a, b)) return $join32($hi(a) ^ $hi(b), a ^ b);
  return $n(BigInt(a) ^ BigInt(b));
}
function $shl(a, n, bits, signed, loc) {
  if (!(n >= 0 && n < bits)) $panic("shift count out of range", loc);
  if (typeof a === "number") {
    const r = a * $POW2[n];
    if (r <= $MAX && r >= -$MAX) return $wrap(r, bits, signed);
  }
  return $wrap(BigInt(a) << BigInt(n), bits, signed);
}
function $shr(a, n, bits, loc) {
  if (!(n >= 0 && n < bits)) $panic("shift count out of range", loc);
  if (typeof a === "number") return Math.floor(a / $POW2[n]);
  return $n(a >> BigInt(n));
}
const $not = (a, bits, signed) => (typeof a === "number" && signed ? -1 - a : $wrap(-1n - BigInt(a), bits, signed));

function $pow(a, n, min, max, loc) {
  const r = typeof a === "number" ? Math.pow(a, n) : NaN;
  if (r <= $MAX && r >= -$MAX) return $small(r, min, max, loc);
  let b = BigInt(a);
  // |a| >= 2 here, or the power would be small
  if (n > 64) return $over(loc);
  b = b ** BigInt(n);
  return b < BigInt(min) || b > BigInt(max) ? $over(loc) : $n(b);
}
const $abs = (a, max, loc) => (a < 0 ? $neg(a, max, loc) : a);
const $min = (a, b) => (b < a ? b : a);
const $max = (a, b) => (b > a ? b : a);
function $clamp(a, lo, hi, loc) {
  if (!(lo <= hi)) $panic("clamp: the lower bound is greater than the upper bound", loc);
  return a < lo ? lo : a > hi ? hi : a;
}
const $inc = (a) => (typeof a === "number" && a < $MAX ? a + 1 : $n(BigInt(a) + 1n));

/** Float to integer: toward zero, the nearest bound when out of range, 0 for NaN. */
function $sat_f(x, min, max) {
  if (x !== x) return 0;
  const r = Math.trunc(x) + 0;
  if (r <= $MAX && r >= -$MAX) return r < min ? min : r > max ? max : r;
  if (r === Infinity) return max;
  if (r === -Infinity) return min;
  const b = BigInt(r);
  return b < BigInt(min) ? min : b > BigInt(max) ? max : $n(b);
}
const $fits_i = (a, min, max) => a >= min && a <= max;
const $fits_f = (x, min, max) => Number.isInteger(x) && BigInt(x) >= BigInt(min) && BigInt(x) <= BigInt(max);
const $fits_char = (a) => (a >= 0 && a < 0xd800) || (a >= 0xe000 && a <= 0x10ffff);
/** Is the number exactly a float with this many bits? */
function $fits_float(a, bits) {
  if (typeof a === "number") return bits === 64 || a !== a || Math.fround(a) === a;
  return BigInt(bits === 32 ? $f32(a) : Number(a)) === a;
}

/** The f32 nearest to an integer. */
function $f32(a) {
  if (typeof a === "number") return Math.fround(a);
  // to a double first: the bits it would drop are kept as a last bit that says "more"
  const neg = a < 0n;
  let m = neg ? -a : a;
  let shift = 0;
  while (m >= 1n << 40n) {
    m = (m >> 1n) | (m & 1n);
    shift++;
  }
  const r = Math.fround(Number(m) * $POW2[shift]);
  return neg ? -r : r;
}

function $parse_int(s, min, max) {
  if (!/^[+-]?[0-9]+$/.test(s)) return null;
  const b = BigInt(s[0] === "+" ? s.slice(1) : s);
  return b < BigInt(min) || b > BigInt(max) ? null : $n(b);
}
function $parse_float(s, bits) {
  if (s.length > 400 || !/^[+-]?([0-9]+\.?[0-9]*|\.[0-9]+)([eE][+-]?[0-9]+)?$/.test(s)) return null;
  const x = Number(s);
  return bits === 32 ? Math.fround(x) : x;
}

// ---------------------------------------------------------------- floats

function $show_f64(x) {
  if (x !== x) return "NaN";
  if (x === Infinity) return "inf";
  if (x === -Infinity) return "-inf";
  if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
  const s = String(x);
  if (s.includes("e")) return s.replace("e+", "e");
  return s.includes(".") ? s : s + ".0";
}
function $show_f32(x) {
  if (!Number.isFinite(x) || x === 0) return $show_f64(x);
  for (let p = 1; p < 9; p++) {
    const y = Number(x.toPrecision(p));
    if (Math.fround(y) === x) return $show_f64(y);
  }
  return $show_f64(Number(x.toPrecision(9)));
}
function $round(x) {
  const t = Math.trunc(x);
  return Math.abs(x - t) >= 0.5 ? t + Math.sign(x) : t;
}
const $fmin = (a, b) => (a !== a ? b : b !== b ? a : Math.min(a, b));
const $fmax = (a, b) => (a !== a ? b : b !== b ? a : Math.max(a, b));
/** C's `pow`: 1 to any power is 1, and so is -1 to an infinite one. */
const $fpow = (a, b) => (a === 1 || (a === -1 && (b === Infinity || b === -Infinity)) ? 1 : Math.pow(a, b));

// ---------------------------------------------------------------- lists

const $oob = (what, i, n, loc) => $panic(`${what}: the index is ${i} but the length is ${n}`, loc);

function $at(xs, i, loc) {
  if (i < xs.length) return xs[i];
  return $oob("index out of range", i, xs.length, loc);
}
function $put(xs, i, v, loc) {
  if (i < xs.length) xs[i] = v;
  else $oob("index out of range", i, xs.length, loc);
}
function $check(xs, i, loc) {
  if (!(i < xs.length)) $oob("index out of range", i, xs.length, loc);
  return i;
}
function $ref_at(xs, i, loc) {
  return new $Ref(xs, $check(xs, i, loc));
}
/**
 * The most elements that a list or a map grows to. A browser may answer a program without memory by
 * ending the whole page, so a loop that never stops adding has to end before that.
 */
const $MOST = 8_000_000;
const $full = () => $panic(`out of memory: in the browser a list or a map holds at most ${$MOST} elements`, "runtime");
const $push = (xs, v) => {
  if (xs.push(v) > $MOST) $full();
};
function $filled(n, v, clone) {
  if (n > $MOST) $full();
  const out = [];
  if (n > 0) for (let i = 1; i < n; i++) out.push(clone(v));
  if (n > 0) out.push(v);
  return out;
}
function $insert(xs, i, v, loc) {
  if (i > xs.length) $oob("insert index out of range", i, xs.length, loc);
  xs.splice(i, 0, v);
  if (xs.length > $MOST) $full();
}
function $remove(xs, i, loc) {
  if (!(i < xs.length)) $oob("remove index out of range", i, xs.length, loc);
  return i === xs.length - 1 ? xs.pop() : xs.splice(i, 1)[0];
}
function $truncate(xs, n) {
  if (n < xs.length) xs.length = n;
}
function $swap_at(xs, i, j, loc) {
  if (!(i < xs.length)) $oob("swap index out of range", i, xs.length, loc);
  if (!(j < xs.length)) $oob("swap index out of range", j, xs.length, loc);
  const t = xs[i];
  xs[i] = xs[j];
  xs[j] = t;
}
function $extend(xs, ys) {
  if (xs.length + ys.length > $MOST) $full();
  for (let i = 0; i < ys.length; i++) xs.push(ys[i]);
}
/** The new contents of a list (or tuple) that somebody else holds. */
function $into_list(xs, ys) {
  if (xs === ys) return;
  xs.length = ys.length;
  for (let i = 0; i < ys.length; i++) xs[i] = ys[i];
}
/** The new contents of a struct, map .. that somebody else holds. */
function $into(a, b) {
  Object.assign(a, b);
}
function $copy_to(xs, ys, from, to, n) {
  for (let i = 0; i < n; i++) ys[to + i] = xs[from + i];
}
function $move_down(xs, i, at) {
  const v = xs[i];
  for (let k = i; k > at; k--) xs[k] = xs[k - 1];
  xs[at] = v;
}
const $cmp = (a, b) => (a > b ? 1 : 0) - (a < b ? 1 : 0);

// ---------------------------------------------------------------- maps and sets
//
// An entry is { k, v }, and stands for the address of the value in the prelude's methods
// (`__find` and so on): a missing one is 0. Both kinds keep the order of insertion.

/** For keys whose `==` is that of `key(k)`: a number or a string made from the key. */
class $Map {
  constructor(key) {
    this.key = key;
    this.m = new Map();
  }
  get size() {
    return this.m.size;
  }
  entries() {
    return this.m.values();
  }
  find(k) {
    return this.m.get(this.key === null ? k : this.key(k)) ?? 0;
  }
  /** The entry of the key, made with `k` and `v` if there is none. */
  entry(k, v) {
    const key = this.key === null ? k : this.key(k);
    let e = this.m.get(key);
    if (e === undefined) {
      if (this.m.size >= $MOST) $full();
      this.m.set(key, (e = { k, v }));
    }
    return e;
  }
  put(k, v) {
    const key = this.key === null ? k : this.key(k);
    const e = this.m.get(key);
    if (e === undefined) {
      if (this.m.size >= $MOST) $full();
      this.m.set(key, { k, v });
    }
    else e.v = v;
  }
  /** As a `Set`: was the key new? */
  add(k) {
    const n = this.m.size;
    this.entry(k, undefined);
    return this.m.size > n;
  }
  delete(k) {
    return this.m.delete(this.key === null ? k : this.key(k));
  }
  clear() {
    this.m.clear();
  }
  empty() {
    return new $Map(this.key);
  }
}

/** For keys with a hand-written `Eq` or `Hash`: `hash` gives a string. */
class $HMap {
  constructor(hash, eq) {
    this.hash = hash;
    this.eq = eq;
    this.buckets = new Map();
    this.all = new Set();
  }
  get size() {
    return this.all.size;
  }
  entries() {
    return this.all.values();
  }
  find(k) {
    for (const e of this.buckets.get(this.hash(k)) ?? []) if (this.eq(e.k, k)) return e;
    return 0;
  }
  entry(k, v) {
    const h = this.hash(k);
    let bucket = this.buckets.get(h);
    if (bucket === undefined) this.buckets.set(h, (bucket = []));
    if (this.all.size >= $MOST) $full();
    for (const e of bucket) if (this.eq(e.k, k)) return e;
    const e = { k, v };
    bucket.push(e);
    this.all.add(e);
    return e;
  }
  put(k, v) {
    this.entry(k, v).v = v;
  }
  add(k) {
    const n = this.all.size;
    this.entry(k, undefined);
    return this.all.size > n;
  }
  delete(k) {
    const e = this.find(k);
    if (e === 0) return false;
    const bucket = this.buckets.get(this.hash(k));
    bucket.splice(bucket.indexOf(e), 1);
    return this.all.delete(e);
  }
  clear() {
    this.buckets.clear();
    this.all.clear();
  }
  empty() {
    return new $HMap(this.hash, this.eq);
  }
}

function $map_at(m, k, loc) {
  const e = m.find(k);
  return e === 0 ? $panic("key not found in the map", loc) : e;
}
function $take(m, e) {
  m.delete(e.k);
  return e.v;
}
function $clone_map(m, key, val) {
  const out = m.empty();
  for (const e of m.entries()) out.entry(key(e.k), val(e.v));
  return out;
}
function $eq_map(a, b, eq) {
  if (a.size !== b.size) return false;
  for (const e of a.entries()) {
    const f = b.find(e.k);
    if (f === 0 || !eq(e.v, f.v)) return false;
  }
  return true;
}
const $same = (v) => v;
const $yes = () => true;

const $hash_str = (h, s) => {
  h.s += `${s.length}:${s}`;
};
/** `Hasher`: the text of everything it was given. The number that `finish` makes of it is FNV-1a. */
function $finish(h) {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < h.s.length; i++) {
    const c = h.s.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x01000197) ^ (a >>> 13);
  }
  return $n((BigInt(a >>> 0) << 32n) | BigInt(b >>> 0));
}

// ---------------------------------------------------------------- function values

/** A copy of a value that holds a function copies what the function owns. */
const $clone_fn = (f) => (f.$clone ? f.$clone() : f);
const $BUSY = "a closure that modifies its captured values was called while it was already running";

// ---------------------------------------------------------------- tasks
//
// Tasks take turns on one thread. A function that may have to wait is a generator; it waits by
// noting where it can be woken and yielding. `$cur` is the task that runs.

let $cur = null;
const $ready = { items: [], at: 0 };
/** How many tasks sleep or wait for input: the program goes on when one of them is woken. */
let $outside = 0;
let $wakeUp = null;

function $task(gen, group) {
  return { gen, group, cancelled: group !== null && group.cancelled, groups: [], parked: null, stop: null, done: false, value: undefined };
}
function $enqueue(t) {
  $ready.items.push(t);
  if ($wakeUp !== null) {
    const f = $wakeUp;
    $wakeUp = null;
    f();
  }
}
function $next() {
  const t = $ready.items[$ready.at];
  $ready.items[$ready.at++] = null;
  if ($ready.at > 1024 && $ready.at * 2 > $ready.items.length) {
    $ready.items.splice(0, $ready.at);
    $ready.at = 0;
  }
  return t;
}
/** Runs tasks until `t` has ended or all of them wait. */
function $drain(t) {
  while (!t.done && $ready.at < $ready.items.length) {
    const next = $next();
    $cur = next;
    const r = next.gen.next();
    if (r.done) {
      next.done = true;
      next.value = r.value;
      if (next.group !== null) $ended(next);
    }
  }
}
/** The current task waits in `list`. */
function $park(list) {
  $cur.parked = list;
  list.push($cur);
}
function $wake(list) {
  const t = list.shift();
  if (t === undefined) return;
  t.parked = null;
  $enqueue(t);
}

function $group() {
  const g = { cancelled: $cur.cancelled, tasks: [], left: 0, waiter: [], onEnd: null };
  $cur.groups.push(g);
  return g;
}
function $spawn(g, body, captured) {
  const t = $task(body(...captured), g);
  g.tasks.push(t);
  g.left++;
  $enqueue(t);
  return t;
}
function $ended(t) {
  const g = t.group;
  g.left--;
  if (g.onEnd !== null) g.onEnd(t);
  if (g.left === 0) $wake(g.waiter);
}
function $cancel(g) {
  g.cancelled = true;
  for (const t of g.tasks) {
    if (t.done) continue;
    t.cancelled = true;
    for (const inner of t.groups) $cancel(inner);
    if (t.stop !== null) t.stop();
    else if (t.parked !== null && t.parked.wakes) {
      t.parked.splice(t.parked.indexOf(t), 1);
      t.parked = null;
      $enqueue(t);
    }
  }
}
function* $wait(g) {
  const owner = $cur;
  while (g.left > 0) {
    $park(g.waiter);
    yield;
  }
  owner.groups.splice(owner.groups.indexOf(g), 1);
}
/** `gather`: the values of all, or the first failure. */
function* $gather(bodies) {
  const g = $group();
  let failed = null;
  g.onEnd = (t) => {
    if (failed === null && t.value instanceof $Err) {
      failed = t.value;
      $cancel(g);
    }
  };
  for (const [body, captured] of bodies) $spawn(g, body, captured);
  yield* $wait(g);
  return failed ?? g.tasks.map((t) => t.value);
}
/** `first`: the value of the task that ends first. */
function* $first(bodies) {
  const g = $group();
  let winner = null;
  g.onEnd = (t) => {
    if (winner === null) {
      winner = t;
      $cancel(g);
    }
  };
  for (const [body, captured] of bodies) $spawn(g, body, captured);
  yield* $wait(g);
  return winner.value;
}
/** Lets the other tasks run: a loop that waits for another task to do something gets there. */
function* $turn() {
  if ($ready.at < $ready.items.length) {
    $enqueue($cur);
    yield;
  }
}
function* $cancelled() {
  if (!$cur.cancelled) yield* $turn();
  return $cur.cancelled;
}

/** Runs a generator where only a plain call fits: a hand-written `cmp` or `show` that waits. */
function $sync(gen) {
  const caller = $cur;
  const t = $task(gen, null);
  t.cancelled = caller !== null && caller.cancelled;
  $enqueue(t);
  $drain(t);
  $cur = caller;
  if (!t.done) $panic("a method of `Ord`, `Eq`, `Hash` or `Show` waits for a task that waits for it", "runtime");
  return t.value;
}

function $waiters() {
  const list = [];
  list.wakes = true; // cancelling the task ends the wait
  return list;
}

const $channel = (cap) => ({ cap, items: [], at: 0, closed: false, senders: $waiters(), receivers: $waiters() });
function* $send(c, v) {
  for (;;) {
    if (c.closed) return false;
    if (c.cap === 0 || c.items.length - c.at < c.cap) {
      c.items.push(v);
      $wake(c.receivers);
      return true;
    }
    if ($cur.cancelled) return false;
    $park(c.senders);
    yield;
  }
}
/** An element that is there already, or undefined. */
function $poll(c) {
  if (c.at === c.items.length) return undefined;
  const v = [c.items[c.at]];
  c.items[c.at++] = undefined;
  if (c.at > 1024 && c.at * 2 > c.items.length) {
    c.items.splice(0, c.at);
    c.at = 0;
  }
  $wake(c.senders);
  return v;
}
function* $recv(c) {
  for (;;) {
    const v = $poll(c);
    if (v !== undefined) return { t: 1, _0: v[0] };
    if (c.closed || $cur.cancelled) return $V[0];
    $park(c.receivers);
    yield;
  }
}
function* $try_recv(c) {
  let v = $poll(c);
  if (v === undefined) {
    yield* $turn();
    v = $poll(c);
  }
  return v === undefined ? $V[0] : { t: 1, _0: v[0] };
}
function $close(c) {
  c.closed = true;
  while (c.senders.length > 0) $wake(c.senders);
  while (c.receivers.length > 0) $wake(c.receivers);
}

/** `Mutex`, and the handlers of a `with` (which a task may enter again). */
const $mutex = (v) => ({ box: { v }, owner: null, depth: 0, waiters: [] });
function* $lock(m) {
  if (m.owner === $cur) $panic("Mutex is already locked by this task", "runtime");
  while (m.owner !== null) {
    $park(m.waiters);
    yield;
  }
  m.owner = $cur;
  return m.box;
}
function $unlock(m) {
  m.owner = null;
  $wake(m.waiters);
}
function* $exclusive(m, gen) {
  const me = $cur;
  if (m.owner !== me) yield* $lock(m);
  m.depth++;
  const r = yield* gen;
  if (--m.depth === 0) $unlock(m);
  return r;
}

function* $load(a) {
  yield* $turn();
  return a.v;
}
const $atomic_add = (a, n) => (a.v = $add_atomic(a.v, n));
function $add_atomic(a, b) {
  const r = BigInt(a) + BigInt(b);
  return r < $I64_MIN || r > $I64_MAX ? $panic("Atomic.add overflow", "runtime") : $n(r);
}

function* $sleep(ms) {
  const me = $cur;
  if (me.cancelled) return;
  $outside++;
  const wake = () => {
    clearTimeout(timer);
    me.stop = null;
    $outside--;
    $enqueue(me);
  };
  const timer = setTimeout(wake, Math.min(Number(ms), 2147483647));
  me.stop = wake;
  yield;
}

let $lineBefore = Promise.resolve();
function* $read_line() {
  const me = $cur;
  let line;
  $outside++;
  $lineBefore = $lineBefore.then(() => $host.readLine()).then((l) => {
    line = l;
    $outside--;
    $enqueue(me);
  });
  yield;
  return line === null || line === undefined ? $V[0] : { t: 1, _0: $enc(line) };
}

// ---------------------------------------------------------------- the host interfaces

/** The variants without fields, by index. */
const $V = Array.from({ length: 256 }, (_, t) => Object.freeze({ t }));
const $opt = (v) => (v === null || v === undefined ? $V[0] : { t: 1, _0: v });

/** An `Ordering` from a number. */
const $order = (c) => $V[c < 0 ? 0 : c > 0 ? 2 : 1];
function $exit(status) {
  throw new $Exit(status);
}

// Printed text goes out at once, so that none is lost when the program is stopped: gathering is up to the host.
const $print = (s) => $host.out($dec(s));
const $eprint = (s) => $host.err($dec(s));

function $random_u64() {
  const a = new Uint32Array(2);
  crypto.getRandomValues(a);
  return $n((BigInt(a[0]) << 32n) | BigInt(a[1]));
}

/** A path in the one form that `$host.files` uses: no `.`, no `//`, no `/` at the ends. */
function $path(p) {
  const out = [];
  for (const part of $dec(p).split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out.join("/");
}
function $is_dir(p) {
  const at = $path(p);
  if (p === "") return false;
  if (at === "" || at === "tmp") return true;
  for (const name of $host.files.keys()) if (name.startsWith(at + "/")) return true;
  return false;
}
const $is_file = (p) => p !== "" && !p.endsWith("/") && $host.files.has($path(p));
const $exists = (p) => $is_file(p) || $is_dir(p);
/** Why a path cannot be a file to read, or null. */
function $why_not(p) {
  if (p.includes("\0")) return "the path contains a NUL byte";
  if ($is_file(p)) return null;
  return $is_dir(p) ? "Is a directory" : "No such file or directory";
}
function $fs_read(p, reason) {
  const why = $why_not(p);
  if (why === null) return $opt($enc($host.files.get($path(p))));
  reason.v = why;
  return $V[0];
}
function $fs_write(p, text, append, reason) {
  let why = $why_not(p);
  if (why === "No such file or directory") {
    // a new file: the directory it is in has to be there
    const at = $path(p);
    const dir = at.includes("/") ? at.slice(0, at.lastIndexOf("/")) : "";
    if (p !== "" && !p.endsWith("/") && (dir === "" || $is_dir(dir))) why = null;
  }
  if (why !== null) {
    reason.v = why;
    return false;
  }
  const at = $path(p);
  $host.files.set(at, (append ? ($host.files.get(at) ?? "") : "") + $dec(text));
  return true;
}
function $fs_remove(p, reason) {
  const why = $why_not(p);
  if (why === null) return $host.files.delete($path(p));
  reason.v = why;
  return false;
}
function $fs_list(p, reason) {
  if (!$is_dir(p)) {
    reason.v = $is_file(p) ? "Not a directory" : p.includes("\0") ? "the path contains a NUL byte" : "No such file or directory";
    return $V[0];
  }
  const at = $path(p);
  const names = new Set();
  for (const name of $host.files.keys()) {
    if (at === "") names.add(name.split("/")[0]);
    else if (name.startsWith(at + "/")) names.add(name.slice(at.length + 1).split("/")[0]);
  }
  return $opt([...names].map($enc).sort());
}
function $net_send(status, reason) {
  status.v = 0;
  reason.v = "this page runs programs in a sandbox without network access";
  return $V[0];
}
const $env_args = () => $host.args.map($enc);
function $env_get(name) {
  const found = $host.env.find(([n]) => $enc(n) === name);
  return $opt(found && $enc(found[1]));
}

// ---------------------------------------------------------------- running

function $assert_failed(text, loc, left, right, message) {
  let s = `assertion failed: ${text}`;
  if (message !== null) s += `\n  message: ${message}`;
  if (left !== null) s += `\n  left:  ${left}\n  right: ${right}`;
  throw new $Failed(s, loc);
}

/** Runs one task to its end. Answers how it ended: null, or what it threw. */
async function $run(gen) {
  const main = $task(gen, null);
  $enqueue(main);
  try {
    for (;;) {
      $drain(main);
      if (main.done) return null;
      if ($outside === 0) return new $Panic("every task waits for another one: the program can never go on", "runtime");
      if ($ready.at === $ready.items.length) await new Promise((wake) => ($wakeUp = wake));
    }
  } catch (e) {
    if (e instanceof $Panic || e instanceof $Exit) return e;
    if (e instanceof RangeError && /call stack/i.test(e.message)) return new $Panic("stack overflow", "runtime");
    if (e && e.name === "InternalError" && /recursion/.test(e.message)) return new $Panic("stack overflow", "runtime");
    if (e instanceof RangeError && /(string|array) length/i.test(e.message)) return new $Panic("out of memory", "runtime");
    throw e;
  }
}

/** Runs `main` and answers the exit status. */
async function $start(main) {
  let status = 0;
  const end = await $run(
    (function* () {
      const r = yield* main();
      if (r instanceof $Err) {
        $eprint(`error: ${r.e}\n`);
        status = 1;
      }
    })(),
  );
  if (end instanceof $Exit) return end.status;
  if (end !== null) {
    $eprint(`panic: ${end.text}\n  at ${end.loc}\n`);
    return 70;
  }
  return status;
}

/** `ichor test`: runs every test, says how each went, and answers the exit status. */
async function $test(tests) {
  let failed = 0;
  const indent = (s, by) => s.replace(/\n$/, "").split("\n").map((l) => by + l).join("\n") + "\n";
  for (const [name, body] of tests) {
    const real = { out: $host.out, err: $host.err };
    let printed = "";
    $host.out = $host.err = (s) => void (printed += s);
    let why = null;
    const end = await $run(
      (function* () {
        const r = yield* body();
        if (typeof r === "string") why = r;
      })(),
    );
      Object.assign($host, real);
    $ready.items.length = $ready.at = 0;
    if (end instanceof $Failed) why = `${end.text}\n  at ${end.loc}`;
    else if (end instanceof $Exit) why = `the test called exit(${end.status})`;
    else if (end !== null) why = `panic: ${end.text}\n  at ${end.loc}`;
    if (why === null) {
      $host.out($dec(`ok   ${name}\n`));
      continue;
    }
    failed++;
    $host.out($dec(`FAIL ${name}\n${indent(why, "    ")}`));
    if (printed !== "") $host.out(`    output:\n${indent(printed, "      ")}`);
  }
  $host.out(`tests: ${tests.length - failed} passed, ${failed} failed\n`);
  return failed > 0 ? 1 : 0;
}
