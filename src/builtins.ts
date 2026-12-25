// Registry of built-in functions and methods (prelude functions, methods of primitive types).
//
// To add one: add a `def(...)` line to the right table below and, if it needs runtime support,
// a C function in runtime/ic_rt.{h,c}. The checker (check_call.ts) type-checks calls from the
// `params`/`ret` specs; the emitter (emit_expr.ts) evaluates the arguments in order and calls
// `c(args, cx)` to get the C expression. Nothing else needs to change.

import type { ParamMode } from "./ast.ts";
import type { Type, IntType, FloatType } from "./types.ts";
import { STR, BOOL, U64, U8, U32, NEVER, UNIT, CHAR } from "./types.ts";

/**
 * A parameter type: a concrete type, or
 *  - "Self": the type of the receiver (methods) or of the first argument (functions)
 *  - "Show" / "Ord" / "Any": any type with that trait / any type at all
 */
export type ParamSpec = Type | "Self" | "Show" | "Ord" | "Any";
export type RetSpec = Type | "Self";

export interface BuiltinEmitCx {
  /** pruned type of the receiver, or of the first argument */
  recv: Type;
  /** pruned types of all arguments, receiver first */
  argTypes: Type[];
  /** C string literal "file:line" of the call */
  loc: string;
  /** source text of the first argument (for `dbg`) as a C string literal */
  text: string;
  /** C expression of type ic_str holding the `Show` text of `expr` (may emit statements) */
  show(type: Type, expr: string): string;
  /** C expression comparing two values of `type`: negative, zero or positive */
  cmp(type: Type, a: string, b: string): string;
  /** deep copy of a value */
  clone(type: Type, expr: string): string;
}

export interface BuiltinDef {
  /** unique id: "println", "str.len", "int.abs" */
  id: string;
  name: string;
  /** receiver mode for methods, null for functions */
  self: ParamMode | null;
  /** parameters after the receiver */
  params: { mode: ParamMode; type: ParamSpec }[];
  ret: RetSpec;
  /**
   * What evaluating the call can do, for evaluation ordering in the emitter:
   * "pure" (reads only), "panic" (may panic, no writes), "effect" (anything else).
   */
  effect: "pure" | "panic" | "effect";
  /** the C template uses an argument more than once: the emitter passes plain names/literals */
  atoms: boolean;
  c: (args: string[], cx: BuiltinEmitCx) => string;
}

export type TypeKey = "int" | "float" | "bool" | "char" | "str" | "any";

export const BUILTIN_FNS = new Map<string, BuiltinDef>();
export const BUILTIN_METHODS = new Map<TypeKey, Map<string, BuiltinDef>>();

type Emit = BuiltinDef["c"];
type Spec = ParamSpec | { inout: ParamSpec } | { own: ParamSpec };

function params(specs: Spec[]): BuiltinDef["params"] {
  return specs.map((s) => {
    if (typeof s === "object" && "inout" in s) return { mode: "inout" as const, type: s.inout };
    if (typeof s === "object" && "own" in s) return { mode: "own" as const, type: s.own };
    return { mode: "read" as const, type: s as ParamSpec };
  });
}

function fn(name: string, ps: Spec[], ret: RetSpec, effect: BuiltinDef["effect"], c: Emit, atoms = false): void {
  BUILTIN_FNS.set(name, { id: name, name, self: null, params: params(ps), ret, effect, atoms, c });
}

function method(
  key: TypeKey,
  name: string,
  self: ParamMode,
  ps: Spec[],
  ret: RetSpec,
  effect: BuiltinDef["effect"],
  c: Emit,
  atoms = false,
): void {
  let table = BUILTIN_METHODS.get(key);
  if (!table) BUILTIN_METHODS.set(key, (table = new Map()));
  table.set(name, { id: `${key}.${name}`, name, self, params: params(ps), ret, effect, atoms, c });
}

/** Runtime function suffix of a numeric type: `i64`, `u8`, `f32`. */
function sfx(t: Type): string {
  return (t as IntType | FloatType).name;
}

// ---------------------------------------------------------------- prelude functions
// Capability checking (`uses Console`) for print/println/eprintln arrives with §9.

fn("print", ["Show"], UNIT, "effect", (a, cx) => `ic_print(${cx.show(cx.argTypes[0]!, a[0]!)})`);
fn("println", ["Show"], UNIT, "effect", (a, cx) => `ic_println(${cx.show(cx.argTypes[0]!, a[0]!)})`);
fn("eprintln", ["Show"], UNIT, "effect", (a, cx) => `ic_eprintln(${cx.show(cx.argTypes[0]!, a[0]!)})`);
fn("dbg", ["Show"], UNIT, "effect", (a, cx) => `ic_dbg(${cx.loc}, ${cx.text}, ${cx.show(cx.argTypes[0]!, a[0]!)})`);
fn("panic", [STR], NEVER, "effect", (a, cx) => `ic_panic_str(${a[0]}, ${cx.loc})`);
fn("unreachable", [], NEVER, "effect", (_a, cx) => `ic_panic("entered unreachable code", ${cx.loc})`);
fn("min", ["Ord", "Self"], "Self", "pure", (a, cx) => `(${cx.cmp(cx.recv, a[1]!, a[0]!)} < 0 ? ${a[1]} : ${a[0]})`, true);
fn("max", ["Ord", "Self"], "Self", "pure", (a, cx) => `(${cx.cmp(cx.recv, a[1]!, a[0]!)} > 0 ? ${a[1]} : ${a[0]})`, true);

// ---------------------------------------------------------------- every type

// `show` yields a new owned string, so showing a `str` copies it
method("any", "show", "read", [], STR, "pure", (a, cx) =>
  cx.recv.k === "str" ? `ic_str_clone(${a[0]})` : cx.show(cx.recv, a[0]!));
method("any", "clone", "read", [], "Self", "pure", (a, cx) => cx.clone(cx.recv, a[0]!));

// ---------------------------------------------------------------- integers

method("int", "abs", "read", [], "Self", "panic", (a, cx) => `ic_abs_${sfx(cx.recv)}(${a[0]}, ${cx.loc})`);
method("int", "pow", "read", [U32], "Self", "panic", (a, cx) => `ic_pow_${sfx(cx.recv)}(${a[0]}, ${a[1]}, ${cx.loc})`);
method("int", "min", "read", ["Self"], "Self", "pure", (a, cx) => `ic_min_${sfx(cx.recv)}(${a[0]}, ${a[1]})`);
method("int", "max", "read", ["Self"], "Self", "pure", (a, cx) => `ic_max_${sfx(cx.recv)}(${a[0]}, ${a[1]})`);
method("int", "clamp", "read", ["Self", "Self"], "Self", "panic", (a, cx) =>
  `ic_clamp_${sfx(cx.recv)}(${a[0]}, ${a[1]}, ${a[2]}, ${cx.loc})`);

// ---------------------------------------------------------------- floats

const fm = (t: Type, name: string): string => ((t as FloatType).bits === 32 ? name + "f" : name);
method("float", "abs", "read", [], "Self", "pure", (a, cx) => `${fm(cx.recv, "fabs")}(${a[0]})`);
method("float", "pow", "read", ["Self"], "Self", "pure", (a, cx) => `${fm(cx.recv, "pow")}(${a[0]}, ${a[1]})`);
method("float", "min", "read", ["Self"], "Self", "pure", (a, cx) => `${fm(cx.recv, "fmin")}(${a[0]}, ${a[1]})`);
method("float", "max", "read", ["Self"], "Self", "pure", (a, cx) => `${fm(cx.recv, "fmax")}(${a[0]}, ${a[1]})`);
method("float", "clamp", "read", ["Self", "Self"], "Self", "panic", (a, cx) =>
  `ic_clamp_${sfx(cx.recv)}(${a[0]}, ${a[1]}, ${a[2]}, ${cx.loc})`);
for (const [name, cname] of [
  ["sqrt", "sqrt"], ["floor", "floor"], ["ceil", "ceil"], ["round", "round"], ["trunc", "trunc"],
  ["sin", "sin"], ["cos", "cos"], ["tan", "tan"], ["ln", "log"], ["exp", "exp"],
] as const) {
  method("float", name, "read", [], "Self", "pure", (a, cx) => `${fm(cx.recv, cname)}(${a[0]})`);
}
method("float", "is_nan", "read", [], BOOL, "pure", (a) => `(isnan(${a[0]}) != 0)`);

// ---------------------------------------------------------------- str

method("str", "len", "read", [], U64, "pure", (a) => `(${a[0]}).len`);
method("str", "is_empty", "read", [], BOOL, "pure", (a) => `((${a[0]}).len == 0)`);
method("str", "contains", "read", [STR], BOOL, "pure", (a) => `ic_str_contains(${a[0]}, ${a[1]})`);
method("str", "starts_with", "read", [STR], BOOL, "pure", (a) => `ic_str_starts_with(${a[0]}, ${a[1]})`);
method("str", "ends_with", "read", [STR], BOOL, "pure", (a) => `ic_str_ends_with(${a[0]}, ${a[1]})`);
method("str", "trim", "read", [], STR, "pure", (a) => `ic_str_trim(${a[0]})`);
method("str", "to_upper", "read", [], STR, "pure", (a) => `ic_str_to_upper(${a[0]})`);
method("str", "to_lower", "read", [], STR, "pure", (a) => `ic_str_to_lower(${a[0]})`);
method("str", "repeat", "read", [U64], STR, "panic", (a, cx) => `ic_str_repeat(${a[0]}, ${a[1]}, ${cx.loc})`);
method("str", "replace", "read", [STR, STR], STR, "pure", (a) => `ic_str_replace(${a[0]}, ${a[1]}, ${a[2]})`);
method("str", "slice", "read", [U64, U64], STR, "panic", (a, cx) => `ic_str_slice(${a[0]}, ${a[1]}, ${a[2]}, ${cx.loc})`);
method("str", "byte", "read", [U64], U8, "panic", (a, cx) => `ic_str_byte(${a[0]}, ${a[1]}, ${cx.loc})`);
method("str", "push", "inout", [STR], UNIT, "effect", (a) => `ic_str_push(${a[0]}, ${a[1]})`);
method("str", "push_char", "inout", [CHAR], UNIT, "effect", (a) => `ic_str_push_char(${a[0]}, ${a[1]})`);
method("str", "clear", "inout", [], UNIT, "effect", (a) => `ic_str_clear(${a[0]})`);

/** Which method table applies to a (pruned) type. */
export function typeKeyOf(t: Type): TypeKey | null {
  switch (t.k) {
    case "int":
    case "float":
    case "bool":
    case "char":
    case "str":
      return t.k;
    default:
      return null;
  }
}

export function findBuiltinMethod(t: Type, name: string): BuiltinDef | null {
  const key = typeKeyOf(t);
  if (key !== null) {
    const d = BUILTIN_METHODS.get(key)?.get(name);
    if (d) return d;
  }
  return BUILTIN_METHODS.get("any")!.get(name) ?? null;
}

/** Names of the methods available on a type, for "did you mean" notes. */
export function builtinMethodNames(t: Type): string[] {
  const key = typeKeyOf(t);
  return [...(key ? BUILTIN_METHODS.get(key)?.keys() ?? [] : []), ...BUILTIN_METHODS.get("any")!.keys()];
}
