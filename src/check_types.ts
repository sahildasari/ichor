// Resolving type syntax to semantic types, and names that denote types in expressions.

import type * as A from "./ast.ts";
import type { Checker } from "./check.ts";
import type { Type, NominalInfo } from "./types.ts";
import { PRIMITIVES, ERROR, UNIT, nominalType } from "./types.ts";

/** Library types of SPEC.md §2/§12 that this compiler version does not have yet. */
export const FUTURE_TYPES: Record<string, string> = {
  List: "the `List` type",
  Map: "the `Map` type",
  Set: "the `Set` type",
  Option: "the `Option` type",
  Result: "the `Result` type",
  Box: "the `Box` type",
  Channel: "the `Channel` type",
  Mutex: "the `Mutex` type",
  Atomic: "the `Atomic` type",
  Ordering: "the `Ordering` type",
  ParseError: "the `ParseError` type",
  IoError: "the `IoError` type",
  Closed: "the `Closed` type",
};

export function resolveType(cx: Checker, t: A.TypeExpr): Type {
  switch (t.kind) {
    case "TTuple":
      if (t.elems.length === 0) return UNIT;
      return { k: "tuple", elems: t.elems.map((e) => resolveType(cx, e)) };
    case "TOption":
      resolveType(cx, t.inner);
      cx.diags.unimplemented("the `Option` type (`T?`)", t.span);
      return ERROR;
    case "TFn":
      cx.diags.unimplemented("function types", t.span);
      return ERROR;
    case "TName": {
      if (t.path.length > 1) {
        cx.diags.unimplemented(
          t.path[0]!.name === "Self" ? "associated types" : "module-qualified type names",
          t.span,
        );
        return ERROR;
      }
      const name = t.path[0]!.name;
      if (name === "Self") {
        const self = cx.body?.selfType ?? cx.selfTypeForSignature;
        if (!self) {
          cx.error("E0201", "`Self` is only available inside an `impl` or `trait`", t.span);
          return ERROR;
        }
        return self;
      }
      const prim = PRIMITIVES[name];
      const item = cx.mod.items.get(name);
      if (prim && !item) {
        if (t.args.length > 0) {
          cx.error("E0303", `type \`${name}\` takes no generic arguments`, t.span);
        }
        return prim;
      }
      if (item && (item.kind === "struct" || item.kind === "enum")) {
        if (t.args.length > 0 || item.generics.length > 0) {
          for (const a of t.args) resolveType(cx, a);
          if (item.generics.length !== t.args.length) {
            cx.error(
              "E0303",
              `type \`${name}\` takes ${item.generics.length} generic argument${item.generics.length === 1 ? "" : "s"}, found ${t.args.length}`,
              t.span,
            );
          }
          return ERROR; // generic declarations were already reported as E0999
        }
        return nominalType(item);
      }
      const alias = cx.aliases.get(name);
      if (alias) {
        if (t.args.length > 0) cx.error("E0303", `type alias \`${name}\` takes no generic arguments`, t.span);
        return cx.resolveAlias(name, t.span);
      }
      if (cx.genericNames.has(name)) return ERROR; // generics: reported at the declaration
      const future = FUTURE_TYPES[name];
      if (future) {
        for (const a of t.args) resolveType(cx, a);
        cx.diags.unimplemented(future, t.span);
        return ERROR;
      }
      if (item) {
        cx.error("E0201", `\`${name}\` is a ${item.kind === "fn" ? "function" : "constant"}, not a type`, t.span);
        return ERROR;
      }
      cx.error("E0201", `unknown type \`${name}\``, t.span);
      return ERROR;
    }
  }
}

export type TypeRef =
  | { k: "prim"; type: Type; name: string }
  | { k: "nominal"; decl: NominalInfo }
  | { k: "future"; what: string };

/**
 * If the expression is a name that denotes a type here (not shadowed by a local), says which.
 * Used for `Type.method(..)`, `Type.CONST`, `T(x)` and `Enum.Variant`.
 */
export function typeRefOf(cx: Checker, e: A.Expr): TypeRef | null {
  if (e.kind !== "Name") return null;
  if (cx.lookup(e.name)) return null;
  if (e.name === "Self") {
    const self = cx.body?.selfType;
    if (self && (self.k === "struct" || self.k === "enum")) return { k: "nominal", decl: self.decl };
    return null;
  }
  const item = cx.mod.items.get(e.name);
  if (item) {
    if (item.kind === "struct" || item.kind === "enum") return { k: "nominal", decl: item };
    return null;
  }
  const alias = cx.aliases.get(e.name);
  if (alias) {
    const t = cx.resolveAlias(e.name, e.span);
    if (t.k === "struct" || t.k === "enum") return { k: "nominal", decl: t.decl };
    if (t.k !== "error" && t.k !== "tuple" && t.k !== "unit") return { k: "prim", type: t, name: e.name };
    return null;
  }
  const prim = PRIMITIVES[e.name];
  if (prim) return { k: "prim", type: prim, name: e.name };
  const future = FUTURE_TYPES[e.name];
  if (future) return { k: "future", what: future };
  return null;
}
