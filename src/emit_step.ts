// Steps and frames, for `ichor replay` with `--trace` and `--step` (SPEC.md §13, design/step-back.md). Only a program built
// with `trace` gets any of this; for all others each function here does nothing.
//
// A function of the program has a frame, `ic_fr`, which knows its caller's. `IC_STEP(site)` before each step counts it and
// stores where the function is, so that a call made during the step can say where it came from (runtime/ic_step.h).
//
// The frame also has the addresses of the function's variables and of their drop flags, each stored where the variable gets
// its value. A site is a constant with the variables that are in scope there, and a type is described by a constant too, so
// that the runtime can print a variable without running code of the program.

import type { TArg, TExpr, TStmt, LocalVar } from "./tast.ts";
import type { FieldInfo, FnInfo, ModuleInfo, Type } from "./types.ts";
import { fieldTypeIn, prune } from "./types.ts";
import type { Span } from "./diag.ts";
import type { CGen, FnGen } from "./emit.ts";
import { fieldName, variantMember } from "./emit.ts";
import type { EScope } from "./emit_scope.ts";
import { cStrZ, typeKey } from "./emit_types.ts";

/** Expressions that are no step of their own, because their parts are. */
const MADE_OF_STEPS = new Set<TExpr["kind"]>(["Block", "If", "IfLet", "Match", "Loop", "While", "WhileLet", "ForRange", "ForEach", "Group"]);

/** Expressions that can contain steps and be part of a larger step. */
const CAN_HOLD_STEPS = new Set<TExpr["kind"]>([...MADE_OF_STEPS, "Catch", "With"]);

/** Do the functions of this module have steps? Not those of the prelude and of `std/`. */
export function hasSteps(m: ModuleInfo): boolean {
  return !m.isPrelude && !m.name.startsWith("std.");
}

/** The name of a function in a trace: `parse`, `Item.parse`, `shop.Item.parse` in another module than the entry. */
export function traceName(fn: FnInfo): string {
  // (the `ownerName` of a trait's method is made up, with the trait in it)
  const owner = fn.impl !== undefined && fn.ownerName !== null ? fn.ownerName.replace(/_as_\w+$/, "") : fn.ownerName;
  const name = owner !== null ? `${owner}.${fn.name}` : fn.name;
  return fn.module.name === "main" ? name : `${fn.module.name}.${name}`;
}

/** What a function with steps keeps while its code is emitted. */
export interface Frame {
  name: string;
  /** the line that makes the frame, written when the number of slots is known */
  line: number;
  slots: number;
  /** the slot with the address of each variable, and of its flag */
  at: Map<LocalVar, number>;
  live: Map<LocalVar, number>;
}

/** First in the C function of `f`, if it has steps: its frame, which ends with the C function. */
export function enterFrame(f: FnGen, name: string): void {
  f.stepName = name;
  f.frame = { name, line: f.out.length, slots: 0, at: new Map(), live: new Map() };
  f.line("");
}

/** What the code of a closure or a task that is written in `f` is called, if it has steps. */
export function enterInner(f: FnGen, kind: "closure" | "task", cf: FnGen): void {
  if (f.stepName !== null) enterFrame(cf, `${kind} in ${f.stepName.replace(/^(closure|task) in /, "")}`);
}

/** When all of the C function is emitted. */
export function finishFrame(f: FnGen): void {
  if (f.frame !== null) f.out[f.frame.line] = `  IC_FRAME(${cStrZ(f.frame.name)}, ${Math.max(f.frame.slots, 1)});`;
}

/** The variable has its value, so from here on it can be shown. */
export function seeLocal(f: FnGen, l: LocalVar): void {
  if (f.frame === null || l.hidden === true || l.name === "_") return;
  const slot = f.frame.slots++;
  f.frame.at.set(l, slot);
  f.line(`ic_v[${slot}] = (void *)&${f.local(l)};`);
}

/** The variable owns its value while the C variable `flag` is true. */
export function seeFlag(f: FnGen, l: LocalVar, flag: string): void {
  if (f.frame === null || !f.frame.at.has(l)) return;
  const slot = f.frame.slots++;
  f.frame.live.set(l, slot);
  f.line(`ic_v[${slot}] = &${flag};`);
}

/** The site of a step at `span`: its line, and the variables in scope here, innermost first. One that is hidden by another of its name has none. */
function siteAt(f: FnGen, span: Span): string {
  const vars: string[] = [];
  const names = new Set<string>();
  const add = (l: LocalVar): void => {
    const at = f.frame!.at.get(l);
    if (at === undefined) return;
    const name = names.has(l.name) ? "" : l.name;
    names.add(l.name);
    vars.push(`{${cStrZ(name)}, &${f.g.steps.typeOf(l.type)}, ${at}, ${f.frame!.live.get(l) ?? -1}}`);
  };
  for (let s: EScope | null = f.scope; s !== null; s = s.parent) s.locals.toReversed().forEach(add);
  [...f.captured.keys()].reverse().forEach(add);
  return f.g.steps.site(f.loc(span), vars);
}

/** The C expression for one step at `span`. */
export function stepCode(f: FnGen, span: Span): string {
  f.steps++;
  return `IC_STEP(${siteAt(f, span)})`;
}

/** The step that begins here: what follows belongs to it, until the next one or `endStep`. */
export function step(f: FnGen, span: Span): void {
  if (f.stepName === null) return;
  const code = stepCode(f, span);
  f.line(`${code};`);
  f.site = code.slice("IC_STEP(".length, -1);
}

/** First in the body of every loop. */
export function round(f: FnGen): void {
  if (f.stepName !== null) f.line("IC_ROUND();");
}

/** Nothing more of the current step follows, so no code has to put its site back. */
export function endStep(f: FnGen): void {
  f.site = null;
}

/** A statement, the value of a block, or the body of an arm or a closure: a step, unless its parts are. */
export function stepOf(f: FnGen, e: TExpr): void {
  while (e.kind === "NeverTo") e = e.inner;
  if (MADE_OF_STEPS.has(e.kind)) endStep(f);
  else step(f, e.span);
}

export function stepOfStmt(f: FnGen, s: TStmt): void {
  if (s.kind === "Expr") stepOf(f, s.expr);
  else step(f, s.span);
}

/**
 * Emits `e` with `emit`. If steps in it changed the function's site, the one of the step around it is put back:
 * in `match x { .. } + g()` the call of `g` belongs to the line of the whole.
 */
export function around<T>(f: FnGen, e: TExpr, emit: () => T): T {
  if (f.stepName === null || !CAN_HOLD_STEPS.has(e.kind)) return emit();
  const site = f.site;
  const before = f.steps;
  const value = emit();
  if (site !== null && f.steps !== before) f.line(`IC_AT(${site});`);
  f.site = site;
  return value;
}

// ---------------------------------------------------------------- values that are being changed

/**
 * `call` is a C expression for a call of the runtime, the prelude or `std/`, which have no steps. If it changes one of its
 * arguments and can run code of the program meanwhile, that argument is marked for as long as it runs.
 */
export function whileBusy(f: FnGen, args: TArg[], c: string[], callsBack: boolean, call: string): string {
  if (f.stepName === null || !args.some((a) => a.mode === "inout")) return call;
  if (!callsBack && args.every((a) => f.g.steps.isPlain(a.expr.type))) return call;
  const marks = args.flatMap((a, i) => (a.mode === "inout" ? [`IC_BUSY(${f.fresh("busy")}, ${c[i]!}, sizeof(${f.g.ctype(a.expr.type)}));`] : []));
  return `({ ${marks.join(" ")} ${call}; })`;
}

/** The handler at `at` can be changed by any task that is started while it handles; for the rest of this C block it is shown only when none runs. */
export function markShared(f: FnGen, type: Type, at: string): void {
  if (f.stepName !== null && f.g.concurrent) f.line(`IC_SHARED(${f.fresh("busy")}, ${at}, sizeof(${f.g.ctype(type)}));`);
}

// ---------------------------------------------------------------- constants

/** The sites and the descriptions of types of a program. */
export class StepTables {
  private g: CGen;
  private sites = new Map<string, string>();
  private types = new Map<string, string>();
  private protos: string[] = [];
  private bodies: string[] = [];
  /** types for which the program implements a trait itself, or "any" if one of them is built in */
  private handMade: Set<unknown> | null = null;

  constructor(g: CGen) {
    this.g = g;
  }

  /** The C constants, to be put after the types. */
  text(): string[] {
    return [...this.protos, ...this.bodies];
  }

  site(where: string, vars: string[]): string {
    const value = `{${where}, ${vars.length}, ${vars.length > 0 ? `(const ic_var[]){${vars.join(", ")}}` : "0"}}`;
    let name = this.sites.get(value);
    if (name === undefined) {
      name = `ic_site_${this.sites.size}`;
      this.sites.set(value, name);
      this.bodies.push(`static const ic_site ${name} = ${value};`);
    }
    return name;
  }

  /** The constant that describes a type. */
  typeOf(t0: Type): string {
    const t = prune(t0);
    const key = typeKey(t);
    let name = this.types.get(key);
    if (name === undefined) {
      name = `ic_type_${this.types.size}`;
      this.types.set(key, name);
      this.protos.push(`static const ic_type ${name};`); // types can be recursive
      this.bodies.push(`static const ic_type ${name} = {${this.describe(t)}};`);
    }
    return name;
  }

  private describe(t: Type): string {
    const ct = this.g.ctype(t);
    const head = (kind: string, name = ""): string => `.kind = IC_KIND_${kind}, .size = sizeof(${ct}), .name = ${cStrZ(name)}`;
    switch (t.k) {
      case "int":
        return head(t.name.startsWith("u") ? "UINT" : "INT");
      case "float":
      case "bool":
      case "char":
      case "str":
        return head(t.k.toUpperCase());
      case "unit":
      case "never":
      case "error":
        return head("UNIT");
      case "app": {
        if (t.name !== "List" && t.name !== "Box" && t.name !== "Map" && t.name !== "Set") return head("OPAQUE", t.name.toLowerCase());
        const [a, b] = t.args.map((x) => `&${this.typeOf(x)}`);
        return `${head(t.name.toUpperCase())}, .a = ${a}${b === undefined ? "" : `, .b = ${b}`}`;
      }
      case "tuple": {
        const members = t.elems.map((e, i) => this.member(ct, "", String(i), `_${i}`, e));
        return `${head("TUPLE")}, ${this.members(members)}`;
      }
      case "struct": {
        const members = t.decl.fields.map((x) => this.member(ct, "", x.name, fieldName(x.name), fieldTypeIn(t, x)));
        return `${head("STRUCT", t.decl.name)}, ${this.members(members)}`;
      }
      case "enum": {
        const variants = t.decl.variants.map((v) => {
          const members = v.fields.map((x: FieldInfo) => this.member(ct, `u.${variantMember(v.name)}.`, x.name, fieldName(x.name), fieldTypeIn(t, x)));
          return `{.name = ${cStrZ(v.name)}, .shape = IC_SHAPE_${v.shape.toUpperCase()}, ${this.members(members)}}`;
        });
        return `${head("ENUM", t.decl.name)}, .count = ${variants.length}, .variants = (const ic_variant[]){${variants.join(", ") || "{0}"}}`;
      }
      default:
        return head("OPAQUE", t.k === "fn" ? "function" : t.k);
    }
  }

  private member(ct: string, path: string, label: string, name: string, t: Type): string {
    return `{${cStrZ(label)}, offsetof(${ct}, ${path}${name}), &${this.typeOf(t)}}`;
  }

  private members(list: string[]): string {
    return `.count = ${list.length}, .members = ${list.length > 0 ? `(const ic_member[]){${list.join(", ")}}` : "0"}`;
  }

  /** Can nothing that is done with a value of this type run code of the program? */
  isPlain(t0: Type, seen = new Set<string>()): boolean {
    const t = prune(t0);
    const key = typeKey(t);
    if (seen.has(key)) return true;
    seen.add(key);
    if (this.handMade === null) {
      this.handMade = new Set();
      for (const m of this.g.program.modules) {
        for (const trait of m.traits.values()) {
          for (const impl of trait.impls) {
            const target = prune(impl.target);
            if (hasSteps(impl.module)) this.handMade.add(target.k === "struct" || target.k === "enum" ? target.decl : "any");
          }
        }
      }
    }
    if (this.handMade.has("any")) return false;
    switch (t.k) {
      case "fn":
        return false;
      case "tuple":
        return t.elems.every((e) => this.isPlain(e, seen));
      case "app":
        return t.args.every((a) => this.isPlain(a, seen));
      case "struct":
        return !this.handMade.has(t.decl) && t.decl.hand === undefined && t.decl.fields.every((x) => this.isPlain(fieldTypeIn(t, x), seen));
      case "enum":
        return !this.handMade.has(t.decl) && t.decl.hand === undefined && t.decl.variants.every((v) => v.fields.every((x) => this.isPlain(fieldTypeIn(t, x), seen)));
      default:
        return true;
    }
  }
}
