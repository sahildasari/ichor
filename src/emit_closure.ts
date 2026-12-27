// Code generation for function values (SPEC.md §10).
//
// C representation (runtime/ic_rt.h): every `fn(..) -> R` value is an `ic_closure`, a code
// pointer plus an environment pointer; the code takes the environment as its first parameter.
//   - a closure literal becomes a C function `ic_cl_<n>` and an environment struct `ic_env_<n>`
//     with one slot per captured variable. Non-escaping: the struct lives on the stack of the
//     enclosing function and its slots point at the variables. Escaping: the struct is a heap
//     block whose slots hold the captured values (copied, or moved for move types; a
//     `borrowed` capture is a pointer to the variable, which outlives the closure).
//     Inside `ic_cl_<n>` a captured variable is the slot (`FnGen.captured`).
//   - a named function used as a value gets a thunk `ic_thunk_<name>` that drops the environment.
// A closure inside a generic function is generated once per instance of that function.
// An escaping environment has a generated destructor (`ic_env_hdr.drop`) and clone function.
// A closure that modifies a captured value which owns memory can hold references into it
// while it runs, so it must not be re-entered (a struct holding the closure can be handed to
// the closure itself): its environment has a `busy` flag, and a second entry panics.

import { ice } from "./diag.ts";
import type { TExpr, LocalVar, Capture } from "./tast.ts";
import type { Type, FnType } from "./types.ts";
import { prune, makeSubst, substType } from "./types.ts";
import type { CGen } from "./emit.ts";
import { FnGen, localCName, passedByValue } from "./emit.ts";
import { emitExpr, emitArgs, isUnitLike } from "./emit_expr.ts";
import { enterFrame, finishFrame, seeLocal, stepOf } from "./emit_step.ts";
import { ownLocal } from "./emit_own.ts";
import { errsOfFn, resultCType, widen } from "./emit_errors.ts";
import { typeKey } from "./emit_types.ts";
import { flattenErrs } from "./errsets.ts";
import { evidence, evidenceInScope, setEvidence } from "./emit_caps.ts";

interface State {
  closures: number;
  thunks: Map<string, string>;
}
const states = new WeakMap<CGen, State>();
function state(g: CGen): State {
  let s = states.get(g);
  if (!s) states.set(g, (s = { closures: 0, thunks: new Map() }));
  return s;
}

/** The C type of the code behind a value of this `fn` type, as a cast: `R (*)(void *, A, B *)`. */
export function codeType(g: CGen, t: FnType): string {
  // the parameter ABI of emit.ts (isRefParam): a read parameter of a type that is not Copy is a pointer
  const ps = t.params.map((p) => (byPointer(p.mode, p.type) ? `${g.ctype(p.type)} *` : g.ctype(p.type)));
  return `${cReturn(g, t.ret, flattenErrs(t.errs))} (*)(${["void *", ...ps].join(", ")})`;
}

/** The C return type: a tagged result when there is an error set (emit_errors.ts). */
function cReturn(g: CGen, ret: Type, errs: Type[]): string {
  return errs.length > 0 ? resultCType(g, ret, errs) : g.retType(ret);
}

/** The body of a thunk that returns a `want` result, around a call of a function failing with `mine`. */
function thunkBody(g: CGen, call: string, ret: Type, mine: Type[], want: Type[]): string {
  if (want.length === 0) return isUnitLike(ret) ? `  ${call}` : `  return ${call}`;
  const R = resultCType(g, ret, want);
  if (mine.length === 0) {
    // the function cannot fail: its value is a successful result
    const made = isUnitLike(ret) ? `  ${call}` : `  r.u.ok = ${call}`;
    return `  ${R} r = {0};\n${made}\n  return r;`;
  }
  const own = resultCType(g, ret, mine);
  if (own === R) return `  return ${call}`;
  const ok = isUnitLike(ret) ? "  if (t.tag == 0) return r;" : "  if (t.tag == 0) { r.u.ok = t.u.ok; return r; }";
  return [`  ${own} t = ${call}`, `  ${R} r = {0};`, ok, ...widen(g, "t", "r", mine).map((l) => "  " + l), "  return r;"].join("\n");
}

function byPointer(mode: string | null, type: Type): boolean {
  return mode === "inout" || ((mode === "read" || mode === null) && !passedByValue(type));
}

export function emitFnRef(f: FnGen, e: Extract<TExpr, { kind: "FnRef" }>): string {
  const g = f.g;
  const fn = e.fn;
  const cname = g.fnName(fn, e.typeArgs);
  const prelude = fn.module.isPrelude;
  // a prelude function reports panics at its caller: here, where its value is taken
  const loc = prelude ? f.loc(e.span) : "";
  const st = state(g);
  // A function that `uses` interfaces takes their evidence as hidden arguments (emit_caps.ts):
  // its value carries the evidence current here in a stack environment. The checker allows
  // this only where the value cannot escape (E0512 otherwise), so the environment outlives it.
  const uses = fn.uses;
  const type = prune(e.type);
  if (type.k !== "fn") return ice("a named function used as a value of no `fn` type", e.span);
  // the error set of the `fn` type may be larger than the function's own
  const want = flattenErrs(type.errs);
  const key = `${cname}@${loc}!${want.map(typeKey).join("|")}`;
  let thunk = st.thunks.get(key);
  if (thunk === undefined) {
    thunk = `ic_thunk_${st.thunks.size}_${cname.replace(/^ic_f_/, "")}`;
    st.thunks.set(key, thunk);
    const s = makeSubst(fn.generics, e.typeArgs);
    const ret = substType(fn.ret, s);
    const decls = ["void *ic_env"];
    const args: string[] = [];
    fn.params.forEach((p, i) => {
      const pt = substType(p.type, s);
      const ct = g.ctype(pt);
      decls.push(byPointer(p.mode, pt) ? `${ct} *a${i}` : `${ct} a${i}`);
      args.push(`a${i}`);
    });
    if (prelude) args.push(loc);
    uses.forEach((_u, i) => args.push(`((const ic_ev *const *)((const ic_env_hdr *)ic_env + 1))[${i}]`));
    const sig = `static ${cReturn(g, ret, want)} ${thunk}(${decls.join(", ")})`;
    g.protos.push(`${sig};`);
    const call = `${cname}(${args.join(", ")});`;
    g.bodies.push(`${sig} {\n  (void)ic_env;\n${thunkBody(g, call, ret, errsOfFn(fn, e.typeArgs), want)}\n}`);
  }
  if (uses.length > 0) {
    const ev = f.fresh("env");
    f.line(`struct { ic_env_hdr hdr; const ic_ev *ev[${uses.length}]; } ${ev} = {{0, 0}, {${uses.map((u) => evidence(f, u)).join(", ")}}};`);
    return namedClosure(f, thunk, `&${ev}`);
  }
  return namedClosure(f, thunk, "0");
}

/** A temporary function value whose code is known. */
function namedClosure(f: FnGen, code: string, env: string): string {
  const v = f.fresh("cl");
  f.line(`ic_closure ${v} = {(ic_fnptr)${code}, ${env}};`);
  f.tempCode.set(v, code);
  return v;
}

/** The C function behind an argument of a `fn` type that was emitted as `c`, if there is only one. */
export function codeBehind(f: FnGen, e: TExpr, c: string): string | null {
  if (e.kind === "Local") return f.knownCode.get(e.local) ?? null;
  return f.tempCode.get(c.replace(/^&/, "")) ?? null;
}

/** `value(args)` as a C expression; a callee that can fail yields its tagged result. */
export function callValueString(f: FnGen, e: Extract<TExpr, { kind: "CallValue" }>): string {
  const t = prune(e.callee.type);
  if (t.k !== "fn") return ice("call of a value that is not a function", e.span);
  // the callee is evaluated before the arguments; the copy of the handle owns nothing
  const c0 = emitExpr(f, e.callee);
  let c = c0;
  if (!f.isTemp(c0)) {
    c = f.fresh("fnv");
    f.line(`ic_closure ${c} = ${c0};`);
  }
  const args = emitArgs(f, e.args, true);
  const code = codeBehind(f, e.callee, c0);
  return `${code ?? `((${codeType(f.g, t)})${c}.fn)`}(${[`${c}.env`, ...args].join(", ")})`;
}

export function emitCallValue(f: FnGen, e: Extract<TExpr, { kind: "CallValue" }>): string {
  const call = callValueString(f, e);
  if (isUnitLike(e.type)) {
    f.line(`${call};`);
    return "0";
  }
  return call;
}

export function emitClosure(f: FnGen, e: Extract<TExpr, { kind: "Closure" }>): string {
  const g = f.g;
  const id = state(g).closures++;
  const env = `ic_env_${id}`;
  const code = `ic_cl_${id}`;
  const slot = (l: LocalVar): string => `c_${localCName(l)}`;
  const caps = e.captures;
  const byPtr = (c: Capture): boolean => !e.escaping || c.borrowed === true;
  const kept = caps.filter((c) => !byPtr(c));

  // the environment
  const fields = caps.map((c) => `  ${g.ctype(c.local.type)} ${byPtr(c) ? "*" : ""}${slot(c.local)};`);
  // A non-escaping closure uses the handlers in scope where it is written (SPEC.md §10): its
  // environment carries their evidence. An escaping one uses none (E0512).
  const evs = e.escaping ? [] : evidenceInScope(f);
  evs.forEach((_ev, i) => fields.push(`  const ic_ev *ev${i};`));
  const guarded = e.escaping && caps.some((c) => c.mutated && g.derive.needsDrop(c.local.type));
  if (guarded) fields.push("  bool busy;");
  g.typeDefs.push(`typedef struct ${env} {\n  ic_env_hdr hdr;\n${fields.join("\n")}${fields.length ? "\n" : ""}} ${env};`);

  // the code
  const cf = new FnGen(g, e.ret, f.path, false);
  const fnType = prune(e.type);
  if (fnType.k === "fn") cf.errs = flattenErrs(fnType.errs);
  const decls = ["void *ic_env", ...e.params.map((p) => g.paramDecl(p))];
  cf.line(`${env} *ic_e = (${env} *)ic_env;`);
  cf.line("(void)ic_e;");
  for (const c of caps) cf.captured.set(c.local, byPtr(c) ? `(*ic_e->${slot(c.local)})` : `ic_e->${slot(c.local)}`);
  if (f.stepName !== null) enterFrame(cf, f.stepName.startsWith("closure in ") ? f.stepName : `closure in ${f.stepName}`);
  for (const c of caps) seeLocal(cf, c.local);
  for (const p of e.params) {
    cf.scope.locals.push(p);
    seeLocal(cf, p);
  }
  // an `own` parameter belongs to the closure's code, as in emitFn
  for (const p of e.params) if (p.mode === "own") ownLocal(cf, p);
  cf.knownDepth = f.knownDepth;
  for (const [l, known] of f.knownCode) cf.knownCode.set(l, known);
  evs.forEach(([iface], i) => setEvidence(cf, iface, `ic_e->ev${i}`));
  if (cf.stepName !== null) stepOf(cf, e.body);
  cf.emitBody(e.body);
  finishFrame(cf);
  const sig = `static ${cReturn(g, e.ret, cf.errs)} ${code}(${decls.join(", ")})`;
  g.protos.push(`${sig};`);
  const where = `/* closure at ${f.loc(e.span).replace(/"/g, "")} */`;
  if (!guarded) g.bodies.push(`${sig} { ${where}\n${cf.out.join("\n")}\n}`);
  else {
    // the body keeps its many ways out; the flag is set and cleared around it
    const ret = cReturn(g, e.ret, cf.errs);
    const inner = `static ${ret} ${code}_body(${decls.join(", ")})`;
    g.protos.push(`${inner};`);
    g.bodies.push(`${inner} { ${where}\n${cf.out.join("\n")}\n}`);
    const names = ["ic_env", ...e.params.map((_p, i) => `a${i}`)];
    const outerDecls = decls.map((d, i) => (i === 0 ? d : d.replace(/[A-Za-z_][A-Za-z0-9_]*$/, names[i]!)));
    const call = `${code}_body(${names.join(", ")})`;
    const run = isUnitLike(e.ret) && cf.errs.length === 0 ? [`  ${call};`, "  e->busy = false;"] : [`  ${ret} r = ${call};`, "  e->busy = false;", "  return r;"];
    g.bodies.push(
      [
        `static ${ret} ${code}(${outerDecls.join(", ")}) {`,
        `  ${env} *e = (${env} *)ic_env;`,
        `  if (e->busy) ic_panic("a closure that modifies its captured values was called while it was already running", ${f.loc(e.span)});`,
        "  e->busy = true;",
        ...run,
        "}",
      ].join("\n"),
    );
  }

  const v = f.fresh("cl");
  if (!e.escaping) {
    const ev = f.fresh("env");
    f.line(`${env} ${ev} = {{0, 0}${caps.map((c) => `, &${f.local(c.local)}`).join("")}${evs.map(([, x]) => `, ${x}`).join("")}};`);
    f.line(`ic_closure ${v} = {(ic_fnptr)${code}, &${ev}};`);
    f.tempCode.set(v, code);
    return v;
  }
  // deep copy of the environment (`clone()` of a value that holds the closure)
  const cloneFn = `ic_envclone_${id}`;
  const cloneSig = `static void *${cloneFn}(const void *p)`;
  g.protos.push(`${cloneSig};`);
  g.bodies.push(
    [
      `${cloneSig} {`,
      `  const ${env} *s = (const ${env} *)p;`,
      `  ${env} *d = (${env} *)ic_alloc(sizeof(${env}));`,
      "  d->hdr = s->hdr;",
      ...(guarded ? ["  d->busy = false;"] : []),
      ...caps.map((c) => `  d->${slot(c.local)} = ${byPtr(c) ? `s->${slot(c.local)}` : g.derive.cloneExpr(c.local.type, `s->${slot(c.local)}`)};`),
      "  return d;",
      "}",
    ].join("\n"),
  );
  const ev = f.fresh("env");
  f.line(`${env} *${ev} = (${env} *)ic_alloc(sizeof(${env}));`);
  f.line(`${ev}->hdr.clone = ${cloneFn};`);
  if (guarded) f.line(`${ev}->busy = false;`);
  // the environment owns its slots: destroying the closure destroys them and frees the block
  const dropFn = `ic_envdrop_${id}`;
  const dropSig = `static void ${dropFn}(void *p)`;
  g.protos.push(`${dropSig};`);
  g.bodies.push(
    [
      `${dropSig} {`,
      `  ${env} *e = (${env} *)p;`,
      "  (void)e;",
      ...kept.map((c) => g.derive.dropStmt(c.local.type, `e->${slot(c.local)}`)).filter((l) => l !== "").map((l) => "  " + l),
      "  ic_free(e);",
      "}",
    ].join("\n"),
  );
  f.line(`${ev}->hdr.drop = ${dropFn};`);
  // each capture is copied (Copy types) or moved (the variable is dead afterwards: the
  // ownership pass, own.ts `Closure`, marks it moved) into its slot
  for (const c of caps) {
    f.line(`${ev}->${slot(c.local)} = ${byPtr(c) ? "&" : ""}${f.local(c.local)};`);
    if (!byPtr(c) && g.derive.needsDrop(c.local.type)) {
      const flag = f.flags.get(c.local);
      if (flag === undefined) ice(`\`${c.local.name}\` is moved into a closure but does not own its value`, e.span);
      f.line(`${flag} = false;`);
    }
  }
  f.line(`ic_closure ${v} = {(ic_fnptr)${code}, ${ev}};`);
  f.noteTemp(v, e.type);
  return v;
}

export type { Type };
