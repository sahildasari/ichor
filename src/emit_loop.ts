// Range loops without repeated index checks.
//
//     for j in lo..hi { c[i][j] += f * b[k][j] }
//
// Every `xs[j]` tests `j < xs.len()` and loads the list's pointer again, and the test keeps the
// C compiler from vectorising the loop. When nothing in the body can change the length of a
// list, the loop is emitted twice: first up to the smallest of `hi` and the lengths of the lists
// indexed by `j`, with those accesses unchecked (each index is in range by the bound of the
// loop), then from there to `hi` as written. If every index is in range the second loop does not
// run; otherwise it panics at the same iteration, after the same effects, as the plain loop.
//
// An element whose index does not change during the loop (`b[i]` in a loop over `j`) is looked up
// once before it. If it is out of range, the whole loop is left to the checked copy.
//
// The same goes for counters. `n += 1` and `sum += u64(byte)` add at most a known amount per
// iteration: when the variable is far enough from its limit for all iterations of the unchecked
// copy, that copy adds without a test; when it is not, the checked copy runs the whole loop.
//
// The lists are found before the loop without panicking: a list that is itself an element out of
// range (`c[i]` with a bad `i`) counts as empty, which leaves the whole loop to the checked copy.

import type { TExpr, TStmt, LocalVar } from "./tast.ts";
import type { FnGen } from "./emit.ts";
import { prune, isCopy } from "./types.ts";
import { fieldName } from "./emit.ts";

type ForRangeT = Extract<TExpr, { kind: "ForRange" }>;

/** The unchecked accesses of the loop being emitted: `list[loop variable]` by the key of the list. */
export interface FastLoop {
  local: LocalVar;
  base: Map<string, string>;
  /** pointers to the elements that stay the same during the loop, by the key of the place */
  fixed: Map<string, string>;
  /** variables whose `+=` cannot overflow in this copy */
  counters: ReadonlySet<LocalVar>;
}

/** Builtins that change elements but never the length of a list. */
const KEEPS_LENGTH = new Set(["List.swap"]);

/** Nothing in `e` can change the length or the storage of a list that exists outside of it. */
function keepsLists(e: TExpr): boolean {
  switch (e.kind) {
    case "IntLit":
    case "FloatLit":
    case "BoolLit":
    case "CharLit":
    case "StrLit":
    case "Unit":
    case "Local":
    case "Const":
    case "Continue":
      return true;
    case "Unary":
    case "Conv":
      return keepsLists(e.operand);
    case "Binary":
    case "Logical":
      return keepsLists(e.lhs) && keepsLists(e.rhs);
    case "Field":
    case "TupleField":
    case "Deref":
      return keepsLists(e.obj);
    case "Index":
      return e.coll === "list" && keepsLists(e.obj) && keepsLists(e.index);
    case "Tuple":
      return isCopy(e.type) && e.elems.every(keepsLists);
    case "If":
      return keepsLists(e.cond) && keepsLists(e.then) && (e.else === null || keepsLists(e.else));
    case "Block":
      return e.stmts.every(stmtKeepsLists) && (e.tail === null || keepsLists(e.tail));
    case "Break":
      return e.value === null;
    case "Return":
      return e.value === null || (isCopy(e.value.type) && keepsLists(e.value));
    case "NeverTo":
      return keepsLists(e.inner);
    case "Builtin":
      return (e.def.effect !== "effect" || KEEPS_LENGTH.has(e.def.id)) && e.args.every((a) => argKeepsLists(a.expr) && (a.mode !== "own" || isCopy(a.expr.type)));
    case "Call":
      // a function without capabilities that only reads its arguments cannot reach a list to change it
      return e.fn.uses.length === 0 && e.fn.errors.length === 0 && e.args.every((a) => a.mode !== "inout" && isCopy(a.expr.type) && argKeepsLists(a.expr));
    default:
      return false;
  }
}

function argKeepsLists(e: TExpr): boolean {
  return prune(e.type).k !== "fn" && keepsLists(e);
}

function stmtKeepsLists(s: TStmt): boolean {
  switch (s.kind) {
    case "Let":
      return s.else === null && (s.pat.kind === "Bind" || s.pat.kind === "Wild") && isCopy(s.init.type) && keepsLists(s.init);
    case "Assign":
      return isCopy(s.target.type) && keepsLists(s.target) && keepsLists(s.value);
    case "Expr":
      return keepsLists(s.expr);
    default:
      return false;
  }
}

/** Calls `visit` on every expression and statement below `e` (bodies accepted by keepsLists only). */
function walk(e: TExpr, visit: (e: TExpr | TStmt) => void): void {
  visit(e);
  switch (e.kind) {
    case "Unary":
    case "Conv":
      return walk(e.operand, visit);
    case "Binary":
    case "Logical":
      walk(e.lhs, visit);
      return walk(e.rhs, visit);
    case "Field":
    case "TupleField":
    case "Deref":
      return walk(e.obj, visit);
    case "Index":
      walk(e.obj, visit);
      return walk(e.index, visit);
    case "Tuple":
      return e.elems.forEach((x) => walk(x, visit));
    case "If":
      walk(e.cond, visit);
      walk(e.then, visit);
      if (e.else !== null) walk(e.else, visit);
      return;
    case "Block":
      for (const s of e.stmts) {
        visit(s);
        if (s.kind === "Let") walk(s.init, visit);
        else if (s.kind === "Assign") {
          walk(s.target, visit);
          walk(s.value, visit);
        } else if (s.kind === "Expr") walk(s.expr, visit);
      }
      if (e.tail !== null) walk(e.tail, visit);
      return;
    case "Return":
      if (e.value !== null) walk(e.value, visit);
      return;
    case "NeverTo":
      return walk(e.inner, visit);
    case "Builtin":
    case "Call":
      return e.args.forEach((a) => walk(a.expr, visit));
    default:
      return;
  }
}

/** Identifies a place whose address cannot change during the loop; null for any other expression. */
function placeKey(e: TExpr, varies: ReadonlySet<LocalVar>): string | null {
  switch (e.kind) {
    case "Local":
      // a variable declared in the body does not exist before the loop
      return varies.has(e.local) ? null : `v${e.local.id}`;
    case "Field": {
      const k = placeKey(e.obj, varies);
      return k && `${k}.${e.field.name}`;
    }
    case "TupleField": {
      const k = placeKey(e.obj, varies);
      return k && `${k}._${e.index}`;
    }
    case "Deref": {
      const k = placeKey(e.obj, varies);
      return k && `(*${k})`;
    }
    case "Index": {
      if (e.coll !== "list") return null;
      const i = e.index;
      const at = i.kind === "IntLit" ? String(i.value) : i.kind === "Local" && !varies.has(i.local) ? `v${i.local.id}` : null;
      const k = at && placeKey(e.obj, varies);
      return k && `${k}[${at}]`;
    }
    default:
      return null;
  }
}

/** The key of `list` if `e` is `list[local]` (or `text.byte(local)`) and the list stays put. */
function accessOf(e: TExpr, local: LocalVar, varies: ReadonlySet<LocalVar>): { obj: TExpr; key: string } | null {
  let obj: TExpr;
  let index: TExpr;
  if (e.kind === "Index" && e.coll === "list") {
    obj = e.obj;
    index = e.index;
  } else if (e.kind === "Builtin" && e.def.id === "str.byte") {
    obj = e.args[0]!.expr;
    index = e.args[1]!.expr;
  } else {
    return null;
  }
  if (index.kind !== "Local" || index.local !== local) return null;
  const key = placeKey(obj, varies);
  return key === null ? null : { obj, key };
}

/** The address of a place as a C local, null where an index on the way to it is out of range. */
function address(f: FnGen, e: TExpr): string {
  const ct = f.g.ctype(e.type);
  let value: string;
  switch (e.kind) {
    case "Local":
      value = `&${f.local(e.local)}`;
      break;
    case "Field":
    case "TupleField": {
      const p = address(f, e.obj);
      value = `${p} ? &${p}->${e.kind === "Field" ? fieldName(e.field.name) : `_${e.index}`} : 0`;
      break;
    }
    case "Deref": {
      const p = address(f, e.obj);
      value = `${p} ? *${p} : 0`;
      break;
    }
    case "Index": {
      const p = address(f, e.obj);
      const i = e.index.kind === "IntLit" ? `UINT64_C(${e.index.value})` : e.index.kind === "Local" ? f.local(e.index.local) : "";
      value = `${p} && ${i} < ${p}->len ? (${ct} *)${p}->ptr + ${i} : 0`;
      break;
    }
    default:
      throw new Error("address of an expression that is not a place");
  }
  const v = f.fresh("at");
  f.line(`${ct} *${v} = ${value};`);
  return v;
}

/** The most that `x += e` can add, for operands with a small range; null for others. */
function largest(e: TExpr): bigint | null {
  if (e.kind === "IntLit") return e.value >= 0n ? e.value : null;
  const from = e.kind === "Conv" && e.mode === "lossless" ? prune(e.operand.type) : null;
  return from !== null && from.k === "int" && !from.signed && from.bits <= 32 ? (1n << BigInt(from.bits)) - 1n : null;
}

/** The variables that the body only ever changes by adding small amounts, with the most per iteration. */
function countersOf(body: TExpr): Map<LocalVar, bigint> {
  const found = new Map<LocalVar, bigint>();
  const other = new Set<LocalVar>();
  walk(body, (x) => {
    if (x.kind === "Let" && x.pat.kind === "Bind") other.add(x.pat.local);
    if (x.kind !== "Assign" || x.target.kind !== "Local") return;
    const l = x.target.local;
    const t = prune(l.type);
    const most = x.op === "+" && t.k === "int" && t.bits === 64 ? largest(x.value) : null;
    if (most === null) other.add(l);
    // (every statement of the body runs at most once per iteration: keepsLists allows no loops)
    else found.set(l, (found.get(l) ?? 0n) + most);
  });
  for (const [l, most] of found) if (other.has(l) || most === 0n || most >= 1n << 62n) found.delete(l);
  return found;
}

/**
 * Emits the declarations for the unchecked copy of the loop and returns what it accesses with
 * the bound of its loop variable; null if the loop has nothing to gain (then nothing is emitted).
 */
export function planFastLoop(f: FnGen, e: ForRangeT, start: string, end: string): { fast: FastLoop; bound: string } | null {
  if (f.stepName !== null) return null; // it only saves time (design/step-back.md)
  const t = prune(e.local.type);
  if (t.k !== "int" || t.name !== "u64" || !keepsLists(e.body)) return null;
  const varies = new Set<LocalVar>([e.local]);
  walk(e.body, (x) => {
    if (x.kind === "Let" && x.pat.kind === "Bind") varies.add(x.pat.local);
    if (x.kind === "Assign" && x.target.kind === "Local") varies.add(x.target.local);
  });
  const found = new Map<string, TExpr>();
  const elements = new Map<string, TExpr>();
  const part = new Set<TExpr>(); // looked up as part of a longer place
  walk(e.body, (x) => {
    if (x.kind === "Let" || x.kind === "Assign" || x.kind === "Expr" || x.kind === "Defer" || x.kind === "Assert") return;
    const a = accessOf(x, e.local, varies);
    if (a !== null) {
      part.add(a.obj);
      if (!found.has(a.key)) found.set(a.key, a.obj);
    } else if (x.kind === "Index" && !part.has(x)) {
      const key = placeKey(x, varies);
      if (key !== null) {
        part.add(x.obj);
        if (!elements.has(key)) elements.set(key, x);
      }
    }
  });
  if (found.size === 0) return null;
  const bound = f.fresh("fast");
  const base = new Map<string, string>();
  const lens: string[] = [];
  for (const [key, obj] of found) {
    const p = address(f, obj);
    const ot = prune(obj.type);
    const ct = ot.k === "app" ? f.g.ctype(ot.args[0]!) : "uint8_t";
    const b = f.fresh("base");
    f.line(`${ct} *${b} = ${p} ? (${ct} *)${p}->ptr : 0;`);
    lens.push(`${p} ? ${p}->len : 0`);
    base.set(key, b);
  }
  f.line(`uint64_t ${bound} = ${end};`);
  for (const len of lens) f.line(`if ((${len}) < ${bound}) ${bound} = ${len};`);
  const fixed = new Map<string, string>();
  for (const [key, place] of elements) {
    const p = address(f, place);
    f.line(`if (!${p}) ${bound} = ${start};`);
    fixed.set(key, p);
  }
  const counters = countersOf(e.body);
  for (const [l, most] of counters) {
    const t = prune(l.type);
    const max = t.k === "int" && t.signed ? "(uint64_t)INT64_MAX" : "UINT64_MAX";
    f.line(`if (${bound} > ${start} && ${bound} - ${start} > (${max} - (uint64_t)${f.local(l)}) / UINT64_C(${most})) ${bound} = ${start};`);
  }
  return { fast: { local: e.local, base, fixed, counters: new Set(counters.keys()) }, bound };
}

/** The unchecked C lvalue of an access in the fast copy of a loop, or null. */
export function fastAccess(f: FnGen, e: TExpr): string | null {
  if (f.fast === null) return null;
  const a = accessOf(e, f.fast.local, NOTHING);
  const b = a && f.fast.base.get(a.key);
  if (b) return `${b}[${f.local(f.fast.local)}]`;
  const key = e.kind === "Index" && f.fast.fixed.size > 0 ? placeKey(e, NOTHING) : null;
  const p = key && f.fast.fixed.get(key);
  return p ? `(*${p})` : null;
}
const NOTHING: ReadonlySet<LocalVar> = new Set();
