// Error sets as they appear in types (SPEC.md §8, §10): `fn(..) -> T ! A | B`, and generic
// error parameters (`! E`).
//
// A set is a list of types. A member is a struct or enum type, a generic parameter (the `E` of
// `fn map<U, E>`), an inference variable standing for such a parameter at a call, or (the image
// of a parameter) `Never` (no errors) or an `errset` of several. `flattenErrs` gives the plain
// list.
//
// At a call, a generic error parameter is inferred as the *union* of what its closures and
// function values can fail with: its variable is "open" while the arguments are checked, the
// errors are collected here, and `closeErrSet` binds it.

import type { Type, TypeVar } from "./types.ts";
import { prune, typeEq, NEVER } from "./types.ts";

export function flattenErrs(errs: Type[]): Type[] {
  const out: Type[] = [];
  const add = (t0: Type): void => {
    const t = prune(t0);
    if (t.k === "never" || t.k === "error") return;
    if (t.k === "errset") t.types.forEach(add);
    else if (!out.some((o) => typeEq(o, t))) out.push(t);
  };
  errs.forEach(add);
  return out;
}

/** The type a generic error parameter stands for when it stands for this set. */
export function errsType(errs: Type[]): Type {
  const flat = flattenErrs(errs);
  return flat.length === 0 ? NEVER : flat.length === 1 ? flat[0]! : { k: "errset", types: flat };
}

interface Open {
  items: Type[];
  /** sets of existing function values given for the parameter: each must end up equal to it */
  exact: Type[][];
}
const OPEN = new WeakMap<TypeVar, Open>();

export function openErrSet(v: TypeVar): void {
  if (!OPEN.has(v)) OPEN.set(v, { items: [], exact: [] });
}

export function isOpenErrSet(v: TypeVar): boolean {
  return OPEN.has(v);
}

export function addErrs(v: TypeVar, errs: Type[]): void {
  openErrSet(v);
  const o = OPEN.get(v)!;
  o.items = flattenErrs([...o.items, ...errs]).filter((t) => t !== v);
}

/**
 * Binds an open variable to the union collected for it (`Never` if nothing). Returns the first
 * set of a function value that is narrower than the union (its code returns a different C
 * type, so it cannot be used), or null.
 */
export function closeErrSet(v: TypeVar): { has: Type[]; need: Type[] } | null {
  const o = OPEN.get(v);
  if (!o) return null;
  OPEN.delete(v);
  if (v.ref !== null) return null;
  v.ref = errsType(o.items);
  const need = flattenErrs(o.items);
  const bad = o.exact.find((has) => !sameErrs(has, need));
  return bad ? { has: bad, need } : null;
}

export function sameErrs(a: Type[], b: Type[]): boolean {
  const fa = flattenErrs(a);
  const fb = flattenErrs(b);
  return fa.length === fb.length && fa.every((x) => fb.some((y) => typeEq(x, y)));
}

/** `unify` for the error sets of two `fn` types. */
export function unifyErrs(a: Type[], b: Type[], unify: (x: Type, y: Type) => boolean): boolean {
  let fa = flattenErrs(a);
  let fb = flattenErrs(b);
  const shared = fa.filter((x) => x.k === "var" && fb.includes(x));
  fa = fa.filter((x) => !shared.includes(x));
  fb = fb.filter((x) => !shared.includes(x));
  const va = fa.filter((x): x is TypeVar => x.k === "var");
  const vb = fb.filter((x): x is TypeVar => x.k === "var");
  if (va.length === 0 && vb.length === 0) {
    // a variable on both sides absorbs any difference between the rest
    if (shared.length > 0) return true;
    return fa.length === fb.length && fa.every((x) => fb.some((y) => unify(x, y)));
  }
  const left = va.length > 0;
  const v = left ? va[0]! : vb[0]!;
  const fixed = (left ? fa : fb).filter((x) => x !== v);
  const other = left ? fb : fa;
  if (OPEN.has(v)) {
    addErrs(v, other.filter((x) => !fixed.some((y) => typeEq(x, y))));
    if (!other.some((x) => x.k === "var")) OPEN.get(v)!.exact.push(other);
    return true;
  }
  if (!fixed.every((x) => other.some((y) => typeEq(x, y)))) return false;
  const rest = other.filter((x) => !fixed.some((y) => typeEq(x, y)));
  if (rest.includes(v)) return true;
  v.ref = errsType(rest);
  return true;
}
