// Per-type helper functions in the generated C: Show, Eq, Ord (three-way compare) and clone.
// Primitives map to runtime functions or C operators; tuples, structs and enums get a
// generated function the first time one is needed. (User `impl`s of these traits will hook in
// here when traits land: look the impl up before falling back to the structural version.)

import { ice } from "./diag.ts";
import type { Type, FieldInfo } from "./types.ts";
import { prune, typeStr } from "./types.ts";
import { mangleType, cBytes } from "./emit_types.ts";
import type { CGen } from "./emit.ts";
import { fieldName, variantMember } from "./emit.ts";

type Aggregate = Extract<Type, { k: "tuple" | "struct" | "enum" }>;

function isAggregate(t: Type): t is Aggregate {
  return t.k === "tuple" || t.k === "struct" || t.k === "enum";
}

export class DeriveGen {
  g: CGen;
  protos: string[] = [];
  bodies: string[] = [];
  private done = new Set<string>();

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

  /** The members of an aggregate as (label, C accessor suffix, type). */
  private members(t: Aggregate): { label: string; access: string; type: Type }[] {
    if (t.k === "tuple") return t.elems.map((e, i) => ({ label: String(i), access: `._${i}`, type: e }));
    if (t.k === "struct") return t.decl.fields.map((f) => ({ label: f.name, access: `.${fieldName(f.name)}`, type: f.type }));
    return ice("members of an enum");
  }

  private variantAccess(vname: string, f: FieldInfo): string {
    return `.u.${variantMember(vname)}.${fieldName(f.name)}`;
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
        return `${this.showFn(t)}(${out}, ${value});`;
      default:
        return ice(`no Show for ${typeStr(t)}`);
    }
  }

  private lit(out: string, text: string): string {
    const { lit, len } = cBytes(text);
    return `ic_str_push_bytes(${out}, ${lit}, ${len});`;
  }

  private showFn(t: Aggregate): string {
    const name = `ic_show_${mangleType(t)}`;
    const ct = this.g.ctype(t);
    return this.define(name, `static void ${name}(ic_str *out, ${ct} v)`, () => {
      const L: string[] = [];
      if (t.k === "tuple") {
        L.push(this.lit("out", "("));
        t.elems.forEach((e, i) => {
          if (i > 0) L.push(this.lit("out", ", "));
          L.push(this.showStmt("out", e, `v._${i}`));
        });
        L.push(this.lit("out", t.elems.length === 1 ? ",)" : ")"));
        return L;
      }
      const fields = (name0: string, shape: "unit" | "tuple" | "struct", fs: FieldInfo[], acc: (f: FieldInfo) => string): void => {
        if (shape === "unit" || fs.length === 0) {
          L.push(this.lit("out", name0));
          return;
        }
        L.push(this.lit("out", shape === "tuple" ? `${name0}(` : `${name0} { `));
        fs.forEach((f, i) => {
          if (i > 0) L.push(this.lit("out", ", "));
          if (shape === "struct") L.push(this.lit("out", `${f.name}: `));
          L.push(this.showStmt("out", f.type, `v${acc(f)}`));
        });
        L.push(this.lit("out", shape === "tuple" ? ")" : " }"));
      };
      if (t.k === "struct") {
        fields(t.decl.name, "struct", t.decl.fields, (f) => `.${fieldName(f.name)}`);
        return L;
      }
      L.push("switch (v.tag) {");
      for (const v of t.decl.variants) {
        L.push(`case ${v.index}:`);
        fields(v.name, v.shape, v.fields, (f) => this.variantAccess(v.name, f));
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
        return `${this.eqFn(t)}(${a}, ${b})`;
      default:
        return ice(`no Eq for ${typeStr(t)}`);
    }
  }

  private eqFn(t: Aggregate): string {
    const name = `ic_eq_${mangleType(t)}`;
    const ct = this.g.ctype(t);
    return this.define(name, `static bool ${name}(${ct} a, ${ct} b)`, () => {
      const all = (ms: { access: string; type: Type }[]): string =>
        ms.length === 0 ? "true" : ms.map((m) => this.eqExpr(m.type, `a${m.access}`, `b${m.access}`)).join(" && ");
      if (t.k !== "enum") return [`return ${all(this.members(t))};`];
      const L = ["if (a.tag != b.tag) return false;", "switch (a.tag) {"];
      for (const v of t.decl.variants) {
        if (v.fields.length === 0) continue;
        L.push(`case ${v.index}: return ${all(v.fields.map((f) => ({ access: this.variantAccess(v.name, f), type: f.type })))};`);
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
      case "enum":
        return `${this.cmpFn(t)}(${a}, ${b})`;
      default:
        return ice(`no Ord for ${typeStr(t)}`);
    }
  }

  private cmpFn(t: Aggregate): string {
    const name = `ic_cmp_${mangleType(t)}`;
    const ct = this.g.ctype(t);
    return this.define(name, `static int ${name}(${ct} a, ${ct} b)`, () => {
      const seq = (ms: { access: string; type: Type }[]): string[] =>
        ms.flatMap((m) => [`c = ${this.cmpExpr(m.type, `a${m.access}`, `b${m.access}`)};`, "if (c != 0) return c;"]);
      const L = ["int c = 0;", "(void)c;"];
      if (t.k !== "enum") {
        L.push(...seq(this.members(t)), "return 0;");
        return L;
      }
      L.push("if (a.tag != b.tag) return a.tag < b.tag ? -1 : 1;", "switch (a.tag) {");
      for (const v of t.decl.variants) {
        if (v.fields.length === 0) continue;
        L.push(`case ${v.index}:`);
        L.push(...seq(v.fields.map((f) => ({ access: this.variantAccess(v.name, f), type: f.type }))));
        L.push("break;");
      }
      L.push("default: break;", "}", "return 0;");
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
        return this.needsDeepClone(t) ? `${this.cloneFn(t)}(${a})` : a;
      default:
        return a;
    }
  }

  private needsDeepClone(t0: Type): boolean {
    const t = prune(t0);
    switch (t.k) {
      case "str":
        return true;
      case "tuple":
        return t.elems.some((e) => this.needsDeepClone(e));
      case "struct":
        return t.decl.fields.some((f) => this.needsDeepClone(f.type));
      case "enum":
        return t.decl.variants.some((v) => v.fields.some((f) => this.needsDeepClone(f.type)));
      default:
        return false;
    }
  }

  private cloneFn(t: Aggregate): string {
    const name = `ic_clone_${mangleType(t)}`;
    const ct = this.g.ctype(t);
    return this.define(name, `static ${ct} ${name}(${ct} v)`, () => {
      const copy = (ms: { access: string; type: Type }[]): string[] =>
        ms.filter((m) => this.needsDeepClone(m.type)).map((m) => `r${m.access} = ${this.cloneExpr(m.type, `v${m.access}`)};`);
      const L = [`${ct} r = v;`];
      if (t.k !== "enum") {
        L.push(...copy(this.members(t)));
      } else {
        L.push("switch (v.tag) {");
        for (const v of t.decl.variants) {
          const lines = copy(v.fields.map((f) => ({ access: this.variantAccess(v.name, f), type: f.type })));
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

export { isAggregate };
