// Steps and frames, for `ichor replay --trace` (SPEC.md §13, design/step-back.md). Only a program built with
// `trace` gets any of this; for all others each function here does nothing.
//
// A function of the program has a frame, `ic_fr`, which knows its caller's. `IC_STEP(site)` before each step counts it and
// stores where the function is, so that a call made during the step can say where it came from (runtime/ic_step.h).

import type { TExpr, TStmt } from "./tast.ts";
import type { FnInfo, ModuleInfo } from "./types.ts";
import type { Span } from "./diag.ts";
import type { FnGen } from "./emit.ts";
import { cStrZ } from "./emit_types.ts";

/** Expressions that are no step of their own, because their parts are. */
const MADE_OF_STEPS = new Set<TExpr["kind"]>(["Block", "If", "IfLet", "Match", "Loop", "While", "WhileLet", "ForRange", "ForEach"]);

/** Expressions that can contain steps and be part of a larger step. */
const CAN_HOLD_STEPS = new Set<TExpr["kind"]>([...MADE_OF_STEPS, "Catch", "With"]);

/** Do the functions of this module have steps? Not those of the prelude and of `std/`. */
export function hasSteps(m: ModuleInfo): boolean {
  return !m.isPrelude && !m.name.startsWith("std.");
}

/** The name of a function in a trace: `parse`, `Item.parse`, `shop.Item.parse` in another module than the entry. */
export function traceName(fn: FnInfo): string {
  const name = fn.ownerName !== null ? `${fn.ownerName}.${fn.name}` : fn.name;
  return fn.module.name === "main" ? name : `${fn.module.name}.${name}`;
}

/** First in the C function of `f`, if it has steps: its frame, which ends with the C function. */
export function enterFrame(f: FnGen, name: string): void {
  f.stepName = name;
  f.line(`IC_FRAME(${cStrZ(name)});`);
}

/** The C expression for one step at `span`. */
export function stepCode(f: FnGen, span: Span): string {
  f.steps++;
  return `IC_STEP(${f.loc(span)})`;
}

/** The step that begins here: what follows belongs to it, until the next one or `endStep`. */
export function step(f: FnGen, span: Span): void {
  if (f.stepName === null) return;
  f.line(`${stepCode(f, span)};`);
  f.site = span;
}

/** First in the body of every loop. */
export function round(f: FnGen): void {
  if (f.stepName !== null) f.line("IC_ROUND();");
}

/** Nothing more of the current step follows, so no code has to put its site back. */
export function endStep(f: FnGen): void {
  f.site = null;
}

/** A statement, the value of a block, or the body of an arm or a closure: a step, unless its parts are. */
export function stepOf(f: FnGen, e: TExpr): void {
  while (e.kind === "NeverTo") e = e.inner;
  if (MADE_OF_STEPS.has(e.kind)) endStep(f);
  else step(f, e.span);
}

export function stepOfStmt(f: FnGen, s: TStmt): void {
  if (s.kind === "Expr") stepOf(f, s.expr);
  else step(f, s.span);
}

/**
 * Emits `e` with `emit`. If steps in it changed the function's site, the one of the step around it is put back:
 * in `match x { .. } + g()` the call of `g` belongs to the line of the whole.
 */
export function around<T>(f: FnGen, e: TExpr, emit: () => T): T {
  if (f.stepName === null || !CAN_HOLD_STEPS.has(e.kind)) return emit();
  const site = f.site;
  const before = f.steps;
  const value = emit();
  if (site !== null && f.steps !== before) f.line(`IC_AT(${f.loc(site)});`);
  f.site = site;
  return value;
}
