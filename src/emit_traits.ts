// Code generation for traits: which C function stands behind a hand-written impl of a
// built-in trait (`Eq`, `Ord`, `Hash`, `Show`, `Default`) or of an operator trait. Calls of
// ordinary trait methods are resolved in `CGen.fnName` (traits.ts `resolveTraitCall`).

import type { Type, FnInfo } from "./types.ts";
import { prune, makeSubst, substType } from "./types.ts";
import type { CGen } from "./emit.ts";
import { passedByValue } from "./emit.ts";
import { findImpl, handImpl, implMethodArgs } from "./traits.ts";

/** Builds the C call of a function instance from C lvalues of its operands (receiver first). */
export type CCall = (args: string[]) => string;

/**
 * A call of `fn<typeArgs>` that follows the parameter ABI (isRefParam in emit.ts): a read
 * parameter of a type that is not `Copy` takes the address of its operand, which must be a C
 * lvalue (a place or a named temporary).
 */
function cCall(g: CGen, fn: FnInfo, typeArgs: Type[]): CCall {
  const name = g.fnName(fn, typeArgs);
  const s = makeSubst(fn.generics, typeArgs);
  // the cast drops a `const` the operand may carry (map keys): a read parameter is never written
  const byRef: (string | null)[] = [];
  const ref = (mode: string | null, t0: Type): void => {
    const t = substType(t0, s);
    byRef.push(mode === "read" && !passedByValue(t) ? `(${g.ctype(t)} *)&` : null);
  };
  if (fn.self !== null && fn.selfType !== null) ref(fn.self, fn.selfType);
  for (const p of fn.params) ref(p.mode, p.type);
  return (args) => `${name}(${args.map((a, i) => (byRef[i] ? `${byRef[i]}${a}` : a)).join(", ")})`;
}

/**
 * The C function of the hand-written `impl <trait> for <t>` (method `method`), or null when
 * the type has the trait by `deriving` / structurally. Requests the function's instance.
 */
export function handFn(g: CGen, t0: Type, trait: "Eq" | "Ord" | "Hash" | "Show" | "Default", method: string): CCall | null {
  const t = prune(t0);
  if (t.k !== "struct" && t.k !== "enum") return null;
  if (t.decl.hand === undefined) return null;
  const m = handImpl(t, trait);
  const fn = m?.impl.methods.get(method);
  if (!m || !fn) return null;
  return cCall(g, fn, implMethodArgs(m, []));
}

const OP_TRAIT: Record<string, [string, string]> = {
  "+": ["Add", "add"], "-": ["Sub", "sub"], "*": ["Mul", "mul"], "/": ["Div", "div"], "%": ["Rem", "rem"], neg: ["Neg", "neg"],
};

/** The C function behind an operator on a type that implements its trait (`Add`, .., `Neg`). */
export function operatorFn(g: CGen, op: string, t0: Type): CCall | null {
  const names = OP_TRAIT[op];
  const trait = names ? g.program.prelude?.traits.get(names[0]) : undefined;
  if (!names || !trait) return null;
  const m = findImpl(trait, prune(t0));
  if (m === null || m === "stuck") return null;
  const fn = m.impl.methods.get(names[1]);
  return fn ? cCall(g, fn, implMethodArgs(m, [])) : null;
}
