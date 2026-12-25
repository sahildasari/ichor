// The typed tree: output of the checker, input of the C emitter.
//
// Every expression node carries its resolved `type` (prune it before use: literal types may be
// inference variables that were resolved later) and every name refers to its declaration
// (`LocalVar`, `FnInfo`, `ConstInfo`, `FieldInfo`, `VariantInfo`, `BuiltinDef`).
// Method calls are lowered to `Call`/`Builtin` with the receiver as the first argument.

import type { Span } from "./diag.ts";
import type { ParamMode, BinOp } from "./ast.ts";
import type { Type, FnInfo, ConstInfo, FieldInfo, VariantInfo, StructInfo, ConstValue } from "./types.ts";
import type { BuiltinDef } from "./builtins.ts";

export interface LocalVar {
  /** unique within the program */
  id: number;
  name: string;
  type: Type;
  /** may be assigned to (`var`, `inout` parameters) */
  mutable: boolean;
  origin: "let" | "param" | "self" | "pattern" | "for";
  /** parameter passing mode; `inout` locals are pointers in the generated C */
  mode: ParamMode | null;
  span: Span;
}

export interface TArg {
  mode: ParamMode;
  /** for `inout`, a place expression */
  expr: TExpr;
}

export interface FieldInitT {
  field: FieldInfo;
  value: TExpr;
}

interface Node {
  type: Type;
  span: Span;
}

export type ConvMode =
  | "lossless" // T(x)
  | "wrap" // T.wrap(x)
  | "sat" // T.sat(x)
  | "from"; // f64.from(x)

export type TExpr =
  | (Node & { kind: "IntLit"; value: bigint })
  | (Node & { kind: "FloatLit"; value: number })
  | (Node & { kind: "BoolLit"; value: boolean })
  | (Node & { kind: "CharLit"; value: number })
  | (Node & { kind: "StrLit"; value: string })
  | (Node & { kind: "Unit" })
  | (Node & { kind: "Interp"; parts: (string | TExpr)[] }) // every expression part is `Show`
  | (Node & { kind: "Local"; local: LocalVar })
  | (Node & { kind: "Const"; decl: ConstInfo })
  | (Node & { kind: "Unary"; op: "-" | "!" | "~"; operand: TExpr })
  | (Node & { kind: "Binary"; op: Exclude<BinOp, "&&" | "||">; lhs: TExpr; rhs: TExpr })
  | (Node & { kind: "Logical"; op: "&&" | "||"; lhs: TExpr; rhs: TExpr })
  | (Node & { kind: "Call"; fn: FnInfo; typeArgs: Type[]; args: TArg[] })
  | (Node & { kind: "Builtin"; def: BuiltinDef; typeArgs: Type[]; args: TArg[]; text: string })
  | (Node & { kind: "Conv"; mode: ConvMode; operand: TExpr })
  | (Node & { kind: "Tuple"; elems: TExpr[] })
  | (Node & { kind: "TupleField"; obj: TExpr; index: number })
  | (Node & { kind: "Field"; obj: TExpr; field: FieldInfo })
  | (Node & { kind: "StructLit"; decl: StructInfo; inits: FieldInitT[]; base: TExpr | null })
  | (Node & { kind: "Variant"; variant: VariantInfo; inits: FieldInitT[] })
  | TBlock
  | (Node & { kind: "If"; cond: TExpr; then: TExpr; else: TExpr | null })
  | (Node & { kind: "IfLet"; pat: TPat; scrut: TExpr; then: TExpr; else: TExpr | null })
  | (Node & { kind: "Match"; scrut: TExpr; arms: TArm[] })
  | (Node & { kind: "While"; cond: TExpr; body: TExpr })
  | (Node & { kind: "WhileLet"; pat: TPat; scrut: TExpr; body: TExpr })
  | (Node & { kind: "Loop"; body: TExpr })
  | (Node & { kind: "ForRange"; local: LocalVar; lo: TExpr; hi: TExpr; inclusive: boolean; body: TExpr })
  | (Node & { kind: "Break"; value: TExpr | null })
  | (Node & { kind: "Continue" })
  | (Node & { kind: "Return"; value: TExpr | null })
  | (Node & { kind: "NeverTo"; inner: TExpr }) // a diverging expression used where `type` is expected
  | (Node & { kind: "Error" }); // placeholder after a reported error; never reaches the emitter

export type TBlock = Node & { kind: "Block"; stmts: TStmt[]; tail: TExpr | null };

export interface TArm {
  pat: TPat;
  guard: TExpr | null;
  body: TExpr;
  span: Span;
}

export type TStmt =
  | { kind: "Let"; span: Span; pat: TPat; init: TExpr; else: TExpr | null }
  | { kind: "Assign"; span: Span; target: TExpr; op: Exclude<BinOp, "&&" | "||"> | null; value: TExpr }
  | { kind: "Expr"; span: Span; expr: TExpr }
  | { kind: "Defer"; span: Span; expr: TExpr }
  | {
      kind: "Assert";
      span: Span;
      cond: TExpr;
      message: TExpr | null;
      /** source text of the condition, for the failure message */
      text: string;
    };

interface PNode {
  type: Type;
  span: Span;
}

export type TPat =
  | (PNode & { kind: "Wild" })
  | (PNode & { kind: "Bind"; local: LocalVar })
  | (PNode & { kind: "Lit"; value: ConstValue })
  | (PNode & { kind: "Range"; lo: bigint; hi: bigint }) // inclusive bounds; ints and chars
  | (PNode & { kind: "Variant"; variant: VariantInfo; fields: TPat[] }) // one sub-pattern per field
  | (PNode & { kind: "Struct"; decl: StructInfo; fields: TPat[] }) // one sub-pattern per field
  | (PNode & { kind: "Tuple"; elems: TPat[] })
  | (PNode & { kind: "Or"; alts: TPat[] }); // every alternative binds the same LocalVar objects

/** Place expressions: things that can be assigned to or passed with `&`. */
export function isPlace(e: TExpr): boolean {
  switch (e.kind) {
    case "Local":
      return true;
    case "Field":
    case "TupleField":
      return isPlace(e.obj);
    default:
      return false;
  }
}

/** The variable at the root of a place expression. */
export function placeRoot(e: TExpr): LocalVar | null {
  switch (e.kind) {
    case "Local":
      return e.local;
    case "Field":
    case "TupleField":
      return placeRoot(e.obj);
    default:
      return null;
  }
}
