// The JavaScript backend: what the structural traits do with a value (`Show`, `Eq`, `Ord`, `Hash`,
// `Default`), and copies of it. See emit_js.ts; emit_derive.ts is the same for C.
//
// Every function here takes texts of expressions and returns one that uses each of them once.

import { ice } from "./diag.ts";
import type { Type, FnInfo, FieldInfo, StructType, EnumType, AppType } from "./types.ts";
import { prune, isCopy, fieldTypeIn, typeStr, makeSubst, substType } from "./types.ts";
import { handImpl, implMethodArgs } from "./traits.ts";
import { flattenErrs } from "./errsets.ts";
import { typeKey } from "./emit_types.ts";
import type { JsGen } from "./emit_js.ts";
import { jsStr } from "./emit_js.ts";

type Composite = StructType | EnumType | AppType | Extract<Type, { k: "tuple" }>;

/** The error types of an instance of a function. */
export function errsOfFn(fn: FnInfo, typeArgs: Type[]): Type[] {
  if (fn.errors.length === 0 || fn.generics.length === 0) return fn.errors;
  const s = makeSubst(fn.generics, typeArgs);
  return flattenErrs(fn.errors.map((t) => substType(t, s)));
}

/** A call of the hand-written method of a trait, or null if the impl is derived. */
function byHand(g: JsGen, t: Type, trait: string, method: string, args: string[]): string | null {
  if (t.k !== "struct" && t.k !== "enum") return null;
  if (t.decl.hand === undefined) return null;
  const m = handImpl(t, trait);
  const fn = m?.impl.methods.get(method);
  if (!m || !fn) return null;
  const own = implMethodArgs(m, []);
  const js = g.fnName(fn, own);
  const extra = g.extraArgs(fn, own, `"runtime"`, () => ice("a trait method that uses an interface"));
  return `${g.syncCallOf(js)}${js}(${[...args, ...extra].join(", ")}))`;
}

interface Member {
  label: string;
  access: string;
  type: Type;
}
const fieldsOf = (t: StructType | EnumType, fields: FieldInfo[]): Member[] =>
  fields.map((f) => ({ label: f.name, access: `._${f.name}`, type: fieldTypeIn(t, f) }));
function membersOf(t: Composite): Member[] {
  if (t.k === "tuple") return t.elems.map((type, i) => ({ label: String(i), access: `[${i}]`, type }));
  if (t.k === "struct") return fieldsOf(t, t.decl.fields);
  return ice("members of an enum or a collection");
}
/** The variants with fields, as cases of a `switch`. */
function cases(t: EnumType, make: (ms: Member[]) => string): string {
  return t.decl.variants.filter((v) => v.fields.length > 0).map((v) => `case ${v.index}: ${make(fieldsOf(t, v.fields))}`).join("\n");
}

// ---------------------------------------------------------------- Show

export function show(g: JsGen, t0: Type, v: string): string {
  const t = prune(t0);
  switch (t.k) {
    case "int":
    case "bool":
      return `String(${v})`;
    case "float":
      return `$show_f${t.bits}(${v})`;
    case "char":
      return `$ch(${v})`;
    case "str":
      return v;
    case "unit":
    case "never":
    case "error":
      return `(${v}, "()")`;
    case "struct":
    case "enum":
    case "tuple":
    case "app":
      return byHand(g, t, "Show", "show", [v]) ?? `${showFn(g, t)}(${v})`;
    default:
      return ice(`no Show for ${typeStr(t)}`);
  }
}

function showFn(g: JsGen, t: Composite): string {
  return g.helper(`show ${typeKey(t)}`, "show", (name) => {
    const fields = (label: string, shape: "unit" | "tuple" | "struct", ms: Member[]): string => {
      if (shape === "unit" || ms.length === 0) return jsStr(label);
      const each = ms.map((m) => (shape === "struct" ? `${jsStr(`${m.label}: `)} + ` : "") + show(g, m.type, `v${m.access}`));
      const [open, close] = shape === "tuple" ? ["(", ")"] : [" { ", " }"];
      return `${jsStr(label + open)} + ${each.join(` + ", " + `)} + ${jsStr(close)}`;
    };
    if (t.k === "app") {
      const one = show(g, t.args[0]!, t.name === "Box" ? "v.v" : t.name === "List" ? "e" : "e.k");
      if (t.name === "Box") return `const ${name} = (v) => ${one};`;
      if (t.name === "List") return `const ${name} = (v) => "[" + v.map((e) => ${one}).join(", ") + "]";`;
      const entry = t.name === "Map" ? `${one} + ": " + ${show(g, t.args[1]!, "e.v")}` : one;
      return `const ${name} = (v) => "{" + Array.from(v.entries(), (e) => ${entry}).join(", ") + "}";`;
    }
    if (t.k === "tuple") {
      const each = t.elems.map((e, i) => show(g, e, `v[${i}]`));
      return `const ${name} = (v) => "(" + ${each.join(` + ", " + `)} + "${t.elems.length === 1 ? ",)" : ")"}";`;
    }
    if (t.k === "struct") return `const ${name} = (v) => ${fields(t.decl.name, "struct", membersOf(t))};`;
    const arms = t.decl.variants.map((x) => `case ${x.index}: return ${fields(x.name, x.shape, fieldsOf(t, x.fields))};`);
    return `const ${name} = (v) => {\nswitch (v.t) {\n${arms.join("\n")}\n}\n};`;
  });
}

// ---------------------------------------------------------------- Eq

export function eq(g: JsGen, t0: Type, a: string, b: string): string {
  const t = prune(t0);
  switch (t.k) {
    case "int":
    case "float":
    case "bool":
    case "char":
    case "str":
      return `(${a} === ${b})`;
    case "unit":
    case "never":
    case "error":
      return `(${a}, ${b}, true)`;
    case "struct":
    case "enum":
    case "tuple":
    case "app":
      return byHand(g, t, "Eq", "eq", [a, b]) ?? `${eqFn(g, t)}(${a}, ${b})`;
    default:
      return ice(`no Eq for ${typeStr(t)}`);
  }
}

function eqFn(g: JsGen, t: Composite): string {
  return g.helper(`eq ${typeKey(t)}`, "eq", (name) => {
    const all = (ms: Member[]): string => ms.map((m) => eq(g, m.type, `a${m.access}`, `b${m.access}`)).join(" && ") || "true";
    if (t.k === "app") {
      if (t.name === "Box") return `const ${name} = (a, b) => ${eq(g, t.args[0]!, "a.v", "b.v")};`;
      if (t.name === "List") {
        return `const ${name} = (a, b) => {\nif (a.length !== b.length) return false;\nfor (let i = 0; i < a.length; i++) if (!${eq(g, t.args[0]!, "a[i]", "b[i]")}) return false;\nreturn true;\n};`;
      }
      const values = t.name === "Map" ? `(a, b) => ${eq(g, t.args[1]!, "a", "b")}` : "$yes";
      return `const ${name} = (a, b) => $eq_map(a, b, ${values});`;
    }
    if (t.k !== "enum") return `const ${name} = (a, b) => ${all(membersOf(t))};`;
    return `const ${name} = (a, b) => {\nif (a.t !== b.t) return false;\nswitch (a.t) {\n${cases(t, (ms) => `return ${all(ms)};`)}\n}\nreturn true;\n};`;
  });
}

// ---------------------------------------------------------------- Ord

/** Negative, 0 or positive. */
export function cmp(g: JsGen, t0: Type, a: string, b: string): string {
  const t = prune(t0);
  switch (t.k) {
    case "int":
    case "float":
    case "bool":
    case "char":
    case "str":
      return `$cmp(${a}, ${b})`;
    case "unit":
    case "never":
    case "error":
      return `(${a}, ${b}, 0)`;
    case "struct":
    case "enum":
    case "tuple":
    case "app": {
      // `cmp` returns an `Ordering`: Less = 0, Equal = 1, Greater = 2
      const own = byHand(g, t, "Ord", "cmp", [a, b]);
      return own !== null ? `(${own}.t - 1)` : `${cmpFn(g, t)}(${a}, ${b})`;
    }
    default:
      return ice(`no Ord for ${typeStr(t)}`);
  }
}

function cmpFn(g: JsGen, t: Composite): string {
  return g.helper(`cmp ${typeKey(t)}`, "cmp", (name) => {
    const seq = (ms: Member[]): string => ms.map((m) => cmp(g, m.type, `a${m.access}`, `b${m.access}`)).join(" || ") || "0";
    if (t.k === "app") {
      if (t.name === "Box") return `const ${name} = (a, b) => ${cmp(g, t.args[0]!, "a.v", "b.v")};`;
      if (t.name !== "List") return ice(`no Ord for ${typeStr(t)}`);
      return `const ${name} = (a, b) => {\nfor (let i = 0; i < a.length && i < b.length; i++) {\nconst c = ${cmp(g, t.args[0]!, "a[i]", "b[i]")};\nif (c !== 0) return c;\n}\nreturn a.length - b.length;\n};`;
    }
    if (t.k !== "enum") return `const ${name} = (a, b) => ${seq(membersOf(t))};`;
    return `const ${name} = (a, b) => {\nif (a.t !== b.t) return a.t - b.t;\nswitch (a.t) {\n${cases(t, (ms) => `return ${seq(ms)};`)}\n}\nreturn 0;\n};`;
  });
}

// ---------------------------------------------------------------- Hash

/**
 * Gives a value to the hasher `h`, whose state is the text of everything it was given. Without
 * hand-written impls and maps inside, different values of a type give different texts.
 */
export function hash(g: JsGen, h: string, t0: Type, v: string): string {
  const t = prune(t0);
  switch (t.k) {
    case "int":
    case "char":
      return `${h}.s += ${v} + ";"`;
    case "bool":
      return `${h}.s += +${v} + ";"`;
    case "str":
      return `$hash_str(${h}, ${v})`;
    case "unit":
    case "never":
    case "error":
      return v;
    case "struct":
    case "enum":
    case "tuple":
    case "app":
      return byHand(g, t, "Hash", "hash", [v, h]) ?? `${hashFn(g, t)}(${h}, ${v})`;
    default:
      return ice(`no Hash for ${typeStr(t)}`);
  }
}

function hashFn(g: JsGen, t: Composite): string {
  return g.helper(`hash ${typeKey(t)}`, "hash", (name) => {
    const each = (ms: Member[]): string => ms.map((m) => `${hash(g, "h", m.type, `v${m.access}`)};`).join(" ");
    const fn = (body: string): string => `const ${name} = (h, v) => {\n${body}\n};`;
    if (t.k === "app") {
      if (t.name === "Box") return fn(`${hash(g, "h", t.args[0]!, "v.v")};`);
      if (t.name === "List") return fn(`h.s += v.length + ";";\nfor (const e of v) ${hash(g, "h", t.args[0]!, "e")};`);
      // equal maps may differ in order: the texts of the entries, sorted
      const value = t.name === "Map" ? ` ${hash(g, "one", t.args[1]!, "e.v")};` : "";
      return fn(`const all = Array.from(v.entries(), (e) => { const one = { s: "" }; ${hash(g, "one", t.args[0]!, "e.k")};${value} return one.s; });\nh.s += all.length + ";";\nfor (const s of all.sort()) $hash_str(h, s);`);
    }
    if (t.k !== "enum") return fn(each(membersOf(t)));
    return fn(`h.s += v.t + ";";\nswitch (v.t) {\n${cases(t, (ms) => `${each(ms)} break;`)}\n}`);
  });
}

/** Is `==` on this type the equality of the texts that `hash` makes? */
function plainKey(t0: Type, seen: Set<string> = new Set()): boolean {
  const t = prune(t0);
  if (t.k === "float" || t.k === "fn") return false;
  if (t.k === "tuple") return t.elems.every((e) => plainKey(e, seen));
  if (t.k === "app") return t.name !== "Map" && t.args.every((e) => plainKey(e, seen));
  if (t.k !== "struct" && t.k !== "enum") return true;
  const key = typeKey(t);
  if (seen.has(key)) return true;
  seen.add(key);
  if (t.decl.hand !== undefined && (handImpl(t, "Eq") !== null || handImpl(t, "Hash") !== null)) return false;
  const fields = t.k === "struct" ? t.decl.fields : t.decl.variants.flatMap((v) => v.fields);
  return fields.every((f) => plainKey(fieldTypeIn(t, f), seen));
}

/** An empty `Map` or `Set` with keys of this type. */
export function newMap(g: JsGen, key0: Type): string {
  const t = prune(key0);
  if (t.k === "int" || t.k === "bool" || t.k === "char" || t.k === "str" || t.k === "unit") return "new $Map(null)";
  const text = g.helper(`key ${typeKey(t)}`, "key", (name) => `const ${name} = (v) => {\nconst h = { s: "" };\n${hash(g, "h", t, "v")};\nreturn h.s;\n};`);
  if (plainKey(t)) return `new $Map(${text})`;
  return `new $HMap(${text}, (a, b) => ${eq(g, t, "a", "b")})`;
}

// ---------------------------------------------------------------- Default

export function defaultOf(g: JsGen, t0: Type): string {
  const t = prune(t0);
  switch (t.k) {
    case "int":
    case "float":
    case "char":
      return "0";
    case "bool":
      return "false";
    case "str":
      return `""`;
    case "unit":
      return "undefined";
    case "tuple":
      return `[${t.elems.map((e) => defaultOf(g, e)).join(", ")}]`;
    case "app":
      if (t.name === "List") return "[]";
      if (t.name === "Box") return `{ v: ${defaultOf(g, t.args[0]!)} }`;
      return newMap(g, t.args[0]!);
    case "struct":
    case "enum": {
      const own = byHand(g, t, "Default", "default", []);
      if (own !== null) return own;
      const fn = g.helper(`default ${typeKey(t)}`, "default", (name) => {
        const list = (ms: Member[]): string => ms.map((m) => `_${m.label}: ${defaultOf(g, m.type)}`).join(", ");
        if (t.k === "struct") return `const ${name} = () => ({ ${list(membersOf(t))} });`;
        // the default of an enum is its first variant
        const first = t.decl.variants[0]!;
        return `const ${name} = () => (${first.fields.length === 0 ? "$V[0]" : `{ t: 0, ${list(fieldsOf(t, first.fields))} }`});`;
      });
      return `${fn}()`;
    }
    default:
      return ice(`no Default for ${typeStr(t)}`);
  }
}

// ---------------------------------------------------------------- clone

/** The name of a function that makes a deep copy: values that never change need none. */
export function cloneFn(g: JsGen, t0: Type): string {
  const t = prune(t0);
  if (t.k === "fn") return "$clone_fn";
  if ((t.k !== "struct" && t.k !== "enum" && t.k !== "tuple" && t.k !== "app") || isCopy(t)) return "$same";
  if (t.k === "app" && t.name === "Channel") return "$same"; // another handle of the same channel
  return g.helper(`clone ${typeKey(t)}`, "clone", (name) => {
    const copy = (type: Type, v: string): string => {
      const fn = cloneFn(g, type);
      return fn === "$same" ? v : `${fn}(${v})`;
    };
    if (t.k === "app") {
      if (t.name === "Box") return `const ${name} = (v) => ({ v: ${copy(t.args[0]!, "v.v")} });`;
      if (t.name === "Atomic") return `const ${name} = (v) => ({ v: v.v });`;
      if (t.name === "Mutex") return `const ${name} = (v) => $mutex(${copy(t.args[0]!, "v.box.v")});`;
      if (t.name === "List") {
        const one = copy(t.args[0]!, "e");
        return `const ${name} = (v) => ${one === "e" ? "v.slice()" : `v.map((e) => ${one})`};`;
      }
      return `const ${name} = (v) => $clone_map(v, (e) => ${copy(t.args[0]!, "e")}, (e) => ${t.name === "Map" ? copy(t.args[1]!, "e") : "e"});`;
    }
    if (t.k === "tuple") return `const ${name} = (v) => [${t.elems.map((e, i) => copy(e, `v[${i}]`)).join(", ")}];`;
    const list = (ms: Member[]): string => ms.map((m) => `_${m.label}: ${copy(m.type, `v._${m.label}`)}`).join(", ");
    if (t.k === "struct") return `const ${name} = (v) => ({ ${list(membersOf(t))} });`;
    const arms = t.decl.variants.filter((x) => x.fields.length > 0).map((x) => `case ${x.index}: return { t: ${x.index}, ${list(fieldsOf(t, x.fields))} };`);
    return `const ${name} = (v) => {\nswitch (v.t) {\n${arms.join("\n")}\n}\nreturn v;\n};`;
  });
}
