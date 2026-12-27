// Expression code generation: one handler per typed-tree node kind (table `EMIT` below).
//
// Contract of `emitExpr(f, e)`: it appends any statements the expression needs to `f` and
// returns a C expression for the value. The caller uses that string exactly once and before
// emitting anything else that could change what it reads; `emitOperands` does this for
// sibling operands and is the one place that implements left-to-right evaluation order.
// Expressions of type `()` / `Never` are emitted as statements and yield "0".
// A value of a move type produced by an operation always lands in a named temporary.

import { fastAccess, planFastLoop } from "./emit_loop.ts";
import { ice } from "./diag.ts";
import type { Span } from "./diag.ts";
import type { BinOp } from "./ast.ts";
import type { TExpr, TArg, TBlock, TPat } from "./tast.ts";
import { isPlace } from "./tast.ts";
import type { Type, IntType, FloatType } from "./types.ts";
import { prune, isCopy, U64, fieldTypeIn } from "./types.ts";
import type { FnGen } from "./emit.ts";
import { fieldName, variantMember, localCName, passedByValue } from "./emit.ts";
import { cInt, cFloat, cStr, cConst, cBytes, cStrZ, primCType } from "./emit_types.ts";
import { enterScope, leaveScope, unwindTo, innermostLoop } from "./emit_scope.ts";
import { emitStmt } from "./emit_stmt.ts";
import { around, endStep, round, seeLocal, step, stepCode, stepOf, stepOfStmt, whileBusy } from "./emit_step.ts";
import { forEachView, letView } from "./emit_view.ts";
import { patTest, patBind, bindingOrs } from "./emit_pattern.ts";
import type { BuiltinEmitCx } from "./builtins.ts";
import { emitClosure, emitFnRef, emitCallValue } from "./emit_closure.ts";
import { operatorFn } from "./emit_traits.ts";
import { Taken, takeNow, emitGuard, emitScrut, takeScrut, ownPattern, dropValue, needsDrop } from "./emit_own.ts";
import { callString, emitFallibleReturn, emitRaise, emitQuestion, emitCatch, emitTry } from "./emit_errors.ts";
import { emitIfaceCall, emitWith } from "./emit_caps.ts";
import { emitSpawn, emitGroup, emitGather, emitFirst } from "./emit_task.ts";

type Handler<K extends TExpr["kind"]> = (f: FnGen, e: Extract<TExpr, { kind: K }>) => string;
type Handlers = { [K in TExpr["kind"]]: Handler<K> };

export function isUnitLike(t: Type): boolean {
  const k = prune(t).k;
  return k === "unit" || k === "never" || k === "error";
}

/** A plain identifier or number: safe to mention several times. */
function isAtom(s: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(s) || /^[0-9]+$/.test(s);
}

// ---------------------------------------------------------------- evaluation order

/** What evaluating an expression can do, from the point of view of its siblings. */
const CONST = 0; // nothing: a literal
const READ = 1; // reads variables
const PANIC = 2; // may panic; writes nothing
const EFFECT = 3; // may write, call, jump

const classCache = new WeakMap<TExpr, number>();

export function exprClass(e: TExpr): number {
  let c = classCache.get(e);
  if (c === undefined) {
    c = computeClass(e);
    classCache.set(e, c);
  }
  return c;
}

function maxClass(es: TExpr[], floor = CONST): number {
  let m = floor;
  for (const e of es) m = Math.max(m, exprClass(e));
  return m;
}

function computeClass(e: TExpr): number {
  switch (e.kind) {
    case "IntLit":
    case "FloatLit":
    case "BoolLit":
    case "CharLit":
    case "StrLit":
    case "Unit":
    case "Const":
      return CONST;
    case "Local":
      return READ;
    case "Field":
    case "TupleField":
    case "Deref":
      return Math.max(READ, exprClass(e.obj));
    case "Index":
      // out of range / missing key
      return Math.max(PANIC, exprClass(e.obj), exprClass(e.index));
    case "ListLit":
      return maxClass(e.elems, READ);
    case "Default":
      return READ;
    case "Unary": {
      const t = prune(e.type);
      if (t.k === "struct" || t.k === "enum") return EFFECT; // a hand-written `Neg`
      return Math.max(exprClass(e.operand), e.op === "-" && t.k === "int" ? PANIC : CONST);
    }
    case "Binary": {
      const t = prune(e.lhs.type);
      const panics = t.k === "int" && ["+", "-", "*", "/", "%", "<<", ">>"].includes(e.op);
      // an operator or comparison on a user type may run a hand-written impl
      if (t.k === "struct" || t.k === "enum") return EFFECT;
      return Math.max(exprClass(e.lhs), exprClass(e.rhs), panics ? PANIC : CONST);
    }
    case "Logical":
      return Math.max(exprClass(e.lhs), exprClass(e.rhs));
    case "Conv":
      return exprClass(e.operand);
    case "Tuple":
      return maxClass(e.elems);
    case "StructLit":
      return Math.max(maxClass(e.inits.map((i) => i.value)), e.base ? exprClass(e.base) : CONST);
    case "Variant":
      return maxClass(e.inits.map((i) => i.value));
    case "Interp":
      return maxClass(e.parts.filter((p): p is TExpr => typeof p !== "string"), READ);
    case "Builtin": {
      if (e.def.effect === "effect") return EFFECT;
      if (e.args.some((a) => a.mode === "inout")) return EFFECT;
      return maxClass(e.args.map((a) => a.expr), e.def.effect === "panic" ? PANIC : READ);
    }
    default:
      return EFFECT;
  }
}

/** Must operand `i` be stored before the later operands are evaluated? */
function mustSpill(classes: number[], i: number): boolean {
  const ci = classes[i]!;
  if (ci === CONST) return false;
  for (let j = i + 1; j < classes.length; j++) {
    const cj = classes[j]!;
    if (cj === CONST) continue;
    if (cj === EFFECT || ci === EFFECT || (ci === PANIC && cj === PANIC)) return true;
  }
  return false;
}

/**
 * Evaluates operands strictly left to right and returns their C expressions. An operand is
 * moved into a temporary when a later operand could otherwise be observed to run first.
 */
export function emitOperands(f: FnGen, exprs: TExpr[]): string[] {
  const classes = exprs.map(exprClass);
  return exprs.map((e, i) => {
    const s = emitExpr(f, e);
    // the operands are borrowed: a copy made here owns nothing (the ownership pass keeps later
    // operands from changing a place an earlier one borrows)
    if (mustSpill(classes, i) && !f.isTemp(s) && !isUnitLike(e.type)) return f.alias(e.type, s);
    return s;
  });
}

/**
 * Operands whose values the consumer takes (elements of a tuple, fields of a literal),
 * evaluated left to right like `emitOperands`.
 */
export function emitOwnedOperands(f: FnGen, exprs: TExpr[]): string[] {
  const classes = exprs.map(exprClass);
  const taken = new Taken(f);
  const out = exprs.map((e, i) => taken.own(e, mustSpill(classes, i)));
  taken.finish();
  return out;
}

/** Does the place go through an element of a collection (whose address is only good until the collection changes)? */
export function hasIndex(e: TExpr): boolean {
  switch (e.kind) {
    case "Index":
      return true;
    case "Field":
    case "TupleField":
    case "Deref":
      return hasIndex(e.obj);
    default:
      return false;
  }
}

/**
 * Call arguments: like emitOperands, with `inout` arguments passed by address. With `byRef`
 * (calls of Ichor functions) a read argument of a type that is not `Copy` is passed by address
 * too: the callee borrows the caller's value, nothing is copied (see isRefParam in emit.ts).
 */
export function emitArgs(f: FnGen, args: TArg[], byRef = false): string[] {
  const ref = (a: TArg): boolean => a.mode === "inout" || (byRef && a.mode === "read" && !passedByValue(a.expr.type));
  // the address of a place does not depend on evaluation order
  const classes = args.map((a) => (ref(a) && isPlace(a.expr) ? CONST : exprClass(a.expr)));
  // The address of an element is taken in the call expression itself, after every statement
  // the other arguments need. An argument with effects must therefore not be evaluated inside
  // that expression (C could run it after the address was taken): it goes into a temporary.
  const elementRef = args.some((a) => ref(a) && isPlace(a.expr) && hasIndex(a.expr));
  // `own` arguments are taken when every argument has been evaluated: see Taken
  const taken = new Taken(f);
  const out = args.map((a, i) => {
    // a temporary receiver of an `inout self` method gets a home (emitPlace), owned by the scope
    // (so does a borrowed value that is not a place)
    if (ref(a)) return `&${emitPlace(f, a.expr)}`;
    const spill = mustSpill(classes, i) || (elementRef && classes[i] === EFFECT);
    if (a.mode === "own") return taken.own(a.expr, spill);
    const s = emitExpr(f, a.expr);
    // a read argument is borrowed: a copy made here owns nothing
    if (spill && !f.isTemp(s) && !isUnitLike(a.expr.type)) return f.alias(a.expr.type, s);
    return s;
  });
  taken.finish();
  return out;
}

// ---------------------------------------------------------------- entry points

/** Node kinds whose result is a freshly made value (as opposed to a read of a place). */
const PRODUCERS = new Set<TExpr["kind"]>(["Call", "CallValue", "Builtin", "Binary", "Tuple", "StructLit", "Variant", "ListLit", "Default"]);

export function emitExpr(f: FnGen, e: TExpr): string {
  const h = EMIT[e.kind] as Handler<TExpr["kind"]>;
  // (those that `emitInto` handles pass through `around` there)
  const s = Object.hasOwn(INTO, e.kind) ? h(f, e) : around(f, e, () => h(f, e));
  // every temporary of a move type gets a named C local (ownership tracks them by name)
  if (PRODUCERS.has(e.kind) && !isCopy(e.type) && !f.isTemp(s)) return f.spill(e.type, s);
  return s;
}

/** Evaluates an expression whose value is not used. */
export function emitDiscard(f: FnGen, e: TExpr): void {
  emitInto(f, e, null);
}

/**
 * Evaluates `e` and stores the value in the C variable `dest` (null: value unused).
 * Block-like expressions write into `dest` directly from each branch.
 */
export function emitInto(f: FnGen, e: TExpr, dest: string | null): void {
  if (dest !== null && isUnitLike(e.type)) dest = null;
  const into = INTO[e.kind] as IntoHandler<TExpr["kind"]> | undefined;
  if (into !== undefined) {
    around(f, e, () => into(f, e, dest));
    return;
  }
  if (dest !== null && e.kind === "Variant") {
    // Field by field. The same value as a compound literal reaches `dest` through a copy of the
    // whole union, which gcc loads back in wider pieces than it was stored in (slow, and it also
    // writes the bytes that this variant does not use).
    const values = emitOwnedOperands(f, e.inits.map((i) => i.value));
    f.line(`${dest}.tag = ${e.variant.index};`);
    e.inits.forEach((init, i) => f.line(`${dest}.u.${variantMember(e.variant.name)}.${fieldName(init.field.name)} = ${values[i]};`));
    return;
  }
  // a value that is stored is taken (moved); an unused one is only evaluated
  const v = dest !== null ? takeNow(f, e) : emitExpr(f, e);
  if (dest !== null) f.line(`${dest} = ${v};`);
  else if (f.isTemp(v)) f.line(`(void)${v};`);
  else if (!isAtom(v) && exprClass(e) >= PANIC && !isUnitLike(e.type)) f.line(`(void)${v};`);
}

/** Used by FnGen for function bodies. */
export function emitBlockInto(f: FnGen, e: TExpr, dest: string | null): void {
  emitInto(f, e, dest);
}

/**
 * The C lvalue of a place expression (or of any expression: a value that is not a place is
 * put into a temporary first, so `f().x` and `make()[0]` work too).
 *
 * The lvalue of an element (`xs[i]`, `m[k]`) is a call that checks the index or key and
 * computes the address each time it is evaluated; the index or key itself is evaluated once,
 * here. So the string may be used several times, and it never holds an address across code
 * that could change the collection.
 */
export function emitPlace(f: FnGen, e: TExpr): string {
  switch (e.kind) {
    case "Local":
      return f.local(e.local);
    case "Field":
      return `${emitPlace(f, e.obj)}.${fieldName(e.field.name)}`;
    case "TupleField":
      return `${emitPlace(f, e.obj)}._${e.index}`;
    case "Deref":
      return `(*(${f.g.ctype(e.type)} *)${emitPlace(f, e.obj)})`;
    case "Index": {
      const fast = fastAccess(f, e);
      if (fast !== null) return fast;
      const base = emitPlace(f, e.obj);
      const ct = f.g.ctype(e.type);
      const loc = f.loc(e.span);
      const v = emitExpr(f, e.index);
      if (e.coll === "list") {
        const i = exprClass(e.index) === CONST || f.isTemp(v) ? v : f.spill(U64, v);
        return `(*(${ct} *)ic_list_at(&${base}, ${i}, sizeof(${ct}), ${loc}))`;
      }
      if (e.coll === "slot") return `(*(${ct} *)(uintptr_t)${v})`;
      const k = f.isTemp(v) ? v : f.alias(e.index.type, v); // the key is only borrowed
      return `(*(${ct} *)ic_map_must(${f.g.derive.mapFind(e.index.type, e.type, base, `&${k}`)}, ${loc}))`;
    }
    default: {
      const v = emitExpr(f, e);
      return f.isTemp(v) ? v : f.spill(e.type, v);
    }
  }
}

/** A value of the right C type for code that is never reached. */
function zeroValue(f: FnGen, t: Type): string {
  const p = prune(t);
  if (p.k === "bool") return "false";
  if (p.k === "app" && p.name !== "List") return "0"; // a null handle
  if (primCType(p) !== null && p.k !== "str" && p.k !== "app" && p.k !== "hasher" && p.k !== "fn") return "0";
  return `((${f.g.ctype(p)}){0})`;
}

/** The iterations of a range loop whose indexes are all known to be in range (emit_loop.ts). */
function emitFastLoop(f: FnGen, e: Extract<TExpr, { kind: "ForRange" }>, i: string, end: string, onBreak: string): void {
  const plan = planFastLoop(f, e, i, end);
  if (plan === null) return;
  f.open(`for (; ${i} < ${plan.bound}; ${i}++) {`);
  const scope = enterScope(f, "loop");
  scope.onBreak = onBreak; // leaves the checked loop that follows as well
  const saved = f.fast;
  f.fast = plan.fast;
  f.declLocal(e.local, i);
  emitInto(f, e.body, null);
  f.fast = saved;
  leaveScope(f);
  f.close();
}

// ---------------------------------------------------------------- operators

const CMP_OPS = new Set(["==", "!=", "<", "<=", ">", ">="]);

/** C expression for `a OP b` on operands of type `t0` (already evaluated, in order). */
export function binaryExpr(f: FnGen, op: Exclude<BinOp, "&&" | "||">, t0: Type, a: string, b: string, span: Span): string {
  const t = prune(t0);
  if (CMP_OPS.has(op)) {
    if (t.k === "int" || t.k === "float" || t.k === "bool" || t.k === "char") return `(${a} ${op} ${b})`;
    if (isUnitLike(t)) return op === "==" || op === "<=" || op === ">=" ? "true" : "false";
    if (op === "==") return f.g.derive.eqExpr(t, a, b);
    if (op === "!=") return `(!${f.g.derive.eqExpr(t, a, b)})`;
    return `(${f.g.derive.cmpExpr(t, a, b)} ${op} 0)`;
  }
  if (t.k === "str" && op === "+") return `ic_str_concat(${a}, ${b})`;
  if (t.k === "float") {
    if (op === "%") return `${t.bits === 32 ? "fmodf" : "fmod"}(${a}, ${b})`;
    return `(${a} ${op} ${b})`;
  }
  if (t.k === "int") {
    const n = t.name;
    const loc = f.loc(span);
    switch (op) {
      case "+":
        return `ic_add_${n}(${a}, ${b}, ${loc})`;
      case "-":
        return `ic_sub_${n}(${a}, ${b}, ${loc})`;
      case "*":
        return `ic_mul_${n}(${a}, ${b}, ${loc})`;
      case "/":
        return `ic_div_${n}(${a}, ${b}, ${loc})`;
      case "%":
        return `ic_rem_${n}(${a}, ${b}, ${loc})`;
      case "+%":
        return `ic_wadd_${n}(${a}, ${b})`;
      case "-%":
        return `ic_wsub_${n}(${a}, ${b})`;
      case "*%":
        return `ic_wmul_${n}(${a}, ${b})`;
      case "<<":
        return `ic_shl_${n}(${a}, ${b}, ${loc})`;
      case ">>":
        return `ic_shr_${n}(${a}, ${b}, ${loc})`;
      case "&":
      case "|":
      case "^":
        return `((${f.g.ctype(t)})(${a} ${op} ${b}))`;
    }
  }
  const user = operatorFn(f.g, op, t);
  if (user !== null) return user([a, b]);
  return ice(`cannot emit operator ${op} on this type`, span);
}

function builtinCx(f: FnGen, e: Extract<TExpr, { kind: "Builtin" }>): BuiltinEmitCx {
  const argTypes = e.args.map((a) => prune(a.expr.type));
  /** the C literal of a variant of an option type */
  const option = (opt: Type, name: string, value: string | null): string => {
    const t = prune(opt);
    const v = t.k === "enum" ? t.decl.variants.find((x) => x.name === name) : undefined;
    if (!v) return ice(`\`${name}\` of a type that is not an option`, e.span);
    const payload = value === null ? "" : `, .u.${variantMember(name)} = {._0 = ${value}}`;
    return `((${f.g.ctype(t)}){.tag = ${v.index}${payload}})`;
  };
  return {
    recv: argTypes[0] ?? { k: "unit" },
    argTypes,
    ret: prune(e.type),
    typeArgs: e.typeArgs.map(prune),
    loc: f.loc(e.span),
    text: cStrZ(e.text),
    show: (type, expr) => showValue(f, type, expr),
    cmp: (type, a, b) => f.g.derive.cmpExpr(type, a, b),
    eq: (type, a, b) => f.g.derive.eqExpr(type, a, b),
    scratch: (type) => {
      const name = f.fresh();
      f.line(`${f.g.ctype(type)} ${name};`);
      return name;
    },
    clone: (type, expr) => f.g.derive.cloneExpr(type, expr),
    hash: (type, h, expr) => `(${f.g.derive.hashStmt(h, type, expr).replace(/;$/, "")})`,
    ctype: (type) => f.g.ctype(type),
    // the copy owns nothing: the argument is borrowed, or was taken by the call already
    tmp: (type, expr) => (f.isTemp(expr) ? expr : f.alias(type, expr)),
    drop: (type) => f.g.derive.dropVoidFn(type),
    cloneFn: (type) => f.g.derive.cloneVoidFn(type),
    mapDrop: (type) => f.g.derive.mapDropFn(type),
    key: (type) => f.g.derive.keyFns(type),
    maps: f.g.derive,
    sortFn: (type) => f.g.derive.sortFn(type),
    some: (opt, expr) => option(opt, "Some", expr),
    none: (opt) => option(opt, "None", null),
  };
}

/** A C expression of type ic_str with the Show text of a value; a `str` is used as it is. */
export function showValue(f: FnGen, type: Type, value: string): string {
  if (prune(type).k === "str") return value;
  const t = f.fresh();
  f.line(`ic_str ${t} = {0, 0, 0};`);
  f.scope.temps.push({ name: t, type: { k: "str" } });
  f.line(f.g.derive.showStmt(`&${t}`, type, value));
  return t;
}

// ---------------------------------------------------------------- block-like expressions

/** `emitInto` for an expression that is a step (emit_step.ts): the value of a block, the body of an arm. */
export function stepInto(f: FnGen, e: TExpr, dest: string | null): void {
  stepOf(f, e);
  emitInto(f, e, dest);
}

function blockInto(f: FnGen, e: TBlock, dest: string | null): void {
  f.open("{");
  enterScope(f, "block");
  e.stmts.forEach((s, i) => {
    stepOfStmt(f, s);
    const view = s.kind === "Let" ? letView(f, s, e.tail === null ? e.stmts.slice(i + 1) : [...e.stmts.slice(i + 1), e.tail]) : null;
    emitStmt(f, s, view);
  });
  if (e.tail !== null) stepInto(f, e.tail, dest);
  leaveScope(f, prune(e.type).k !== "never");
  f.close();
}

/** A branch of an `if`: always braced. */
function branchInto(f: FnGen, e: TExpr, dest: string | null): void {
  if (e.kind === "Block") {
    blockInto(f, e, dest);
    return;
  }
  f.open("{");
  enterScope(f, "block");
  stepInto(f, e, dest);
  leaveScope(f, prune(e.type).k !== "never");
  f.close();
}

function ifInto(f: FnGen, e: Extract<TExpr, { kind: "If" }>, dest: string | null): void {
  step(f, e.cond.span);
  const c = emitExpr(f, e.cond);
  endStep(f);
  f.line(`if (${c})`);
  branchInto(f, e.then, dest);
  if (e.else !== null) {
    f.line("else");
    branchInto(f, e.else, dest);
  }
}

function ifLetInto(f: FnGen, e: Extract<TExpr, { kind: "IfLet" }>, dest: string | null): void {
  f.open("{");
  enterScope(f, "block");
  step(f, e.scrut.span);
  const sc = emitScrut(f, e.scrut, e.mode);
  endStep(f);
  const test = patTest(f, e.pat, sc.v);
  // a temporary is taken on both paths; a variable (consuming `if let`) only where it matches
  if (sc.owned === "temp") takeScrut(f, sc);
  f.open(`if (${test}) {`);
  enterScope(f, "block");
  if (sc.owned === "local") takeScrut(f, sc);
  patBind(f, e.pat, sc.v);
  if (sc.owned !== null) ownPattern(f, e.pat, sc.v);
  emitInto(f, e.then, dest);
  leaveScope(f, prune(e.then.type).k !== "never");
  f.close();
  if (e.else !== null || (sc.owned === "temp" && test !== "1")) {
    f.open("else {");
    enterScope(f, "block");
    if (sc.owned === "temp") dropValue(f, sc.type, sc.v);
    if (e.else !== null) emitInto(f, e.else, dest);
    leaveScope(f, e.else === null || prune(e.else.type).k !== "never");
    f.close();
  }
  leaveScope(f);
  f.close();
}

function matchInto(f: FnGen, e: Extract<TExpr, { kind: "Match" }>, dest: string | null): void {
  f.open("{");
  enterScope(f, "block");
  step(f, e.scrut.span);
  const sc = emitScrut(f, e.scrut, e.mode);
  endStep(f);
  const byRef = e.mode === "ref";
  // every arm takes the scrutinee (a temporary, or the variable of a consuming match)
  const owning = sc.owned !== null;
  if (owning) takeScrut(f, sc);
  const s = sc.v;
  const held = owning ? { name: s, type: sc.type } : null;
  const end = f.fresh("ic_arm_end_");
  let jumps = 0;
  let total = false;
  for (const arm of e.arms) {
    // With a guard, each alternative of an or-pattern that binds variables is tried on its
    // own: if the guard fails for the bindings of one alternative, a later one may still match.
    const ors = arm.guard !== null ? bindingOrs(arm.pat) : [];
    if (arm.guard !== null && ors.length > 0) {
      const diverges = prune(arm.body.type).k === "never";
      const test = patTest(f, arm.pat, s);
      f.open(test === "1" ? "{" : `if (${test}) {`);
      // one selector per or-pattern; the combinations are tried in order, leftmost slowest
      const sel = new Map(ors.map((o) => [o as TPat, f.fresh("alt")]));
      for (const name of sel.values()) f.line(`uint32_t ${name} = 0;`);
      const retry = f.fresh("ic_arm_retry_");
      f.line(`${retry}:;`);
      f.open(`if (${patTest(f, arm.pat, s, sel)}) {`);
      const armScope = enterScope(f, "block");
      patBind(f, arm.pat, s, byRef, sel);
      // the guard only looks at the bindings; they take their parts once it has passed
      const g = emitGuard(f, arm.guard, armScope, held);
      f.open(`if (${g}) {`);
      enterScope(f, "block");
      if (owning) ownPattern(f, arm.pat, s, sel);
      stepInto(f, arm.body, dest);
      if (!diverges) {
        unwindTo(f, armScope);
        f.line(`goto ${end};`);
        jumps++;
      }
      leaveScope(f, false);
      f.close();
      leaveScope(f); // the guard failed: try the next combination
      f.close();
      for (let i = ors.length - 1; i >= 0; i--) {
        const name = sel.get(ors[i]!)!;
        f.line(`if (++${name} < ${ors[i]!.alts.length}) goto ${retry};`);
        if (i > 0) f.line(`${name} = 0;`);
      }
      f.close();
      continue;
    }
    const test = patTest(f, arm.pat, s);
    const always = test === "1" && arm.guard === null;
    f.open(always ? "{" : `if (${test}) {`);
    const armScope = enterScope(f, "block");
    patBind(f, arm.pat, s, byRef);
    const diverges = prune(arm.body.type).k === "never";
    if (arm.guard !== null) {
      // the guard only looks at the bindings; they take their parts once it has passed
      const g = emitGuard(f, arm.guard, armScope, held);
      f.open(`if (${g}) {`);
      enterScope(f, "block");
      if (owning) ownPattern(f, arm.pat, s);
      stepInto(f, arm.body, dest);
      if (!diverges) {
        // leaving the arm with the guard passed
        unwindTo(f, armScope);
        f.line(`goto ${end};`);
        jumps++;
      }
      leaveScope(f, false);
      f.close();
      leaveScope(f); // the guard failed: fall through to the next arm
    } else {
      if (owning) ownPattern(f, arm.pat, s);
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
  if (!total) {
    // exhaustiveness was checked; this guards against a compiler bug
    f.line(`ic_panic("internal error: no match arm matched", ${f.loc(e.span)});`);
  }
  if (jumps > 0) f.line(`${end}:;`);
  leaveScope(f, prune(e.type).k !== "never");
  f.close();
}

function loopInto(f: FnGen, e: Extract<TExpr, { kind: "Loop" }>, dest: string | null): void {
  f.open("for (;;) {");
  const scope = enterScope(f, "loop");
  scope.breakVar = dest;
  round(f);
  emitInto(f, e.body, null);
  leaveScope(f);
  f.close();
}

type IntoHandler<K extends TExpr["kind"]> = (f: FnGen, e: Extract<TExpr, { kind: K }>, dest: string | null) => void;

/** The expressions that write into their destination from each branch. */
const INTO: { [K in TExpr["kind"]]?: IntoHandler<K> } = {
  Block: blockInto,
  If: ifInto,
  IfLet: ifLetInto,
  Match: matchInto,
  Loop: loopInto,
  Group: (f, e, dest) => emitGroup(f, e, dest),
};

/** Emits a block-like expression that has a value through a result temporary. */
function viaTemp(f: FnGen, e: TExpr): string {
  if (isUnitLike(e.type)) {
    emitInto(f, e, null);
    return "0";
  }
  const t = f.declTemp(e.type);
  emitInto(f, e, t);
  // the scope owns the result from here on (not before: the expression may leave early)
  f.noteTemp(t, e.type);
  return t;
}

// ---------------------------------------------------------------- handlers

const EMIT: Handlers = {
  Group: (f, e) => viaTemp(f, e),
  Spawn: (f, e) => emitSpawn(f, e),
  Gather: (f, e) => emitGather(f, e),
  First: (f, e) => emitFirst(f, e),
  IntLit(_f, e) {
    const t = prune(e.type);
    if (t.k !== "int") return ice("integer literal without an integer type", e.span);
    return cInt(t as IntType, e.value);
  },
  FloatLit(_f, e) {
    const t = prune(e.type);
    if (t.k !== "float") return ice("float literal without a float type", e.span);
    return cFloat((t as FloatType).bits, t.bits === 32 ? e.value32 : e.value);
  },
  BoolLit: (_f, e) => (e.value ? "true" : "false"),
  CharLit: (_f, e) => `UINT32_C(${e.value})`,
  StrLit: (_f, e) => cStr(e.value),
  Unit: () => "0",

  Interp(f, e) {
    const t = f.fresh();
    f.line(`ic_str ${t} = {0, 0, 0};`);
    f.scope.temps.push({ name: t, type: { k: "str" } });
    for (const part of e.parts) {
      if (typeof part === "string") {
        const { lit, len } = cBytes(part);
        f.line(`ic_str_push_bytes(&${t}, ${lit}, ${len});`);
      } else {
        // each part is consumed by its own statement, so the parts run in order
        const v = emitExpr(f, part);
        f.line(f.g.derive.showStmt(`&${t}`, part.type, v));
      }
    }
    return t;
  },

  Local: (f, e) => f.local(e.local),

  Const(_f, e) {
    if (e.decl.value === null) return ice(`constant ${e.decl.name} has no value`, e.span);
    return cConst(e.decl.type, e.decl.value);
  },

  Unary(f, e) {
    const a = emitExpr(f, e.operand);
    const t = prune(e.type);
    if (e.op === "!") return `(!${a})`;
    if (e.op === "~") return `((${f.g.ctype(t)})(~${a}))`;
    if (t.k === "int") return `ic_neg_${t.name}(${a}, ${f.loc(e.span)})`;
    if (t.k !== "float") {
      const user = operatorFn(f.g, "neg", t);
      if (user !== null) return user([a]);
    }
    return `(-${a})`;
  },

  Binary(f, e) {
    const [a, b] = emitOperands(f, [e.lhs, e.rhs]);
    return binaryExpr(f, e.op, e.lhs.type, a!, b!, e.span);
  },

  Logical(f, e) {
    const a = emitExpr(f, e.lhs);
    // the right operand runs only if needed: if it needs statements they go inside an `if`
    enterScope(f, "block");
    const rhs = f.capture(() => emitExpr(f, e.rhs));
    if (rhs.lines.length === 0) {
      leaveScope(f, false);
      return `(${a} ${e.op} ${rhs.value})`;
    }
    const scope = f.scope;
    f.scope = scope.parent!;
    const t = f.spill(e.type, a);
    f.scope = scope;
    f.open(e.op === "&&" ? `if (${t}) {` : `if (!${t}) {`);
    f.splice(rhs.lines, 1);
    f.line(`${t} = ${rhs.value};`);
    leaveScope(f);
    f.close();
    return t;
  },

  Call(f, e) {
    const call = callString(f, e);
    if (isUnitLike(e.type)) {
      f.line(`${call};`);
      return "0";
    }
    return call;
  },

  Builtin(f, e) {
    const fast = fastAccess(f, e);
    if (fast !== null) return fast;
    let args = emitArgs(f, e.args);
    if (e.def.atoms) {
      args = args.map((a, i) => (isAtom(a) || e.args[i]!.mode === "inout" ? a : f.alias(e.args[i]!.expr.type, a)));
    }
    const c = whileBusy(f, e.args, args, false, e.def.c(args, builtinCx(f, e)));
    if (isUnitLike(e.type)) {
      // the template may be a call returning void or an expression whose `()` value is unused
      f.line(`(void)(${c});`);
      return "0";
    }
    return c;
  },

  Conv(f, e) {
    const a = emitExpr(f, e.operand);
    const to = prune(e.type);
    const from = prune(e.operand.type);
    if (e.mode === "sat" && to.k === "int") {
      if (from.k === "float") return `ic_sat_${to.name}_f((double)${a})`;
      if (from.k === "int") {
        return from.signed ? `ic_sat_${to.name}_i((int64_t)${a})` : `ic_sat_${to.name}_u((uint64_t)${a})`;
      }
    }
    // lossless, wrap (two's complement truncation) and from (nearest float) are C casts
    return `((${f.g.ctype(to)})${a})`;
  },

  Tuple(f, e) {
    const elems = emitOwnedOperands(f, e.elems);
    return `((${f.g.ctype(e.type)}){${elems.join(", ")}})`;
  },

  ListLit(f, e) {
    const t = prune(e.type);
    if (t.k !== "app") return ice("list literal without a list type", e.span);
    const ct = f.g.ctype(t.args[0]!);
    const list = f.fresh();
    f.line(`ic_list ${list} = ic_list_with_capacity(${e.elems.length}, sizeof(${ct}));`);
    f.noteTemp(list, t);
    // each element is stored by its own statement, so the elements run in order
    const counted = needsDrop(f, t.args[0]!);
    e.elems.forEach((el, i) => {
      const v = takeNow(f, el);
      f.line(`((${ct} *)${list}.ptr)[${i}] = ${v};`);
      // the list owns each element as soon as it is stored (a later element may leave early)
      if (counted) f.line(`${list}.len = ${i + 1};`);
    });
    if (!counted) f.line(`${list}.len = ${e.elems.length};`);
    return list;
  },

  Index: emitPlace,
  Deref: emitPlace,
  Default: (f, e) => f.g.derive.defaultExpr(e.type),

  TupleField(f, e) {
    if (isPlace(e)) return emitPlace(f, e);
    return `${emitExpr(f, e.obj)}._${e.index}`;
  },

  Field(f, e) {
    if (isPlace(e)) return emitPlace(f, e);
    return `${emitExpr(f, e.obj)}.${fieldName(e.field.name)}`;
  },

  StructLit(f, e) {
    const ct = f.g.ctype(e.type);
    const values = emitOwnedOperands(f, [...e.inits.map((i) => i.value), ...(e.base ? [e.base] : [])]);
    if (e.base !== null) {
      // `..base`: the base is taken whole; the fields given here replace (and destroy) its own
      const t = f.spill(e.type, values[values.length - 1]!);
      const st = prune(e.type);
      e.inits.forEach((init, i) => {
        const place = `${t}.${fieldName(init.field.name)}`;
        if (st.k === "struct") dropValue(f, fieldTypeIn(st, init.field), place);
        f.line(`${place} = ${values[i]};`);
      });
      return t;
    }
    if (e.inits.length === 0) return `((${ct}){0})`;
    const inits = e.inits.map((init, i) => `.${fieldName(init.field.name)} = ${values[i]}`);
    return `((${ct}){${inits.join(", ")}})`;
  },

  Variant(f, e) {
    const ct = f.g.ctype(e.type);
    const v = e.variant;
    if (e.inits.length === 0) return `((${ct}){.tag = ${v.index}})`;
    const values = emitOwnedOperands(f, e.inits.map((i) => i.value));
    const inits = e.inits.map((init, i) => `.${fieldName(init.field.name)} = ${values[i]}`);
    return `((${ct}){.tag = ${v.index}, .u.${variantMember(v.name)} = {${inits.join(", ")}}})`;
  },

  Block: viaTemp,
  If: viaTemp,
  IfLet: viaTemp,
  Match: viaTemp,
  Loop: viaTemp,

  While(f, e) {
    enterScope(f, "loop");
    const cond = f.capture(() => (step(f, e.cond.span), emitExpr(f, e.cond)));
    endStep(f);
    if (cond.lines.length === 0) {
      f.open(`while (${cond.value}) {`);
    } else {
      f.open("for (;;) {");
      f.splice(cond.lines, 1);
      if (f.scope.temps.length === 0) f.line(`if (!${cond.value}) break;`);
      else {
        // the condition made temporaries: they are destroyed on the way out too
        f.open(`if (!${cond.value}) {`);
        unwindTo(f, f.scope);
        f.line("break;");
        f.close();
      }
    }
    round(f);
    emitInto(f, e.body, null);
    leaveScope(f);
    f.close();
    return "0";
  },

  WhileLet(f, e) {
    f.open("for (;;) {");
    const loop = enterScope(f, "loop");
    step(f, e.scrut.span);
    const sc = emitScrut(f, e.scrut, e.mode);
    endStep(f);
    const test = patTest(f, e.pat, sc.v);
    if (test !== "1") {
      // no match: the loop ends. A temporary scrutinee is destroyed with the scope; a variable
      // (consuming `while let`) keeps its value and is destroyed by its own scope.
      f.open(`if (!${test}) {`);
      unwindTo(f, loop);
      f.line("break;");
      f.close();
    }
    if (sc.owned !== null) takeScrut(f, sc);
    patBind(f, e.pat, sc.v, e.mode === "ref");
    if (sc.owned !== null) ownPattern(f, e.pat, sc.v);
    round(f);
    emitInto(f, e.body, null);
    leaveScope(f);
    f.close();
    return "0";
  },

  ForRange(f, e) {
    const ct = f.g.ctype(e.local.type);
    step(f, e.lo.span);
    const [lo, hi] = emitOperands(f, [e.lo, e.hi]);
    endStep(f);
    const again = f.stepName === null ? "" : `${stepCode(f, e.lo.span)}, `; // the next round is a step
    f.open("{");
    const i = f.fresh("i");
    const end = f.fresh("end");
    // the surrogates U+D800..U+DFFF are not chars: a range of `char` steps over them
    const next = prune(e.local.type).k === "char" ? `(${i} == 0xD7FF ? (${i} = 0xE000) : ${i}++)` : `${i}++`;
    f.line(`${ct} ${i} = ${lo};`);
    f.line(`${ct} ${end} = ${hi};`);
    if (e.inclusive) {
      // `i++` after the last value could overflow, so the step checks for the end first
      const done = f.fresh("done");
      f.line(`bool ${done} = !(${i} <= ${end});`);
      emitFastLoop(f, e, i, end, `${done} = true;`);
      f.open(`for (; !${done}; ${again}${i} == ${end} ? (void)(${done} = true) : (void)${next}) {`);
    } else {
      emitFastLoop(f, e, i, end, `${i} = ${end};`);
      f.open(`for (; ${i} < ${end}; ${again}${next}) {`);
    }
    enterScope(f, "loop");
    f.declLocal(e.local, i);
    round(f);
    emitInto(f, e.body, null);
    leaveScope(f);
    f.close();
    f.close();
    return "0";
  },

  ForEach(f, e) {
    const itemType = e.pat.type;
    const item = f.g.ctype(itemType);
    f.open("{");
    // a collection that is not a place is a temporary of this scope: it lives as long as the loop
    enterScope(f, "block");
    // the collection: a pointer to the list (frozen for the loop, so the address is stable),
    // or the map handle
    const src = f.fresh("it");
    step(f, e.iter.span);
    const again = f.stepName === null ? "" : stepCode(f, e.iter.span); // the next round is a step
    const view = forEachView(f, e);
    if (view !== null) {
      // the pieces of a string, one after the other (emit_view.ts)
      const i = f.fresh("i");
      f.open(e.enumerate ? `for (uint64_t ${i} = 0; ${view.head}; ${i}++) {` : `while (${view.head}) {`);
      enterScope(f, "loop");
      const v = f.fresh("item");
      f.line(e.enumerate ? `${item} ${v} = {${i}, ${view.piece}};` : `${item} ${v} = ${view.piece};`);
      f.line(`(void)${v};`);
      patBind(f, e.pat, v);
    } else if (e.source === "list") {
      f.line(`ic_list *${src} = &${emitPlace(f, e.iter)};`);
      const i = f.fresh("i");
      const iterType = prune(e.iter.type);
      const elem = f.g.ctype(iterType.k === "app" ? iterType.args[0]! : itemType);
      f.open(`for (uint64_t ${i} = 0; ${i} < ${src}->len; ${again === "" ? "" : `${again}, `}${i}++) {`);
      enterScope(f, "loop");
      const at = `((${elem} *)${src}->ptr)[${i}]`;
      if (e.byRef) {
        if (e.pat.kind !== "Bind") return ice("mutable iteration without a plain binding", e.span);
        f.scope.locals.push(e.pat.local);
        f.line(`${elem} *${localCName(e.pat.local)} = &${at};`);
        f.line(`(void)${localCName(e.pat.local)};`);
        seeLocal(f, e.pat.local);
      } else {
        const v = f.fresh("item");
        f.line(e.enumerate ? `${item} ${v} = {${i}, ${at}};` : `${item} ${v} = ${at};`);
        f.line(`(void)${v};`);
        patBind(f, e.pat, v);
      }
    } else {
      f.line(`ic_map *${src} = ${emitExpr(f, e.iter)};`);
      const cur = f.fresh("cur");
      const kp = f.fresh("kp");
      const vp = f.fresh("vp");
      f.line(`size_t ${cur} = 0;`);
      f.line(`void *${kp} = 0, *${vp} = 0;`);
      const more = `ic_map_next(${src}, &${cur}, &${kp}, &${vp})`;
      f.open(again === "" ? `while (${more}) {` : `for (; ${more}; ${again}) {`);
      enterScope(f, "loop");
      const v = f.fresh("item");
      const t = prune(itemType);
      if (e.source === "map" && t.k === "tuple") {
        f.line(`${item} ${v} = {*(${f.g.ctype(t.elems[0]!)} *)${kp}, *(${f.g.ctype(t.elems[1]!)} *)${vp}};`);
      } else {
        f.line(`${item} ${v} = *(${item} *)${kp};`);
      }
      f.line(`(void)${v};`);
      patBind(f, e.pat, v);
    }
    endStep(f);
    round(f);
    emitInto(f, e.body, null);
    leaveScope(f);
    f.close();
    leaveScope(f);
    f.close();
    return "0";
  },

  Break(f, e) {
    const loop = innermostLoop(f);
    if (loop === null) return ice("break outside a loop", e.span);
    if (e.value !== null) {
      if (loop.breakVar !== null && !isUnitLike(e.value.type)) {
        const v = takeNow(f, e.value);
        f.line(`${loop.breakVar} = ${v};`);
      } else {
        emitDiscard(f, e.value);
      }
    }
    unwindTo(f, loop);
    if (loop.onBreak !== undefined) f.line(loop.onBreak);
    f.line("break;");
    return "0";
  },

  Continue(f, e) {
    const loop = innermostLoop(f);
    if (loop === null) return ice("continue outside a loop", e.span);
    unwindTo(f, loop);
    f.line("continue;");
    return "0";
  },

  Return(f, e) {
    if (f.errs.length > 0) return emitFallibleReturn(f, e);
    if (e.value !== null && !isUnitLike(f.ret)) {
      // the value is computed before the scopes are left (defers run after it)
      // (the value is taken first, so leaving the scopes does not destroy it)
      const v = takeNow(f, e.value);
      const t = f.isTemp(v) ? v : f.alias(f.ret, v);
      unwindTo(f, f.fnScope);
      f.line(`return ${t};`);
    } else {
      if (e.value !== null) emitDiscard(f, e.value);
      unwindTo(f, f.fnScope);
      f.line("return;");
    }
    return "0";
  },

  FnRef: emitFnRef,
  CallValue: emitCallValue,
  Closure: emitClosure,

  NeverTo(f, e) {
    emitDiscard(f, e.inner);
    return zeroValue(f, e.type);
  },

  Error(_f, e) {
    return ice("an erroneous expression reached code generation", e.span);
  },

  // errors (emit_errors.ts) and capabilities (emit_caps.ts)
  Raise: (f, e) => emitRaise(f, e),
  Question: (f, e) => emitQuestion(f, e),
  Catch: (f, e) => emitCatch(f, e),
  Try: (f, e) => emitTry(f, e),
  IfaceCall: (f, e) => emitIfaceCall(f, e),
  With: (f, e) => emitWith(f, e),
};
