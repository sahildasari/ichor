// Function values (SPEC.md §10): `fn(..) -> R` types, closure literals, named functions used
// as values, calls of function values, and the non-escaping rule (E0420).
//
// Escaping or not is decided where a closure literal is written: `noteBorrowedClosure` (called
// by `checkArg` in check_call.ts) marks a literal that is passed directly to a non-`own`
// parameter of `fn` type; every other literal escapes. The `Closure` handler below then
//   - opens the closure's own `BodyCx`: its `ret` (so `return` leaves the closure), no loops,
//     and its capability context: a non-escaping closure shares the enclosing body's `caps`
//     (its effects are charged to the enclosing function), an escaping one has none and
//     reports E0512 instead of E0510 (`BodyCx.closure.escaping`, read by `Checker.requireCap`);
//   - records the captured variables in `Closure.captures` (the ownership checker needs them
//     for moves, borrows and the drop of the environment).
// A closure has its own error set: the one of the `fn` type it is written for, or, where that
// type ends in a generic error parameter (or there is no such type), whatever its body raises
// and propagates (check_errors.ts, errsets.ts). `uses` on a `fn` type is checked in check_fnuses.ts.

import type { Span } from "./diag.ts";
import type * as A from "./ast.ts";
import type { Checker, ExprHandlers, BodyCx } from "./check.ts";
import { resolveType } from "./check_types.ts";
import { checkArgs } from "./check_call.ts";
import { checkPattern, declareBindings } from "./check_pattern.ts";
import { isIrrefutable } from "./exhaust.ts";
import type { TExpr, TPat, LocalVar, Capture } from "./tast.ts";
import { childExprs, placeRoot } from "./tast.ts";
import type { Type, FnType, FnInfo, Subst, BuiltinTrait, TypeVar } from "./types.ts";
import { flattenErrs, openErrSet, isOpenErrSet, addErrs, closeErrSet } from "./errsets.ts";
import { resolveErrorSet, markFallible } from "./check_errors.ts";
import { checkFnTypeUses } from "./check_fnuses.ts";
import { prune, unify, typeStr, freshVar, makeSubst, substType, typeEq, ERROR, UNIT } from "./types.ts";

/** Resolves `fn(A, inout B) -> R`. */
export function fnTypeOf(cx: Checker, t: Extract<A.TypeExpr, { kind: "TFn" }>): Type {
  const params = t.params.map((p) => ({ mode: p.mode, type: resolveType(cx, p.type) }));
  const ret = t.ret ? resolveType(cx, t.ret) : UNIT;
  const errs = resolveErrorSet(cx, t.errors);
  checkFnTypeUses(cx, t);
  return { k: "fn", params, ret, errs };
}

/** Closure literals passed directly to a non-`own` parameter of `fn` type: they do not escape. */
const borrowed = new WeakSet<A.Expr>();
/** The same for any argument expression in that position (a function name), by its span object. */
const borrowedSpans = new WeakSet<Span>();

export function noteBorrowedClosure(arg: A.Expr, mode: A.ParamMode, paramType: Type): void {
  if (mode !== "read" || prune(paramType).k !== "fn") return;
  if (arg.kind === "Closure") borrowed.add(arg);
  borrowedSpans.add(arg.span);
}

/** An argument of a call that already failed: nothing is known about how it would be used. */
export function checkLooseArg(cx: Checker, arg: A.Expr): void {
  const e = arg.kind === "Ref" ? arg.operand : arg;
  if (e.kind === "Closure") {
    // no complaints about a parameter type that cannot be inferred, or about escaping
    borrowed.add(e);
    cx.checkExpr(e, ERROR);
  } else cx.checkExpr(e, null);
}

// ---------------------------------------------------------------- captures

function patLocals(p: TPat, out: Set<LocalVar>): void {
  switch (p.kind) {
    case "Bind":
      out.add(p.local);
      return;
    case "Variant":
    case "Struct":
      p.fields.forEach((x) => patLocals(x, out));
      return;
    case "Tuple":
      p.elems.forEach((x) => patLocals(x, out));
      return;
    case "Or":
      p.alts.forEach((x) => patLocals(x, out));
      return;
  }
}

/** The variables a closure body uses but does not declare, in order of first use. */
export function capturesOf(params: LocalVar[], body: TExpr): Capture[] {
  const declared = new Set<LocalVar>(params);
  const used = new Map<LocalVar, Capture>();
  const use = (l: LocalVar, mutated: boolean): void => {
    const c = used.get(l);
    if (c) c.mutated ||= mutated;
    else used.set(l, { local: l, mutated });
  };
  const write = (e: TExpr): void => {
    const root = placeRoot(e);
    if (root !== null) use(root, true);
  };
  const visit = (e: TExpr): void => {
    switch (e.kind) {
      case "Local":
        use(e.local, false);
        return;
      case "Block":
        for (const s of e.stmts) {
          if (s.kind === "Let") patLocals(s.pat, declared);
          else if (s.kind === "Assign") write(s.target);
        }
        break;
      case "With":
        for (const b of e.bindings) {
          if (b.local !== null) declared.add(b.local);
          if (b.byRef) write(b.handler);
        }
        break;
      case "Catch":
        for (const a of e.arms) patLocals(a.pat, declared);
        break;
      case "IfLet":
      case "WhileLet":
      case "ForEach":
        patLocals(e.pat, declared);
        if (e.kind === "ForEach" && e.byRef) write(e.iter);
        if (e.kind !== "ForEach" && e.mode === "ref") write(e.scrut);
        break;
      case "Match":
        for (const a of e.arms) patLocals(a.pat, declared);
        if (e.mode === "ref") write(e.scrut);
        break;
      case "ForRange":
        declared.add(e.local);
        break;
      case "Call":
      case "Builtin":
      case "CallValue":
      case "IfaceCall":
        for (const a of e.args) if (a.mode === "inout") write(a.expr);
        break;
      case "Closure":
        // what an inner closure captures from further out is captured here as well
        for (const p of e.params) declared.add(p);
        for (const c of e.captures) use(c.local, c.mutated);
        break;
    }
    for (const c of childExprs(e)) visit(c);
  };
  visit(body);
  return [...used.values()].filter((c) => !declared.has(c.local));
}

// ---------------------------------------------------------------- closure literals

function checkClosure(cx: Checker, e: Extract<A.Expr, { kind: "Closure" }>, expected: Type | null): TExpr {
  const ex = expected ? prune(expected) : null;
  let want: FnType | null = null;
  let mismatch = false;
  if (ex !== null && ex.k === "fn") {
    if (ex.params.length === e.params.length) want = ex;
    else {
      cx.error(
        "E0301",
        `type mismatch: expected \`${typeStr(ex)}\`, found a closure with ${e.params.length} parameter${e.params.length === 1 ? "" : "s"}`,
        e.span,
      );
      mismatch = true;
    }
  }
  const escaping = !borrowed.has(e);
  const outer = cx.body;
  return cx.scoped(() => {
    const params: LocalVar[] = [];
    const destructured: { local: LocalVar; pat: TPat; byRef: boolean }[] = [];
    const sig: FnType["params"] = [];
    e.params.forEach((p, i) => {
      const w = want?.params[i] ?? null;
      let type: Type;
      if (p.type !== null) {
        type = resolveType(cx, p.type);
        if (w !== null && !unify(type, w.type)) {
          cx.error("E0301", `type mismatch: expected \`${typeStr(w.type)}\`, found \`${typeStr(type)}\``, p.type.span, "the parameter type of this closure");
          type = ERROR;
        }
      } else if (w !== null) {
        type = w.type;
      } else {
        if (!mismatch && (ex === null || ex.k !== "error")) {
          cx.error(
            "E0304",
            "cannot infer the type of this closure parameter",
            p.pat.span,
            "write the type, `(x: T) => ..`, or give the closure a `fn(..)` type to fit",
          );
        }
        type = ERROR;
      }
      const mode: A.ParamMode = w?.mode ?? "read";
      sig.push({ mode, type });
      if (p.pat.kind === "PBind" || p.pat.kind === "PWild") {
        const name = p.pat.kind === "PBind" ? p.pat.name.name : "_";
        const local = cx.newLocal(name, type, mode === "inout", "param", p.pat.span, mode);
        if (name !== "_") cx.declare(local);
        params.push(local);
        return;
      }
      // a pattern parameter: `((a, b)) => ..` takes one value and destructures it
      // like a one-armed `match` on it: parts of a borrowed argument are borrowed, those of an
      // `inout` argument can be modified, those of an `own` one can be moved
      const byRef = mode === "inout";
      const local = cx.newLocal("argument", type, byRef, "param", p.pat.span, mode);
      local.hidden = true;
      params.push(local);
      const binds = new Map<string, LocalVar>();
      const pat = checkPattern(cx, p.pat, type, binds, byRef);
      if (byRef) for (const l of binds.values()) l.mode = "inout";
      const k = prune(type).k;
      if (k !== "error" && k !== "never" && !isIrrefutable(cx, pat)) {
        cx.error("E0322", "refutable pattern in a closure parameter: the argument might not match", p.pat.span, "match inside the closure body instead");
      }
      declareBindings(cx, binds);
      destructured.push({ local, pat, byRef });
    });
    const ret: Type = want?.ret ?? freshVar(null);
    // The closure's error set. With a `fn` type to fit, that type's set, open where it names a
    // generic error parameter still to be inferred; otherwise inferred from the body.
    let errs: Type[] = want?.errs ?? [];
    let fixed = flattenErrs(errs);
    let sink = fixed.find((t): t is TypeVar => t.k === "var");
    fixed = fixed.filter((t) => t !== sink);
    // (a variable this closure opens, it also binds)
    const opened = want === null || (sink !== undefined && !isOpenErrSet(sink));
    if (want === null) {
      sink = freshVar(null);
      errs = [sink];
    }
    if (sink !== undefined) openErrSet(sink);
    // The closure's own body context. This is where its capability and error context is
    // decided: see the header comment.
    const inner: BodyCx = {
      fn: outer?.fn ?? null,
      test: outer?.test ?? null,
      ret,
      loops: [],
      selfType: outer?.selfType ?? null,
      caps: escaping ? new Set() : outer?.caps ?? new Set(),
      closure: { escaping },
      // an escaping closure may not use capabilities (E0512, check_caps.ts `requireCapability`)
      capsEscaping: escaping ? true : outer?.capsEscaping,
      errors: fixed,
      ...(sink !== undefined ? { errSink: sink } : {}),
    };
    cx.body = inner;
    let body: TExpr;
    try {
      if (prune(ret).k === "unit") body = cx.checkExpr(e.body, UNIT, true);
      else body = cx.coerce(cx.checkExpr(e.body, ret), ret);
    } finally {
      cx.body = outer;
      if (opened && sink !== undefined) closeErrSet(sink);
    }
    // a closure that never produces a value (`() => panic("..")`) returns `()`
    const r = prune(ret);
    if (r.k === "var" && r.lit === null && prune(body.type).k === "never") r.ref = UNIT;
    for (const { local, pat, byRef } of destructured.reverse()) {
      const scrut: TExpr = { kind: "Local", local, type: local.type, span: pat.span };
      const arm = { pat, guard: null, body, span: body.span };
      body = { kind: "Match", scrut, arms: [arm], type: body.type, span: body.span, ...(byRef ? { mode: "ref" as const } : {}) };
    }
    const captures = capturesOf(params, body);
    const type: FnType = { k: "fn", params: sig, ret, errs };
    if (mismatch) return cx.errorExpr(e.span);
    return { kind: "Closure", params, body, ret, captures, escaping, type, span: e.span };
  });
}

// ---------------------------------------------------------------- named functions as values

/** `f` used without a call: a function value. Generic functions are instantiated from the expected type. */
export function fnValue(cx: Checker, fn: FnInfo, span: Span, expected: Type | null): TExpr {
  if (fn.self !== null || fn.selfType !== null) return cx.unimpl("methods as function values (wrap the call in a closure)", span);
  // The capabilities of the function are needed where its value is taken, and (like a closure
  // literal) the value may only use them if it cannot escape: passed directly to a non-`own`
  // `fn` parameter.
  if (fn.uses.length > 0 && !borrowedSpans.has(span)) {
    cx.error(
      "E0512",
      `the function value \`${fn.name}\` uses the \`${fn.uses[0]!.name}\` capability and may escape here`,
      span,
      "pass it directly to a non-`own` `fn` parameter, or call it inside a closure given to one",
    );
  } else for (const cap of fn.uses) cx.requireCap(cap, `\`${fn.name}\``, span);
  let s: Subst | null = null;
  let targs: Type[] = [];
  if (fn.generics.length > 0) {
    targs = fn.generics.map((g) => cx.freshInfer(span, `the type parameter \`${g.name}\` of \`${fn.name}\``));
    s = makeSubst(fn.generics, targs);
  }
  const type: FnType = {
    k: "fn",
    params: fn.params.map((p) => ({ mode: p.mode, type: substType(p.type, s) })),
    ret: substType(fn.ret, s),
    errs: fn.errors.map((t) => substType(t, s)),
  };
  if (s !== null) {
    cx.hint(type, expected);
    fn.generics.forEach((g, i) => {
      const why = `needed by \`${fn.name}\` (its parameter \`${g.name}\` is bounded by it)`;
      for (const b of g.bounds) cx.requireTrait(targs[i]!, b as BuiltinTrait, span, why);
      for (const tr of g.traits ?? []) cx.requireTrait(targs[i]!, tr, span, why);
    });
  }
  // A function fits a `fn` type with a larger error set: its thunk widens the result
  // (emit_closure.ts). It contributes its errors to a generic error parameter.
  const ex = expected ? prune(expected) : null;
  if (ex !== null && ex.k === "fn" && ex.errs.length > 0) {
    const mine = flattenErrs(type.errs);
    const want = flattenErrs(ex.errs);
    const sink = want.find((t): t is TypeVar => t.k === "var" && isOpenErrSet(t));
    const missing = mine.filter((t) => !want.some((w) => typeEq(w, t)));
    if (sink !== undefined) addErrs(sink, missing);
    if (sink !== undefined || missing.length === 0) type.errs = ex.errs;
  }
  return { kind: "FnRef", fn, typeArgs: targs, type, span };
}

/** A call `f(args)` where `f` is a value of `fn` type; null if it is not one. */
export function callValue(cx: Checker, callee: TExpr, args: A.Expr[], span: Span): TExpr | null {
  const t = cx.resolved(callee.type);
  if (t.k !== "fn") return null;
  const checked = checkArgs(cx, t.params, args, span, "this function value");
  if (checked.length !== t.params.length) return { kind: "Error", type: t.ret, span };
  return markFallible({ kind: "CallValue", callee, args: checked, type: t.ret, span }, flattenErrs(t.errs));
}

export const exprHandlers: ExprHandlers = {
  Closure: checkClosure,
};

// ---------------------------------------------------------------- E0420

function isBorrowedFn(l: LocalVar): boolean {
  return l.origin === "param" && l.mode === "read" && prune(l.type).k === "fn";
}

/**
 * A parameter of type `fn(..)` without `own` may hold a closure that borrows its captures, so
 * it can only be called or passed on to another such parameter (SPEC.md §10). Anything else
 * (binding, storing, returning, capturing in an escaping closure) is E0420.
 */
export function checkEscapes(cx: Checker, body: TExpr): void {
  visitFnUses(body, (l, span, how) => {
    if (!isBorrowedFn(l)) return;
    cx.error(
      "E0420",
      `non-escaping closure escapes: the parameter \`${l.name}\` ${how}`,
      span,
      `it can only be called or passed on; declare it \`own ${l.name}: fn(..)\` to keep it`,
    );
  });
}

/**
 * Finds the closures bound by `let f = (..) => ..` where `f` is only called, or passed to a
 * parameter that cannot keep it. Such a closure is destroyed at the end of the block it is
 * written in, before any variable it uses, so it may borrow what it cannot move (own.ts).
 */
export function markLocalClosures(body: TExpr): void {
  const found = new Map<LocalVar, Extract<TExpr, { kind: "Closure" }>>();
  const collect = (e: TExpr): void => {
    if (e.kind === "Block") {
      for (const s of e.stmts) {
        if (s.kind === "Let" && s.pat.kind === "Bind" && s.init.kind === "Closure" && s.init.escaping) found.set(s.pat.local, s.init);
      }
    }
    for (const c of childExprs(e)) collect(c);
  };
  collect(body);
  if (found.size === 0) return;
  visitFnUses(body, (l) => void found.delete(l));
  for (const c of found.values()) c.stays = true;
}

/** Calls `escapes` for every use of a variable that is not a call of it or a loan to a call. */
function visitFnUses(body: TExpr, escapes: (l: LocalVar, span: Span, how: string) => void): void {
  const passable = (mode: A.ParamMode, type: Type | undefined): boolean => mode === "read" && type !== undefined && prune(type).k === "fn";
  const visit = (e: TExpr, ok: boolean): void => {
    switch (e.kind) {
      case "Local":
        if (!ok) escapes(e.local, e.span, "is used as a value here");
        return;
      case "CallValue": {
        visit(e.callee, true);
        const t = prune(e.callee.type);
        e.args.forEach((a, i) => visit(a.expr, t.k === "fn" && passable(a.mode, t.params[i]?.type)));
        return;
      }
      case "Call": {
        const off = e.args.length - e.fn.params.length;
        e.args.forEach((a, i) => visit(a.expr, i >= off && passable(a.mode, e.fn.params[i - off]?.type)));
        return;
      }
      case "Closure":
        if (e.escaping && !e.stays) {
          for (const c of e.captures) escapes(c.local, e.span, "is captured by a closure that escapes");
        }
        visit(e.body, false);
        return;
      default:
        for (const c of childExprs(e)) visit(c, false);
    }
  };
  visit(body, false);
}
