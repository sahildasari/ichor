// C names, C types and C literals for Ichor types and values.
//
// Mangling (instances of generics append their type arguments):
//   primitive        i64, str, bool, unit ...
//   tuple            tup<N>_<elem>_<elem>
//   struct / enum    <module>__<Name>[_of<N>_<arg>_<arg>]
//   List/Map/Set/Box <Name>_of<N>_<arg>_<arg>
// C type            ic_t_<mangled type>   (List, Map, Set, Box: ic_list, ic_map *, ic_box)
// function          ic_f_<module>__<name>[_of<N>_<arg>..]   method  ic_f_<module>__<Type>__<name>[..]
// derived helpers   ic_show_<mangled>, ic_eq_<mangled>, ic_cmp_<mangled>, ic_clone_<mangled>

import { flattenErrs } from "./errsets.ts";
import { ice } from "./diag.ts";
import type { Type, IntType, FnInfo, ConstValue, NominalInfo } from "./types.ts";
import { prune, intMin } from "./types.ts";

function sanitize(s: string): string {
  return s.replace(/[^A-Za-z0-9_]/g, "_");
}

export function mangleType(t0: Type): string {
  const t = prune(t0);
  switch (t.k) {
    case "int":
    case "float":
      return t.name;
    case "bool":
    case "char":
    case "str":
    case "unit":
      return t.k;
    case "never":
    case "error":
      return "unit";
    case "tuple":
      return `tup${t.elems.length}_${t.elems.map(mangleType).join("_")}`;
    case "struct":
    case "enum":
      return mangleNominal(t.decl) + (t.args.length ? `_of${t.args.length}_${t.args.map(mangleType).join("_")}` : "");
    case "app":
      return `${t.name}_of${t.args.length}_${t.args.map(mangleType).join("_")}`;
    case "hasher":
      return "Hasher";
    case "fn":
      return `fn${t.params.length}_${t.params.map((p) => (p.mode === "read" ? "" : p.mode + "_") + mangleType(p.type)).join("_")}_to_${mangleType(t.ret)}` + flattenErrs(t.errs).map((e) => `_err_${mangleType(e)}`).join("");
    case "errset":
      return `errs${t.types.length}_${t.types.map(mangleType).join("_")}`;
    case "proj":
      return ice(`associated type ${t.name} of an unknown type reached code generation`);
    case "param":
      return ice(`generic parameter ${t.name} reached code generation`);
    case "var":
      return ice("unresolved type variable reached code generation");
  }
}

const identities = new WeakMap<object, number>();
let nextIdentity = 0;

/** A number that identifies a declaration object (a struct, enum or function) in this run. */
export function identityOf(o: object): number {
  let id = identities.get(o);
  if (id === undefined) {
    id = nextIdentity++;
    identities.set(o, id);
  }
  return id;
}

/**
 * A string that is different for different types. The mangled names above are readable but
 * not injective (a user identifier can spell `_of1_` or `__`), so C names are handed out by
 * `CGen.cname`, which keys them by this and makes the readable name unique.
 */
export function typeKey(t0: Type): string {
  const t = prune(t0);
  switch (t.k) {
    case "int":
    case "float":
      return t.name;
    case "bool":
    case "char":
    case "str":
    case "unit":
      return t.k;
    case "never":
    case "error":
      return "unit";
    case "tuple":
      return `(${t.elems.map(typeKey).join(",")})`;
    case "struct":
    case "enum":
      return `#${identityOf(t.decl)}<${t.args.map(typeKey).join(",")}>`;
    case "app":
      return `${t.name}<${t.args.map(typeKey).join(",")}>`;
    case "hasher":
      return "Hasher";
    case "fn":
      return `fn(${t.params.map((p) => `${p.mode} ${typeKey(p.type)}`).join(",")})->${typeKey(t.ret)}!${flattenErrs(t.errs).map(typeKey).sort().join("|")}`;
    case "errset":
      return `errs(${t.types.map(typeKey).sort().join("|")})`;
    case "proj":
      return ice(`associated type ${t.name} of an unknown type reached code generation`);
    case "param":
      return ice(`generic parameter ${t.name} reached code generation`);
    case "var":
      return ice("unresolved type variable reached code generation");
  }
}

export function mangleNominal(d: NominalInfo): string {
  return `${d.module.cname}__${d.name}`;
}

export function mangleFn(fn: FnInfo, typeArgs: Type[] = []): string {
  const owner = fn.ownerName !== null ? `${sanitize(fn.ownerName)}__` : "";
  const args = typeArgs.length ? `_of${typeArgs.length}_${typeArgs.map(mangleType).join("_")}` : "";
  return `ic_f_${fn.module.cname}__${owner}${fn.name}${args}`;
}

const C_INT: Record<string, string> = {
  i8: "int8_t", i16: "int16_t", i32: "int32_t", i64: "int64_t",
  u8: "uint8_t", u16: "uint16_t", u32: "uint32_t", u64: "uint64_t",
};

/** The C type of a primitive, or null for types that need a generated definition. */
export function primCType(t: Type): string | null {
  switch (t.k) {
    case "int":
      return C_INT[t.name]!;
    case "float":
      return t.bits === 32 ? "float" : "double";
    case "bool":
      return "bool";
    case "char":
      return "uint32_t";
    case "str":
      return "ic_str";
    case "unit":
    case "never":
    case "error":
      return "ic_unit";
    case "app":
      // element types are erased in C: see runtime/ic_rt.h
      switch (t.name) {
        case "List":
          return "ic_list";
        case "Box":
          return "ic_box";
        case "Channel":
          return "ic_chan *";
        case "Mutex":
          return "ic_mutex *";
        case "Atomic":
          return "ic_atomic *";
        default:
          return "ic_map *";
      }
    case "hasher":
      return "ic_hasher";
    case "fn":
      // every function value is a code pointer and an environment pointer: emit_closure.ts
      return "ic_closure";
    default:
      return null;
  }
}

// ---------------------------------------------------------------- literals

export function cInt(t: IntType, v: bigint): string {
  if (t.bits === 64) {
    if (!t.signed) return `UINT64_C(${v})`;
    if (v === intMin(t)) return "INT64_MIN";
    return v < 0n ? `(-INT64_C(${-v}))` : `INT64_C(${v})`;
  }
  if (t.bits === 32) {
    if (!t.signed) return `UINT32_C(${v})`;
    if (v === intMin(t)) return "INT32_MIN";
    return v < 0n ? `(-INT32_C(${-v}))` : `INT32_C(${v})`;
  }
  return `((${C_INT[t.name]})${v < 0n ? `(${v})` : v})`;
}

export function cFloat(bits: 32 | 64, v: number): string {
  if (Number.isNaN(v)) return bits === 32 ? "((float)NAN)" : "((double)NAN)";
  if (v === Infinity) return bits === 32 ? "((float)INFINITY)" : "((double)INFINITY)";
  if (v === -Infinity) return bits === 32 ? "(-(float)INFINITY)" : "(-(double)INFINITY)";
  let s = Object.is(v, -0) ? "-0.0" : String(v);
  if (!/[.eE]/.test(s)) s += ".0";
  if (bits === 32) s += "f";
  return v < 0 || Object.is(v, -0) ? `(${s})` : s;
}

/** A C string literal holding the UTF-8 bytes of `s`, and the byte length. */
export function cBytes(s: string): { lit: string; len: number } {
  const bytes = Buffer.from(s, "utf8");
  let out = '"';
  for (const b of bytes) {
    if (b === 0x22) out += '\\"';
    else if (b === 0x5c) out += "\\\\";
    else if (b === 0x3f) out += "\\?"; // no trigraphs
    else if (b >= 0x20 && b < 0x7f) out += String.fromCharCode(b);
    else out += "\\" + b.toString(8).padStart(3, "0");
  }
  return { lit: out + '"', len: bytes.length };
}

export function cStr(s: string): string {
  const { lit, len } = cBytes(s);
  return `IC_STR(${lit}, ${len})`;
}

/** A NUL-terminated C string literal (for runtime messages). */
export function cStrZ(s: string): string {
  return cBytes(s.replace(/\0/g, "\\0")).lit;
}

export function cConst(t0: Type, v: ConstValue): string {
  const t = prune(t0);
  switch (v.k) {
    case "int":
      if (t.k !== "int") return ice("integer constant of non-integer type");
      return cInt(t, v.v);
    case "float":
      return cFloat(t.k === "float" ? t.bits : 64, v.v);
    case "bool":
      return v.v ? "true" : "false";
    case "char":
      return `UINT32_C(${v.v})`;
    case "str":
      return cStr(v.v);
    case "unit":
      return "0";
  }
}
