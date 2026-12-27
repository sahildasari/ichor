// Registry of built-in functions and methods (prelude functions, methods of primitive types).
//
// To add one: add a `def(...)` line to the right table below and, if it needs runtime support,
// a C function in runtime/ic_rt.{h,c}. The checker (check_call.ts) type-checks calls from the
// `params`/`ret` specs; the emitter (emit_expr.ts) evaluates the arguments in order and calls
// `c(args, cx)` to get the C expression. Nothing else needs to change.

import type { ParamMode } from "./ast.ts";
import type { Type, IntType, FloatType, Lang, BuiltinTrait } from "./types.ts";
import { STR, BOOL, U64, U8, U32, I32, I64, NEVER, UNIT, CHAR, HASHER, listOf, optionOf } from "./types.ts";

/** A type computed from the receiver type (or, for a static function, the type it is called on). */
export type SpecFn = (self: Type, lang: Lang) => Type;

/**
 * A parameter type: a concrete type, or
 *  - "Self": the type of the receiver (methods) or of the first argument (functions)
 *  - "Show" / "Ord" / "Any": any type with that trait / any type at all
 *  - a function of the receiver type: the element type of a list, the key type of a map, ...
 */
export type ParamSpec = Type | "Self" | "Show" | "Ord" | "Any" | SpecFn;
export type RetSpec = Type | "Self" | SpecFn;

export interface BuiltinEmitCx {
  /** pruned type of the receiver, or of the first argument */
  recv: Type;
  /** pruned types of all arguments, receiver first */
  argTypes: Type[];
  /** pruned type of the call's result */
  ret: Type;
  /** explicit type arguments of the call (only the compiler-made `__fits` has any) */
  typeArgs: Type[];
  /** C string literal "file:line" of the call */
  loc: string;
  /** source text of the first argument (for `dbg`) as a C string literal */
  text: string;
  /** C expression of type ic_str holding the `Show` text of `expr` (may emit statements) */
  show(type: Type, expr: string): string;
  /** C expression comparing two values of `type`: negative, zero or positive */
  cmp(type: Type, a: string, b: string): string;
  /** declares an uninitialised C local of `type` that is not tracked as an owner; returns its name */
  scratch(type: Type): string;
  /** C expression of type bool: are two values of `type` equal */
  eq(type: Type, a: string, b: string): string;
  /** deep copy of a value */
  clone(type: Type, expr: string): string;
  /** C statement-expression feeding a value to the `ic_hasher` at pointer `h` */
  hash(type: Type, h: string, expr: string): string;
  /** the C type of an Ichor type */
  ctype(type: Type): string;
  /** stores a value in a new named C local that does not own it (so its address can be taken); returns the name */
  tmp(type: Type, expr: string): string;
  /** names of the generated key functions of a `Map`/`Set` key type: hash, equality */
  key(type: Type): { hash: string; eq: string };
  /** C for making a map and for looking up `*kp` in one (emit_derive.ts); `vt` is null for a set */
  maps: {
    mapNew(kt: Type, vt: Type | null): string;
    mapFind(kt: Type, vt: Type | null, map: string, kp: string): string;
    mapLocate(kt: Type, vt: Type | null, map: string, kp: string, pos: string): string;
    mapEntry(kt: Type, vt: Type | null, map: string, kp: string, found: string): string;
  };
  /** name of a generated `int f(const void *, const void *)` comparing two values of `type` */
  sortFn(type: Type): string;
  /** `Some(expr)` / `None` of the option type `opt` */
  /** name of a `void f(void *elem)` that destroys one value of `type` in place, or "0" if it owns nothing */
  drop(type: Type): string;
  /** name of a `void f(void *dst, const void *src)` that makes a deep copy at `dst`, or "0" if copying the bytes does */
  cloneFn(type: Type): string;
  /** name of the `ic_map_drop_fn` that destroys one entry of the `Map`/`Set` type, or "0" */
  mapDrop(type: Type): string;
  some(opt: Type, expr: string): string;
  none(opt: Type): string;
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
  /** host capability the caller must hold (SPEC.md §9), e.g. "Console" for `println` */
  uses?: string;
  /** usable only inside std/prelude.ic (building blocks of methods written there) */
  hidden?: boolean;
  /** traits the call needs, given the receiver type: `sort` needs `Ord` elements */
  needs?: (self: Type) => [Type, BuiltinTrait][];
  /** a further condition on the receiver type; returns the complaint, or null if it is fine */
  check?: (self: Type) => string | null;
  c: (args: string[], cx: BuiltinEmitCx) => string;
}

export type TypeKey = "int" | "float" | "bool" | "char" | "str" | "any" | "List" | "Map" | "Set" | "Box" | "Hasher" | "Channel" | "Mutex" | "Atomic";

export const BUILTIN_FNS = new Map<string, BuiltinDef>();
export const BUILTIN_METHODS = new Map<TypeKey, Map<string, BuiltinDef>>();
/** Static functions of built-in types: `List.new()`, `Box.new(v)`, `str.from_chars(cs)`. */
export const BUILTIN_STATICS = new Map<TypeKey, Map<string, BuiltinDef>>();
/** The host interfaces of SPEC.md §9; `main` uses all of them implicitly. */
export const HOST_CAPS: ReadonlySet<string> = new Set(["Console", "Fs", "Clock", "Env", "Random", "Net"]);
/** The real implementations of host interface methods, by "Interface.method" (see `host` below). */
export const HOST_METHODS = new Map<string, BuiltinDef>();
/** Host interface methods that exist in the spec but are not implemented yet, with what they wait for. */
type Emit = BuiltinDef["c"];
export type Spec = ParamSpec | { inout: ParamSpec } | { own: ParamSpec };
type Extra = Partial<Pick<BuiltinDef, "hidden" | "needs" | "check">>;

function isModeSpec(s: Spec): s is { inout: ParamSpec } | { own: ParamSpec } {
  return typeof s === "object" && ("inout" in s || "own" in s);
}

function params(specs: Spec[]): BuiltinDef["params"] {
  return specs.map((s) => {
    if (isModeSpec(s)) {
      return "inout" in s ? { mode: "inout" as const, type: s.inout } : { mode: "own" as const, type: s.own };
    }
    return { mode: "read" as const, type: s };
  });
}

function fn(name: string, ps: Spec[], ret: RetSpec, effect: BuiltinDef["effect"], c: Emit, atoms = false, uses?: string): void {
  BUILTIN_FNS.set(name, { id: name, name, self: null, params: params(ps), ret, effect, atoms, uses, c });
}

/**
 * The real implementation of a host interface method, as a function only std/prelude.ic can
 * call: `host("Clock", "now_ms", ..)` is `__clock_now_ms()`. The prelude's `HostClock` etc.
 * implement the host interfaces with these; user code reaches them through the handler in scope.
 */
function host(iface: string, name: string, ps: Spec[], ret: RetSpec, c: Emit): void {
  const id = `__${iface.toLowerCase()}_${name}`;
  const def: BuiltinDef = { id, name: id, self: null, params: params(ps), ret, effect: "effect", atoms: false, hidden: true, c };
  HOST_METHODS.set(`${iface}.${name}`, def);
  BUILTIN_FNS.set(id, def);
}

/** A method of a built-in type. With `atoms` the C template may mention an argument twice. */
export function method(
  key: TypeKey,
  name: string,
  self: ParamMode,
  ps: Spec[],
  ret: RetSpec,
  effect: BuiltinDef["effect"],
  c: Emit,
  atoms = false,
  extra: Extra = {},
): void {
  let table = BUILTIN_METHODS.get(key);
  if (!table) BUILTIN_METHODS.set(key, (table = new Map()));
  table.set(name, { id: `${key}.${name}`, name, self, params: params(ps), ret, effect, atoms, c, ...extra });
}

/** A static function of a built-in type: `List.new()`. "Self" is the type it is called on. */
export function stat(
  key: TypeKey,
  name: string,
  ps: Spec[],
  ret: RetSpec,
  effect: BuiltinDef["effect"],
  c: Emit,
  atoms = false,
  extra: Extra = {},
): void {
  let table = BUILTIN_STATICS.get(key);
  if (!table) BUILTIN_STATICS.set(key, (table = new Map()));
  table.set(name, { id: `${key}.${name}`, name: `${key}.${name}`, self: null, params: params(ps), ret, effect, atoms, c, ...extra });
}

/** Spec methods of built-in types that are not implemented yet, by "<type key>.<name>", with what they wait for. */
export const FUTURE_METHODS: Record<string, string> = {
  "List.enumerate": "`enumerate()` outside the header of a `for` loop",
};

/** Runtime function suffix of a numeric type: `i64`, `u8`, `f32`. */
function sfx(t: Type): string {
  return t.k === "char" ? "char" : (t as IntType | FloatType).name;
}

// ---------------------------------------------------------------- prelude functions
// print/println/eprintln are shorthands for the `Console` methods and need `uses Console`.

fn("print", ["Show"], UNIT, "effect", (a, cx) => `ic_print(${cx.show(cx.argTypes[0]!, a[0]!)})`, false, "Console");
fn("println", ["Show"], UNIT, "effect", (a, cx) => `ic_println(${cx.show(cx.argTypes[0]!, a[0]!)})`, false, "Console");
fn("eprintln", ["Show"], UNIT, "effect", (a, cx) => `ic_eprintln(${cx.show(cx.argTypes[0]!, a[0]!)})`, false, "Console");
// swap(&a, &b) and replace(&place, v) -> old value (SPEC.md §6); `take` waits for `Default`
fn("swap", [{ inout: "Any" }, { inout: "Self" }], UNIT, "effect", (a) => `ic_swap(${a[0]}, ${a[1]}, sizeof *(${a[0]}))`, true);
fn("replace", [{ inout: "Any" }, { own: "Self" }], "Self", "effect", (a, cx) => {
  const old = cx.scratch(cx.recv);
  return `(${old} = *(${a[0]}), *(${a[0]}) = ${a[1]}, ${old})`;
}, true);
fn("exit", [I32], NEVER, "effect", (a) => `ic_exit(${a[0]})`, false, "Env");
fn("dbg", ["Show"], UNIT, "effect", (a, cx) => `ic_dbg(${cx.loc}, ${cx.text}, ${cx.show(cx.argTypes[0]!, a[0]!)})`);
fn("panic", [STR], NEVER, "effect", (a, cx) => `ic_panic_str(${a[0]}, ${cx.loc})`);
fn("unreachable", [], NEVER, "effect", (_a, cx) => `ic_panic("entered unreachable code", ${cx.loc})`);
// the next integer, for `Range` in std/prelude.ic (the caller knows it does not overflow)
fn("__succ", ["Any"], "Self", "pure", (a, cx) => `((${cx.ctype(cx.recv)})(${a[0]} + 1))`);
BUILTIN_FNS.get("__succ")!.hidden = true;
// `min`, `max` and `take` are written in Ichor: see std/prelude.ic

/**
 * Compiler-made test behind `T.try(x)`: is the argument exactly representable in the type
 * argument? Not reachable by name.
 */
export const FITS: BuiltinDef = {
  id: "__fits",
  name: "try",
  self: null,
  params: [{ mode: "read", type: "Any" }],
  ret: BOOL,
  effect: "pure",
  atoms: false,
  c: (a, cx) => {
    const src = cx.argTypes[0]!;
    const from = src.k === "float" ? "f" : (src as IntType).signed ? "i" : "u";
    const cast = from === "f" ? "double" : from === "i" ? "int64_t" : "uint64_t";
    return `ic_fits_${sfx(cx.typeArgs[0]!)}_${from}((${cast})${a[0]})`;
  },
};

// ---------------------------------------------------------------- every type

// `show` yields a new owned string, so showing a `str` copies it
method("any", "show", "read", [], STR, "pure", (a, cx) =>
  cx.recv.k === "str" ? `ic_str_clone(${a[0]})` : cx.show(cx.recv, a[0]!), false, { needs: (t) => [[t, "Show"]] });
// (not for function values, SPEC.md §6; a struct that holds one still copies its environment)
method("any", "clone", "read", [], "Self", "pure", (a, cx) => cx.clone(cx.recv, a[0]!), false, {
  check: (t) => (t.k === "fn" ? "`clone` works on data values" : null),
});
// the method behind `==` (trait `Eq`)
method("any", "eq", "read", ["Self"], BOOL, "pure", (a, cx) => cx.eq(cx.recv, a[0]!, a[1]!), true, {
  needs: (t) => [[t, "Eq"]],
});
// the method behind `<` (trait `Ord`): the three variants of `Ordering` are numbered 0, 1, 2
method("any", "cmp", "read", ["Self"], (_t, lang) => (lang.ordering ? { k: "enum", decl: lang.ordering, args: [] } : UNIT), "pure",
  (a, cx) => {
    const k = cx.recv.k;
    const tag = k === "int" || k === "char" || k === "bool" ? `IC_ORDER(${a[0]}, ${a[1]})` : `ic_order(${cx.cmp(cx.recv, a[0]!, a[1]!)})`;
    return `((${cx.ctype(cx.ret)}){.tag = ${tag}})`;
  }, true, {
    needs: (t) => [[t, "Ord"]],
  });
// trait `Hash`: feeds the value to a hasher
method("any", "hash", "read", [{ inout: HASHER }], UNIT, "effect", (a, cx) => cx.hash(cx.recv, a[1]!, a[0]!), true, {
  needs: (t) => [[t, "Hash"]],
});

// ---------------------------------------------------------------- Hasher (SipHash, keyed per process)

stat("Hasher", "new", [], HASHER, "pure", (_a, cx) => {
  const h = cx.scratch(HASHER);
  return `(ic_hasher_init(&${h}), ${h})`;
});
method("Hasher", "finish", "read", [], U64, "pure", (a, cx) => `ic_hasher_finish(&${cx.tmp(HASHER, a[0]!)})`);
method("Hasher", "write_u64", "inout", [U64], UNIT, "effect", (a) => `ic_hasher_write_u64(${a[0]}, ${a[1]})`);

// ---------------------------------------------------------------- host interfaces (SPEC.md §9)

host("Console", "print", [STR], UNIT, (a) => `ic_print(${a[0]})`);
host("Console", "println", [STR], UNIT, (a) => `ic_println(${a[0]})`);
host("Console", "eprintln", [STR], UNIT, (a) => `ic_eprintln(${a[0]})`);
host("Clock", "now_ms", [], U64, () => `ic_clock_now_ms()`);
host("Clock", "sleep", [U64], UNIT, (a) => `ic_conc_sleep(${a[0]})`);
host("Random", "next_u64", [], U64, () => `ic_random_u64()`);
const optStr: SpecFn = (_t, lang) => optionOf(lang, STR);
host("Console", "read_line", [], optStr, (_a, cx) => {
  const line = cx.scratch(STR);
  return `(ic_read_line(&${line}) ? ${cx.some(cx.ret, line)} : ${cx.none(cx.ret)})`;
});
host("Env", "args", [], listOf(STR), () => `ic_env_args()`);
host("Env", "get", [STR], optStr, (a, cx) => {
  const v = cx.scratch(STR);
  return `(ic_env_get(${a[0]}, &${v}) ? ${cx.some(cx.ret, v)} : ${cx.none(cx.ret)})`;
});
host("Fs", "exists", [STR], BOOL, (a) => `ic_fs_exists(${a[0]})`);
host("Fs", "is_dir", [STR], BOOL, (a) => `ic_fs_is_dir(${a[0]})`);
host("Fs", "is_link", [STR], BOOL, (a) => `ic_fs_is_link(${a[0]})`);
// the fallible ones report failure through their result and put the reason in the last argument
host("Fs", "read", [STR, { inout: STR }], optStr, (a, cx) => {
  const v = cx.scratch(STR);
  return `(ic_fs_read(${a[0]}, &${v}, ${a[1]}) ? ${cx.some(cx.ret, v)} : ${cx.none(cx.ret)})`;
});
host("Fs", "write", [STR, STR, { inout: STR }], BOOL, (a) => `ic_fs_write(${a[0]}, ${a[1]}, false, ${a[2]})`);
host("Fs", "append", [STR, STR, { inout: STR }], BOOL, (a) => `ic_fs_write(${a[0]}, ${a[1]}, true, ${a[2]})`);
host("Fs", "remove", [STR, { inout: STR }], BOOL, (a) => `ic_fs_remove(${a[0]}, ${a[1]})`);
host("Fs", "list", [STR, { inout: STR }], (_t, lang) => optionOf(lang, listOf(STR)), (a, cx) => {
  const v = cx.scratch(listOf(STR));
  return `(ic_fs_list(${a[0]}, &${v}, ${a[1]}) ? ${cx.some(cx.ret, v)} : ${cx.none(cx.ret)})`;
});
// url, method, headers (name, value, ..), body, time limit; the response is its headers and then its body
host("Net", "send", [STR, STR, listOf(STR), STR, U64, { inout: I64 }, { inout: STR }], (_t, lang) => optionOf(lang, listOf(STR)), (a, cx) => {
  const v = cx.scratch(listOf(STR));
  return `(ic_net_send(${a.slice(0, 5).join(", ")}, ${a[5]}, &${v}, ${a[6]}) ? ${cx.some(cx.ret, v)} : ${cx.none(cx.ret)})`;
});

/**
 * Compiler-made built-in behind `T.parse(s)` (std/prelude.ic `__parse_num`): the text as a
 * number of the type argument, or `None`. Not reachable by name.
 */
export const PARSE: BuiltinDef = {
  id: "__parse",
  name: "parse",
  self: null,
  params: [{ mode: "read", type: STR }],
  ret: UNIT, // the checker gives the node its type: `Option<T>`
  effect: "pure",
  atoms: false,
  c: (a, cx) => {
    const t = cx.typeArgs[0]!;
    const v = cx.scratch(t);
    return `(ic_parse_${sfx(t)}(${a[0]}, &${v}) ? ${cx.some(cx.ret, v)} : ${cx.none(cx.ret)})`;
  },
};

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
method("str", "chars", "read", [], listOf(CHAR), "pure", (a) => `ic_str_chars(${a[0]})`);
method("str", "bytes", "read", [], listOf(U8), "pure", (a) => `ic_str_bytes(${a[0]})`);
method("str", "split", "read", [STR], listOf(STR), "pure", (a) => `ic_str_split(${a[0]}, ${a[1]})`);
method("str", "lines", "read", [], listOf(STR), "pure", (a) => `ic_str_lines(${a[0]})`);
method("str", "find", "read", [STR], (_t, lang) => optionOf(lang, U64), "pure", (a, cx) => {
  const i = cx.scratch(U64);
  return `(ic_str_find(${a[0]}, ${a[1]}, &${i}) ? ${cx.some(cx.ret, i)} : ${cx.none(cx.ret)})`;
});
stat("str", "from_chars", [listOf(CHAR)], STR, "pure", (a) => `ic_str_from_chars(${a[0]})`);
// the building block of `str.from_utf8` (std/prelude.ic): `None` if the bytes are not valid UTF-8
stat("str", "__from_utf8", [listOf(U8)], optStr, "pure", (a, cx) => {
  const v = cx.scratch(STR);
  return `(ic_str_from_utf8(${a[0]}, &${v}) ? ${cx.some(cx.ret, v)} : ${cx.none(cx.ret)})`;
});

/** Which method table applies to a (pruned) type. */
export function typeKeyOf(t: Type): TypeKey | null {
  switch (t.k) {
    case "int":
    case "float":
    case "bool":
    case "char":
    case "str":
      return t.k;
    case "app":
      return t.name;
    case "hasher":
      return "Hasher";
    default:
      return null;
  }
}

/** A method of the type's own table (not the ones every type has). */
export function findOwnMethod(t: Type, name: string): BuiltinDef | null {
  const key = typeKeyOf(t);
  return key !== null ? BUILTIN_METHODS.get(key)?.get(name) ?? null : null;
}

export function findAnyMethod(name: string): BuiltinDef | null {
  return BUILTIN_METHODS.get("any")!.get(name) ?? null;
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
