// Iterators (SPEC.md §7 `Iterator`, §12): range values and `for x in it` over any `Iterator`.
//
// The `Iterator` trait, the `Range` struct and the adapters are ordinary Ichor in
// std/prelude.ic. This file only
//   - turns a range expression used as a value (`(1..=7)`) into a `Range` struct literal, and
//   - lowers `for PAT in it { body }` over an iterator to nodes the emitter already has:
//         { var iter = it; while let Some(PAT) = iter.next() { body } }
//     (`for` over a range written in the loop header, a `List`, a `Map` or a `Set` keeps its
//     own node: see check_control.ts).

import type * as A from "./ast.ts";
import type { Checker, ExprHandlers } from "./check.ts";
import { checkPattern, declareBindings } from "./check_pattern.ts";
import { isIrrefutable } from "./exhaust.ts";
import type { TExpr, TPat, LocalVar, FieldInitT } from "./tast.ts";
import type { Type, TraitInfo, StructInfo } from "./types.ts";
import { prune, unify, typeStr, isIntLike, nominalType, optionOf, BOOL, UNIT } from "./types.ts";
import { implementsTrait } from "./traits.ts";

export function iteratorTrait(cx: Checker): TraitInfo | null {
  return cx.program.prelude?.traits.get("Iterator") ?? null;
}

function rangeDecl(cx: Checker): StructInfo | null {
  const item = cx.program.prelude?.items.get("Range");
  return item && item.kind === "struct" ? item : null;
}

/** `a..b` / `a..=b` as a value: a `Range<T>` (an iterator over the integers of the range). */
function rangeValue(cx: Checker, e: Extract<A.Expr, { kind: "Range" }>, expected: Type | null): TExpr {
  const decl = rangeDecl(cx);
  const ex = expected ? prune(expected) : null;
  const hint = ex !== null && ex.k === "struct" && ex.decl === decl ? ex.args[0]! : null;
  let lo = cx.checkExpr(e.lo, hint);
  let hi = cx.checkExpr(e.hi, lo.type);
  const lt = prune(lo.type);
  const ht = prune(hi.type);
  if (lt.k === "never") lo = cx.coerce(lo, hi.type);
  else if (ht.k === "never") hi = cx.coerce(hi, lo.type);
  if (lt.k === "error" || ht.k === "error") return cx.errorExpr(e.span);
  if (!unify(lo.type, hi.type)) {
    cx.error("E0301", `mismatched range bounds: \`${typeStr(lo.type)}\` and \`${typeStr(hi.type)}\``, e.span, "both bounds must have the same type");
    return cx.errorExpr(e.span);
  }
  if (!isIntLike(lo.type)) {
    cx.error("E0301", `cannot make a range of \`${typeStr(lo.type)}\``, e.span, "a range value needs integer bounds");
    return cx.errorExpr(e.span);
  }
  if (decl === null || decl.fields.length !== 4) return cx.unimpl("range values (the prelude has no `Range`)", e.span);
  const type = nominalType(decl, [lo.type]);
  const flag = (value: boolean): TExpr => ({ kind: "BoolLit", value, type: BOOL, span: e.span });
  // fields of `Range` in std/prelude.ic: next, last, inclusive, done
  const values = [lo, hi, flag(e.inclusive), flag(false)];
  const inits: FieldInitT[] = decl.fields.map((field, i) => ({ field, value: values[i]! }));
  return { kind: "StructLit", decl, inits, base: null, type, span: e.span };
}

export const exprHandlers: ExprHandlers = {
  Range: rangeValue,
};

/** Does a `for` loop over a value of this type go through `Iterator`? */
export function isIterator(cx: Checker, t0: Type): boolean {
  const t = prune(t0);
  const trait = iteratorTrait(cx);
  if (trait === null || t.k === "error" || t.k === "never" || t.k === "var") return false;
  return implementsTrait(t, trait);
}

/**
 * `for PAT in iter { .. }` where `iter` (already checked) implements `Iterator`. The iterator
 * is moved into a hidden variable; `body` checks the loop body once the pattern is in scope.
 */
export function forIterator(cx: Checker, e: Extract<A.Expr, { kind: "For" }>, iter: TExpr, body: () => TExpr): TExpr {
  const trait = iteratorTrait(cx)!;
  const span = e.span;
  const t = prune(iter.type);
  const next = trait.methods.get("next")!;
  const item = prune({ k: "proj", base: t, trait, name: "Item" });
  const opt = optionOf(cx.lang, item);
  const some = cx.lang.option?.variants.find((v) => v.name === "Some");
  if (!some) return cx.unimpl("iterators (the prelude has no `Option`)", span);
  const it = cx.newLocal("iter", t, true, "let", iter.span);
  it.hidden = true;
  const call: TExpr = {
    kind: "Call",
    fn: next,
    typeArgs: [t],
    args: [{ mode: "inout", expr: { kind: "Local", local: it, type: t, span: iter.span } }],
    type: opt,
    span: iter.span,
  };
  return cx.scoped(() => {
    const binds = new Map<string, LocalVar>();
    const pat = checkPattern(cx, e.pat, item, binds, false, "for");
    const k = prune(item).k;
    if (k !== "error" && k !== "never" && !isIrrefutable(cx, pat)) {
      cx.error("E0322", "refutable pattern in `for`: an item might not match", e.pat.span, "match inside the loop body instead");
    }
    declareBindings(cx, binds);
    const loopBody = body();
    const somePat: TPat = { kind: "Variant", variant: some, fields: [pat], type: opt, span: e.pat.span };
    const loop: TExpr = { kind: "WhileLet", pat: somePat, scrut: call, body: loopBody, type: UNIT, span };
    return {
      kind: "Block",
      stmts: [
        { kind: "Let", span, pat: { kind: "Bind", local: it, type: t, span: iter.span }, init: iter, else: null },
        { kind: "Expr", span, expr: loop },
      ],
      tail: null,
      type: UNIT,
      span,
    };
  });
}
