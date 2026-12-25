// Resolving type syntax to semantic types, and names that denote types in expressions.

import type { Span } from "./diag.ts";
import type * as A from "./ast.ts";
import type { Checker } from "./check.ts";
import type { Type, BuiltinTrait, NominalInfo, AppName, TypeParam, ItemInfo, StructType, EnumType, AppType } from "./types.ts";
import { PRIMITIVES, ERROR, UNIT, APP_ARITY, nominalType, optionOf, prune } from "./types.ts";
import { fnTypeOf } from "./check_closure.ts";
import { resolveAssoc } from "./check_traits.ts";

/** Library types of SPEC.md §2/§12 that this compiler version does not have yet. */
export const FUTURE_TYPES: Record<string, string> = {
  Channel: "the `Channel` type",
  Mutex: "the `Mutex` type",
  Atomic: "the `Atomic` type",
};

const plural = (n: number): string => `${n} generic argument${n === 1 ? "" : "s"}`;

function isApp(name: string): name is AppName {
  return Object.hasOwn(APP_ARITY, name);
}

/** `Map` and `Set` keys must be hashable and comparable (SPEC.md §2). */
export function requireKey(cx: Checker, t: AppType, span: Span): void {
  if (t.name !== "Map" && t.name !== "Set") return;
  const what = t.name === "Map" ? "needed for the keys of a `Map`" : "needed for the elements of a `Set`";
  cx.requireTrait(t.args[0]!, "Hash", span, what);
  cx.requireTrait(t.args[0]!, "Eq", span, what);
}

/** The bounds a struct or enum declares on its generic parameters (E0602). */
export function requireBounds(cx: Checker, decl: NominalInfo, args: Type[], span: Span): void {
  decl.generics.forEach((g, i) => {
    for (const b of g.bounds) {
      cx.requireTrait(args[i]!, b as BuiltinTrait, span, `needed by \`${decl.name}\` (its parameter \`${g.name}\` is bounded by \`${b}\`)`);
    }
    for (const tr of g.traits ?? []) {
      cx.requireTrait(args[i]!, tr, span, `needed by \`${decl.name}\` (its parameter \`${g.name}\` is bounded by \`${tr.name}\`)`);
    }
  });
}

/** Checks the number of generic arguments (E0303) and resolves them. Null when the count is wrong. */
function typeArgs(cx: Checker, name: string, want: number, args: A.TypeExpr[], span: Span): Type[] | null {
  const resolved = args.map((a) => resolveType(cx, a));
  if (args.length !== want) {
    cx.error(
      "E0303",
      want === 0
        ? `type \`${name}\` takes no generic arguments`
        : `type \`${name}\` takes ${plural(want)}, found ${args.length}`,
      span,
    );
    return null;
  }
  return resolved;
}

/** The type an item denotes when used with the given generic arguments. */
function itemType(cx: Checker, item: ItemInfo, name: string, args: A.TypeExpr[], span: Span): Type {
  switch (item.kind) {
    case "struct":
    case "enum": {
      const targs = typeArgs(cx, name, item.generics.length, args, span);
      if (targs === null) return ERROR;
      requireBounds(cx, item, targs, span);
      return nominalType(item, targs);
    }
    case "alias":
      if (item.ast.generics.length > 0) return ERROR; // reported at the declaration
      if (typeArgs(cx, name, 0, args, span) === null) return ERROR;
      return cx.resolveAlias(item, span);
    default:
      for (const a of args) resolveType(cx, a);
      cx.error("E0201", `\`${name}\` is a ${item.kind === "fn" ? "function" : "constant"}, not a type`, span);
      return ERROR;
  }
}

export function resolveType(cx: Checker, t: A.TypeExpr): Type {
  switch (t.kind) {
    case "TTuple":
      if (t.elems.length === 0) return UNIT;
      return { k: "tuple", elems: t.elems.map((e) => resolveType(cx, e)) };
    case "TOption":
      return optionOf(cx.lang, resolveType(cx, t.inner));
    case "TFn":
      return fnTypeOf(cx, t);
    case "TName": {
      const first = t.path[0]!;
      if (t.path.length > 1) {
        const mod = cx.moduleAlias(first.name);
        if (mod !== null && t.path.length === 2) {
          const item = cx.itemOf(mod, t.path[1]!);
          if (item === null) {
            for (const a of t.args) resolveType(cx, a);
            return ERROR;
          }
          return itemType(cx, item, `${first.name}.${item.name}`, t.args, t.span);
        }
        for (const a of t.args) resolveType(cx, a);
        if (t.path.length === 2 && (first.name === "Self" || cx.typeParams.has(first.name))) {
          // `Self.Item`, `T.Item`: an associated type (check_traits.ts)
          const base = resolveType(cx, { kind: "TName", span: first.span, path: [first], args: [] });
          return resolveAssoc(cx, base, t.path[1]!, t.span);
        } else {
          cx.error("E0201", `unknown type \`${t.path.map((p) => p.name).join(".")}\``, t.span);
        }
        return ERROR;
      }
      const name = first.name;
      if (name === "Self") {
        const self = cx.body?.selfType ?? cx.selfTypeForSignature;
        if (!self) {
          cx.error("E0201", "`Self` is only available inside an `impl` or `trait`", t.span);
          return ERROR;
        }
        return self;
      }
      const param = cx.typeParams.get(name);
      if (param) {
        if (t.args.length > 0) {
          for (const a of t.args) resolveType(cx, a);
          cx.error("E0303", `generic parameter \`${name}\` takes no generic arguments`, t.span);
        }
        return param;
      }
      const item = cx.item(name);
      if (item) return itemType(cx, item, name, t.args, t.span);
      const prim = PRIMITIVES[name];
      if (prim) {
        if (typeArgs(cx, name, 0, t.args, t.span) === null) return prim;
        return prim;
      }
      if (isApp(name)) {
        const targs = typeArgs(cx, name, APP_ARITY[name], t.args, t.span);
        if (targs === null) return ERROR;
        const app: AppType = { k: "app", name, args: targs };
        requireKey(cx, app, t.span);
        return app;
      }
      const future = FUTURE_TYPES[name];
      if (future) {
        for (const a of t.args) resolveType(cx, a);
        cx.diags.unimplemented(future, t.span);
        return ERROR;
      }
      for (const a of t.args) resolveType(cx, a);
      cx.error("E0201", `unknown type \`${name}\``, t.span);
      return ERROR;
    }
  }
}

export type TypeRef =
  | { k: "prim"; type: Type; name: string }
  /** `args` null: no generic arguments were written, they are inferred */
  | { k: "nominal"; decl: NominalInfo; args: Type[] | null }
  | { k: "app"; name: AppName; args: Type[] | null }
  | { k: "param"; param: TypeParam }
  | { k: "future"; what: string };

function refOfType(t0: Type, name: string): TypeRef | null {
  const t = prune(t0);
  if (t.k === "struct" || t.k === "enum") return { k: "nominal", decl: t.decl, args: t.args };
  if (t.k === "app") return { k: "app", name: t.name, args: t.args };
  if (t.k === "param") return { k: "param", param: t };
  if (t.k !== "error" && t.k !== "tuple" && t.k !== "unit" && t.k !== "var") return { k: "prim", type: t, name };
  return null;
}

/**
 * If the expression is a name that denotes a type here (not shadowed by a local), says which.
 * Used for `Type.method(..)`, `Type.CONST`, `T(x)` and `Enum.Variant`. Handles `Name`,
 * `Name<Args>` and `module.Name`.
 */
export function typeRefOf(cx: Checker, e: A.Expr): TypeRef | null {
  if (e.kind === "Field") {
    // `module.Type`
    if (e.obj.kind !== "Name" || e.obj.typeArgs !== null) return null;
    const mod = cx.moduleAlias(e.obj.name);
    if (mod === null) return null;
    const item = mod.items.get(e.name.name);
    if (!item || (item.kind !== "struct" && item.kind !== "enum" && item.kind !== "alias")) return null;
    if (cx.itemOf(mod, e.name) === null) return null;
    return refOfItem(cx, item, e.typeArgs, e.span);
  }
  if (e.kind !== "Name") return null;
  if (cx.lookup(e.name)) return null;
  const explicit = e.typeArgs;
  if (e.name === "Self") {
    const self = cx.body?.selfType;
    return self ? refOfType(self, "Self") : null;
  }
  const param = cx.typeParams.get(e.name);
  if (param) return { k: "param", param };
  const item = cx.item(e.name);
  if (item) return refOfItem(cx, item, explicit, e.span);
  const prim = PRIMITIVES[e.name];
  if (prim) {
    if (explicit !== null) typeArgs(cx, e.name, 0, explicit, e.span);
    return { k: "prim", type: prim, name: e.name };
  }
  if (isApp(e.name)) {
    if (explicit === null) return { k: "app", name: e.name, args: null };
    const targs = typeArgs(cx, e.name, APP_ARITY[e.name], explicit, e.span);
    if (targs !== null) requireKey(cx, { k: "app", name: e.name, args: targs }, e.span);
    return { k: "app", name: e.name, args: targs };
  }
  const future = FUTURE_TYPES[e.name];
  if (future) return { k: "future", what: future };
  return null;
}

function refOfItem(cx: Checker, item: ItemInfo, explicit: A.TypeExpr[] | null, span: Span): TypeRef | null {
  if (item.kind === "struct" || item.kind === "enum") {
    if (explicit === null) return { k: "nominal", decl: item, args: null };
    return { k: "nominal", decl: item, args: typeArgs(cx, item.name, item.generics.length, explicit, span) };
  }
  if (item.kind === "alias") {
    if (explicit !== null) typeArgs(cx, item.name, 0, explicit, span);
    return refOfType(cx.resolveAlias(item, span), item.name);
  }
  return null;
}

export type { StructType, EnumType };
