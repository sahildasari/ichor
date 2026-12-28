// The JavaScript backend: the checked program as a script that runs on runtime/js/rt.js.
//
// It exists for the website, which has no C compiler to give a program to. `emitJs` starts from
// the same typed tree as the C backend and has to give every program the same behaviour;
// tests/js.mjs compares the two on the test programs. Nothing here may import from Node: the
// page loads this file.
//
// What the C backend does and this one need not: memory is collected, so there are no drops, and
// moving a value is copying a reference to it. What it has to do instead:
//   - integers of 64 bits have two forms, see rt.js
//   - tasks take turns, so a function that may wait is a generator. Which ones may is known only
//     when all code is there; until then the text holds marks (`callOf`, `head`) that `finish`
//     replaces.
//
// This file: instances of functions, scopes, statements. emit_js_expr.ts: expressions, places
// and patterns. emit_js_data.ts: what `deriving` gives. emit_js_builtins.ts: the built-ins.

import { ice } from "./diag.ts";
import type { Span } from "./diag.ts";
import type { TExpr, TStmt, LocalVar } from "./tast.ts";
import { childExprs } from "./tast.ts";
import type { Type, FnInfo, InterfaceInfo, IfaceImpl, Program, TestInfo } from "./types.ts";
import { prune, isCopy, hasTrait, typeStr } from "./types.ts";
import { instantiate } from "./mono.ts";
import { resolveTraitCall } from "./traits.ts";
import { typeKey, identityOf } from "./emit_types.ts";
import { emitInto, emitExpr, placeLater, pattern, binary, valuePlace } from "./emit_js_expr.ts";
import { show } from "./emit_js_data.ts";

/** The program uses something that this backend leaves out. */
export class Unsupported extends Error {
  span: Span;
  constructor(message: string, span: Span) {
    super(message);
    this.span = span;
  }
}

/** A place in the generated code: how to read it, write it, and pass it with `&`. */
export interface Place {
  get: string;
  /** an expression that stores `v` */
  set: (v: string) => string;
  /** what an `inout` parameter receives */
  ref: () => string;
  /** the value, when the place is about to get another one */
  take?: string;
}

/** Text of a str as a JavaScript string: one char per byte of its UTF-8. */
export function jsStr(s: string): string {
  let bytes = "";
  for (const c of s) {
    const u = c.codePointAt(0)!;
    if (u < 0x80) bytes += c;
    else {
      const enc = new TextEncoder().encode(c);
      for (const b of enc) bytes += String.fromCharCode(b);
    }
  }
  return JSON.stringify(bytes);
}

export function isUnit(t0: Type): boolean {
  const k = prune(t0).k;
  return k === "unit" || k === "never" || k === "error";
}

export function isNever(t: Type): boolean {
  return prune(t).k === "never";
}

/** Is a value of this type changed in place, so that the object itself stands for the place? */
export function isDirect(t0: Type): boolean {
  const t = prune(t0);
  if (t.k === "struct" || t.k === "tuple") return !isCopy(t);
  if (t.k === "app") return t.name === "List" || t.name === "Map" || t.name === "Set" || t.name === "Box";
  return t.k === "hasher";
}

/** The destination of a value: a variable, nowhere, or the function's result. */
export type Dest = string | null | typeof RETURN;
export const RETURN = Symbol("return");

interface Scope {
  kind: "fn" | "block" | "loop";
  parent: Scope | null;
  defers: { expr: TExpr; env: Map<InterfaceInfo, string> }[];
  group: string | null;
  /** loops: the variable that `break value` stores to */
  result: string | null;
}

export class JsGen {
  program: Program;
  out: string[] = [];
  private names = new Map<string, string>();
  private queue: (() => void)[] = [];
  private counter = 0;
  /** who calls whom, from the callee to its callers */
  private callers = new Map<string, Set<string>>();
  private waiting = new Set<string>();

  constructor(program: Program) {
    this.program = program;
  }

  fresh(what: string): string {
    return `${what.replace(/[^A-Za-z0-9_]/g, "_")}$${++this.counter}`;
  }

  /** The name of a generated function, made by `make` when it is asked for the first time. */
  helper(key: string, what: string, make: (name: string) => string): string {
    let name = this.names.get(key);
    if (name === undefined) {
      name = this.fresh(what);
      this.names.set(key, name);
      this.out.push(make(name));
    }
    return name;
  }

  // ------------------------------------------------ functions that may wait

  /** `caller` waits if `callee` does. */
  edge(caller: string, callee: string): void {
    let set = this.callers.get(callee);
    if (!set) this.callers.set(callee, (set = new Set()));
    set.add(caller);
  }
  waits(node: string): void {
    this.waiting.add(node);
  }
  /** Start of a call of `node`, to be closed by a parenthesis: `(` or `(yield* `. */
  callOf(node: string): string {
    return `\x01${node}\x02`;
  }
  /** `function` or `function*`. */
  head(node: string): string {
    return `\x03${node}\x02`;
  }
  /** The start of a call from code that cannot wait, to be closed by a parenthesis. */
  syncCallOf(node: string): string {
    return `\x04${node}\x02`;
  }
  /** One of two texts. */
  either(node: string, ifWaits: string, ifNot: string): string {
    return `\x05${node}\x02${ifWaits}\x06${ifNot}\x07`;
  }

  finish(): string {
    const todo = [...this.waiting];
    for (let n = todo.pop(); n !== undefined; n = todo.pop()) {
      for (const c of this.callers.get(n) ?? []) {
        if (this.waiting.has(c)) continue;
        this.waiting.add(c);
        todo.push(c);
      }
    }
    const w = this.waiting;
    return this.out
      .join("\n")
      .replace(/\x05([^\x02]*)\x02([^\x06]*)\x06([^\x07]*)\x07/g, (_m, n: string, a: string, b: string) => (w.has(n) ? a : b))
      .replace(/([\x01\x03\x04])([^\x02]*)\x02/g, (_m, kind: string, n: string) => {
        const yes = w.has(n);
        if (kind === "\x01") return yes ? "(yield* " : "(";
        if (kind === "\x03") return yes ? "function*" : "function";
        return yes ? "$sync(" : "(";
      });
  }

  // ------------------------------------------------ instances

  /** The name of an instance of a function: also its node. */
  fnName(fn0: FnInfo, typeArgs0: Type[] = []): string {
    const { fn, typeArgs } = resolveTraitCall(fn0, typeArgs0);
    const key = `fn ${identityOf(fn)} ${typeArgs.map(typeKey).join(",")}`;
    let name = this.names.get(key);
    if (name === undefined) {
      name = this.fresh((fn.ownerName !== null ? fn.ownerName + "_" : "") + fn.name);
      this.names.set(key, name);
      const id = name;
      this.queue.push(() => this.emitFn(fn, typeArgs, id));
    }
    return name;
  }

  /** The arguments after the declared ones: the place that prelude functions blame, then handlers. */
  extraArgs(fn0: FnInfo, typeArgs: Type[], loc: string, evidence: (i: InterfaceInfo) => string): string[] {
    const { fn } = resolveTraitCall(fn0, typeArgs);
    return [...(fn.module.isPrelude ? [loc] : []), ...fn.uses.map(evidence)];
  }

  private emitFn(fn: FnInfo, typeArgs: Type[], name: string): void {
    const body = instantiate(fn, typeArgs);
    const f = new Fn(this, name, body.ret);
    f.callerLoc = fn.module.isPrelude;
    f.findBoxed(body.body);
    const params = [...(body.selfLocal ? [body.selfLocal] : []), ...body.paramLocals].map((p) => f.param(p));
    if (fn.module.isPrelude) params.push("$loc");
    for (const i of fn.uses) {
      const ev = this.fresh(`ev_${i.name}`);
      f.env.set(i, ev);
      params.push(ev);
    }
    f.body(body.body);
    this.out.push(`${this.head(name)} ${name}(${params.join(", ")}) {\n${f.text()}\n}`);
  }

  private drain(): void {
    for (let job = this.queue.shift(); job !== undefined; job = this.queue.shift()) job();
  }

  // ------------------------------------------------ handlers

  /** The node of an interface method: it waits if the method of any handler does. */
  ifaceNode(iface: InterfaceInfo, method: string): string {
    return `iface ${identityOf(iface)} ${method}`;
  }

  /** A handler as an object with a function per method, for the handler value `self`. `env` gives the handlers its methods use. */
  handler(impl: IfaceImpl, ref: string, self: string, env: (i: InterfaceInfo) => string, isHost: boolean): string {
    const { iface } = impl;
    const takesFn = (m: FnInfo): boolean => m.params.some((p) => prune(p.type).k === "fn");
    const wants = [...iface.methods.values()];
    // a method that takes a function can be entered again through it (SPEC.md §9)
    const callbacks = wants.some(takesFn);
    const mayWrite = wants.some((m) => takesFn(m) && impl.methods.get(m.name)?.self === "inout");
    const lines: string[] = [];
    for (const want of wants) {
      const m = impl.methods.get(want.name) ?? ice(`impl of ${iface.name} lacks ${want.name}`);
      const node = this.ifaceNode(iface, want.name);
      const fn = this.fnName(m);
      this.edge(node, fn);
      const args = want.params.map((_p, i) => `a${i}`);
      const all = [m.self === "inout" ? ref : self, ...args, ...this.extraArgs(m, [], jsStr(`<${iface.name} handler>`), env)];
      const call = `${this.callOf(fn)}${fn}(${all.join(", ")}))`;
      const before: string[] = [];
      let after = "";
      if (callbacks) {
        const at = jsStr(`<${iface.name}.${want.name}>`);
        const writes = m.self === "inout";
        if (writes) before.push(`if (busy.n > 0) $panic("a handler method that modifies its handler was called while the handler was running a callback", ${at});`);
        else if (mayWrite) before.push(`if (busy.w > 0) $panic("a handler method was called while the handler was running a callback of a method that modifies it", ${at});`);
        if (takesFn(want)) {
          before.push(writes ? "busy.n++; busy.w++;" : "busy.n++;");
          after = writes ? "busy.n--; busy.w--;" : "busy.n--;";
        }
      }
      const run = after === "" ? `${before.join(" ")} return ${call};` : `${before.join(" ")} const r = ${call}; ${after} return r;`;
      // handlers take one call at a time: that matters only if a method can wait
      const whole = isHost ? run : this.either(node, `return yield* $exclusive(lock, (function*() { ${run} })());`, run);
      lines.push(`  m_${want.name}: ${this.head(node)} (${args.join(", ")}) { ${whole} },`);
    }
    return `((lock, busy) => ({\n${lines.join("\n")}\n}))($mutex(), { n: 0, w: 0 })`;
  }

  hostHandlers(f: Fn, ifaces: InterfaceInfo[]): string[] {
    const prelude = this.program.prelude;
    return ifaces.map((iface) => {
      const host = prelude?.items.get(`Host${iface.name}`);
      const impl = host && host.kind === "struct" ? iface.impls.get(host) : undefined;
      if (!impl) return ice(`\`${iface.name}\` is not a host interface`);
      const name = this.fresh(`host_${iface.name}`);
      f.line(`const ${name} = ${this.handler(impl, "{}", "{}", () => ice("a host handler uses no other"), true)};`);
      f.env.set(iface, name);
      return name;
    });
  }

  // ------------------------------------------------ the whole program

  main(): string {
    const main = this.program.main ?? ice("no main function");
    const f = new Fn(this, "entry", main.ret);
    const evs = this.hostHandlers(f, main.uses);
    const name = this.fnName(main);
    this.edge("entry", name);
    f.line(`const r = ${this.callOf(name)}${name}(${evs.join(", ")}));`);
    for (const e of main.errors) {
      const shown = hasTrait(e, "Show") ? show(this, e, "r.e") : jsStr(typeStr(e));
      f.line(`if (r instanceof $Err && r.k === ${this.errId(e)}) return new $Err(${shown}, 0);`);
    }
    // `$start` wants a generator, whether or not the program ever waits
    this.waits("entry");
    this.out.push(`${this.head("entry")} entry() {\n${f.text()}\n}`);
    this.drain();
    return `${this.finish()}\nreturn $start(entry);\n`;
  }

  tests(tests: TestInfo[]): string {
    const list = tests.map((t) => {
      if (t.prop) throw new Unsupported("property tests (`prop`) run only with `ichor test` on your machine", t.span);
      const name = this.fresh("test");
      const f = new Fn(this, name, { k: "unit" });
      f.isTest = true;
      const console = this.program.prelude?.items.get("Console");
      if (console?.kind === "interface") this.hostHandlers(f, [console]);
      const body = t.body ?? ice("a test without a body");
      f.findBoxed(body);
      f.body(body);
      this.waits(name);
      this.out.push(`${this.head(name)} ${name}() {\n${f.text()}\n}`);
      return `[${jsStr(t.name)}, ${name}]`;
    });
    this.drain();
    return `${this.finish()}\nreturn $test([${list.join(", ")}]);\n`;
  }

  /** The number of an error type. */
  errId(t: Type): number {
    const key = `err ${typeKey(t)}`;
    let id = this.names.get(key);
    if (id === undefined) this.names.set(key, (id = String(++this.counter)));
    return Number(id);
  }
}

/** The code of one function, test, closure or task. */
export class Fn {
  g: JsGen;
  /** who calls, in the call graph */
  node: string;
  ret: Type;
  lines: string[] = [];
  env = new Map<InterfaceInfo, string>();
  scope: Scope = { kind: "fn", parent: null, defers: [], group: null, result: null };
  isTest = false;
  /** prelude functions report panics where they were called */
  callerLoc = false;
  /** locals that live in an object with a field `v`, because their address is taken */
  boxed = new Set<LocalVar>();
  /** locals that stand for a place elsewhere (besides `inout` parameters) */
  refs = new Set<LocalVar>();

  constructor(g: JsGen, node: string, ret: Type) {
    this.g = g;
    this.node = node;
    this.ret = ret;
  }

  /** A closure or task inside this function: it sees the same variables. */
  inner(node: string, ret: Type): Fn {
    const f = new Fn(this.g, node, ret);
    f.env = new Map(this.env);
    f.callerLoc = this.callerLoc;
    f.boxed = this.boxed;
    f.refs = this.refs;
    return f;
  }

  line(s: string): void {
    this.lines.push(s);
  }
  text(): string {
    return this.lines.join("\n");
  }
  fresh(what = "t"): string {
    return this.g.fresh(what);
  }
  /** Stores a value in a constant, unless it is one already. */
  keep(v: string): string {
    if (isAtom(v)) return v;
    const t = this.fresh();
    this.line(`const ${t} = ${v};`);
    return t;
  }
  /** The lines that `make` writes, and what it returns. */
  capture(make: () => string): { lines: string[]; value: string } {
    const saved = this.lines;
    this.lines = [];
    const value = make();
    const lines = this.lines;
    this.lines = saved;
    return { lines, value };
  }

  loc(span: Span): string {
    if (this.callerLoc) return "$loc";
    return jsStr(`${span.file.path}:${span.file.lineCol(span.start).line}`);
  }

  evidence = (iface: InterfaceInfo): string => this.env.get(iface) ?? ice(`no handler for \`${iface.name}\` in scope`);

  // ------------------------------------------------ variables

  /** Finds the variables whose address is taken with `&`. */
  findBoxed(body: TExpr): void {
    const todo = [body];
    const take = (e: TExpr): void => {
      if (e.kind === "Local" && !isDirect(e.local.type)) this.boxed.add(e.local);
    };
    for (let e = todo.pop(); e !== undefined; e = todo.pop()) {
      if (e.kind === "Call" || e.kind === "CallValue" || e.kind === "IfaceCall" || e.kind === "Builtin") {
        for (const a of e.args) if (a.mode === "inout") take(a.expr);
      } else if (e.kind === "With") {
        for (const b of e.bindings) if (b.byRef) take(b.handler);
      }
      todo.push(...childExprs(e));
    }
  }

  isRef(l: LocalVar): boolean {
    return l.mode === "inout" || this.refs.has(l);
  }
  name(l: LocalVar): string {
    return `${/^[A-Za-z_][A-Za-z0-9_]*$/.test(l.name) ? l.name : "v"}$${l.id}`;
  }
  /** The value of a variable. */
  local(l: LocalVar): string {
    const n = this.name(l);
    return (this.boxed.has(l) || this.isRef(l)) && !isDirect(l.type) ? `${n}.v` : n;
  }
  /** Declares a variable that owns its value. */
  declare(l: LocalVar, v: string): void {
    this.line(this.boxed.has(l) && !this.isRef(l) ? `const ${this.name(l)} = { v: ${v} };` : `let ${this.name(l)} = ${v};`);
  }
  /** Declares a variable that stands for the place that `ref` is. */
  declareRef(l: LocalVar, ref: string): void {
    this.refs.add(l);
    this.line(`const ${this.name(l)} = ${ref};`);
  }
  /** The name of a parameter; one whose address is taken moves to an object first. */
  param(l: LocalVar): string {
    const n = this.name(l);
    if (!this.boxed.has(l) || this.isRef(l)) return n;
    this.line(`const ${n} = { v: ${n}p };`);
    return `${n}p`;
  }

  // ------------------------------------------------ scopes

  enter(kind: Scope["kind"]): Scope {
    this.scope = { kind, parent: this.scope, defers: [], group: null, result: null };
    return this.scope;
  }

  private exitCode(s: Scope, failing: boolean): void {
    if (s.group !== null) {
      this.waits();
      if (failing) this.line(`$cancel(${s.group});`);
      this.line(`yield* $wait(${s.group});`);
    }
    for (let i = s.defers.length - 1; i >= 0; i--) {
      const d = s.defers[i]!;
      const env = this.env;
      this.env = d.env;
      this.line("{");
      this.enter("block");
      emitInto(this, d.expr, null);
      this.leave();
      this.line("}");
      this.env = env;
    }
  }

  /** Falls off the end of the innermost scope. */
  leave(reachable = true): void {
    const s = this.scope;
    if (s.parent !== null) this.scope = s.parent;
    if (reachable) this.exitCode(s, false);
  }

  /** The code that a jump out of the scopes up to `target` has to run first. */
  unwind(target: Scope, failing = false): void {
    const start = this.scope;
    for (let s: Scope | null = start; s !== null; s = s.parent) {
      this.scope = s.parent ?? s;
      this.exitCode(s, failing);
      if (s === target) break;
    }
    this.scope = start;
  }

  outermost(): Scope {
    let s = this.scope;
    while (s.parent !== null) s = s.parent;
    return s;
  }

  loop(): Scope {
    for (let s: Scope | null = this.scope; s !== null; s = s.parent) if (s.kind === "loop") return s;
    return ice("a jump without a loop");
  }

  /** Does leaving the function run nothing? */
  bare(): boolean {
    for (let s: Scope | null = this.scope; s !== null; s = s.parent) if (s.defers.length > 0 || s.group !== null) return false;
    return true;
  }

  return(v: string, failing = false): void {
    if (this.bare()) this.line(`return ${v};`);
    else {
      const r = this.keep(v);
      this.unwind(this.outermost(), failing);
      this.line(`return ${r};`);
    }
  }

  waits(): void {
    this.g.waits(this.node);
  }

  /** The whole body of the function, with its scope. */
  body(e: TExpr): void {
    if (isUnit(this.ret)) {
      emitInto(this, e, null);
      this.leave(!isNever(e.type));
    } else emitInto(this, e, RETURN);
  }
}

/** Safe to mention twice and to evaluate later: a constant made by `keep`, or a literal. */
export function isAtom(v: string): boolean {
  return /^(t\$\d+|-?\d[\w.]*|\(-\d[\w.]*\)|"(?:[^"\\]|\\.)*"|true|false|undefined|\$loc)$/.test(v);
}

// ---------------------------------------------------------------- statements

const COMPARE = new Set(["==", "!=", "<", "<=", ">", ">="]);

/** Does evaluating it run code that can change a variable? */
export function callsOut(e: TExpr): boolean {
  if (e.kind === "Call" || e.kind === "CallValue" || e.kind === "IfaceCall" || e.kind === "Block") return true;
  if (e.kind === "Builtin" && e.args.some((a) => a.mode === "inout")) return true;
  return childExprs(e).some(callsOut);
}

export function emitStmt(f: Fn, s: TStmt): void {
  switch (s.kind) {
    case "Expr":
      emitInto(f, s.expr, null);
      return;

    case "Defer":
      f.scope.defers.push({ expr: s.expr, env: new Map(f.env) });
      return;

    case "Let": {
      if (s.pat.kind === "Bind") {
        f.declare(s.pat.local, emitExpr(f, s.init));
        return;
      }
      if (s.pat.kind === "Wild") {
        emitInto(f, s.init, null);
        return;
      }
      const v = f.keep(emitExpr(f, s.init));
      const p = pattern(f, s.pat, valuePlace(v));
      p.before();
      if (s.else !== null && p.test !== "true") {
        f.line(`if (!${p.test}) {`);
        f.enter("block");
        emitInto(f, s.else, null);
        f.leave(false);
        f.line("}");
      } else if (p.ors) f.line(`${p.test};`);
      p.bind();
      return;
    }

    case "Assign": {
      const { target } = s;
      if (target.kind === "Local" && !f.isRef(target.local)) {
        const n = f.local(target.local);
        if (s.op === null) f.line(`${n} = ${emitExpr(f, s.value)};`);
        else {
          const [a, b] = operandsOf(f, [() => n, () => emitExpr(f, s.value)]);
          f.line(`${n} = ${binary(f, s.op, target.type, a!, b!, s.span)};`);
        }
        return;
      }
      if (target.kind === "Index" && target.coll === "map" && s.op === null) {
        // inserts the key, or overwrites its value
        const map = placeLater(f, target.obj);
        const k = f.keep(emitExpr(f, target.index));
        const v = f.keep(emitExpr(f, s.value));
        f.line(`${map().get}.put(${k}, ${v});`);
        return;
      }
      const place = placeLater(f, target);
      if (s.op === null) {
        const v = f.keep(emitExpr(f, s.value));
        f.line(`${place().set(v)};`);
        return;
      }
      // reads the old value, evaluates the other, then stores
      const p = place();
      const a = callsOut(s.value) ? f.keep(p.get) : p.get;
      const b = emitExpr(f, s.value);
      const v = binary(f, s.op, target.type, a, b, s.span);
      if (callsOut(s.value)) {
        const now = f.keep(v);
        f.line(`${place().set(now)};`);
      } else f.line(`${p.set(v)};`);
      return;
    }

    case "Assert": {
      const c = s.cond;
      const both = c.kind === "Binary" && COMPARE.has(c.op) && hasTrait(c.lhs.type, "Show") && !isUnit(c.lhs.type);
      let left = "null";
      let right = "null";
      let ok: string;
      if (both) {
        const [a, b] = operandsOf(f, [() => emitExpr(f, c.lhs), () => emitExpr(f, c.rhs)]);
        const x = f.keep(a!);
        const y = f.keep(b!);
        ok = binary(f, c.op, c.lhs.type, x, y, c.span);
        left = show(f.g, c.lhs.type, x);
        right = show(f.g, c.lhs.type, y);
      } else ok = emitExpr(f, c);
      f.line(`if (!${ok}) {`);
      f.enter("block");
      const m = s.message === null ? "null" : emitExpr(f, s.message);
      f.line(`$assert_failed(${[jsStr(s.text), f.loc(s.span), left, right, m].join(", ")});`);
      f.leave(false);
      f.line("}");
      return;
    }
  }
}

/**
 * Operands from left to right. One that comes before another that needs statements of its own is
 * stored first; the rest can stay an expression, since JavaScript evaluates in this order.
 */
export function operandsOf(f: Fn, make: (() => string)[]): string[] {
  const out: string[] = [];
  for (const m of make) {
    const at = f.lines.length;
    const v = m();
    if (f.lines.length > at) {
      const stores: string[] = [];
      out.forEach((earlier, i) => {
        if (isAtom(earlier)) return;
        const t = f.fresh();
        stores.push(`const ${t} = ${earlier};`);
        out[i] = t;
      });
      f.lines.splice(at, 0, ...stores);
    }
    out.push(v);
  }
  return out;
}

/** The script for `main`, or for the tests of the entry module; to be run after runtime/js/rt.js. */
export function emitJs(program: Program, what: "run" | "test"): string {
  const g = new JsGen(program);
  return what === "run" ? g.main() : g.tests(program.entry.tests);
}
