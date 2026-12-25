// Checking of literals, names, operators, tuples and field access.

import type * as A from "./ast.ts";
import type { Checker, ExprHandlers } from "./check.ts";
import { typeRefOf } from "./check_types.ts";
import { evalConst } from "./consteval.ts";
import { BUILTIN_FNS } from "./builtins.ts";
import type { TExpr } from "./tast.ts";
import type { Type, VariantInfo, NominalInfo } from "./types.ts";
import {
  prune, unify, typeStr, hasTrait, isNumeric, isIntLike, isFloatLike, nominalType, intMin, intMax,
  BOOL, CHAR, STR, UNIT, ERROR,
} from "./types.ts";

const COMPARISONS = new Set(["==", "!=", "<", "<=", ">", ">="]);

/** Finds a bare variant name; reports E0204 when several enums in scope have it. */
export function lookupBareVariant(cx: Checker, name: string, span: A.Ident["span"]): VariantInfo | null | "ambiguous" {
  const list = cx.mod.variants.get(name);
  if (!list || list.length === 0) return null;
  if (list.length > 1) {
    cx.error(
      "E0204",
      `variant name \`${name}\` is ambiguous: it belongs to ${list.map((v) => `\`${v.owner.name}\``).join(" and ")}`,
      span,
      `write \`${list[0]!.owner.name}.${name}\``,
    );
    return "ambiguous";
  }
  return list[0]!;
}

export function findVariant(decl: NominalInfo, name: string): VariantInfo | null {
  if (decl.kind !== "enum") return null;
  return decl.variants.find((v) => v.name === name) ?? null;
}

/** A unit variant used as a value. */
export function unitVariant(cx: Checker, v: VariantInfo, span: A.Ident["span"]): TExpr {
  if (v.shape !== "unit") {
    cx.error(
      "E0303",
      v.shape === "tuple"
        ? `variant \`${v.name}\` takes ${v.fields.length} argument${v.fields.length === 1 ? "" : "s"}: write \`${v.name}(..)\``
        : `variant \`${v.name}\` has named fields: write \`${v.name} { .. }\``,
      span,
    );
    return cx.errorExpr(span);
  }
  if (v.owner.generics.length > 0) return cx.errorExpr(span);
  return { kind: "Variant", variant: v, inits: [], type: nominalType(v.owner), span };
}

/** The trait behind each overloadable operator (SPEC.md §7). */
const OP_TRAITS: Record<string, string> = { "+": "Add", "-": "Sub", "*": "Mul", "/": "Div", "%": "Rem" };

function checkArith(cx: Checker, e: Extract<A.Expr, { kind: "Binary" }>, expected: Type | null): TExpr {
  const op = e.op as Exclude<A.BinOp, "&&" | "||">;
  const cmp = COMPARISONS.has(op);
  const hint = !cmp && expected !== null && (isNumeric(expected) || prune(expected).k === "str") ? expected : null;
  let lhs = cx.checkExpr(e.lhs, hint);
  // a literal on the left takes its type from the right operand: `1 + x`
  let rhs = cx.checkExpr(e.rhs, lhs.type);
  const lt = prune(lhs.type);
  const rt = prune(rhs.type);
  if (lt.k === "never") lhs = cx.coerce(lhs, rt.k === "never" ? UNIT : rhs.type);
  else if (rt.k === "never") rhs = cx.coerce(rhs, lhs.type);
  if (lt.k === "error" || rt.k === "error") return { kind: "Error", type: cmp ? BOOL : ERROR, span: e.span };
  if (!unify(lhs.type, rhs.type)) {
    cx.error(
      "E0301",
      `mismatched operand types for \`${op}\`: \`${typeStr(lhs.type)}\` and \`${typeStr(rhs.type)}\``,
      e.span,
      "both operands must have the same type",
    );
    return { kind: "Error", type: cmp ? BOOL : ERROR, span: e.span };
  }
  const t = prune(lhs.type);
  const bad = (need: string): TExpr => {
    const opTrait = OP_TRAITS[op];
    if (opTrait !== undefined && (t.k === "struct" || t.k === "enum")) {
      cx.error("E0602", `\`${typeStr(t)}\` does not implement \`${opTrait}\`, needed by \`${op}\``, e.span);
      return { kind: "Error", type: ERROR, span: e.span };
    }
    cx.error("E0301", `operator \`${op}\` cannot be applied to \`${typeStr(t)}\``, e.span, need);
    return { kind: "Error", type: cmp ? BOOL : ERROR, span: e.span };
  };
  switch (op) {
    case "==":
    case "!=":
      if (!hasTrait(t, "Eq")) {
        cx.error("E0602", `\`${typeStr(t)}\` does not implement \`Eq\`, needed by \`${op}\``, e.span, "add `deriving Eq`");
      }
      return { kind: "Binary", op, lhs, rhs, type: BOOL, span: e.span };
    case "<":
    case "<=":
    case ">":
    case ">=":
      if (!hasTrait(t, "Ord")) {
        cx.error("E0602", `\`${typeStr(t)}\` does not implement \`Ord\`, needed by \`${op}\``, e.span, "add `deriving Ord`");
      }
      return { kind: "Binary", op, lhs, rhs, type: BOOL, span: e.span };
    case "+":
      if (t.k === "str") return { kind: "Binary", op, lhs, rhs, type: STR, span: e.span };
      if (!isNumeric(t)) return bad("expected numbers or `str`");
      break;
    case "-":
    case "*":
    case "/":
    case "%":
      if (!isNumeric(t)) return bad("expected numbers");
      break;
    case "+%":
    case "-%":
    case "*%":
    case "&":
    case "|":
    case "^":
    case "<<":
    case ">>":
      if (!isIntLike(t)) return bad("expected integers");
      break;
  }
  return { kind: "Binary", op, lhs, rhs, type: lhs.type, span: e.span };
}

export const exprHandlers: ExprHandlers = {
  IntLit(cx, e, expected) {
    const ex = expected ? prune(expected) : null;
    let type: Type;
    if (ex && ex.k === "int") type = ex;
    else if (ex && ex.k === "var" && ex.lit === "int") type = ex;
    else type = cx.literalVar("int");
    const te: TExpr = { kind: "IntLit", value: e.value, type, span: e.span };
    if (type.k === "int") cx.checkLiteralRange(te, type);
    else cx.notePendingLiteral(te);
    return te;
  },

  FloatLit(cx, e, expected) {
    const ex = expected ? prune(expected) : null;
    let type: Type;
    if (ex && ex.k === "float") type = ex;
    else if (ex && ex.k === "var" && ex.lit === "float") type = ex;
    else type = cx.literalVar("float");
    const te: TExpr = { kind: "FloatLit", value: e.value, type, span: e.span };
    if (type.k === "float") cx.checkLiteralRange(te, type);
    else cx.notePendingLiteral(te);
    return te;
  },

  BoolLit(_cx, e) {
    return { kind: "BoolLit", value: e.value, type: BOOL, span: e.span };
  },

  CharLit(_cx, e) {
    return { kind: "CharLit", value: e.value, type: CHAR, span: e.span };
  },

  StrLit(cx, e) {
    if (e.parts.every((p) => typeof p === "string")) {
      return { kind: "StrLit", value: e.parts.join(""), type: STR, span: e.span };
    }
    const parts: (string | TExpr)[] = [];
    for (const p of e.parts) {
      if (typeof p === "string") {
        parts.push(p);
        continue;
      }
      const te = cx.checkExpr(p, null);
      const t = cx.resolved(te.type);
      if (t.k === "never") {
        parts.push(cx.coerce(te, UNIT));
        continue;
      }
      if (t.k !== "error" && !hasTrait(t, "Show")) {
        cx.error(
          "E0602",
          `\`${typeStr(t)}\` does not implement \`Show\`, needed to interpolate it into a string`,
          p.span,
          "add `deriving Show`",
        );
      }
      parts.push(te);
    }
    return { kind: "Interp", parts, type: STR, span: e.span };
  },

  Name(cx, e) {
    if (e.typeArgs !== null) return cx.unimpl("generic arguments", e.span);
    const local = cx.lookup(e.name);
    if (local) return { kind: "Local", local, type: local.type, span: e.span };
    if (e.name === "self") {
      cx.error("E0201", "`self` is only available in methods that declare it", e.span);
      return cx.errorExpr(e.span);
    }
    const item = cx.mod.items.get(e.name);
    if (item) {
      switch (item.kind) {
        case "const":
          evalConst(cx, item);
          return { kind: "Const", decl: item, type: item.type, span: e.span };
        case "fn":
          return cx.unimpl("function values (using a function without calling it)", e.span);
        case "struct":
          if (item.fields.length === 0 && item.generics.length === 0) {
            // unit struct used as a value: `Closed`
            return { kind: "StructLit", decl: item, inits: [], base: null, type: nominalType(item), span: e.span };
          }
          cx.error("E0301", `\`${e.name}\` is a struct; write \`${e.name} { .. }\` to make a value`, e.span);
          return cx.errorExpr(e.span);
        case "enum":
          cx.error("E0301", `\`${e.name}\` is an enum; write \`${e.name}.Variant\` to make a value`, e.span);
          return cx.errorExpr(e.span);
      }
    }
    const v = lookupBareVariant(cx, e.name, e.span);
    if (v === "ambiguous") return cx.errorExpr(e.span);
    if (v) return unitVariant(cx, v, e.span);
    if (BUILTIN_FNS.has(e.name)) {
      return cx.unimpl("function values (using a function without calling it)", e.span);
    }
    const tr = typeRefOf(cx, e);
    if (tr) {
      if (tr.k === "future") return cx.unimpl(tr.what, e.span);
      cx.error("E0301", `\`${e.name}\` is a type, not a value`, e.span);
      return cx.errorExpr(e.span);
    }
    if (FUTURE_NAMES[e.name]) return cx.unimpl(FUTURE_NAMES[e.name]!, e.span);
    cx.error("E0201", `unknown name \`${e.name}\``, e.span, "not found in this scope");
    return cx.errorExpr(e.span);
  },

  Unary(cx, e, expected) {
    if (e.op === "*") {
      cx.checkExpr(e.operand, null);
      return cx.unimpl("dereference (`*`) and `Box`", e.span);
    }
    if (e.op === "!") {
      const operand = cx.expect(e.operand, BOOL);
      return { kind: "Unary", op: "!", operand, type: BOOL, span: e.span };
    }
    if (e.op === "-") {
      // fold `-LITERAL` so that `-128` fits in i8
      if (e.operand.kind === "IntLit") {
        const lit: A.Expr = { kind: "IntLit", span: e.span, value: -e.operand.value, text: "-" + e.operand.text };
        return cx.checkExpr(lit, expected);
      }
      if (e.operand.kind === "FloatLit") {
        const lit: A.Expr = { kind: "FloatLit", span: e.span, value: -e.operand.value, text: "-" + e.operand.text };
        return cx.checkExpr(lit, expected);
      }
    }
    const hint = expected !== null && isNumeric(expected) ? expected : null;
    const operand = cx.checkExpr(e.operand, hint);
    const t = prune(operand.type);
    if (t.k === "error") return cx.errorExpr(e.span);
    if (t.k === "never") return operand;
    if (e.op === "-") {
      if (!isNumeric(t) || (t.k === "int" && !t.signed)) {
        cx.error(
          "E0301",
          `unary \`-\` cannot be applied to \`${typeStr(t)}\``,
          e.span,
          t.k === "int" ? "unsigned integers cannot be negated" : "expected a signed number",
        );
        return cx.errorExpr(e.span);
      }
      return { kind: "Unary", op: "-", operand, type: operand.type, span: e.span };
    }
    if (!isIntLike(t)) {
      cx.error("E0301", `unary \`~\` cannot be applied to \`${typeStr(t)}\``, e.span, "expected an integer");
      return cx.errorExpr(e.span);
    }
    return { kind: "Unary", op: "~", operand, type: operand.type, span: e.span };
  },

  Ref(cx, e) {
    cx.checkExpr(e.operand, null);
    cx.error(
      "E0404",
      "`&` is only allowed on an argument passed to an `inout` parameter",
      e.span,
    );
    return cx.errorExpr(e.span);
  },

  Binary(cx, e, expected) {
    if (e.op === "&&" || e.op === "||") {
      const lhs = cx.expect(e.lhs, BOOL);
      const rhs = cx.expect(e.rhs, BOOL);
      return { kind: "Logical", op: e.op, lhs, rhs, type: BOOL, span: e.span };
    }
    return checkArith(cx, e, expected);
  },

  Tuple(cx, e, expected) {
    if (e.elems.length === 0) return { kind: "Unit", type: UNIT, span: e.span };
    const ex = expected ? prune(expected) : null;
    const hints = ex && ex.k === "tuple" && ex.elems.length === e.elems.length ? ex.elems : null;
    const elems = e.elems.map((x, i) => {
      const te = cx.checkExpr(x, hints ? hints[i]! : null);
      return prune(te.type).k === "never" ? cx.coerce(te, UNIT) : te;
    });
    return { kind: "Tuple", elems, type: { k: "tuple", elems: elems.map((x) => x.type) }, span: e.span };
  },

  TupleIndex(cx, e) {
    const obj = cx.checkExpr(e.obj, null);
    const t = cx.resolved(obj.type);
    if (t.k === "error") return cx.errorExpr(e.span);
    if (t.k !== "tuple") {
      cx.error("E0305", `\`${typeStr(t)}\` is not a tuple: it has no field \`.${e.index}\``, e.span);
      return cx.errorExpr(e.span);
    }
    if (e.index >= t.elems.length) {
      cx.error(
        "E0305",
        `tuple \`${typeStr(t)}\` has ${t.elems.length} fields; there is no \`.${e.index}\``,
        e.span,
      );
      return cx.errorExpr(e.span);
    }
    return { kind: "TupleField", obj, index: e.index, type: t.elems[e.index]!, span: e.span };
  },

  Field(cx, e) {
    if (e.typeArgs !== null) return cx.unimpl("generic arguments", e.span);
    // `Type.NAME`: integer limits and enum variants
    const tr = typeRefOf(cx, e.obj);
    if (tr !== null) {
      if (tr.k === "future") return cx.unimpl(tr.what, e.obj.span);
      if (tr.k === "prim") {
        const t = tr.type;
        if (t.k === "int" && (e.name.name === "MIN" || e.name.name === "MAX")) {
          return { kind: "IntLit", value: e.name.name === "MIN" ? intMin(t) : intMax(t), type: t, span: e.span };
        }
        cx.error("E0201", `type \`${tr.name}\` has no constant \`${e.name.name}\``, e.name.span);
        return cx.errorExpr(e.span);
      }
      const v = findVariant(tr.decl, e.name.name);
      if (v) return unitVariant(cx, v, e.span);
      if (tr.decl.methods.has(e.name.name)) {
        return cx.unimpl("function values (using a function without calling it)", e.span);
      }
      cx.error(
        "E0201",
        tr.decl.kind === "enum"
          ? `enum \`${tr.decl.name}\` has no variant \`${e.name.name}\``
          : `struct \`${tr.decl.name}\` has no associated item \`${e.name.name}\``,
        e.name.span,
      );
      return cx.errorExpr(e.span);
    }
    const obj = cx.checkExpr(e.obj, null);
    const t = cx.resolved(obj.type);
    if (t.k === "error") return cx.errorExpr(e.span);
    if (t.k === "struct") {
      const f = t.decl.fields.find((x) => x.name === e.name.name);
      if (f) return { kind: "Field", obj, field: f, type: f.type, span: e.span };
      if (t.decl.methods.has(e.name.name)) {
        cx.error("E0305", `\`${e.name.name}\` is a method of \`${t.decl.name}\`; call it with \`()\``, e.name.span);
        return cx.errorExpr(e.span);
      }
    }
    cx.error("E0305", `no field \`${e.name.name}\` on type \`${typeStr(t)}\``, e.name.span);
    return cx.errorExpr(e.span);
  },
};

/** Prelude names of SPEC.md §12 that are not implemented yet. */
const FUTURE_NAMES: Record<string, string> = {
  Some: "the `Option` type",
  None: "the `Option` type",
  Ok: "the `Result` type",
  Err: "the `Result` type",
  Less: "the `Ordering` type",
  Equal: "the `Ordering` type",
  Greater: "the `Ordering` type",
  assume: "property tests",
  take: "the `take` helper",
  cancelled: "structured concurrency",
};

export function futureName(name: string): string | null {
  return FUTURE_NAMES[name] ?? null;
}

export { COMPARISONS };
// re-exported for check_call.ts
export { isFloatLike };
