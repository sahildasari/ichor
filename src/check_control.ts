// Checking of blocks, `if`, `match`, loops and the jumps `break` / `continue` / `return`.

import { isChannel, forChannel } from "./check_task.ts";
import type * as A from "./ast.ts";
import type { Checker, ExprHandlers, LoopCx } from "./check.ts";
import { checkPattern, declareBindings } from "./check_pattern.ts";
import { autoDeref } from "./check_expr.ts";
import { checkFrozen } from "./freeze.ts";
import { isIterator, forIterator } from "./check_iter.ts";
import { methodCall } from "./check_call.ts";
import { errorsOf, elseOnFallible } from "./check_errors.ts";
import { checkMatchExhaustive, isIrrefutable } from "./exhaust.ts";
import type { TExpr, TStmt, TArm, TBlock, TPat, LocalVar } from "./tast.ts";
import { placePath } from "./tast.ts";
import type { Type } from "./types.ts";
import { prune, unify, typeStr, isIntLike, BOOL, UNIT, NEVER, CHAR, U64, ERROR } from "./types.ts";

/**
 * Joins the types of the branches of an `if`/`match`. With `discard` the value is unused and
 * the result is `()` (or `Never` when every branch diverges).
 */
class Join {
  cx: Checker;
  type: Type | null = null;
  allNever = true;
  discard: boolean;
  expected: Type | null;

  constructor(cx: Checker, expected: Type | null, discard: boolean) {
    this.cx = cx;
    this.expected = expected;
    this.discard = discard;
  }

  /** The hint to check the next branch with. */
  hint(): Type | null {
    return this.discard ? null : this.type ?? this.expected;
  }

  add(te: TExpr): TExpr {
    const t = prune(te.type);
    if (t.k === "never") return te;
    this.allNever = false;
    if (this.discard) return te;
    if (this.type === null) {
      this.type = te.type;
      return te;
    }
    if (t.k !== "error" && !unify(this.type, t)) {
      this.cx.error(
        "E0301",
        `type mismatch between branches: expected \`${typeStr(this.type)}\`, found \`${typeStr(t)}\``,
        blame(te),
        "every branch must produce the same type",
      );
    }
    return te;
  }

  result(): Type {
    if (this.allNever) return NEVER;
    if (this.discard) return UNIT;
    return this.type ?? UNIT;
  }
}

function blame(te: TExpr): A.Expr["span"] {
  if (te.kind === "Block" && te.tail) return blame(te.tail);
  return te.span;
}

export function checkBlock(cx: Checker, e: A.Block, expected: Type | null, discard: boolean): TBlock {
  return cx.scoped(() => {
    const stmts: TStmt[] = [];
    let tail: TExpr | null = null;
    let diverges = false;
    const n = e.stmts.length;
    e.stmts.forEach((s, i) => {
      if (i === n - 1 && s.kind === "ExprStmt") {
        // an undecided literal stays open: another branch or the statement around decides it
        tail = cx.checkExpr(s.expr, discard ? null : expected, discard);
        return;
      }
      const ts = cx.checkStmt(s);
      if (ts === null) return;
      stmts.push(ts);
      if (ts.kind === "Expr" && prune(ts.expr.type).k === "never") diverges = true;
      if (ts.kind === "Let" && prune(ts.init.type).k === "never") diverges = true;
    });
    let type: Type;
    const t = tail as TExpr | null;
    if (t !== null) {
      const tt = prune(t.type);
      if (discard && tt.k !== "never") {
        // the value is unused: keep the expression as a statement
        stmts.push({ kind: "Expr", span: t.span, expr: t });
        tail = null;
        type = diverges ? NEVER : UNIT;
      } else {
        type = t.type;
      }
    } else {
      type = diverges ? NEVER : UNIT;
    }
    return { kind: "Block", stmts, tail, type, span: e.span };
  });
}

/**
 * `for PATTERN in collection` over a `List` (elements), a `Map` (`(key, value)` pairs) or a
 * `Set`; `xs.enumerate()` yields `(index, element)`; `for x in &xs` makes `x` the element
 * itself, which the body may modify. The collection is frozen while the loop runs (E0411).
 */
function forEach(cx: Checker, e: Extract<A.Expr, { kind: "For" }>, loop: LoopCx): TExpr {
  const byRef = e.iter.kind === "Ref";
  let iterAst = e.iter.kind === "Ref" ? e.iter.operand : e.iter;
  let enumerate = false;
  if (
    iterAst.kind === "Call" && iterAst.callee.kind === "Field" && iterAst.callee.name.name === "enumerate" &&
    iterAst.args.length === 0
  ) {
    enumerate = true;
    iterAst = iterAst.callee.obj;
  }
  let iter = autoDeref(cx, cx.checkExpr(iterAst, null));
  let t = cx.known(iter.type, iterAst.span);
  // anything that implements `Iterator` (check_iter.ts); `it.enumerate()` on one is the adapter
  const isList = t.k === "app" && t.name === "List";
  if (enumerate && !isList && !byRef && isIterator(cx, t) && e.iter.kind === "Call" && e.iter.callee.kind === "Field") {
    iter = methodCall(cx, iter, e.iter.callee.name, null, [], e.iter.span, e.iter, null);
    t = cx.known(iter.type, e.iter.span);
    enumerate = false;
  }
  if (!byRef && !enumerate && isChannel(t)) return forChannel(cx, e, iter, () => loopBody(cx, loop, e.body));
  if (!byRef && !enumerate && isIterator(cx, t)) return forIterator(cx, e, iter, () => loopBody(cx, loop, e.body));
  let item: Type | null = null;
  let source: "list" | "map" | "set" = "list";
  if (t.k === "app" && t.name === "List") item = enumerate ? { k: "tuple", elems: [U64, t.args[0]!] } : t.args[0]!;
  else if (t.k === "app" && t.name === "Map" && !enumerate) {
    item = { k: "tuple", elems: [t.args[0]!, t.args[1]!] };
    source = "map";
  } else if (t.k === "app" && t.name === "Set" && !enumerate) {
    item = t.args[0]!;
    source = "set";
  }
  if (item === null) {
    if (t.k !== "error" && t.k !== "never") {
      if (enumerate) cx.error("E0305", `\`enumerate()\` works on a \`List\`, not on \`${typeStr(t)}\``, e.iter.span);
      else {
        cx.error(
          "E0301",
          `cannot iterate over a value of type \`${typeStr(t)}\``,
          e.iter.span,
          t.k === "str" ? "use `s.chars()` or `s.bytes()`" : "`for` works on ranges, `List`, `Map` and `Set`",
        );
      }
    }
    item = ERROR;
  }
  if (byRef && (source !== "list" || enumerate) && prune(item).k !== "error") {
    cx.diags.unimplemented("`for .. in &..` over anything but a plain `List`", e.iter.span);
    item = ERROR;
  }
  if (byRef) cx.requireMutable(iter, "inout-arg");
  return cx.scoped(() => {
    let pat: TPat;
    if (byRef) {
      // the loop variable is the element itself (a pointer in the generated C)
      let name = "_";
      if (e.pat.kind === "PBind") name = e.pat.name.name;
      else if (e.pat.kind !== "PWild") {
        cx.error("E0301", "`for .. in &xs` binds each element to a plain name", e.pat.span, "destructure inside the loop body");
      }
      const local: LocalVar = cx.newLocal(name, item!, true, "for", e.pat.span, "inout");
      if (name !== "_") cx.declare(local);
      pat = { kind: "Bind", local, type: item!, span: e.pat.span };
    } else {
      const binds = new Map<string, LocalVar>();
      pat = checkPattern(cx, e.pat, item!, binds, false, "for");
      const k = prune(item!).k;
      if (k !== "error" && k !== "never" && !isIrrefutable(cx, pat)) {
        cx.error("E0322", "refutable pattern in `for`: an item might not match", e.pat.span, "match inside the loop body instead");
      }
      declareBindings(cx, binds);
    }
    const body = loopBody(cx, loop, e.body);
    const frozen = placePath(iter);
    if (frozen !== null) checkFrozen(cx, body, frozen, byRef ? "exclusive" : "read", iterAst);
    return { kind: "ForEach", pat, iter, source, enumerate, byRef, body, type: UNIT, span: e.span };
  });
}

/** Loops inside each other whose counters are being tried both ways: each level doubles the work. */
let rangeRetries = 0;
const MAX_RANGE_RETRIES = 5;

function loopBody(cx: Checker, loop: LoopCx, body: A.Block): TExpr {
  cx.body!.loops.push(loop);
  try {
    return checkBlock(cx, body, null, true);
  } finally {
    cx.body!.loops.pop();
  }
}

/**
 * `e else fallback` on an `Option<T>`: the contents, or the (lazily evaluated) fallback, which
 * may diverge. Lowered to `match e { Some(v) => v, None => fallback }`. The same operator on a
 * fallible result arrives with error sets.
 */
function elseFallback(cx: Checker, e: Extract<A.Expr, { kind: "Else" }>, expected: Type | null, discard: boolean): TExpr {
  const option = cx.lang.option;
  const some = option?.variants.find((v) => v.name === "Some");
  const none = option?.variants.find((v) => v.name === "None");
  const scrut = cx.checkOperand(e.expr, expected !== null && option ? { k: "enum", decl: option, args: [expected] } : null);
  // a fallible call on the left: SPEC.md §8, see check_errors.ts
  if (errorsOf(scrut) !== null) return elseOnFallible(cx, e, scrut, discard);
  const st = cx.resolved(scrut.type);
  if (st.k === "error" || st.k === "never") {
    cx.checkExpr(e.fallback, null);
    return st.k === "never" ? scrut : cx.errorExpr(e.span);
  }
  if (!option || !some || !none || st.k !== "enum" || st.decl !== option) {
    cx.checkExpr(e.fallback, null);
    if (st.k === "var") {
      cx.known(st, e.expr.span);
      return cx.errorExpr(e.span);
    }
    cx.error(
      "E0301",
      `\`else\` needs a fallible call or an optional value on its left, found \`${typeStr(st)}\``,
      e.expr.span,
      e.expr.kind === "Else"
        ? "the `else` before it already made this a plain value; to try one thing after another write `a() else (b() else c)`"
        : "`e else fallback` yields the value of a fallible call or the contents of a `T?`, or the fallback when there is none",
    );
    return cx.errorExpr(e.span);
  }
  const type = st.args[0]!;
  const fallback = cx.expect(e.fallback, type);
  const local = cx.newLocal("some", type, false, "let", e.expr.span);
  local.hidden = true;
  return {
    kind: "Match",
    scrut,
    arms: [
      {
        pat: { kind: "Variant", variant: some, fields: [{ kind: "Bind", local, type, span: e.span }], type: st, span: e.span },
        guard: null,
        body: { kind: "Local", local, type, span: e.span },
        span: e.span,
      },
      { pat: { kind: "Variant", variant: none, fields: [], type: st, span: e.span }, guard: null, body: fallback, span: e.fallback.span },
    ],
    type,
    span: e.span,
  };
}

export const exprHandlers: ExprHandlers = {
  Else: elseFallback,

  Block(cx, e, expected, discard) {
    return checkBlock(cx, e, expected, discard);
  },

  If(cx, e, expected, discard) {
    const noElse = e.else === null;
    const join = new Join(cx, expected, discard || noElse);
    if (e.letPat !== null) {
      const scrut = cx.checkExpr(e.cond, null);
      const st = cx.resolved(scrut.type);
      const binds = new Map();
      const pat = checkPattern(cx, e.letPat, st, binds, false);
      const then = cx.scoped(() => {
        declareBindings(cx, binds);
        return join.add(checkBlock(cx, e.then, join.hint(), join.discard));
      });
      let els: TExpr | null = null;
      if (e.else !== null) els = join.add(cx.checkExpr(e.else, join.hint(), join.discard));
      else join.allNever = false;
      return { kind: "IfLet", pat, scrut, then, else: els, type: join.result(), span: e.span };
    }
    const cond = cx.expect(e.cond, BOOL);
    const then = join.add(checkBlock(cx, e.then, join.hint(), join.discard));
    let els: TExpr | null = null;
    if (e.else !== null) els = join.add(cx.checkExpr(e.else, join.hint(), join.discard));
    else join.allNever = false;
    return { kind: "If", cond, then, else: els, type: join.result(), span: e.span };
  },

  Match(cx, e, expected, discard) {
    // `match &place { .. }`: the bindings are mutable borrows of parts of the place (SPEC.md §6)
    const byRef = e.scrut.kind === "Ref";
    const scrut = cx.checkExpr(e.scrut.kind === "Ref" ? e.scrut.operand : e.scrut, null);
    if (byRef) cx.requireMutable(scrut, "inout-arg");
    const st = cx.resolved(scrut.type);
    const join = new Join(cx, expected, discard);
    const arms: TArm[] = [];
    for (const arm of e.arms) {
      cx.scoped(() => {
        const binds = new Map();
        const pat = checkPattern(cx, arm.pat, st, binds, byRef);
        // a binding of a mutable match is the matched part itself (a pointer in the generated C)
        if (byRef) for (const l of (binds as Map<string, LocalVar>).values()) l.mode = "inout";
        declareBindings(cx, binds);
        const guard = arm.guard ? cx.expect(arm.guard, BOOL) : null;
        const body = join.add(cx.checkExpr(arm.body, join.hint(), join.discard));
        arms.push({ pat, guard, body, span: arm.span });
      });
    }
    if (st.k !== "error") checkMatchExhaustive(cx, st, arms, e);
    if (st.k === "never") join.allNever = true;
    const type = arms.length === 0 && st.k !== "never" ? UNIT : join.result();
    if (byRef) return { kind: "Match", scrut, arms, type, span: e.span, mode: "ref" };
    return { kind: "Match", scrut, arms, type, span: e.span };
  },

  While(cx, e) {
    const loop: LoopCx = { kind: "while", result: null, breaks: 0 };
    if (e.letPat !== null) {
      const scrut = cx.checkExpr(e.cond, null);
      const st = cx.resolved(scrut.type);
      return cx.scoped(() => {
        const binds = new Map();
        const pat = checkPattern(cx, e.letPat!, st, binds, false);
        declareBindings(cx, binds);
        const body = loopBody(cx, loop, e.body);
        return { kind: "WhileLet", pat, scrut, body, type: UNIT, span: e.span };
      });
    }
    const cond = cx.expect(e.cond, BOOL);
    const body = loopBody(cx, loop, e.body);
    return { kind: "While", cond, body, type: UNIT, span: e.span };
  },

  Loop(cx, e) {
    const loop: LoopCx = { kind: "loop", result: null, breaks: 0 };
    const body = loopBody(cx, loop, e.body);
    const type = loop.breaks === 0 ? NEVER : loop.result ?? UNIT;
    return { kind: "Loop", body, type, span: e.span };
  },

  For(cx, e) {
    const loop: LoopCx = { kind: "for", result: null, breaks: 0 };
    if (e.iter.kind !== "Range") return forEach(cx, e, loop);
    let lo = cx.checkExpr(e.iter.lo, null);
    let hi = cx.checkExpr(e.iter.hi, lo.type);
    const lt = prune(lo.type);
    const ht = prune(hi.type);
    if (lt.k === "never") lo = cx.coerce(lo, hi.type);
    else if (ht.k === "never") hi = cx.coerce(hi, lo.type);
    if (lt.k !== "error" && ht.k !== "error" && !unify(lo.type, hi.type)) {
      cx.error(
        "E0301",
        `mismatched range bounds: \`${typeStr(lo.type)}\` and \`${typeStr(hi.type)}\``,
        e.iter.span,
        "both bounds must have the same type",
      );
    }
    // `for i in 0..8`: nothing here says which integer type `i` has (see below)
    const v = prune(lo.type);
    const open = lo.kind === "IntLit" && hi.kind === "IntLit" && v.k === "var" && v.lit === "int" ? v : null;
    const t = cx.resolved(lo.type);
    if (t.k !== "error" && !isIntLike(t) && t !== CHAR && t.k !== "char") {
      cx.error("E0301", `cannot iterate over a range of \`${typeStr(t)}\``, e.iter.span, "expected integers or chars");
    }
    const checkBody = (t: Type): TExpr => cx.scoped(() => {
      let name: string;
      if (e.pat.kind === "PBind") name = e.pat.name.name;
      else if (e.pat.kind === "PWild") name = "_";
      else {
        cx.error("E0301", `a range yields single values of type \`${typeStr(t)}\`; expected a plain name here`, e.pat.span);
        name = "_";
      }
      const local = cx.newLocal(name, t, false, "for", e.pat.span);
      if (name !== "_") cx.declare(local);
      const body = loopBody(cx, loop, e.body);
      return { kind: "ForRange", local, lo, hi, inclusive: (e.iter as Extract<A.Expr, { kind: "Range" }>).inclusive, body, type: UNIT, span: e.span };
    });
    if (open === null || rangeRetries >= MAX_RANGE_RETRIES) return checkBody(t);
    // The counter is an i64, like any undecided literal, unless the body is only correct with
    // a u64, the type of indexes: then it is that. Trying is independent of the order of its uses.
    const before = cx.diags.snapshot();
    const errors = cx.diags.errorCount();
    rangeRetries++;
    try {
      const signed = checkBody(t);
      if (cx.diags.errorCount() === errors) return signed;
      const complaints = cx.diags.snapshot();
      cx.diags.restore(before);
      open.ref = U64;
      const unsigned = checkBody(U64);
      if (cx.diags.errorCount() === errors) return unsigned;
      cx.diags.restore(complaints);
      open.ref = t;
      return signed;
    } finally {
      rangeRetries--;
    }
  },

  Break(cx, e) {
    const loops = cx.body?.loops ?? [];
    const loop = loops[loops.length - 1];
    if (!loop) {
      if (e.value) cx.checkExpr(e.value, null);
      cx.error("E0307", "`break` outside a loop", e.span);
      return { kind: "Error", type: NEVER, span: e.span };
    }
    loop.breaks++;
    let value: TExpr | null = null;
    if (e.value !== null) {
      if (loop.kind !== "loop") {
        cx.checkExpr(e.value, null);
        cx.error("E0307", `\`break\` with a value is only allowed inside \`loop\`, not \`${loop.kind}\``, e.value.span);
      } else if (loop.result === null) {
        value = cx.checkExpr(e.value, null);
        if (prune(value.type).k !== "never") loop.result = value.type;
      } else {
        value = cx.expect(e.value, loop.result);
      }
    } else if (loop.kind === "loop") {
      if (loop.result === null) loop.result = UNIT;
      else if (!unify(loop.result, UNIT)) {
        cx.error(
          "E0301",
          `type mismatch: this \`break\` has no value but the loop yields \`${typeStr(loop.result)}\``,
          e.span,
        );
      }
    }
    return { kind: "Break", value, type: NEVER, span: e.span };
  },

  Continue(cx, e) {
    const loops = cx.body?.loops ?? [];
    if (loops.length === 0) {
      cx.error("E0307", "`continue` outside a loop", e.span);
      return { kind: "Error", type: NEVER, span: e.span };
    }
    return { kind: "Continue", type: NEVER, span: e.span };
  },

  Return(cx, e) {
    const body = cx.body;
    if (!body) {
      if (e.value) cx.checkExpr(e.value, null);
      cx.error("E0307", "`return` outside a function", e.span);
      return { kind: "Error", type: NEVER, span: e.span };
    }
    let value: TExpr | null = null;
    const ret = prune(body.ret);
    if (e.value !== null) {
      value = cx.coerce(cx.checkExpr(e.value, body.ret), body.ret, "E0307");
    } else if (ret.k !== "unit" && ret.k !== "error") {
      cx.error(
        "E0307",
        `\`return\` without a value in a function that returns \`${typeStr(ret)}\``,
        e.span,
      );
    }
    return { kind: "Return", value, type: NEVER, span: e.span };
  },
};

export { isIrrefutable };
