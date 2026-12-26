// Per-type helper functions in the generated C: Show, Eq, Ord (three-way compare), Hash,
// Default and clone. Primitives map to runtime functions or C operators; tuples, structs,
// enums, lists, maps, sets and boxes get a generated function the first time one is needed.
// Types are concrete here (generic instances such as `Pair<i64, str>` have their own helpers).
// (User `impl`s of these traits will hook in here when traits land: look the impl up before
// falling back to the structural version.)

import { ice } from "./diag.ts";
import type { Type, FieldInfo, AppType } from "./types.ts";
import { prune, typeStr, fieldTypeIn } from "./types.ts";
import { typeKey, cBytes, mangleType } from "./emit_types.ts";
import type { CGen } from "./emit.ts";
import { fieldName, passedByValue, variantMember } from "./emit.ts";
import { handFn } from "./emit_traits.ts";

type Aggregate = Extract<Type, { k: "tuple" | "struct" | "enum" }>;
/** Types whose helpers are generated functions. */
type Composite = Aggregate | AppType;

interface Member {
  label: string;
  /** C accessor suffix: `.f_x`, `._0`, `.u.v_Some._0` */
  access: string;
  type: Type;
}

export class DeriveGen {
  g: CGen;
  protos: string[] = [];
  bodies: string[] = [];
  private done = new Set<string>();
  /** the name prefix of the `Show` helpers (emit_prop.ts has a second, quoting, set) */
  protected showKind = "show";

  constructor(g: CGen) {
    this.g = g;
  }

  private define(name: string, sig: string, body: () => string[]): string {
    if (!this.done.has(name)) {
      this.done.add(name);
      this.protos.push(`${sig};`);
      // reserve the slot first so helpers come out in dependency-independent, stable order
      const slot = this.bodies.length;
      this.bodies.push("");
      this.bodies[slot] = `${sig} {\n${body().map((l) => "  " + l).join("\n")}\n}`;
    }
    return name;
  }

  /** The members of a tuple or struct. */
  private members(t: Aggregate): Member[] {
    if (t.k === "tuple") return t.elems.map((e, i) => ({ label: String(i), access: `._${i}`, type: e }));
    if (t.k === "struct") {
      return t.decl.fields.map((f) => ({ label: f.name, access: `.${fieldName(f.name)}`, type: fieldTypeIn(t, f) }));
    }
    return ice("members of an enum");
  }

  /** The fields of one variant of an enum type. */
  private variantMembers(t: Extract<Type, { k: "enum" }>, vname: string, fields: FieldInfo[]): Member[] {
    return fields.map((f) => ({
      label: f.name,
      access: `.u.${variantMember(vname)}.${fieldName(f.name)}`,
      type: fieldTypeIn(t, f),
    }));
  }

  /** Lines opening a loop over the list `v`: `<e>_i` is the index, `e` points at the element. */
  private listLoop(elem: Type, v: string, e = "e"): string[] {
    const ct = this.g.ctype(elem);
    return [`for (uint64_t ${e}_i = 0; ${e}_i < ${v}.len; ${e}_i++) {`, `  ${ct} *${e} = (${ct} *)${v}.ptr + ${e}_i;`, `  (void)${e};`];
  }

  /** Lines declaring `k` and `v` (pointers) and opening a loop over the entries of map/set `m`. */
  private mapLoop(t: AppType, m: string): string[] {
    const kt = this.g.ctype(t.args[0]!);
    const L = ["size_t cur = 0;", "void *kp = 0, *vp = 0;", `while (ic_map_next(${m}, &cur, &kp, &vp)) {`, `  ${kt} *k = (${kt} *)kp;`];
    if (t.name === "Map") {
      const vt = this.g.ctype(t.args[1]!);
      L.push(`  ${vt} *v = (${vt} *)vp;`, "  (void)v;");
    }
    L.push("  (void)k; (void)vp;");
    return L;
  }

  // ------------------------------------------------------------ Show

  /** A C statement appending the Show text of `value` to the ic_str at `out` (a pointer). */
  showStmt(out: string, t0: Type, value: string): string {
    const t = prune(t0);
    switch (t.k) {
      case "int":
        return t.signed ? `ic_show_i64(${out}, ${value});` : `ic_show_u64(${out}, ${value});`;
      case "float":
        return t.bits === 32 ? `ic_show_f32(${out}, ${value});` : `ic_show_f64(${out}, ${value});`;
      case "bool":
        return `ic_show_bool(${out}, ${value});`;
      case "char":
        return `ic_show_char(${out}, ${value});`;
      case "str":
        return `ic_show_str(${out}, ${value});`;
      case "unit":
      case "never":
      case "error":
        return `ic_show_unit(${out}, 0);`;
      case "tuple":
      case "struct":
      case "enum":
      case "app": {
        // a hand-written `impl Show` replaces the generated text (the same for Eq, Ord, Hash, Default below)
        const user = handFn(this.g, t, "Show", "show");
        if (user !== null) return `{ ic_str ic_hs = ${user([value])}; ic_show_str(${out}, ic_hs); ic_str_drop(&ic_hs); }`;
        return `${this.showFn(t)}(${out}, ${value});`;
      }
      default:
        return ice(`no Show for ${typeStr(t)}`);
    }
  }

  private lit(out: string, text: string): string {
    const { lit, len } = cBytes(text);
    return `ic_str_push_bytes(${out}, ${lit}, ${len});`;
  }

  private showFn(t: Composite): string {
    const name = this.g.helperName(this.showKind, t);
    const ct = this.g.ctype(t);
    return this.define(name, `static void ${name}(ic_str *out, ${ct} v)`, () => {
      const L: string[] = [];
      if (t.k === "app") {
        const sep = ["if (n++) " + this.lit("out", ", ")];
        if (t.name === "Box") return [this.showStmt("out", t.args[0]!, `(*(${this.g.ctype(t.args[0]!)} *)v)`)];
        if (t.name === "List") {
          L.push("uint64_t n = 0;", this.lit("out", "["), ...this.listLoop(t.args[0]!, "v"));
          L.push(...sep.map((s) => "  " + s), "  " + this.showStmt("out", t.args[0]!, "(*e)"), "}", this.lit("out", "]"));
          return L;
        }
        L.push("uint64_t n = 0;", this.lit("out", "{"), ...this.mapLoop(t, "v"), ...sep.map((s) => "  " + s));
        L.push("  " + this.showStmt("out", t.args[0]!, "(*k)"));
        if (t.name === "Map") L.push("  " + this.lit("out", ": "), "  " + this.showStmt("out", t.args[1]!, "(*v)"));
        L.push("}", this.lit("out", "}"));
        return L;
      }
      if (t.k === "tuple") {
        L.push(this.lit("out", "("));
        t.elems.forEach((e, i) => {
          if (i > 0) L.push(this.lit("out", ", "));
          L.push(this.showStmt("out", e, `v._${i}`));
        });
        L.push(this.lit("out", t.elems.length === 1 ? ",)" : ")"));
        return L;
      }
      const fields = (name0: string, shape: "unit" | "tuple" | "struct", ms: Member[]): void => {
        if (shape === "unit" || ms.length === 0) {
          L.push(this.lit("out", name0));
          return;
        }
        L.push(this.lit("out", shape === "tuple" ? `${name0}(` : `${name0} { `));
        ms.forEach((m, i) => {
          if (i > 0) L.push(this.lit("out", ", "));
          if (shape === "struct") L.push(this.lit("out", `${m.label}: `));
          L.push(this.showStmt("out", m.type, `v${m.access}`));
        });
        L.push(this.lit("out", shape === "tuple" ? ")" : " }"));
      };
      if (t.k === "struct") {
        fields(t.decl.name, "struct", this.members(t));
        return L;
      }
      L.push("switch (v.tag) {");
      for (const v of t.decl.variants) {
        L.push(`case ${v.index}:`);
        fields(v.name, v.shape, this.variantMembers(t, v.name, v.fields));
        L.push("break;");
      }
      L.push("}");
      return L;
    });
  }

  // ------------------------------------------------------------ Eq

  /** A C expression that is true when `a` and `b` (side-effect free) are equal. */
  eqExpr(t0: Type, a: string, b: string): string {
    const t = prune(t0);
    switch (t.k) {
      case "int":
      case "float":
      case "bool":
      case "char":
        return `(${a} == ${b})`;
      case "str":
        return `ic_str_eq(${a}, ${b})`;
      case "unit":
      case "never":
      case "error":
        return "true";
      case "tuple":
      case "struct":
      case "enum":
      case "app": {
        const user = handFn(this.g, t, "Eq", "eq");
        if (user !== null) return user([a, b]);
        return `${this.eqFn(t)}(${a}, ${b})`;
      }
      default:
        return ice(`no Eq for ${typeStr(t)}`);
    }
  }

  private eqFn(t: Composite): string {
    const name = this.g.helperName("eq", t);
    const ct = this.g.ctype(t);
    return this.define(name, `static bool ${name}(${ct} a, ${ct} b)`, () => {
      const all = (ms: Member[]): string =>
        ms.length === 0 ? "true" : ms.map((m) => this.eqExpr(m.type, `a${m.access}`, `b${m.access}`)).join(" && ");
      if (t.k === "app") {
        const et = this.g.ctype(t.args[0]!);
        if (t.name === "Box") return [`return ${this.eqExpr(t.args[0]!, `(*(${et} *)a)`, `(*(${et} *)b)`)};`];
        if (t.name === "List") {
          return [
            "if (a.len != b.len) return false;",
            ...this.listLoop(t.args[0]!, "a", "x"),
            `  ${et} *y = (${et} *)b.ptr + x_i;`,
            "  (void)y;",
            `  if (!${this.eqExpr(t.args[0]!, "(*x)", "(*y)")}) return false;`,
            "}",
            "return true;",
          ];
        }
        // maps and sets are equal when they hold the same entries, in any order
        const L = ["if (ic_map_len(a) != ic_map_len(b)) return false;", ...this.mapLoop(t, "a")];
        L.push(`  void *other = ${this.mapFind(t.args[0]!, t.name === "Map" ? t.args[1]! : null, "b", "k")};`, "  if (!other) return false;");
        if (t.name === "Map") {
          const vt = this.g.ctype(t.args[1]!);
          L.push(`  if (!${this.eqExpr(t.args[1]!, "(*v)", `(*(${vt} *)other)`)}) return false;`);
        }
        L.push("}", "return true;");
        return L;
      }
      if (t.k !== "enum") return [`return ${all(this.members(t))};`];
      const L = ["if (a.tag != b.tag) return false;", "switch (a.tag) {"];
      for (const v of t.decl.variants) {
        if (v.fields.length === 0) continue;
        L.push(`case ${v.index}: return ${all(this.variantMembers(t, v.name, v.fields))};`);
      }
      L.push("default: return true;", "}");
      return L;
    });
  }

  // ------------------------------------------------------------ Ord

  /** A C int expression: negative, zero or positive as `a` is less than, equal to or greater than `b`. */
  cmpExpr(t0: Type, a: string, b: string): string {
    const t = prune(t0);
    switch (t.k) {
      case "int":
      case "float":
      case "bool":
      case "char":
        return `IC_CMP(${a}, ${b})`;
      case "str":
        return `ic_str_cmp(${a}, ${b})`;
      case "unit":
      case "never":
      case "error":
        return "0";
      case "tuple":
      case "struct":
      case "enum": {
        // `cmp` returns an `Ordering`: Less = 0, Equal = 1, Greater = 2
        const user = handFn(this.g, t, "Ord", "cmp");
        if (user !== null) return `((int)${user([a, b])}.tag - 1)`;
        return `${this.cmpFn(t)}(${a}, ${b})`;
      }
      case "app":
        if (t.name === "List" || t.name === "Box") return `${this.cmpFn(t)}(${a}, ${b})`;
        return ice(`no Ord for ${typeStr(t)}`);
      default:
        return ice(`no Ord for ${typeStr(t)}`);
    }
  }

  private cmpFn(t: Composite): string {
    const name = this.g.helperName("cmp", t);
    const ct = this.g.ctype(t);
    return this.define(name, `static int ${name}(${ct} a, ${ct} b)`, () => {
      const seq = (ms: Member[]): string[] =>
        ms.flatMap((m) => [`c = ${this.cmpExpr(m.type, `a${m.access}`, `b${m.access}`)};`, "if (c != 0) return c;"]);
      const L = ["int c = 0;", "(void)c;"];
      if (t.k === "app") {
        const et = this.g.ctype(t.args[0]!);
        if (t.name === "Box") return [`return ${this.cmpExpr(t.args[0]!, `(*(${et} *)a)`, `(*(${et} *)b)`)};`];
        // lists compare element by element; a proper prefix is smaller
        L.push(
          "uint64_t n = a.len < b.len ? a.len : b.len;",
          `${et} *x = (${et} *)a.ptr, *y = (${et} *)b.ptr;`,
          "(void)x; (void)y;",
          "for (uint64_t i = 0; i < n; i++) {",
          `  c = ${this.cmpExpr(t.args[0]!, "x[i]", "y[i]")};`,
          "  if (c != 0) return c;",
          "}",
          "return IC_CMP(a.len, b.len);",
        );
        return L;
      }
      if (t.k !== "enum") {
        L.push(...seq(this.members(t)), "return 0;");
        return L;
      }
      L.push("if (a.tag != b.tag) return a.tag < b.tag ? -1 : 1;", "switch (a.tag) {");
      for (const v of t.decl.variants) {
        if (v.fields.length === 0) continue;
        L.push(`case ${v.index}:`);
        L.push(...seq(this.variantMembers(t, v.name, v.fields)));
        L.push("break;");
      }
      L.push("default: break;", "}", "return 0;");
      return L;
    });
  }

  /** Name of a `void f(ic_list *)` that sorts a list of the type. */
  sortFn(t0: Type): string {
    const t = prune(t0);
    if (t.k === "str") return "ic_sort_str";
    const ct = this.g.ctype(t);
    const plain = t.k === "int" || t.k === "bool" || t.k === "char";
    const less = this.define(this.g.helperName("less", t), `static inline bool ${this.g.helperName("less", t)}(${ct} const *a, ${ct} const *b)`, () => [
      "(void)a; (void)b;",
      plain ? "return *a < *b;" : `return ${this.cmpExpr(t, "(*a)", "(*b)")} < 0;`,
    ]);
    const name = this.g.helperName("sort", t);
    return this.define(name, `static void ${name}(ic_list *l)`, () => {
      const list = this.sortTemplate(name, ct, "int", `${less}((a), (b))`);
      const fast = t.k === "int" ? [`if (ic_sort_bytes_${t.bits / 8}(l, ${t.signed})) return;`] : [];
      return [...fast, `${list}(l, 0);`];
    });
  }

  /**
   * Name of a `void f(ic_list *, ic_closure)` that sorts a list of the type by a comparison that
   * cannot fail. `code`: the C function behind every closure this one is called with.
   */
  sortByFn(t0: Type, code: string): string {
    const t = prune(t0);
    const name = this.g.cname(`sortby:${typeKey(t)}:${code}`, `ic_sort_by_${mangleType(t)}`);
    return this.define(name, `static void ${name}(ic_list *l, ic_closure f)`, () => {
      const ct = this.g.ctype(t);
      const arg = (x: string): string => (passedByValue(t) ? `*(${x})` : `(${ct} *)(${x})`);
      return [`${this.sortTemplate(name, ct, "ic_closure", `((${code})(ctx.env, ${arg("a")}, ${arg("b")}).tag == 0)`)}(l, f);`];
    });
  }

  /** Instantiates runtime/ic_sort.h; `less` compares `a` and `b`. Returns the name of the sort. */
  private sortTemplate(name: string, ct: string, ctx: string, less: string): string {
    this.protos.push(`static void ${name}_list(ic_list *l, ${ctx} ctx);`);
    this.bodies.push(
      `#define IC_SORT_T ${ct}\n#define IC_SORT_FN(part) ${name}_##part\n#define IC_SORT_CTX ${ctx}\n` +
        `#define IC_SORT_LESS(a, b) ${less}\n#include "ic_sort.h"`,
    );
    return `${name}_list`;
  }

  // ------------------------------------------------------------ Hash

  /** A C statement feeding `value` to the `ic_hasher` at pointer `h`. */
  hashStmt(h: string, t0: Type, value: string): string {
    const t = prune(t0);
    switch (t.k) {
      case "int":
        return `ic_hasher_write_u${t.bits}(${h}, (uint${t.bits}_t)${value});`;
      case "bool":
        return `ic_hasher_write_u8(${h}, (uint8_t)${value});`;
      case "char":
        return `ic_hasher_write_u32(${h}, ${value});`;
      case "str":
        return `ic_hash_str_into(${h}, ${value});`;
      case "unit":
      case "never":
      case "error":
        return `(void)${h};`;
      case "tuple":
      case "struct":
      case "enum":
      case "app": {
        const user = handFn(this.g, t, "Hash", "hash");
        if (user !== null) return `${user([value, h])};`;
        return `${this.hashFn(t)}(${h}, ${value});`;
      }
      default:
        return ice(`no Hash for ${typeStr(t)}`);
    }
  }

  private hashFn(t: Composite): string {
    const name = this.g.helperName("hash", t);
    const ct = this.g.ctype(t);
    return this.define(name, `static void ${name}(ic_hasher *h, ${ct} v)`, () => {
      const each = (ms: Member[]): string[] => ms.map((m) => this.hashStmt("h", m.type, `v${m.access}`));
      if (t.k === "app") {
        if (t.name === "Box") return [this.hashStmt("h", t.args[0]!, `(*(${this.g.ctype(t.args[0]!)} *)v)`)];
        if (t.name === "List") {
          return ["ic_hasher_write_u64(h, v.len);", ...this.listLoop(t.args[0]!, "v"), "  " + this.hashStmt("h", t.args[0]!, "(*e)"), "}"];
        }
        // equal maps may differ in order: add up the hashes of the entries
        const L = ["uint64_t sum = 0;", ...this.mapLoop(t, "v"), "  ic_hasher one;", "  ic_hasher_init(&one);"];
        L.push("  " + this.hashStmt("&one", t.args[0]!, "(*k)"));
        if (t.name === "Map") L.push("  " + this.hashStmt("&one", t.args[1]!, "(*v)"));
        L.push("  sum += ic_hasher_finish(&one);", "}", "ic_hasher_write_u64(h, (uint64_t)ic_map_len(v));", "ic_hasher_write_u64(h, sum);");
        return L;
      }
      if (t.k !== "enum") return ["(void)h; (void)v;", ...each(this.members(t))];
      const L = ["ic_hasher_write_u32(h, v.tag);", "switch (v.tag) {"];
      for (const v of t.decl.variants) {
        if (v.fields.length === 0) continue;
        L.push(`case ${v.index}:`, ...each(this.variantMembers(t, v.name, v.fields)), "break;");
      }
      L.push("default: break;", "}");
      return L;
    });
  }

  /** The hash and equality functions a `Map`/`Set` with keys of this type passes to the runtime. */
  keyFns(t0: Type): { hash: string; eq: string } {
    const t = prune(t0);
    const hname = this.g.helperName("khash", t);
    const ename = this.g.helperName("keq", t);
    const ct = this.g.ctype(t);
    const hash = this.define(hname, `static inline uint64_t ${hname}(const void *k)`, () => t.k === "str" ? [
      "return ic_hash_text(((ic_str const *)k)->ptr, (size_t)((ic_str const *)k)->len);",
    ] : [
      "ic_hasher h;",
      "ic_hasher_init(&h);",
      "(void)k;",
      this.hashStmt("&h", t, `(*(${ct} const *)k)`),
      "return ic_hasher_finish(&h);",
    ]);
    const eq = this.define(ename, `static inline bool ${ename}(const void *a, const void *b, void *ctx)`, () => [
      "(void)a; (void)b; (void)ctx;",
      `return ${this.eqExpr(t, `(*(${ct} const *)a)`, `(*(${ct} const *)b)`)};`,
    ]);
    return { hash, eq };
  }

  // The four ways generated code uses a map. `k` names a C variable holding the key; the hash is
  // `${hash}(&${k})` unless it was computed before. Everything about the types is passed as
  // constants, so that an optimised build gets a lookup specialised for them (ic_map.h).

  private mapShape(kt: Type, vt: Type | null): string {
    return `sizeof(${this.g.ctype(kt)}), ${vt === null ? "0" : `sizeof(${this.g.ctype(vt)})`}, ${prune(kt).k === "str"}`;
  }

  /** An empty `Map<kt, vt>`, or `Set<kt>` when `vt` is null. */
  mapNew(kt: Type, vt: Type | null): string {
    const make = prune(kt).k === "str" ? "ic_map_new_str" : "ic_map_new";
    return `${make}(sizeof(${this.g.ctype(kt)}), ${vt === null ? "0" : `sizeof(${this.g.ctype(vt)})`})`;
  }

  /** `void *`: the value of the key `*kp` (of the key itself in a set), or null. */
  mapFind(kt: Type, vt: Type | null, map: string, kp: string): string {
    const key = this.keyFns(kt);
    return `ic_map_find_t(${map}, ${key.hash}, ${kp}, ${key.eq}, ${this.mapShape(kt, vt)})`;
  }

  /** As mapFind, for a removal: `*pos` receives what `ic_map_remove_at` needs to know. */
  mapLocate(kt: Type, vt: Type | null, map: string, kp: string, pos: string): string {
    const key = this.keyFns(kt);
    return `ic_map_locate_t(${map}, ${key.hash}, ${kp}, ${key.eq}, ${this.mapShape(kt, vt)}, ${pos})`;
  }

  /** `void *`: the value of the key, added (uninitialised, with the bytes of the key) if `*found` is false afterwards. */
  mapEntry(kt: Type, vt: Type | null, map: string, kp: string, found: string): string {
    const key = this.keyFns(kt);
    return `ic_map_entry_t(${map}, ${key.hash}, ${kp}, ${key.eq}, ${this.mapShape(kt, vt)}, ${found})`;
  }

  // ------------------------------------------------------------ Default

  /** A C expression for the default value of a type (`T.default()`). */
  defaultExpr(t0: Type): string {
    const t = prune(t0);
    switch (t.k) {
      case "int":
      case "float":
      case "char":
      case "unit":
      case "never":
      case "error":
        return `((${this.g.ctype(t)})0)`;
      case "bool":
        return "false";
      case "str":
        return `IC_STR("", 0)`;
      case "tuple":
      case "struct":
      case "enum":
      case "app": {
        const user = handFn(this.g, t, "Default", "default");
        if (user !== null) return user([]);
        return `${this.defaultFn(t)}()`;
      }
      default:
        return ice(`no Default for ${typeStr(t)}`);
    }
  }

  private defaultFn(t: Composite): string {
    const name = this.g.helperName("default", t);
    const ct = this.g.ctype(t);
    return this.define(name, `static ${ct} ${name}(void)`, () => {
      if (t.k === "app") {
        const et = this.g.ctype(t.args[0]!);
        if (t.name === "List") return ["return (ic_list){0, 0, 0};"];
        if (t.name === "Map") return [`return ${this.mapNew(t.args[0]!, t.args[1]!)};`];
        if (t.name === "Set") return [`return ${this.mapNew(t.args[0]!, null)};`];
        return [`${et} v = ${this.defaultExpr(t.args[0]!)};`, "ic_box b = ic_alloc(sizeof v);", `*(${et} *)b = v;`, "return b;"];
      }
      const L = [`${ct} r;`, "memset(&r, 0, sizeof r);"];
      const fill = (ms: Member[]): void => {
        for (const m of ms) L.push(`r${m.access} = ${this.defaultExpr(m.type)};`);
      };
      if (t.k === "enum") {
        // the default of an enum is its first variant
        const v = t.decl.variants[0];
        if (v) fill(this.variantMembers(t, v.name, v.fields));
      } else fill(this.members(t));
      L.push("return r;");
      return L;
    });
  }

  // ------------------------------------------------------------ clone

  /** A C expression for a deep copy of `a`. */
  cloneExpr(t0: Type, a: string): string {
    const t = prune(t0);
    switch (t.k) {
      case "str":
        return `ic_str_clone(${a})`;
      case "tuple":
      case "struct":
      case "enum":
      case "app":
        return this.needsDeepClone(t) ? `${this.cloneFn(t)}(${a})` : a;
      case "fn":
        // a closure's environment knows how to copy itself: emit_closure.ts
        return `ic_closure_clone(${a})`;
      default:
        return a;
    }
  }

  /** Name of a `void f(void *dst, const void *src)` that puts a deep copy of `*src` at `dst`, or "0" if copying the bytes does. */
  cloneVoidFn(t0: Type): string {
    const t = prune(t0);
    if (!this.needsDeepClone(t)) return "0";
    const name = this.g.helperName("clonev", t);
    const ct = this.g.ctype(t);
    return this.define(name, `static void ${name}(void *dst, const void *src)`, () => [
      `*(${ct} *)dst = ${this.cloneExpr(t, `(*(${ct} const *)src)`)};`,
    ]);
  }

  private deep = new Map<string, boolean>();

  private needsDeepClone(t0: Type): boolean {
    const t = prune(t0);
    switch (t.k) {
      case "str":
      case "app":
      case "fn":
        return true;
      case "tuple":
        return t.elems.some((e) => this.needsDeepClone(e));
      case "struct":
      case "enum": {
        const key = typeKey(t);
        const known = this.deep.get(key);
        if (known !== undefined) return known;
        // a type reaches itself only through a box or a collection, which are deep already
        this.deep.set(key, false);
        const fields = t.k === "struct" ? t.decl.fields : t.decl.variants.flatMap((v) => v.fields);
        const r = fields.some((f) => this.needsDeepClone(fieldTypeIn(t, f)));
        this.deep.set(key, r);
        return r;
      }
      default:
        return false;
    }
  }

  // ------------------------------------------------------------ drop (SPEC.md §6)

  /** Does destroying a value of this type do anything (does it own heap memory)? */
  needsDrop(t: Type): boolean {
    return this.needsDeepClone(t);
  }

  /** A C statement destroying the value in the C lvalue `lv`; "" when there is nothing to do. */
  dropStmt(t0: Type, lv: string, depth: string | null = null): string {
    const t = prune(t0);
    if (!this.needsDrop(t)) return "";
    if (t.k === "str") return `ic_str_drop(&${lv});`;
    if (t.k === "fn") return `ic_closure_drop(&${lv});`;
    if (depth !== null && this.passesDepth(t as Composite)) return `${this.dropDeepFn(t as Composite)}(&${lv}, ${depth});`;
    return `${this.dropFn(t as Composite)}(&${lv});`;
  }

  /**
   * `void f(T *v, uint32_t depth)`: destroys a value inside a recursive structure at a known
   * depth. Only for types with `passesDepth`; the recursion starts in `dropFn`.
   */
  private dropDeepFn(t: Composite): string {
    const name = this.g.helperName("dropd", t);
    return this.define(name, `static void ${name}(${this.g.ctype(t)} *v, uint32_t depth)`, () => {
      if (t.k !== "app") return this.dropBody(t, "depth");
      return [
        `if (depth > IC_DROP_DEPTH) { ic_drop_later(${this.dropVoidFn(t)}, v, sizeof *v); return; }`,
        ...this.dropBody(t, "depth + 1"),
      ];
    });
  }

  /** Name of the generated `void f(T *v)` that destroys `*v` (for types that need it). */
  private dropFn(t: Composite): string {
    const name = this.g.helperName("drop", t);
    const ct = this.g.ctype(t);
    return this.define(name, `static void ${name}(${ct} *v)`, () => {
      if (t.k === "app" && this.passesDepth(t)) {
        return [
          `if (!ic_drop_enter()) { ic_drop_later(${this.dropVoidFn(t)}, v, sizeof *v); return; }`,
          `${this.dropDeepFn(t)}(v, ic_drop_depth);`,
          "ic_drop_leave();",
        ];
      }
      const body = this.dropBody(t);
      // a value nested arbitrarily deep is not destroyed by arbitrarily deep recursion (ic_rt.h)
      if (t.k !== "app" || !this.isRecursive(t)) return body;
      return [
        `if (!ic_drop_enter()) { ic_drop_later(${this.dropVoidFn(t)}, v, sizeof *v); return; }`,
        ...body,
        "ic_drop_leave();",
      ];
    });
  }

  private recursive = new Map<string, boolean>();

  /** Can a value of this type contain another value of the same type? */
  private isRecursive(t: Composite): boolean {
    const goal = typeKey(t);
    const known = this.recursive.get(goal);
    if (known !== undefined) return known;
    const seen = new Set<string>();
    const reaches = (t0: Type): boolean => {
      const p = prune(t0);
      if (p.k !== "tuple" && p.k !== "struct" && p.k !== "enum" && p.k !== "app") return false;
      const key = typeKey(p);
      if (key === goal && seen.size > 0) return true;
      if (seen.has(key)) return false;
      seen.add(key);
      if (p.k === "app") return p.args.some(reaches);
      if (p.k === "tuple") return p.elems.some(reaches);
      const fields = p.k === "struct" ? p.decl.fields : p.decl.variants.flatMap((v) => v.fields);
      return fields.some((f) => reaches(fieldTypeIn(p, f)));
    };
    const r = reaches(t);
    this.recursive.set(goal, r);
    return r;
  }

  private depthPassed = new Map<string, boolean>();

  /**
   * Can the destructor of this type tell the values inside it how deep they are? Yes for a
   * recursive type made only of structs, enums, tuples, boxes and lists: closures and maps
   * destroy their contents through function pointers, which have no argument for it.
   */
  private passesDepth(t: Composite): boolean {
    const goal = typeKey(t);
    const known = this.depthPassed.get(goal);
    if (known !== undefined) return known;
    const seen = new Set<string>();
    const plain = (t0: Type): boolean => {
      const p = prune(t0);
      if (p.k === "fn") return false;
      if (p.k !== "tuple" && p.k !== "struct" && p.k !== "enum" && p.k !== "app") return true;
      const key = typeKey(p);
      if (seen.has(key)) return true;
      seen.add(key);
      if (p.k === "app") return (p.name === "Box" || p.name === "List") && p.args.every(plain);
      if (p.k === "tuple") return p.elems.every(plain);
      const fields = p.k === "struct" ? p.decl.fields : p.decl.variants.flatMap((v) => v.fields);
      return fields.every((f) => plain(fieldTypeIn(p, f)));
    };
    const r = this.isRecursive(t) && plain(t);
    this.depthPassed.set(goal, r);
    return r;
  }

  /** `depth`: the C expression passed on to the values inside that take their depth (`passesDepth`). */
  private dropBody(t: Composite, depth: string | null = null): string[] {
    const each = (ms: Member[]): string[] => ms.map((m) => this.dropStmt(m.type, `(*v)${m.access}`, depth)).filter((l) => l !== "");
    if (t.k === "app") {
      if (t.name === "Channel") return ["ic_chan_release(*v);"];
      if (t.name === "Atomic") return ["ic_atomic_free(*v);"];
      const et = this.g.ctype(t.args[0]!);
      if (t.name === "Mutex") {
        const inner = this.dropStmt(t.args[0]!, `(*(${et} *)ic_mutex_value(*v))`);
        return [...(inner ? [inner] : []), "ic_mutex_free(*v);"];
      }
      if (t.name === "Box") {
        const inner = this.dropStmt(t.args[0]!, `(*(${et} *)*v)`, depth);
        return [...(inner ? [inner] : []), "ic_box_free(*v);"];
      }
      if (t.name === "List") {
        const inner = this.dropStmt(t.args[0]!, "(*e)", depth);
        const L = inner ? [...this.listLoop(t.args[0]!, "(*v)"), "  " + inner, "}"] : [];
        L.push("ic_list_free(v);");
        return L;
      }
      return [`ic_map_destroy(*v, ${this.mapDropFn(t)});`];
    }
    if (t.k !== "enum") return ["(void)v;", ...each(this.members(t))];
    const L = ["switch (v->tag) {"];
    for (const v of t.decl.variants) {
      const lines = each(this.variantMembers(t, v.name, v.fields));
      if (lines.length === 0) continue;
      L.push(`case ${v.index}:`, ...lines, "break;");
    }
    L.push("default: break;", "}");
    return L;
  }

  /** Name of a `void f(void *elem)` destroying one value of the type in place, or "0" if nothing is needed. */
  dropVoidFn(t0: Type): string {
    const t = prune(t0);
    if (!this.needsDrop(t)) return "0";
    const name = this.g.helperName("dropv", t);
    const ct = this.g.ctype(t);
    return this.define(name, `static void ${name}(void *e)`, () => [this.dropStmt(t, `(*(${ct} *)e)`)]);
  }

  /** Name of the `ic_map_drop_fn` destroying one entry of a `Map`/`Set` type, or "0" if nothing is needed. */
  mapDropFn(t0: Type): string {
    const t = prune(t0);
    if (t.k !== "app" || (t.name !== "Map" && t.name !== "Set")) return ice(`no entries in ${typeStr(t)}`);
    const dk = this.needsDrop(t.args[0]!);
    const dv = t.name === "Map" && this.needsDrop(t.args[1]!);
    if (!dk && !dv) return "0";
    const name = this.g.helperName("mdrop", t);
    return this.define(name, `static void ${name}(void *k, void *v, void *ctx)`, () => {
      const L = ["(void)k; (void)v; (void)ctx;"];
      if (dk) L.push(this.dropStmt(t.args[0]!, `(*(${this.g.ctype(t.args[0]!)} *)k)`));
      if (dv) L.push(this.dropStmt(t.args[1]!, `(*(${this.g.ctype(t.args[1]!)} *)v)`));
      return L;
    });
  }

  private cloneFn(t: Composite): string {
    const name = this.g.helperName("clone", t);
    const ct = this.g.ctype(t);
    return this.define(name, `static ${ct} ${name}(${ct} v)`, () => {
      if (t.k === "app") {
        // a clone of a channel is another handle to it; of a mutex or atomic, a new cell
        if (t.name === "Channel") return ["return ic_chan_retain(v);"];
        if (t.name === "Atomic") return ["return ic_atomic_new(ic_atomic_load(v));"];
        const et = this.g.ctype(t.args[0]!);
        if (t.name === "Mutex") {
          return [
            `ic_mutex *r = ic_mutex_new(sizeof(${et}));`,
            `${et} *src = (${et} *)ic_mutex_lock(v);`,
            `*(${et} *)ic_mutex_value(r) = ${this.cloneExpr(t.args[0]!, "(*src)")};`,
            "ic_mutex_unlock(v);",
            "return r;",
          ];
        }
        if (t.name === "Box") {
          return [`${et} c = ${this.cloneExpr(t.args[0]!, `(*(${et} *)v)`)};`, "ic_box b = ic_alloc(sizeof c);", `*(${et} *)b = c;`, "return b;"];
        }
        if (t.name === "List") {
          return [
            `ic_list r = ic_list_with_capacity(v.len, sizeof(${et}));`,
            ...this.listLoop(t.args[0]!, "v"),
            `  ((${et} *)r.ptr)[e_i] = ${this.cloneExpr(t.args[0]!, "(*e)")};`,
            "}",
            "r.len = v.len;",
            "return r;",
          ];
        }
        const key = this.keyFns(t.args[0]!);
        const isMap = t.name === "Map";
        const vt = isMap ? this.g.ctype(t.args[1]!) : "";
        const L = [`ic_map *r = ${this.mapNew(t.args[0]!, isMap ? t.args[1]! : null)};`, ...this.mapLoop(t, "v")];
        L.push(`  ${et} kc = ${this.cloneExpr(t.args[0]!, "(*k)")};`);
        if (isMap) {
          L.push(`  ${vt} vc = ${this.cloneExpr(t.args[1]!, "(*v)")};`);
          L.push(`  ic_map_insert(r, ${key.hash}(&kc), &kc, &vc, ${key.eq}, 0, 0);`);
        } else {
          L.push(`  ic_map_insert(r, ${key.hash}(&kc), &kc, 0, ${key.eq}, 0, 0);`);
        }
        L.push("}", "return r;");
        return L;
      }
      const copy = (ms: Member[]): string[] =>
        ms.filter((m) => this.needsDeepClone(m.type)).map((m) => `r${m.access} = ${this.cloneExpr(m.type, `v${m.access}`)};`);
      const L = [`${ct} r = v;`];
      if (t.k !== "enum") {
        L.push(...copy(this.members(t)));
      } else {
        L.push("switch (v.tag) {");
        for (const v of t.decl.variants) {
          const lines = copy(this.variantMembers(t, v.name, v.fields));
          if (lines.length === 0) continue;
          L.push(`case ${v.index}:`, ...lines, "break;");
        }
        L.push("default: break;", "}");
      }
      L.push("return r;");
      return L;
    });
  }
}
