// Checking of literals, names, operators, tuples and field access.

import { f32FromDecimal } from "./f32.ts";
import type { Label, Span } from "./diag.ts";
import type * as A from "./ast.ts";
import type { Checker, ExprHandlers } from "./check.ts";
import { typeRefOf, requireBounds } from "./check_types.ts";
import { evalConst } from "./consteval.ts";
import { BUILTIN_FNS, findBuiltinMethod } from "./builtins.ts";
import { conversionHint, didYouMean, nameHint, variantHint } from "./suggest.ts";
import { fnValue } from "./check_closure.ts";
import { hasOperator } from "./check_traits.ts";
import type { TExpr } from "./tast.ts";
import type { Type, VariantInfo, NominalInfo, ItemInfo, ModuleInfo, StructType, EnumType } from "./types.ts";
import {
  prune, unify, typeStr, isNumeric, isIntLike, isFloatLike, nominalType, intMin, intMax, fieldTypeIn, listOf,
  BOOL, CHAR, STR, UNIT, ERROR, U64,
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

/** The variant `name` of one of the public enums of another module (`geo.Circle`). */
export function variantOfModule(mod: ModuleInfo, name: string): VariantInfo | null {
  for (const e of mod.enums) {
    if (!e.pub) continue;
    const v = e.variants.find((x) => x.name === name);
    if (v) return v;
  }
  return null;
}

/**
 * The type of a use of the struct or enum `decl`: with the given generic arguments, or with
 * fresh inference variables that the expected type (a hint) and the fields then decide.
 */
export function instNominal(
  cx: Checker,
  decl: NominalInfo,
  args: Type[] | null,
  span: Span,
  expected: Type | null,
): StructType | EnumType {
  if (args !== null || decl.generics.length === 0) return nominalType(decl, args ?? []);
  const t = nominalType(
    decl,
    decl.generics.map((g) => cx.freshInfer(span, `the type argument \`${g.name}\` of \`${decl.name}\``)),
  );
  cx.hint(t, expected);
  requireBounds(cx, decl, t.args, span);
  return t;
}

/**
 * Resolves a dotted path that names a struct, a variant or another item: `Name`, `Enum.Variant`,
 * `module.Name`, `module.Enum.Variant`, `module.Variant`. Reports E0201/E0203/E0204 itself.
 */
export function resolvePath(cx: Checker, path: A.Ident[], what: string): ItemInfo | VariantInfo | null {
  let i = 0;
  let mod: ModuleInfo | null = null;
  if (path.length > 1) {
    mod = cx.moduleAlias(path[0]!.name);
    if (mod !== null) i = 1;
  }
  const first = path[i]!;
  const rest = path.length - i - 1;
  const full = path.map((p) => p.name).join(".");
  if (rest === 0) {
    if (mod !== null) {
      if (mod.items.has(first.name)) return cx.itemOf(mod, first);
      const v = variantOfModule(mod, first.name);
      if (v) return v;
      cx.error("E0201", `module \`${mod.name}\` has no item \`${first.name}\``, first.span);
      return null;
    }
    if (first.name === "Self") {
      const self = cx.body?.selfType;
      if (self && (self.k === "struct" || self.k === "enum")) return self.decl;
      cx.error("E0201", "`Self` does not name a struct here", first.span);
      return null;
    }
    const item = cx.item(first.name);
    if (item) return item;
    const v = lookupBareVariant(cx, first.name, first.span);
    if (v === "ambiguous") return null;
    if (v) return v;
    const future = futureName(first.name);
    if (future) cx.diags.unimplemented(future, first.span);
    else cx.error("E0201", `unknown ${what} \`${first.name}\``, first.span, variantHint(cx, first.name));
    return null;
  }
  if (rest === 1) {
    const item = mod !== null ? (mod.items.has(first.name) ? cx.itemOf(mod, first) : undefined) : cx.item(first.name);
    if (item === null) return null;
    if (item && item.kind === "enum") {
      const v = findVariant(item, path[i + 1]!.name);
      if (v) return v;
      cx.error("E0201", `enum \`${item.name}\` has no variant \`${path[i + 1]!.name}\``, path[i + 1]!.span, didYouMean(path[i + 1]!.name, item.variants.map((v) => v.name)));
      return null;
    }
    if (item) {
      cx.error("E0201", `\`${first.name}\` is not an enum`, first.span);
      return null;
    }
  }
  cx.error("E0201", `unknown ${what} \`${full}\``, path[0]!.span);
  return null;
}

/** A unit variant used as a value. */
export function unitVariant(
  cx: Checker,
  v: VariantInfo,
  span: A.Ident["span"],
  args: Type[] | null = null,
  expected: Type | null = null,
): TExpr {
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
  return { kind: "Variant", variant: v, inits: [], type: instNominal(cx, v.owner, args, span, expected), span };
}

/** The value an item denotes when its name is used as an expression. */
export function itemValue(cx: Checker, item: ItemInfo, name: string, span: Span, expected: Type | null): TExpr {
  switch (item.kind) {
    case "const":
      evalConst(cx, item);
      return { kind: "Const", decl: item, type: item.type, span };
    case "fn":
      return fnValue(cx, item, span, expected);
    case "struct":
      if (item.fields.length === 0) {
        // unit struct used as a value: `Closed`
        return { kind: "StructLit", decl: item, inits: [], base: null, type: instNominal(cx, item, null, span, expected), span };
      }
      cx.error("E0301", `\`${name}\` is a struct; write \`${name} { .. }\` to make a value`, span);
      return cx.errorExpr(span);
    case "enum":
      cx.error("E0301", `\`${name}\` is an enum; write \`${name}.Variant\` to make a value`, span);
      return cx.errorExpr(span);
    case "alias":
      cx.error("E0301", `\`${name}\` is a type, not a value`, span);
      return cx.errorExpr(span);
    case "interface":
      cx.error("E0301", `\`${name}\` is an interface, not a value`, span, `call its methods as \`${name}.method(..)\``);
      return cx.errorExpr(span);
  }
}

/** Looks through boxes: `Box<T>` values are dereferenced automatically for fields and methods. */
export function autoDeref(cx: Checker, e: TExpr): TExpr {
  for (;;) {
    const t = cx.resolved(e.type);
    if (t.k !== "app" || t.name !== "Box") return e;
    e = { kind: "Deref", obj: e, type: t.args[0]!, span: e.span };
  }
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
      operandHint(cx, lhs.type, rhs.type),
    );
    return { kind: "Error", type: cmp ? BOOL : ERROR, span: e.span };
  }
  const t = prune(lhs.type);
  const bad = (need: string): TExpr => {
    const opTrait = OP_TRAITS[op];
    // a user type with an impl of the operator's trait (or a parameter bounded by it): the
    // node stays a `Binary`; the emitter calls the impl's method once the type is concrete
    if (opTrait !== undefined && hasOperator(cx, t, op)) return { kind: "Binary", op, lhs, rhs, type: lhs.type, span: e.span };
    if (opTrait !== undefined && (t.k === "struct" || t.k === "enum" || t.k === "param")) {
      cx.error("E0602", `\`${typeStr(t)}\` does not implement \`${opTrait}\`, needed by \`${op}\``, e.span);
      return { kind: "Error", type: ERROR, span: e.span };
    }
    cx.error("E0301", `operator \`${op}\` cannot be applied to \`${typeStr(t)}\``, e.span, need);
    return { kind: "Error", type: cmp ? BOOL : ERROR, span: e.span };
  };
  switch (op) {
    case "==":
    case "!=":
      cx.requireTrait(t, "Eq", e.span, `needed by \`${op}\``);
      return { kind: "Binary", op, lhs, rhs, type: BOOL, span: e.span };
    case "<":
    case "<=":
    case ">":
    case ">=":
      cx.requireTrait(t, "Ord", e.span, `needed by \`${op}\``);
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
    const te: TExpr = { kind: "FloatLit", value: e.value, value32: f32FromDecimal(e.text), type, span: e.span };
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
      if (te.kind === "IntLit") {
        const n = te.value;
        cx.diags.warn("W0002", `\`{${n}}\` in a string inserts the number ${n}, without the braces`, p.span,
          `for a literal brace write \`\\{${n}}\`, or \`r"..."\` for text without interpolation`);
      }
      const t = cx.resolved(te.type);
      if (t.k === "never") {
        parts.push(cx.coerce(te, UNIT));
        continue;
      }
      cx.requireTrait(t, "Show", p.span, "needed to interpolate it into a string");
      parts.push(te);
    }
    return { kind: "Interp", parts, type: STR, span: e.span };
  },

  Name(cx, e, expected) {
    const local = e.typeArgs === null ? cx.lookup(e.name) : null;
    if (local) return { kind: "Local", local, type: local.type, span: e.span };
    if (e.name === "self") {
      cx.error("E0201", "`self` is only available in methods that declare it", e.span);
      return cx.errorExpr(e.span);
    }
    if (e.typeArgs !== null) {
      // `Name<Args>` alone is a type; `f<T>` without a call would be a function value
      const tr = typeRefOf(cx, e);
      if (tr !== null && tr.k === "nominal" && tr.decl.kind === "struct" && tr.decl.fields.length === 0) {
        return { kind: "StructLit", decl: tr.decl, inits: [], base: null, type: instNominal(cx, tr.decl, tr.args, e.span, expected), span: e.span };
      }
      if (tr !== null) {
        cx.error("E0301", `\`${e.name}<..>\` is a type, not a value`, e.span);
        return cx.errorExpr(e.span);
      }
      if (cx.item(e.name)?.kind === "fn" || BUILTIN_FNS.has(e.name)) {
        return cx.unimpl("a built-in function or method used as a value; wrap the call in a closure, `x => f(x)`", e.span);
      }
      cx.error("E0201", `unknown name \`${e.name}\``, e.span, nameHint(cx, e.name));
      return cx.errorExpr(e.span);
    }
    if (cx.typeParams.has(e.name)) {
      cx.error("E0301", `\`${e.name}\` is a type parameter, not a value`, e.span);
      return cx.errorExpr(e.span);
    }
    const item = cx.item(e.name);
    if (item) return itemValue(cx, item, e.name, e.span, expected);
    const v = lookupBareVariant(cx, e.name, e.span);
    if (v === "ambiguous") return cx.errorExpr(e.span);
    if (v) return unitVariant(cx, v, e.span, null, expected);
    if (BUILTIN_FNS.has(e.name)) {
      return cx.unimpl("a built-in function or method used as a value; wrap the call in a closure, `x => f(x)`", e.span);
    }
    const tr = typeRefOf(cx, e);
    if (tr) {
      if (tr.k === "future") return cx.unimpl(tr.what, e.span);
      cx.error("E0301", `\`${e.name}\` is a type, not a value`, e.span);
      return cx.errorExpr(e.span);
    }
    if (cx.mod.imports.has(e.name)) {
      cx.error("E0301", `\`${e.name}\` is a module, not a value`, e.span, `write \`${e.name}.item\``);
      return cx.errorExpr(e.span);
    }
    if (FUTURE_NAMES[e.name]) return cx.unimpl(FUTURE_NAMES[e.name]!, e.span);
    cx.error("E0201", `unknown name \`${e.name}\``, e.span, nameHint(cx, e.name));
    return cx.errorExpr(e.span);
  },

  Unary(cx, e, expected) {
    if (e.op === "*") {
      const obj = cx.checkExpr(e.operand, null);
      const t = cx.known(obj.type, e.operand.span);
      if (t.k === "error") return cx.errorExpr(e.span);
      if (t.k !== "app" || t.name !== "Box") {
        cx.error("E0301", `cannot dereference \`${typeStr(t)}\`: \`*\` works on a \`Box\``, e.span);
        return cx.errorExpr(e.span);
      }
      return { kind: "Deref", obj, type: t.args[0]!, span: e.span };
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
      if (!isNumeric(t) && hasOperator(cx, t, "neg")) return { kind: "Unary", op: "-", operand, type: operand.type, span: e.span };
      if (t.k === "struct" || t.k === "enum" || t.k === "param") {
        cx.error("E0602", `\`${typeStr(t)}\` does not implement \`Neg\`, needed by unary \`-\``, e.span);
        return cx.errorExpr(e.span);
      }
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

  List(cx, e, expected) {
    const ex = expected ? prune(expected) : null;
    const elem: Type = ex && ex.k === "app" && ex.name === "List" ? ex.args[0]! : cx.freshInfer(e.span, "the element type of this list");
    const elems = e.elems.map((x) => cx.expect(x, elem));
    return { kind: "ListLit", elems, type: listOf(elem), span: e.span };
  },

  Index(cx, e) {
    const obj = autoDeref(cx, cx.checkExpr(e.obj, null));
    const t = cx.known(obj.type, e.obj.span);
    if (t.k === "app" && t.name === "List") {
      const index = cx.expect(e.index, U64);
      return { kind: "Index", obj, index, coll: "list", type: t.args[0]!, span: e.span };
    }
    if (t.k === "app" && t.name === "Map") {
      // only in the prelude (no other module can name `__at`): the address that `Map.__slot`
      // yielded is used in place of a key, so that `Map.update` looks the key up once
      if (e.index.kind === "Name" && e.index.name === "__at" && cx.mod.isPrelude) {
        return { kind: "Index", obj, index: cx.expect(e.index, U64), coll: "slot", type: t.args[1]!, span: e.span };
      }
      const index = cx.expect(e.index, t.args[0]!);
      return { kind: "Index", obj, index, coll: "map", type: t.args[1]!, span: e.span };
    }
    cx.checkExpr(e.index, null);
    if (t.k !== "error" && t.k !== "never") {
      cx.error(
        "E0305",
        `cannot index a value of type \`${typeStr(t)}\``,
        e.span,
        t.k === "str" ? "use `s.byte(i)`, `s.slice(a, b)` or `s.chars()`" : "only `List` and `Map` can be indexed",
      );
    }
    return cx.errorExpr(e.span);
  },

  TupleIndex(cx, e) {
    const obj = autoDeref(cx, cx.checkExpr(e.obj, null));
    const t = cx.known(obj.type, e.obj.span);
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

  Field(cx, e, expected) {
    // `module.NAME`: a constant, unit struct or unit variant of another module
    if (e.obj.kind === "Name" && e.obj.typeArgs === null) {
      const mod = cx.moduleAlias(e.obj.name);
      if (mod !== null) {
        if (e.typeArgs !== null) return cx.unimpl("a built-in function or method used as a value; wrap the call in a closure, `x => f(x)`", e.span);
        if (!mod.items.has(e.name.name)) {
          const v = variantOfModule(mod, e.name.name);
          if (v) return unitVariant(cx, v, e.span, null, expected);
        }
        const item = cx.itemOf(mod, e.name);
        if (item === null) return cx.errorExpr(e.span);
        return itemValue(cx, item, `${e.obj.name}.${e.name.name}`, e.span, expected);
      }
    }
    // `Type.NAME`: integer limits and enum variants
    const tr = typeRefOf(cx, e.obj);
    if (tr !== null) {
      if (e.typeArgs !== null) return cx.unimpl("a built-in function or method used as a value; wrap the call in a closure, `x => f(x)`", e.span);
      if (tr.k === "future") return cx.unimpl(tr.what, e.obj.span);
      if (tr.k === "prim") {
        const t = tr.type;
        if (t.k === "int" && (e.name.name === "MIN" || e.name.name === "MAX")) {
          return { kind: "IntLit", value: e.name.name === "MIN" ? intMin(t) : intMax(t), type: t, span: e.span };
        }
        cx.error("E0201", `type \`${tr.name}\` has no constant \`${e.name.name}\``, e.name.span);
        return cx.errorExpr(e.span);
      }
      if (tr.k !== "nominal") {
        cx.error(
          "E0201",
          `type \`${tr.k === "app" ? tr.name : tr.param.name}\` has no associated item \`${e.name.name}\``,
          e.name.span,
        );
        return cx.errorExpr(e.span);
      }
      const v = findVariant(tr.decl, e.name.name);
      if (v) return unitVariant(cx, v, e.span, tr.args, expected);
      if (tr.decl.methods.has(e.name.name)) {
        return cx.unimpl("a built-in function or method used as a value; wrap the call in a closure, `x => f(x)`", e.span);
      }
      cx.error(
        "E0201",
        tr.decl.kind === "enum"
          ? `enum \`${tr.decl.name}\` has no variant \`${e.name.name}\``
          : `struct \`${tr.decl.name}\` has no associated item \`${e.name.name}\``,
        e.name.span,
        didYouMean(e.name.name, tr.decl.kind === "enum" ? tr.decl.variants.map((v) => v.name) : tr.decl.methods.keys()),
      );
      return cx.errorExpr(e.span);
    }
    if (e.typeArgs !== null) {
      cx.checkExpr(e.obj, null);
      return cx.unimpl("a built-in function or method used as a value; wrap the call in a closure, `x => f(x)`", e.span);
    }
    const obj = autoDeref(cx, cx.checkExpr(e.obj, null));
    const t = cx.known(obj.type, e.obj.span);
    if (t.k === "error") return cx.errorExpr(e.span);
    if (t.k === "struct") {
      const f = t.decl.fields.find((x) => x.name === e.name.name);
      if (f) return { kind: "Field", obj, field: f, type: fieldTypeIn(t, f), span: e.span };
      if (t.decl.methods.has(e.name.name)) {
        cx.error("E0305", `\`${e.name.name}\` is a method of \`${t.decl.name}\`; call it with \`()\``, e.name.span, { label: "", swap: { from: e.name.name, to: `${e.name.name}()` } });
        return cx.errorExpr(e.span);
      }
    }
    cx.error("E0305", `no field \`${e.name.name}\` on type \`${typeStr(t)}\``, e.name.span, memberHint(t, e.name.name));
    return cx.errorExpr(e.span);
  },
};

/** Prelude names of SPEC.md §12 that are not implemented yet. */
const FUTURE_NAMES: Record<string, string> = {
  assume: "`assume` used as a value",
};

/** For a field that does not exist: a similar field, or the method of that name. */
function memberHint(t: Type, name: string): Label {
  if (findBuiltinMethod(t, name) !== null && !name.startsWith("__")) return { label: `\`${name}\` is a method; call it with \`()\``, swap: { from: name, to: `${name}()` } };
  return t.k === "struct" ? didYouMean(name, [...t.decl.fields.map((f) => f.name), ...t.decl.methods.keys()]) : "";
}

function operandHint(cx: Checker, a: Type, b: Type): string {
  const ta = prune(a);
  const tb = prune(b);
  // text on one side: the other has to become text; else convert the literal or the narrower one
  const hint = ta.k === "str" ? conversionHint(cx, tb, ta) : tb.k === "str" ? conversionHint(cx, ta, tb) : null;
  if (hint !== null) return hint;
  for (const [x, y] of [[ta, tb], [tb, ta]] as const) {
    if (x.k === "enum" && x.decl === cx.lang.option && y.k !== "enum") return conversionHint(cx, x, y) ?? "both operands must have the same type";
  }
  const widerFirst = ta.k === "int" && tb.k === "int" ? ta.bits > tb.bits : isFloatLike(ta);
  const other = widerFirst ? conversionHint(cx, tb, ta) : conversionHint(cx, ta, tb);
  return other === null || other.startsWith("wrap") ? "both operands must have the same type" : `both operands must have the same type; ${other}`;
}

export function futureName(name: string): string | null {
  return FUTURE_NAMES[name] ?? null;
}

export { COMPARISONS };
// re-exported for check_call.ts
export { isFloatLike };
