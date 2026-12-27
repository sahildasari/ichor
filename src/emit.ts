// C code generation: typed tree -> one C translation unit.
//
//   emit.ts          CGen (whole-program state: types, helpers, function queue), FnGen (one body)
//   mono.ts          the typed body of one instance of a generic function
//   emit_types.ts    name mangling, C type names, literals
//   emit_derive.ts   generated Show / Eq / Ord / clone helpers per type
//   emit_scope.ts    lexical scopes and the single scope-exit path (defers now, drops in M2)
//   emit_expr.ts     expressions (one handler per node kind) and evaluation order
//   emit_stmt.ts     statements
//   emit_pattern.ts  pattern tests and bindings
//
// Ichor evaluates left to right; C does not promise that. `emitOperands` (emit_expr.ts) puts
// operands into temporaries wherever C's unspecified order could be observed.

import type { FastLoop } from "./emit_loop.ts";
import { ice } from "./diag.ts";
import type { Span } from "./diag.ts";
import type { TExpr, LocalVar } from "./tast.ts";
import type { Type, Program, FnInfo, TestInfo, NominalInfo, StructType, EnumType } from "./types.ts";
import { prune, isCopy, typeStr, fieldTypeIn } from "./types.ts";
import { instantiate } from "./mono.ts";
import type { FnBody } from "./mono.ts";
import { mangleType, mangleFn, primCType, cStrZ, typeKey, identityOf } from "./emit_types.ts";
import type { EScope } from "./emit_scope.ts";
import { newScope, leaveScope } from "./emit_scope.ts";
import { emitBlockInto } from "./emit_expr.ts";
import { DeriveGen } from "./emit_derive.ts";
import { PropGen } from "./emit_prop.ts";
import { resolveTraitCall } from "./traits.ts";
import { ownLocal } from "./emit_own.ts";
import { errsOfFn, resultCType, emitFallibleBody, emitEntry } from "./emit_errors.ts";
import { evidenceParams, bindFnEvidence, hostEvidence } from "./emit_caps.ts";
import type { Frame } from "./emit_step.ts";
import { StepTables, enterFrame, finishFrame, hasSteps, seeLocal, traceName } from "./emit_step.ts";
import { usesTasks } from "./emit_task.ts";

export interface EmitOptions {
  /** "program": call `main`; "test": run the `test` blocks */
  mode: "program" | "test";
  /** can the run be recorded and replayed? if so, what identifies the source (ic_record.h) */
  recordAs: string | null;
  /** count steps and keep frames, for `ichor replay --trace` (emit_step.ts) */
  trace?: boolean;
}

/** One function instance to generate: a function and the type arguments for its generic parameters. */
interface FnInstance {
  fn: FnInfo;
  typeArgs: Type[];
  cname: string;
  /** see KnownCode; empty for an ordinary instance */
  known: KnownCode;
  /** how many instances for known closures lead to this one */
  depth: number;
}

/**
 * For the parameters (by index) that every caller of an instance passes the same closure or
 * named function: the C function behind it. The instance calls that directly, and gcc can
 * expand it in place; the environment still arrives in the parameter.
 */
export type KnownCode = Map<number, string>;

/** A function that passes a new closure to itself would need instances without end. */
const MAX_KNOWN_DEPTH = 3;

/** Instances of generic functions per program; past this something recurses without end. */
const MAX_INSTANCES = 20000;

/**
 * gcc optimises code that runs once for size, and with link-time optimisation it extends that to
 * the loops of whatever `main` calls once: they are then not vectorised.
 */
const HOT_MAIN = "__attribute__((hot)) ";

/** Longest readable part of a generated C name. */
const MAX_CNAME = 160;

export class CGen {
  program: Program;
  /** struct / union definitions, in dependency order */
  typeDefs: string[] = [];
  private typeNames = new Map<string, string>();
  protos: string[] = [];
  bodies: string[] = [];
  derive: DeriveGen;
  props: PropGen;
  /** the program starts threads: handler calls are serialised and tests run one per process */
  concurrent: boolean;
  /** the functions of the program have steps and frames (emit_step.ts) */
  stepping = false;
  /** the constants that steps refer to */
  steps: StepTables;
  private queue: FnInstance[] = [];
  private requested = new Map<string, FnInstance>();

  constructor(program: Program) {
    this.program = program;
    this.derive = new DeriveGen(this);
    this.props = new PropGen(this);
    this.steps = new StepTables(this);
    this.concurrent = usesTasks(program);
  }

  // ------------------------------------------------------------ names

  private cnames = new Map<string, string>();
  private usedCNames = new Set<string>();

  /**
   * The C name of the global thing identified by `key`: the readable `preferred` name, with a
   * suffix when another thing already took it (mangled names are not injective: `f<i64>` and
   * a function called `f_of1_i64` spell the same). Every generated global goes through here.
   */
  cname(key: string, preferred: string): string {
    let name = this.cnames.get(key);
    if (name === undefined) {
      // the name of a deeply nested type spells out all of it: keep C identifiers short
      if (preferred.length > MAX_CNAME) preferred = `${preferred.slice(0, MAX_CNAME)}_etc`;
      name = preferred;
      for (let n = 2; this.usedCNames.has(name); n++) name = `${preferred}_x${n}`;
      this.usedCNames.add(name);
      this.cnames.set(key, name);
    }
    return name;
  }

  /** The name of a generated helper (`kind` = show, eq, ...) for a type. */
  helperName(kind: string, t: Type): string {
    return this.cname(`${kind}:${typeKey(t)}`, `ic_${kind}_${mangleType(t)}`);
  }

  // ------------------------------------------------------------ types

  /** The C type for an Ichor type; emits its definition on first use. */
  ctype(t0: Type): string {
    const t = prune(t0);
    const prim = primCType(t);
    if (prim !== null) return prim;
    const key = typeKey(t);
    const known = this.typeNames.get(key);
    if (known) return known;
    const name = this.cname(`t:${key}`, `ic_t_${mangleType(t)}`);
    this.typeNames.set(key, name);
    switch (t.k) {
      case "tuple": {
        // field types first: C needs complete types for by-value members
        const fields = t.elems.map((e, i) => `  ${this.ctype(e)} _${i};`);
        this.typeDefs.push(`typedef struct ${name} {\n${fields.join("\n")}\n} ${name};`);
        break;
      }
      case "struct": {
        const fields = t.decl.fields.map((f) => `  ${this.ctype(fieldTypeIn(t, f))} ${fieldName(f.name)};`);
        if (fields.length === 0) fields.push("  uint8_t _empty;");
        this.typeDefs.push(`typedef struct ${name} {\n${fields.join("\n")}\n} ${name}; /* ${typeStr(t)} */`);
        break;
      }
      case "enum": {
        const members: string[] = [];
        for (const v of t.decl.variants) {
          if (v.fields.length === 0) continue;
          const fs = v.fields.map((f) => `${this.ctype(fieldTypeIn(t, f))} ${fieldName(f.name)};`).join(" ");
          members.push(`    struct { ${fs} } ${variantMember(v.name)};`);
        }
        const union = members.length ? `\n  union {\n${members.join("\n")}\n  } u;` : "";
        this.typeDefs.push(`typedef struct ${name} {\n  uint32_t tag;${union}\n} ${name}; /* ${typeStr(t)} */`);
        break;
      }
      default:
        ice(`no C type for ${typeStr(t)}`);
    }
    return name;
  }

  // ------------------------------------------------------------ functions

  /** The C name of a function instance; schedules its body for generation. */
  fnName(fn: FnInfo, typeArgs: Type[] = [], known: KnownCode = new Map(), depth = 0): string {
    // a trait method: the impl's method for this `Self`, or the trait's default body
    if (fn.trait) ({ fn, typeArgs } = resolveTraitCall(fn, typeArgs));
    if (depth > MAX_KNOWN_DEPTH) known = new Map();
    const codes = [...known].map(([i, code]) => `#${i}=${code}`).join("");
    const cname = this.cname(`f:${identityOf(fn)}<${typeArgs.map(typeKey).join(",")}>${codes}`, mangleFn(fn, typeArgs));
    if (!this.requested.has(cname)) {
      if (this.requested.size >= MAX_INSTANCES) {
        ice(`more than ${MAX_INSTANCES} function instances: \`${fn.name}\` is probably instantiated with ever larger types`, fn.span);
      }
      const inst = { fn, typeArgs: typeArgs.map(prune), cname, known, depth: known.size > 0 ? depth : 0 };
      this.requested.set(cname, inst);
      this.queue.push(inst);
    }
    return cname;
  }

  /** Does a call of `fn` pass the caller's location (prelude functions report panics there)? */
  takesCallerLoc(fn: FnInfo, typeArgs: Type[]): boolean {
    return (fn.trait ? resolveTraitCall(fn, typeArgs).fn : fn).module.isPrelude;
  }

  private signature(inst: FnInstance, body: FnBody): string {
    // a function with an error set returns a tagged result (emit_errors.ts)
    const errs = errsOfFn(inst.fn, inst.typeArgs);
    const ret = errs.length > 0 ? resultCType(this, body.ret, errs) : this.retType(body.ret);
    const params: string[] = [];
    if (body.selfLocal) params.push(this.paramDecl(body.selfLocal));
    for (const p of body.paramLocals) params.push(this.paramDecl(p));
    // prelude functions report panics at their caller: see FnGen.loc
    if (inst.fn.module.isPrelude) params.push("const char *ic_caller");
    // handler evidence for the `uses` clause (emit_caps.ts)
    params.push(...evidenceParams(inst.fn));
    // not `static`: an unused user function must not produce a C warning
    return `${ret} ${inst.cname}(${params.length ? params.join(", ") : "void"})`;
  }

  retType(t: Type): string {
    const k = prune(t).k;
    return k === "unit" || k === "never" || k === "error" ? "void" : this.ctype(t);
  }

  paramDecl(local: LocalVar): string {
    const ty = this.ctype(local.type);
    return local.mode === "inout" || isRefParam(local) ? `${ty} *${localCName(local)}` : `${ty} ${localCName(local)}`;
  }

  private emitFn(inst: FnInstance): void {
    const { fn } = inst;
    if (fn.body === null) ice(`function ${fn.name} has no checked body`, fn.span);
    const body = instantiate(fn, inst.typeArgs);
    const sig = this.signature(inst, body);
    // internal linkage and the `inline` hint: all of the program is this one translation unit
    this.protos.push(`static inline ${sig};`);
    const f = new FnGen(this, body.ret, fn.module.file.path, fn.module.isPrelude);
    if (this.stepping && hasSteps(fn.module) && fn.generated !== true) enterFrame(f, traceName(fn));
    f.errs = errsOfFn(fn, inst.typeArgs);
    f.knownDepth = inst.depth;
    for (const [i, code] of inst.known) f.knownCode.set(body.paramLocals[i]!, code);
    bindFnEvidence(f, fn);
    for (const p of [...(body.selfLocal ? [body.selfLocal] : []), ...body.paramLocals]) {
      f.scope.locals.push(p);
      seeLocal(f, p);
    }
    // an `own` parameter belongs to the callee, which destroys it unless it moves it on
    for (const p of [...(body.selfLocal ? [body.selfLocal] : []), ...body.paramLocals]) {
      if (p.mode === "own") ownLocal(f, p);
    }
    if (fn.module.isPrelude) f.line("(void)ic_caller;");
    f.emitBody(body.body);
    finishFrame(f);
    const what = inst.typeArgs.length ? ` /* ${fn.name}<${inst.typeArgs.map(typeStr).join(", ")}> */` : "";
    this.bodies.push(`static inline ${sig} {${what}\n${f.out.join("\n")}\n}`);
  }

  private emitTest(t: TestInfo, index: number): string {
    const cname = `ic_test_${index}`;
    const console = this.program.prelude?.items.get("Console");
    const caps = console && console.kind === "interface" ? [console] : [];
    if (t.prop) {
      this.props.emit(t, cname, caps);
      return cname;
    }
    const sig = `static void ${cname}(void)`;
    this.protos.push(`${sig};`);
    const f = new FnGen(this, { k: "unit" }, t.module.file.path);
    f.isTest = true;
    // a test body implicitly uses `Console` (captured by the runner)
    if (caps.length > 0) hostEvidence(f, caps);
    f.emitBody(t.body!);
    this.bodies.push(`${sig} { /* test ${cStrZ(t.name)} */\n${f.out.join("\n")}\n}`);
    return cname;
  }

  private drain(): void {
    while (this.queue.length > 0) this.emitFn(this.queue.shift()!);
  }

  generate(opts: EmitOptions): string {
    const program = this.program;
    this.stepping = opts.trace === true;
    let entry: string;
    // every non-generic user function is generated, used or not, so that its C is always
    // compiled; generic functions and the prelude are generated on demand
    for (const m of program.modules) {
      if (m.isPrelude) continue;
      for (const fn of m.fns) {
        if (fn.generics.length === 0 && fn.body !== null) this.fnName(fn);
      }
    }
    this.drain();
    if (opts.mode === "test") {
      const cases: string[] = [];
      for (const m of program.modules) {
        m.tests.forEach((t) => {
          if (t.body === null) return;
          const cname = this.emitTest(t, cases.length);
          cases.push(`  {${cStrZ(t.name)}, ${cname}},`);
        });
      }
      this.drain();
      entry =
        `static const ic_test_case ic_tests[] = {\n${cases.join("\n")}\n  {0, 0}\n};\n\n` +
        HOT_MAIN + `int main(int argc, char **argv) {\n  ic_rt_init(argc, argv);\n  ic_pt_args(argc, argv);\n` +
        (this.concurrent ? "  ic_test_isolate(ic_task_is_task, ic_task_live);\n" : "") +
        `  return ic_test_main(argc, argv, ic_tests, ${cases.length});\n}\n`;
    } else {
      if (!program.main) ice("no main function");
      entry =
        HOT_MAIN + `int main(int argc, char **argv) {\n  ic_rt_init(argc, argv);\n` +
        (this.stepping ? "  ic_step_init();\n" : "") +
        (opts.recordAs !== null ? `  ic_record_init("${opts.recordAs}");\n` : "") +
        `  return ${emitEntry(this)}();\n}\n`;
      this.drain();
    }
    const parts = [
      "/* Generated by the Ichor compiler. Do not edit. */",
      '#include "ic_rt.h"',
      '#include "ic_proptest.h"',
      '#include "ic_conc.h"',
      ...(opts.recordAs !== null ? ['#include "ic_record.h"'] : []),
      ...(this.stepping ? [...(this.concurrent ? [] : ["#define IC_STEP_ALONE"]), '#include "ic_step.h"'] : []),
      "",
      "/* Valid Ichor that gcc -Wall questions: `x == x` (the NaN test) and a function that",
      "   always calls itself. These are properties of the source program, not of this file. */",
      "#pragma GCC diagnostic ignored \"-Wtautological-compare\"",
      "#pragma GCC diagnostic ignored \"-Winfinite-recursion\"",
      "",
      "/* ---- types ---- */",
      ...this.typeDefs,
      ...this.steps.text(),
      "",
      // function prototypes first: a derived helper calls the method of a hand-written impl
      "/* ---- functions ---- */",
      ...this.protos,
      "",
      "/* ---- derived helpers ---- */",
      ...this.derive.protos,
      ...this.props.show.protos,
      ...this.derive.bodies,
      ...this.props.show.bodies,
      ...this.props.bodies,
      "",
      ...this.bodies.map((b) => b + "\n"),
      entry,
    ];
    return parts.join("\n");
  }
}

export function emitProgram(program: Program, opts: EmitOptions): string {
  return new CGen(program).generate(opts);
}

/** C member name of a struct field (prefixed: Ichor field names may be C keywords). */
export function fieldName(name: string): string {
  return /^[0-9]/.test(name) ? `_${name}` : `f_${name}`;
}

/** C union member holding the fields of an enum variant (prefixed: `NULL`, `EOF` are macros). */
export function variantMember(name: string): string {
  return `v_${name}`;
}

/**
 * Is this local a read parameter passed by pointer? A read parameter (or `self`) of a type
 * that is not `Copy` borrows the caller's value: the C parameter is a pointer to it, so
 * nothing is copied (SPEC.md §6). `Copy` types are passed by value. The caller side of this
 * convention is `emitArgs(f, args, true)` in emit_expr.ts.
 */
export function isRefParam(l: LocalVar): boolean {
  if (l.mode !== "read" || (l.origin !== "param" && l.origin !== "self")) return false;
  return !passedByValue(l.type);
}

/** Is a read argument of this type passed by value (a `Copy` type, or nothing at all)? */
export function passedByValue(t: Type): boolean {
  const k = prune(t).k;
  return k === "unit" || k === "never" || k === "error" || isCopy(t);
}

/** C identifier of a local variable: unique in the program, so shadowing needs no care. */
export function localCName(local: LocalVar): string {
  // every generated global starts with `ic_`: a local that does too gets a prefix of its own,
  // or `ic_f_main__foo` with id 3 would hide the function `foo_3`
  const name = local.name === "_" ? "v" : local.name.startsWith("ic_") ? `l_${local.name}` : local.name;
  return `${name}_${local.id}`;
}

/** Emits the body of one function (or test). */
export class FnGen {
  g: CGen;
  out: string[] = [];
  private depth = 1;
  private nextTmp = 0;
  private temps = new Set<string>();
  ret: Type;
  /** source path, for panic locations */
  path: string;
  /** innermost scope */
  scope: EScope;
  /** the function's outermost scope: `return` exits through here */
  fnScope: EScope;
  /** panics are reported at the caller's location, passed in as the C parameter `ic_caller` */
  callerLoc: boolean;
  /** drop flags of the owned locals of types that need destroying (emit_own.ts) */
  flags = new Map<LocalVar, string>();
  /** the error set of the function (SPEC.md §8); non-empty: it returns a tagged result */
  errs: Type[] = [];
  /** the unchecked copy of a range loop is being emitted: its accesses (emit_loop.ts) */
  fast: FastLoop | null = null;
  /** the C function behind a parameter of a `fn` type (KnownCode), and behind the temporaries that hold closures */
  knownCode = new Map<LocalVar, string>();
  tempCode = new Map<string, string>();
  knownDepth = 0;
  /** a test body: an error escaping through `?` / `raise` fails the test */
  isTest = false;
  /** with steps (emit_step.ts): the function's name in a trace, else null */
  stepName: string | null = null;
  /** the step that the code being emitted belongs to; null where none or where nothing depends on it */
  site: string | null = null;
  frame: Frame | null = null;
  /** how many steps have been emitted */
  steps = 0;

  constructor(g: CGen, ret: Type, path: string, callerLoc = false) {
    this.g = g;
    this.ret = ret;
    this.path = path;
    this.callerLoc = callerLoc;
    this.scope = this.fnScope = newScope("fn", null);
  }

  line(s: string): void {
    this.out.push("  ".repeat(this.depth) + s);
  }

  open(s: string): void {
    this.line(s);
    this.depth++;
  }

  close(s = "}"): void {
    this.depth--;
    this.line(s);
  }

  /**
   * Runs `f` collecting the lines it emits instead of writing them. Used where code must be
   * placed conditionally (short-circuit operators, loop conditions).
   */
  capture<T>(f: () => T): { value: T; lines: string[] } {
    const saved = this.out;
    this.out = [];
    try {
      const value = f();
      return { value, lines: this.out };
    } finally {
      this.out = saved;
    }
  }

  splice(lines: string[], extraDepth = 0): void {
    const pad = "  ".repeat(extraDepth);
    for (const l of lines) this.out.push(pad + l);
  }

  fresh(prefix = "t"): string {
    const name = `${prefix}${this.nextTmp++}`;
    this.temps.add(name);
    return name;
  }

  isTemp(s: string): boolean {
    return this.temps.has(s);
  }

  /**
   * Declares a temporary (uninitialised) and returns its name. It owns nothing yet: call
   * `noteTemp` once it holds a value.
   */
  declTemp(type: Type, prefix = "t"): string {
    const name = this.fresh(prefix);
    this.line(`${this.g.ctype(type)} ${name};`);
    return name;
  }

  /** Stores a freshly made value in a new named temporary, which owns it. */
  spill(type: Type, value: string): string {
    const name = this.fresh();
    this.line(`${this.g.ctype(type)} ${name} = ${value};`);
    this.noteTemp(name, type);
    return name;
  }

  /**
   * Stores a value in a new named temporary that does NOT own it: a shallow copy of a value
   * that is borrowed, or whose ownership is handed on at once.
   */
  alias(type: Type, value: string): string {
    const name = this.fresh();
    this.line(`${this.g.ctype(type)} ${name} = ${value};`);
    return name;
  }

  /**
   * Makes the current scope the owner of an initialised temporary: it is destroyed when the
   * scope is left, unless something takes it first (emit_own.ts).
   */
  noteTemp(name: string, type: Type): void {
    if (this.g.derive.needsDrop(type)) this.scope.temps.push({ name, type });
  }

  /** In the C function of a closure: the lvalue of each captured variable (a slot of the environment). */
  captured = new Map<LocalVar, string>();

  /** The C lvalue of a local variable. */
  local(l: LocalVar): string {
    const c = this.captured.get(l);
    if (c !== undefined) return c;
    return l.mode === "inout" || isRefParam(l) ? `(*${localCName(l)})` : localCName(l);
  }

  /** Declares a local in the current scope. */
  declLocal(l: LocalVar, init: string | null): void {
    this.scope.locals.push(l);
    const ty = this.g.ctype(l.type);
    const name = localCName(l);
    this.line(init === null ? `${ty} ${name};` : `${ty} ${name} = ${init};`);
    // locals may be unused; keep the C free of warnings
    this.line(`(void)${name};`);
    seeLocal(this, l);
  }

  /** "file:line" of a span as a C string literal, for panics. */
  loc(span: Span): string {
    if (this.callerLoc) return "ic_caller";
    const { line } = span.file.lineCol(span.start);
    return cStrZ(`${span.file.path}:${line}`);
  }

  emitBody(body: TExpr): void {
    if (this.errs.length > 0) {
      emitFallibleBody(this, body);
      return;
    }
    const rk = prune(this.ret).k;
    const hasValue = rk !== "unit" && rk !== "never" && rk !== "error";
    const diverges = prune(body.type).k === "never";
    let dest: string | null = null;
    if (hasValue && !diverges) {
      dest = "ic_ret";
      this.line(`${this.g.ctype(this.ret)} ic_ret;`);
    }
    emitBlockInto(this, body, dest);
    leaveScope(this, !diverges);
    if (dest !== null) this.line("return ic_ret;");
    else if (hasValue) this.line("__builtin_unreachable();");
  }
}

export type { NominalInfo, StructType, EnumType };
