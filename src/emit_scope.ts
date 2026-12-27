// Lexical scopes of the generated code and the ONE code path that leaves them.
//
// Every Ichor block, loop body, match arm and function body gets an `EScope`. All locals and
// all named temporaries of move types are registered in their scope. Control leaves a scope
// in exactly two ways, and both end up in `emitScopeExit`:
//   - falling off its end           -> leaveScope(f)
//   - break / continue / return     -> unwindTo(f, target) for every scope up to the target
// (`?` and `raise` will use unwindTo as well.)
// `emitScopeExit` runs the scope's `defer`s in reverse order, then destroys what the scope
// still owns: `scope.temps` and `scope.owned`, in reverse order of declaration, the locals
// guarded by their drop flags (emit_own.ts).
// `exitToFunction(f)` (emit_own.ts) is the hook for new kinds of early exit (`?`, `raise`).

import type { TExpr, LocalVar } from "./tast.ts";
import type { Type } from "./types.ts";
import type { FnGen } from "./emit.ts";
import { emitDiscard } from "./emit_expr.ts";
import { stepOf } from "./emit_step.ts";
import { emitScopeDrops } from "./emit_own.ts";

/**
 * `run` generates the expression in the context of the `defer` statement: the exit that runs it
 * may be inside a nested `with`, whose handlers are not the ones the expression means (and are
 * destroyed by then).
 */
export interface Deferred {
  expr: TExpr;
  run: (body: () => void) => void;
}

/** A value without a variable that a scope owns. `drop` replaces the ordinary destruction of `type`. */
export interface OwnedTemp {
  name: string;
  type: Type;
  drop?: () => void;
}

export interface EScope {
  kind: "fn" | "block" | "loop";
  parent: EScope | null;
  /** locals declared here, in declaration order */
  locals: LocalVar[];
  /** named temporaries of move types created here, in creation order */
  temps: OwnedTemp[];
  /** owned locals of types that need destroying, in declaration order (each has a drop flag: emit_own.ts) */
  owned: LocalVar[];
  /** deferred expressions, in registration order */
  defers: Deferred[];
  /** loop scopes: the variable that receives the value of `break value` */
  breakVar: string | null;
  /** loop scopes: a C statement to run before `break` (the unchecked copy of a range loop: emit_loop.ts) */
  onBreak?: string;
  /** the block of a `group`: its `ic_group` variable, waited for before anything is destroyed */
  group: string | null;
}

export function newScope(kind: EScope["kind"], parent: EScope | null): EScope {
  return { kind, parent, locals: [], temps: [], owned: [], defers: [], breakVar: null, group: null };
}

export function enterScope(f: FnGen, kind: EScope["kind"]): EScope {
  f.scope = newScope(kind, f.scope);
  return f.scope;
}

/**
 * The single place where code for leaving a scope is generated: the deferred expressions, last
 * registered first, then the drops of what the scope still owns (emit_own.ts).
 */
export function emitScopeExit(f: FnGen, scope: EScope, failing = false): void {
  // the tasks borrow from this scope: they end first (and are cancelled if an error is leaving)
  if (scope.group !== null) {
    if (failing) f.line(`ic_group_cancel(&${scope.group});`);
    f.line(`ic_group_wait(&${scope.group});`);
  }
  for (let i = scope.defers.length - 1; i >= 0; i--) {
    // a deferred expression gets a scope of its own: its temporaries die with it
    const saved = f.scope;
    f.open("{");
    f.scope = newScope("block", saved);
    f.scope.locals.push(...scope.locals); // they are still there
    const d = scope.defers[i]!;
    const site = f.site;
    stepOf(f, d.expr);
    d.run(() => emitDiscard(f, d.expr));
    f.site = site;
    emitScopeDrops(f, f.scope);
    f.scope = saved;
    f.close();
  }
  emitScopeDrops(f, scope);
}

/** Leaves the innermost scope by falling off its end (`reachable` false: after a jump). */
export function leaveScope(f: FnGen, reachable = true): void {
  const scope = f.scope;
  // the exit code itself runs in the parent's context (as in unwindTo)
  if (scope.parent !== null) f.scope = scope.parent;
  if (reachable) emitScopeExit(f, scope);
}

/**
 * Emits the exit code of every scope from the innermost up to and including `target`, without
 * leaving them (the jump statement that follows does that). Used by break/continue/return.
 */
export function unwindTo(f: FnGen, target: EScope, failing = false): void {
  const start = f.scope;
  for (let s: EScope | null = start; s !== null; s = s.parent) {
    // a defer being run must not see itself again: run the exit code in the parent's context
    f.scope = s.parent ?? s;
    emitScopeExit(f, s, failing);
    if (s === target) break;
  }
  f.scope = start;
}

/** The innermost enclosing loop scope, for break / continue. */
export function innermostLoop(f: FnGen): EScope | null {
  for (let s: EScope | null = f.scope; s !== null; s = s.parent) {
    if (s.kind === "loop") return s;
  }
  return null;
}
