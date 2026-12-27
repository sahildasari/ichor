// Numeric conversions (SPEC.md §2): `T(x)`, `T.wrap(x)`, `T.sat(x)`, `T.try(x)`, `T.from(x)`.

import type { Span } from "./diag.ts";
import type * as A from "./ast.ts";
import type { Checker } from "./check.ts";
import type { TypeRef } from "./check_types.ts";
import { FITS } from "./builtins.ts";
import { callFn } from "./check_call.ts";
import type { TExpr } from "./tast.ts";
import type { Type } from "./types.ts";
import { prune, unify, typeStr, typeEq, optionOf, I64, I16, U8, F64, BOOL } from "./types.ts";

type PrimRef = Extract<TypeRef, { k: "prim" }>;

/** Is `T(x)` from `src` to `dst` lossless (SPEC.md §2)? */
export function isLossless(src: Type, dst: Type): boolean {
  if (typeEq(src, dst)) return src.k === "int" || src.k === "float" || src.k === "char";
  if (src.k === "int" && dst.k === "int") {
    if (src.signed === dst.signed) return dst.bits >= src.bits;
    return !src.signed && dst.signed && dst.bits > src.bits;
  }
  if (src.k === "int" && dst.k === "float") return dst.bits === 64 || src.bits <= 16;
  if (src.k === "float" && dst.k === "float") return dst.bits >= src.bits;
  if (src.k === "char" && dst.k === "int") return isLossless({ k: "int", name: "u32", bits: 32, signed: false }, dst);
  if (src.k === "int" && dst.k === "char") return src.bits === 8 && !src.signed;
  return false;
}

/** The operand of a conversion; an unconstrained literal takes a type that suits the target. */
function convOperand(cx: Checker, arg: A.Expr, target: Type, lossless: boolean): TExpr {
  const te = cx.checkExpr(arg, null);
  const t = prune(te.type);
  if (t.k === "var" && t.lit === "int") {
    // wrap / sat / try / from take any integer: a bare literal there is an i64
    if (!lossless) unify(t, I64);
    else if (target.k === "int") unify(t, target);
    else if (target.k === "float") unify(t, target.bits === 64 ? I64 : I16);
    else if (target.k === "char") unify(t, U8);
    else unify(t, I64);
  } else if (t.k === "var" && t.lit === "float") {
    unify(t, target.k === "float" && lossless ? target : F64);
  }
  return te;
}

export function conversion(cx: Checker, tr: PrimRef, args: A.Expr[], span: Span): TExpr {
  const target = tr.type;
  if (args.length !== 1) {
    for (const a of args) cx.checkExpr(a, null);
    cx.error("E0303", `the conversion \`${tr.name}(..)\` takes 1 argument, found ${args.length}`, span);
    return { kind: "Error", type: target, span };
  }
  const operand = convOperand(cx, args[0]!, target, true);
  const src = prune(operand.type);
  if (src.k === "error") return { kind: "Error", type: target, span };
  if (src.k === "never") return operand;
  if (!isLossless(src, target)) {
    let hint = "";
    if (target.k === "int" && src.k === "int") hint = `use \`${tr.name}.wrap(x)\`, \`${tr.name}.sat(x)\` or \`${tr.name}.try(x)\``;
    else if (target.k === "int" && src.k === "float") hint = `use \`${tr.name}.sat(x)\` or \`${tr.name}.try(x)\``;
    else if (target.k === "float" && (src.k === "int" || src.k === "float")) hint = `use \`${tr.name}.from(x)\``;
    else if (target.k === "int" && src.k === "char") hint = `go through \`u32\`: \`${tr.name}.try(u32(c))\``;
    else if (target.k === "char") hint = src.k === "int" ? "use `char.try(x)`: not every number is a character" : "for text use `str.from_utf8` or `str.from_chars`";
    else if (target.k === "str") hint = "use `x.show()` or string interpolation";
    cx.error(
      "E0310",
      `\`${tr.name}(..)\` cannot convert from \`${typeStr(src)}\`: the conversion is not lossless`,
      span,
      hint,
    );
    return { kind: "Error", type: target, span };
  }
  return { kind: "Conv", mode: "lossless", operand, type: target, span };
}

/**
 * `T.try(x)`: `Some(converted)` when `x` is exactly representable in `T`, else `None`.
 * Lowered to `{ let v = x; if <v fits T> { Some(<convert v>) } else { None } }`.
 */
function tryConversion(cx: Checker, target: Type, operand: TExpr, src: Type, span: Span): TExpr {
  const option = cx.lang.option;
  const some = option?.variants.find((v) => v.name === "Some");
  const none = option?.variants.find((v) => v.name === "None");
  if (!option || !some || !none) return cx.unimpl("`T.try(x)` without the prelude", span);
  const type = optionOf(cx.lang, target);
  const local = cx.newLocal("try", src, false, "let", span);
  local.hidden = true;
  const read: TExpr = { kind: "Local", local, type: src, span };
  const mode = target.k === "float" ? "from" : src.k === "float" ? "sat" : "wrap";
  const fits: TExpr = { kind: "Builtin", def: FITS, typeArgs: [target], args: [{ mode: "read", expr: read }], text: "", type: BOOL, span };
  const converted: TExpr = { kind: "Conv", mode, operand: read, type: target, span };
  return {
    kind: "Block",
    stmts: [{ kind: "Let", span, pat: { kind: "Bind", local, type: src, span }, init: operand, else: null }],
    tail: {
      kind: "If",
      cond: fits,
      then: { kind: "Variant", variant: some, inits: [{ field: some.fields[0]!, value: converted }], type, span },
      else: { kind: "Variant", variant: none, inits: [], type, span },
      type,
      span,
    },
    type,
    span,
  };
}

/** `T.wrap(x)`, `T.sat(x)`, `T.from(x)`, `T.try(x)`, `T.parse(s)` on a primitive type. */
export function primStatic(cx: Checker, tr: PrimRef, name: A.Ident, args: A.Expr[], span: Span): TExpr {
  const target = tr.type;
  const method = name.name;
  const numericTarget = target.k === "int" || target.k === "float";
  if (numericTarget && method === "parse") {
    // `T.parse(s) -> T ! ParseError`, written in the prelude
    const parse = cx.program.prelude?.items.get("__parse_num");
    if (parse && parse.kind === "fn") return callFn(cx, parse, null, args, span, { owner: null, explicit: null, expected: target });
  }
  if (target.k === "str" && method === "from_utf8") {
    const f = cx.program.ext.get("str")?.get("from_utf8");
    if (f) return callFn(cx, f, null, args, span, { owner: null, explicit: null, expected: null });
  }
  const valid =
    (target.k === "int" && (method === "wrap" || method === "sat")) ||
    (target.k === "float" && method === "from") ||
    ((numericTarget || target.k === "char") && method === "try");
  if (!valid) {
    for (const a of args) cx.checkExpr(a, null);
    cx.error("E0201", `type \`${tr.name}\` has no function \`${method}\``, name.span);
    return cx.errorExpr(span);
  }
  if (args.length !== 1) {
    for (const a of args) cx.checkExpr(a, null);
    cx.error("E0303", `\`${tr.name}.${method}\` takes 1 argument, found ${args.length}`, span);
    return { kind: "Error", type: method === "try" ? optionOf(cx.lang, target) : target, span };
  }
  const operand = convOperand(cx, args[0]!, target, false);
  const src = cx.resolved(operand.type);
  const result = method === "try" ? optionOf(cx.lang, target) : target;
  if (src.k === "error") return { kind: "Error", type: result, span };
  if (src.k === "never") return operand;
  const ok = method === "wrap" || target.k === "char" ? src.k === "int" : src.k === "int" || src.k === "float";
  if (!ok) {
    cx.error(
      "E0301",
      `\`${tr.name}.${method}\` cannot convert from \`${typeStr(src)}\``,
      args[0]!.span,
      method === "wrap" || target.k === "char" ? "expected an integer" : "expected a number",
    );
    return { kind: "Error", type: result, span };
  }
  if (method === "try") return tryConversion(cx, target, operand, src, span);
  return { kind: "Conv", mode: method as "wrap" | "sat" | "from", operand, type: target, span };
}
