// C code for `prop` items (SPEC.md §11): one generator per parameter type, drawing from a tape
// (runtime/ic_tape.h), and one function per property, run by runtime/ic_proptest.c.

import { ice } from "./diag.ts";
import type { CGen } from "./emit.ts";
import { FnGen, fieldName, variantMember, localCName } from "./emit.ts";
import type { TestInfo, PropParam, InterfaceInfo, Type, FieldInfo } from "./types.ts";
import { prune, typeStr, fieldTypeIn } from "./types.ts";
import { typeKey, mangleType, cStrZ } from "./emit_types.ts";
import { DeriveGen } from "./emit_derive.ts";
import { ownLocal } from "./emit_own.ts";
import { emitExpr, emitBlockInto } from "./emit_expr.ts";
import { leaveScope } from "./emit_scope.ts";
import { hostEvidence } from "./emit_caps.ts";
import { variantOrder, isRecursive } from "./check_prop.ts";

/** `Show` for counterexamples: the same text, with `str` and `char` values quoted. */
class CounterexampleShow extends DeriveGen {
  protected override showKind = "dshow";

  override showStmt(out: string, t: Type, value: string): string {
    const k = prune(t).k;
    if (k === "str") return `ic_pt_show_str(${out}, ${value});`;
    if (k === "char") return `ic_pt_show_char(${out}, ${value});`;
    return super.showStmt(out, t, value);
  }
}

export class PropGen {
  g: CGen;
  show: CounterexampleShow;
  bodies: string[] = [];
  private done = new Set<string>();

  constructor(g: CGen) {
    this.g = g;
    this.show = new CounterexampleShow(g);
  }

  /** Name of the `T f(ic_tape *t)` that generates a value of a composite type. */
  private generator(t: Type): string {
    const name = this.g.cname(`gen:${typeKey(t)}`, `ic_gen_${mangleType(t)}`);
    if (this.done.has(name)) return name;
    this.done.add(name);
    const ct = this.g.ctype(t);
    const sig = `static ${ct} ${name}(ic_tape *t)`;
    this.g.protos.push(`${sig};`);
    const L = this.generatorBody(t, ct);
    this.bodies.push(`${sig} { /* ${typeStr(t)} */\n${L.map((l) => "  " + l).join("\n")}\n}`);
    return name;
  }

  /** A C expression generating a value of type `t0`; each use draws anew. */
  private gen(t0: Type): string {
    const t = prune(t0);
    switch (t.k) {
      case "int": {
        const ct = this.g.ctype(t);
        if (t.bits === 64) return t.signed ? "ic_tape_i64(t)" : "ic_tape_u64(t)";
        const limit = `INT${t.bits}`;
        return t.signed
          ? `(${ct})ic_tape_i64_in(t, ${limit}_MIN, ${limit}_MAX)`
          : `(${ct})ic_tape_u64_in(t, 0, U${limit}_MAX)`;
      }
      case "float":
        return t.bits === 32 ? "ic_tape_f32(t)" : "ic_tape_f64(t)";
      case "bool":
        return "ic_tape_bool(t, 0.5)";
      case "char":
        return "ic_tape_char(t)";
      case "unit":
        return "0";
      case "str":
      case "tuple":
      case "struct":
      case "enum":
      case "app":
        return `${this.generator(t)}(t)`;
      default:
        return ice(`no generator for ${typeStr(t)}`);
    }
  }

  private generatorBody(t: Type, ct: string): string[] {
    const derive = this.g.derive;
    const loop = "for (uint64_t i = 0; ic_tape_more(t, i, 0, IC_TAPE_NO_MAX); i++) {";
    if (t.k === "str") {
      return [`ic_str r = IC_STR("", 0);`, loop, "  ic_str_push_char(&r, ic_tape_char(t));", "}", "return r;"];
    }
    if (t.k === "app") {
      const et = this.g.ctype(t.args[0]!);
      if (t.name === "Box") return [`${et} v = ${this.gen(t.args[0]!)};`, `return ic_box_new(&v, sizeof(${et}));`];
      if (t.name === "List") {
        return ["ic_list r = {0, 0, 0};", loop, `  ${et} e = ${this.gen(t.args[0]!)};`, "  ic_list_push(&r, &e, sizeof e);", "}", "return r;"];
      }
      // a key drawn twice is one entry: the second key and value are destroyed
      const key = derive.keyFns(t.args[0]!);
      const isMap = t.name === "Map";
      const vt = isMap ? this.g.ctype(t.args[1]!) : "";
      const L = [`ic_map *r = ic_map_new(sizeof(${et}), ${isMap ? `sizeof(${vt})` : "0"});`, loop];
      L.push(`  ${et} k = ${this.gen(t.args[0]!)};`);
      if (isMap) L.push(`  ${vt} v = ${this.gen(t.args[1]!)};`);
      L.push(`  if (ic_map_find(r, ${key.hash}(&k), &k, ${key.eq}, 0)) {`);
      const drops = [derive.dropStmt(t.args[0]!, "k"), isMap ? derive.dropStmt(t.args[1]!, "v") : ""];
      L.push(...drops.filter((d) => d !== "").map((d) => "    " + d));
      L.push("  } else {", `    ic_map_insert(r, ${key.hash}(&k), &k, ${isMap ? "&v" : "0"}, ${key.eq}, 0, 0);`, "  }", "}", "return r;");
      return L;
    }
    const L = [`${ct} r;`, "memset(&r, 0, sizeof r);"];
    const fill = (fields: FieldInfo[], access: (f: FieldInfo, i: number) => string, pad = ""): void => {
      fields.forEach((f, i) => {
        const ft = fieldTypeIn(t as Extract<Type, { k: "struct" | "enum" }>, f);
        L.push(`${pad}r${access(f, i)} = ${this.gen(ft)};`);
      });
    };
    if (t.k === "tuple") {
      t.elems.forEach((e, i) => L.push(`r._${i} = ${this.gen(e)};`));
    } else if (t.k === "struct") {
      // a span per value of a recursive type lets a tree shrink to one of its subtrees
      const span = isRecursive(t);
      if (span) L.push("ic_tape_span_begin(t);");
      fill(t.decl.fields, (f) => `.${fieldName(f.name)}`);
      if (span) L.push("ic_tape_span_end(t);");
    } else if (t.k === "enum") {
      const span = isRecursive(t);
      const order = variantOrder(t);
      if (span) L.push("ic_tape_span_begin(t);");
      L.push(`switch (ic_tape_draw(t, ${order.length - 1})) {`);
      order.forEach((v, n) => {
        L.push(n === order.length - 1 ? "default:" : `case ${n}:`, `  r.tag = ${v.index};`);
        fill(v.fields, (f) => `.u.${variantMember(v.name)}.${fieldName(f.name)}`, "  ");
        L.push("  break;");
      });
      L.push("}");
      if (span) L.push("ic_tape_span_end(t);");
    }
    L.push("return r;");
    return L;
  }

  /** Declares and generates one parameter. */
  private param(f: FnGen, p: PropParam): void {
    const t = prune(p.type);
    let value: string;
    if (p.range !== null && t.k === "int") {
      const wide = t.signed ? "i64" : "u64";
      const ct = t.signed ? "int64_t" : "uint64_t";
      const lo = f.alias(p.type, emitExpr(f, p.range.lo));
      const hi = f.alias(p.type, emitExpr(f, p.range.hi));
      const last = `ic_pt_range_${wide}(${lo}, ${hi}, ${p.range.inclusive}, ${f.loc(p.range.span)})`;
      value = `(${this.g.ctype(t)})ic_tape_${wide}_in(t, ${lo}, (${ct})${last})`;
    } else {
      value = this.gen(p.type);
    }
    f.declLocal(p.local, value);
    ownLocal(f, p.local);
  }

  /** The functions of one `prop`; returns the name of its `void f(void)` test case. */
  emit(t: TestInfo, cname: string, console: InterfaceInfo[]): void {
    const body = `${cname}_body`;
    const sig = `static void ${body}(ic_tape *t)`;
    this.g.protos.push(`${sig};`);
    const f = new FnGen(this.g, { k: "unit" }, t.module.file.path);
    f.isTest = true;
    if (console.length > 0) hostEvidence(f, console);
    f.line("(void)t;");
    for (const p of t.prop!.params) this.param(f, p);
    // the arguments are shown before the body, which may move them or panic
    f.open("if (ic_pt_reporting()) {");
    for (const p of t.prop!.params) {
      const s = f.fresh("ic_shown");
      f.line(`ic_str ${s} = IC_STR("", 0);`);
      f.line(this.show.showStmt(`&${s}`, p.type, localCName(p.local)));
      f.line(`ic_pt_arg(${cStrZ(p.local.name)}, ${s});`);
    }
    f.close();
    const diverges = prune(t.body!.type).k === "never";
    emitBlockInto(f, t.body!, null);
    leaveScope(f, !diverges);
    this.g.bodies.push(`${sig} { /* prop ${cStrZ(t.name)} */\n${f.out.join("\n")}\n}`);
    this.g.protos.push(`static void ${cname}(void);`);
    this.g.bodies.push(`static void ${cname}(void) {\n  ic_pt_check(${cStrZ(t.name)}, ${body});\n}`);
  }
}
