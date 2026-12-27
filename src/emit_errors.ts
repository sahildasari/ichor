// Code generation for errors (SPEC.md §8).
//
// A function with an error set returns a *tagged result*:
//
//   typedef struct ic_r_<ok>__E<n>_<errs> { uint32_t tag; union { OK ok; E1 e_<E1>; .. } u; } ..;
//
// `tag` is 0 for success; otherwise it is the id of the error's type. Ids are unique per
// program (`errId`), not per set, so widening a result into a larger set copies the tag and
// the one live union member (`widen`). The members of a set are kept in a canonical order
// (by mangled type name): `! A | B` and `! B | A` are the same C type.
//
// Every early exit (`raise`, a failing `?`, `return`) builds the function's result and then
// leaves through `unwindTo(f, f.fnScope)`: the single scope-exit path of emit_scope.ts.
// In a test body (`f.isTest`) an escaping error fails the test instead.

import { ice } from "./diag.ts";
import type { Span } from "./diag.ts";
import type { TExpr } from "./tast.ts";
import type { Type, FnInfo, EnumType } from "./types.ts";
import { prune, isCopy, hasTrait, typeStr, makeSubst, substType, UNIT } from "./types.ts";
import type { CGen, KnownCode } from "./emit.ts";
import { FnGen, variantMember } from "./emit.ts";
import { mangleType, typeKey, cStr } from "./emit_types.ts";
import { enterScope, leaveScope, unwindTo } from "./emit_scope.ts";
import { emitExpr, emitInto, stepInto, emitArgs, isUnitLike, showValue } from "./emit_expr.ts";
import { patTest, patBind } from "./emit_pattern.ts";
import { takeNow, emitGuard, ownPattern, dropValue } from "./emit_own.ts";
import { emitFallibleGather } from "./emit_task.ts";
import { evidenceArgs, ifaceCallString, hostEvidence } from "./emit_caps.ts";
import { callValueString, codeBehind, codeType } from "./emit_closure.ts";
import { flattenErrs } from "./errsets.ts";
import { hasSteps, whileBusy } from "./emit_step.ts";

interface ErrState {
  ids: Map<string, number>;
  results: Map<string, string>;
}
const STATE = new WeakMap<CGen, ErrState>();

function state(g: CGen): ErrState {
  let s = STATE.get(g);
  if (!s) STATE.set(g, (s = { ids: new Map(), results: new Map() }));
  return s;
}

/** The error set of one instance of a function. */
export function errsOfFn(fn: FnInfo, typeArgs: Type[]): Type[] {
  if (fn.errors.length === 0 || fn.generics.length === 0) return fn.errors;
  const s = makeSubst(fn.generics, typeArgs);
  return flattenErrs(fn.errors.map((t) => substType(t, s)));
}

/** The set without duplicates, in canonical order. */
function canon(errs: Type[]): Type[] {
  const byName = new Map<string, Type>();
  for (const e of errs) byName.set(typeKey(e), e);
  return [...byName.keys()].sort().map((k) => byName.get(k)!);
}

/** The tag value of an error type: unique in the program, never 0. */
export function errId(g: CGen, t: Type): number {
  const ids = state(g).ids;
  const key = typeKey(t);
  let id = ids.get(key);
  if (id === undefined) ids.set(key, (id = ids.size + 1));
  return id;
}

/** The union member of a result that holds an error of type `t`. */
export function errMember(t: Type): string {
  // (mangled names are readable but not injective: the number makes the member unique)
  const key = typeKey(t);
  let n = MEMBERS.get(key);
  if (n === undefined) MEMBERS.set(key, (n = MEMBERS.size));
  return `e${n}_${mangleType(t)}`.slice(0, 60);
}
const MEMBERS = new Map<string, number>();

/** The C type of the result of a function returning `ok ! errs`; emits its definition on first use. */
export function resultCType(g: CGen, ok: Type, errs: Type[]): string {
  const set = canon(errs);
  const key = `${typeKey(ok)}!${set.map(typeKey).join("|")}`;
  const results = state(g).results;
  const known = results.get(key);
  if (known) return known;
  const name = g.cname(`r:${key}`, `ic_r_${mangleType(ok)}__E${set.length}_${set.map(mangleType).join("_")}`);
  results.set(key, name);
  const members: string[] = [];
  if (!isUnitLike(ok)) members.push(`    ${g.ctype(ok)} ok;`);
  for (const e of set) members.push(`    ${g.ctype(e)} ${errMember(e)};`);
  g.typeDefs.push(
    `typedef struct ${name} {\n  uint32_t tag;\n  union {\n${members.join("\n")}\n  } u;\n} ${name}; /* ${typeStr(ok)} ! ${set.map(typeStr).join(" | ")} */`,
  );
  return name;
}

/** C statements copying the error held by result `src` into result `dst` (whose set is at least as large). */
export function widen(g: CGen, src: string, dst: string, errs: Type[]): string[] {
  const set = canon(errs);
  const out = [`${dst}.tag = ${src}.tag;`];
  if (set.length === 1) {
    out.push(`${dst}.u.${errMember(set[0]!)} = ${src}.u.${errMember(set[0]!)};`);
    return out;
  }
  out.push(`switch (${src}.tag) {`);
  for (const e of set) out.push(`  case ${errId(g, e)}: ${dst}.u.${errMember(e)} = ${src}.u.${errMember(e)}; break;`);
  out.push("  default: break;", "}");
  return out;
}

function fnResult(f: FnGen): string {
  return resultCType(f.g, f.ret, f.errs);
}

/** Fails the current test with the `Show` text of an error (its type name if it has no `Show`). */
function failTest(f: FnGen, type: Type, value: string, span: Span): void {
  enterScope(f, "block");
  const shown = hasTrait(type, "Show") ? showValue(f, type, value) : cStr(typeStr(type));
  f.line(`ic_test_error(${shown}, ${f.loc(span)});`);
  leaveScope(f, false);
}

/** Leaves the function with the error `value` of type `type`. */
function raiseValue(f: FnGen, type: Type, value: string, span: Span): void {
  if (f.isTest) {
    failTest(f, type, value, span);
    return;
  }
  if (f.errs.length === 0) ice("`raise` in a function without an error set reached code generation", span);
  const r = f.fresh("r");
  f.line(`${fnResult(f)} ${r} = {0};`);
  f.line(`${r}.tag = ${errId(f.g, type)};`);
  f.line(`${r}.u.${errMember(type)} = ${value};`);
  unwindTo(f, f.fnScope, true);
  f.line(`return ${r};`);
}

/** Leaves the function with whichever error the failed result `tmp` (of set `errs`) holds. */
function propagate(f: FnGen, tmp: string, errs: Type[], span: Span): void {
  if (f.isTest) {
    for (const e of canon(errs)) {
      f.open(`if (${tmp}.tag == ${errId(f.g, e)}) {`);
      failTest(f, e, `${tmp}.u.${errMember(e)}`, span);
      f.close();
    }
    return;
  }
  if (f.errs.length === 0) ice("`?` in a function without an error set reached code generation", span);
  const r = f.fresh("r");
  f.line(`${fnResult(f)} ${r} = {0};`);
  for (const l of widen(f.g, tmp, r, errs)) f.line(l);
  unwindTo(f, f.fnScope, true);
  f.line(`return ${r};`);
}

/** The arguments of `fn` types, by parameter, whose code is known here: see KnownCode in emit.ts. */
function knownClosures(f: FnGen, e: Extract<TExpr, { kind: "Call" }>, args: string[]): KnownCode {
  const known: KnownCode = new Map();
  const self = e.args.length - e.fn.params.length; // 1: the receiver comes first
  e.args.forEach((a, i) => {
    if (i < self || a.mode !== "read" || prune(a.expr.type).k !== "fn") return;
    const code = codeBehind(f, a.expr, args[i]!);
    if (code !== null) known.set(i - self, code);
  });
  return known;
}

/** `name(args)` for a call of a user function, with its hidden arguments. */
export function callString(f: FnGen, e: Extract<TExpr, { kind: "Call" }>): string {
  const args = emitArgs(f, e.args, true);
  const known = knownClosures(f, e, args);
  if (e.fn.module.isPrelude && e.fn.name === "sort_by" && errsOfFn(e.fn, e.typeArgs).length === 0) {
    // the loop in std/prelude.ic is for comparisons that can fail
    const t = prune(e.args[1]!.expr.type);
    if (t.k !== "fn") return ice("sort_by without a function", e.span);
    return whileBusy(f, e.args, args, true, `${f.g.derive.sortByFn(e.typeArgs[0]!, known.get(0) ?? `(${codeType(f.g, t)})ctx.fn`)}(${args[0]}, *(${args[1]}))`);
  }
  const name = f.g.fnName(e.fn, e.typeArgs, known, f.knownDepth + 1);
  // prelude functions take the location to report panics at
  if (f.g.takesCallerLoc(e.fn, e.typeArgs)) args.push(f.loc(e.span));
  args.push(...evidenceArgs(f, e.fn));
  const call = `${name}(${args.join(", ")})`;
  return hasSteps(e.fn.module) ? call : whileBusy(f, e.args, args, e.fn.uses.length > 0, call);
}

/**
 * The error set of an operand of `?` / `catch`. It is empty where a generic error parameter
 * turned out to be `Never`: the call cannot fail after all, and `?` or `catch` is just it.
 */
function operandErrs(e: TExpr): Type[] {
  if (e.kind === "Gather") return gatherErrors(e);
  if (e.kind === "Call") return errsOfFn(e.fn, e.typeArgs);
  if (e.kind === "IfaceCall") return e.method.errors;
  if (e.kind === "CallValue") {
    const t = prune(e.callee.type);
    return t.k === "fn" ? flattenErrs(t.errs) : [];
  }
  return ice(`a ${e.kind} node is not a fallible operand`, e.span);
}

/** The value of a call that turned out unable to fail, evaluated here and now. */
function infallibleValue(f: FnGen, call: TExpr): string {
  // (`emitExpr` already names a value of a move type, in a temporary that owns it)
  const v = emitExpr(f, call);
  return isUnitLike(call.type) || f.isTemp(v) ? v : f.alias(call.type, v);
}

/** Evaluates a fallible operand; returns the C variable holding its tagged result and its error set. */
export function emitFallibleOperand(f: FnGen, e: TExpr): { tmp: string; errs: Type[] } {
  const errs = operandErrs(e);
  let call: string;
  if (e.kind === "Call") call = callString(f, e);
  else if (e.kind === "IfaceCall") call = ifaceCallString(f, e);
  else if (e.kind === "CallValue") call = callValueString(f, e);
  else if (e.kind === "Gather") call = emitFallibleGather(f, e, errs);
  else return ice(`a ${e.kind} node is not a fallible operand`, e.span);
  if (errs.length === 0) ice("a fallible operand without an error set", e.span);
  const tmp = f.fresh("r");
  f.line(`${resultCType(f.g, e.type, errs)} ${tmp} = ${call};`);
  return { tmp, errs };
}

/** The union of the error sets of a `gather`'s elements. */
function gatherErrors(e: Extract<TExpr, { kind: "Gather" }>): Type[] {
  return canon(e.tasks.flatMap((t) => t.errors));
}

/** The success value taken out of a result (a move-type value lands in a named temporary). */
function okValue(f: FnGen, type: Type, expr: string): string {
  if (isUnitLike(type)) return "0";
  return isCopy(type) ? expr : f.spill(type, expr);
}

// ---------------------------------------------------------------- function bodies

/** The body of a function with an error set: its value becomes the `ok` of the result. */
export function emitFallibleBody(f: FnGen, body: TExpr): void {
  const R = fnResult(f);
  const hasValue = !isUnitLike(f.ret);
  const diverges = prune(body.type).k === "never";
  if (diverges) {
    emitInto(f, body, null);
    leaveScope(f, false);
    f.line("__builtin_unreachable();");
    return;
  }
  f.line(`${R} ic_ret = {0};`);
  if (hasValue) {
    f.line(`${f.g.ctype(f.ret)} ic_val;`);
    emitInto(f, body, "ic_val");
    leaveScope(f);
    f.line("ic_ret.u.ok = ic_val;");
  } else {
    emitInto(f, body, null);
    leaveScope(f);
  }
  f.line("return ic_ret;");
}

/** `return e` in a function with an error set. */
export function emitFallibleReturn(f: FnGen, e: Extract<TExpr, { kind: "Return" }>): string {
  const r = f.fresh("r");
  if (e.value !== null && !isUnitLike(f.ret)) {
    // the value is computed before the scopes are left (defers run after it)
    // (and taken: leaving the scopes does not destroy it)
    const v0 = takeNow(f, e.value);
    const v = f.isTemp(v0) ? v0 : f.alias(f.ret, v0);
    f.line(`${fnResult(f)} ${r} = {0};`);
    f.line(`${r}.u.ok = ${v};`);
  } else {
    if (e.value !== null) emitInto(f, e.value, null);
    f.line(`${fnResult(f)} ${r} = {0};`);
  }
  unwindTo(f, f.fnScope);
  f.line(`return ${r};`);
  return "0";
}

// ---------------------------------------------------------------- expressions

function variantIndex(t: EnumType, name: string): number {
  const v = t.decl.variants.find((x) => x.name === name);
  if (!v) return ice(`\`${typeStr(t)}\` has no variant ${name}`);
  return v.index;
}

export function emitRaise(f: FnGen, e: Extract<TExpr, { kind: "Raise" }>): string {
  // the error value is moved into the result (OWNERSHIP: own.ts walks it in "own" context)
  const v0 = takeNow(f, e.value);
  const v = f.isTemp(v0) ? v0 : f.alias(e.value.type, v0);
  raiseValue(f, e.value.type, v, e.span);
  return "0";
}

export function emitQuestion(f: FnGen, e: Extract<TExpr, { kind: "Question" }>): string {
  if (e.mode === "fallible") {
    if (operandErrs(e.operand).length === 0) return infallibleValue(f, e.operand);
    const { tmp, errs } = emitFallibleOperand(f, e.operand);
    f.open(`if (${tmp}.tag != 0) {`);
    propagate(f, tmp, errs, e.span);
    f.close();
    return okValue(f, e.type, `${tmp}.u.ok`);
  }
  // the operand is consumed: its payload goes to the caller (failure) or becomes the value
  // of the expression (success). `v` is a shallow copy that owns nothing.
  const v0 = takeNow(f, e.operand);
  const v = f.alias(e.operand.type, v0);
  const t = prune(e.operand.type);
  if (t.k !== "enum") return ice("`?` on a value that is neither a Result nor an Option", e.span);
  if (e.mode === "result") {
    const errIdx = variantIndex(t, "Err");
    const payload = `${v}.u.${variantMember("Err")}._0`;
    f.open(`if (${v}.tag == ${errIdx}) {`);
    if (e.via === "raise") raiseValue(f, t.args[1]!, payload, e.span);
    else {
      // the function returns a `Result` with the same error type
      const rt = prune(f.ret);
      if (rt.k !== "enum") return ice("`?` returning `Err` from a function that does not return a Result", e.span);
      const r = f.fresh("r");
      f.line(`${f.g.ctype(rt)} ${r} = {.tag = ${variantIndex(rt, "Err")}, .u.${variantMember("Err")} = {._0 = ${payload}}};`);
      unwindTo(f, f.fnScope, true);
      f.line(`return ${r};`);
    }
    f.close();
    return okValue(f, e.type, `${v}.u.${variantMember("Ok")}._0`);
  }
  const noneIdx = variantIndex(t, "None");
  f.open(`if (${v}.tag == ${noneIdx}) {`);
  if (f.isTest) {
    f.line(`ic_test_error(${cStr("`?` on `None`")}, ${f.loc(e.span)});`);
  } else {
    const rt = prune(f.ret);
    if (rt.k !== "enum") return ice("`?` returning `None` from a function that does not return an Option", e.span);
    const r = f.fresh("r");
    f.line(`${f.g.ctype(rt)} ${r} = {.tag = ${variantIndex(rt, "None")}};`);
    unwindTo(f, f.fnScope, true);
    f.line(`return ${r};`);
  }
  f.close();
  return okValue(f, e.type, `${v}.u.${variantMember("Some")}._0`);
}

function catchInto(f: FnGen, e: Extract<TExpr, { kind: "Catch" }>, dest: string | null): void {
  f.open("{");
  enterScope(f, "block");
  const { tmp, errs } = emitFallibleOperand(f, e.operand);
  const end = f.fresh("ic_catch_end_");
  let jumps = 0;
  // OWNERSHIP: the result `tmp` is not registered anywhere; each path below hands its one
  // live member on: the success value to `dest` (or destroys it), the error to the arm that
  // matches (its bindings own their parts, the rest is destroyed).
  f.open(`if (${tmp}.tag == 0) {`);
  if (dest !== null) f.line(`${dest} = ${tmp}.u.ok;`);
  else if (!isUnitLike(e.operand.type)) dropValue(f, e.operand.type, `${tmp}.u.ok`);
  f.close();
  f.open("else {");
  let total = false;
  for (const arm of e.arms) {
    let test = "1";
    let v = "";
    if (arm.errType !== null) {
      v = `${tmp}.u.${errMember(arm.errType)}`;
      const pt = patTest(f, arm.pat, v);
      test = `${tmp}.tag == ${errId(f.g, arm.errType)}` + (pt === "1" ? "" : ` && ${pt}`);
    }
    const always = test === "1" && arm.guard === null;
    f.open(always ? "{" : `if (${test}) {`);
    const armScope = enterScope(f, "block");
    if (arm.errType !== null) patBind(f, arm.pat, v);
    const errType = arm.errType;
    const take = (): void => {
      if (errType !== null) ownPattern(f, arm.pat, v);
      else dropError(f, tmp, errs);
    };
    const diverges = prune(arm.body.type).k === "never";
    if (arm.guard !== null) {
      // the guard only looks at the bindings; they take their parts once it has passed
      const g = emitGuard(f, arm.guard, armScope, { name: tmp, type: UNIT, drop: () => dropError(f, tmp, errs) });
      f.open(`if (${g}) {`);
      enterScope(f, "block");
      take();
      stepInto(f, arm.body, dest);
      if (!diverges) {
        unwindTo(f, armScope);
        f.line(`goto ${end};`);
        jumps++;
      }
      leaveScope(f, false);
      f.close();
      leaveScope(f); // the guard failed: on to the next arm
    } else {
      take();
      stepInto(f, arm.body, dest);
      leaveScope(f, !diverges);
      if (!diverges && !always) {
        f.line(`goto ${end};`);
        jumps++;
      }
    }
    f.close();
    if (always) {
      total = true;
      break;
    }
  }
  // exhaustiveness was checked; this guards against a compiler bug
  if (!total) f.line(`ic_panic("internal error: no catch arm matched", ${f.loc(e.span)});`);
  f.close();
  if (jumps > 0) f.line(`${end}:;`);
  leaveScope(f, prune(e.type).k !== "never");
  f.close();
}

/** Destroys whichever error the failed result `tmp` (of set `errs`) holds. */
export function dropError(f: FnGen, tmp: string, errs: Type[]): void {
  for (const e of canon(errs)) {
    const stmt = f.g.derive.dropStmt(e, `${tmp}.u.${errMember(e)}`);
    if (stmt !== "") f.line(`if (${tmp}.tag == ${errId(f.g, e)}) ${stmt}`);
  }
}

export function emitCatch(f: FnGen, e: Extract<TExpr, { kind: "Catch" }>): string {
  if (operandErrs(e.operand).length === 0) {
    // (a discarded value of a move type lands in a temporary that the scope destroys)
    const value = infallibleValue(f, e.operand);
    return isUnitLike(e.type) ? "0" : value;
  }
  if (isUnitLike(e.type)) {
    catchInto(f, e, null);
    return "0";
  }
  const t = f.declTemp(e.type);
  catchInto(f, e, t);
  // the scope owns the result from here on (not before: an arm may leave early)
  f.noteTemp(t, e.type);
  return t;
}

export function emitTry(f: FnGen, e: Extract<TExpr, { kind: "Try" }>): string {
  const { tmp, errs } = emitFallibleOperand(f, e.operand);
  const rt = prune(e.type);
  if (rt.k !== "enum" || errs.length !== 1) return ice("`try` without a Result type", e.span);
  const R = f.g.ctype(rt);
  const t = f.declTemp(rt);
  const ok = isUnitLike(e.operand.type) ? "0" : `${tmp}.u.ok`;
  f.line(`if (${tmp}.tag == 0) ${t} = (${R}){.tag = ${variantIndex(rt, "Ok")}, .u.${variantMember("Ok")} = {._0 = ${ok}}};`);
  f.line(`else ${t} = (${R}){.tag = ${variantIndex(rt, "Err")}, .u.${variantMember("Err")} = {._0 = ${tmp}.u.${errMember(errs[0]!)}}};`);
  // the Result owns what the tagged result held
  f.noteTemp(t, rt);
  return t;
}

// ---------------------------------------------------------------- program entry

/**
 * Generates `static int ic_entry(void)`: calls `main` with the host handlers; an error that
 * escapes `main` is printed as `error: <show>` and the process exits with status 1.
 */
export function emitEntry(g: CGen): string {
  const main = g.program.main;
  if (!main) return ice("no main function");
  const f = new FnGen(g, UNIT, main.module.file.path);
  const args = hostEvidence(f, main.uses);
  const call = `${g.fnName(main)}(${args.join(", ")})`;
  if (main.errors.length === 0) {
    f.line(`${call};`);
  } else {
    f.line(`${resultCType(g, main.ret, main.errors)} r = ${call};`);
    for (const e of canon(main.errors)) {
      f.open(`if (r.tag == ${errId(g, e)}) {`);
      enterScope(f, "block");
      const shown = hasTrait(e, "Show") ? showValue(f, e, `r.u.${errMember(e)}`) : cStr(typeStr(e));
      f.line(`ic_main_error(${shown});`);
      leaveScope(f, false);
      f.close();
    }
  }
  f.line("return ic_rt_finish();");
  g.protos.push("static int ic_entry(void);");
  g.bodies.push(`static int ic_entry(void) {\n${f.out.join("\n")}\n}`);
  return "ic_entry";
}
