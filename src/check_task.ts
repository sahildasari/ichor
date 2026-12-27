// Structured concurrency (SPEC.md §11): `group` / `spawn` / `gather` / `first`, `for x in ch`,
// and the rules that keep safe Ichor free of data races.
//
// A task body is typed like a non-escaping closure without parameters, except that it can
// neither raise nor `?` (only an element of `gather` may be a fallible call), and `spawn` is
// not lexically "inside a group" within it. In the generated C every task gets a bit copy of
// each captured variable (emit_task.ts). What makes that sound, checked here and in own.ts:
//   - a task never writes a captured variable (E0421) or moves it (E0403);
//   - a captured variable of a move type is frozen for the whole `group` block (E0411), and its
//     storage must last until the block ends: it is declared outside the group, directly in the
//     group block, or borrows (loop or match binding) from a variable that does;
//   - a captured value may not contain a function value: calling one may change what it
//     captured, so two tasks could race on it (E0421). This holds for generic code too: the
//     type arguments a function hands to tasks are checked at every use (`checkShareable`).
// Everything else two tasks can share is a `Channel`, `Mutex` or `Atomic`, which the runtime
// synchronises, or a capability handler, whose calls are serialised (emit_caps.ts).

import type { Span } from "./diag.ts";
import type * as A from "./ast.ts";
import type { Checker, ExprHandlers, BodyCx } from "./check.ts";
import type { TExpr, TStmt, TPat, TTask, LocalVar } from "./tast.ts";
import { childExprs, isPlace, placeRoot } from "./tast.ts";
import type { Type, FnInfo, TypeParam, ModuleInfo } from "./types.ts";
import { prune, typeStr, typeEq, isCopy, fieldTypeIn, optionOf, UNIT, NEVER } from "./types.ts";
import { capturesOf } from "./check_closure.ts";
import { errorsOf, markFallible } from "./check_errors.ts";
import { captureAnalysis, patLocals } from "./own.ts";
import { findBuiltinMethod } from "./builtins.ts";
import { checkPattern, declareBindings } from "./check_pattern.ts";
import { isIrrefutable } from "./exhaust.ts";

type TaskKind = "spawn" | "gather" | "first";

/** Checks one task body. */
function taskBody(cx: Checker, e: A.Expr, expected: Type | null, kind: TaskKind): TTask {
  const outer = cx.body;
  const inner: BodyCx = {
    fn: outer?.fn ?? null,
    test: outer?.test ?? null,
    // `return` in a spawned task ends the task; an element of gather / first cannot return
    ret: kind === "spawn" ? UNIT : NEVER,
    loops: [],
    selfType: outer?.selfType ?? null,
    caps: outer?.caps ?? new Set(),
    capsEscaping: outer?.capsEscaping,
    errors: [],
    task: true,
  };
  cx.body = inner;
  try {
    const body = cx.scoped(() => {
      if (kind === "spawn") return cx.checkExpr(e, null, true);
      if (kind === "gather") return cx.checkOperand(e, expected);
      return cx.checkExpr(e, expected);
    });
    return { body, errors: errorsOf(body) ?? [], captures: capturesOf([], body), span: e.span };
  } finally {
    cx.body = outer;
  }
}

export const exprHandlers: ExprHandlers = {
  Group(cx, e, expected, discard) {
    const saved = cx.body;
    if (saved === null) return cx.unimpl("`group` outside a function body", e.span);
    cx.body = { ...saved, group: true };
    let body: TExpr;
    try {
      body = cx.checkExpr(e.body, expected, discard);
    } finally {
      cx.body = saved;
    }
    return { kind: "Group", body, type: body.type, span: e.span };
  },

  Spawn(cx, e) {
    const inGroup = cx.body?.group === true;
    if (!inGroup) {
      cx.error("E0520", "`spawn` outside a `group`", e.span, "write it lexically inside a `group { .. }` block");
    }
    const task = taskBody(cx, e.expr, null, "spawn");
    if (!inGroup) return cx.errorExpr(e.span);
    return { kind: "Spawn", task, type: UNIT, span: e.span };
  },

  Gather(cx, e, expected) {
    const ex = expected ? prune(expected) : null;
    const hints = ex !== null && ex.k === "tuple" && ex.elems.length === e.exprs.length ? ex.elems : null;
    const tasks = e.exprs.map((x, i) => taskBody(cx, x, hints?.[i] ?? null, "gather"));
    const type: Type = tasks.length === 0 ? UNIT : { k: "tuple", elems: tasks.map((t) => t.body.type) };
    const errors: Type[] = [];
    for (const t of tasks) for (const err of t.errors) if (!errors.some((o) => typeEq(o, err))) errors.push(err);
    return markFallible({ kind: "Gather", tasks, type, span: e.span }, errors);
  },

  First(cx, e, expected) {
    if (e.exprs.length === 0) {
      cx.error("E0101", "`first` needs at least one expression", e.span);
      return cx.errorExpr(e.span);
    }
    let type: Type | null = null;
    const tasks = e.exprs.map((x) => {
      const t = taskBody(cx, x, type ?? expected, "first");
      if (prune(t.body.type).k !== "never") {
        if (type === null) type = t.body.type;
        else t.body = cx.coerce(t.body, type);
      }
      return t;
    });
    return { kind: "First", tasks, type: type ?? NEVER, span: e.span };
  },
};

// ---------------------------------------------------------------- for x in ch

export function isChannel(t0: Type): boolean {
  const t = prune(t0);
  return t.k === "app" && t.name === "Channel";
}

/**
 * `for PAT in ch { body }`:
 *     { let it = ch.clone(); while let Some(PAT) = it.__recv() { body } }
 * The loop holds a handle of its own, so the channel needs no freeze.
 */
export function forChannel(cx: Checker, e: Extract<A.Expr, { kind: "For" }>, iter: TExpr, body: () => TExpr): TExpr {
  const span = e.span;
  const t = prune(iter.type);
  const item = t.k === "app" ? t.args[0]! : UNIT;
  const opt = optionOf(cx.lang, item);
  const some = cx.lang.option?.variants.find((v) => v.name === "Some");
  const clone = findBuiltinMethod(t, "clone");
  const recv = findBuiltinMethod(t, "__recv");
  if (!some || !clone || !recv) return cx.unimpl("`for` over a channel (the prelude is incomplete)", span);
  const it = cx.newLocal("chan", t, false, "let", iter.span);
  it.hidden = true;
  const itRef: TExpr = { kind: "Local", local: it, type: t, span: iter.span };
  const init: TExpr = isPlace(iter)
    ? { kind: "Builtin", def: clone, typeArgs: [], args: [{ mode: "read", expr: iter }], text: "", type: t, span: iter.span }
    : iter;
  const next: TExpr = { kind: "Builtin", def: recv, typeArgs: [], args: [{ mode: "read", expr: itRef }], text: "", type: opt, span: iter.span };
  return cx.scoped(() => {
    const binds = new Map<string, LocalVar>();
    const pat = checkPattern(cx, e.pat, item, binds, false, "for");
    const k = prune(item).k;
    if (k !== "error" && k !== "never" && !isIrrefutable(cx, pat)) {
      cx.error("E0322", "refutable pattern in `for`: an item might not match", e.pat.span, "match inside the loop body instead");
    }
    declareBindings(cx, binds);
    const loopBody = body();
    const somePat: TPat = { kind: "Variant", variant: some, fields: [pat], type: opt, span: e.pat.span };
    const loop: TExpr = { kind: "WhileLet", pat: somePat, scrut: next, body: loopBody, type: UNIT, span };
    return {
      kind: "Block",
      stmts: [
        { kind: "Let", span, pat: { kind: "Bind", local: it, type: t, span: iter.span }, init, else: null },
        { kind: "Expr", span, expr: loop },
      ],
      tail: null,
      type: UNIT,
      span,
    };
  });
}

// ---------------------------------------------------------------- what may be shared

interface Shared {
  /** it contains a function value (or something that may) */
  fn: boolean;
  /** it contains these generic parameters, which must then be shareable too */
  params: Set<TypeParam>;
}

/** What of a value of type `t` two tasks could reach by reading it at the same time. */
function shared(t0: Type, out: Shared = { fn: false, params: new Set() }, seen = new Set<string>()): Shared {
  const t = prune(t0);
  switch (t.k) {
    case "fn":
    case "proj": // the impl may have chosen a function type
      out.fn = true;
      break;
    case "param":
      out.params.add(t);
      break;
    case "tuple":
      for (const e of t.elems) shared(e, out, seen);
      break;
    case "app":
      // the contents of a channel or mutex are only reached by moving them out or under the lock
      if (t.name !== "Channel" && t.name !== "Mutex") for (const e of t.args) shared(e, out, seen);
      break;
    case "struct":
    case "enum": {
      const key = typeStr(t);
      if (seen.has(key) || seen.size > 200) break;
      seen.add(key);
      const fields = t.decl.kind === "struct" ? t.decl.fields : t.decl.variants.flatMap((v) => v.fields);
      for (const f of fields) shared(fieldTypeIn(t, f), out, seen);
      break;
    }
  }
  return out;
}

/** Per function: the generic parameters whose values it hands to tasks. */
const REQUIRED = new WeakMap<FnInfo, Set<TypeParam>>();

function requireShared(fn: FnInfo, params: Iterable<TypeParam>): boolean {
  let set = REQUIRED.get(fn);
  let changed = false;
  for (const p of params) {
    if (!set) REQUIRED.set(fn, (set = new Set()));
    if (!set.has(p)) {
      set.add(p);
      changed = true;
    }
  }
  return changed;
}

const WHY_FN = "a function value may change what it captured when it is called, so tasks cannot share one";

/**
 * After every body is checked: a generic function that hands values of a type parameter to
 * tasks must not be given a type that holds a function value, directly or through further
 * generic calls.
 */
export function checkShareable(cx: Checker, modules: ModuleInfo[]): void {
  const fns = modules.flatMap((m) => m.fns);
  const bodies: { fn: FnInfo | null; body: TExpr; mod: ModuleInfo }[] = [];
  for (const m of modules) {
    for (const f of m.fns) if (f.body !== null) bodies.push({ fn: f, body: f.body, mod: m });
    for (const t of m.tests) if (t.body !== null) bodies.push({ fn: null, body: t.body, mod: m });
  }
  if (!fns.some((f) => REQUIRED.has(f))) return;
  const reported = new Set<Span>();
  /** the functions a call of `fn` can reach */
  const targets = (fn: FnInfo): FnInfo[] =>
    fn.trait ? [fn, ...fn.trait.impls.flatMap((i) => i.methods.get(fn.name) ?? [])] : [fn];
  let changed = true;
  while (changed) {
    changed = false;
    for (const b of bodies) {
      const visit = (e: TExpr): void => {
        if (e.kind === "Call" || e.kind === "FnRef") {
          for (const target of targets(e.fn)) {
            const need = REQUIRED.get(target);
            if (!need) continue;
            // a trait call's arguments do not line up with the impl method's: require them all
            const args = e.fn.trait
              ? e.typeArgs
              : target.generics.flatMap((g, i) => (need.has(g) && e.typeArgs[i] ? [e.typeArgs[i]!] : []));
            for (const a of args) {
              const s = shared(a);
              if (s.fn && !reported.has(e.span)) {
                reported.add(e.span);
                cx.mod = b.mod;
                cx.error(
                  "E0421",
                  `\`${target.name}\` shares a value of its type parameter between tasks, and \`${typeStr(a)}\` holds a function value`,
                  e.span,
                  WHY_FN,
                );
              }
              if (s.params.size > 0 && b.fn !== null && requireShared(b.fn, s.params)) changed = true;
            }
          }
        }
        for (const c of childExprs(e)) visit(c);
      };
      visit(b.body);
    }
  }
}

// ---------------------------------------------------------------- the checks on one body

/** Where a variable declared inside a `group` block lives. */
interface Decl {
  /** declared by a `let` directly in the group block: it lasts as long as the block */
  top: boolean;
  /** a binding that borrows from these variables */
  source: LocalVar[] | null;
}

function declarations(group: Extract<TExpr, { kind: "Group" }>): Map<LocalVar, Decl> {
  const decls = new Map<LocalVar, Decl>();
  const nested = (p: TPat, source: LocalVar[] | null): void => {
    for (const l of patLocals(p)) decls.set(l, { top: false, source });
  };
  const rootOf = (e: TExpr): LocalVar[] | null => {
    const r = isPlace(e) ? placeRoot(e) : null;
    return r === null ? null : [r];
  };
  const visit = (e: TExpr): void => {
    switch (e.kind) {
      case "Block":
        for (const s of e.stmts) if (s.kind === "Let") nested(s.pat, null);
        break;
      case "IfLet":
      case "WhileLet":
        nested(e.pat, rootOf(e.scrut));
        break;
      case "Match":
        for (const a of e.arms) nested(a.pat, rootOf(e.scrut));
        break;
      case "ForEach":
        nested(e.pat, rootOf(e.iter));
        break;
      case "ForRange":
        decls.set(e.local, { top: false, source: null });
        break;
      case "Catch":
        for (const a of e.arms) nested(a.pat, null);
        break;
      case "With":
        for (const b of e.bindings) if (b.local) decls.set(b.local, { top: false, source: null });
        break;
      case "Closure":
        for (const p of e.params) decls.set(p, { top: false, source: null });
        break;
    }
    for (const c of childExprs(e)) visit(c);
  };
  visit(group.body);
  if (group.body.kind === "Block") {
    for (const s of group.body.stmts) {
      if (s.kind === "Let") for (const l of patLocals(s.pat)) decls.set(l, { top: true, source: null });
    }
  }
  return decls;
}

/** The `spawn`s that belong to this group (not to a group nested in it). */
function spawnsOf(e: TExpr, out: TTask[] = []): TTask[] {
  if (e.kind === "Group") return out;
  if (e.kind === "Spawn") out.push(e.task);
  for (const c of childExprs(e)) spawnsOf(c, out);
  return out;
}

/** Records on the `group` which variables are frozen for its block, for own.ts. */
function freezeGroup(cx: Checker, group: Extract<TExpr, { kind: "Group" }>): void {
  const decls = declarations(group);
  const frozen = new Set<LocalVar>();
  /** false: the variable dies before the group ends */
  const freeze = (l: LocalVar): boolean => {
    if (isCopy(l.type)) return true; // the task has its own copy
    const d = decls.get(l);
    if (d && !d.top) {
      if (d.source === null || !d.source.every(freeze)) return false;
    }
    frozen.add(l);
    return true;
  };
  for (const task of spawnsOf(group.body)) {
    for (const c of task.captures) {
      if (!freeze(c.local)) {
        cx.error(
          "E0411",
          `a task cannot borrow \`${c.local.name}\`: it may be destroyed before the \`group\` ends`,
          task.span,
          "declare it directly in the `group` block or outside it, or send it through a `Channel`",
        );
      }
    }
  }
  group.frozen = [...frozen];
}

function checkTask(cx: Checker, task: TTask): void {
  for (const c of captureAnalysis(task.body, [], "own")) {
    if (c.access === "write") {
      cx.error(
        "E0421",
        `a task body cannot modify the captured variable \`${c.local.name}\``,
        c.span,
        "tasks share data through `Channel`, `Mutex` or `Atomic` values",
      );
    }
  }
  for (const c of task.captures) {
    const s = shared(c.local.type);
    if (s.fn) {
      cx.error("E0421", `a task cannot capture \`${c.local.name}\`: its type \`${typeStr(c.local.type)}\` holds a function value`, task.span, WHY_FN);
    }
    if (s.params.size > 0) {
      const fn = cx.body?.fn ?? null;
      if (fn !== null) requireShared(fn, s.params);
      // a hand-written impl of `Show` and friends is called without a call to check
      if (fn?.impl?.trait.structural) {
        cx.error("E0421", `an \`impl ${fn.impl.trait.name}\` cannot hand values of a type parameter to tasks`, task.span);
      }
    }
  }
}

/** Run over each checked body, before the ownership pass. */
export function checkTasks(cx: Checker, body: TExpr): void {
  const visit = (e: TExpr, deferred: boolean): void => {
    switch (e.kind) {
      case "Group":
        freezeGroup(cx, e);
        break;
      case "Spawn":
        if (deferred) cx.error("E0520", "`spawn` in a `defer` runs after the `group` has ended", e.span);
        checkTask(cx, e.task);
        break;
      case "Gather":
      case "First":
        for (const t of e.tasks) checkTask(cx, t);
        break;
      case "Block":
        for (const s of e.stmts) {
          if (s.kind === "Defer") visit(s.expr, true);
          else for (const c of stmtChildren(s)) visit(c, deferred);
        }
        if (e.tail) visit(e.tail, deferred);
        return;
    }
    // a group inside a deferred block has tasks of its own
    for (const c of childExprs(e)) visit(c, deferred && e.kind !== "Group");
  };
  visit(body, false);
}

function stmtChildren(s: TStmt): TExpr[] {
  return childExprs({ kind: "Block", stmts: [s], tail: null, type: UNIT, span: s.span });
}

