// Constructs that parse (the whole grammar is settled) but have no semantics in this compiler
// version yet. Each is rejected with E0999 "not implemented yet: <feature>" so that nothing is
// silently miscompiled. To implement one: delete its entry here and add a real handler to one
// of the check_*.ts tables (plus a typed-tree node in tast.ts and an emitter in emit_expr.ts).

import type { ExprHandlers } from "./check.ts";

export const exprHandlers: ExprHandlers = {
  Index: (cx, e) => cx.unimpl("indexing (`xs[i]`)", e.span),
  Range: (cx, e) => cx.unimpl("range values outside `for` headers and patterns", e.span),
  Question: (cx, e) => cx.unimpl("error propagation (`?`)", e.span),
  Try: (cx, e) => cx.unimpl("`try` expressions", e.span),
  Else: (cx, e) => cx.unimpl("`else` fallbacks on fallible and optional values", e.span),
  Catch: (cx, e) => cx.unimpl("`catch` expressions", e.span),
  Raise: (cx, e) => cx.unimpl("`raise`", e.span),
  Closure: (cx, e) => cx.unimpl("closures", e.span),
  List: (cx, e) => cx.unimpl("list literals and the `List` type", e.span),
  With: (cx, e) => cx.unimpl("`with` handlers", e.span),
  Group: (cx, e) => cx.unimpl("`group` blocks", e.span),
  Spawn: (cx, e) => cx.unimpl("`spawn`", e.span),
  Gather: (cx, e) => cx.unimpl("`gather` blocks", e.span),
  First: (cx, e) => cx.unimpl("`first` blocks", e.span),
};
