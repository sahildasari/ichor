// Labels that tell the reader what they probably meant: a similar name that exists, or how to
// write in Ichor what other languages spell differently. Purely cosmetic: nothing here decides
// whether a program is accepted.

import type { Checker } from "./check.ts";
import type { Fix, Hint, Label } from "./diag.ts";
import type { NominalInfo, Type } from "./types.ts";
import { prune, isIntLike, isFloatLike } from "./types.ts";
import { BUILTIN_FNS } from "./builtins.ts";

/** Edit distance (insert, delete, replace, swap neighbours). */
function distance(a: string, b: string): number {
  let before: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const same = a[i - 1] === b[j - 1] ? 0 : 1;
      let d = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + same);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, before[j - 2]! + 1);
      row.push(d);
    }
    before = prev;
    prev = row;
  }
  return prev[b.length]!;
}

/** "did you mean `x`?" if a candidate is a likely misspelling, else `otherwise`. Only the one closest candidate is also a fix. */
export function didYouMean(name: string, candidates: Iterable<string>, otherwise = ""): Label {
  let best: string | null = null;
  let tied = false;
  let score = Math.max(1, Math.floor(name.length / 3)) + 1;
  const lower = name.toLowerCase();
  for (const c of candidates) {
    if (c.startsWith("__") || c === name || c === best || Math.abs(c.length - name.length) > score) continue;
    let d = c.toLowerCase() === lower ? 0 : distance(lower, c.toLowerCase());
    // of `point` and `Point`, the one with the same kind of first letter is closer to `pount`
    if (d > 0 && /^[A-Z]/.test(c) !== /^[A-Z]/.test(name)) d += 0.5;
    if (d < score && (d === 0 || d * 2 < name.length)) {
      best = c;
      score = d;
      tied = false;
    } else if (d === score && best !== null) {
      tied = true;
    }
  }
  if (best === null) return otherwise;
  const label = `did you mean \`${best}\`?`;
  return tied ? label : { label, swap: { from: name, to: best } };
}

const ELSEWHERE_NAMES: Record<string, string> = {
  null: "there is no null: use `None` and a type `T?`",
  nil: "there is no null: use `None` and a type `T?`",
  undefined: "there is no null: use `None` and a type `T?`",
  True: "write `true`",
  False: "write `false`",
  this: "the receiver of a method is `self`",
  printf: "use `println(\".. {x} ..\")`",
  len: "`len` is a method: `xs.len()`",
};

const ELSEWHERE_TYPES: Record<string, string> = {
  int: "integer types are `i8` to `i64` and `u8` to `u64`",
  uint: "integer types are `i8` to `i64` and `u8` to `u64`",
  usize: "sizes and indexes are `u64`",
  isize: "use `i64`",
  float: "float types are `f32` and `f64`",
  double: "float types are `f32` and `f64`",
  string: "the text type is `str`",
  String: "the text type is `str`",
  boolean: "the type is `bool`",
  void: "leave out the `-> ..` of a function that returns nothing",
  Vec: "the growable array is `List<T>`",
  Array: "the growable array is `List<T>`",
  HashMap: "the hash map is `Map<K, V>`",
  Dict: "the hash map is `Map<K, V>`",
  HashSet: "the hash set is `Set<T>`",
  Optional: "write `T?` or `Option<T>`",
};

/** Of the names above, those that have exactly one counterpart here. */
const SAME_AS: Record<string, string> = {
  True: "true", False: "false", this: "self",
  usize: "u64", isize: "i64", double: "f64", string: "str", String: "str", boolean: "bool",
  Vec: "List", Array: "List", HashMap: "Map", Dict: "Map", HashSet: "Set", Optional: "Option",
};

function elsewhere(table: Record<string, string>, name: string): Hint | null {
  if (!Object.hasOwn(table, name)) return null;
  const label = table[name]!;
  return Object.hasOwn(SAME_AS, name) ? { label, swap: { from: name, to: SAME_AS[name]! } } : { label };
}

/** `deriving X` added to the declaration of a type. */
export function addDeriving(decl: NominalInfo, trait: string): Fix | null {
  // `Copy` changes what passing a value means, so that is for a person to decide
  if (trait === "Copy") return null;
  const at = { ...decl.ast.span, start: decl.ast.span.end };
  return { title: `Add \`deriving ${trait}\` to \`${decl.name}\``, span: at, text: decl.ast.deriving.length > 0 ? `, ${trait}` : ` deriving ${trait}` };
}

/** For a type that has to implement `Show`. */
export function showHint(t0: Type): Label {
  const t = prune(t0);
  return { label: "add `deriving Show`", fix: t.k === "struct" || t.k === "enum" ? addDeriving(t.decl, "Show") : null };
}

/** For an unknown variable or function. */
export function nameHint(cx: Checker, name: string): Label {
  const known = elsewhere(ELSEWHERE_NAMES, name) ?? (/^[A-Z]/.test(name) ? elsewhere(ELSEWHERE_TYPES, name) : null);
  if (known !== null) return known;
  const all = [...cx.localNames(), ...cx.mod.scope.keys(), ...[...cx.mod.imports.keys()].filter((k) => !k.startsWith("$")), ...BUILTIN_FNS.keys()];
  return didYouMean(name, all, "not found in this scope");
}

/** For an unknown struct or variant. */
export function variantHint(cx: Checker, name: string): Label {
  const names: string[] = [];
  for (const [n, item] of cx.mod.scope) {
    if (item.kind === "struct" || item.kind === "enum") names.push(n);
    if (item.kind === "enum") names.push(...item.variants.map((v) => v.name));
  }
  return didYouMean(name, names);
}

const TYPE_NAMES = [
  "i8", "i16", "i32", "i64", "u8", "u16", "u32", "u64", "f32", "f64", "bool", "char", "str",
  "List", "Map", "Set", "Box", "Channel", "Mutex", "Atomic", "Never",
];

/** For an unknown type. */
export function typeHint(cx: Checker, name: string): Label {
  const known = elsewhere(ELSEWHERE_TYPES, name);
  if (known !== null) return known;
  const items = [...cx.mod.scope].filter(([, i]) => i.kind !== "fn" && i.kind !== "const").map(([n]) => n);
  return didYouMean(name, [...cx.typeParams.keys(), ...items, ...TYPE_NAMES]);
}

const numeric = (t: Type): boolean => isIntLike(t) || isFloatLike(t);

/** How to get from a value of type `from` to one of type `to`, or null if there is no usual way. */
export function conversionHint(cx: Checker, from0: Type, to0: Type): string | null {
  const from = prune(from0);
  const to = prune(to0);
  const isOption = (t: Type): t is Extract<Type, { k: "enum" }> => t.k === "enum" && t.decl === cx.lang.option;
  if (isOption(from) && !isOption(to)) {
    const inner = prune(from.args[0]!);
    if (inner.k === to.k || (numeric(inner) && numeric(to))) return "this may be `None`: use `.. else default`, `match` or `if let`";
    return null;
  }
  if (from.k === "unit" && to.k === "app" && (to.name === "Map" || to.name === "Set")) return `an empty one is \`${to.name}.new()\``;
  if (isOption(to) && !isOption(from)) return "wrap the value: `Some(..)`";
  if (to.k === "str" && (numeric(from) || from.k === "bool" || from.k === "char")) return "to make text of it write `\"{x}\"` or `x.show()`";
  if (from.k === "str" && (to.k === "int" || to.k === "float")) return `to read a number from text write \`${to.name}.parse(s)\``;
  if (isFloatLike(to) && from.k === "var" && isIntLike(from)) return "a float literal has a `.`, as in `1.0`";
  if (from.k === "int" && to.k === "int") {
    const widens = from.signed === to.signed ? from.bits < to.bits : !from.signed && from.bits < to.bits;
    return widens ? `convert with \`${to.name}(x)\`` : `convert with \`${to.name}.try(x)\`, \`${to.name}.sat(x)\` or \`${to.name}.wrap(x)\``;
  }
  if (from.k === "int" && to.k === "float") return `convert with \`${to.name}.from(x)\``;
  if (from.k === "float" && to.k === "int") return `convert with \`${to.name}.sat(x)\` or \`${to.name}.try(x)\``;
  if (from.k === "float" && to.k === "float") return `convert with \`${to.name}.from(x)\``;
  return null;
}
