// Code generation for function values (SPEC.md §10).
//
// C representation (runtime/ic_rt.h): every `fn(..) -> R` value is an `ic_closure`, a code
// pointer plus an environment pointer; the code takes the environment as its first parameter.
//   - a closure literal becomes a C function `ic_cl_<n>` and an environment struct `ic_env_<n>`
//     with one slot per captured variable. Non-escaping: the struct lives on the stack of the
//     enclosing function and its slots point at the variables. Escaping: the struct is a heap
//     block whose slots hold the captured values (copied, or moved for move types).
//     Inside `ic_cl_<n>` a captured variable is the slot (`FnGen.captured`).
//   - a named function used as a value gets a thunk `ic_thunk_<name>` that drops the environment.
// A closure inside a generic function is generated once per instance of that function.
// HOOK(ownership): nothing frees an escaping environment yet; `ic_env_hdr.drop` is the slot for
// a generated destructor, and `emitClosure` is where a moved capture leaves its variable.

import { ice } from "./diag.ts";
import type { TExpr, LocalVar } from "./tast.ts";
import type { Type, FnType } from "./types.ts";
import { prune, makeSubst, substType } from "./types.ts";
import type { CGen } from "./emit.ts";
import { FnGen, localCName, passedByValue } from "./emit.ts";
import { emitExpr, emitArgs, isUnitLike } from "./emit_expr.ts";
import { ownLocal } from "./emit_own.ts";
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
function codeType(g: CGen, t: FnType): string {
  // the parameter ABI of emit.ts (isRefParam): a read parameter of a type that is not Copy is a pointer
  const ps = t.params.map((p) => (byPointer(p.mode, p.type) ? `${g.ctype(p.type)} *` : g.ctype(p.type)));
  return `${g.retType(t.ret)} (*)(${["void *", ...ps].join(", ")})`;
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
  const key = `${cname}@${loc}`;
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
    const sig = `static ${g.retType(ret)} ${thunk}(${decls.join(", ")})`;
    g.protos.push(`${sig};`);
    const call = `${cname}(${args.join(", ")});`;
    g.bodies.push(`${sig} {\n  (void)ic_env;\n  ${isUnitLike(ret) ? call : `return ${call}`}\n}`);
  }
  if (uses.length > 0) {
    const ev = f.fresh("env");
    f.line(`struct { ic_env_hdr hdr; const ic_ev *ev[${uses.length}]; } ${ev} = {{0, 0}, {${uses.map((u) => evidence(f, u)).join(", ")}}};`);
    return `((ic_closure){(ic_fnptr)${thunk}, &${ev}})`;
  }
  return `((ic_closure){(ic_fnptr)${thunk}, 0})`;
}

export function emitCallValue(f: FnGen, e: Extract<TExpr, { kind: "CallValue" }>): string {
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
  const call = `((${codeType(f.g, t)})${c}.fn)(${[`${c}.env`, ...args].join(", ")})`;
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

  // the environment
  const fields = caps.map((c) => `  ${g.ctype(c.local.type)} ${e.escaping ? "" : "*"}${slot(c.local)};`);
  // A non-escaping closure uses the handlers in scope where it is written (SPEC.md §10): its
  // environment carries their evidence. An escaping one uses none (E0512).
  const evs = e.escaping ? [] : evidenceInScope(f);
  evs.forEach((_ev, i) => fields.push(`  const ic_ev *ev${i};`));
  g.typeDefs.push(`typedef struct ${env} {\n  ic_env_hdr hdr;\n${fields.join("\n")}${fields.length ? "\n" : ""}} ${env};`);

  // the code
  const cf = new FnGen(g, e.ret, f.path, false);
  const decls = ["void *ic_env", ...e.params.map((p) => g.paramDecl(p))];
  for (const p of e.params) cf.scope.locals.push(p);
  cf.line(`${env} *ic_e = (${env} *)ic_env;`);
  cf.line("(void)ic_e;");
  // an `own` parameter belongs to the closure's code, as in emitFn
  for (const p of e.params) if (p.mode === "own") ownLocal(cf, p);
  for (const c of caps) cf.captured.set(c.local, e.escaping ? `ic_e->${slot(c.local)}` : `(*ic_e->${slot(c.local)})`);
  evs.forEach(([iface], i) => setEvidence(cf, iface, `ic_e->ev${i}`));
  cf.emitBody(e.body);
  const sig = `static ${g.retType(e.ret)} ${code}(${decls.join(", ")})`;
  g.protos.push(`${sig};`);
  g.bodies.push(`${sig} { /* closure at ${f.loc(e.span).replace(/"/g, "")} */\n${cf.out.join("\n")}\n}`);

  const v = f.fresh("cl");
  if (!e.escaping) {
    const ev = f.fresh("env");
    f.line(`${env} ${ev} = {{0, 0}${caps.map((c) => `, &${f.local(c.local)}`).join("")}${evs.map(([, x]) => `, ${x}`).join("")}};`);
    f.line(`ic_closure ${v} = {(ic_fnptr)${code}, &${ev}};`);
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
      ...caps.map((c) => `  d->${slot(c.local)} = ${g.derive.cloneExpr(c.local.type, `s->${slot(c.local)}`)};`),
      "  return d;",
      "}",
    ].join("\n"),
  );
  const ev = f.fresh("env");
  f.line(`${env} *${ev} = (${env} *)ic_alloc(sizeof(${env}));`);
  f.line(`${ev}->hdr.clone = ${cloneFn};`);
  // the environment owns its slots: destroying the closure destroys them and frees the block
  const dropFn = `ic_envdrop_${id}`;
  const dropSig = `static void ${dropFn}(void *p)`;
  g.protos.push(`${dropSig};`);
  g.bodies.push(
    [
      `${dropSig} {`,
      `  ${env} *e = (${env} *)p;`,
      "  (void)e;",
      ...caps.map((c) => g.derive.dropStmt(c.local.type, `e->${slot(c.local)}`)).filter((l) => l !== "").map((l) => "  " + l),
      "  ic_free(e);",
      "}",
    ].join("\n"),
  );
  f.line(`${ev}->hdr.drop = ${dropFn};`);
  // each capture is copied (Copy types) or moved (the variable is dead afterwards: the
  // ownership pass, own.ts `Closure`, marks it moved) into its slot
  for (const c of caps) {
    f.line(`${ev}->${slot(c.local)} = ${f.local(c.local)};`);
    if (g.derive.needsDrop(c.local.type)) {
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
