// Semantic types and the declarations they refer to.
//
// A `Type` is a plain object; primitives are shared singletons. Inference uses `TypeVar`
// (`k: "var"`): literal variables (`lit` set) stand for "some integer type" / "some float
// type" until context decides, and default to i64 / f64. Always `prune()` before looking at
// `k`. Generic parameters (`k: "param"`) are reserved for monomorphisation in M1b.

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
  | { k: "param"; name: string }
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

/** Primitive types by their source name. */
export const PRIMITIVES: Record<string, Type> = {
  i8: I8, i16: I16, i32: I32, i64: I64, u8: U8, u16: U16, u32: U32, u64: U64,
  f32: F32, f64: F64, bool: BOOL, char: CHAR, str: STR, Never: NEVER,
};

let nextVar = 0;
export function freshVar(lit: "int" | "float" | null): TypeVar {
  return { k: "var", id: nextVar++, lit, ref: null };
}

/** Follows resolved inference variables. */
export function prune(t: Type): Type {
  while (t.k === "var" && t.ref !== null) t = t.ref;
  return t;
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
    case "param":
      return t.name;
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
    case "param":
      return a.name === (b as { name: string }).name;
    case "var":
      return false;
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
    default:
      return typeEq(a, b);
  }
}

function bindVar(v: TypeVar, t: Type): boolean {
  if (t.k === "var") {
    if (v.lit !== null && t.lit !== null && v.lit !== t.lit) return false;
    // keep the more specific one as the representative
    if (v.lit !== null && t.lit === null) t.ref = v;
    else v.ref = t;
    return true;
  }
  if (v.lit === "int" && t.k !== "int") return false;
  if (v.lit === "float" && t.k !== "float") return false;
  v.ref = t;
  return true;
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
  return t.k === "int" || t.k === "float" || (t.k === "var" && t.lit !== null);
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

export type BuiltinTrait = "Eq" | "Ord" | "Show" | "Copy" | "Hash" | "Default" | "Arbitrary";
export const DERIVABLE: ReadonlySet<string> = new Set(["Eq", "Ord", "Show", "Copy", "Hash", "Default", "Arbitrary"]);

export function hasTrait(t0: Type, trait: BuiltinTrait): boolean {
  const t = prune(t0);
  switch (t.k) {
    case "int":
    case "bool":
    case "char":
    case "unit":
    case "never":
    case "error":
    case "var":
      return true;
    case "float":
      return trait !== "Hash";
    case "str":
      return trait !== "Copy";
    case "tuple":
      return t.elems.every((e) => hasTrait(e, trait));
    case "struct":
    case "enum":
      return t.decl.derives.has(trait);
    case "param":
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
  span: Span;
  generics: string[];
  fields: FieldInfo[];
  derives: Set<string>;
  /** inherent methods and static functions from `impl Name { .. }` */
  methods: Map<string, FnInfo>;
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
  span: Span;
  generics: string[];
  variants: VariantInfo[];
  derives: Set<string>;
  methods: Map<string, FnInfo>;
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
  span: Span;
  /** the type whose `impl` block declares this function, if any */
  owner: NominalInfo | null;
  /** receiver mode for methods; null for free and static functions */
  self: A.ParamMode | null;
  generics: string[];
  params: ParamInfo[];
  ret: Type;
  /** capabilities named by the `uses` clause (host interfaces only, so far) */
  uses: string[];
  ast: A.FnDecl;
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
  span: Span;
  type: Type;
  value: ConstValue | null;
  state: "todo" | "busy" | "done";
  ast: Extract<A.Item, { kind: "Const" }>;
}

export interface TestInfo {
  kind: "test";
  name: string;
  module: ModuleInfo;
  span: Span;
  ast: Extract<A.Item, { kind: "Test" }>;
  body: TExpr | null;
}

export type ItemInfo = StructInfo | EnumInfo | FnInfo | ConstInfo;

export interface ModuleInfo {
  /** dotted module path; the entry module is "main" */
  name: string;
  file: SourceFile;
  ast: A.Module;
  /** top-level names: types, functions, constants */
  items: Map<string, ItemInfo>;
  /** bare variant names in scope (several entries = ambiguous, E0204) */
  variants: Map<string, VariantInfo[]>;
  structs: StructInfo[];
  enums: EnumInfo[];
  consts: ConstInfo[];
  /** every function with a body, including methods */
  fns: FnInfo[];
  tests: TestInfo[];
}

export interface Program {
  modules: ModuleInfo[];
  entry: ModuleInfo;
  main: FnInfo | null;
}

export function nominalType(decl: NominalInfo, args: Type[] = []): Type {
  return decl.kind === "struct" ? { k: "struct", decl, args } : { k: "enum", decl, args };
}
