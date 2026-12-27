// Code generation for capabilities (SPEC.md §9): handler evidence passed as hidden parameters.
//
// Evidence for an interface is a `const ic_ev *` (runtime/ic_rt.h): the handler value, the
// table of its impl's methods, and the evidence that impl's own methods use.
//
//   fn f() uses A, B          ->  RET ic_f_f(.., const ic_ev *ic_ev_A, const ic_ev *ic_ev_B)
//   A.method(x)               ->  ((const ic_vt_A *)ev->vt)->m_method(ev, x)
//   with A = h { body }       ->  { T h_ = h; ic_ev ev = {&h_, &ic_vtab_A__T, env}; body }
//
// Each function body (`FnGen`) has an *evidence environment*: for every interface usable at
// the point being generated, the C expression of its evidence (`evidence(f, iface)`). It
// starts as the function's hidden parameters; `with` extends it for its body. This is what
// makes handler scoping lexical: a callee gets the evidence current at the call, and an impl
// method that itself `uses` an interface gets the evidence that was current at the `with`
// that installed its handler (captured in `env`, so a handler can wrap an outer one).
// A closure emitter must capture `evidence(f, iface)` for the interfaces its body uses.

import { ice } from "./diag.ts";
import type { TExpr } from "./tast.ts";
import type { Type, FnInfo, InterfaceInfo, IfaceImpl, ParamInfo } from "./types.ts";
import { prune, isCopy, nominalType } from "./types.ts";
import type { CGen, FnGen } from "./emit.ts";
import { localCName, passedByValue } from "./emit.ts";
import { takeNow, ownLocal } from "./emit_own.ts";
import { mangleNominal, identityOf, cStrZ } from "./emit_types.ts";
import { enterScope, leaveScope } from "./emit_scope.ts";
import { emitExpr, emitInto, emitArgs, emitPlace, isUnitLike } from "./emit_expr.ts";
import { resultCType, widen } from "./emit_errors.ts";
import { markShared } from "./emit_step.ts";

// ---------------------------------------------------------------- the evidence environment

const EVIDENCE = new WeakMap<FnGen, Map<InterfaceInfo, string>>();

function env(f: FnGen): Map<InterfaceInfo, string> {
  let m = EVIDENCE.get(f);
  if (!m) EVIDENCE.set(f, (m = new Map()));
  return m;
}

/** The C expression (a `const ic_ev *`) of the handler for `iface` at the point being generated. */
export function evidence(f: FnGen, iface: InterfaceInfo): string {
  const ev = env(f).get(iface);
  if (ev === undefined) return ice(`no handler for \`${iface.name}\` in scope during code generation`);
  return ev;
}

/**
 * Remembers the handlers in scope here: the result runs a generator with these handlers in
 * scope again, wherever in the function it is called (deferred expressions: emit_scope.ts).
 */
export function inEvidenceOf(f: FnGen): (body: () => void) => void {
  const here = env(f);
  return (body) => {
    const current = env(f);
    EVIDENCE.set(f, here);
    body();
    EVIDENCE.set(f, current);
  };
}

function ifaceCName(iface: InterfaceInfo): string {
  return `${iface.module.cname}__${iface.name}`;
}

function evParam(iface: InterfaceInfo): string {
  return `ic_ev${identityOf(iface)}_${iface.name}`;
}

/** The hidden C parameters of a function: one per interface of its `uses` clause. */
export function evidenceParams(fn: FnInfo): string[] {
  return fn.uses.map((u) => `const ic_ev *${evParam(u)}`);
}

/** Starts the body of `fn`: its evidence environment is its hidden parameters. */
export function bindFnEvidence(f: FnGen, fn: FnInfo): void {
  for (const u of fn.uses) env(f).set(u, evParam(u));
}

/** The hidden arguments of a call of `fn`: the current evidence of each interface it uses. */
export function evidenceArgs(f: FnGen, fn: FnInfo): string[] {
  return fn.uses.map((u) => evidence(f, u));
}

// ---------------------------------------------------------------- method tables

interface CapState {
  vtTypes: Map<InterfaceInfo, string>;
  vtables: Map<IfaceImpl, string>;
}
const STATE = new WeakMap<CGen, CapState>();

function state(g: CGen): CapState {
  let s = STATE.get(g);
  if (!s) STATE.set(g, (s = { vtTypes: new Map(), vtables: new Map() }));
  return s;
}

function methodRet(g: CGen, m: FnInfo): string {
  return m.errors.length > 0 ? resultCType(g, m.ret, m.errors) : g.retType(m.ret);
}

/** The parameter ABI of emit.ts (isRefParam): `inout`, and read parameters of types that are not Copy, are pointers. */
function byPointer(p: ParamInfo): boolean {
  return p.mode === "inout" || (p.mode === "read" && !passedByValue(p.type));
}

function paramCType(g: CGen, p: ParamInfo): string {
  return byPointer(p) ? `${g.ctype(p.type)} *` : g.ctype(p.type);
}

/** Every interface with a handler in scope at the point being generated, with its evidence. */
export function evidenceInScope(f: FnGen): [InterfaceInfo, string][] {
  return [...env(f)];
}

/** Makes `expr` the evidence for `iface` in `f` (closure bodies: emit_closure.ts). */
export function setEvidence(f: FnGen, iface: InterfaceInfo, expr: string): void {
  env(f).set(iface, expr);
}

/** The C type of an interface's method table: one function pointer per method. */
function vtableType(g: CGen, iface: InterfaceInfo): string {
  const st = state(g);
  const known = st.vtTypes.get(iface);
  if (known) return known;
  const name = g.cname(`vt:${identityOf(iface)}`, `ic_vt_${ifaceCName(iface)}`);
  st.vtTypes.set(iface, name);
  const fields: string[] = [];
  for (const m of iface.methods.values()) {
    const ps = ["const ic_ev *", ...m.params.map((p) => paramCType(g, p))];
    fields.push(`  ${methodRet(g, m)} (*m_${m.name})(${ps.join(", ")});`);
  }
  if (fields.length === 0) fields.push("  uint8_t _empty;");
  g.typeDefs.push(`typedef struct ${name} {\n${fields.join("\n")}\n} ${name}; /* interface ${iface.name} */`);
  return name;
}

/** Does the method take a function value (which may use capabilities: a borrowed closure)? */
function takesFn(m: FnInfo): boolean {
  return m.params.some((p) => prune(p.type).k === "fn");
}

function hasCallback(iface: InterfaceInfo): boolean {
  return [...iface.methods.values()].some(takesFn);
}

/**
 * The method table of one `impl Interface for Type` (generated on first use). Each entry is
 * a thunk that unpacks the evidence: the receiver from `ev->self`, and from `ev->env` the
 * evidence the impl's method itself uses.
 */
function vtableFor(g: CGen, impl: IfaceImpl): string {
  const st = state(g);
  const known = st.vtables.get(impl);
  if (known) return known;
  const iface = impl.iface;
  const VT = vtableType(g, iface);
  const name = g.cname(`vtab:${identityOf(impl)}`, `ic_vtab_${ifaceCName(iface)}__for__${mangleNominal(impl.decl)}`);
  const base = name.slice("ic_vtab_".length);
  st.vtables.set(impl, name);
  const self = g.ctype(nominalType(impl.decl, []));
  const out: string[] = [];
  const thunks: string[] = [];
  for (const want of iface.methods.values()) {
    const m = impl.methods.get(want.name);
    if (!m) return ice(`impl ${iface.name} for ${impl.decl.name} lacks ${want.name}`);
    const thunk = `ic_thunk_${base}__${want.name}`;
    thunks.push(thunk);
    const ps = ["const ic_ev *ev", ...want.params.map((p, i) => `${paramCType(g, p)}${byPointer(p) ? "" : " "}a${i}`)];
    // the receiver follows the same ABI: a pointer unless the handler type is Copy
    const selfByValue = m.self !== "inout" && passedByValue(nominalType(impl.decl, []));
    const args = [selfByValue ? `*(${self} *)ev->self` : `(${self} *)ev->self`, ...want.params.map((_p, i) => `a${i}`)];
    // a panic inside a prelude handler is reported here: the call site is not known to the thunk
    if (m.module.isPrelude) args.push(cStrZ(`<${iface.name} handler>`));
    for (const u of m.uses) args.push(`ev->env[${impl.uses.indexOf(u)}]`);
    const call = `${g.fnName(m)}(${args.join(", ")})`;
    const ret = methodRet(g, want);
    const body: string[] = ["  (void)ev;"];
    // calls of one handler from several tasks take turns (the real host handlers hold no
    // state and are thread-safe: locking them would make concurrent sleeps wait in line)
    const locked = g.concurrent && !(impl.decl.module.isPrelude && impl.decl.name.startsWith("Host"));
    if (want.errors.length === 0) {
      body.push(isUnitLike(want.ret) ? `  ${call};` : `  return ${call};`);
    } else if (m.errors.length === 0) {
      // the impl cannot fail: wrap its value in a successful result
      body.push(`  ${ret} r = {0};`, isUnitLike(want.ret) ? `  ${call};` : `  r.u.ok = ${call};`, "  return r;");
    } else {
      const mine = resultCType(g, m.ret, m.errors);
      if (mine === ret) body.push(`  return ${call};`);
      else {
        // the impl declares fewer error types than the interface: widen its result
        body.push(`  ${mine} t = ${call};`, `  ${ret} r = {0};`);
        body.push("  if (t.tag == 0) {", isUnitLike(want.ret) ? "  }" : "    r.u.ok = t.u.ok;\n  }", "  else {");
        for (const l of widen(g, "t", "r", m.errors)) body.push("    " + l);
        body.push("  }", "  return r;");
      }
    }
    // a method that takes a function value can be re-entered through it (see `ic_ev.busy`)
    const calls = takesFn(want);
    const writes = m.self === "inout" && hasCallback(iface);
    // can some method of this impl modify the handler while it runs a callback?
    const mayWrite = [...iface.methods.values()].some((w) => takesFn(w) && impl.methods.get(w.name)?.self === "inout");
    const names = ["ev", ...want.params.map((_p, i) => `a${i}`)];
    const define = (fn: string, lines: string[]): void => {
      out.push(`static ${ret} ${fn}(${ps.join(", ")}) {\n${lines.join("\n")}\n}`);
    };
    /** the body of a function that runs `inner` between `before` and `after`, returning its value */
    const around = (inner: string, before: string[], after: string[]): string[] => {
      const run = `${inner}(${names.join(", ")})`;
      if (ret === "void") return [...before, `  ${run};`, ...after];
      return [...before, `  ${ret} r_run = ${run};`, ...after, "  return r_run;"];
    };
    let lines = body;
    if (calls || writes || mayWrite) {
      define(`${thunk}_run`, body);
      const before: string[] = [];
      if (writes) {
        const msg = cStrZ(`<${iface.name}.${want.name}>`);
        before.push(`  if (ev->busy && *ev->busy) ic_panic("a handler method that modifies its handler was called while the handler was running a callback", ${msg});`);
      }
      else if (mayWrite) {
        const msg = cStrZ(`<${iface.name}.${want.name}>`);
        before.push(`  if (ev->busy && (*ev->busy & IC_BUSY_WRITER)) ic_panic("a handler method was called while the handler was running a callback of a method that modifies it", ${msg});`);
      }
      const step = writes ? "IC_BUSY_WRITER" : "1u";
      if (calls) before.push(`  if (ev->busy) *ev->busy += ${step};`);
      lines = around(`${thunk}_run`, before, calls ? [`  if (ev->busy) *ev->busy -= ${step};`] : []);
    }
    if (locked) {
      // the `busy` count is read and written under the handler's lock
      define(`${thunk}_unlocked`, lines);
      lines = around(`${thunk}_unlocked`, ["  ic_handler_lock(ev->self);"], ["  ic_handler_unlock(ev->self);"]);
    }
    define(thunk, lines);
  }
  out.push(`static const ${VT} ${name} = {${thunks.length ? thunks.join(", ") : "0"}};`);
  g.bodies.push(out.join("\n"));
  return name;
}

// ---------------------------------------------------------------- host handlers

/**
 * Declares the real handler of each given host interface in `f` and makes it the evidence
 * for the interface. Returns the evidence expressions, in order. Used for `main` (every host
 * interface) and for test bodies (`Console`).
 */
export function hostEvidence(f: FnGen, ifaces: InterfaceInfo[]): string[] {
  const prelude = f.g.program.prelude;
  return ifaces.map((iface) => {
    const host = prelude?.items.get(`Host${iface.name}`);
    const impl = host && host.kind === "struct" ? iface.impls.get(host) : undefined;
    if (!host || host.kind !== "struct" || !impl || iface.module !== prelude) {
      return ice(`\`${iface.name}\` is not a host interface: it has no handler outside \`with\``);
    }
    const h = f.fresh("host");
    const ev = f.fresh("ev");
    f.line(`${f.g.ctype(nominalType(host, []))} ${h} = {0};`);
    f.line(`const ic_ev ${ev} = {(void *)&${h}, &${vtableFor(f.g, impl)}, 0, 0};`);
    f.line(`(void)${ev};`); // the body may not use the interface
    env(f).set(iface, `(&${ev})`);
    return `(&${ev})`;
  });
}

// ---------------------------------------------------------------- expressions

/** `Interface.method(args)` as a C call expression through the handler in scope. */
export function ifaceCallString(f: FnGen, e: Extract<TExpr, { kind: "IfaceCall" }>): string {
  const ev = evidence(f, e.iface);
  const args = emitArgs(f, e.args, true);
  return `((const ${vtableType(f.g, e.iface)} *)${ev}->vt)->m_${e.method.name}(${[ev, ...args].join(", ")})`;
}

export function emitIfaceCall(f: FnGen, e: Extract<TExpr, { kind: "IfaceCall" }>): string {
  const call = ifaceCallString(f, e);
  if (isUnitLike(e.type)) {
    f.line(`${call};`);
    return "0";
  }
  // a value of a move type lands in a named temporary
  return isCopy(e.type) ? call : f.spill(e.type, call);
}

function withInto(f: FnGen, e: Extract<TExpr, { kind: "With" }>, dest: string | null): void {
  f.open("{");
  enterScope(f, "block");
  const outer = env(f);
  const inner = new Map(outer);
  for (const b of e.bindings) {
    let self: string;
    if (b.byRef) {
      self = `&${emitPlace(f, b.handler)}`;
    } else {
      if (b.local === null) return ice("a by-value handler without its variable", e.span);
      // the handler lives in a local of the block: it is kept alive (and dropped) with it
      // (OWNERSHIP: the handler is moved into it, and the block's scope destroys it)
      f.declLocal(b.local, takeNow(f, b.handler));
      ownLocal(f, b.local);
      self = `&${localCName(b.local)}`;
    }
    // the handlers the impl's own methods use are the ones in scope here, outside the block
    let captured = "0";
    if (b.impl.uses.length > 0) {
      captured = f.fresh("env");
      f.line(`const ic_ev *const ${captured}[] = {${b.impl.uses.map((u) => evidence(f, u)).join(", ")}};`);
    }
    markShared(f, b.handler.type, self);
    const ev = f.fresh("ev");
    let busy = "0";
    if (hasCallback(b.iface)) {
      const n = f.fresh("busy");
      f.line(`uint32_t ${n} = 0;`);
      busy = `&${n}`;
    }
    f.line(`const ic_ev ${ev} = {(void *)${self}, &${vtableFor(f.g, b.impl)}, ${captured}, ${busy}};`);
    f.line(`(void)${ev};`); // the body may not use the interface
    inner.set(b.iface, `(&${ev})`);
  }
  EVIDENCE.set(f, inner);
  emitInto(f, e.body, dest);
  EVIDENCE.set(f, outer);
  leaveScope(f, prune(e.type).k !== "never");
  f.close();
}

export function emitWith(f: FnGen, e: Extract<TExpr, { kind: "With" }>): string {
  if (isUnitLike(e.type)) {
    withInto(f, e, null);
    return "0";
  }
  const t = f.declTemp(e.type);
  withInto(f, e, t);
  f.noteTemp(t, e.type);
  return t;
}

export type { Type };
