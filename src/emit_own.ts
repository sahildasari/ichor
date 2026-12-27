// Ownership in the generated C (SPEC.md §6): who owns each value, and where it is destroyed.
//
// THE MODEL. A value of a type that owns heap memory (`needsDrop`) has, at every moment,
// exactly one owner in the generated code:
//   - an owned local (a `let`/`var`, an `own` parameter, a binding of a consuming pattern):
//     registered in `scope.owned`, with a run-time drop flag `<name>_live`;
//   - an owned temporary: a named C local registered in `scope.temps`;
//   - a field / element / box of another owned value.
// Everything else that holds the value's bits is a borrow (a read parameter, a loop variable, a
// binding of a borrowing pattern, an `alias` temporary) and never destroys it.
// A scope destroys what it still owns on every path out of it (`emitScopeDrops`, called from
// the one scope-exit path in emit_scope.ts).
//
// Ownership changes hands in exactly these ways:
//   takeNow(f, e)        evaluate `e` and take the value: a variable is moved (its flag is
//                        cleared), a temporary is unregistered. The caller stores the returned
//                        C expression at once, in something that owns it.
//   Taken                the same for several operands of one consumer (call arguments, fields
//                        of a literal): everything stays owned until `finish()`, so that an
//                        operand that leaves early (`return` inside an argument) destroys the
//                        operands evaluated before it.
//   ownPattern(f, p, v)  the bindings of a pattern take their parts of `v`; what the pattern
//                        does not bind is destroyed.
// These are the emitter's "own" context; the ownership pass (own.ts) checks the same places.
//
// Hooks for other parts of the compiler:
//   exitToFunction(f)    code for leaving every scope up to the function's (defers and drops):
//                        call it before a `return`-like jump out of the function (`?`, `raise`)
//   exitTo(f, scope)     the same up to one enclosing scope
//   takeNow / Taken      "this expression moves its operand"
//   ownLocal(f, l)       "this local (already declared and initialised) owns its value"

import { ice } from "./diag.ts";
import type { TExpr, TPat, LocalVar } from "./tast.ts";
import { isPlace } from "./tast.ts";
import type { Type } from "./types.ts";
import { prune, fieldTypeIn } from "./types.ts";
import type { FnGen } from "./emit.ts";
import { fieldName, variantMember, localCName } from "./emit.ts";
import type { EScope, OwnedTemp } from "./emit_scope.ts";
import { unwindTo } from "./emit_scope.ts";
import { emitExpr, emitOperands, emitPlace, isUnitLike } from "./emit_expr.ts";
import { seeFlag, step } from "./emit_step.ts";
import { patTest } from "./emit_pattern.ts";
import { patLocals, borrowableTuple } from "./own.ts";

/** Does a value of this type own anything that must be destroyed? */
export function needsDrop(f: FnGen, t: Type): boolean {
  return f.g.derive.needsDrop(t);
}

/** Emits the destruction of the value in the C lvalue `lv`. */
export function dropValue(f: FnGen, type: Type, lv: string): void {
  const stmt = f.g.derive.dropStmt(type, lv);
  if (stmt !== "") f.line(stmt);
}

// ---------------------------------------------------------------- scope exit

/** Destroys what `scope` still owns: temporaries, then locals, last declared first. */
export function emitScopeDrops(f: FnGen, scope: EScope): void {
  for (let i = scope.temps.length - 1; i >= 0; i--) {
    const t = scope.temps[i]!;
    if (t.drop !== undefined) t.drop();
    else dropValue(f, t.type, t.name);
  }
  for (let i = scope.owned.length - 1; i >= 0; i--) {
    const l = scope.owned[i]!;
    const flag = f.flags.get(l);
    const stmt = f.g.derive.dropStmt(l.type, f.local(l));
    if (stmt !== "" && flag !== undefined) f.line(`if (${flag}) ${stmt}`);
  }
}

/** Emits the exit code (defers, drops) of every scope from the innermost up to `scope`. */
export function exitTo(f: FnGen, scope: EScope): void {
  unwindTo(f, scope);
}

/**
 * Emits the exit code of every scope up to and including the function's: what must run before
 * control leaves the function from here. The value being returned must have been taken first.
 */
export function exitToFunction(f: FnGen): void {
  unwindTo(f, f.fnScope);
}

// ---------------------------------------------------------------- owners

/** Makes a declared, initialised local the owner of its value: it gets a drop flag. */
export function ownLocal(f: FnGen, l: LocalVar): void {
  if (!needsDrop(f, l.type)) return;
  const flag = `${localCName(l)}_live`;
  f.line(`bool ${flag} = true;`);
  f.line(`(void)${flag};`); // nothing reads it if every way out of the scope is a panic
  f.flags.set(l, flag);
  seeFlag(f, l, flag);
  f.scope.owned.push(l);
}

/** Is `name` a temporary that some enclosing scope owns? */
export function isOwnedTemp(f: FnGen, name: string): boolean {
  for (let s: EScope | null = f.scope; s !== null; s = s.parent) {
    if (s.temps.some((t) => t.name === name)) return true;
  }
  return false;
}

/**
 * Takes a temporary away from its scope: its value now belongs to whoever called. Returns
 * false if `name` is not an owned temporary (a literal, a value that owns nothing).
 */
export function release(f: FnGen, name: string): boolean {
  for (let s: EScope | null = f.scope; s !== null; s = s.parent) {
    const i = s.temps.findIndex((t) => t.name === name);
    if (i < 0) continue;
    // a temporary is consumed on the straight-line path it was made on; anything else would
    // leave it owned on one branch and not on another
    if (s !== f.scope) ice(`temporary ${name} is taken in a scope other than its own`);
    s.temps.splice(i, 1);
    return true;
  }
  return false;
}

/** The drop flag of a local that is being moved; an internal error if it does not own its value. */
function flagOf(f: FnGen, e: TExpr, l: LocalVar): string {
  const flag = f.flags.get(l);
  if (flag === undefined) ice(`\`${l.name}\` is moved but does not own its value`, e.span);
  return flag;
}

/**
 * Evaluates a non-place expression of a type that needs dropping to an owned value: the name
 * of an owned temporary, or a C expression that owns nothing (a literal).
 * A field of a temporary is taken out of it, and the rest of the temporary is destroyed.
 */
function ownedValue(f: FnGen, e: TExpr): string {
  if ((e.kind === "Field" || e.kind === "TupleField") && !isPlace(e)) {
    const base = ownedValue(f, e.obj);
    const access = e.kind === "Field" ? `.${fieldName(e.field.name)}` : `._${e.index}`;
    if (!release(f, base)) return `${base}${access}`;
    const r = f.spill(e.type, `${base}${access}`);
    // destroy the other members
    const t = prune(e.obj.type);
    if (t.k === "struct") {
      for (const fd of t.decl.fields) {
        if (e.kind === "Field" && fd === e.field) continue;
        dropValue(f, fieldTypeIn(t, fd), `${base}.${fieldName(fd.name)}`);
      }
    } else if (t.k === "tuple") {
      t.elems.forEach((et, i) => {
        if (e.kind === "TupleField" && i === e.index) return;
        dropValue(f, et, `${base}._${i}`);
      });
    } else ice("a field of a value that is neither a struct nor a tuple", e.span);
    return r;
  }
  if (e.kind === "Deref") {
    // the contents leave the box; the box itself is released (`*b` of an owned variable `b`
    // takes the whole box)
    let base: string;
    if (e.obj.kind === "Local") {
      const flag = flagOf(f, e.obj, e.obj.local);
      base = f.spill(e.obj.type, f.local(e.obj.local));
      f.line(`${flag} = false;`);
    } else if (isPlace(e.obj) && e.obj.kind !== "Deref") {
      return ice("a value is moved out of a box that is not owned", e.span);
    } else base = ownedValue(f, e.obj);
    const value = `(*(${f.g.ctype(e.type)} *)${base})`;
    if (!release(f, base)) return value;
    const r = f.spill(e.type, value);
    f.line(`ic_box_free(${base});`);
    return r;
  }
  return emitExpr(f, e);
}

/**
 * Evaluates `e` and takes its value: the "own" context. The returned C expression must be
 * stored at once (before anything else is emitted) in something that owns it.
 */
export function takeNow(f: FnGen, e: TExpr): string {
  if (isUnitLike(e.type) || !needsDrop(f, e.type)) return emitExpr(f, e);
  if (e.kind === "Local") {
    f.line(`${flagOf(f, e, e.local)} = false;`);
    return f.local(e.local);
  }
  if (isPlace(e) && e.kind !== "Deref") return ice("a value is moved out of a place that is not a variable", e.span);
  const s = ownedValue(f, e);
  release(f, s);
  return s;
}

/**
 * The operands one consumer takes, evaluated one after the other. Each stays owned (by its
 * variable or as a temporary) until `finish()`, which the consumer calls when every operand
 * has been evaluated and nothing can leave early any more.
 */
export class Taken {
  private f: FnGen;
  private temps: string[] = [];
  private flags: string[] = [];

  constructor(f: FnGen) {
    this.f = f;
  }

  /**
   * Evaluates `e`, to be taken at `finish()`. With `hold` the value is put into a temporary
   * now (later operands may have effects or leave early).
   */
  own(e: TExpr, hold: boolean): string {
    const f = this.f;
    if (isUnitLike(e.type) || !needsDrop(f, e.type)) {
      const s = emitExpr(f, e);
      return hold && !f.isTemp(s) && !isUnitLike(e.type) ? f.alias(e.type, s) : s;
    }
    if (isPlace(e) && e.kind !== "Deref") {
      if (e.kind !== "Local") return ice("a value is moved out of a place that is not a variable", e.span);
      const flag = flagOf(f, e, e.local);
      if (!hold) {
        this.flags.push(flag);
        return f.local(e.local);
      }
      // moved into a temporary now: a later operand may assign to the variable again
      const t = f.spill(e.type, f.local(e.local));
      f.line(`${flag} = false;`);
      this.temps.push(t);
      return t;
    }
    const s = ownedValue(f, e);
    if (isOwnedTemp(f, s)) this.temps.push(s);
    return s;
  }

  /** Hands every operand over to the consumer. Nothing may be emitted between this and the consuming code that could leave the scope. */
  finish(): void {
    for (const flag of this.flags) this.f.line(`${flag} = false;`);
    for (const t of this.temps) release(this.f, t);
    this.flags = [];
    this.temps = [];
  }
}

// ---------------------------------------------------------------- assignment

/**
 * `place = value` where `value` was taken (takeNow): the old value of the place is destroyed
 * first. A variable that was moved out of holds nothing to destroy and becomes alive again.
 */
export function assignPlace(f: FnGen, target: TExpr, place: string, value: string): void {
  if (isUnitLike(target.type)) return;
  if (!needsDrop(f, target.type)) {
    f.line(`${place} = ${value};`);
    return;
  }
  const flag = target.kind === "Local" ? f.flags.get(target.local) : undefined;
  // the new value is complete before the old one goes: it may have been computed from it
  const v = f.isTemp(value) ? value : f.alias(target.type, value);
  const drop = f.g.derive.dropStmt(target.type, place);
  if (flag !== undefined) {
    f.line(`if (${flag}) ${drop}`);
    f.line(`${place} = ${v};`);
    f.line(`${flag} = true;`);
  } else {
    f.line(drop);
    f.line(`${place} = ${v};`);
  }
}

// ---------------------------------------------------------------- patterns

/** The value a pattern is matched against, and who owns it. */
export interface Scrut {
  /** C lvalue or temporary name */
  v: string;
  type: Type;
  /** the patterns take the value: out of an owned temporary, or out of a variable (consuming match) */
  owned: "temp" | "local" | null;
  local: LocalVar | null;
}

function hasIndex(e: TExpr): boolean {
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
 * Evaluates the scrutinee of a `match` / `if let` / `while let` / destructuring `let`.
 * A place is matched where it is (nothing is copied; an element of a collection is looked up
 * once); with `mode` "consume" the patterns take it. Anything else is an owned temporary whose
 * parts the bindings take.
 */
export function emitScrut(f: FnGen, e: TExpr, mode: "borrow" | "consume" | "ref" | undefined): Scrut {
  const type = e.type;
  // (`let (a, b) = *x` takes the contents out of the box: a value, not a place)
  const unboxed = mode === "consume" && e.kind === "Deref" && needsDrop(f, type);
  if (isPlace(e) && !unboxed) {
    if (mode === "ref") {
      // the bindings point into the place: find it once
      const p = f.fresh("p");
      f.line(`${f.g.ctype(type)} *${p} = &${emitPlace(f, e)};`);
      f.line(`(void)${p};`);
      return { v: `(*${p})`, type, owned: null, local: null };
    }
    if (hasIndex(e)) {
      // a shallow copy, so that the tests and bindings do not look the element up again and again
      const t = f.alias(type, emitExpr(f, e));
      f.line(`(void)${t};`);
      return { v: t, type, owned: null, local: null };
    }
    const v = emitPlace(f, e);
    if (mode === "consume" && needsDrop(f, type) && !isUnitLike(type)) {
      if (e.kind !== "Local") return ice("a consuming pattern on a place that is not a variable", e.span);
      flagOf(f, e, e.local);
      return { v, type, owned: "local", local: e.local };
    }
    return { v, type, owned: null, local: null };
  }
  if (isUnitLike(type)) {
    emitExpr(f, e);
    return { v: "0", type, owned: null, local: null };
  }
  if (mode === "borrow" && borrowableTuple(e) && e.kind === "Tuple") {
    // a tuple of places matched without moving them: the tuple is a shallow copy that owns
    // nothing (elements that are not places stay owned by their temporaries)
    const elems = emitOperands(f, e.elems);
    const t = f.alias(type, `((${f.g.ctype(type)}){${elems.join(", ")}})`);
    f.line(`(void)${t};`);
    return { v: t, type, owned: null, local: null };
  }
  const s = needsDrop(f, type) ? ownedValue(f, e) : emitExpr(f, e);
  const t = f.isTemp(s) ? s : f.spill(type, s);
  f.line(`(void)${t};`); // a pattern may not look at the value at all
  return { v: t, type, owned: isOwnedTemp(f, t) ? "temp" : null, local: null };
}

/**
 * Evaluates the guard of a match / catch arm. The arm's bindings only look at the matched
 * value; it belongs to nobody while the arms are tried (each arm that is taken takes it, and
 * control always reaches one), so a guard that leaves early (`?`, `return`) must destroy it:
 * for the time of the guard it is a temporary of the scope around the arm.
 */
export function emitGuard(f: FnGen, guard: TExpr, armScope: EScope, held: OwnedTemp | null): string {
  step(f, guard.span);
  const outer = armScope.parent;
  if (held === null || outer === null) return emitExpr(f, guard);
  outer.temps.push(held);
  const g = emitExpr(f, guard);
  if (outer.temps.pop() !== held) ice("a guard changed the temporaries around its arm", guard.span);
  return g;
}

/** The patterns take the scrutinee from here on: its previous owner no longer destroys it. */
export function takeScrut(f: FnGen, sc: Scrut): void {
  if (sc.owned === "temp") release(f, sc.v);
  else if (sc.owned === "local") f.line(`${f.flags.get(sc.local!)} = false;`);
}

/** The sub-values of an aggregate pattern as (sub-pattern, C access path). */
function parts(p: TPat, v: string): { pat: TPat; value: string }[] {
  switch (p.kind) {
    case "Variant":
      return p.fields.map((sub, i) => ({
        pat: sub,
        value: `${v}.u.${variantMember(p.variant.name)}.${fieldName(p.variant.fields[i]!.name)}`,
      }));
    case "Struct":
      return p.fields.map((sub, i) => ({ pat: sub, value: `${v}.${fieldName(p.decl.fields[i]!.name)}` }));
    case "Tuple":
      return p.elems.map((sub, i) => ({ pat: sub, value: `${v}._${i}` }));
    default:
      return [];
  }
}

/** Destroys the parts of `v` (which matches `p`) that the pattern does not bind. */
function dropRemainder(f: FnGen, p: TPat, v: string, sel: Map<TPat, string> | null): void {
  switch (p.kind) {
    case "Bind":
      return;
    case "Wild":
    case "Lit":
    case "Range":
      dropValue(f, p.type, v);
      return;
    case "Or": {
      // which alternative matched is only known at run time
      // (a guarded arm chose the alternative itself: its selector says which, see patTest)
      const s = sel?.get(p);
      const alts = p.alts.map((alt, i) => ({
        test: s !== undefined ? `${s} == ${i}` : patTest(f, alt, v),
        code: f.capture(() => dropRemainder(f, alt, v, sel)).lines,
      }));
      if (alts.every((a) => a.code.length === 0)) return;
      alts.forEach((a, i) => {
        const last = i === alts.length - 1;
        f.open(i === 0 ? `if (${a.test}) {` : last ? "else {" : `else if (${a.test}) {`);
        f.splice(a.code, 1);
        f.close();
      });
      return;
    }
    default:
      for (const part of parts(p, v)) dropRemainder(f, part.pat, part.value, sel);
  }
}

/**
 * After `patBind(f, p, v)` on a value the pattern takes: the bindings become the owners of
 * their parts and the rest of `v` is destroyed.
 */
export function ownPattern(f: FnGen, p: TPat, v: string, sel: Map<TPat, string> | null = null): void {
  for (const l of patLocals(p)) ownLocal(f, l);
  dropRemainder(f, p, v, sel);
}
