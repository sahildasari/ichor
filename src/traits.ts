// Trait impls: finding the impl of a trait for a type, associated types, and the late
// resolution of trait method calls (static dispatch, SPEC.md §7).
//
// Impls are stored on their trait (`TraitInfo.impls`). A type is matched against the target of
// each impl, with the impl's generic parameters as holes. The checker asks whether a type has
// a trait (`implementsTrait`), the emitter which function a call of a trait method means once
// every type is concrete (`resolveTraitCall`), and `prune` (types.ts) asks for the type behind
// an associated type (`Base.Item`) through the hook installed at the bottom of this file.
//
// The built-in traits `Eq`, `Ord`, `Hash`, `Show`, `Default` are declared in std/prelude.ic
// like any trait, but have `structural` set: built-in types have them by rule and `deriving`
// generates them (types.ts `hasTrait`). A hand-written impl is recorded on the struct or enum
// (`NominalInfo.hand`) and the generated code calls it (emit_derive.ts via `handImpl`).

import { ice } from "./diag.ts";
import type { Type, TypeParam, TraitInfo, ImplInfo, FnInfo, Subst, StructType, EnumType, BuiltinTrait, ProjType } from "./types.ts";
import { prune, typeEq, substType, hasTrait, typeHooks, typeStr } from "./types.ts";

/**
 * Matches `t` against the pattern `pat` (holes: the parameters in `holes`). Returns false if
 * they differ, "stuck" if `t` has an inference variable where the pattern needs to look inside.
 */
function matchType(pat0: Type, t0: Type, holes: Set<TypeParam>, out: Subst): boolean | "stuck" {
  const pat = prune(pat0);
  const t = prune(t0);
  if (pat.k === "param" && holes.has(pat)) {
    const bound = out.get(pat);
    if (bound === undefined) {
      out.set(pat, t);
      return true;
    }
    if (prune(bound).k === "var" || t.k === "var") return bound === t ? true : "stuck";
    return typeEq(bound, t);
  }
  if (t.k === "error") return true;
  if (t.k === "var") {
    // a literal variable can only become a number
    if (t.lit === "int" && pat.k !== "int") return false;
    if (t.lit === "float" && pat.k !== "float") return false;
    return "stuck";
  }
  if (pat.k !== t.k) return false;
  const all = (ps: Type[], ts: Type[]): boolean | "stuck" => {
    if (ps.length !== ts.length) return false;
    let r: boolean | "stuck" = true;
    for (let i = 0; i < ps.length; i++) {
      const m = matchType(ps[i]!, ts[i]!, holes, out);
      if (m === false) return false;
      if (m === "stuck") r = "stuck";
    }
    return r;
  };
  switch (pat.k) {
    case "tuple":
      return all(pat.elems, (t as typeof pat).elems);
    case "struct":
    case "enum":
      return pat.decl === (t as typeof pat).decl ? all(pat.args, (t as typeof pat).args) : false;
    case "app":
      return pat.name === (t as typeof pat).name ? all(pat.args, (t as typeof pat).args) : false;
    case "fn": {
      const tf = t as typeof pat;
      if (pat.params.length !== tf.params.length || pat.params.some((p, i) => p.mode !== tf.params[i]!.mode)) return false;
      return all([...pat.params.map((p) => p.type), pat.ret], [...tf.params.map((p) => p.type), tf.ret]);
    }
    default:
      return typeEq(pat, t);
  }
}

export interface ImplMatch {
  impl: ImplInfo;
  /** the impl's generic parameters, as decided by the type */
  subst: Subst;
}

/** Do the bounds on the impl's own parameters hold for the matched arguments? */
function implBoundsHold(m: ImplMatch, assumeParams: boolean, depth: number): boolean {
  for (const g of m.impl.generics) {
    const arg = m.subst.get(g);
    if (arg === undefined) continue;
    for (const b of g.bounds) if (!hasTrait(arg, b as BuiltinTrait, assumeParams)) return false;
    for (const tr of g.traits ?? []) if (!implementsTrait(arg, tr, depth + 1)) return false;
  }
  return true;
}

/**
 * The impl of `trait` for `t`: null if there is none, "stuck" if that depends on a part of `t`
 * that is not inferred yet. Bounds on the impl's parameters are not looked at here.
 */
export function findImpl(trait: TraitInfo, t: Type): ImplMatch | null | "stuck" {
  let stuck = false;
  for (const impl of trait.impls) {
    const subst: Subst = new Map();
    const m = matchType(impl.target, t, new Set(impl.generics), subst);
    if (m === true) return { impl, subst };
    if (m === "stuck") stuck = true;
  }
  return stuck ? "stuck" : null;
}

/** Does the type have the trait? Types that are not inferred yet get the benefit of the doubt. */
export function implementsTrait(t0: Type, trait: TraitInfo, depth = 0): boolean {
  const t = prune(t0);
  if (t.k === "error" || t.k === "never" || t.k === "var") return true;
  if (trait.structural !== null) return hasTrait(t, trait.structural);
  if (t.k === "param") return (t.traits ?? []).includes(trait) || (trait.op !== null && t.bounds.has("Num"));
  if (trait.op !== null) {
    // numbers have the operator traits built in (and `str` has `+`)
    if (t.k === "int") return trait.op !== "neg" || t.signed;
    if (t.k === "float") return true;
    if (t.k === "str" && trait.op === "+") return true;
  }
  if (depth > 32) return false;
  const m = findImpl(trait, t);
  if (m === "stuck") return true;
  return m !== null && implBoundsHold(m, false, depth);
}

/** The hand-written impl of a built-in structural trait for a struct or enum type, if any. */
export function handImpl(t: StructType | EnumType, trait: string): ImplMatch | null {
  const impls = t.decl.hand?.get(trait);
  if (!impls) return null;
  for (const impl of impls) {
    const subst: Subst = new Map();
    if (matchType(impl.target, t, new Set(impl.generics), subst) === true) return { impl, subst };
  }
  return null;
}

/** The type arguments of an impl's method: the impl's parameters as matched, then the method's own. */
export function implMethodArgs(m: ImplMatch, own: Type[]): Type[] {
  return [...m.impl.generics.map((g) => m.subst.get(g) ?? ice(`impl parameter ${g.name} is not decided by the type`)), ...own];
}

/**
 * Static dispatch: the function a call of the trait method `fn` runs when `typeArgs[0]`
 * (`Self`) is a concrete type: the impl's method, or the trait's default body.
 */
export function resolveTraitCall(fn: FnInfo, typeArgs: Type[]): { fn: FnInfo; typeArgs: Type[] } {
  const trait = fn.trait;
  if (!trait) return { fn, typeArgs };
  const self = prune(typeArgs[0]!);
  const m = findImpl(trait, self);
  if (m === null || m === "stuck") {
    return ice(`no impl of \`${trait.name}\` for \`${typeStr(self)}\` at code generation (method \`${fn.name}\`)`, fn.span);
  }
  const method = m.impl.methods.get(fn.name);
  if (method) return { fn: method, typeArgs: implMethodArgs(m, typeArgs.slice(1)) };
  if (fn.body === null) return ice(`impl of \`${trait.name}\` for \`${typeStr(self)}\` lacks \`${fn.name}\``, fn.span);
  return { fn, typeArgs };
}

// ---------------------------------------------------------------- hooks for types.ts

typeHooks.proj = (t: ProjType): Type | null => {
  const base = prune(t.base);
  if (base.k === "var" || base.k === "param" || base.k === "proj") return null;
  if (base.k === "error") return base;
  const m = findImpl(t.trait, base);
  if (m === "stuck") return null;
  // no impl: the missing bound is reported where the trait is required
  if (m === null) return { k: "error" };
  const chosen = m.impl.assoc.get(t.name);
  return chosen === undefined ? { k: "error" } : substType(chosen, m.subst);
};

typeHooks.hand = (t, trait, assumeParams): boolean => {
  const m = handImpl(t, trait);
  return m !== null && implBoundsHold(m, assumeParams, 0);
};
