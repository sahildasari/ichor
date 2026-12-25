// Checking of calls: functions, methods, variant constructors, built-ins, conversions,
// and struct literals.

import type { Span } from "./diag.ts";
import type * as A from "./ast.ts";
import type { Checker, ExprHandlers } from "./check.ts";
import { typeRefOf } from "./check_types.ts";
import type { TypeRef } from "./check_types.ts";
import { lookupBareVariant, findVariant, futureName } from "./check_expr.ts";
import type { BuiltinDef, ParamSpec } from "./builtins.ts";
import { BUILTIN_FNS, HOST_CAPS, HOST_METHODS, HOST_FUTURE, FUTURE_METHODS, findBuiltinMethod, typeKeyOf } from "./builtins.ts";
import type { TExpr, TArg, FieldInitT, LocalVar } from "./tast.ts";
import type { Type, FnInfo, VariantInfo, StructInfo, FieldInfo, NominalInfo } from "./types.ts";
import { prune, unify, typeStr, typeEq, hasTrait, isCopy, freshVar, nominalType, ERROR, I64, I16, U8, F64, UNIT } from "./types.ts";

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * Checks call arguments against parameters (SPEC.md §6 table): `inout` parameters need
 * `&place` with a mutable place of exactly the parameter type; other parameters refuse `&`.
 */
export function checkArgs(
  cx: Checker,
  params: { mode: A.ParamMode; type: Type; name?: string }[],
  args: A.Expr[],
  span: Span,
  what: string,
): TArg[] {
  if (params.length !== args.length) {
    cx.error("E0303", `${what} takes ${plural(params.length, "argument")}, found ${args.length}`, span);
  }
  const out: TArg[] = [];
  args.forEach((arg, i) => {
    const p = params[i];
    if (!p) {
      cx.checkExpr(arg.kind === "Ref" ? arg.operand : arg, null);
      return;
    }
    out.push(checkArg(cx, p, arg));
  });
  return out;
}

function checkArg(cx: Checker, p: { mode: A.ParamMode; type: Type; name?: string }, arg: A.Expr): TArg {
  if (arg.kind === "Ref") {
    if (p.mode !== "inout") {
      cx.checkExpr(arg.operand, p.type);
      cx.error(
        "E0404",
        `\`&\` is only for \`inout\` parameters${p.name ? `; parameter \`${p.name}\` is not \`inout\`` : ""}`,
        arg.span,
        "remove the `&`",
      );
      return { mode: p.mode, expr: cx.errorExpr(arg.span) };
    }
    const place = cx.checkExpr(arg.operand, p.type);
    cx.requireMutable(place, "inout-arg");
    const t = prune(place.type);
    if (t.k !== "error" && !unify(t, p.type)) {
      cx.error(
        "E0301",
        `type mismatch: expected \`${typeStr(p.type)}\`, found \`${typeStr(t)}\``,
        arg.span,
        "an `inout` argument must have exactly the parameter's type",
      );
    }
    return { mode: "inout", expr: place };
  }
  if (p.mode === "inout") {
    const te = cx.checkExpr(arg, p.type);
    if (prune(te.type).k !== "error") {
      cx.error(
        "E0404",
        `${p.name ? `parameter \`${p.name}\`` : "this parameter"} is \`inout\`: pass a mutable place marked with \`&\``,
        arg.span,
        "write `&` before the argument",
      );
    }
    return { mode: "inout", expr: cx.errorExpr(arg.span) };
  }
  return { mode: p.mode, expr: cx.expect(arg, p.type) };
}

/** The path of a place: its root variable and the fields selected from it. */
function placePath(e: TExpr): { root: LocalVar; path: string[] } | null {
  switch (e.kind) {
    case "Local":
      return { root: e.local, path: [] };
    case "Field": {
      const p = placePath(e.obj);
      return p && { root: p.root, path: [...p.path, e.field.name] };
    }
    case "TupleField": {
      const p = placePath(e.obj);
      return p && { root: p.root, path: [...p.path, String(e.index)] };
    }
    default:
      return null;
  }
}

/**
 * Exclusivity (SPEC.md §6 rule 3): within one call an `&place` argument or `inout self`
 * receiver must not overlap another argument passed by reference (E0410). Two places overlap
 * when one is a prefix of the other. `Copy` arguments are values and never conflict.
 */
function checkOverlap(cx: Checker, args: TArg[]): void {
  const refs: { root: LocalVar; path: string[]; excl: boolean; expr: TExpr }[] = [];
  for (const a of args) {
    const p = placePath(a.expr);
    if (p === null) continue;
    const excl = a.mode === "inout";
    if (!excl && isCopy(cx.resolved(a.expr.type))) continue;
    refs.push({ ...p, excl, expr: a.expr });
  }
  const text = (e: TExpr): string => e.span.file.text.slice(e.span.start, e.span.end);
  for (let j = 1; j < refs.length; j++) {
    for (let i = 0; i < j; i++) {
      const a = refs[i]!;
      const b = refs[j]!;
      if (!(a.excl || b.excl) || a.root !== b.root) continue;
      const n = Math.min(a.path.length, b.path.length);
      if (a.path.slice(0, n).join("/") !== b.path.slice(0, n).join("/")) continue;
      const [ex, other] = a.excl ? [a, b] : [b, a];
      cx.error(
        "E0410",
        `\`${text(other.expr)}\` overlaps \`${text(ex.expr)}\`, which this call accesses exclusively`,
        b.expr.span,
        "overlapping access in one call",
      );
      break;
    }
  }
}

function callFn(cx: Checker, fn: FnInfo, recv: TExpr | null, args: A.Expr[], span: Span): TExpr {
  for (const cap of fn.uses) cx.requireCap(cap, `\`${fn.name}\``, span);
  const targs = checkArgs(cx, fn.params, args, span, `\`${fn.name}\``);
  const all = recv ? [{ mode: fn.self!, expr: recv }, ...targs] : targs;
  checkOverlap(cx, all);
  return { kind: "Call", fn, typeArgs: [], args: all, type: fn.ret, span };
}

function variantCall(cx: Checker, v: VariantInfo, args: A.Expr[], span: Span): TExpr {
  if (v.shape !== "tuple") {
    for (const a of args) cx.checkExpr(a, null);
    cx.error(
      "E0303",
      v.shape === "unit"
        ? `variant \`${v.name}\` takes no arguments: write just \`${v.name}\``
        : `variant \`${v.name}\` has named fields: write \`${v.name} { .. }\``,
      span,
    );
    return cx.errorExpr(span);
  }
  const targs = checkArgs(
    cx,
    v.fields.map((f) => ({ mode: "own" as const, type: f.type })),
    args,
    span,
    `variant \`${v.name}\``,
  );
  if (v.owner.generics.length > 0 || targs.length !== v.fields.length) return cx.errorExpr(span);
  const inits: FieldInitT[] = targs.map((a, i) => ({ field: v.fields[i]!, value: a.expr }));
  return { kind: "Variant", variant: v, inits, type: nominalType(v.owner), span };
}

function specOk(cx: Checker, spec: ParamSpec, t: Type, span: Span, name: string): void {
  if (spec !== "Show" && spec !== "Ord") return;
  const r = cx.resolved(t);
  if (r.k !== "error" && !hasTrait(r, spec)) {
    cx.error("E0602", `\`${typeStr(r)}\` does not implement \`${spec}\`, needed by \`${name}\``, span, `add \`deriving ${spec}\``);
  }
}

/** A call of a built-in function or method; `recv` is the already-checked receiver. */
export function callBuiltin(cx: Checker, def: BuiltinDef, recv: TExpr | null, args: A.Expr[], span: Span, e: A.Expr): TExpr {
  const out: TArg[] = [];
  let selfType: Type | null = null;
  if (def.uses !== undefined) cx.requireCap(def.uses, `\`${def.name}\``, span);
  if (recv !== null) {
    selfType = cx.resolved(recv.type);
    if (def.self === "inout") cx.requireMutable(recv, "receiver", def.name);
    out.push({ mode: def.self ?? "read", expr: recv });
  }
  if (def.params.length !== args.length) {
    cx.error("E0303", `\`${def.name}\` takes ${plural(def.params.length, "argument")}, found ${args.length}`, span);
    for (const a of args) cx.checkExpr(a.kind === "Ref" ? a.operand : a, null);
    return { kind: "Error", type: def.ret === "Self" ? ERROR : def.ret, span };
  }
  args.forEach((arg, i) => {
    const p = def.params[i]!;
    const spec = p.type;
    if (spec === "Self" && selfType !== null) {
      out.push(checkArg(cx, { mode: p.mode, type: selfType }, arg));
    } else if (typeof spec === "string" && p.mode === "inout") {
      // `swap(&a, ..)`: any mutable place; later "Self" parameters take its type
      const a = checkArg(cx, { mode: "inout", type: freshVar(null) }, arg);
      if (selfType === null) selfType = cx.resolved(a.expr.type);
      out.push(a);
    } else if (typeof spec === "string") {
      // "Show" / "Ord" / "Any" (or "Self" as the first argument of a function)
      const inner = arg.kind === "Ref" ? arg.operand : arg;
      if (arg.kind === "Ref" && p.mode !== "inout") {
        cx.error("E0404", "`&` is only for `inout` parameters", arg.span, "remove the `&`");
      }
      const te = cx.checkExpr(inner, null);
      const t = cx.resolved(te.type);
      specOk(cx, spec, t, arg.span, def.name);
      if (selfType === null) selfType = t;
      out.push({ mode: p.mode, expr: t.k === "never" ? cx.coerce(te, UNIT) : te });
    } else {
      out.push(checkArg(cx, { mode: p.mode, type: spec }, arg));
    }
  });
  checkOverlap(cx, out);
  const type = def.ret === "Self" ? selfType ?? ERROR : def.ret;
  const text = args.length > 0 ? e.span.file.text.slice(args[0]!.span.start, args[0]!.span.end) : "";
  return { kind: "Builtin", def, typeArgs: [], args: out, text, type, span };
}

// ---------------------------------------------------------------- conversions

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
    // wrap / sat / from take any integer: a bare literal there is an i64
    if (!lossless) unify(t, I64);
    else if (target.k === "int") unify(t, target);
    else if (target.k === "float") unify(t, target.bits === 64 ? I64 : I16);
    else if (target.k === "char") unify(t, U8);
    else unify(t, I64);
  } else if (t.k === "var" && t.lit === "float") {
    unify(t, target.k === "float" ? target : F64);
  }
  return te;
}

function conversion(cx: Checker, tr: Extract<TypeRef, { k: "prim" }>, args: A.Expr[], span: Span): TExpr {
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

/** `T.wrap(x)`, `T.sat(x)`, `T.from(x)`, `T.try(x)`, `T.parse(s)` on a primitive type. */
function primStatic(cx: Checker, tr: Extract<TypeRef, { k: "prim" }>, name: A.Ident, args: A.Expr[], span: Span): TExpr {
  const target = tr.type;
  const method = name.name;
  const numericTarget = target.k === "int" || target.k === "float";
  if (numericTarget && (method === "try" || method === "parse")) {
    for (const a of args) cx.checkExpr(a, null);
    return cx.unimpl(method === "try" ? "`T.try(x)` (needs `Option`)" : "`T.parse(s)` (needs error sets)", span);
  }
  const valid =
    (target.k === "int" && (method === "wrap" || method === "sat")) || (target.k === "float" && method === "from");
  if (!valid) {
    for (const a of args) cx.checkExpr(a, null);
    cx.error("E0201", `type \`${tr.name}\` has no function \`${method}\``, name.span);
    return cx.errorExpr(span);
  }
  if (args.length !== 1) {
    for (const a of args) cx.checkExpr(a, null);
    cx.error("E0303", `\`${tr.name}.${method}\` takes 1 argument, found ${args.length}`, span);
    return { kind: "Error", type: target, span };
  }
  const operand = convOperand(cx, args[0]!, target, false);
  const src = cx.resolved(operand.type);
  if (src.k === "error") return { kind: "Error", type: target, span };
  if (src.k === "never") return operand;
  const ok = method === "wrap" ? src.k === "int" : src.k === "int" || src.k === "float";
  if (!ok) {
    cx.error(
      "E0301",
      `\`${tr.name}.${method}\` cannot convert from \`${typeStr(src)}\``,
      args[0]!.span,
      method === "wrap" ? "expected an integer" : "expected a number",
    );
    return { kind: "Error", type: target, span };
  }
  return { kind: "Conv", mode: method as "wrap" | "sat" | "from", operand, type: target, span };
}

// ---------------------------------------------------------------- struct literals

function structFields(
  cx: Checker,
  e: Extract<A.Expr, { kind: "StructLit" }>,
  fields: FieldInfo[],
  what: string,
  allowMissing: boolean,
): FieldInitT[] {
  const inits: FieldInitT[] = [];
  const seen = new Set<string>();
  for (const init of e.fields) {
    const f = fields.find((x) => x.name === init.name.name);
    const valueExpr: A.Expr = init.value ?? { kind: "Name", span: init.name.span, name: init.name.name, typeArgs: null };
    if (!f) {
      cx.checkExpr(valueExpr, null);
      cx.error("E0306", `${what} has no field \`${init.name.name}\``, init.name.span, "unknown field");
      continue;
    }
    if (seen.has(f.name)) {
      cx.checkExpr(valueExpr, null);
      cx.error("E0306", `field \`${f.name}\` is given more than once`, init.name.span);
      continue;
    }
    seen.add(f.name);
    inits.push({ field: f, value: cx.expect(valueExpr, f.type) });
  }
  if (!allowMissing) {
    const missing = fields.filter((f) => !seen.has(f.name)).map((f) => `\`${f.name}\``);
    if (missing.length > 0) {
      cx.error("E0306", `missing field${missing.length === 1 ? "" : "s"} ${missing.join(", ")} in ${what}`, e.span);
    }
  }
  return inits;
}

function resolveLitPath(cx: Checker, e: Extract<A.Expr, { kind: "StructLit" }>): StructInfo | VariantInfo | null {
  const path = e.path;
  const first = path[0]!;
  if (path.length === 1) {
    if (first.name === "Self") {
      const self = cx.body?.selfType;
      if (self && self.k === "struct") return self.decl;
      cx.error("E0201", "`Self { .. }` is only available inside an `impl` of a struct", first.span);
      return null;
    }
    const item = cx.mod.items.get(first.name);
    if (item && item.kind === "struct") return item;
    if (item) {
      cx.error("E0301", `\`${first.name}\` is not a struct`, first.span);
      return null;
    }
    const v = lookupBareVariant(cx, first.name, first.span);
    if (v === "ambiguous") return null;
    if (v) return v;
    const future = futureName(first.name);
    if (future) {
      cx.diags.unimplemented(future, first.span);
      return null;
    }
    cx.error("E0201", `unknown struct or variant \`${first.name}\``, first.span);
    return null;
  }
  if (path.length === 2) {
    const item = cx.mod.items.get(first.name);
    if (item && item.kind === "enum") {
      const v = findVariant(item, path[1]!.name);
      if (v) return v;
      cx.error("E0201", `enum \`${item.name}\` has no variant \`${path[1]!.name}\``, path[1]!.span);
      return null;
    }
    if (item) {
      cx.error("E0201", `\`${first.name}\` is not an enum`, first.span);
      return null;
    }
  }
  if (!cx.mod.items.has(first.name) && !cx.lookup(first.name)) {
    cx.diags.unimplemented("imports and modules", e.span);
    return null;
  }
  cx.error("E0201", `unknown struct or variant \`${path.map((p) => p.name).join(".")}\``, e.span);
  return null;
}

// ---------------------------------------------------------------- handlers

function checkLoose(cx: Checker, args: A.Expr[]): void {
  for (const a of args) cx.checkExpr(a.kind === "Ref" ? a.operand : a, null);
}

function staticCall(cx: Checker, decl: NominalInfo, name: A.Ident, args: A.Expr[], span: Span): TExpr {
  const v = findVariant(decl, name.name);
  if (v) return variantCall(cx, v, args, span);
  const m = decl.methods.get(name.name);
  if (m) {
    if (m.self !== null) {
      checkLoose(cx, args);
      cx.error(
        "E0305",
        `\`${name.name}\` is a method: call it on a value, \`value.${name.name}(..)\``,
        name.span,
      );
      return { kind: "Error", type: m.ret, span };
    }
    return callFn(cx, m, null, args, span);
  }
  checkLoose(cx, args);
  cx.error("E0201", `\`${decl.name}\` has no function${decl.kind === "enum" ? " or variant" : ""} \`${name.name}\``, name.span);
  return cx.errorExpr(span);
}

function methodCall(cx: Checker, recv: TExpr, name: A.Ident, args: A.Expr[], span: Span, e: A.Expr): TExpr {
  const t = cx.resolved(recv.type);
  if (t.k === "error") {
    checkLoose(cx, args);
    return cx.errorExpr(span);
  }
  if (t.k === "never") {
    checkLoose(cx, args);
    return recv;
  }
  if (t.k === "struct" || t.k === "enum") {
    const m = t.decl.methods.get(name.name);
    if (m) {
      if (m.self === null) {
        checkLoose(cx, args);
        cx.error(
          "E0305",
          `\`${name.name}\` is a static function: call it as \`${t.decl.name}.${name.name}(..)\``,
          name.span,
        );
        return { kind: "Error", type: m.ret, span };
      }
      if (m.self === "inout") cx.requireMutable(recv, "receiver", name.name);
      return callFn(cx, m, recv, args, span);
    }
  }
  const def = findBuiltinMethod(t, name.name);
  if (def) {
    if (def.id === "any.show" && !hasTrait(t, "Show")) {
      cx.error("E0602", `\`${typeStr(t)}\` does not implement \`Show\``, name.span, "add `deriving Show`");
    }
    if (def.id === "any.eq" && !hasTrait(t, "Eq")) {
      cx.error("E0602", `\`${typeStr(t)}\` does not implement \`Eq\``, name.span, "add `deriving Eq`");
    }
    if (def.id === "any.clone" && !cloneable(t)) {
      checkLoose(cx, args);
      return cx.unimpl(`\`clone\` for \`${typeStr(t)}\``, span);
    }
    return callBuiltin(cx, def, recv, args, span, e);
  }
  checkLoose(cx, args);
  const future = FUTURE_METHODS[`${typeKeyOf(t)}.${name.name}`] ?? FUTURE_METHODS[`any.${name.name}`];
  if (future !== undefined) return cx.unimpl(future, name.span);
  if (t.k === "struct" && t.decl.fields.some((f) => f.name === name.name)) {
    cx.error("E0305", `\`${name.name}\` is a field of \`${t.decl.name}\`, not a method`, name.span);
  } else {
    cx.error("E0305", `no method \`${name.name}\` on type \`${typeStr(t)}\``, name.span);
  }
  return cx.errorExpr(span);
}

/** Types whose `clone` is implemented: plain copies and `str`, and aggregates of those. */
function cloneable(t0: Type): boolean {
  const t = prune(t0);
  switch (t.k) {
    case "tuple":
      return t.elems.every(cloneable);
    case "struct":
      return t.decl.fields.every((f) => cloneable(f.type));
    case "enum":
      return t.decl.variants.every((v) => v.fields.every((f) => cloneable(f.type)));
    case "param":
      return false;
    default:
      return true;
  }
}

export const exprHandlers: ExprHandlers = {
  Call(cx, e) {
    const callee = e.callee;
    if (callee.kind === "Name") {
      if (callee.typeArgs !== null) {
        checkLoose(cx, e.args);
        return cx.unimpl("generic arguments", callee.span);
      }
      const name = callee.name;
      const local = cx.lookup(name);
      if (local) {
        checkLoose(cx, e.args);
        const t = prune(local.type);
        if (t.k !== "error") {
          cx.error("E0305", `\`${name}\` is not callable: it has type \`${typeStr(t)}\``, callee.span);
        }
        return cx.errorExpr(e.span);
      }
      const item = cx.mod.items.get(name);
      if (item) {
        switch (item.kind) {
          case "fn":
            return callFn(cx, item, null, e.args, e.span);
          case "struct":
            checkLoose(cx, e.args);
            cx.error("E0305", `\`${name}\` is a struct: write \`${name} { .. }\` to make a value`, callee.span);
            return cx.errorExpr(e.span);
          case "enum":
            checkLoose(cx, e.args);
            cx.error("E0305", `\`${name}\` is an enum: write \`${name}.Variant(..)\` to make a value`, callee.span);
            return cx.errorExpr(e.span);
          case "const":
            checkLoose(cx, e.args);
            cx.error("E0305", `constant \`${name}\` is not callable`, callee.span);
            return cx.errorExpr(e.span);
        }
      }
      const v = lookupBareVariant(cx, name, callee.span);
      if (v === "ambiguous") {
        checkLoose(cx, e.args);
        return cx.errorExpr(e.span);
      }
      if (v) return variantCall(cx, v, e.args, e.span);
      const def = BUILTIN_FNS.get(name);
      if (def) return callBuiltin(cx, def, null, e.args, e.span, e);
      const tr = typeRefOf(cx, callee);
      if (tr && tr.k === "prim") return conversion(cx, tr, e.args, e.span);
      checkLoose(cx, e.args);
      if (tr && tr.k === "future") return cx.unimpl(tr.what, callee.span);
      const future = futureName(name);
      if (future) return cx.unimpl(future, callee.span);
      cx.error("E0201", `unknown function \`${name}\``, callee.span, "not found in this scope");
      return cx.errorExpr(e.span);
    }
    if (callee.kind === "Field") {
      if (callee.typeArgs !== null) {
        checkLoose(cx, e.args);
        return cx.unimpl("generic arguments", callee.span);
      }
      const tr = typeRefOf(cx, callee.obj);
      if (tr !== null) {
        if (tr.k === "future") {
          checkLoose(cx, e.args);
          return cx.unimpl(tr.what, callee.obj.span);
        }
        if (tr.k === "prim") return primStatic(cx, tr, callee.name, e.args, e.span);
        return staticCall(cx, tr.decl, callee.name, e.args, e.span);
      }
      if (callee.obj.kind === "Name" && callee.obj.typeArgs !== null) {
        checkLoose(cx, e.args);
        return cx.unimpl("generic arguments", callee.obj.span);
      }
      if (callee.obj.kind === "Name" && HOST_CAPS.has(callee.obj.name)) {
        // `Clock.now_ms()`: a method of a host interface (user items of that name were found above)
        const id = `${callee.obj.name}.${callee.name.name}`;
        const def = HOST_METHODS.get(id);
        if (def) return callBuiltin(cx, def, null, e.args, e.span, e);
        checkLoose(cx, e.args);
        cx.requireCap(callee.obj.name, `\`${id}\``, e.span);
        if (HOST_FUTURE[id]) return cx.unimpl(HOST_FUTURE[id]!, callee.span);
        cx.error("E0201", `interface \`${callee.obj.name}\` has no method \`${callee.name.name}\``, callee.name.span);
        return cx.errorExpr(e.span);
      }
      const recv = cx.checkExpr(callee.obj, null);
      return methodCall(cx, recv, callee.name, e.args, e.span, e);
    }
    const f = cx.checkExpr(callee, null);
    checkLoose(cx, e.args);
    const t = prune(f.type);
    if (t.k !== "error") cx.error("E0305", `this expression is not callable: it has type \`${typeStr(t)}\``, callee.span);
    return cx.errorExpr(e.span);
  },

  StructLit(cx, e) {
    const loose = (): TExpr => {
      for (const f of e.fields) if (f.value) cx.checkExpr(f.value, null);
      if (e.base) cx.checkExpr(e.base, null);
      return cx.errorExpr(e.span);
    };
    if (e.typeArgs !== null) {
      loose();
      return cx.unimpl("generic arguments", e.span);
    }
    const target = resolveLitPath(cx, e);
    if (target === null) return loose();
    if (target.kind === "variant") {
      if (target.shape !== "struct") {
        loose();
        cx.error(
          "E0306",
          `variant \`${target.name}\` has no named fields`,
          e.span,
          target.shape === "unit" ? `write just \`${target.name}\`` : `write \`${target.name}(..)\``,
        );
        return cx.errorExpr(e.span);
      }
      if (e.base) {
        cx.checkExpr(e.base, null);
        cx.error("E0306", "`..base` is only allowed in struct literals, not in enum variants", e.base.span);
      }
      const inits = structFields(cx, e, target.fields, `variant \`${target.name}\``, false);
      if (target.owner.generics.length > 0) return cx.errorExpr(e.span);
      return { kind: "Variant", variant: target, inits, type: nominalType(target.owner), span: e.span };
    }
    const type = nominalType(target);
    const inits = structFields(cx, e, target.fields, `struct \`${target.name}\``, e.base !== null);
    const base = e.base ? cx.expect(e.base, type) : null;
    if (target.generics.length > 0) return cx.errorExpr(e.span);
    return { kind: "StructLit", decl: target, inits, base, type, span: e.span };
  },
};
