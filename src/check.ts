// The checker: AST -> typed tree (tast.ts).
//
// `Checker` holds the state shared by all the per-concern modules:
//   check_decl.ts     collecting declarations, signatures, derives, bodies
//   check_types.ts    resolving type syntax
//   check_expr.ts     literals, names, operators, tuples, fields
//   check_call.ts     calls, methods, conversions, struct literals
//   check_control.ts  blocks, if, match, loops, break/continue/return
//   check_stmt.ts     let, assignment, assert, defer
//   check_pattern.ts  patterns;  exhaust.ts  exhaustiveness
//   check_task.ts     group / spawn / gather / first, and data-race freedom
// Each module exports a table of handlers keyed by AST node kind; they are merged below.

import type { Label, Span } from "./diag.ts";
import { Diagnostics, ice } from "./diag.ts";
import type * as A from "./ast.ts";
import type { TExpr, TStmt, LocalVar } from "./tast.ts";
import { isPlace, placeRoot } from "./tast.ts";
import type { Type, FnInfo, ModuleInfo, Program, TestInfo, TypeVar, TypeParam, ItemInfo, AliasInfo, BuiltinTrait, Lang, TraitInfo, InterfaceInfo } from "./types.ts";
import { requireCapability } from "./check_caps.ts";
import { rejectUnhandled } from "./check_errors.ts";
import {
  prune, unify, tryUnify, typeStr, I64, F64, ERROR, UNIT, intMin, intMax, freshVar, hasTrait, containsVar,
} from "./types.ts";
import { exprHandlers as basicHandlers } from "./check_expr.ts";
import { exprHandlers as callHandlers } from "./check_call.ts";
import { exprHandlers as controlHandlers } from "./check_control.ts";
import { exprHandlers as taskHandlers, checkTasks } from "./check_task.ts";
import { exprHandlers as closureHandlers, markLocalClosures } from "./check_closure.ts";
import { exprHandlers as iterHandlers } from "./check_iter.ts";
import { implementsTrait } from "./traits.ts";
import { exprHandlers as errorHandlers } from "./check_errors.ts";
import { exprHandlers as capHandlers } from "./check_caps.ts";
import { stmtHandlers } from "./check_stmt.ts";
import { resolveType } from "./check_types.ts";
import { addDeriving, conversionHint, didYouMean } from "./suggest.ts";
import { checkOwnership } from "./own.ts";
import "./builtins_coll.ts"; // registers the List/Map/Set/Box built-ins
import "./builtins_conc.ts"; // registers the Channel/Mutex/Atomic built-ins

export type ExprHandler<K extends A.Expr["kind"]> = (
  cx: Checker,
  e: Extract<A.Expr, { kind: K }>,
  expected: Type | null,
  discard: boolean,
) => TExpr;
export type ExprHandlers = { [K in A.Expr["kind"]]?: ExprHandler<K> };

export type StmtHandler<K extends A.Stmt["kind"]> = (cx: Checker, s: Extract<A.Stmt, { kind: K }>) => TStmt | null;
export type StmtHandlers = { [K in A.Stmt["kind"]]?: StmtHandler<K> };

// built on first use: the handler modules and this one import each other
let exprHandlerTable: ExprHandlers | null = null;
function exprHandlers(): ExprHandlers {
  return (exprHandlerTable ??= {
    ...basicHandlers,
    ...callHandlers,
    ...controlHandlers,
    ...taskHandlers,
    ...errorHandlers,
    ...capHandlers,
    ...closureHandlers,
    ...iterHandlers,
  });
}

export interface Scope {
  vars: Map<string, LocalVar>;
  parent: Scope | null;
}

export interface LoopCx {
  kind: "loop" | "while" | "for";
  /** type of `break` values of a `loop`; null until the first `break` */
  result: Type | null;
  breaks: number;
}

/** What is being checked: a function body or a test body. */
export interface BodyCx {
  fn: FnInfo | null;
  test: TestInfo | null;
  ret: Type;
  loops: LoopCx[];
  /** the type named by `Self` here, if any */
  selfType: Type | null;
  /**
   * The capability context (SPEC.md §9): the interfaces usable here. The `uses` clause; every
   * host one in `main`; `Console` in tests; `with` checks its body under a larger set. Treat the
   * set as a value: replace it, never mutate it (see check_caps.ts `withCaps`).
   */
  caps: ReadonlySet<InterfaceInfo>;
  /** set while checking an escaping closure: any capability use is E0512 instead of E0510 */
  capsEscaping?: boolean;
  /** the error set `raise` and `?` propagate into (SPEC.md §8); absent: none */
  errors?: Type[];
  /** a closure whose error set is inferred: errors outside `errors` are collected here (errsets.ts) */
  errSink?: TypeVar;
  /** `test` / `prop` bodies: `?` and `raise` accept any error type, an error fails the test */
  anyError?: boolean;
  /**
   * Set while checking the body of a closure literal (check_closure.ts). An escaping closure
   * has no capabilities of its own (`capsEscaping` is set with it).
   */
  closure?: { escaping: boolean };
  /** set in the body of a `prop` itself (not in its closures): `assume` is allowed */
  inProp?: boolean;
  /** lexically inside a `group` block: `spawn` is allowed (check_task.ts) */
  group?: boolean;
  /** the body of a task: it cannot raise */
  task?: boolean;
}

/** A type argument or element type still to be inferred; E0304 if the statement ends first. */
interface PendingVar {
  v: TypeVar;
  span: Span;
  what: string;
}

/** A trait requirement on a type that is not fully inferred yet. */
interface PendingBound {
  type: Type;
  trait: BuiltinTrait | TraitInfo;
  span: Span;
  /** what needs it, for the message: "needed by `==`" */
  why: string;
}

export interface CheckOptions {
  /** type-check `test` bodies (ichor check, ichor test) */
  tests: boolean;
}

export class Checker {
  diags: Diagnostics;
  program: Program;
  mod: ModuleInfo;
  opts: CheckOptions;
  body: BodyCx | null = null;
  scope: Scope | null = null;
  private nextLocal = 0;
  /** literals whose type is still an inference variable */
  private pendingLits: TExpr[] = [];

  private pendingVars: PendingVar[] = [];
  private pendingBounds: PendingBound[] = [];

  /** generic parameters in scope: those of the item whose signature or body is being checked */
  typeParams = new Map<string, TypeParam>();
  /** what `Self` means while resolving the signatures of an `impl` */
  selfTypeForSignature: Type | null = null;

  constructor(program: Program, diags: Diagnostics, opts: CheckOptions) {
    this.program = program;
    this.mod = program.entry;
    this.diags = diags;
    this.opts = opts;
  }

  error(code: string, message: string, span: Span, label: Label = ""): void {
    this.diags.error(code, message, span, label);
  }

  /** Reports E0999 and returns an error node so checking can go on. */
  /** E0510 unless the body being checked may use capability `cap` (SPEC.md §9). */
  requireCap(cap: InterfaceInfo | string, what: string, span: Span): void {
    requireCapability(this, cap, what, span);
  }

  /** the expression that is allowed to be a fallible operand: the operand of `?`, `else`, `catch`, `try` */
  fallibleOk: A.Expr | null = null;

  /** Checks the operand of `?` / `else` / `catch` / `try`, which may be a fallible call. */
  checkOperand(e: A.Expr, expected: Type | null = null): TExpr {
    this.fallibleOk = e;
    return this.checkExpr(e, expected);
  }

  unimpl(feature: string, span: Span): TExpr {
    this.diags.unimplemented(feature, span);
    return this.errorExpr(span);
  }

  errorExpr(span: Span): TExpr {
    return { kind: "Error", type: ERROR, span };
  }

  get lang(): Lang {
    return this.program.lang;
  }

  // ------------------------------------------------------------ names

  /** A top-level name usable bare in the current module: own items, imported names, the prelude. */
  item(name: string): ItemInfo | undefined {
    return this.mod.scope.get(name);
  }

  /** The module `name` refers to (`import a.b` makes `b` one), unless a local variable hides it. */
  moduleAlias(name: string): ModuleInfo | null {
    if (this.lookup(name)) return null;
    return this.mod.imports.get(name) ?? null;
  }

  /** The item `name` of another module, which must be `pub` (E0203); E0201 if there is none. */
  itemOf(mod: ModuleInfo, name: A.Ident): ItemInfo | null {
    const item = mod.items.get(name.name);
    if (!item) {
      this.error("E0201", `module \`${mod.name}\` has no item \`${name.name}\``, name.span, didYouMean(name.name, [...mod.items].filter(([, i]) => i.pub).map(([n]) => n)));
      return null;
    }
    if (!item.pub && mod !== this.mod) {
      this.error("E0203", `\`${name.name}\` is private to module \`${mod.name}\``, name.span, "mark it `pub` to use it from other modules");
      return null;
    }
    return item;
  }

  /** Runs `f` as if checking inside `mod`, outside any generic item (for lazily resolved items). */
  inModule<T>(mod: ModuleInfo, f: () => T): T {
    const saved = { mod: this.mod, params: this.typeParams, self: this.selfTypeForSignature };
    this.mod = mod;
    this.typeParams = new Map();
    this.selfTypeForSignature = null;
    try {
      return f();
    } finally {
      this.mod = saved.mod;
      this.typeParams = saved.params;
      this.selfTypeForSignature = saved.self;
    }
  }

  resolveAlias(a: AliasInfo, span: Span): Type {
    if (a.state === "done") return a.type;
    if (a.state === "busy") {
      this.error("E0330", `type alias \`${a.name}\` refers to itself`, span);
      return ERROR;
    }
    a.state = "busy";
    const savedBody = this.body;
    this.body = null;
    a.type = this.inModule(a.module, () => resolveType(this, a.ast.type));
    this.body = savedBody;
    a.state = "done";
    return a.type;
  }

  // ------------------------------------------------------------ inference

  /** the failed trait requirements already reported in the current statement */
  private reportedBounds = new Set<string>();

  /** A fresh type variable that must be decided by the end of the statement (E0304). */
  freshInfer(span: Span, what: string): TypeVar {
    const v = freshVar(null);
    this.pendingVars.push({ v, span, what });
    return v;
  }

  /** Uses the expected type as a hint: binds variables in `t` if (and only if) the two fit. */
  hint(t: Type, expected: Type | null): void {
    if (expected !== null && prune(expected).k !== "error") tryUnify(t, expected);
  }

  /**
   * E0602 unless `type` has `trait`. While the type still has inference variables the check
   * waits for the end of the statement.
   */
  requireTrait(type: Type, trait0: BuiltinTrait | TraitInfo, span: Span, why: string): void {
    // a user trait, or one of the prelude's (`Add`, `Iterator`, ..): see traits.ts
    const user = typeof trait0 === "string" ? null : trait0.structural === null ? trait0 : null;
    const trait: BuiltinTrait = typeof trait0 === "string" ? trait0 : trait0.structural ?? (trait0.name as BuiltinTrait);
    if (containsVar(type)) {
      this.pendingBounds.push({ type, trait: trait0, span, why });
      return;
    }
    const t = prune(type);
    if (t.k === "error" || (user !== null ? implementsTrait(t, user) : hasTrait(t, trait))) return;
    // one report per (type, trait) and statement: an annotation and its initialiser often
    // run into the same missing trait
    const key = `${trait}|${typeStr(t)}`;
    if (this.reportedBounds.has(key)) return;
    this.reportedBounds.add(key);
    this.error(
      "E0602",
      trait === "Num"
        ? `\`${typeStr(t)}\` is not a numeric type, ${why}`
        : `\`${typeStr(t)}\` does not implement \`${trait}\`, ${why}`,
      span,
      t.k === "param"
        ? `add the bound \`${t.name}: ${trait}\``
        : user !== null
          ? (t.k === "struct" || t.k === "enum") && user.name === "JsonType" && user.module.name === "std.json"
            ? { label: "add `deriving Json`", fix: addDeriving(t.decl, "Json") }
            : `there is no \`impl ${trait} for ${typeStr(t)}\``
          : (t.k === "struct" || t.k === "enum") && trait !== "Num"
            ? { label: `add \`deriving ${trait}\``, fix: addDeriving(t.decl, trait) }
            : "",
    );
  }

  /** The type must be known here (to look for a field or method): E0304 if it is not inferred yet. */
  known(t0: Type, span: Span): Type {
    const t = this.resolved(t0);
    if (t.k === "var") {
      this.error("E0304", "cannot infer the type of this expression yet", span, "add a type annotation");
      t.ref = ERROR;
      return ERROR;
    }
    return t;
  }

  /** Where the pending lists stand; pass it to `finishInference` to finish what came after. */
  inferenceMark(): number[] {
    return [this.pendingLits.length, this.pendingVars.length, this.pendingBounds.length, this.diags.errorCount()];
  }

  /**
   * Ends inference for everything registered since `mark`: literal types take their defaults,
   * undecided type arguments are E0304, and waiting trait requirements are checked.
   */
  finishInference(mark: number[] = [0, 0, 0, 0]): void {
    this.finishLiterals(mark[0]);
    const vars = this.pendingVars.splice(mark[1]!);
    // after another error in the same statement an undecided type is most likely its consequence
    const quiet = this.diags.errorCount() > mark[3]!;
    for (const p of vars) {
      const t = prune(p.v);
      if (t.k !== "var") continue;
      if (t.lit !== null) {
        t.ref = t.lit === "float" ? F64 : I64;
        continue;
      }
      if (!quiet) this.error("E0304", `cannot infer ${p.what}`, p.span, "add a type annotation or explicit type arguments");
      t.ref = ERROR;
    }
    const bounds = this.pendingBounds.splice(mark[2]!);
    for (const b of bounds) {
      // a literal variable that is still open here will become i64 / f64
      this.defaultLiterals(b.type);
      if (!containsVar(b.type)) this.requireTrait(b.type, b.trait, b.span, b.why);
    }
    this.reportedBounds.clear();
  }

  private defaultLiterals(t0: Type): void {
    const t = prune(t0);
    switch (t.k) {
      case "var":
        if (t.lit !== null) t.ref = t.lit === "float" ? F64 : I64;
        return;
      case "tuple":
        t.elems.forEach((e) => this.defaultLiterals(e));
        return;
      case "struct":
      case "enum":
      case "app":
        t.args.forEach((e) => this.defaultLiterals(e));
        return;
    }
  }

  // ------------------------------------------------------------ scopes

  pushScope(): void {
    this.scope = { vars: new Map(), parent: this.scope };
  }

  popScope(): void {
    if (this.scope === null) ice("scope underflow");
    this.scope = this.scope.parent;
  }

  /** Runs `f` in a new lexical scope. */
  scoped<T>(f: () => T): T {
    this.pushScope();
    try {
      return f();
    } finally {
      this.popScope();
    }
  }

  newLocal(
    name: string,
    type: Type,
    mutable: boolean,
    origin: LocalVar["origin"],
    span: Span,
    mode: A.ParamMode | null = null,
  ): LocalVar {
    return { id: this.nextLocal++, name, type, mutable, origin, mode, span };
  }

  /** Adds a local to the current scope (shadowing is allowed). */
  declare(local: LocalVar): void {
    if (this.scope === null) ice("declare outside a scope");
    this.scope.vars.set(local.name, local);
  }

  /** Names of the local variables in scope (for suggestions). */
  localNames(): string[] {
    const names: string[] = [];
    for (let s = this.scope; s !== null; s = s.parent) names.push(...s.vars.keys());
    return names;
  }

  lookup(name: string): LocalVar | null {
    for (let s = this.scope; s !== null; s = s.parent) {
      const v = s.vars.get(name);
      if (v) return v;
    }
    return null;
  }

  // ------------------------------------------------------------ expressions

  /**
   * Checks an expression. `expected` is a hint that guides literal typing; the result is NOT
   * guaranteed to have that type (use `expect` for that). With `discard` the value is unused:
   * branches need not agree and block-like expressions get type `()` (or `Never`).
   */
  checkExpr(e: A.Expr, expected: Type | null = null, discard = false): TExpr {
    const h = exprHandlers()[e.kind] as ExprHandler<A.Expr["kind"]> | undefined;
    if (!h) return ice(`no checker for expression kind ${e.kind}`, e.span);
    const operand = this.fallibleOk === e;
    this.fallibleOk = null;
    const te = h(this, e, expected, discard);
    // a fallible result that is neither propagated nor handled (E0502)
    return operand ? te : rejectUnhandled(this, te);
  }

  /** Checks an expression that must have type `expected` (E0301 otherwise). */
  expect(e: A.Expr, expected: Type): TExpr {
    return this.coerce(this.checkExpr(e, expected), expected);
  }

  /** Makes `te` usable where `expected` is needed, or reports a type mismatch. */
  coerce(te: TExpr, expected: Type, code = "E0301"): TExpr {
    const t = prune(te.type);
    const ex = prune(expected);
    if (t.k === "error" || ex.k === "error") return te;
    if (t.k === "never") {
      if (ex.k === "never") return te;
      return { kind: "NeverTo", inner: te, type: expected, span: te.span };
    }
    if (!unify(t, ex)) {
      this.error(
        code,
        `type mismatch: expected \`${typeStr(ex)}\`, found \`${typeStr(t)}\``,
        blameSpan(te),
        conversionHint(this, t, ex) ?? `expected \`${typeStr(ex)}\``,
      );
    }
    return te;
  }

  checkStmt(s: A.Stmt): TStmt | null {
    const h = stmtHandlers[s.kind] as StmtHandler<A.Stmt["kind"]> | undefined;
    if (!h) return ice(`no checker for statement kind ${s.kind}`, s.span);
    const mark = this.inferenceMark();
    const r = h(this, s);
    this.finishInference(mark);
    return r;
  }

  // ------------------------------------------------------------ literals

  notePendingLiteral(e: TExpr): void {
    this.pendingLits.push(e);
  }

  /** A fresh "some integer type" / "some float type" variable. */
  literalVar(kind: "int" | "float"): TypeVar {
    return freshVar(kind);
  }

  /**
   * Defaults literal types that context did not decide (i64 / f64) and range-checks them.
   * Runs at the end of every statement, so `let x = 1` is always i64.
   */
  finishLiterals(from = 0): void {
    const lits = this.pendingLits.splice(from);
    for (const e of lits) {
      let t = prune(e.type);
      if (t.k === "var") {
        t.ref = t.lit === "float" ? F64 : I64;
        t = prune(t);
      }
      this.checkLiteralRange(e, t);
    }
  }

  /** Resolves a type enough to look inside it: an undecided literal type takes its default. */
  resolved(t0: Type): Type {
    const t = prune(t0);
    if (t.k === "var" && t.lit !== null) {
      t.ref = t.lit === "float" ? F64 : I64;
      return t.ref;
    }
    return t;
  }

  checkLiteralRange(e: TExpr, t: Type): void {
    if (e.kind === "IntLit" && t.k === "int") {
      if (e.value < intMin(t) || e.value > intMax(t)) {
        this.error(
          "E0311",
          `literal \`${e.value}\` does not fit in \`${t.name}\``,
          e.span,
          `\`${t.name}\` holds ${intMin(t)} to ${intMax(t)}`,
        );
      }
    } else if (e.kind === "FloatLit" && t.k === "float") {
      if (!Number.isFinite(e.value) || (t.bits === 32 && !Number.isFinite(e.value32))) {
        this.error("E0311", `literal does not fit in \`${t.name}\``, e.span);
      }
    }
  }

  // ------------------------------------------------------------ places

  /**
   * Checks that `te` is a place that may be modified. `how` picks the diagnostic:
   * assignment and `inout self` receivers report E0302 (immutable binding) or E0402
   * (read-only parameter); an `&place` argument reports E0404.
   */
  requireMutable(te: TExpr, how: "assign" | "receiver" | "inout-arg", what = ""): boolean {
    if (prune(te.type).k === "error" || te.kind === "Error") return false;
    const verb = how === "assign" ? "assign to" : how === "receiver" ? `call \`${what}\` (it needs \`inout self\`) on` : "pass";
    if (!isPlace(te)) {
      if (how === "inout-arg") {
        this.error("E0404", "an `inout` argument must be a mutable place (a variable, field or element)", te.span);
      } else if (how === "assign") {
        this.error("E0302", "cannot assign to this expression: it is not a place", te.span);
      } else {
        // a temporary receiver: the method may modify it, the change is simply dropped
        return true;
      }
      return false;
    }
    const root = placeRoot(te)!;
    if (root.mutable) return true;
    const isParam = root.origin === "param" || root.origin === "self";
    if (how === "inout-arg") {
      this.error(
        "E0404",
        `cannot pass \`&${root.name}\`: \`${root.name}\` is not mutable`,
        te.span,
        isParam ? "declare the parameter `inout` to modify it" : "declare it with `var` to modify it",
      );
    } else if (isParam) {
      this.error(
        "E0402",
        `cannot ${verb} \`${root.name}\`: it is a read-only parameter`,
        te.span,
        root.origin === "self" ? "declare the receiver as `inout self`" : "declare the parameter `inout` to modify it",
      );
    } else {
      this.error(
        "E0302",
        `cannot ${verb} \`${root.name}\`: it is an immutable binding`,
        te.span,
        root.origin === "let" ? "declare it with `var` to modify it" : "",
      );
    }
    return false;
  }

  // ------------------------------------------------------------ bodies

  /** Checks a block as the body of a function or test, with `ret` as the result type. */
  checkBody(block: A.Block, ret: Type): TExpr {
    const r = prune(ret);
    const errorsBefore = this.diags.errorCount();
    let te: TExpr;
    if (r.k === "unit") {
      te = this.checkExpr(block, UNIT, true);
    } else {
      te = this.coerce(this.checkExpr(block, ret), ret);
    }
    this.finishInference();
    if (this.diags.errorCount() === errorsBefore) checkTasks(this, te);
    // ownership (SPEC.md §6) is checked on bodies that are otherwise correct
    if (this.diags.errorCount() === errorsBefore) {
      const fn = this.body?.fn ?? null;
      const params = fn
        ? [...(fn.selfLocal ? [fn.selfLocal] : []), ...fn.paramLocals]
        : this.body?.test?.prop && this.body.inProp
          ? this.body.test.prop.params.map((p) => p.local)
          : [];
      markLocalClosures(te);
      checkOwnership(this.diags, te, params);
    }
    return te;
  }
}

/** Where to point for a wrong value: the tail of a block rather than the whole block. */
export function blameSpan(te: TExpr): Span {
  if (te.kind === "Block") {
    if (te.tail !== null) return blameSpan(te.tail);
    return { file: te.span.file, start: Math.max(te.span.start, te.span.end - 1), end: te.span.end };
  }
  return te.span;
}
