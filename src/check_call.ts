// Checking of calls: functions, methods, variant constructors, built-ins, and struct literals.
// Generic functions are instantiated here: every type parameter becomes an inference variable
// that the receiver, the explicit arguments, the expected type and the arguments decide.
// Conversions (`T(x)`, `T.wrap(x)`, ...) are in check_conv.ts.

import { checkAssume } from "./check_prop.ts";
import type { Span } from "./diag.ts";
import type * as A from "./ast.ts";
import type { Checker, ExprHandlers } from "./check.ts";
import { typeRefOf, resolveType, requireKey } from "./check_types.ts";
import type { TypeRef } from "./check_types.ts";
import { lookupBareVariant, findVariant, futureName, instNominal, resolvePath, variantOfModule, autoDeref } from "./check_expr.ts";
import { conversion, primStatic } from "./check_conv.ts";
import { noteBorrowedClosure, callValue } from "./check_closure.ts";
import { traitMethodCall, traitStaticCall, missingTraitMethod } from "./check_traits.ts";
import { markFallible, parseBuiltin, setStr } from "./check_errors.ts";
import { flattenErrs, openErrSet, closeErrSet } from "./errsets.ts";
import { interfaceOf, ifaceCall, consoleShorthand } from "./check_caps.ts";
import type { BuiltinDef } from "./builtins.ts";
import {
  BUILTIN_FNS, BUILTIN_STATICS, FUTURE_METHODS, findOwnMethod, findAnyMethod,
  typeKeyOf, builtinMethodNames,
} from "./builtins.ts";
import { didYouMean, nameHint } from "./suggest.ts";
import type { TExpr, TArg, FieldInitT } from "./tast.ts";
import { placePath, pathsOverlap } from "./tast.ts";
import type { PlacePath } from "./tast.ts";
import type { Type, FnInfo, VariantInfo, FieldInfo, NominalInfo, Subst, StructType, EnumType, AppType, TypeParam, TypeVar } from "./types.ts";
import {
  prune, unify, typeStr, isCopy, freshVar, ERROR, UNIT, substType, makeSubst, fieldTypeIn, APP_ARITY,
} from "./types.ts";

/** Was this field access written in parentheses? Its span then includes them (parse_expr.ts), and a field access itself never ends with `)`. */
function isParenthesised(e: A.Expr): boolean {
  return e.span.file.text[e.span.end - 1] === ")";
}

/** The struct or enum type as seen without arguments (for messages). */
function nominalOf(decl: NominalInfo): Type {
  return decl.kind === "struct" ? { k: "struct", decl, args: decl.generics } : { k: "enum", decl, args: decl.generics };
}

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

export function checkArg(cx: Checker, p: { mode: A.ParamMode; type: Type; name?: string }, arg: A.Expr): TArg {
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
  // a closure literal passed directly to a non-`own` `fn` parameter does not escape
  noteBorrowedClosure(arg, p.mode, p.type);
  return { mode: p.mode, expr: cx.expect(arg, p.type) };
}

/**
 * Exclusivity (SPEC.md §6 rule 3): within one call an `&place` argument or `inout self`
 * receiver must not overlap another argument passed by reference (E0410). Two places overlap
 * when one is a prefix of the other. `Copy` arguments are values and never conflict.
 */
export function checkOverlap(cx: Checker, args: TArg[]): void {
  const refs: (PlacePath & { excl: boolean; expr: TExpr })[] = [];
  for (const a of args) {
    if (a.expr.kind === "Closure" && !a.expr.escaping) {
      // a borrowing closure accesses what it captures: exclusively what it modifies (SPEC.md §10)
      for (const c of a.expr.captures) {
        if (c.mutated || !isCopy(cx.resolved(c.local.type))) refs.push({ root: c.local, path: [], excl: c.mutated, expr: a.expr });
      }
      continue;
    }
    const p = placePath(a.expr);
    if (p === null) continue;
    const excl = a.mode === "inout";
    if (!excl && isCopy(cx.resolved(a.expr.type))) continue;
    refs.push({ ...p, excl, expr: a.expr });
  }
  const text = (e: TExpr): string => (e.kind === "Closure" ? "this closure" : e.span.file.text.slice(e.span.start, e.span.end));
  for (let j = 1; j < refs.length; j++) {
    for (let i = 0; i < j; i++) {
      const a = refs[i]!;
      const b = refs[j]!;
      if (!(a.excl || b.excl) || !pathsOverlap(a, b)) continue;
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

export interface CallOpts {
  /** the type the method is called on (decides the generic parameters of its `impl`) */
  owner: Type | null;
  /** explicit generic arguments: `f<i64>(x)` */
  explicit: A.TypeExpr[] | null;
  expected: Type | null;
}

export function callFn(cx: Checker, fn: FnInfo, recv: TExpr | null, args: A.Expr[], span: Span, o: CallOpts): TExpr {
  for (const cap of fn.uses) cx.requireCap(cap, `\`${fn.name}\``, span);
  let s: Subst | null = null;
  let targs: Type[] = [];
  const own = fn.generics.length - fn.implGenerics;
  if (fn.generics.length > 0) {
    targs = fn.generics.map((g) => cx.freshInfer(span, `the type parameter \`${g.name}\` of \`${fn.name}\``));
    s = makeSubst(fn.generics, targs);
    if (o.owner !== null && fn.selfType !== null) unify(substType(fn.selfType, s), o.owner);
  }
  // a generic parameter that only appears in error sets is the union of what the arguments
  // can fail with (errsets.ts): `Never` if nothing can
  const errParams = errorParams(fn);
  if (o.explicit !== null) {
    const ex = o.explicit.map((t) => resolveType(cx, t));
    // trailing error parameters may be left out: `xs.map<i64>(f)`
    const omitted = own - ex.length;
    if (omitted < 0 || !fn.generics.slice(fn.generics.length - omitted).every((g) => errParams.has(g))) {
      cx.error("E0303", `\`${fn.name}\` takes ${plural(own, "generic argument")}, found ${ex.length}`, span);
    } else {
      ex.forEach((t, i) => unify(targs[fn.implGenerics + i]!, t));
    }
  }
  const ret = substType(fn.ret, s);
  if (s !== null) cx.hint(ret, o.expected);
  const open: TypeVar[] = [];
  for (const g of errParams) {
    const v = s && prune(s.get(g)!);
    if (v && v.k === "var") {
      openErrSet(v);
      open.push(v);
    }
  }
  const params = s === null ? fn.params : fn.params.map((p) => ({ ...p, type: substType(p.type, s) }));
  const checked = checkArgs(cx, params, args, span, `\`${fn.name}\``);
  for (const v of open) {
    const narrow = closeErrSet(v);
    if (narrow !== null) {
      cx.error(
        "E0301",
        `a function value passed to \`${fn.name}\` can fail with \`${setStr(narrow.has) || "nothing"}\`, but the same error parameter needs \`${setStr(narrow.need)}\``,
        span,
        "wrap it in a closure",
      );
    }
  }
  fn.generics.forEach((g, i) => {
    for (const b of g.bounds) {
      cx.requireTrait(targs[i]!, b as "Eq", span, `needed by \`${fn.name}\` (its parameter \`${g.name}\` is bounded by \`${b}\`)`);
    }
    for (const tr of g.traits ?? []) {
      const why = fn.trait === tr && i === 0 ? `needed to call \`${fn.name}\`` : `needed by \`${fn.name}\` (its parameter \`${g.name}\` is bounded by \`${tr.name}\`)`;
      cx.requireTrait(targs[i]!, tr, span, why);
    }
  });
  const all = recv ? [{ mode: fn.self!, expr: recv }, ...checked] : checked;
  checkOverlap(cx, all);
  // a function with an error set: the call is a fallible operand (SPEC.md §8)
  return markFallible({ kind: "Call", fn, typeArgs: targs, args: all, type: ret, span }, flattenErrs(s === null ? fn.errors : fn.errors.map((t) => substType(t, s))));
}

/** The generic parameters of `fn` that appear in error sets and nowhere else. */
function errorParams(fn: FnInfo): Set<TypeParam> {
  const found = new Set<TypeParam>();
  if (fn.generics.length === 0) return found;
  const inValue = new Set<TypeParam>();
  const walk = (t: Type, error: boolean): void => {
    const p = prune(t);
    switch (p.k) {
      case "param":
        (error ? found : inValue).add(p);
        return;
      case "tuple":
        p.elems.forEach((e) => walk(e, false));
        return;
      case "struct":
      case "enum":
      case "app":
        p.args.forEach((e) => walk(e, false));
        return;
      case "fn":
        p.params.forEach((x) => walk(x.type, false));
        walk(p.ret, false);
        p.errs.forEach((e) => walk(e, true));
        return;
      case "proj":
        walk(p.base, false);
        return;
    }
  };
  fn.params.forEach((p) => walk(p.type, false));
  walk(fn.ret, false);
  if (fn.selfType !== null) walk(fn.selfType, false);
  fn.errors.forEach((e) => walk(e, true));
  for (const g of found) if (inValue.has(g) || g.bounds.size > 0 || (g.traits ?? []).length > 0) found.delete(g);
  return found;
}

function variantCall(cx: Checker, v: VariantInfo, args: A.Expr[], span: Span, targs: Type[] | null, expected: Type | null): TExpr {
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
  const type = instNominal(cx, v.owner, targs, span, expected);
  const checked = checkArgs(
    cx,
    v.fields.map((f) => ({ mode: "own" as const, type: fieldTypeIn(type, f) })),
    args,
    span,
    `variant \`${v.name}\``,
  );
  if (checked.length !== v.fields.length) return cx.errorExpr(span);
  const inits: FieldInitT[] = checked.map((a, i) => ({ field: v.fields[i]!, value: a.expr }));
  return { kind: "Variant", variant: v, inits, type, span };
}

export interface BuiltinOpts {
  /** the type a static function is called on */
  self?: Type | null;
  expected?: Type | null;
}

/** A call of a built-in function or method; `recv` is the already-checked receiver. */
export function callBuiltin(
  cx: Checker,
  def: BuiltinDef,
  recv: TExpr | null,
  args: A.Expr[],
  span: Span,
  e: A.Expr,
  o: BuiltinOpts = {},
): TExpr {
  const out: TArg[] = [];
  let selfType: Type | null = o.self ?? null;
  if (def.uses !== undefined) cx.requireCap(def.uses, `\`${def.name}\``, span);
  if (recv !== null) {
    selfType = cx.resolved(recv.type);
    if (def.self === "inout") cx.requireMutable(recv, "receiver", def.name);
    out.push({ mode: def.self ?? "read", expr: recv });
  }
  const retOf = (): Type => {
    if (def.ret === "Self") return selfType ?? ERROR;
    if (typeof def.ret === "function") return selfType === null && def.self !== null ? ERROR : def.ret(selfType ?? UNIT, cx.lang);
    return def.ret;
  };
  if (def.params.length !== args.length) {
    cx.error("E0303", `\`${def.name}\` takes ${plural(def.params.length, "argument")}, found ${args.length}`, span);
    for (const a of args) cx.checkExpr(a.kind === "Ref" ? a.operand : a, null);
    return { kind: "Error", type: def.ret === "Self" || typeof def.ret === "function" ? ERROR : def.ret, span };
  }
  if (selfType !== null && def.check) {
    const complaint = def.check(selfType);
    if (complaint !== null) {
      for (const a of args) cx.checkExpr(a.kind === "Ref" ? a.operand : a, null);
      cx.error("E0305", `${complaint}, not on \`${typeStr(selfType)}\``, span);
      return { kind: "Error", type: retOf(), span };
    }
  }
  if (selfType !== null && o.self != null && o.expected != null && def.ret === "Self") cx.hint(selfType, o.expected);
  args.forEach((arg, i) => {
    const p = def.params[i]!;
    const spec = p.type;
    if (typeof spec === "function") {
      out.push(checkArg(cx, { mode: p.mode, type: spec(selfType ?? ERROR, cx.lang) }, arg));
    } else if (spec === "Self" && selfType !== null) {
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
      if (spec === "Show" || spec === "Ord") cx.requireTrait(t, spec, arg.span, `needed by \`${def.name}\``);
      if (selfType === null) selfType = t;
      out.push({ mode: p.mode, expr: t.k === "never" ? cx.coerce(te, UNIT) : te });
    } else {
      out.push(checkArg(cx, { mode: p.mode, type: spec }, arg));
    }
  });
  if (selfType !== null && def.needs) {
    for (const [t, trait] of def.needs(selfType)) cx.requireTrait(t, trait, span, `needed by \`${def.name}\``);
  }
  checkOverlap(cx, out);
  const text = args.length > 0 ? e.span.file.text.slice(args[0]!.span.start, args[0]!.span.end) : "";
  return { kind: "Builtin", def, typeArgs: [], args: out, text, type: retOf(), span };
}

// ---------------------------------------------------------------- struct literals

function structFields(
  cx: Checker,
  e: Extract<A.Expr, { kind: "StructLit" }>,
  fields: FieldInfo[],
  type: StructType | EnumType,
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
    inits.push({ field: f, value: cx.expect(valueExpr, fieldTypeIn(type, f)) });
  }
  if (!allowMissing) {
    const missing = fields.filter((f) => !seen.has(f.name)).map((f) => `\`${f.name}\``);
    if (missing.length > 0) {
      cx.error("E0306", `missing field${missing.length === 1 ? "" : "s"} ${missing.join(", ")} in ${what}`, e.span);
    }
  }
  return inits;
}

/** The explicit generic arguments of `Name<Args> { .. }`, or null (also when their number is wrong). */
function explicitArgs(cx: Checker, decl: NominalInfo, args: A.TypeExpr[] | null, span: Span): Type[] | null {
  if (args === null) return null;
  const resolved = args.map((a) => resolveType(cx, a));
  if (resolved.length !== decl.generics.length) {
    cx.error("E0303", `type \`${decl.name}\` takes ${plural(decl.generics.length, "generic argument")}, found ${resolved.length}`, span);
    return null;
  }
  return resolved;
}

// ---------------------------------------------------------------- handlers

function checkLoose(cx: Checker, args: A.Expr[]): void {
  for (const a of args) cx.checkExpr(a.kind === "Ref" ? a.operand : a, null);
}

/** `Type.default()` (trait `Default`). */
function defaultCall(cx: Checker, type: Type, args: A.Expr[], span: Span): TExpr {
  if (args.length !== 0) {
    checkLoose(cx, args);
    cx.error("E0303", `\`default\` takes 0 arguments, found ${args.length}`, span);
  }
  cx.requireTrait(type, "Default", span, "needed by `default()`");
  return { kind: "Default", type, span };
}

/** The built-in generic type a static call is made on: its explicit arguments, or fresh variables. */
function appSelf(cx: Checker, tr: Extract<TypeRef, { k: "app" }>, span: Span, expected: Type | null): AppType {
  if (tr.args !== null) return { k: "app", name: tr.name, args: tr.args };
  const names = tr.name === "Map" ? ["key type", "value type"] : ["element type"];
  const t: AppType = {
    k: "app",
    name: tr.name,
    args: names.slice(0, APP_ARITY[tr.name]).map((n) => cx.freshInfer(span, `the ${n} of this \`${tr.name}\``)),
  };
  cx.hint(t, expected);
  return t;
}

function staticCall(
  cx: Checker,
  tr: Exclude<TypeRef, { k: "future" }>,
  name: A.Ident,
  explicit: A.TypeExpr[] | null,
  args: A.Expr[],
  span: Span,
  e: A.Expr,
  expected: Type | null,
): TExpr {
  if (tr.k === "prim") {
    const def = BUILTIN_STATICS.get(typeKeyOf(tr.type) ?? "any")?.get(name.name);
    if (def) return callBuiltin(cx, def, null, args, span, e, { self: tr.type, expected });
    if (name.name === "default") return defaultCall(cx, tr.type, args, span);
    return traitStaticCall(cx, tr.type, name, explicit, args, span, expected) ?? primStatic(cx, tr, name, args, span);
  }
  if (tr.k === "param") {
    if (name.name === "default") return defaultCall(cx, tr.param, args, span);
    const viaTrait = traitStaticCall(cx, tr.param, name, explicit, args, span, expected);
    if (viaTrait !== null) return viaTrait;
    if (name.name === "__parse" && cx.mod.isPrelude) return parseBuiltin(cx, tr.param, args, span);
    checkLoose(cx, args);
    if (missingTraitMethod(cx, tr.param, name)) return cx.errorExpr(span);
    cx.error("E0201", `type parameter \`${tr.param.name}\` has no function \`${name.name}\``, name.span);
    return cx.errorExpr(span);
  }
  if (tr.k === "app") {
    const self = appSelf(cx, tr, span, expected);
    if (tr.args === null) requireKey(cx, self, span);
    const def = BUILTIN_STATICS.get(tr.name)?.get(name.name);
    if (def) return callBuiltin(cx, def, null, args, span, e, { self, expected });
    const ext = cx.program.ext.get(tr.name)?.get(name.name);
    if (ext && ext.self === null) return callFn(cx, ext, null, args, span, { owner: self, explicit, expected });
    if (name.name === "default") return defaultCall(cx, self, args, span);
    const viaTrait = traitStaticCall(cx, self, name, explicit, args, span, expected);
    if (viaTrait !== null) return viaTrait;
    checkLoose(cx, args);
    cx.error("E0201", `type \`${tr.name}\` has no function \`${name.name}\``, name.span);
    return cx.errorExpr(span);
  }
  const decl = tr.decl;
  const v = findVariant(decl, name.name);
  if (v) return variantCall(cx, v, args, span, tr.args, expected);
  const m = decl.methods.get(name.name);
  if (m) {
    if (m.self !== null) {
      checkLoose(cx, args);
      cx.error(
        "E0305",
        `\`${name.name}\` is a method: call it on a value, \`value.${name.name}(..)\``,
        name.span,
      );
      return { kind: "Error", type: ERROR, span };
    }
    const owner = tr.args !== null ? instNominal(cx, decl, tr.args, span, null) : null;
    return callFn(cx, m, null, args, span, { owner, explicit, expected });
  }
  if (name.name === "default") return defaultCall(cx, instNominal(cx, decl, tr.args, span, expected), args, span);
  const viaTrait = traitStaticCall(cx, instNominal(cx, decl, tr.args, span, null), name, explicit, args, span, expected);
  if (viaTrait !== null) return viaTrait;
  checkLoose(cx, args);
  if (missingTraitMethod(cx, nominalOf(decl), name)) return cx.errorExpr(span);
  cx.error("E0201", `\`${decl.name}\` has no function${decl.kind === "enum" ? " or variant" : ""} \`${name.name}\``, name.span, staticHint(decl, name.name));
  return cx.errorExpr(span);
}

export function methodCall(
  cx: Checker,
  recv: TExpr,
  name: A.Ident,
  explicit: A.TypeExpr[] | null,
  args: A.Expr[],
  span: Span,
  e: A.Expr,
  expected: Type | null,
): TExpr {
  const t0 = cx.known(recv.type, recv.span);
  if (t0.k === "error") {
    checkLoose(cx, args);
    return cx.errorExpr(span);
  }
  if (t0.k === "never") {
    checkLoose(cx, args);
    return recv;
  }
  // The methods every type has (`show`, `clone`, `eq`, `cmp`, `hash`) apply to the value as it
  // is; a user type may define its own. Anything else looks through boxes.
  let obj = recv;
  for (;;) {
    const t = cx.resolved(obj.type);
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
          return { kind: "Error", type: ERROR, span };
        }
        if (m.self === "inout") cx.requireMutable(obj, "receiver", name.name);
        return callFn(cx, m, obj, args, span, { owner: t, explicit, expected });
      }
    }
    const own = findOwnMethod(t, name.name);
    if (own && (!own.hidden || cx.mod.isPrelude)) return callBuiltin(cx, own, obj, args, span, e);
    const key = typeKeyOf(t);
    const ext = key !== null ? cx.program.ext.get(key)?.get(name.name) : undefined;
    if (ext && ext.self !== null) {
      if (ext.self === "inout") cx.requireMutable(obj, "receiver", name.name);
      return callFn(cx, ext, obj, args, span, { owner: t, explicit, expected });
    }
    // methods of the traits the type implements (or, for a generic parameter, is bounded by)
    const viaTrait = traitMethodCall(cx, obj, t, name, explicit, args, span, expected);
    if (viaTrait !== null) return viaTrait;
    if (obj === recv) {
      const any = findAnyMethod(name.name);
      if (any) return callBuiltin(cx, any, recv, args, span, e);
    }
    if (t.k !== "app" || t.name !== "Box") break;
    obj = { kind: "Deref", obj, type: t.args[0]!, span: obj.span };
  }
  checkLoose(cx, args);
  const t = cx.resolved(obj.type);
  const optionLike = t.k === "enum" && t.decl === cx.lang.option ? "Option" : typeKeyOf(t);
  const future = FUTURE_METHODS[`${optionLike}.${name.name}`];
  if (future !== undefined) return cx.unimpl(future, name.span);
  if (missingTraitMethod(cx, t0, name)) return cx.errorExpr(span);
  if (t.k === "struct" && t.decl.fields.some((f) => f.name === name.name)) {
    cx.error("E0305", `\`${name.name}\` is a field of \`${t.decl.name}\`, not a method`, name.span);
  } else {
    cx.error("E0305", `no method \`${name.name}\` on type \`${typeStr(t0)}\``, name.span, interfaceHint(cx, name.name) ?? didYouMean(name.name, methodNames(cx, t)));
  }
  return cx.errorExpr(span);
}

/** The methods of an interface impl are not methods of the type (SPEC.md §9). */
function interfaceHint(cx: Checker, name: string): string | null {
  for (const [n, item] of cx.mod.scope) {
    if (item.kind === "interface" && item.methods.has(name)) {
      return `\`${name}\` belongs to the interface \`${n}\`: call \`${n}.${name}(..)\` where a handler is in scope`;
    }
  }
  return null;
}

/** Names that can be called on a value of type `t`, for suggestions. */
function methodNames(cx: Checker, t: Type): string[] {
  const names = builtinMethodNames(t);
  if (t.k === "struct" || t.k === "enum") names.push(...t.decl.methods.keys());
  const key = typeKeyOf(t);
  if (key !== null) for (const [n, m] of cx.program.ext.get(key) ?? []) if (m.self !== null) names.push(n);
  return names;
}

function staticHint(decl: NominalInfo, name: string): string {
  if (decl.kind === "struct" && decl.fields.length === 0 && findAnyMethod(name) !== null) {
    return `\`${decl.name}\` names the type here; to call a method on the value, bind it first: \`let x = ${decl.name}\``;
  }
  const names = [...decl.methods].filter(([, m]) => m.self === null).map(([n]) => n);
  if (decl.kind === "enum") names.push(...decl.variants.map((v) => v.name));
  return didYouMean(name, names);
}

export const exprHandlers: ExprHandlers = {
  Call(cx, e, expected) {
    const callee = e.callee;
    if (callee.kind === "Name") {
      const name = callee.name;
      const local = callee.typeArgs === null ? cx.lookup(name) : null;
      if (local) {
        const viaValue = callValue(cx, { kind: "Local", local, type: local.type, span: callee.span }, e.args, e.span);
        if (viaValue !== null) return viaValue;
        checkLoose(cx, e.args);
        const t = prune(local.type);
        if (t.k !== "error") {
          cx.error("E0305", `\`${name}\` is not callable: it has type \`${typeStr(t)}\``, callee.span);
        }
        return cx.errorExpr(e.span);
      }
      const item = cx.typeParams.has(name) ? undefined : cx.item(name);
      if (item) {
        switch (item.kind) {
          case "fn":
            return callFn(cx, item, null, e.args, e.span, { owner: null, explicit: callee.typeArgs, expected });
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
          case "alias":
            break; // `Meters(5)`: a conversion to the aliased type, below
        }
      }
      if (!item) {
        const v = lookupBareVariant(cx, name, callee.span);
        if (v === "ambiguous") {
          checkLoose(cx, e.args);
          return cx.errorExpr(e.span);
        }
        if (v) {
          const targs = callee.typeArgs ? explicitArgs(cx, v.owner, callee.typeArgs, callee.span) : null;
          return variantCall(cx, v, e.args, e.span, targs, expected);
        }
        if (name === "assume" && callee.typeArgs === null) return checkAssume(cx, e.args, e.span);
        const def = BUILTIN_FNS.get(name);
        if (def && callee.typeArgs === null && (!def.hidden || cx.mod.isPrelude)) {
          const call = callBuiltin(cx, def, null, e.args, e.span, e);
          // print / println / eprintln go through the `Console` handler in scope
          return def.uses === "Console" ? consoleShorthand(cx, name, call) : call;
        }
      }
      const tr = typeRefOf(cx, callee);
      if (tr && tr.k === "prim") return conversion(cx, tr, e.args, e.span);
      checkLoose(cx, e.args);
      if (tr && tr.k === "future") return cx.unimpl(tr.what, callee.span);
      if (tr) {
        cx.error("E0305", `\`${name}\` is a type: it cannot be called like a function`, callee.span);
        return cx.errorExpr(e.span);
      }
      const future = futureName(name);
      if (future) return cx.unimpl(future, callee.span);
      cx.error("E0201", `unknown function \`${name}\``, callee.span, nameHint(cx, name));
      return cx.errorExpr(e.span);
    }
    // `(value.field)(args)` calls the function value held in the field (SPEC.md §10); the
    // parser keeps no node for the parentheses, only their span
    if (callee.kind === "Field" && !isParenthesised(callee)) {
      // `module.f(..)`, `module.Variant(..)`
      if (callee.obj.kind === "Name" && callee.obj.typeArgs === null) {
        const mod = cx.moduleAlias(callee.obj.name);
        if (mod !== null) {
          const v = mod.items.has(callee.name.name) ? null : variantOfModule(mod, callee.name.name);
          if (v) return variantCall(cx, v, e.args, e.span, null, expected);
          const item = cx.itemOf(mod, callee.name);
          if (item !== null && item.kind === "fn") {
            return callFn(cx, item, null, e.args, e.span, { owner: null, explicit: callee.typeArgs, expected });
          }
          checkLoose(cx, e.args);
          if (item !== null) {
            cx.error("E0305", `\`${callee.obj.name}.${item.name}\` is not a function`, callee.name.span);
          }
          return cx.errorExpr(e.span);
        }
      }
      const tr = typeRefOf(cx, callee.obj);
      if (tr !== null) {
        if (tr.k === "future") {
          checkLoose(cx, e.args);
          return cx.unimpl(tr.what, callee.obj.span);
        }
        return staticCall(cx, tr, callee.name, callee.typeArgs, e.args, e.span, e, expected);
      }
      // `Interface.method(..)`: a call of the handler in scope (SPEC.md §9)
      const iface = interfaceOf(cx, callee.obj);
      if (iface !== null) return ifaceCall(cx, iface, callee.name, e.args, e.span);
      const recv = cx.checkExpr(callee.obj, null);
      return methodCall(cx, recv, callee.name, callee.typeArgs, e.args, e.span, e, expected);
    }
    const f = cx.checkExpr(callee, null);
    const viaValue = callValue(cx, f, e.args, e.span);
    if (viaValue !== null) return viaValue;
    checkLoose(cx, e.args);
    const t = prune(f.type);
    if (t.k !== "error") cx.error("E0305", `this expression is not callable: it has type \`${typeStr(t)}\``, callee.span);
    return cx.errorExpr(e.span);
  },

  StructLit(cx, e, expected) {
    const loose = (): TExpr => {
      for (const f of e.fields) if (f.value) cx.checkExpr(f.value, null);
      if (e.base) cx.checkExpr(e.base, null);
      return cx.errorExpr(e.span);
    };
    let target = resolvePath(cx, e.path, "struct or variant");
    if (target === null) return loose();
    const shown = e.path.map((p) => p.name).join(".");
    let aliasArgs: Type[] | null = null;
    if (target.kind === "alias") {
      const t = prune(cx.resolveAlias(target, e.span));
      if (t.k === "struct") {
        target = t.decl;
        aliasArgs = t.args;
      }
    }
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
      const type = instNominal(cx, target.owner, explicitArgs(cx, target.owner, e.typeArgs, e.span), e.span, expected);
      const inits = structFields(cx, e, target.fields, type, `variant \`${target.name}\``, false);
      return { kind: "Variant", variant: target, inits, type, span: e.span };
    }
    if (target.kind !== "struct") {
      cx.error("E0301", `\`${shown}\` is not a struct`, e.path[0]!.span);
      return loose();
    }
    const type = instNominal(cx, target, aliasArgs ?? explicitArgs(cx, target, e.typeArgs, e.span), e.span, expected);
    const inits = structFields(cx, e, target.fields, type, `struct \`${target.name}\``, e.base !== null);
    const base = e.base ? cx.expect(e.base, type) : null;
    return { kind: "StructLit", decl: target, inits, base, type, span: e.span };
  },
};

export { builtinMethodNames, autoDeref };
