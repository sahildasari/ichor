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
//   check_unimpl.ts   constructs that parse but are rejected with E0999 for now
// Each module exports a table of handlers keyed by AST node kind; they are merged below.

import type { Span } from "./diag.ts";
import { Diagnostics, ice } from "./diag.ts";
import type * as A from "./ast.ts";
import type { TExpr, TStmt, LocalVar } from "./tast.ts";
import { isPlace, placeRoot } from "./tast.ts";
import type { Type, FnInfo, ModuleInfo, Program, TestInfo, TypeVar } from "./types.ts";
import { prune, unify, typeStr, I64, F64, ERROR, UNIT, intMin, intMax, freshVar } from "./types.ts";
import { exprHandlers as basicHandlers } from "./check_expr.ts";
import { exprHandlers as callHandlers } from "./check_call.ts";
import { exprHandlers as controlHandlers } from "./check_control.ts";
import { exprHandlers as unimplHandlers } from "./check_unimpl.ts";
import { stmtHandlers } from "./check_stmt.ts";
import { resolveType } from "./check_types.ts";

export type ExprHandler<K extends A.Expr["kind"]> = (
  cx: Checker,
  e: Extract<A.Expr, { kind: K }>,
  expected: Type | null,
  discard: boolean,
) => TExpr;
export type ExprHandlers = { [K in A.Expr["kind"]]?: ExprHandler<K> };

export type StmtHandler<K extends A.Stmt["kind"]> = (cx: Checker, s: Extract<A.Stmt, { kind: K }>) => TStmt | null;
export type StmtHandlers = { [K in A.Stmt["kind"]]?: StmtHandler<K> };

const EXPR_HANDLERS: ExprHandlers = {
  ...basicHandlers,
  ...callHandlers,
  ...controlHandlers,
  ...unimplHandlers,
};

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
  /** capabilities usable here: the `uses` clause; every host one in `main`; `Console` in tests */
  caps: Set<string>;
}

export interface AliasInfo {
  ast: Extract<A.Item, { kind: "TypeAlias" }>;
  type: Type;
  state: "todo" | "busy" | "done";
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

  /** `type Name = T` aliases of the current module, resolved on first use */
  aliases = new Map<string, AliasInfo>();
  /** generic parameter names of the item being checked (generics are reported as E0999) */
  genericNames = new Set<string>();
  /** what `Self` means while resolving the signatures of an `impl` */
  selfTypeForSignature: Type | null = null;

  constructor(program: Program, diags: Diagnostics, opts: CheckOptions) {
    this.program = program;
    this.mod = program.entry;
    this.diags = diags;
    this.opts = opts;
  }

  error(code: string, message: string, span: Span, label = ""): void {
    this.diags.error(code, message, span, label);
  }

  /** Reports E0999 and returns an error node so checking can go on. */
  /** E0510 unless the body being checked may use capability `cap` (SPEC.md §9). */
  requireCap(cap: string, what: string, span: Span): void {
    const body = this.body;
    if (body === null || body.caps.has(cap)) return;
    const where = body.fn ? `add \`uses ${cap}\` to \`fn ${body.fn.name}\`` : `tests may only use \`Console\``;
    this.error("E0510", `${what} needs the \`${cap}\` capability`, span, where);
  }

  unimpl(feature: string, span: Span): TExpr {
    this.diags.unimplemented(feature, span);
    return this.errorExpr(span);
  }

  errorExpr(span: Span): TExpr {
    return { kind: "Error", type: ERROR, span };
  }

  resolveAlias(name: string, span: Span): Type {
    const a = this.aliases.get(name)!;
    if (a.state === "done") return a.type;
    if (a.state === "busy") {
      this.error("E0330", `type alias \`${name}\` refers to itself`, span);
      return ERROR;
    }
    a.state = "busy";
    a.type = resolveType(this, a.ast.type);
    a.state = "done";
    return a.type;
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
    const h = EXPR_HANDLERS[e.kind] as ExprHandler<A.Expr["kind"]> | undefined;
    if (!h) return ice(`no checker for expression kind ${e.kind}`, e.span);
    return h(this, e, expected, discard);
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
        `expected \`${typeStr(ex)}\``,
      );
    }
    return te;
  }

  checkStmt(s: A.Stmt): TStmt | null {
    const h = stmtHandlers[s.kind] as StmtHandler<A.Stmt["kind"]> | undefined;
    if (!h) return ice(`no checker for statement kind ${s.kind}`, s.span);
    const r = h(this, s);
    this.finishLiterals();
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
  finishLiterals(): void {
    const lits = this.pendingLits;
    this.pendingLits = [];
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
      if (!Number.isFinite(e.value) || (t.bits === 32 && !Number.isFinite(Math.fround(e.value)))) {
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
    let te: TExpr;
    if (r.k === "unit") {
      te = this.checkExpr(block, UNIT, true);
    } else {
      te = this.coerce(this.checkExpr(block, ret), ret);
    }
    this.finishLiterals();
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
