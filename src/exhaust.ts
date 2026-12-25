// Exhaustiveness and reachability of patterns (E0320, E0322, unreachable-arm warning).
//
// The classic matrix algorithm: a set of rows (one per arm, one column per value still to be
// matched) is exhaustive if no value vector escapes every row. `witness` returns such a vector
// (as display strings) or null. Integers and chars are handled as intervals.

import type * as A from "./ast.ts";
import type { Checker } from "./check.ts";
import type { TPat, TArm } from "./tast.ts";
import type { Type, VariantInfo, ConstValue } from "./types.ts";
import { prune, intMin, intMax, fieldTypeIn } from "./types.ts";

type Row = TPat[];

/** A constructor of the first column's type, used to split the matrix. */
type Ctor =
  | { k: "variant"; variant: VariantInfo }
  | { k: "struct" } // structs and tuples: one constructor
  | { k: "bool"; value: boolean }
  | { k: "range"; lo: bigint; hi: bigint }
  | { k: "lit"; value: ConstValue }; // str / float literal

function isWild(p: TPat): boolean {
  return p.kind === "Wild" || p.kind === "Bind";
}

/** Splits rows whose first pattern is an or-pattern into one row per alternative. */
function expandOr(rows: Row[]): Row[] {
  const out: Row[] = [];
  for (const row of rows) {
    const head = row[0];
    if (head && head.kind === "Or") {
      for (const alt of head.alts) out.push(...expandOr([[alt, ...row.slice(1)]]));
    } else {
      out.push(row);
    }
  }
  return out;
}

function fieldTypes(t0: Type, c: Ctor): Type[] {
  const t = prune(t0);
  if (c.k === "variant") return c.variant.fields.map((f) => (t.k === "enum" ? fieldTypeIn(t, f) : f.type));
  if (c.k === "struct") {
    if (t.k === "tuple") return t.elems;
    if (t.k === "struct") return t.decl.fields.map((f) => fieldTypeIn(t, f));
  }
  return [];
}

function charRange(): { lo: bigint; hi: bigint } {
  return { lo: 0n, hi: 0x10ffffn };
}

function typeRange(t: Type): { lo: bigint; hi: bigint } | null {
  if (t.k === "int") return { lo: intMin(t), hi: intMax(t) };
  if (t.k === "char") return charRange();
  return null;
}

function patRange(p: TPat): { lo: bigint; hi: bigint } | null {
  if (p.kind === "Range") return { lo: p.lo, hi: p.hi };
  if (p.kind === "Lit" && (p.value.k === "int" || p.value.k === "char")) {
    const v = BigInt(p.value.v);
    return { lo: v, hi: v };
  }
  return null;
}

/** If `p` (not a wildcard) is built with `c`, returns its sub-patterns; else null. */
function matchCtor(p: TPat, c: Ctor): TPat[] | null {
  switch (c.k) {
    case "variant":
      return p.kind === "Variant" && p.variant === c.variant ? p.fields : null;
    case "struct":
      if (p.kind === "Tuple") return p.elems;
      if (p.kind === "Struct") return p.fields;
      return null;
    case "bool":
      return p.kind === "Lit" && p.value.k === "bool" && p.value.v === c.value ? [] : null;
    case "range": {
      const r = patRange(p);
      return r !== null && r.lo <= c.lo && c.hi <= r.hi ? [] : null;
    }
    case "lit":
      return p.kind === "Lit" && p.value.k === c.value.k && (p.value as { v: unknown }).v === (c.value as { v: unknown }).v
        ? []
        : null;
  }
}

/** The rows that can match a value built with `c`, with the constructor's fields as new columns. */
function specialize(rows: Row[], c: Ctor, arity: number, wild: TPat): Row[] {
  const out: Row[] = [];
  for (const row of rows) {
    const head = row[0]!;
    if (isWild(head)) {
      out.push([...Array<TPat>(arity).fill(wild), ...row.slice(1)]);
      continue;
    }
    const sub = matchCtor(head, c);
    if (sub !== null) out.push([...sub, ...row.slice(1)]);
  }
  return out;
}

function defaultRows(rows: Row[]): Row[] {
  return rows.filter((r) => isWild(r[0]!)).map((r) => r.slice(1));
}

/**
 * The constructors to try for the first column. `complete` says whether they cover the type
 * (if not, values outside them are matched only by wildcard rows).
 */
function ctorsFor(t0: Type, rows: Row[]): { ctors: Ctor[]; complete: boolean } {
  const t = prune(t0);
  switch (t.k) {
    case "enum":
      return { ctors: t.decl.variants.map((variant) => ({ k: "variant" as const, variant })), complete: true };
    case "struct":
    case "tuple":
      return { ctors: [{ k: "struct" }], complete: true };
    case "bool":
      return { ctors: [{ k: "bool", value: true }, { k: "bool", value: false }], complete: true };
    case "int":
    case "char": {
      // split the whole range of the type at every boundary used by the patterns
      const full = typeRange(t)!;
      const cuts = new Set<bigint>([full.lo, full.hi + 1n]);
      // a char is a Unicode scalar value: the surrogates U+D800..=U+DFFF are not chars
      const isChar = t.k === "char";
      if (isChar) {
        cuts.add(0xd800n);
        cuts.add(0xe000n);
      }
      for (const row of rows) {
        const r = patRange(row[0]!);
        if (r) {
          cuts.add(r.lo);
          cuts.add(r.hi + 1n);
        }
      }
      const sorted = [...cuts].filter((c) => c >= full.lo && c <= full.hi + 1n).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const ctors: Ctor[] = [];
      for (let i = 0; i + 1 < sorted.length; i++) {
        if (isChar && sorted[i]! >= 0xd800n && sorted[i]! < 0xe000n) continue;
        ctors.push({ k: "range", lo: sorted[i]!, hi: sorted[i + 1]! - 1n });
      }
      return { ctors, complete: true };
    }
    default: {
      // str, floats: the literals that appear, never complete
      const ctors: Ctor[] = [];
      const seen = new Set<string>();
      for (const row of rows) {
        const h = row[0]!;
        if (h.kind === "Lit" && h.value.k !== "unit") {
          const key = h.value.k + ":" + String(h.value.v);
          if (!seen.has(key)) {
            seen.add(key);
            ctors.push({ k: "lit", value: h.value });
          }
        }
      }
      return { ctors, complete: false };
    }
  }
}

function showChar(cp: bigint): string {
  const n = Number(cp);
  if (n >= 0x20 && n < 0x7f && n !== 0x27 && n !== 0x5c) return `'${String.fromCodePoint(n)}'`;
  return `'\\u{${n.toString(16)}}'`;
}

function showCtor(t0: Type, c: Ctor, args: string[]): string {
  const t = prune(t0);
  switch (c.k) {
    case "variant":
      if (c.variant.shape === "unit") return c.variant.name;
      if (c.variant.shape === "tuple") return `${c.variant.name}(${args.join(", ")})`;
      return args.every((a) => a === "_")
        ? `${c.variant.name} { .. }`
        : `${c.variant.name} { ${c.variant.fields.map((f, i) => `${f.name}: ${args[i]}`).join(", ")} }`;
    case "struct":
      if (t.k === "tuple") return `(${args.join(", ")})`;
      if (t.k === "struct") {
        return args.every((a) => a === "_")
          ? `${t.decl.name} { .. }`
          : `${t.decl.name} { ${t.decl.fields.map((f, i) => `${f.name}: ${args[i]}`).join(", ")} }`;
      }
      return "_";
    case "bool":
      return String(c.value);
    case "range": {
      const sh = (v: bigint): string => (t.k === "char" ? showChar(v) : String(v));
      return c.lo === c.hi ? sh(c.lo) : `${sh(c.lo)}..=${sh(c.hi)}`;
    }
    case "lit":
      return "_";
  }
}

/** A value vector no row matches (as display strings), or null if the rows are exhaustive. */
function witness(rows0: Row[], types: Type[], wild: TPat): string[] | null {
  if (types.length === 0) return rows0.length === 0 ? [] : null;
  const rows = expandOr(rows0);
  const t = types[0]!;
  const rest = types.slice(1);
  const anyCtor = rows.some((r) => !isWild(r[0]!));
  const kind = prune(t).k;
  if (!anyCtor || kind === "error" || kind === "never" || kind === "unit" || kind === "var" || kind === "param") {
    // only wildcards in this column: nothing to split on
    const w = witness(defaultRows(rows), rest, wild);
    return w === null ? null : ["_", ...w];
  }
  const { ctors, complete } = ctorsFor(t, rows);
  if (complete) {
    for (const c of ctors) {
      const ft = fieldTypes(t, c);
      const w = witness(specialize(rows, c, ft.length, wild), [...ft, ...rest], wild);
      if (w !== null) return [showCtor(t, c, w.slice(0, ft.length)), ...w.slice(ft.length)];
    }
    return null;
  }
  // infinitely many values: something outside the listed literals reaches only wildcard rows
  const w = witness(defaultRows(rows), rest, wild);
  return w === null ? null : ["_", ...w];
}

/** Can `vector` match a value that none of `rows` matches? (Is the arm reachable?) */
function useful(rows0: Row[], vector0: Row, types: Type[], wild: TPat): boolean {
  if (types.length === 0) return rows0.length === 0;
  const head = vector0[0]!;
  if (head.kind === "Or") {
    return head.alts.some((alt) => useful(rows0, [alt, ...vector0.slice(1)], types, wild));
  }
  const rows = expandOr(rows0);
  const t = types[0]!;
  const rest = types.slice(1);
  if (!isWild(head)) {
    // use the head's own constructor (for ranges: every piece of it)
    const all = ctorsFor(t, [...rows, vector0]).ctors;
    const mine = all.filter((c) => matchCtor(head, c) !== null);
    for (const c of mine) {
      const ft = fieldTypes(t, c);
      const sub = matchCtor(head, c)!;
      if (useful(specialize(rows, c, ft.length, wild), [...sub, ...vector0.slice(1)], [...ft, ...rest], wild)) return true;
    }
    return false;
  }
  const anyCtor = rows.some((r) => !isWild(r[0]!));
  if (!anyCtor) return useful(defaultRows(rows), vector0.slice(1), rest, wild);
  const { ctors, complete } = ctorsFor(t, rows);
  if (complete) {
    for (const c of ctors) {
      const ft = fieldTypes(t, c);
      const v = [...Array<TPat>(ft.length).fill(wild), ...vector0.slice(1)];
      if (useful(specialize(rows, c, ft.length, wild), v, [...ft, ...rest], wild)) return true;
    }
    return false;
  }
  return useful(defaultRows(rows), vector0.slice(1), rest, wild);
}

/** True if the pattern matches every value of its type (allowed in a plain `let`). */
export function isIrrefutable(_cx: Checker, pat: TPat): boolean {
  const wild: TPat = { kind: "Wild", type: pat.type, span: pat.span };
  return witness([[pat]], [pat.type], wild) === null;
}

/** Reports E0320 for a non-exhaustive `match` and warns about unreachable arms. */
export function checkMatchExhaustive(cx: Checker, scrut: Type, arms: TArm[], e: Extract<A.Expr, { kind: "Match" }>): void {
  const wild: TPat = { kind: "Wild", type: scrut, span: e.span };
  const rows: Row[] = [];
  for (const arm of arms) {
    if (containsError(arm.pat)) return; // already reported; avoid follow-up noise
  }
  for (const arm of arms) {
    if (!useful(rows, [arm.pat], [scrut], wild)) {
      cx.diags.warn("W0001", "unreachable match arm: earlier arms already cover this pattern", arm.pat.span);
    }
    if (arm.guard === null) rows.push([arm.pat]);
  }
  const w = witness(rows, [scrut], wild);
  if (w !== null) {
    const headerEnd = e.scrut.span.end;
    cx.error(
      "E0320",
      `non-exhaustive match: \`${w[0]}\` is not covered`,
      { file: e.span.file, start: e.span.start, end: headerEnd },
      arms.some((a) => a.guard !== null) ? "arms with guards do not count as covering" : "add an arm for it, or a `_` arm",
    );
  }
}

function containsError(p: TPat): boolean {
  if (prune(p.type).k === "error") return true;
  switch (p.kind) {
    case "Variant":
    case "Struct":
      return p.fields.some(containsError);
    case "Tuple":
      return p.elems.some(containsError);
    case "Or":
      return p.alts.some(containsError);
    default:
      return false;
  }
}
