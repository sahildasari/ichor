// Errors (SPEC.md §8): error sets, `raise`, `?`, `else` on a fallible call, `catch`, `try`.
//
// A function with an error set (`-> T ! A | B`) is *fallible*. A call of one is typed with its
// success type `T` and remembered in a side table as a "fallible operand" (`markFallible`).
// Only `?`, `else`, `catch` and `try` may consume a fallible operand: they check their operand
// with `Checker.checkOperand`. Any other expression that turns out to be a fallible operand is
// an unhandled fallible result (E0502): see `rejectUnhandled`, called from `Checker.checkExpr`.
//
// What `raise` and `?` propagate into is `BodyCx.errors` (the enclosing function's set) or,
// with `BodyCx.anyError`, anything (test bodies). A closure checker can give a closure body
// its own set by swapping these two fields.

import type { Span } from "./diag.ts";
import type * as A from "./ast.ts";
import type { Checker, ExprHandlers } from "./check.ts";
import { resolveType } from "./check_types.ts";
import { checkPattern, declareBindings } from "./check_pattern.ts";
import { resolvePath } from "./check_expr.ts";
import { checkMatchExhaustive } from "./exhaust.ts";
import { PARSE } from "./builtins.ts";
import { addErrs, flattenErrs } from "./errsets.ts";
import type { TExpr, TCatchArm, TArm, TPat, LocalVar } from "./tast.ts";
import type { Type, TypeParam } from "./types.ts";
import { prune, typeEq, tryUnify, typeStr, NEVER, UNIT, BOOL, STR, ERROR, optionOf } from "./types.ts";

// ---------------------------------------------------------------- fallible operands

const FALLIBLE = new WeakMap<TExpr, Type[]>();

/** Records that `te` is a call that can fail with `errs` (nothing is recorded for an empty set). */
export function markFallible<T extends TExpr>(te: T, errs: Type[]): T {
  if (errs.length > 0) FALLIBLE.set(te, errs);
  return te;
}

/** The error set of a fallible operand; null for an ordinary expression. */
export function errorsOf(te: TExpr): Type[] | null {
  return FALLIBLE.get(te) ?? null;
}

export function setStr(errs: Type[]): string {
  return errs.map(typeStr).join(" | ");
}

/** E0502 for a fallible operand that reached a place where nothing handles it. */
export function rejectUnhandled(cx: Checker, te: TExpr): TExpr {
  const errs = FALLIBLE.get(te);
  if (!errs) return te;
  cx.error(
    "E0502",
    `unhandled fallible result: this call can fail with \`${setStr(errs)}\``,
    te.span,
    "propagate it with `?`, or handle it with `else`, `catch` or `try`",
  );
  return cx.errorExpr(te.span);
}

// ---------------------------------------------------------------- error sets

/** The error set written after `!`: distinct nominal types, in the order written. `Never` adds nothing. */
export function resolveErrorSet(cx: Checker, exprs: A.TypeExpr[]): Type[] {
  const out: Type[] = [];
  for (const x of exprs) {
    const t = prune(resolveType(cx, x));
    if (t.k === "error" || t.k === "never") continue;
    // a generic parameter without bounds is an error parameter: `fn(T) -> U ! E`
    const param = t.k === "param" && t.bounds.size === 0 && (t.traits ?? []).length === 0;
    if (t.k !== "struct" && t.k !== "enum" && !param) {
      cx.error("E0301", `\`${typeStr(t)}\` cannot be an error type`, x.span, "an error set lists struct and enum types, or a generic parameter");
      continue;
    }
    if (!out.some((o) => typeEq(o, t))) out.push(t);
  }
  return out;
}

function inSet(set: Type[], t: Type): boolean {
  return set.some((s) => typeEq(s, t)) || set.some((s) => tryUnify(s, t));
}

function fnName(cx: Checker): string {
  return cx.body?.fn ? `\`fn ${cx.body.fn.name}\`` : "this function";
}

/** E0501 unless every type of `errs` may be propagated from here. */
function requireInSet(cx: Checker, errs: Type[], span: Span, what: string): boolean {
  const body = cx.body;
  if (body === null || body.anyError) return true;
  const set = body.errors ?? [];
  const missing = errs.filter((t) => prune(t).k !== "error" && !inSet(set, t));
  if (missing.length === 0) return true;
  if (body.errSink !== undefined) {
    addErrs(body.errSink, missing);
    return true;
  }
  if (body.task) {
    cx.error(
      "E0501",
      `${what} of \`${setStr(missing)}\`, but a task cannot fail`,
      span,
      "handle the error inside the task, or make the call itself an element of `gather`",
    );
    return false;
  }
  if (body.closure) {
    cx.error(
      "E0501",
      set.length === 0
        ? `${what} of \`${setStr(missing)}\`, but the \`fn\` type this closure is written for cannot fail`
        : `${what} of \`${setStr(missing)}\`, which is not in the error set \`${setStr(set)}\` of this closure's \`fn\` type`,
      span,
      "handle the error inside the closure",
    );
    return false;
  }
  cx.error(
    "E0501",
    set.length === 0
      ? `${what} of \`${setStr(missing)}\`, but ${fnName(cx)} has no error set`
      : `${what} of \`${setStr(missing)}\`, which is not in the error set \`${setStr(set)}\` of ${fnName(cx)}`,
    span,
    set.length === 0 ? `add \`! ${setStr(missing)}\` to the signature, or handle the error here` : `add \`${setStr(missing)}\` to the error set, or handle it here`,
  );
  return false;
}

// ---------------------------------------------------------------- else / catch

/** `call else fallback` on a fallible operand: a `catch` with the single arm `_ => fallback`. */
export function elseOnFallible(
  cx: Checker,
  e: Extract<A.Expr, { kind: "Else" }>,
  operand: TExpr,
  discard: boolean,
): TExpr {
  const type = operand.type;
  const unit = prune(type).k === "unit";
  const body = discard || unit ? cx.checkExpr(e.fallback, null, true) : cx.expect(e.fallback, type);
  const arm: TCatchArm = { errType: null, pat: { kind: "Wild", type: UNIT, span: e.fallback.span }, guard: null, body, span: e.fallback.span };
  return { kind: "Catch", operand, arms: [arm], type: discard ? UNIT : type, span: e.span };
}

/** The pattern at the head of an arm (the first alternative of an or-pattern). */
function headPattern(p: A.Pattern): A.Pattern {
  return p.kind === "POr" ? headPattern(p.alts[0]!) : p;
}

/** Which type of the error set a catch-arm pattern is for; null (reported) if none. */
function armErrorType(cx: Checker, pat: A.Pattern, errs: Type[]): Type | null {
  const head = headPattern(pat);
  if (head.kind !== "PName" && head.kind !== "PVariant" && head.kind !== "PStruct") {
    cx.error(
      "E0301",
      "a `catch` arm is a pattern of one of the error types, a typed binding `name: Type`, or `_`",
      pat.span,
    );
    return null;
  }
  const path = head.path;
  if (path.length === 1) {
    // a bare name is looked for in the error set first: the set decides between enums that
    // share a variant name
    const name = path[0]!.name;
    const item = cx.item(name);
    const found = errs.filter((t0) => {
      const t = prune(t0);
      if (t.k === "enum") return t.decl.variants.some((v) => v.name === name);
      return t.k === "struct" && item === t.decl;
    });
    if (found.length === 1) return found[0]!;
    if (found.length > 1) {
      cx.error(
        "E0204",
        `ambiguous variant \`${name}\`: several error types of \`${setStr(errs)}\` have it`,
        path[0]!.span,
        "write `Type.Variant`",
      );
      return null;
    }
  }
  const target = resolvePath(cx, path, "error pattern");
  if (target === null) return null;
  const decl = target.kind === "variant" ? target.owner : target.kind === "struct" || target.kind === "enum" ? target : null;
  const t = decl === null ? undefined : errs.find((x) => (x as { decl?: unknown }).decl === decl);
  if (t === undefined) {
    cx.error(
      "E0301",
      `this pattern does not match any type of the error set \`${setStr(errs)}\``,
      pat.span,
      "arms of `catch` match the error value",
    );
    return null;
  }
  return t;
}

function catchExpr(cx: Checker, e: Extract<A.Expr, { kind: "Catch" }>, expected: Type | null, discard: boolean): TExpr {
  const operand = cx.checkOperand(e.expr, expected);
  const errs = errorsOf(operand);
  if (errs === null) {
    const k = prune(operand.type).k;
    if (k !== "error" && k !== "never") {
      cx.error("E0301", "`catch` needs a fallible call on its left", e.expr.span, "this expression cannot fail");
    }
    return cx.errorExpr(e.span);
  }
  const type = operand.type;
  const loose = discard || prune(type).k === "unit";
  const arms: TCatchArm[] = [];
  for (const arm of e.arms) {
    cx.scoped(() => {
      const binds = new Map<string, LocalVar>();
      const p = arm.pat;
      let errType: Type | null = null;
      let pat: TPat = { kind: "Wild", type: UNIT, span: p.span };
      let ok = true;
      const bindAs = (name: A.Ident, t: Type): void => {
        const local = cx.newLocal(name.name, t, false, "pattern", name.span);
        if (name.name !== "_") binds.set(name.name, local);
        errType = t;
        pat = { kind: "Bind", local, type: t, span: p.span };
      };
      if (p.kind === "PTyped") {
        const t = prune(resolveType(cx, p.type));
        if (t.k === "error") ok = false;
        else if (t.k === "param") {
          cx.error("E0301", `the errors of \`${t.name}\` are not known here: match them with \`_\``, p.type.span);
          ok = false;
        } else if (!errs.some((x) => typeEq(x, t))) {
          cx.error("E0301", `\`${typeStr(t)}\` is not in the error set \`${setStr(errs)}\` of this call`, p.type.span);
          ok = false;
        } else bindAs(p.name, t);
      } else if (p.kind === "PBind") {
        if (errs.length === 1 && errs[0]!.k !== "param") bindAs(p.name, errs[0]!);
        else {
          cx.error(
            "E0301",
            `\`${p.name.name}\` could be any of \`${setStr(errs)}\``,
            p.span,
            `say which: \`${p.name.name}: Type\`, or use \`_\``,
          );
          ok = false;
        }
      } else if (p.kind !== "PWild") {
        const t = armErrorType(cx, p, errs);
        if (t === null) ok = false;
        else {
          errType = t;
          pat = checkPattern(cx, p, t, binds, false);
        }
      }
      declareBindings(cx, binds);
      const guard = arm.guard ? cx.expect(arm.guard, BOOL) : null;
      cx.finishLiterals();
      const body = loose ? cx.checkExpr(arm.body, null, true) : cx.expect(arm.body, type);
      cx.finishLiterals();
      if (ok) arms.push({ errType, pat, guard, body, span: arm.span });
      else arms.push({ errType: null, pat: { kind: "Wild", type: ERROR, span: p.span }, guard: null, body, span: arm.span });
    });
  }
  // every error type must be covered (E0320)
  const fake = { span: e.span, scrut: { span: e.expr.span } } as Extract<A.Expr, { kind: "Match" }>;
  const total = arms.some((a) => a.errType === null && a.guard === null);
  if (!total) {
    for (const t of errs) {
      const mine: TArm[] = arms.filter((a) => a.errType !== null && typeEq(a.errType, t));
      if (mine.length === 0) {
        cx.error(
          "E0320",
          `non-exhaustive catch: the error type \`${typeStr(t)}\` is not handled`,
          { file: e.span.file, start: e.expr.span.start, end: e.expr.span.end },
          "add an arm for it, or a `_` arm",
        );
      } else checkMatchExhaustive(cx, t, mine, fake);
    }
  }
  return { kind: "Catch", operand, arms, type: discard ? UNIT : type, span: e.span };
}

// ---------------------------------------------------------------- T.parse

/** `T.__parse(s)` inside the prelude: the text as a number of type `T`, or `None`. */
export function parseBuiltin(cx: Checker, param: TypeParam, args: A.Expr[], span: Span): TExpr {
  if (args.length !== 1) {
    cx.error("E0303", `\`__parse\` takes 1 argument, found ${args.length}`, span);
    return cx.errorExpr(span);
  }
  const arg = cx.expect(args[0]!, STR);
  return { kind: "Builtin", def: PARSE, typeArgs: [param], args: [{ mode: "read", expr: arg }], text: "", type: optionOf(cx.lang, param), span };
}

// ---------------------------------------------------------------- handlers

export const exprHandlers: ExprHandlers = {
  Raise(cx, e) {
    const body = cx.body;
    const set = body?.errors ?? [];
    const value = cx.checkExpr(e.value, set.length === 1 ? set[0]! : null);
    const t = cx.resolved(value.type);
    if (t.k === "never") return value;
    if (t.k === "error" || value.kind === "Error") return { kind: "Error", type: NEVER, span: e.span };
    if (t.k !== "struct" && t.k !== "enum") {
      cx.error("E0301", `cannot raise a value of type \`${typeStr(t)}\``, e.value.span, "errors are struct and enum values");
      return { kind: "Error", type: NEVER, span: e.span };
    }
    if (!requireInSet(cx, [t], e.span, "`raise`")) return { kind: "Error", type: NEVER, span: e.span };
    return { kind: "Raise", value, type: NEVER, span: e.span };
  },

  Question(cx, e) {
    const operand = cx.checkOperand(e.operand, null);
    const errs = errorsOf(operand);
    const body = cx.body;
    if (errs !== null) {
      requireInSet(cx, errs, e.span, "`?` propagates an error");
      return { kind: "Question", operand, mode: "fallible", via: "raise", type: operand.type, span: e.span };
    }
    const t = cx.resolved(operand.type);
    if (t.k === "error" || t.k === "never") return operand;
    const ret = body ? prune(body.ret) : ERROR;
    if (t.k === "enum" && t.decl === cx.lang.result) {
      const [ok, err] = [t.args[0]!, t.args[1]!];
      const set = body?.errors ?? [];
      let via: "raise" | "return" = "raise";
      if (body?.anyError || inSet(set, err)) via = "raise";
      else if (set.length === 0 && ret.k === "enum" && ret.decl === cx.lang.result && tryUnify(ret.args[1]!, err)) via = "return";
      else requireInSet(cx, [err], e.span, "`?` propagates an error");
      return { kind: "Question", operand, mode: "result", via, type: ok, span: e.span };
    }
    if (t.k === "enum" && t.decl === cx.lang.option) {
      if (!body?.anyError && !(ret.k === "enum" && ret.decl === cx.lang.option)) {
        cx.error(
          "E0501",
          `\`?\` on an \`Option\` propagates \`None\`, but ${fnName(cx)} does not return an \`Option\``,
          e.span,
          "use `else` to supply a fallback",
        );
      }
      return { kind: "Question", operand, mode: "option", via: "return", type: t.args[0]!, span: e.span };
    }
    if (t.k === "var") {
      cx.known(t, e.operand.span);
      return cx.errorExpr(e.span);
    }
    cx.error(
      "E0301",
      `\`?\` needs a fallible call, a \`Result\` or an \`Option\`, found \`${typeStr(t)}\``,
      e.operand.span,
      "this expression cannot fail",
    );
    return cx.errorExpr(e.span);
  },

  Try(cx, e) {
    const operand = cx.checkOperand(e.operand, null);
    const errs = errorsOf(operand);
    if (errs === null) {
      const k = prune(operand.type).k;
      if (k !== "error" && k !== "never") {
        cx.error("E0301", "`try` needs a fallible call", e.operand.span, "this expression cannot fail");
      }
      return cx.errorExpr(e.span);
    }
    if (errs.length !== 1 || errs[0]!.k === "param") {
      cx.error(
        "E0503",
        `\`try\` needs an error set with exactly one type, found \`${setStr(errs)}\``,
        e.span,
        "handle the errors with `catch`",
      );
      return cx.errorExpr(e.span);
    }
    const result = cx.lang.result;
    if (!result) return cx.errorExpr(e.span);
    return { kind: "Try", operand, type: { k: "enum", decl: result, args: [operand.type, errs[0]!] }, span: e.span };
  },

  Catch: catchExpr,
};
