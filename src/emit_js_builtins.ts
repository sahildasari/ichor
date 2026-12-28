// The JavaScript backend: the built-in functions and methods. See emit_js.ts; for C their code is
// in the tables of builtins*.ts, which this one has to agree with, id by id.

import { ice } from "./diag.ts";
import type { TExpr } from "./tast.ts";
import type { Type } from "./types.ts";
import { prune } from "./types.ts";
import { show, eq, cmp, hash, cloneFn, newMap } from "./emit_js_data.ts";
import { emitExpr, emitPlace, jsMin, jsMax } from "./emit_js_expr.ts";
import type { Fn, Place } from "./emit_js.ts";
import { isDirect, jsStr, operandsOf, Unsupported } from "./emit_js.ts";

type Builtin = Extract<TExpr, { kind: "Builtin" }>;

interface Cx {
  f: Fn;
  e: Builtin;
  /** the arguments, the receiver first; of an `inout` one that is changed in place, the object */
  a: string[];
  /** type of the first argument */
  t: Type;
  loc: string;
  /** the type arguments of the result, for `List.new()` and the like */
  made: Type[];
}
type Make = (a: string[], cx: Cx) => string;

const intType = (t0: Type): Extract<Type, { k: "int" }> => {
  const t = prune(t0);
  return t.k === "int" ? t : ice("not an integer type");
};
const isF32 = (t: Type): boolean => {
  const p = prune(t);
  return p.k === "float" && p.bits === 32;
};
const some = (v: string): string => `$opt(${v})`;
const waits = (make: Make): Make => (a, cx) => {
  cx.f.waits();
  return `(yield* ${make(a, cx)})`;
};
const math = (fn: string): Make => (a, cx) => (isF32(cx.t) ? `Math.fround(${fn}(${a.join(", ")}))` : `${fn}(${a.join(", ")})`);

const TABLE: Record<string, Make> = {
  print: (a, cx) => `$print(${show(cx.f.g, cx.t, a[0]!)})`,
  println: (a, cx) => `$print(${show(cx.f.g, cx.t, a[0]!)} + "\\n")`,
  eprintln: (a, cx) => `$eprint(${show(cx.f.g, cx.t, a[0]!)} + "\\n")`,
  dbg: (a, cx) => `$eprint("[" + ${cx.loc} + "] " + ${jsStr(cx.e.text)} + " = " + ${show(cx.f.g, cx.t, a[0]!)} + "\\n")`,
  panic: (a, cx) => `$panic(${a[0]}, ${cx.loc})`,
  unreachable: (_a, cx) => `$panic("entered unreachable code", ${cx.loc})`,
  exit: (a) => `$exit(${a[0]})`,
  __succ: (a) => `$inc(${a[0]})`,
  cancelled: waits(() => "$cancelled()"),
  __fits: (a, cx) => {
    const to = prune(cx.e.typeArgs[0]!);
    if (to.k === "float") return `$fits_float(${a[0]}, ${to.bits})`;
    if (to.k === "char") return `$fits_char(${a[0]})`;
    const t = intType(to);
    return `$fits_${prune(cx.t).k === "float" ? "f" : "i"}(${a[0]}, ${jsMin(t)}, ${jsMax(t)})`;
  },
  __parse: (a, cx) => {
    const to = prune(cx.e.typeArgs[0]!);
    if (to.k === "float") return some(`$parse_float(${a[0]}, ${to.bits})`);
    const t = intType(to);
    return some(`$parse_int(${a[0]}, ${jsMin(t)}, ${jsMax(t)})`);
  },

  __console_print: (a) => `$print(${a[0]})`,
  __console_println: (a) => `$print(${a[0]} + "\\n")`,
  __console_eprintln: (a) => `$eprint(${a[0]} + "\\n")`,
  __console_read_line: waits(() => "$read_line()"),
  __clock_now_ms: () => "Date.now()",
  __clock_sleep: waits((a) => `$sleep(${a[0]})`),
  __random_next_u64: () => "$random_u64()",
  __env_args: () => "$env_args()",
  __env_get: (a) => `$env_get(${a[0]})`,
  __fs_exists: (a) => `$exists(${a[0]})`,
  __fs_is_dir: (a) => `$is_dir(${a[0]})`,
  __fs_is_link: (a) => `(${a[0]}, false)`,
  __fs_read: (a) => `$fs_read(${a.join(", ")})`,
  __fs_write: (a) => `$fs_write(${a[0]}, ${a[1]}, false, ${a[2]})`,
  __fs_append: (a) => `$fs_write(${a[0]}, ${a[1]}, true, ${a[2]})`,
  __fs_remove: (a) => `$fs_remove(${a.join(", ")})`,
  __fs_list: (a) => `$fs_list(${a.join(", ")})`,
  __net_send: (a) => `$net_send(${a[5]}, ${a[6]})`,

  "any.show": (a, cx) => show(cx.f.g, cx.t, a[0]!),
  "any.clone": (a, cx) => {
    const fn = cloneFn(cx.f.g, cx.t);
    return fn === "$same" ? a[0]! : `${fn}(${a[0]})`;
  },
  "any.eq": (a, cx) => eq(cx.f.g, cx.t, a[0]!, a[1]!),
  "any.cmp": (a, cx) => `$order(${cmp(cx.f.g, cx.t, a[0]!, a[1]!)})`,
  "any.hash": (a, cx) => `(${hash(cx.f.g, a[1]!, cx.t, a[0]!)})`,
  "Hasher.new": () => `{ s: "" }`,
  "Hasher.finish": (a) => `$finish(${a[0]})`,
  "Hasher.write_u64": (a) => `(${a[0]}.s += ${a[1]} + ";")`,

  "int.abs": (a, cx) => `$abs(${a[0]}, ${jsMax(intType(cx.t))}, ${cx.loc})`,
  "int.pow": (a, cx) => `$pow(${a[0]}, ${a[1]}, ${jsMin(intType(cx.t))}, ${jsMax(intType(cx.t))}, ${cx.loc})`,
  "int.min": (a) => `$min(${a.join(", ")})`,
  "int.max": (a) => `$max(${a.join(", ")})`,
  "int.clamp": (a, cx) => `$clamp(${a.join(", ")}, ${cx.loc})`,
  "float.abs": math("Math.abs"),
  "float.pow": math("$fpow"),
  "float.min": math("$fmin"),
  "float.max": math("$fmax"),
  "float.clamp": (a, cx) => `$clamp(${a.join(", ")}, ${cx.loc})`,
  "float.sqrt": math("Math.sqrt"),
  "float.floor": math("Math.floor"),
  "float.ceil": math("Math.ceil"),
  "float.round": math("$round"),
  "float.trunc": math("Math.trunc"),
  "float.sin": math("Math.sin"),
  "float.cos": math("Math.cos"),
  "float.tan": math("Math.tan"),
  "float.ln": math("Math.log"),
  "float.exp": math("Math.exp"),
  "float.is_nan": (a) => `Number.isNaN(${a[0]})`,

  "str.len": (a) => `${a[0]}.length`,
  "str.is_empty": (a) => `(${a[0]} === "")`,
  "str.contains": (a) => `${a[0]}.includes(${a[1]})`,
  "str.starts_with": (a) => `${a[0]}.startsWith(${a[1]})`,
  "str.ends_with": (a) => `${a[0]}.endsWith(${a[1]})`,
  "str.trim": (a) => `$trim(${a[0]})`,
  "str.to_upper": (a) => `$upper(${a[0]})`,
  "str.to_lower": (a) => `$lower(${a[0]})`,
  "str.repeat": (a, cx) => `$repeat(${a.join(", ")}, ${cx.loc})`,
  "str.replace": (a) => `$replace(${a.join(", ")})`,
  "str.slice": (a, cx) => `$slice(${a.join(", ")}, ${cx.loc})`,
  "str.byte": (a, cx) => `$byte(${a.join(", ")}, ${cx.loc})`,
  "str.chars": (a) => `$chars(${a[0]})`,
  "str.bytes": (a) => `$bytes(${a[0]})`,
  "str.split": (a) => `$split(${a.join(", ")})`,
  "str.lines": (a) => `$lines(${a[0]})`,
  "str.find": (a) => some(`$find(${a.join(", ")})`),
  "str.from_chars": (a) => `$from_chars(${a[0]})`,
  "str.__from_utf8": (a) => some(`$from_utf8(${a[0]})`),

  "List.new": () => "[]",
  "List.with_capacity": (a) => `(${a[0]}, [])`,
  "List.__filled": (a, cx) => `$filled(${a.join(", ")}, ${cloneFn(cx.f.g, cx.made[0]!)})`,
  "List.len": (a) => `${a[0]}.length`,
  "List.push": (a) => `$push(${a[0]}, ${a[1]})`,
  "List.insert": (a, cx) => `$insert(${a.join(", ")}, ${cx.loc})`,
  "List.remove": (a, cx) => `$remove(${a.join(", ")}, ${cx.loc})`,
  "List.clear": (a) => `(${a[0]}.length = 0)`,
  "List.truncate": (a) => `$truncate(${a.join(", ")})`,
  "List.swap": (a, cx) => `$swap_at(${a.join(", ")}, ${cx.loc})`,
  "List.extend": (a) => `$extend(${a.join(", ")})`,
  "List.reverse": (a) => `${a[0]}.reverse()`,
  "List.sort": (a, cx) => {
    const t = prune(cx.t);
    return `${a[0]}.sort((a, b) => ${cmp(cx.f.g, t.k === "app" ? t.args[0]! : ice("sort of something that is not a list"), "a", "b")})`;
  },
  "List.__copy_to": (a) => `$copy_to(${a.join(", ")})`,
  "List.__adopt": (a) => `$into_list(${a.join(", ")})`,
  "List.__move_down": (a) => `$move_down(${a.join(", ")})`,
  "List.join": (a, cx) => `$join(${a.join(", ")}, ${cx.loc})`,

  "Map.new": (_a, cx) => newMap(cx.f.g, cx.made[0]!),
  "Map.len": (a) => `${a[0]}.size`,
  "Map.has": (a) => `(${a[0]}.find(${a[1]}) !== 0)`,
  "Map.__find": (a) => `${a[0]}.find(${a[1]})`,
  "Map.clear": (a) => `${a[0]}.clear()`,
  "Map.__locate": (a) => `${a[0]}.find(${a[1]})`,
  "Map.__take": (a) => `$take(${a[0]}, ${a[1]})`,
  "Map.__slot": (a) => `${a[0]}.entry(${a[1]}, ${a[2]})`,
  "Set.new": (_a, cx) => newMap(cx.f.g, cx.made[0]!),
  "Set.len": (a) => `${a[0]}.size`,
  "Set.has": (a) => `(${a[0]}.find(${a[1]}) !== 0)`,
  "Set.insert": (a) => `${a[0]}.add(${a[1]})`,
  "Set.remove": (a) => `${a[0]}.delete(${a[1]})`,
  "Set.clear": (a) => `${a[0]}.clear()`,
  "Box.new": (a) => `{ v: ${a[0]} }`,

  "Channel.new": (a) => `$channel(${a[0]})`,
  "Channel.__send": waits((a) => `$send(${a.join(", ")})`),
  "Channel.__recv": waits((a) => `$recv(${a[0]})`),
  "Channel.__try_recv": waits((a) => `$try_recv(${a[0]})`),
  "Channel.close": (a) => `$close(${a[0]})`,
  "Mutex.new": (a) => `$mutex(${a[0]})`,
  "Mutex.__lock": waits((a) => `$lock(${a[0]})`),
  "Mutex.__unlock": (a) => `$unlock(${a[0]})`,
  "Atomic.new": (a) => `{ v: ${a[0]} }`,
  // a loop that waits for another task by reading must let it run
  "Atomic.load": waits((a) => `$load(${a[0]})`),
  "Atomic.store": (a) => `(${a[0]}.v = ${a[1]})`,
  "Atomic.add": (a) => `$atomic_add(${a.join(", ")})`,
};

/** Those that write to a place whose value never changes itself: a `str`, or anything at all. */
const ON_PLACES: Record<string, (f: Fn, e: Builtin, p: Place, rest: () => string[]) => string> = {
  "str.push": (f, _e, p, rest) => (f.line(`${p.set(`${p.get} + ${f.keep(rest()[0]!)}`)};`), "undefined"),
  "str.push_char": (f, _e, p, rest) => (f.line(`${p.set(`${p.get} + $ch(${f.keep(rest()[0]!)})`)};`), "undefined"),
  "str.clear": (f, _e, p) => (f.line(`${p.set(`""`)};`), "undefined"),
  swap: (f, e, p) => {
    const q = emitPlace(f, e.args[1]!.expr);
    const a = f.keep(p.take ?? p.get);
    const b = f.keep(q.take ?? q.get);
    f.line(`${p.set(b)};`);
    f.line(`${q.set(a)};`);
    return "undefined";
  },
  replace: (f, _e, p, rest) => {
    const v = f.keep(rest()[0]!);
    const old = f.fresh();
    f.line(`const ${old} = ${p.take ?? p.get};`);
    f.line(`${p.set(v)};`);
    return old;
  },
};

export function emitBuiltin(f: Fn, e: Builtin): string {
  const { id } = e.def;
  const onPlace = ON_PLACES[id];
  if (onPlace) {
    const rest = (): string[] => operandsOf(f, e.args.slice(1).map((a) => () => emitExpr(f, a.expr)));
    return onPlace(f, e, emitPlace(f, e.args[0]!.expr), rest);
  }
  const make = TABLE[id];
  if (!make) throw new Unsupported(`\`${e.def.name}\` does not work in the browser yet`, e.span);
  const args = id === "Map.__locate" ? e.args.slice(0, 2) : e.args;
  const a = operandsOf(f, args.map((x) => () => {
    if (x.mode !== "inout") return emitExpr(f, x.expr);
    const p = emitPlace(f, x.expr);
    return isDirect(x.expr.type) ? p.get : p.ref();
  }));
  const ret = prune(e.type);
  return make(a, { f, e, a, t: e.args[0]?.expr.type ?? ret, loc: f.loc(e.span), made: ret.k === "app" ? ret.args : [] });
}
