// Semantic types and the declarations they refer to.
//
// A `Type` is a plain object; primitives are shared singletons. Inference uses `TypeVar`
// (`k: "var"`): literal variables (`lit` set) stand for "some integer type" / "some float
// type" until context decides, and default to i64 / f64. Always `prune()` before looking at
// `k`. Generic parameters (`k: "param"`) appear in the signatures and bodies of generic
// declarations; `substType` replaces them (the checker with inference variables at a use,
// mono.ts with concrete types for each instance). `List`, `Map`, `Set` and `Box` are the
// built-in generic types (`k: "app"`); `Option`, `Result` and `Ordering` are ordinary enums
// declared in std/prelude.ic.

import { flattenErrs, sameErrs, unifyErrs, errsType } from "./errsets.ts";
import type { Span, SourceFile } from "./diag.ts";
import type * as A from "./ast.ts";
import type { TExpr, LocalVar } from "./tast.ts";

export type IntName = "i8" | "i16" | "i32" | "i64" | "u8" | "u16" | "u32" | "u64";

export interface IntType {
  k: "int";
  name: IntName;
  bits: 8 | 16 | 32 | 64;
  signed: boolean;
}
export interface FloatType {
  k: "float";
  name: "f32" | "f64";
  bits: 32 | 64;
}
export interface TypeVar {
  k: "var";
  id: number;
  /** literal variable: must become an integer / a float type */
  lit: "int" | "float" | null;
  ref: Type | null;
}
export interface StructType {
  k: "struct";
  decl: StructInfo;
  args: Type[];
}
export interface EnumType {
  k: "enum";
  decl: EnumInfo;
  args: Type[];
}

/** A generic parameter of a declaration. Compared by identity. */
export interface TypeParam {
  k: "param";
  name: string;
  /** built-in traits this parameter is known to have (`<T: Ord + Show>`, `where T: Eq`) */
  bounds: Set<string>;
  /** user traits (and the prelude's operator traits / `Iterator`) this parameter is bounded by */
  traits?: TraitInfo[];
  span: Span;
}
export type AppName = "List" | "Map" | "Set" | "Box" | "Channel" | "Mutex" | "Atomic";
/** A built-in generic type applied to its arguments: `List<T>`, `Map<K, V>`, `Set<T>`, `Box<T>`. */
export interface AppType {
  k: "app";
  name: AppName;
  args: Type[];
}

/** `fn(A, inout B) -> R`: a function value (a named function or a closure). See check_closure.ts. */
export interface FnType {
  k: "fn";
  params: { mode: A.ParamMode; type: Type }[];
  ret: Type;
  /** the error set (`! E`), as written or inferred: read it with `flattenErrs` (errsets.ts) */
  errs: Type[];
}
/**
 * An associated type of a trait, `Base.Item`. `prune` replaces it by the type the impl chose as
 * soon as the base type is known; while the base is a generic parameter it stays as it is.
 */
export interface ProjType {
  k: "proj";
  base: Type;
  trait: TraitInfo;
  name: string;
}

export type Type =
  | IntType
  | FloatType
  | { k: "bool" }
  | { k: "char" }
  | { k: "str" }
  | { k: "unit" }
  | { k: "never" }
  | { k: "error" } // result of an already-reported error; unifies with anything
  | { k: "tuple"; elems: Type[] }
  | StructType
  | EnumType
  | AppType
  | { k: "hasher" } // `Hasher`, the state passed to `hash`
  | FnType
  | { k: "errset"; types: Type[] } // what a generic error parameter stands for (errsets.ts)
  | ProjType
  | TypeParam
  | TypeVar;

function int(name: IntName, bits: 8 | 16 | 32 | 64, signed: boolean): IntType {
  return { k: "int", name, bits, signed };
}

export const I8 = int("i8", 8, true);
export const I16 = int("i16", 16, true);
export const I32 = int("i32", 32, true);
export const I64 = int("i64", 64, true);
export const U8 = int("u8", 8, false);
export const U16 = int("u16", 16, false);
export const U32 = int("u32", 32, false);
export const U64 = int("u64", 64, false);
export const F32: FloatType = { k: "float", name: "f32", bits: 32 };
export const F64: FloatType = { k: "float", name: "f64", bits: 64 };
export const BOOL: Type = { k: "bool" };
export const CHAR: Type = { k: "char" };
export const STR: Type = { k: "str" };
export const UNIT: Type = { k: "unit" };
export const NEVER: Type = { k: "never" };
export const ERROR: Type = { k: "error" };
export const HASHER: Type = { k: "hasher" };

export function listOf(elem: Type): AppType {
  return { k: "app", name: "List", args: [elem] };
}
export function appType(name: AppName, args: Type[]): AppType {
  return { k: "app", name, args };
}
/** Number of type arguments of each built-in generic type. */
export const APP_ARITY: Record<AppName, number> = { List: 1, Map: 2, Set: 1, Box: 1, Channel: 1, Mutex: 1, Atomic: 0 };

/** Primitive types by their source name. */
export const PRIMITIVES: Record<string, Type> = {
  i8: I8, i16: I16, i32: I32, i64: I64, u8: U8, u16: U16, u32: U32, u64: U64,
  f32: F32, f64: F64, bool: BOOL, char: CHAR, str: STR, Never: NEVER, Hasher: HASHER,
};

let nextVar = 0;
export function freshVar(lit: "int" | "float" | null): TypeVar {
  return { k: "var", id: nextVar++, lit, ref: null };
}

/** Installed by traits.ts: looking up impls (associated types, hand-written built-in traits). */
export const typeHooks: {
  /** the type an associated-type projection stands for, or null while its base is not known */
  proj: ((t: ProjType) => Type | null) | null;
  /** does a hand-written `impl Trait for ..` give this struct or enum type the built-in trait? */
  hand: ((t: StructType | EnumType, trait: string, assumeParams: boolean) => boolean) | null;
} = { proj: null, hand: null };

/** Follows resolved inference variables (and associated types whose impl is known). */
export function prune(t: Type): Type {
  for (;;) {
    if (t.k === "var" && t.ref !== null) t = t.ref;
    else if (t.k === "proj" && typeHooks.proj !== null) {
      const r = typeHooks.proj(t);
      if (r === null) return t;
      t = r;
    } else return t;
  }
}

export function intMin(t: IntType): bigint {
  return t.signed ? -(1n << BigInt(t.bits - 1)) : 0n;
}
export function intMax(t: IntType): bigint {
  return t.signed ? (1n << BigInt(t.bits - 1)) - 1n : (1n << BigInt(t.bits)) - 1n;
}

export function typeStr(t0: Type): string {
  const t = prune(t0);
  switch (t.k) {
    case "int":
    case "float":
      return t.name;
    case "bool":
    case "char":
    case "str":
      return t.k;
    case "unit":
      return "()";
    case "never":
      return "Never";
    case "error":
      return "<error>";
    case "tuple":
      return "(" + t.elems.map(typeStr).join(", ") + (t.elems.length === 1 ? ",)" : ")");
    case "struct":
    case "enum":
      return t.decl.name + (t.args.length ? "<" + t.args.map(typeStr).join(", ") + ">" : "");
    case "app":
      return t.args.length === 0 ? t.name : `${t.name}<${t.args.map(typeStr).join(", ")}>`;
    case "hasher":
      return "Hasher";
    case "param":
      return t.name;
    case "fn": {
      const ps = t.params.map((p) => (p.mode === "read" ? "" : p.mode + " ") + typeStr(p.type));
      const errs = flattenErrs(t.errs);
      const fails = errs.length > 0 ? ` ! ${errs.map(typeStr).join(" | ")}` : "";
      return `fn(${ps.join(", ")})` + (prune(t.ret).k === "unit" ? "" : ` -> ${typeStr(t.ret)}`) + fails;
    }
    case "errset":
      return t.types.map(typeStr).join(" | ");
    case "proj":
      return `${typeStr(t.base)}.${t.name}`;
    case "var":
      return t.lit === "int" ? "{integer}" : t.lit === "float" ? "{float}" : "_";
  }
}

export function typeEq(a0: Type, b0: Type): boolean {
  const a = prune(a0);
  const b = prune(b0);
  if (a === b) return true;
  if (a.k !== b.k) return false;
  switch (a.k) {
    case "int":
      return a.name === (b as IntType).name;
    case "float":
      return a.bits === (b as FloatType).bits;
    case "tuple": {
      const be = (b as { elems: Type[] }).elems;
      return a.elems.length === be.length && a.elems.every((x, i) => typeEq(x, be[i]!));
    }
    case "struct":
    case "enum": {
      const bn = b as StructType | EnumType;
      return a.decl === bn.decl && a.args.every((x, i) => typeEq(x, bn.args[i]!));
    }
    case "app": {
      const bn = b as AppType;
      return a.name === bn.name && a.args.every((x, i) => typeEq(x, bn.args[i]!));
    }
    case "fn": {
      const bf = b as FnType;
      return (
        a.params.length === bf.params.length &&
        a.params.every((p, i) => p.mode === bf.params[i]!.mode && typeEq(p.type, bf.params[i]!.type)) &&
        typeEq(a.ret, bf.ret) &&
        sameErrs(a.errs, bf.errs)
      );
    }
    case "proj": {
      const bp = b as ProjType;
      return a.trait === bp.trait && a.name === bp.name && typeEq(a.base, bp.base);
    }
    case "errset":
      return sameErrs(a.types, (b as typeof a).types);
    case "param":
    case "var":
      return false; // identity was compared above
    default:
      return true;
  }
}

/**
 * Makes two types equal by resolving inference variables. Returns false on a mismatch.
 * `never` and `error` are handled by the caller (see Checker.coerce).
 */
export function unify(a0: Type, b0: Type): boolean {
  const a = prune(a0);
  const b = prune(b0);
  if (a === b) return true;
  if (a.k === "error" || b.k === "error") return true;
  if (a.k === "var") return bindVar(a, b);
  if (b.k === "var") return bindVar(b, a);
  if (a.k !== b.k) return false;
  switch (a.k) {
    case "tuple": {
      const be = (b as { elems: Type[] }).elems;
      if (a.elems.length !== be.length) return false;
      let ok = true;
      for (let i = 0; i < be.length; i++) ok = unify(a.elems[i]!, be[i]!) && ok;
      return ok;
    }
    case "struct":
    case "enum": {
      const bn = b as StructType | EnumType;
      if (a.decl !== bn.decl) return false;
      let ok = true;
      for (let i = 0; i < a.args.length; i++) ok = unify(a.args[i]!, bn.args[i]!) && ok;
      return ok;
    }
    case "app": {
      const bn = b as AppType;
      if (a.name !== bn.name) return false;
      let ok = true;
      for (let i = 0; i < a.args.length; i++) ok = unify(a.args[i]!, bn.args[i]!) && ok;
      return ok;
    }
    case "fn": {
      const bf = b as FnType;
      if (a.params.length !== bf.params.length) return false;
      let ok = true;
      for (let i = 0; i < a.params.length; i++) {
        if (a.params[i]!.mode !== bf.params[i]!.mode) ok = false;
        ok = unify(a.params[i]!.type, bf.params[i]!.type) && ok;
      }
      return unifyErrs(a.errs, bf.errs, unify) && unify(a.ret, bf.ret) && ok;
    }
    case "proj": {
      const bp = b as ProjType;
      return a.trait === bp.trait && a.name === bp.name && unify(a.base, bp.base);
    }
    default:
      return typeEq(a, b);
  }
}

/** Variables bound since `tryUnify` started, so a failed attempt can be undone. */
let trail: TypeVar[] | null = null;

function setRef(v: TypeVar, t: Type): void {
  v.ref = t;
  if (trail !== null) trail.push(v);
}

function bindVar(v: TypeVar, t: Type): boolean {
  if (t.k === "var") {
    if (v.lit !== null && t.lit !== null && v.lit !== t.lit) return false;
    // keep the more specific one as the representative
    if (v.lit !== null && t.lit === null) setRef(t, v);
    else setRef(v, t);
    return true;
  }
  if (v.lit === "int" && t.k !== "int") return false;
  if (v.lit === "float" && t.k !== "float") return false;
  if (occurs(v, t)) return false; // an infinite type
  setRef(v, t);
  return true;
}

function occurs(v: TypeVar, t0: Type): boolean {
  const t = prune(t0);
  if (t === v) return true;
  switch (t.k) {
    case "tuple":
      return t.elems.some((e) => occurs(v, e));
    case "struct":
    case "enum":
    case "app":
      return t.args.some((e) => occurs(v, e));
    case "fn":
      return t.params.some((p) => occurs(v, p.type)) || occurs(v, t.ret) || t.errs.some((e) => occurs(v, e));
    case "errset":
      return t.types.some((e) => occurs(v, e));
    case "proj":
      return occurs(v, t.base);
    default:
      return false;
  }
}

/** Like `unify`, but leaves no variable bound when the types do not match. */
export function tryUnify(a: Type, b: Type): boolean {
  const saved = trail;
  const mine: TypeVar[] = [];
  trail = mine;
  let ok: boolean;
  try {
    ok = unify(a, b);
  } finally {
    trail = saved;
  }
  if (!ok) for (const v of mine) v.ref = null;
  else if (saved !== null) saved.push(...mine);
  return ok;
}

/** Does the type still contain an inference variable (literal or not)? */
export function containsVar(t0: Type): boolean {
  const t = prune(t0);
  switch (t.k) {
    case "var":
      return true;
    case "tuple":
      return t.elems.some(containsVar);
    case "struct":
    case "enum":
    case "app":
      return t.args.some(containsVar);
    case "fn":
      return t.params.some((p) => containsVar(p.type)) || containsVar(t.ret) || t.errs.some(containsVar);
    case "errset":
      return t.types.some(containsVar);
    case "proj":
      return containsVar(t.base);
    default:
      return false;
  }
}

/** Does the type mention a generic parameter? */
export function containsParam(t0: Type): boolean {
  const t = prune(t0);
  switch (t.k) {
    case "param":
      return true;
    case "tuple":
      return t.elems.some(containsParam);
    case "struct":
    case "enum":
    case "app":
      return t.args.some(containsParam);
    case "fn":
      return t.params.some((p) => containsParam(p.type)) || containsParam(t.ret) || t.errs.some(containsParam);
    case "errset":
      return t.types.some(containsParam);
    case "proj":
      return containsParam(t.base);
    default:
      return false;
  }
}

/** Does the type mention the generic parameter `p`? */
export function mentionsParam(t0: Type, p: TypeParam): boolean {
  const t = prune(t0);
  switch (t.k) {
    case "param":
      return t === p;
    case "tuple":
      return t.elems.some((e) => mentionsParam(e, p));
    case "struct":
    case "enum":
    case "app":
      return t.args.some((e) => mentionsParam(e, p));
    default:
      return false;
  }
}

// ---------------------------------------------------------------- substitution

export type Subst = Map<TypeParam, Type>;

export function makeSubst(params: TypeParam[], args: Type[]): Subst {
  const m: Subst = new Map();
  params.forEach((p, i) => m.set(p, args[i] ?? ERROR));
  return m;
}

/** Replaces generic parameters by their images in `s`; resolved variables are pruned away. */
export function substType(t0: Type, s: Subst | null): Type {
  const t = prune(t0);
  if (s === null || s.size === 0) return t;
  switch (t.k) {
    case "param":
      return s.get(t) ?? t;
    case "tuple": {
      const elems = t.elems.map((e) => substType(e, s));
      return elems.every((e, i) => e === t.elems[i]) ? t : { k: "tuple", elems };
    }
    case "struct":
    case "enum":
    case "app": {
      if (t.args.length === 0) return t;
      const args = t.args.map((e) => substType(e, s));
      return args.every((e, i) => e === t.args[i]) ? t : ({ ...t, args } as Type);
    }
    case "fn": {
      const params = t.params.map((p) => ({ mode: p.mode, type: substType(p.type, s) }));
      const ret = substType(t.ret, s);
      const errs = t.errs.map((e) => substType(e, s));
      const same = ret === t.ret && params.every((p, i) => p.type === t.params[i]!.type) && errs.every((e, i) => e === t.errs[i]);
      return same ? t : { k: "fn", params, ret, errs };
    }
    case "errset":
      return errsType(t.types.map((e) => substType(e, s)));
    case "proj": {
      const base = substType(t.base, s);
      return base === t.base ? t : prune({ k: "proj", base, trait: t.trait, name: t.name });
    }
    default:
      return t;
  }
}

/** The substitution that maps a generic declaration's parameters to the arguments of `t`. */
export function declSubst(t: StructType | EnumType): Subst | null {
  return t.decl.generics.length === 0 ? null : makeSubst(t.decl.generics, t.args);
}

/** The type of field `f` in a value of the (possibly generic) struct or enum type `t`. */
export function fieldTypeIn(t: StructType | EnumType, f: FieldInfo): Type {
  return substType(f.type, declSubst(t));
}

export function isInt(t: Type): t is IntType {
  return t.k === "int";
}
export function isFloat(t: Type): t is FloatType {
  return t.k === "float";
}
/** Integer or float, including a literal variable not yet resolved. */
export function isNumeric(t0: Type): boolean {
  const t = prune(t0);
  // a type parameter bounded by the internal trait `Num` (prelude only) counts as a number
  return t.k === "int" || t.k === "float" || (t.k === "var" && t.lit !== null) || (t.k === "param" && t.bounds.has("Num"));
}
export function isIntLike(t0: Type): boolean {
  const t = prune(t0);
  return t.k === "int" || (t.k === "var" && t.lit === "int");
}
export function isFloatLike(t0: Type): boolean {
  const t = prune(t0);
  return t.k === "float" || (t.k === "var" && t.lit === "float");
}

// ---------------------------------------------------------------- built-in trait queries
// Until user traits arrive (M1b) these are structural: built-in types have every trait,
// user types have what they derive.

export type BuiltinTrait = "Eq" | "Ord" | "Show" | "Copy" | "Hash" | "Default" | "Arbitrary" | "Num";
export const DERIVABLE: ReadonlySet<string> = new Set(["Eq", "Ord", "Show", "Copy", "Hash", "Default", "Arbitrary"]);
/** Traits a generic parameter may be bounded by today (user traits arrive with `trait`). */
export const BOUND_TRAITS: ReadonlySet<string> = new Set(["Eq", "Ord", "Show", "Copy", "Hash", "Default"]);

/**
 * Does the type have a built-in trait? Built-in types have their traits structurally; a user
 * type has what it derives, provided its type arguments have the trait too. A generic
 * parameter has its declared bounds (`assumeParams`: every trait, used when validating
 * `deriving` on a generic declaration). `Num` is internal: integers and floats.
 */
export function hasTrait(t0: Type, trait: BuiltinTrait, assumeParams = false): boolean {
  const t = prune(t0);
  switch (t.k) {
    case "int":
      return true;
    case "bool":
    case "char":
    case "unit":
      return trait !== "Num";
    case "never":
    case "error":
    case "var":
      return true;
    case "float":
      return trait !== "Hash";
    case "str":
      return trait !== "Copy" && trait !== "Num";
    case "tuple":
      return trait !== "Num" && t.elems.every((e) => hasTrait(e, trait, assumeParams));
    case "enum":
      if (trait === "Default" && t.decl.derives.has(trait)) {
        // the default is the first variant: only the arguments its fields mention matter
        // (`Option<T>` defaults to `None` whatever `T` is)
        const first = t.decl.variants[0];
        if (first && (first.shape === "unit" || first.fields.length > 0)) {
          return t.decl.generics.every(
            (p, i) => !first.fields.some((f) => mentionsParam(f.type, p)) || hasTrait(t.args[i] ?? ERROR, trait, assumeParams),
          );
        }
      }
      if (t.decl.derives.has(trait)) return t.args.every((a) => hasTrait(a, trait, assumeParams));
      return typeHooks.hand !== null && typeHooks.hand(t, trait, assumeParams);
    case "struct":
      if (t.decl.derives.has(trait)) return t.args.every((a) => hasTrait(a, trait, assumeParams));
      return typeHooks.hand !== null && typeHooks.hand(t, trait, assumeParams);
    case "app":
      if (trait === "Copy" || trait === "Num") return false;
      // handles to shared, synchronised state: nothing to compare, show, default or generate
      if (t.name === "Channel" || t.name === "Mutex" || t.name === "Atomic") return false;
      if (trait === "Arbitrary" && t.name !== "List" && t.name !== "Map" && t.name !== "Set" && t.name !== "Box") return false;
      if (trait === "Default") return t.name !== "Box" || hasTrait(t.args[0]!, trait, assumeParams);
      // maps and sets compare without regard to order, so they have no ordering
      if (trait === "Ord" && (t.name === "Map" || t.name === "Set")) return false;
      return t.args.every((a) => hasTrait(a, trait, assumeParams));
    case "hasher":
    case "fn": // function values have no traits (a non-capturing one is copied by the ownership rules, not by `Copy`)
      return false;
    case "proj":
      return assumeParams;
    case "param":
      return assumeParams || t.bounds.has(trait);
    case "errset": // only ever in an error position
      return false;
  }
}

export function isCopy(t: Type): boolean {
  return hasTrait(t, "Copy");
}

// ---------------------------------------------------------------- declarations

export interface FieldInfo {
  name: string;
  type: Type;
  index: number;
  span: Span;
}

export interface StructInfo {
  kind: "struct";
  name: string;
  module: ModuleInfo;
  pub: boolean;
  span: Span;
  generics: TypeParam[];
  fields: FieldInfo[];
  derives: Set<string>;
  /** inherent methods and static functions from `impl Name { .. }` */
  methods: Map<string, FnInfo>;
  /** hand-written impls of the built-in traits `Eq`, `Ord`, `Hash`, `Show`, `Default`, by trait name */
  hand?: Map<string, ImplInfo[]>;
  ast: Extract<A.Item, { kind: "Struct" }>;
}

export interface VariantInfo {
  kind: "variant";
  name: string;
  index: number;
  shape: "unit" | "tuple" | "struct";
  /** tuple variants name their fields "0", "1", ... */
  fields: FieldInfo[];
  owner: EnumInfo;
  span: Span;
}

export interface EnumInfo {
  kind: "enum";
  name: string;
  module: ModuleInfo;
  pub: boolean;
  span: Span;
  generics: TypeParam[];
  variants: VariantInfo[];
  derives: Set<string>;
  methods: Map<string, FnInfo>;
  hand?: Map<string, ImplInfo[]>;
  ast: Extract<A.Item, { kind: "Enum" }>;
}

export type NominalInfo = StructInfo | EnumInfo;

export interface ParamInfo {
  name: string;
  mode: A.ParamMode;
  type: Type;
  span: Span;
}

export interface FnInfo {
  kind: "fn";
  name: string;
  module: ModuleInfo;
  pub: boolean;
  span: Span;
  /** the struct or enum whose `impl` block declares this function, if any */
  owner: NominalInfo | null;
  /** name of the `impl` target for mangling and messages: a user type, or `List`, `str`, ... */
  ownerName: string | null;
  /** the `impl` target in terms of this function's own generic parameters; null for free functions */
  selfType: Type | null;
  /** receiver mode for methods; null for free and static functions */
  self: A.ParamMode | null;
  /** the generic parameters of the enclosing `impl` (a fresh copy per method), then the function's own */
  generics: TypeParam[];
  /** how many of `generics` belong to the enclosing `impl` */
  implGenerics: number;
  params: ParamInfo[];
  ret: Type;
  /** interfaces named by the `uses` clause (SPEC.md §9); passed as hidden evidence parameters */
  uses: InterfaceInfo[];
  /** the error set after `!` (SPEC.md §8): distinct struct / enum types, in declaration order; empty = cannot fail */
  errors: Type[];
  ast: A.FnDecl;
  /**
   * Set on a method declared in a `trait`: `generics[0]` is `Self`. A `Call` of such a function
   * is resolved to the impl's method (or this default body) once `Self` is concrete: traits.ts.
   */
  trait?: TraitInfo;
  /** set on a method of an `impl Trait for Type` block */
  impl?: ImplInfo;
  /** written by `deriving Json`: there is no source text to show for it */
  generated?: boolean;
  // filled in by the body checker:
  body: TExpr | null;
  selfLocal: LocalVar | null;
  paramLocals: LocalVar[];
}

export type ConstValue =
  | { k: "int"; v: bigint }
  | { k: "float"; v: number }
  | { k: "bool"; v: boolean }
  | { k: "char"; v: number }
  | { k: "str"; v: string }
  | { k: "unit" };

export interface ConstInfo {
  kind: "const";
  name: string;
  module: ModuleInfo;
  pub: boolean;
  span: Span;
  type: Type;
  value: ConstValue | null;
  state: "todo" | "busy" | "done";
  ast: Extract<A.Item, { kind: "Const" }>;
}

/** A parameter of a `prop` (check_prop.ts). */
export interface PropParam {
  local: LocalVar;
  type: Type;
  range: { lo: TExpr; hi: TExpr; inclusive: boolean; span: Span } | null;
}

export interface TestInfo {
  kind: "test";
  name: string;
  module: ModuleInfo;
  span: Span;
  ast: Extract<A.Item, { kind: "Test" | "Prop" }>;
  body: TExpr | null;
  /** present for a `prop` */
  prop?: { params: PropParam[] };
}

/** `type Name = T` */
export interface AliasInfo {
  kind: "alias";
  name: string;
  module: ModuleInfo;
  pub: boolean;
  span: Span;
  ast: Extract<A.Item, { kind: "TypeAlias" }>;
  type: Type;
  state: "todo" | "busy" | "done";
}

/** A `trait` declaration (SPEC.md §7). */
export interface TraitInfo {
  kind: "trait";
  name: string;
  module: ModuleInfo;
  pub: boolean;
  span: Span;
  ast: Extract<A.Item, { kind: "Trait" }>;
  /** `Self` inside the trait: a generic parameter bounded by the trait itself */
  self: TypeParam;
  /** names of the associated types */
  assoc: string[];
  /** method and static function declarations; `body` is set for default methods */
  methods: Map<string, FnInfo>;
  impls: ImplInfo[];
  /**
   * The prelude's `Eq`, `Ord`, `Hash`, `Show`, `Default`: built-in types have them structurally
   * and `deriving` generates them (`hasTrait`); a hand-written impl replaces the generated code.
   */
  structural: BuiltinTrait | null;
  /** the operator a prelude operator trait stands for: `+` for `Add`, `neg` for `Neg` */
  op: string | null;
}

/** One `impl Trait for Type` block. */
export interface ImplInfo {
  trait: TraitInfo;
  module: ModuleInfo;
  span: Span;
  generics: TypeParam[];
  /** the implementing type, in terms of `generics` */
  target: Type;
  /** the chosen associated types, in terms of `generics` */
  assoc: Map<string, Type>;
  /** each method's leading generic parameters are its own copies of `generics`, in order */
  methods: Map<string, FnInfo>;
}

/** `interface Name { fn method(..) .. }` (SPEC.md §9). */
export interface InterfaceInfo {
  kind: "interface";
  name: string;
  module: ModuleInfo;
  pub: boolean;
  span: Span;
  /** the declared methods (no receiver, no body), in declaration order */
  methods: Map<string, FnInfo>;
  /** `impl Name for Type`, by the implementing struct or enum */
  impls: Map<NominalInfo, IfaceImpl>;
  ast: Extract<A.Item, { kind: "Interface" }>;
}

/** One `impl Interface for Type`. */
export interface IfaceImpl {
  iface: InterfaceInfo;
  decl: NominalInfo;
  /** the implementing methods (each with a `self` or `inout self` receiver), by name */
  methods: Map<string, FnInfo>;
  /** every interface some method of the impl `uses`: captured where the handler is installed */
  uses: InterfaceInfo[];
  span: Span;
}

export type ItemInfo = StructInfo | EnumInfo | FnInfo | ConstInfo | AliasInfo | InterfaceInfo;

export interface ModuleInfo {
  /** dotted module path; the entry module is "main" */
  name: string;
  /** the module's part of generated C names (unique in the program) */
  cname: string;
  file: SourceFile;
  ast: A.Module;
  /** std/prelude.ic: its public items are in scope everywhere */
  isPrelude: boolean;
  /** the package it comes from; null for the program's own modules and the standard library */
  pkg: string | null;
  /** the items this module declares: types, functions, constants, aliases */
  items: Map<string, ItemInfo>;
  /** every name usable bare here: own items, then `import m.{..}` names, then the prelude */
  scope: Map<string, ItemInfo>;
  /** modules reachable as `name.item` (`import a.b`, `import a.b as name`) */
  imports: Map<string, ModuleInfo>;
  /** names of `trait` declarations */
  traitNames: Set<string>;
  /** the traits this module declares */
  traits: Map<string, TraitInfo>;
  /** traits usable by bare name here: own, imported with `import m.{T}`, the prelude's */
  traitScope: Map<string, TraitInfo>;
  /** bare variant names in scope (several entries = ambiguous, E0204) */
  variants: Map<string, VariantInfo[]>;
  structs: StructInfo[];
  enums: EnumInfo[];
  consts: ConstInfo[];
  /** every function with a body, including methods */
  fns: FnInfo[];
  tests: TestInfo[];
}

/** Declarations of std/prelude.ic that the compiler itself refers to. */
export interface Lang {
  option: EnumInfo | null;
  result: EnumInfo | null;
  ordering: EnumInfo | null;
}

export interface Program {
  modules: ModuleInfo[];
  entry: ModuleInfo;
  main: FnInfo | null;
  prelude: ModuleInfo | null;
  lang: Lang;
  /** methods the prelude adds to built-in types with `impl str` / `impl<T> List<T>`, by type key */
  ext: Map<string, Map<string, FnInfo>>;
}

export function nominalType(decl: NominalInfo, args?: Type[]): StructType | EnumType {
  // without arguments: the declaration's own parameters (the type as seen inside it)
  const a = args ?? decl.generics;
  return decl.kind === "struct" ? { k: "struct", decl, args: a } : { k: "enum", decl, args: a };
}

/** `Option<t>`; the error type if the prelude is missing. */
export function optionOf(lang: Lang, t: Type): Type {
  return lang.option ? { k: "enum", decl: lang.option, args: [t] } : ERROR;
}

/** The element type if `t` is `Option<T>`. */
export function optionElem(lang: Lang, t0: Type): Type | null {
  const t = prune(t0);
  return t.k === "enum" && lang.option !== null && t.decl === lang.option ? t.args[0]! : null;
}
