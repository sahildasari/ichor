// The typed tree: output of the checker, input of the C emitter.
//
// Every expression node carries its resolved `type` (prune it before use: literal types may be
// inference variables that were resolved later) and every name refers to its declaration
// (`LocalVar`, `FnInfo`, `ConstInfo`, `FieldInfo`, `VariantInfo`, `BuiltinDef`).
// Method calls are lowered to `Call`/`Builtin` with the receiver as the first argument.

import type { Span } from "./diag.ts";
import type { ParamMode, BinOp } from "./ast.ts";
import type { Type, FnInfo, ConstInfo, FieldInfo, VariantInfo, StructInfo, ConstValue, InterfaceInfo, IfaceImpl } from "./types.ts";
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
  /** made by the compiler: nothing in the source has this name */
  hidden?: boolean;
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
// `T.try(x)` is lowered by the checker to `if <fits> { Some(<conversion>) } else { None }`.

export type TExpr =
  | (Node & { kind: "IntLit"; value: bigint })
  | (Node & { kind: "FloatLit"; value: number; /** the literal rounded straight to f32 */ value32: number })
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
  | (Node & { kind: "ListLit"; elems: TExpr[] }) // `[a, b, c]`; `type` is `List<T>`
  | (Node & { kind: "Index"; obj: TExpr; index: TExpr; coll: "list" | "map" | "slot" }) // `xs[i]`, `m[k]`; "slot": see check_expr.ts
  | (Node & { kind: "Deref"; obj: TExpr }) // `*b` (also inserted by auto-dereference of a `Box`)
  | (Node & { kind: "Default" }) // `T.default()`
  | (Node & { kind: "TupleField"; obj: TExpr; index: number })
  | (Node & { kind: "Field"; obj: TExpr; field: FieldInfo })
  | (Node & { kind: "StructLit"; decl: StructInfo; inits: FieldInitT[]; base: TExpr | null })
  | (Node & { kind: "Variant"; variant: VariantInfo; inits: FieldInitT[] })
  | TBlock
  | (Node & { kind: "If"; cond: TExpr; then: TExpr; else: TExpr | null })
  // `mode` (place scrutinees only) is set by the ownership pass, own.ts: how the patterns take
  // the value. "ref" (`match &place`) is set by the checker: the bindings are mutable borrows.
  | (Node & { kind: "IfLet"; pat: TPat; scrut: TExpr; then: TExpr; else: TExpr | null; mode?: "borrow" | "consume" | "ref" })
  | (Node & { kind: "Match"; scrut: TExpr; arms: TArm[]; mode?: "borrow" | "consume" | "ref" })
  | (Node & { kind: "While"; cond: TExpr; body: TExpr })
  | (Node & { kind: "WhileLet"; pat: TPat; scrut: TExpr; body: TExpr; mode?: "borrow" | "consume" | "ref" })
  | (Node & { kind: "Loop"; body: TExpr })
  | (Node & { kind: "ForRange"; local: LocalVar; lo: TExpr; hi: TExpr; inclusive: boolean; body: TExpr })
  | (Node & {
      kind: "ForEach";
      /** matched against each item: the element, `(key, value)`, or `(index, element)` with `enumerate` */
      pat: TPat;
      iter: TExpr;
      source: "list" | "map" | "set";
      enumerate: boolean;
      /** `for x in &xs`: `pat` is a `Bind` (or `Wild`) whose local points at the element */
      byRef: boolean;
      body: TExpr;
    })
  | (Node & { kind: "Break"; value: TExpr | null })
  | (Node & { kind: "Continue" })
  | (Node & { kind: "Return"; value: TExpr | null })
  // function values (SPEC.md §10), see check_closure.ts / emit_closure.ts
  | (Node & { kind: "FnRef"; fn: FnInfo; typeArgs: Type[] }) // a named function used as a value
  | (Node & { kind: "CallValue"; callee: TExpr; args: TArg[] }) // a call of a value of `fn` type
  | (Node & {
      kind: "Closure";
      /** one local per parameter (a pattern parameter is destructured by a `let` at the start of `body`) */
      params: LocalVar[];
      body: TExpr;
      /** result type of the closure; `return` inside `body` returns from the closure */
      ret: Type;
      captures: Capture[];
      /**
       * false: passed directly to a non-`own` parameter of `fn` type; the environment borrows the
       * captured variables (pointers). true: the environment is a heap block that owns a copy
       * (Copy types) or the moved value of every capture; inside `body` a captured `LocalVar`
       * then means the environment's slot, not the outer variable.
       */
      escaping: boolean;
      /**
       * An escaping closure bound by a `let` that is only ever called or lent to a call, so it
       * cannot outlive the variables in scope there (`markLocalClosures` in check_closure.ts).
       */
      stays?: boolean;
    })
  | (Node & { kind: "NeverTo"; inner: TExpr }) // a diverging expression used where `type` is expected
  // ---- errors (SPEC.md §8). A *fallible operand* is a `Call` of a function with an error set
  // or an `IfaceCall` of such a method; its `type` is the success type. It only ever appears
  // as the `operand` of `Question` (mode "fallible"), `Catch` or `Try`.
  | (Node & { kind: "Raise"; value: TExpr }) // `raise e`; the error type is `value.type`
  | (Node & {
      kind: "Question";
      operand: TExpr;
      /** what the operand is: a fallible operand, a `Result<T, E>` value or an `Option<T>` value */
      mode: "fallible" | "result" | "option";
      /** on failure: raise into the function's error set, or return `Err(e)` / `None` (in a test: fail it) */
      via: "raise" | "return";
    })
  | (Node & { kind: "Catch"; operand: TExpr; arms: TCatchArm[] }) // `e catch { .. }` and `e else fallback` on a fallible operand
  | (Node & { kind: "Try"; operand: TExpr }) // `try e`: `type` is `Result<T, E>`
  // ---- capabilities (SPEC.md §9)
  | (Node & { kind: "IfaceCall"; iface: InterfaceInfo; method: FnInfo; args: TArg[] }) // `Interface.method(args)`
  | (Node & { kind: "With"; bindings: TWithBinding[]; body: TExpr })
  // ---- structured concurrency (SPEC.md §11), see check_task.ts / emit_task.ts
  // `frozen` (set by check_task.ts): the variables tasks borrow, read-only for the whole block
  | (Node & { kind: "Group"; body: TExpr; frozen?: LocalVar[] })
  | (Node & { kind: "Spawn"; task: TTask })
  | (Node & { kind: "Gather"; tasks: TTask[] }) // a fallible operand if a task has errors
  | (Node & { kind: "First"; tasks: TTask[] })
  | (Node & { kind: "Error" }); // placeholder after a reported error; never reaches the emitter

export type TBlock = Node & { kind: "Block"; stmts: TStmt[]; tail: TExpr | null };

/** The body of one task: a thread that borrows (bit copies of) the variables it uses. */
export interface TTask {
  body: TExpr;
  captures: Capture[];
  /** non-empty: `body` is a fallible operand (an element of `gather`) */
  errors: Type[];
  span: Span;
}

/** A variable of an enclosing body that a closure uses. */
export interface Capture {
  local: LocalVar;
  /** the closure body assigns to it, passes it with `&`, or calls an `inout self` method on it */
  mutated: boolean;
  /** an escaping closure that `stays` points at this variable, which it could not move (own.ts) */
  borrowed?: boolean;
}

export interface TArm {
  pat: TPat;
  guard: TExpr | null;
  body: TExpr;
  span: Span;
}

/** An arm of `catch`. `errType` null: `_`, matching any error; otherwise `pat` matches a value of that error type. */
export interface TCatchArm {
  errType: Type | null;
  pat: TPat;
  guard: TExpr | null;
  body: TExpr;
  span: Span;
}

/** `I = expr` / `I = &place` in a `with`. */
export interface TWithBinding {
  iface: InterfaceInfo;
  impl: IfaceImpl;
  /** `&place`: the handler is the place itself (`handler` is a place expression, `local` is null) */
  byRef: boolean;
  handler: TExpr;
  /** by value: the hidden variable that owns the handler for the duration of the block */
  local: LocalVar | null;
}

export type TStmt =
  // `consume` is set by the ownership pass when `init` is a place that the pattern takes apart
  | { kind: "Let"; span: Span; pat: TPat; init: TExpr; else: TExpr | null; consume?: boolean }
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
    case "Index":
    case "Deref":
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
    case "Index":
    case "Deref":
      return placeRoot(e.obj);
    default:
      return null;
  }
}

export interface PlacePath {
  root: LocalVar;
  /** field names, tuple indexes, `[]` for an element and `*` for the contents of a box */
  path: string[];
}

/** The path of a place: its root variable and what is selected from it. */
export function placePath(e: TExpr): PlacePath | null {
  const sub = (obj: TExpr, seg: string): PlacePath | null => {
    const p = placePath(obj);
    return p && { root: p.root, path: [...p.path, seg] };
  };
  switch (e.kind) {
    case "Local":
      return { root: e.local, path: [] };
    case "Field":
      return sub(e.obj, e.field.name);
    case "TupleField":
      return sub(e.obj, String(e.index));
    case "Index":
      return sub(e.obj, "[]");
    case "Deref":
      return sub(e.obj, "*");
    default:
      return null;
  }
}

/** Two places overlap when one is a prefix of the other (`a[i]` and `a[j]` always do). */
export function pathsOverlap(a: PlacePath, b: PlacePath): boolean {
  if (a.root !== b.root) return false;
  const n = Math.min(a.path.length, b.path.length);
  for (let i = 0; i < n; i++) if (a.path[i] !== b.path[i]) return false;
  return true;
}

/** The expressions directly inside a statement. */
export function stmtExprs(s: TStmt): TExpr[] {
  switch (s.kind) {
    case "Let":
      return s.else ? [s.init, s.else] : [s.init];
    case "Assign":
      return [s.target, s.value];
    case "Expr":
    case "Defer":
      return [s.expr];
    case "Assert":
      return s.message ? [s.cond, s.message] : [s.cond];
  }
}

/** The direct sub-expressions of an expression (including those of a block's statements). */
export function childExprs(e: TExpr): TExpr[] {
  switch (e.kind) {
    case "IntLit":
    case "FloatLit":
    case "BoolLit":
    case "CharLit":
    case "StrLit":
    case "Unit":
    case "Local":
    case "Const":
    case "Default":
    case "Continue":
    case "Error":
    case "FnRef":
      return [];
    case "CallValue":
      return [e.callee, ...e.args.map((a) => a.expr)];
    case "Closure":
      return [e.body];
    case "Interp":
      return e.parts.filter((p): p is TExpr => typeof p !== "string");
    case "Unary":
    case "Conv":
      return [e.operand];
    case "Binary":
    case "Logical":
      return [e.lhs, e.rhs];
    case "Call":
    case "Builtin":
      return e.args.map((a) => a.expr);
    case "Tuple":
    case "ListLit":
      return e.elems;
    case "TupleField":
    case "Field":
    case "Deref":
      return [e.obj];
    case "Index":
      return [e.obj, e.index];
    case "StructLit":
      return [...e.inits.map((i) => i.value), ...(e.base ? [e.base] : [])];
    case "Variant":
      return e.inits.map((i) => i.value);
    case "Block":
      return [...e.stmts.flatMap(stmtExprs), ...(e.tail ? [e.tail] : [])];
    case "If":
      return [e.cond, e.then, ...(e.else ? [e.else] : [])];
    case "IfLet":
      return [e.scrut, e.then, ...(e.else ? [e.else] : [])];
    case "Match":
      return [e.scrut, ...e.arms.flatMap((a) => (a.guard ? [a.guard, a.body] : [a.body]))];
    case "While":
      return [e.cond, e.body];
    case "WhileLet":
      return [e.scrut, e.body];
    case "Loop":
      return [e.body];
    case "ForRange":
      return [e.lo, e.hi, e.body];
    case "ForEach":
      return [e.iter, e.body];
    case "Break":
    case "Return":
      return e.value ? [e.value] : [];
    case "NeverTo":
      return [e.inner];
    case "Raise":
      return [e.value];
    case "Question":
    case "Try":
      return [e.operand];
    case "Catch":
      return [e.operand, ...e.arms.flatMap((a) => (a.guard ? [a.guard, a.body] : [a.body]))];
    case "IfaceCall":
      return e.args.map((a) => a.expr);
    case "With":
      return [...e.bindings.map((b) => b.handler), e.body];
    case "Group":
      return [e.body];
    case "Spawn":
      return [e.task.body];
    case "Gather":
    case "First":
      return e.tasks.map((t) => t.body);
  }
}
