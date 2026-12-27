// Ownership checking (SPEC.md §6): a pass over the typed body of one function or test.
//
// What is checked here:
//   E0401  use of a moved or maybe-moved variable; moves inside loops; revival by assignment
//   E0403  moving out of a borrow (read / inout parameter, loop variable, borrowed pattern
//          binding), out of an element, a field or the contents of a box
//   E0410  a later operand of a call modifies a place an earlier operand borrows
//   E0411  access to a place frozen by a `match` / `if let` / `while let` that borrows from it
// (E0402, E0404, E0408, the overlap rule of E0410 and the `for` freeze of E0411 are checked
// while typing: check.ts, check_call.ts, check_decl.ts, freeze.ts.)
//
// The pass also decides how each pattern takes its value and records it on the tree, for the
// emitter (emit_own.ts), which places the drops:
//   Match / IfLet / WhileLet `.mode`:  "borrow" | "consume" | "ref"   (place scrutinees only)
//   Let `.consume`:                    destructuring of a place takes the value
//
// THE CONTRACT WITH THE EMITTER. The emitter moves a variable exactly where this pass says a
// value is evaluated in an "own" context (`Own.expr(e, "own")`) and `e` is a variable of a
// move type; everything else is a borrow. The two walks must agree on the context of every
// sub-expression: the tables are `Own.expr` here and the handlers of emit_expr.ts there
// (`takeNow` / `Taken.own` are the emitter's "own" context). If they ever disagree, the safe
// direction is this pass moving more than the emitter does.
//
// Hooks for other parts of the compiler:
//   checkOwnership(diags, body, params)   the pass itself, called from Checker.checkBody
//   captureAnalysis(body, params)         which outer variables a closure body reads, writes
//                                         or moves (for closure capture modes)
//   Own.expr(e, "own")                    "this expression moves the place `e`"

import type { Span, Diagnostics } from "./diag.ts";
import { ice } from "./diag.ts";
import type { TExpr, TStmt, TPat, TArg, TArm, LocalVar, PlacePath, TTask } from "./tast.ts";
import { isPlace, placePath, pathsOverlap, childExprs } from "./tast.ts";
import type { Type } from "./types.ts";
import { prune, isCopy } from "./types.ts";

/** How a pattern takes the value of a place: see SPEC.md §6 rule 5. */
export type MatchMode = "borrow" | "consume" | "ref";

/** How the value of an expression is used by its context. */
export type Ctx = "own" | "read" | "discard";

export type Access = "read" | "write" | "move";

interface MoveInfo {
  span: Span;
  /** moved on some paths only */
  maybe: boolean;
}

interface State {
  moved: Map<LocalVar, MoveInfo>;
  reachable: boolean;
}

interface Freeze {
  path: PlacePath;
  /** "read": may be read, not modified or moved; "exclusive": may not be used at all */
  mode: "read" | "exclusive";
  code: "E0411" | "E0410";
  why: string;
  /** only moves are reported here (the typing pass reports the rest: freeze.ts) */
  movesOnly?: boolean;
}

interface LoopCx {
  breaks: State[];
  continues: State[];
}

interface ScopeCx {
  locals: LocalVar[];
  /** variables a `defer` of this scope uses: they must stay alive until the scope ends */
  deferHeld: Map<LocalVar, Span>;
}

type Kind = "owned" | "borrowed" | "ref";

/** Types whose values are never moved: `Copy` types and the types of code that does not run. */
function copies(t0: Type): boolean {
  const t = prune(t0);
  if (t.k === "never" || t.k === "error" || t.k === "unit") return true;
  return isCopy(t);
}

function text(e: TExpr): string {
  return e.span.file.text.slice(e.span.start, e.span.end);
}

function line(span: Span): number {
  return span.file.lineCol(span.start).line;
}

/** The variables a pattern binds (each once, also under or-patterns). */
export function patLocals(p: TPat, out: LocalVar[] = []): LocalVar[] {
  switch (p.kind) {
    case "Bind":
      if (!out.includes(p.local)) out.push(p.local);
      break;
    case "Variant":
    case "Struct":
      for (const f of p.fields) patLocals(f, out);
      break;
    case "Tuple":
      for (const f of p.elems) patLocals(f, out);
      break;
    case "Or":
      for (const a of p.alts) patLocals(a, out);
      break;
    default:
      break;
  }
  return out;
}

/** Does the pattern bind a variable of a move type? */
export function bindsMoveType(p: TPat): boolean {
  return patLocals(p).some((l) => !copies(l.type));
}

export class Own {
  private diags: Diagnostics | null;
  private st: State = { moved: new Map(), reachable: true };
  private frozen: Freeze[] = [];
  private loops: LoopCx[] = [];
  private scopes: ScopeCx[] = [];
  private kinds = new Map<LocalVar, Kind>();
  /** number of enclosing loops where each variable was declared */
  private declLoop = new Map<LocalVar, number>();
  private silent = 0;
  /** trial run of match arms: were any of these bindings moved? */
  private watch: Set<LocalVar> | null = null;
  private watchHit = false;
  /** inside a `defer`: the variables declared inside it (others may not be moved there) */
  private deferInner: Set<LocalVar> | null = null;
  /** inside a closure body: the variables it captures (they belong to the environment or to the enclosing function) */
  private capturedVars = new Set<LocalVar>();
  /** trial run of match arms: bindings of a scrutinee that cannot be moved, so they can only borrow */
  private lent = new Set<LocalVar>();
  /**
   * `let` variables bound directly to a named function (or to another such variable): the
   * value has no environment, so using it as a value copies it (SPEC.md §6, §10).
   */
  private plainFn = new Set<LocalVar>();
  /** called for every access to a variable (capture analysis) */
  observer: ((l: LocalVar, access: Access, span: Span) => void) | null = null;
  /** every variable declared by the code walked so far */
  declared = new Set<LocalVar>();

  constructor(diags: Diagnostics | null) {
    this.diags = diags;
  }

  // ------------------------------------------------------------ entry

  body(body: TExpr, params: LocalVar[], ret: Ctx = "own"): void {
    this.pushScope();
    for (const p of params) this.introduce(p);
    this.expr(body, ret);
    this.popScope();
  }

  // ------------------------------------------------------------ diagnostics and state

  private err(code: string, message: string, span: Span, label = ""): void {
    if (this.silent > 0 || this.diags === null) return;
    this.diags.error(code, message, span, label);
  }

  private clone(s: State): State {
    return { moved: new Map(s.moved), reachable: s.reachable };
  }

  private join(states: State[]): State {
    const live = states.filter((s) => s.reachable);
    if (live.length === 0) return { moved: new Map(states[0]?.moved ?? []), reachable: false };
    const moved = new Map<LocalVar, MoveInfo>();
    for (const s of live) {
      for (const [l, info] of s.moved) {
        const everywhere = live.every((o) => o.moved.has(l));
        if (!moved.has(l)) moved.set(l, { span: info.span, maybe: info.maybe || !everywhere });
      }
    }
    return { moved, reachable: true };
  }

  private pushScope(): void {
    this.scopes.push({ locals: [], deferHeld: new Map() });
  }

  private popScope(): void {
    const s = this.scopes.pop()!;
    for (const l of s.locals) this.st.moved.delete(l);
  }

  private introduce(l: LocalVar, kind?: Kind): void {
    this.scopes[this.scopes.length - 1]?.locals.push(l);
    this.declLoop.set(l, this.loops.length);
    this.declared.add(l);
    this.deferInner?.add(l);
    if (kind) this.kinds.set(l, kind);
    else this.kinds.delete(l);
    this.st.moved.delete(l);
  }

  private kindOf(l: LocalVar): Kind {
    const k = this.kinds.get(l);
    if (k) return k;
    if (l.mode === "inout") return "ref";
    if (l.origin === "param" || l.origin === "self") return l.mode === "own" ? "owned" : "borrowed";
    if (l.origin === "for") return "borrowed";
    return "owned";
  }

  /** Runs `f` without diagnostics and undoes its effect on the state. */
  private trial(f: () => void): void {
    const saved = this.clone(this.st);
    const frozen = this.frozen.length;
    const marks = this.loops.map((l) => [l.breaks.length, l.continues.length] as const);
    const scopes = this.scopes.length;
    this.silent++;
    try {
      f();
    } finally {
      this.silent--;
      this.st = saved;
      this.frozen.length = frozen;
      this.scopes.length = scopes;
      this.loops.forEach((l, i) => {
        l.breaks.length = marks[i]![0];
        l.continues.length = marks[i]![1];
      });
    }
  }

  // ------------------------------------------------------------ accesses

  private checkLive(l: LocalVar, span: Span): void {
    const info = this.st.moved.get(l);
    if (!info || !this.st.reachable) return;
    this.err(
      "E0401",
      info.maybe ? `use of possibly moved value \`${l.name}\`` : `use of moved value \`${l.name}\``,
      span,
      info.maybe ? `moved on some paths (line ${line(info.span)})` : `moved on line ${line(info.span)}`,
    );
  }

  private checkFrozen(path: PlacePath, access: Access, span: Span, name: string): void {
    for (const fz of this.frozen) {
      if (!pathsOverlap(path, fz.path)) continue;
      if (access === "read" && fz.mode !== "exclusive") continue;
      if (fz.movesOnly && access !== "move") continue;
      const verb = access === "read" ? "use" : access === "write" ? "modify" : "move";
      this.err(fz.code, `cannot ${verb} \`${name}\` here: ${fz.why}`, span);
      return;
    }
  }

  /** A read or a write of a place expression. */
  private use(e: TExpr, access: "read" | "write"): void {
    const path = placePath(e);
    if (path === null) return;
    this.checkLive(path.root, e.span);
    this.checkFrozen(path, access, e.span, text(e));
    this.observer?.(path.root, access, e.span);
    this.indexes(e);
  }

  /** The index expressions inside a place are ordinary reads. */
  private indexes(e: TExpr): void {
    for (let p = e; ; ) {
      if (p.kind === "Index") this.expr(p.index, "read");
      if (p.kind !== "Index" && p.kind !== "Field" && p.kind !== "TupleField" && p.kind !== "Deref") break;
      p = p.obj;
    }
  }

  /** Why a variable cannot be moved, or null if it can. */
  private unmovable(l: LocalVar): string | null {
    if (this.capturedVars.has(l)) return `\`${l.name}\` is captured by the closure, which may be called again`;
    switch (this.kindOf(l)) {
      case "owned":
        return null;
      case "ref":
        return l.origin === "param" || l.origin === "self"
          ? `\`${l.name}\` is an \`inout\` parameter: its value belongs to the caller`
          : `\`${l.name}\` is a mutable borrow`;
      case "borrowed":
        if (l.origin === "param" || l.origin === "self") return `\`${l.name}\` is a read-only parameter: it is only borrowed`;
        if (l.origin === "for") return `\`${l.name}\` borrows an element of the collection the loop iterates over`;
        return `\`${l.name}\` borrows from the value being matched`;
    }
  }

  /** The variable `e` is used as a value in an owning context: it is moved. */
  private moveLocal(e: Extract<TExpr, { kind: "Local" }>, what = "move"): void {
    const l = e.local;
    this.checkLive(l, e.span);
    if (this.plainFn.has(l)) {
      // a named function as a value: nothing is owned, the bits are copied
      this.observer?.(l, "read", e.span);
      return;
    }
    this.observer?.(l, "move", e.span);
    const why = this.unmovable(l);
    if (why !== null) {
      // a non-escaping `fn` parameter used as a value: already reported as E0420 (check_closure.ts)
      if (prune(l.type).k === "fn" && l.origin === "param" && l.mode === "read" && this.diags?.hasErrors()) return;
      const subject = what === "capture (move)" ? `cannot move \`${l.name}\` into this closure` : `cannot ${what} out of \`${l.name}\``;
      this.err("E0403", `${subject}: ${why}`, e.span, prune(l.type).k === "fn" ? "" :
        what === "move" ? "use `.clone()` to copy it" :
        "a closure that is stored, returned or passed to an `own` parameter owns what it captures: capture a `.clone()` made before it");
      return;
    }
    this.checkFrozen({ root: l, path: [] }, "move", e.span, l.name);
    for (const s of this.scopes) {
      const held = s.deferHeld.get(l);
      if (held !== undefined) {
        this.err(
          "E0401",
          `cannot move \`${l.name}\`: the \`defer\` on line ${line(held)} uses it when the block ends`,
          e.span,
          "moved before the deferred expression runs",
        );
        return;
      }
    }
    if (this.deferInner !== null && !this.deferInner.has(l)) {
      this.err("E0403", `cannot move \`${l.name}\` inside a \`defer\``, e.span, "a deferred expression may only borrow");
      return;
    }
    if (this.watch?.has(l)) this.watchHit = true;
    if (this.st.reachable) this.st.moved.set(l, { span: e.span, maybe: false });
  }

  /** `e` (a place of a move type) is used as an owned value. */
  private consumePlace(e: TExpr, what = "move"): void {
    if (e.kind === "Local") {
      this.moveLocal(e, what);
      return;
    }
    // `*b` of an owned box `b` takes the contents and with them the whole box
    let box: TExpr = e;
    while (box.kind === "Deref") box = box.obj;
    if (e.kind === "Deref" && box.kind === "Local" && this.unmovable(box.local) === null) {
      this.moveLocal(box, what);
      return;
    }
    this.use(e, "read");
    const kind =
      e.kind === "Index" ? (e.coll === "map" ? "a value of a map" : "an element of a list") :
      e.kind === "Deref" ? "the contents of a box" : "a field";
    const hint =
      e.kind === "Index"
        ? "use `.clone()`, or take it out with `remove` / `pop` / `replace`"
        : "use `.clone()`, destructure the whole value, or use `replace` / `take`";
    this.err("E0403", `cannot ${what} out of \`${text(e)}\`: it is ${kind}`, e.span, hint);
  }

  // ------------------------------------------------------------ expressions

  /** Walks `e`, whose value is used as `ctx` says. This is "the expression moves place P" for "own". */
  expr(e: TExpr, ctx: Ctx): void {
    this.exprInner(e, ctx);
    if (prune(e.type).k === "never") this.st.reachable = false;
  }

  private exprInner(e: TExpr, ctx: Ctx): void {
    if (isPlace(e)) {
      if (ctx === "own" && !copies(e.type)) this.consumePlace(e);
      else this.use(e, "read");
      return;
    }
    /** block-like expressions hand their value over: their result expressions are owned */
    const inner: Ctx = ctx === "discard" ? "discard" : "own";
    switch (e.kind) {
      case "IntLit":
      case "FloatLit":
      case "BoolLit":
      case "CharLit":
      case "StrLit":
      case "Unit":
      case "Const":
      case "Default":
      case "Error":
      case "Local":
        return;
      case "Field":
      case "TupleField":
      case "Deref":
        // a part of a temporary: taken out of it (the rest is destroyed) or just looked at
        this.expr(e.obj, ctx === "own" && !copies(e.type) ? "own" : "read");
        return;
      case "Index":
        this.expr(e.obj, "read");
        this.expr(e.index, "read");
        if (ctx === "own" && !copies(e.type)) {
          this.err(
            "E0403",
            `cannot move out of \`${text(e)}\`: it is an element of a collection`,
            e.span,
            "use `.clone()`, or take it out with `remove` / `pop`",
          );
        }
        return;
      case "Interp":
        for (const p of e.parts) if (typeof p !== "string") this.expr(p, "read");
        return;
      case "Unary":
      case "Conv":
        this.expr(e.operand, "read");
        return;
      case "Binary":
        this.operands([
          { mode: "read", expr: e.lhs },
          { mode: "read", expr: e.rhs },
        ]);
        return;
      case "Logical": {
        this.expr(e.lhs, "read");
        const before = this.clone(this.st);
        this.expr(e.rhs, "read");
        this.st = this.join([before, this.st]);
        return;
      }
      case "Call":
      case "Builtin":
        this.operands(e.args);
        return;
      case "Tuple":
      case "ListLit":
        for (const x of e.elems) this.expr(x, "own");
        return;
      case "StructLit":
        for (const i of e.inits) this.expr(i.value, "own");
        if (e.base !== null) this.expr(e.base, "own");
        return;
      case "Variant":
        for (const i of e.inits) this.expr(i.value, "own");
        return;
      case "Block":
        this.pushScope();
        for (const s of e.stmts) this.stmt(s);
        if (e.tail !== null) this.expr(e.tail, inner);
        this.popScope();
        return;
      case "If": {
        this.expr(e.cond, "read");
        const before = this.clone(this.st);
        this.expr(e.then, inner);
        const afterThen = this.st;
        this.st = before;
        if (e.else !== null) this.expr(e.else, inner);
        this.st = this.join([afterThen, this.st]);
        return;
      }
      case "IfLet": {
        const mode = this.scrutinee(e, e.scrut, [{ pat: e.pat, guard: null, body: e.then }], inner);
        const before = this.clone(this.st);
        this.arm(e.scrut, mode, e.pat, null, e.then, inner);
        const afterThen = this.st;
        this.st = before;
        if (e.else !== null) this.expr(e.else, inner);
        this.st = this.join([afterThen, this.st]);
        return;
      }
      case "Match": {
        const mode = this.scrutinee(e, e.scrut, e.arms, inner);
        let before = this.clone(this.st);
        const ends: State[] = [];
        for (const a of e.arms) {
          this.st = this.clone(before);
          const afterGuard = this.arm(e.scrut, mode, a.pat, a.guard, a.body, inner);
          ends.push(this.st);
          // a guard that fails leaves its effects behind for the arms after it
          if (afterGuard !== null) before = this.join([before, afterGuard]);
        }
        this.st = e.arms.length === 0 ? before : this.join(ends);
        return;
      }
      case "While":
        this.loop(() => this.expr(e.cond, "read"), () => this.expr(e.body, "discard"), false);
        return;
      case "WhileLet": {
        let mode: MatchMode | null = null;
        this.loop(
          () => {
            mode = this.scrutinee(e, e.scrut, [{ pat: e.pat, guard: null, body: e.body }], "discard");
          },
          () => this.arm(e.scrut, mode, e.pat, null, e.body, "discard"),
          false,
        );
        return;
      }
      case "Loop":
        this.loop(null, () => this.expr(e.body, "discard"), true);
        return;
      case "ForRange":
        this.expr(e.lo, "read");
        this.expr(e.hi, "read");
        this.loop(
          null,
          () => {
            this.pushScope();
            this.introduce(e.local);
            this.expr(e.body, "discard");
            this.popScope();
          },
          false,
        );
        return;
      case "ForEach": {
        if (isPlace(e.iter)) this.use(e.iter, e.byRef ? "write" : "read");
        else this.expr(e.iter, "read");
        const path = placePath(e.iter);
        const mark = this.frozen.length;
        // (modifying the collection inside the loop is reported while typing: freeze.ts)
        if (path !== null) {
          this.frozen.push({ path, mode: "read", code: "E0411", why: "the enclosing `for` loop is iterating over it", movesOnly: true });
        }
        this.loop(
          null,
          () => {
            this.pushScope();
            for (const l of patLocals(e.pat)) this.introduce(l, e.byRef ? "ref" : "borrowed");
            this.expr(e.body, "discard");
            this.popScope();
          },
          false,
        );
        this.frozen.length = mark;
        return;
      }
      case "Break": {
        if (e.value !== null) this.expr(e.value, "own");
        const loop = this.loops[this.loops.length - 1];
        if (loop) loop.breaks.push(this.clone(this.st));
        this.st.reachable = false;
        return;
      }
      case "Continue": {
        const loop = this.loops[this.loops.length - 1];
        if (loop) loop.continues.push(this.clone(this.st));
        this.st.reachable = false;
        return;
      }
      case "Return":
        if (e.value !== null) this.expr(e.value, "own");
        this.st.reachable = false;
        return;
      case "NeverTo":
        this.expr(e.inner, ctx);
        return;
      case "FnRef":
        return;
      case "CallValue":
        this.callValue(e);
        return;
      case "Closure":
        this.closure(e);
        return;
      // ---- structured concurrency (SPEC.md §11); see check_task.ts
      case "Group": {
        const mark = this.frozen.length;
        for (const l of e.frozen ?? []) {
          this.frozen.push({ path: { root: l, path: [] }, mode: "read", code: "E0411", why: "a task of this `group` borrows it until the block ends" });
        }
        this.expr(e.body, inner);
        this.frozen.length = mark;
        return;
      }
      case "Spawn":
        this.task(e.task, "discard");
        return;
      case "Gather":
      case "First":
        for (const t of e.tasks) this.task(t, "own");
        return;
      // ---- errors (SPEC.md §8); the emitter side is emit_errors.ts
      case "Raise":
        // the error value is moved into the function's result
        this.expr(e.value, "own");
        this.st.reachable = false;
        return;
      case "Question":
      case "Try":
        // a fallible operand is a call (its result is a fresh value); `?` on a Result / Option
        // value consumes it
        this.expr(e.operand, e.kind === "Question" && e.mode !== "fallible" ? "own" : "read");
        return;
      case "Catch": {
        this.expr(e.operand, "read");
        const before = this.clone(this.st);
        const ends: State[] = [before];
        let entry = this.clone(before);
        for (const a of e.arms) {
          this.st = this.clone(entry);
          this.pushScope();
          const locals = patLocals(a.pat);
          if (a.guard !== null) {
            for (const l of locals) this.introduce(l, "borrowed");
            this.expr(a.guard, "read");
            entry = this.join([entry, this.st]);
          }
          // the bindings own their parts of the error
          for (const l of locals) this.introduce(l, "owned");
          this.expr(a.body, inner);
          this.popScope();
          ends.push(this.st);
        }
        this.st = this.join(ends);
        return;
      }
      // ---- capabilities (SPEC.md §9); the emitter side is emit_caps.ts
      case "IfaceCall":
        this.operands(e.args);
        return;
      case "With": {
        const mark = this.frozen.length;
        this.pushScope();
        for (const b of e.bindings) {
          if (b.byRef) {
            // the place is the handler for the whole body: it may not be moved meanwhile
            // (reads and writes of it inside the body are reported while typing: check_caps.ts)
            this.use(b.handler, "write");
            const path = placePath(b.handler);
            if (path !== null) {
              this.frozen.push({ path, mode: "exclusive", code: "E0411", why: "it is borrowed as a handler by the enclosing `with`", movesOnly: true });
            }
          } else {
            // a handler given by value is moved into the block, which destroys it at its end
            this.expr(b.handler, "own");
            if (b.local !== null) this.introduce(b.local, "owned");
          }
        }
        this.expr(e.body, inner);
        this.popScope();
        this.frozen.length = mark;
        return;
      }
      default:
        // every node kind must say how it uses its operands: a new one that moves or modifies
        // something must not be walked as if it only read (`e` is `never` here)
        ice(`the ownership pass does not know the node kind ${(e as TExpr).kind}`, (e as TExpr).span);
    }
  }

  /**
   * A call of a function value. The callee is borrowed until the call returns (the code that
   * runs is the value's own, with its environment), so no argument may move, replace or
   * modify it: `(h.f)({ h = other; 1 })` would call into a destroyed environment.
   */
  private callValue(e: Extract<TExpr, { kind: "CallValue" }>): void {
    this.expr(e.callee, "read");
    const path = placePath(e.callee);
    if (path === null || (e.callee.kind === "Local" && this.plainFn.has(e.callee.local))) {
      this.operands(e.args);
      return;
    }
    const mark = this.frozen.length;
    this.frozen.push({
      path,
      mode: "read",
      code: "E0410",
      why: `\`${text(e.callee)}\` is being called: it is borrowed until the call returns`,
    });
    this.operands(e.args);
    this.frozen.length = mark;
  }

  /**
   * May a closure that does not outlive `l` point at it? Only if nothing can change or move `l`
   * meanwhile, which needs no further check: a read parameter, a loop variable or a pattern
   * binding whose source is frozen, or one of these seen from inside another closure.
   */
  private borrows(l: LocalVar): boolean {
    if (l.mutable || l.mode === "inout") return false;
    return this.capturedVars.has(l) || this.lent.has(l) || this.kindOf(l) === "borrowed";
  }

  /**
   * A closure literal. Escaping: every captured variable of a move type is moved into the
   * environment here (the emitter clears its drop flag in emitClosure). Non-escaping: the
   * captures are borrowed (written, if the body modifies them). Either way the body may not
   * move a captured variable out: the closure can run more than once. An escaping closure
   * that `stays` where it is written borrows the variables it cannot move (`borrows`).
   */
  private closure(e: Extract<TExpr, { kind: "Closure" }>): void {
    for (const c of e.captures) {
      const le: Extract<TExpr, { kind: "Local" }> = { kind: "Local", local: c.local, type: c.local.type, span: e.span };
      c.borrowed = e.stays === true && !c.mutated && !copies(c.local.type) && this.borrows(c.local);
      if (e.escaping && !c.borrowed && !copies(c.local.type)) this.moveLocal(le, "capture (move)");
      else this.use(le, c.mutated && !e.escaping ? "write" : "read");
    }
    const inner = new Own(this.diags);
    inner.silent = this.silent;
    inner.plainFn = this.plainFn;
    inner.capturedVars = new Set(e.captures.map((c) => c.local));
    if (!e.escaping) inner.frozen = [...this.frozen];
    if (this.observer !== null) {
      inner.observer = (l, access, span) => {
        if (!inner.declared.has(l)) this.observer?.(l, access, span);
      };
    }
    inner.body(e.body, e.params, "own");
  }

  /** A task borrows what it captures; it may run beside others, so it never moves a capture out. */
  private task(t: TTask, ctx: Ctx): void {
    for (const c of t.captures) this.use({ kind: "Local", local: c.local, type: c.local.type, span: t.span }, "read");
    const inner = new Own(this.diags);
    inner.silent = this.silent;
    inner.plainFn = this.plainFn;
    inner.capturedVars = new Set(t.captures.map((c) => c.local));
    if (this.observer !== null) {
      inner.observer = (l, access, span) => {
        if (!inner.declared.has(l)) this.observer?.(l, access, span);
      };
    }
    inner.body(t.body, [], ctx);
  }

  /**
   * The operands of one call or operator, in evaluation order. A place passed by reference is
   * borrowed until the call is made: later operands may not modify or move it (E0410), and it
   * must still be alive when the call happens.
   */
  private operands(args: TArg[]): void {
    const mark = this.frozen.length;
    const refs: TExpr[] = [];
    /** what the borrowing closures among the operands point at until the call returns */
    const loans: { local: LocalVar; span: Span }[] = [];
    /** a place passed by reference, unless it was dead already (reported where it is used) */
    const borrow = (e: TExpr): void => {
      const root = placePath(e)?.root;
      if (root && !this.st.moved.has(root)) refs.push(e);
    };
    for (const a of args) {
      const e = a.expr;
      if (a.mode === "own") {
        this.expr(e, "own");
        continue;
      }
      if (a.mode === "inout") {
        if (isPlace(e)) {
          this.use(e, "write");
          borrow(e);
        } else this.expr(e, "read");
        continue;
      }
      this.expr(e, "read");
      if (e.kind === "Closure" && !e.escaping) {
        for (const c of e.captures) {
          if (!copies(c.local.type) && !this.st.moved.has(c.local)) loans.push({ local: c.local, span: e.span });
        }
      }
      const path = placePath(e);
      if (path !== null && !copies(e.type)) {
        borrow(e);
        this.frozen.push({
          path,
          mode: "read",
          code: "E0410",
          why: `this call borrows \`${text(e)}\` (an earlier operand) until it is made`,
        });
      }
    }
    this.frozen.length = mark;
    for (const { local, span } of loans) {
      const info = this.st.moved.get(local);
      if (info && this.st.reachable) {
        this.err(
          "E0401",
          `use of moved value \`${local.name}\`: this closure borrows it, and a later operand of the call moves it`,
          span,
          `moved on line ${line(info.span)}`,
        );
      }
    }
    for (const e of refs) {
      const root = placePath(e)!.root;
      const info = this.st.moved.get(root);
      if (info && this.st.reachable) {
        this.err(
          "E0401",
          `use of moved value \`${root.name}\`: a later operand of this call moves it`,
          e.span,
          `moved on line ${line(info.span)}`,
        );
      }
    }
  }

  // ------------------------------------------------------------ loops

  private loop(cond: (() => void) | null, body: () => void, infinite: boolean): void {
    const entry = this.clone(this.st);
    const cx: LoopCx = { breaks: [], continues: [] };
    this.loops.push(cx);
    let afterCond: State | null = null;
    if (cond !== null) {
      cond();
      afterCond = this.clone(this.st);
    }
    body();
    this.loops.pop();
    const back = this.join([this.st, ...cx.continues]);
    if (back.reachable) {
      for (const [l, info] of back.moved) {
        if (entry.moved.has(l)) continue;
        if ((this.declLoop.get(l) ?? 0) > this.loops.length) continue; // declared inside the loop
        this.err(
          "E0401",
          `use of moved value \`${l.name}\`: it is moved in a loop and not assigned again before the next iteration`,
          info.span,
          "moved here in the previous iteration",
        );
      }
    }
    if (infinite) this.st = this.join(cx.breaks.length ? cx.breaks : [{ moved: entry.moved, reachable: false }]);
    else this.st = this.join([afterCond ?? entry, ...cx.breaks]);
  }

  // ------------------------------------------------------------ patterns

  /**
   * Evaluates the scrutinee of a `match` / `if let` / `while let` and decides how the patterns
   * take it. Returns null when the scrutinee is not a place (the bindings own their parts).
   */
  private scrutinee(
    node: Extract<TExpr, { kind: "Match" | "IfLet" | "WhileLet" }>,
    scrut: TExpr,
    arms: { pat: TPat; guard: TExpr | null; body: TExpr }[],
    ctx: Ctx,
  ): MatchMode | null {
    // a tuple literal of places is matched element by element: `match (a, b) { .. }` borrows
    // `a` and `b` unless an arm moves a binding
    const tuple = borrowableTuple(scrut);
    if (!isPlace(scrut) && !tuple) {
      this.expr(scrut, "own");
      return null;
    }
    if (node.mode === "ref") {
      this.use(scrut, "write");
      return "ref";
    }
    let mode = node.mode;
    if (mode === undefined) {
      // consuming if an arm moves a binding of a move type
      const binds = new Set<LocalVar>();
      for (const a of arms) for (const l of patLocals(a.pat)) if (!copies(l.type)) binds.add(l);
      mode = "borrow";
      if (binds.size > 0 && !copies(scrut.type)) {
        const savedWatch = this.watch;
        const savedHit = this.watchHit;
        const savedLent = this.lent;
        this.watch = binds;
        this.watchHit = false;
        if (scrut.kind !== "Local" || this.unmovable(scrut.local) !== null) this.lent = new Set([...savedLent, ...binds]);
        this.trial(() => {
          this.loops.push({ breaks: [], continues: [] });
          for (const a of arms) this.arm(scrut, "consume", a.pat, a.guard, a.body, ctx);
          this.loops.pop();
        });
        this.lent = savedLent;
        if (this.watchHit) mode = "consume";
        this.watch = savedWatch;
        this.watchHit = savedHit;
      }
      node.mode = mode;
    }
    if (scrut.kind === "Tuple" && tuple) {
      if (mode === "consume") {
        this.expr(scrut, "own");
        return null;
      }
      this.operands(scrut.elems.map((expr) => ({ mode: "read" as const, expr })));
      return "borrow";
    }
    if (mode === "consume") {
      const what = node.kind === "Match" ? "match" : node.kind === "IfLet" ? "if let" : "while let";
      if (scrut.kind === "Local") {
        const l = scrut.local;
        const why = this.unmovable(l);
        if (why !== null) {
          this.use(scrut, "read");
          this.err(
            "E0403",
            `this \`${what}\` moves a binding out of \`${l.name}\`, but ${why}`,
            scrut.span,
            "match on `.clone()`, or use the bindings without moving them",
          );
        } else this.moveLocal(scrut);
      } else {
        this.use(scrut, "read");
        this.err(
          "E0403",
          `this \`${what}\` moves a binding out of \`${text(scrut)}\`, which is not an owned variable`,
          scrut.span,
          "a consuming match needs an owned variable: use `take` / `replace`, or `.clone()`",
        );
      }
    } else this.use(scrut, "read");
    return mode;
  }

  /**
   * One arm: the bindings, the guard, the body. Returns the state after the guard (null
   * without a guard); the state after the body is left in `this.st`.
   */
  private arm(scrut: TExpr, mode: MatchMode | null, pat: TPat, guard: TExpr | null, body: TExpr, ctx: Ctx): State | null {
    const locals = patLocals(pat);
    const owned = mode === null || mode === "consume";
    // the places the bindings may borrow from
    const sources = scrut.kind === "Tuple" && borrowableTuple(scrut) ? scrut.elems.filter((el) => !copies(el.type)) : [scrut];
    const paths = sources.flatMap((el) => {
      const path = placePath(el);
      return path === null ? [] : [{ path, name: text(el) }];
    });
    const mark = this.frozen.length;
    this.pushScope();
    let afterGuard: State | null = null;
    if (guard !== null) {
      // in a guard the bindings are only borrowed, and the scrutinee may not change
      for (const l of locals) this.introduce(l, mode === "ref" ? "ref" : "borrowed");
      for (const { path, name } of paths) {
        this.frozen.push({
          path,
          mode: mode === "ref" ? "exclusive" : "read",
          code: "E0411",
          why: `the guard of a match arm may not change \`${name}\``,
        });
      }
      this.expr(guard, "read");
      this.frozen.length = mark;
      afterGuard = this.clone(this.st);
    }
    for (const l of locals) this.introduce(l, mode === "ref" ? "ref" : owned ? "owned" : "borrowed");
    const b = locals.find((l) => !copies(l.type));
    for (const { path, name } of paths) {
      if (mode === "ref") {
        this.frozen.push({ path, mode: "exclusive", code: "E0411", why: `the pattern borrows \`${name}\` mutably` });
      } else if (mode === "borrow" && b !== undefined) {
        this.frozen.push({ path, mode: "read", code: "E0411", why: `\`${b.name}\` still borrows from \`${name}\`` });
      }
    }
    this.expr(body, ctx);
    this.frozen.length = mark;
    this.popScope();
    return afterGuard;
  }

  // ------------------------------------------------------------ statements

  private stmt(s: TStmt): void {
    switch (s.kind) {
      case "Let": {
        const locals = patLocals(s.pat);
        if (s.pat.kind === "Bind" && s.else === null) {
          this.expr(s.init, "own");
          this.introduce(s.pat.local, "owned");
          const plain = s.init.kind === "FnRef" || (s.init.kind === "Local" && this.plainFn.has(s.init.local));
          if (plain && !s.pat.local.mutable) this.plainFn.add(s.pat.local);
          return;
        }
        const place = isPlace(s.init);
        const consume = !place || (locals.some((l) => !copies(l.type)) && !copies(s.init.type));
        if (place) s.consume = consume;
        if (!place) this.expr(s.init, "own");
        else if (!consume) this.use(s.init, "read");
        // `*b` as a value takes the contents out of the box before the pattern is tried
        const unboxed = place && consume && s.init.kind === "Deref";
        if (unboxed) this.consumePlace(s.init, "destructure");
        if (s.else !== null) {
          // the value is still whole while the `else` block (which leaves) runs
          if (place && consume && !unboxed) this.use(s.init, "read");
          const before = this.clone(this.st);
          this.expr(s.else, "discard");
          this.st = before;
        }
        if (place && consume && !unboxed) this.consumePlace(s.init, "destructure");
        for (const l of locals) this.introduce(l, consume ? "owned" : "borrowed");
        return;
      }
      case "Assign": {
        const t = s.target;
        if (t.kind === "Index" && t.coll === "map" && s.op === null) {
          // `m[k] = v` puts the key and the value into the map
          this.use(t.obj, "write");
          this.expr(t.index, "own");
          this.expr(s.value, "own");
          this.stillAlive(t.obj);
          return;
        }
        if (s.op !== null) {
          // `x op= v` reads x, evaluates v, then stores
          this.operands([
            { mode: "read", expr: t },
            { mode: "read", expr: s.value },
          ]);
          const p = placePath(t);
          if (p !== null) {
            this.checkFrozen(p, "write", t.span, text(t));
            this.observer?.(p.root, "write", t.span);
          }
          return;
        }
        this.indexes(t);
        this.expr(s.value, "own");
        const path = placePath(t);
        if (path === null) return;
        this.checkFrozen(path, "write", t.span, text(t));
        this.observer?.(path.root, "write", t.span);
        if (t.kind === "Local") this.st.moved.delete(t.local); // assignment revives
        else this.checkLive(path.root, t.span);
        return;
      }
      case "Expr":
        this.expr(s.expr, "discard");
        return;
      case "Defer": {
        // the expression runs when the block ends: what it uses must still be alive then
        const saved = this.clone(this.st);
        const outer = this.deferInner;
        this.deferInner = new Set();
        const loops = this.loops;
        this.loops = [];
        this.pushScope();
        this.expr(s.expr, "discard");
        this.popScope();
        this.loops = loops;
        this.deferInner = outer;
        this.st = saved;
        const held = this.scopes[this.scopes.length - 1]?.deferHeld;
        if (held) for (const l of freeLocals(s.expr)) if (!held.has(l)) held.set(l, s.span);
        return;
      }
      case "Assert": {
        this.expr(s.cond, "read");
        if (s.message !== null) {
          const before = this.clone(this.st);
          this.expr(s.message, "read");
          this.st = this.join([before, this.st]);
        }
        return;
      }
    }
  }

  private stillAlive(place: TExpr): void {
    const path = placePath(place);
    if (path !== null) this.checkLive(path.root, place.span);
  }
}

/**
 * Is `e` a tuple literal with an element that is a place of a move type? As a scrutinee it is
 * matched element by element, so that the places need not be moved into a tuple first.
 */
export function borrowableTuple(e: TExpr): boolean {
  return e.kind === "Tuple" && e.elems.some((el) => isPlace(el) && !copies(el.type));
}

/** Every variable an expression mentions. */
function freeLocals(e: TExpr, out = new Set<LocalVar>()): Set<LocalVar> {
  if (e.kind === "Local") out.add(e.local);
  for (const c of childExprs(e)) freeLocals(c, out);
  return out;
}

/** Checks the body of one function or test. `params` are its parameters (receiver first). */
export function checkOwnership(diags: Diagnostics, body: TExpr, params: LocalVar[]): void {
  new Own(diags).body(body, params);
}

export interface Capture {
  local: LocalVar;
  /** the strongest thing the body does with the variable */
  access: Access;
  /** where it first does so */
  span: Span;
}

/**
 * Capture analysis for a closure (or task) body: the variables declared outside `body` that
 * it uses, each with the strongest access ("move" > "write" > "read"), in order of first use.
 * `params` are the closure's own parameters. A variable of a `Copy` type is never "move".
 * The body is walked as if its result were returned (`ret`), with no diagnostics.
 */
export function captureAnalysis(body: TExpr, params: LocalVar[], ret: Ctx = "own"): Capture[] {
  const own = new Own(null);
  const rank: Record<Access, number> = { read: 0, write: 1, move: 2 };
  const found = new Map<LocalVar, Capture>();
  own.observer = (local, access, span) => {
    if (own.declared.has(local)) return;
    const prior = found.get(local);
    if (!prior) found.set(local, { local, access, span });
    else if (rank[access] > rank[prior.access]) {
      prior.access = access;
      prior.span = span;
    }
  };
  own.body(body, params, ret);
  return [...found.values()];
}

export type { TArm };
