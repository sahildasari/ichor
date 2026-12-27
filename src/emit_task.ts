// Code generation for structured concurrency (SPEC.md §11) over runtime/ic_task.h.
//
// A task body becomes a C function of its own with an environment holding a BIT COPY of every
// variable it captures (check_task.ts and own.ts guarantee that the original is not written,
// moved or destroyed while the task runs, so the copy is a borrow of the same storage) and the
// handler evidence in scope where it is written.
//   spawn        a heap environment per spawned task, freed by the task when it ends
//   gather/first environments and result slots on the stack of the caller, which waits
//   group        an `ic_group` in the block's scope; leaving the scope by any way waits for it
//                (emit_scope.ts), and leaving it with an error cancels the tasks first

import { ice } from "./diag.ts";
import type { TExpr, TTask, LocalVar } from "./tast.ts";
import { childExprs } from "./tast.ts";
import type { Type, Program } from "./types.ts";
import { prune, UNIT } from "./types.ts";
import type { CGen } from "./emit.ts";
import { FnGen, localCName } from "./emit.ts";
import { emitInto, stepInto, isUnitLike } from "./emit_expr.ts";
import { enterScope, leaveScope } from "./emit_scope.ts";
import { emitStmt } from "./emit_stmt.ts";
import { enterInner, finishFrame, seeLocal, step, stepOf, stepOfStmt } from "./emit_step.ts";
import { evidenceInScope, setEvidence } from "./emit_caps.ts";
import { resultCType, emitFallibleBody, widen, dropError } from "./emit_errors.ts";

/** Does the program ever start a thread? */
export function usesTasks(program: Program): boolean {
  const found = (e: TExpr): boolean =>
    e.kind === "Spawn" || e.kind === "Gather" || e.kind === "First" || childExprs(e).some(found);
  return program.modules.some(
    (m) => m.fns.some((f) => f.body !== null && found(f.body)) || m.tests.some((t) => t.body !== null && found(t.body)),
  );
}

const counters = new WeakMap<CGen, number>();
function nextId(g: CGen): number {
  const n = counters.get(g) ?? 0;
  counters.set(g, n + 1);
  return n;
}

interface Env {
  id: number;
  name: string;
  /** C expressions initialising the members after `captures`, in order */
  inits: string[];
}

/** Declares the environment type of a task and returns the FnGen of its body function. */
function taskEnv(f: FnGen, task: TTask, ret: Type, extra: string[]): { env: Env; cf: FnGen } {
  const g = f.g;
  const id = nextId(g);
  const name = `ic_tenv_${id}`;
  const slot = (l: LocalVar): string => `c_${localCName(l)}`;
  const evs = evidenceInScope(f);
  const fields = [
    ...task.captures.map((c) => `  ${g.ctype(c.local.type)} ${slot(c.local)};`),
    ...evs.map((_ev, i) => `  const ic_ev *ev${i};`),
    ...extra,
  ];
  if (fields.length === 0) fields.push("  uint8_t _empty;");
  g.typeDefs.push(`typedef struct ${name} {\n${fields.join("\n")}\n} ${name};`);
  const cf = new FnGen(g, ret, f.path, false);
  cf.callerLoc = false;
  cf.line(`${name} *ic_e = (${name} *)ic_envp;`);
  cf.line("(void)ic_e;");
  for (const c of task.captures) cf.captured.set(c.local, `ic_e->${slot(c.local)}`);
  enterInner(f, "task", cf);
  for (const c of task.captures) seeLocal(cf, c.local);
  evs.forEach(([iface], i) => setEvidence(cf, iface, `ic_e->ev${i}`));
  const inits = [...task.captures.map((c) => f.local(c.local)), ...evs.map(([, x]) => x)];
  return { env: { id, name, inits }, cf };
}

function define(g: CGen, sig: string, cf: FnGen): void {
  g.protos.push(`${sig};`);
  g.bodies.push(`${sig} {\n${cf.out.join("\n")}\n}`);
}

export function emitSpawn(f: FnGen, e: Extract<TExpr, { kind: "Spawn" }>): string {
  let group: string | null = null;
  for (let s: typeof f.scope | null = f.scope; s !== null && group === null; s = s.parent) group = s.group;
  if (group === null) return ice("`spawn` outside a group reached code generation", e.span);
  const { env, cf } = taskEnv(f, e.task, UNIT, []);
  const code = `ic_task_${env.id}`;
  // the body has a function of its own, so that `return` in it still reaches the `ic_free`
  const body = `ic_tbody_${env.id}`;
  cf.emitBody(e.task.body.kind === "Block" ? e.task.body : discarded(e.task.body));
  finishFrame(cf);
  define(f.g, `static void ${body}(void *ic_envp)`, cf);
  define(f.g, `static void ${code}(void *ic_envp)`, wrapper(f, `  ${body}(ic_envp);\n  ic_free(ic_envp);`));
  const p = f.fresh("env");
  f.line(`${env.name} *${p} = (${env.name} *)ic_alloc(sizeof(${env.name}));`);
  if (env.inits.length > 0) f.line(`*${p} = (${env.name}){${env.inits.join(", ")}};`);
  f.line(`ic_group_spawn(&${group}, ${code}, ${p});`);
  return "0";
}

/** A function body given as text. */
function wrapper(f: FnGen, text: string): FnGen {
  const w = new FnGen(f.g, UNIT, f.path, false);
  w.out.push(text);
  return w;
}

/** The body of a spawned expression whose value nobody looks at. */
function discarded(e: TExpr): TExpr {
  return { kind: "Block", stmts: [{ kind: "Expr", span: e.span, expr: e }], tail: null, type: UNIT, span: e.span };
}

export function emitGroup(f: FnGen, e: Extract<TExpr, { kind: "Group" }>, dest: string | null): void {
  f.open("{");
  const scope = enterScope(f, "block");
  const g = f.fresh("group");
  f.line(`ic_group ${g};`);
  f.line(`ic_group_init(&${g});`);
  scope.group = g;
  if (e.body.kind === "Block") {
    // the block's own statements belong to THIS scope: what they declare lives until the wait
    for (const s of e.body.stmts) {
      stepOfStmt(f, s);
      emitStmt(f, s);
    }
    if (e.body.tail !== null) stepInto(f, e.body.tail, dest);
  } else stepInto(f, e.body, dest);
  // the wait for the tasks is a step at the closing brace
  step(f, { ...e.body.span, start: e.body.span.end - 1 });
  leaveScope(f, prune(e.type).k !== "never");
  f.close();
}

/** One element of `gather` / `first`: its thunk, and the slot its result is left in. */
interface Branch {
  thunk: string;
  slot: string;
}

function emitBranch(f: FnGen, task: TTask): Branch {
  const g = f.g;
  const ok = task.body.type;
  const fallible = task.errors.length > 0;
  const slotType = fallible ? resultCType(g, ok, task.errors) : isUnitLike(ok) ? "ic_unit" : g.ctype(ok);
  const { env, cf } = taskEnv(f, task, fallible || !isUnitLike(ok) ? ok : UNIT, [`  ${slotType} *out;`]);
  const body = `ic_tbody_${env.id}`;
  const thunk = `ic_thunk_task_${env.id}`;
  let run: string;
  if (cf.stepName !== null) stepOf(cf, task.body);
  if (fallible) {
    // the element is the call itself: `?` it inside the body function
    cf.errs = task.errors;
    const q: TExpr = { kind: "Question", operand: task.body, mode: "fallible", via: "raise", type: ok, span: task.span };
    emitFallibleBody(cf, q);
    finishFrame(cf);
    define(g, `static ${slotType} ${body}(void *ic_envp)`, cf);
    run = `  *e->out = ${body}(ic_envp);\n  return e->out->tag != 0;`;
  } else {
    cf.emitBody(task.body);
    finishFrame(cf);
    define(g, `static ${g.retType(ok)} ${body}(void *ic_envp)`, cf);
    run = isUnitLike(ok) ? `  ${body}(ic_envp);\n  return 0;` : `  *e->out = ${body}(ic_envp);\n  return 0;`;
  }
  define(g, `static int ${thunk}(void *ic_envp)`, wrapper(f, `  ${env.name} *e = (${env.name} *)ic_envp;\n  (void)e;\n${run}`));
  const slot = f.fresh("slot");
  f.line(`${slotType} ${slot} = {0};`);
  const v = f.fresh("env");
  f.line(`${env.name} ${v} = {${[...env.inits, `&${slot}`].join(", ")}};`);
  return { thunk: `{${thunk}, &${v}}`, slot };
}

function thunkArray(f: FnGen, branches: Branch[]): string {
  const a = f.fresh("thunks");
  f.line(`ic_thunk ${a}[] = {${branches.map((b) => b.thunk).join(", ")}};`);
  return a;
}

/** The tuple of a `gather`, from the success values of its slots. */
function tupleOf(f: FnGen, e: Extract<TExpr, { kind: "Gather" }>, branches: Branch[], fallible: boolean): string {
  const values = e.tasks.map((t, i) => {
    if (isUnitLike(t.body.type)) return "0";
    return fallible && t.errors.length > 0 ? `${branches[i]!.slot}.u.ok` : branches[i]!.slot;
  });
  return `((${f.g.ctype(e.type)}){${values.join(", ")}})`;
}

export function emitGather(f: FnGen, e: Extract<TExpr, { kind: "Gather" }>): string {
  if (e.tasks.length === 0) return "0";
  const branches = e.tasks.map((t) => emitBranch(f, t));
  const a = thunkArray(f, branches);
  f.line(`ic_gather(${a}, ${branches.length});`);
  return f.spill(e.type, tupleOf(f, e, branches, false));
}

/** A fallible `gather`: its tagged result, like the result of a fallible call. */
export function emitFallibleGather(f: FnGen, e: Extract<TExpr, { kind: "Gather" }>, errs: Type[]): string {
  const g = f.g;
  const branches = e.tasks.map((t) => emitBranch(f, t));
  const a = thunkArray(f, branches);
  const R = resultCType(g, e.type, errs);
  const first = f.fresh("failed");
  f.line(`ptrdiff_t ${first} = ic_gather(${a}, ${branches.length});`);
  const r = f.fresh("r");
  f.line(`${R} ${r} = {0};`);
  f.open(`if (${first} < 0) {`);
  f.line(`${r}.u.ok = ${tupleOf(f, e, branches, true)};`);
  f.close();
  f.open("else {");
  // the error of the branch that failed first is the result; everything else is destroyed
  e.tasks.forEach((t, i) => {
    const slot = branches[i]!.slot;
    if (t.errors.length > 0) {
      f.open(`if (${first} == ${i}) {`);
      for (const l of widen(g, slot, r, t.errors)) f.line(l);
      f.close();
      f.open(`else if (${slot}.tag == 0) {`);
      if (!isUnitLike(t.body.type)) drop(f, t.body.type, `${slot}.u.ok`);
      f.close();
      f.open("else {");
      dropError(f, slot, t.errors);
      f.close();
    } else if (!isUnitLike(t.body.type)) drop(f, t.body.type, slot);
  });
  f.close();
  return r;
}

function drop(f: FnGen, type: Type, lv: string): void {
  const stmt = f.g.derive.dropStmt(type, lv);
  if (stmt !== "") f.line(stmt);
}

export function emitFirst(f: FnGen, e: Extract<TExpr, { kind: "First" }>): string {
  const branches = e.tasks.map((t) => emitBranch(f, t));
  const a = thunkArray(f, branches);
  const win = f.fresh("win");
  f.line(`size_t ${win} = ic_first(${a}, ${branches.length});`);
  const unit = isUnitLike(e.type);
  const out = unit ? "" : f.declTemp(e.type);
  e.tasks.forEach((t, i) => {
    if (isUnitLike(t.body.type)) return;
    f.open(`if (${win} == ${i}) {`);
    if (!unit) f.line(`${out} = ${branches[i]!.slot};`);
    f.close();
    f.open("else {");
    drop(f, t.body.type, branches[i]!.slot);
    f.close();
  });
  if (unit) return "0";
  f.noteTemp(out, e.type);
  return out;
}

