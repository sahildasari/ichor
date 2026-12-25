// `uses` on a `fn` type (SPEC.md §9, §10).
//
// Capability scoping is lexical: a function value uses the handlers in scope where it is
// written, and only one that cannot outlive them (passed to a non-`own` parameter) may use
// any. So the clause changes nothing about which handler runs; it names, for the reader, what
// a function passed here is expected to use. It is accepted on the type of a non-`own`
// parameter only: everywhere else the value could escape its handlers (E0512).

import type * as A from "./ast.ts";
import type { Checker } from "./check.ts";
import { resolveUses } from "./check_caps.ts";

type FnTypeExpr = Extract<A.TypeExpr, { kind: "TFn" }>;

/** The `fn` types written as the type of a non-`own` parameter. */
const onParam = new WeakSet<A.TypeExpr>();

export function noteParamType(mode: A.ParamMode, type: A.TypeExpr): void {
  if (mode === "read" && type.kind === "TFn") onParam.add(type);
}

export function checkFnTypeUses(cx: Checker, t: FnTypeExpr): void {
  if (t.uses.length === 0) return;
  resolveUses(cx, t.uses);
  if (!onParam.has(t)) {
    cx.error(
      "E0512",
      "a function value of this type could outlive the handlers it uses",
      t.uses[0]!.span,
      "`uses` may be written only in the type of a non-`own` parameter",
    );
  }
}
