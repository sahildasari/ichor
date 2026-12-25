// Lexical borrows freeze their source (SPEC.md §6 rule 4), for `for` loops:
//   for x in xs  { .. }   `xs` is read-only inside the body
//   for x in &xs { .. }   `xs` is inaccessible inside the body
// Breaking either is E0411. The loop variable may point into the collection's storage, so this
// check is what keeps a growing or shrinking collection from invalidating it. It runs over the
// typed body of the loop: every use of a place that overlaps the frozen one is looked at.

import type * as A from "./ast.ts";
import type { Checker } from "./check.ts";
import type { TExpr, PlacePath } from "./tast.ts";
import { placePath, pathsOverlap, childExprs } from "./tast.ts";

/** "read": the place may be read but not modified; "exclusive": it may not be used at all. */
export type FreezeMode = "read" | "exclusive";

export function checkFrozen(
  cx: Checker,
  body: TExpr,
  frozen: PlacePath,
  mode: FreezeMode,
  source: A.Expr,
  /** why an exclusively frozen place cannot be used (default: a `for .. in &xs` loop) */
  why: string | null = null,
): void {
  const name = source.span.file.text.slice(source.span.start, source.span.end);
  const visit = (e: TExpr, writes: boolean): void => {
    const place = placePath(e);
    if (place !== null) {
      if (pathsOverlap(place, frozen) && (writes || mode === "exclusive")) {
        cx.error(
          "E0411",
          why !== null
            ? `cannot use \`${name}\` here: ${why}`
            : mode === "exclusive"
            ? `cannot use \`${name}\` here: the enclosing \`for\` loop is iterating over it mutably`
            : `cannot modify \`${name}\` here: the enclosing \`for\` loop is iterating over it`,
          e.span,
          why !== null ? "frozen by `with`" : "frozen by the loop",
        );
      }
      // index expressions inside the place are ordinary reads
      for (let p: TExpr = e; p.kind !== "Local"; ) {
        if (p.kind === "Index") visit(p.index, false);
        if (p.kind !== "Index" && p.kind !== "Field" && p.kind !== "TupleField" && p.kind !== "Deref") break;
        p = p.obj;
      }
      return;
    }
    switch (e.kind) {
      case "Call":
      case "Builtin":
      case "IfaceCall":
      case "CallValue":
        if (e.kind === "CallValue") visit(e.callee, false);
        for (const a of e.args) visit(a.expr, a.mode === "inout");
        return;
      case "Block":
        for (const s of e.stmts) {
          if (s.kind === "Assign") {
            visit(s.target, true);
            visit(s.value, false);
          } else if (s.kind === "Let") {
            visit(s.init, false);
            if (s.else) visit(s.else, false);
          } else if (s.kind === "Assert") {
            visit(s.cond, false);
            if (s.message) visit(s.message, false);
          } else visit(s.expr, false);
        }
        if (e.tail) visit(e.tail, false);
        return;
      // `match &x`, `if let P = &x`, `while let P = &x`: the arms may change `x`
      case "Match":
        visit(e.scrut, e.mode === "ref");
        for (const a of e.arms) {
          if (a.guard) visit(a.guard, false);
          visit(a.body, false);
        }
        return;
      case "IfLet":
        visit(e.scrut, e.mode === "ref");
        visit(e.then, false);
        if (e.else) visit(e.else, false);
        return;
      case "WhileLet":
        visit(e.scrut, e.mode === "ref");
        visit(e.body, false);
        return;
      case "With":
        for (const b of e.bindings) visit(b.handler, b.byRef);
        visit(e.body, false);
        return;
      case "ForEach":
        visit(e.iter, e.byRef);
        visit(e.body, false);
        return;
      default:
        for (const c of childExprs(e)) visit(c, false);
    }
  };
  visit(body, false);
}
