// Untyped syntax tree produced by the parser. Covers the whole grammar of SPEC.md §1–§11.
// `ichor parse FILE` dumps this tree as JSON (spans omitted).

import type { Span } from "./diag.ts";

export interface Ident {
  name: string;
  span: Span;
}

export type ParamMode = "read" | "inout" | "own";

// ---------------------------------------------------------------- types

export type TypeExpr =
  | { kind: "TName"; span: Span; path: Ident[]; args: TypeExpr[] } // i64, List<T>, geo.Shape, Self.Item
  | { kind: "TTuple"; span: Span; elems: TypeExpr[] } // () is the empty tuple
  | { kind: "TOption"; span: Span; inner: TypeExpr } // T?
  | {
      kind: "TFn";
      span: Span;
      params: { mode: ParamMode; type: TypeExpr }[];
      ret: TypeExpr | null;
      errors: TypeExpr[];
      uses: TypeExpr[];
    };

export interface GenericParam {
  name: Ident;
  bounds: TypeExpr[];
}

// ---------------------------------------------------------------- patterns

export type Pattern =
  | { kind: "PWild"; span: Span }
  | { kind: "PBind"; span: Span; name: Ident }
  | { kind: "PLit"; span: Span; value: Expr } // IntLit, FloatLit, StrLit, CharLit, BoolLit (negation folded in)
  | { kind: "PRange"; span: Span; lo: Expr; hi: Expr; inclusive: boolean }
  | { kind: "PName"; span: Span; path: Ident[] } // uppercase name: constant or unit variant
  | { kind: "PVariant"; span: Span; path: Ident[]; args: Pattern[] } // Some(x), Shape.Circle(r)
  | { kind: "PStruct"; span: Span; path: Ident[]; fields: PatField[]; rest: boolean } // Rect { w, .. }
  | { kind: "PTuple"; span: Span; elems: Pattern[] } // () is the unit pattern
  | { kind: "POr"; span: Span; alts: Pattern[] }
  | { kind: "PTyped"; span: Span; name: Ident; type: TypeExpr }; // `e: TooBig`, catch arms only

export interface PatField {
  name: Ident;
  /** null for the shorthand `Rect { w }`. */
  pat: Pattern | null;
}

// ---------------------------------------------------------------- expressions

export type BinOp =
  | "||" | "&&" | "==" | "!=" | "<" | "<=" | ">" | ">="
  | "|" | "^" | "&" | "<<" | ">>" | "+" | "-" | "+%" | "-%" | "*" | "/" | "%" | "*%";

export type UnOp = "-" | "!" | "~" | "*";

export type AssignOp = "=" | "+=" | "-=" | "*=" | "/=" | "%=" | "&=" | "|=" | "^=" | "<<=" | ">>=";

export type Expr =
  | { kind: "IntLit"; span: Span; value: bigint; text: string }
  | { kind: "FloatLit"; span: Span; value: number; text: string }
  | { kind: "BoolLit"; span: Span; value: boolean }
  | { kind: "CharLit"; span: Span; value: number }
  | { kind: "StrLit"; span: Span; parts: (string | Expr)[] } // interpolation when a part is an Expr
  | { kind: "Name"; span: Span; name: string; typeArgs: TypeExpr[] | null } // x, self, f<T>, List<str>
  | { kind: "Field"; span: Span; obj: Expr; name: Ident; typeArgs: TypeExpr[] | null } // a.b, a.b<T>
  | { kind: "TupleIndex"; span: Span; obj: Expr; index: number }
  | { kind: "Call"; span: Span; callee: Expr; args: Expr[] }
  | { kind: "Index"; span: Span; obj: Expr; index: Expr }
  | { kind: "Unary"; span: Span; op: UnOp; operand: Expr }
  | { kind: "Ref"; span: Span; operand: Expr } // &place
  | { kind: "Binary"; span: Span; op: BinOp; lhs: Expr; rhs: Expr }
  | { kind: "Range"; span: Span; lo: Expr; hi: Expr; inclusive: boolean }
  | { kind: "Question"; span: Span; operand: Expr } // e?
  | { kind: "Try"; span: Span; operand: Expr } // try e
  | { kind: "Else"; span: Span; expr: Expr; fallback: Expr } // e else fallback
  | { kind: "Catch"; span: Span; expr: Expr; arms: MatchArm[] } // e catch { arms }
  | { kind: "Raise"; span: Span; value: Expr }
  | { kind: "If"; span: Span; letPat: Pattern | null; cond: Expr; then: Block; else: Expr | null }
  | { kind: "Match"; span: Span; scrut: Expr; arms: MatchArm[] }
  | { kind: "While"; span: Span; letPat: Pattern | null; cond: Expr; body: Block }
  | { kind: "Loop"; span: Span; body: Block }
  | { kind: "For"; span: Span; pat: Pattern; iter: Expr; body: Block }
  | Block
  | { kind: "Closure"; span: Span; params: ClosureParam[]; body: Expr }
  | { kind: "Tuple"; span: Span; elems: Expr[] } // () is unit
  | { kind: "List"; span: Span; elems: Expr[] }
  | { kind: "StructLit"; span: Span; path: Ident[]; typeArgs: TypeExpr[] | null; fields: FieldInit[]; base: Expr | null }
  | { kind: "With"; span: Span; bindings: { iface: TypeExpr; handler: Expr }[]; body: Block }
  | { kind: "Group"; span: Span; body: Block }
  | { kind: "Spawn"; span: Span; expr: Expr }
  | { kind: "Gather"; span: Span; exprs: Expr[] }
  | { kind: "First"; span: Span; exprs: Expr[] }
  | { kind: "Break"; span: Span; value: Expr | null }
  | { kind: "Continue"; span: Span }
  | { kind: "Return"; span: Span; value: Expr | null };

export interface Block {
  kind: "Block";
  span: Span;
  stmts: Stmt[];
}

export interface MatchArm {
  span: Span;
  pat: Pattern;
  guard: Expr | null;
  body: Expr;
}

export interface ClosureParam {
  pat: Pattern;
  type: TypeExpr | null;
}

export interface FieldInit {
  name: Ident;
  /** null for the shorthand `Point { x }`. */
  value: Expr | null;
}

// ---------------------------------------------------------------- statements

export type Stmt =
  | { kind: "Let"; span: Span; mutable: boolean; pat: Pattern; type: TypeExpr | null; init: Expr; else: Block | null }
  | { kind: "Assign"; span: Span; op: AssignOp; target: Expr; value: Expr }
  | { kind: "ExprStmt"; span: Span; expr: Expr }
  | { kind: "Defer"; span: Span; expr: Expr }
  | { kind: "Assert"; span: Span; cond: Expr; message: Expr | null };

// ---------------------------------------------------------------- items

export interface Param {
  mode: ParamMode;
  name: Ident;
  type: TypeExpr;
}

export interface FnDecl {
  kind: "Fn";
  span: Span;
  pub: boolean;
  name: Ident;
  generics: GenericParam[];
  /** receiver mode, or null for a function without `self` */
  self: ParamMode | null;
  selfSpan: Span | null;
  params: Param[];
  ret: TypeExpr | null;
  errors: TypeExpr[];
  uses: TypeExpr[];
  where: GenericParam[];
  /** null in trait and interface declarations without a default body */
  body: Block | null;
}

export interface AssocType {
  kind: "AssocType";
  span: Span;
  name: Ident;
  /** the chosen type in an impl; null in a trait declaration */
  type: TypeExpr | null;
}

export interface VariantDecl {
  span: Span;
  name: Ident;
  shape: "unit" | "tuple" | "struct";
  /** tuple variants have unnamed fields */
  fields: { name: Ident | null; type: TypeExpr }[];
}

export interface PropParam {
  name: Ident;
  type: TypeExpr;
  /** `n: u64 in 0..=500` */
  range: Expr | null;
}

export type Item =
  | { kind: "Import"; span: Span; path: Ident[]; alias: Ident | null; names: Ident[] | null }
  | { kind: "Const"; span: Span; pub: boolean; name: Ident; type: TypeExpr | null; value: Expr }
  | {
      kind: "Struct";
      span: Span;
      pub: boolean;
      name: Ident;
      generics: GenericParam[];
      fields: { name: Ident; type: TypeExpr }[];
      deriving: Ident[];
    }
  | {
      kind: "Enum";
      span: Span;
      pub: boolean;
      name: Ident;
      generics: GenericParam[];
      variants: VariantDecl[];
      deriving: Ident[];
    }
  | { kind: "TypeAlias"; span: Span; pub: boolean; name: Ident; generics: GenericParam[]; type: TypeExpr }
  | FnDecl
  | {
      kind: "Trait";
      span: Span;
      pub: boolean;
      name: Ident;
      generics: GenericParam[];
      supers: TypeExpr[];
      items: (FnDecl | AssocType)[];
    }
  | {
      kind: "Impl";
      span: Span;
      generics: GenericParam[];
      /** null for an inherent impl */
      trait: TypeExpr | null;
      target: TypeExpr;
      items: (FnDecl | AssocType)[];
    }
  | { kind: "Interface"; span: Span; pub: boolean; name: Ident; methods: FnDecl[] }
  | { kind: "Test"; span: Span; name: string; body: Block }
  | { kind: "Prop"; span: Span; name: string; params: PropParam[]; body: Block };

export interface Module {
  kind: "Module";
  span: Span;
  items: Item[];
}

/** JSON form of a tree: spans dropped, bigints printed as decimal strings. */
export function astToJson(node: unknown): string {
  return JSON.stringify(
    node,
    (key, value) => {
      if (key === "span" || key === "selfSpan") return undefined;
      if (typeof value === "bigint") return value.toString();
      return value;
    },
    2,
  );
}
