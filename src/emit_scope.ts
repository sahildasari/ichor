// Lexical scopes of the generated code and the ONE code path that leaves them.
//
// Every Ichor block, loop body, match arm and function body gets an `EScope`. All locals and
// all named temporaries of move types are registered in their scope. Control leaves a scope
// in exactly two ways, and both end up in `emitScopeExit`:
//   - falling off its end           -> leaveScope(f)
//   - break / continue / return     -> unwindTo(f, target) for every scope up to the target
// (`?` and `raise` will use unwindTo as well.)
// `emitScopeExit` runs the scope's `defer`s in reverse order. Ownership (M2) adds drop calls
// for `scope.locals` and `scope.temps` there, in reverse order of declaration, guarded by
// drop flags where a value may have been moved.

import type { TExpr, LocalVar } from "./tast.ts";
import type { Type } from "./types.ts";
import type { FnGen } from "./emit.ts";
import { emitDiscard } from "./emit_expr.ts";

export interface EScope {
  kind: "fn" | "block" | "loop";
  parent: EScope | null;
  /** locals declared here, in declaration order */
  locals: LocalVar[];
  /** named temporaries of move types created here, in creation order */
  temps: { name: string; type: Type }[];
  /** deferred expressions, in registration order */
  defers: TExpr[];
  /** loop scopes: the variable that receives the value of `break value` */
  breakVar: string | null;
}

export function newScope(kind: EScope["kind"], parent: EScope | null): EScope {
  return { kind, parent, locals: [], temps: [], defers: [], breakVar: null };
}

export function enterScope(f: FnGen, kind: EScope["kind"]): EScope {
  f.scope = newScope(kind, f.scope);
  return f.scope;
}

/**
 * The single place where code for leaving a scope is generated.
 * Today: deferred expressions, last registered first. M2: then drops.
 */
export function emitScopeExit(f: FnGen, scope: EScope): void {
  for (let i = scope.defers.length - 1; i >= 0; i--) {
    emitDiscard(f, scope.defers[i]!);
  }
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
export function unwindTo(f: FnGen, target: EScope): void {
  const start = f.scope;
  for (let s: EScope | null = start; s !== null; s = s.parent) {
    // a defer being run must not see itself again: run the exit code in the parent's context
    f.scope = s.parent ?? s;
    emitScopeExit(f, s);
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
