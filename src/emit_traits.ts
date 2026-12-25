// Code generation for traits: which C function stands behind a hand-written impl of a
// built-in trait (`Eq`, `Ord`, `Hash`, `Show`, `Default`) or of an operator trait. Calls of
// ordinary trait methods are resolved in `CGen.fnName` (traits.ts `resolveTraitCall`).

import type { Type } from "./types.ts";
import { prune } from "./types.ts";
import type { CGen } from "./emit.ts";
import { findImpl, handImpl, implMethodArgs } from "./traits.ts";

/**
 * The C function of the hand-written `impl <trait> for <t>` (method `method`), or null when
 * the type has the trait by `deriving` / structurally. Requests the function's instance.
 */
export function handFn(g: CGen, t0: Type, trait: "Eq" | "Ord" | "Hash" | "Show" | "Default", method: string): string | null {
  const t = prune(t0);
  if (t.k !== "struct" && t.k !== "enum") return null;
  if (t.decl.hand === undefined) return null;
  const m = handImpl(t, trait);
  const fn = m?.impl.methods.get(method);
  if (!m || !fn) return null;
  return g.fnName(fn, implMethodArgs(m, []));
}

const OP_TRAIT: Record<string, [string, string]> = {
  "+": ["Add", "add"], "-": ["Sub", "sub"], "*": ["Mul", "mul"], "/": ["Div", "div"], "%": ["Rem", "rem"], neg: ["Neg", "neg"],
};

/** The C function behind an operator on a type that implements its trait (`Add`, .., `Neg`). */
export function operatorFn(g: CGen, op: string, t0: Type): string | null {
  const names = OP_TRAIT[op];
  const trait = names ? g.program.prelude?.traits.get(names[0]) : undefined;
  if (!names || !trait) return null;
  const m = findImpl(trait, prune(t0));
  if (m === null || m === "stuck") return null;
  const fn = m.impl.methods.get(names[1]);
  return fn ? g.fnName(fn, implMethodArgs(m, [])) : null;
}
