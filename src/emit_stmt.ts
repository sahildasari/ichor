// Statement code generation.

import { ice } from "./diag.ts";
import type { TStmt, TExpr } from "./tast.ts";
import { isPlace } from "./tast.ts";
import { hasTrait, prune } from "./types.ts";
import type { FnGen } from "./emit.ts";
import { cStrZ } from "./emit_types.ts";
import { inEvidenceOf } from "./emit_caps.ts";
import { enterScope, leaveScope } from "./emit_scope.ts";
import {
  emitExpr, emitDiscard, emitInto, emitOperands, emitPlace, hasIndex, binaryExpr, isUnitLike, showValue, exprClass,
} from "./emit_expr.ts";
import { Taken, takeNow, ownLocal, assignPlace, emitScrut, takeScrut, ownPattern, needsDrop, dropValue } from "./emit_own.ts";
import { patTest, patBind } from "./emit_pattern.ts";
import { whileBusy } from "./emit_step.ts";

/** `view`: the C value of a `let` whose string is not copied (emit_view.ts), else null. */
type Handler<K extends TStmt["kind"]> = (f: FnGen, s: Extract<TStmt, { kind: K }>, view: string | null) => void;

const CMP_OPS = new Set(["==", "!=", "<", "<=", ">", ">="]);

const STMT: { [K in TStmt["kind"]]: Handler<K> } = {
  Let(f, s, view) {
    if (s.pat.kind === "Bind" && s.else === null) {
      // the common case: `let x = e`: the variable takes the value
      const v = view ?? takeNow(f, s.init);
      f.declLocal(s.pat.local, isUnitLike(s.pat.local.type) ? "0" : v);
      ownLocal(f, s.pat.local);
      return;
    }
    // destructuring takes the value apart (a place only when the ownership pass said so)
    const sc = emitScrut(f, s.init, !isPlace(s.init) ? undefined : s.consume ? "consume" : "borrow");
    if (s.else !== null) {
      const test = patTest(f, s.pat, sc.v);
      if (test !== "1") {
        // the value is still owned by its temporary or variable while the `else` block leaves
        f.line(`if (!${test})`);
        emitInto(f, s.else, null); // a block that diverges
      }
    }
    if (sc.owned !== null) takeScrut(f, sc);
    patBind(f, s.pat, sc.v);
    if (sc.owned !== null) ownPattern(f, s.pat, sc.v);
  },

  Assign(f, s) {
    const target = s.target;
    if (target.kind === "Index" && target.coll === "map" && s.op === null) {
      // `m[k] = v` inserts the key or overwrites its value
      // the map takes the key and the value
      const map = emitPlace(f, target.obj);
      const taken = new Taken(f);
      const k0 = taken.own(target.index, true);
      const v0 = taken.own(s.value, true);
      taken.finish();
      const k = f.isTemp(k0) ? k0 : f.alias(target.index.type, k0);
      const v = f.isTemp(v0) ? v0 : f.alias(s.value.type, v0);
      const kt = target.index.type;
      const vt = f.g.ctype(target.type);
      const found = f.fresh("found");
      const slot = f.fresh("slot");
      f.line(`bool ${found};`);
      const entry = f.g.derive.mapEntry(kt, target.type, map, `&${k}`, `&${found}`);
      // (a hand-written `Hash` or `Eq` of the key can run)
      f.line(`${vt} *${slot} = (${vt} *)${whileBusy(f, [{ mode: "inout", expr: target.obj }], [`&${map}`], false, entry)};`);
      // an existing entry keeps its key: its old value and the new key are destroyed
      if (needsDrop(f, kt) || needsDrop(f, target.type)) {
        f.open(`if (${found}) {`);
        dropValue(f, target.type, `(*${slot})`);
        dropValue(f, kt, k);
        f.close();
      }
      f.line(`*${slot} = ${v};`);
      return;
    }
    const place = emitPlace(f, target);
    if (s.op === null) {
      let v = takeNow(f, s.value);
      // the address of an element or of a box's contents is computed in the assignment itself:
      // a value that does more than read is finished first
      if (target.kind !== "Local" && exprClass(s.value) >= 2 && !f.isTemp(v) && !isUnitLike(target.type)) {
        v = f.alias(s.value.type, v);
      }
      assignPlace(f, target, place, v);
      return;
    }
    // `x op= e` reads x, then evaluates e, then stores: left to right
    // The place was evaluated once, above (its index or key expressions included); reading it
    // again here must not run them a second time. (The copy of the old value owns nothing.)
    const vc = exprClass(s.value);
    let dest = place;
    if (vc < 3 && hasMapIndex(target)) {
      // one lookup for the read and the write: a value of this class writes nothing, so the
      // entry cannot move while the pointer is held
      const slot = f.fresh("slot");
      f.line(`${f.g.ctype(target.type)} *${slot} = &${place};`);
      dest = `(*${slot})`;
    }
    const a = vc >= 3 || (vc === 2 && hasIndex(target)) ? f.alias(target.type, dest) : dest;
    const b = emitExpr(f, s.value);
    const fits = target.kind === "Local" && f.fast !== null && f.fast.counters.has(target.local);
    const r = fits ? `${a} + ${b}` : binaryExpr(f, s.op, s.target.type, a, b, s.span);
    if (needsDrop(f, target.type)) assignPlace(f, target, dest, f.alias(target.type, r)); // `s += t` makes a new string
    else f.line(`${dest} = ${r};`);
  },

  Expr(f, s) {
    emitDiscard(f, s.expr);
  },

  Defer(f, s) {
    // runs when the enclosing scope is left, by any path: see emit_scope.ts
    f.scope.defers.push({ expr: s.expr, run: inEvidenceOf(f) });
  },

  Assert(f, s) {
    const text = cStrZ(s.text);
    const loc = f.loc(s.span);
    const c = s.cond;
    const fail = (left: string, right: string): void => {
      let msg = "0";
      if (s.message !== null) {
        const m = emitExpr(f, s.message);
        msg = `&${f.isTemp(m) ? m : f.alias({ k: "str" }, m)}`;
      }
      f.line(`ic_assert_fail(${text}, ${loc}, ${left}, ${right}, ${msg});`);
    };
    if (c.kind === "Binary" && CMP_OPS.has(c.op) && hasTrait(c.lhs.type, "Show") && !isUnitLike(c.lhs.type)) {
      // keep both operands so a failure can show them
      const t = prune(c.lhs.type);
      const ops = emitOperands(f, [c.lhs, c.rhs]);
      const a = f.isTemp(ops[0]!) ? ops[0]! : f.alias(t, ops[0]!);
      const b = f.isTemp(ops[1]!) ? ops[1]! : f.alias(t, ops[1]!);
      f.open(`if (!${binaryExpr(f, c.op, t, a, b, c.span)}) {`);
      enterScope(f, "block");
      const ls = showValue(f, t, a);
      const rs = showValue(f, t, b);
      fail(`&${ls}`, `&${rs}`);
      leaveScope(f, false);
      f.close();
      return;
    }
    const v = emitExpr(f, c);
    f.open(`if (!${v}) {`);
    enterScope(f, "block");
    fail("0", "0");
    leaveScope(f, false);
    f.close();
  },
};

export function emitStmt(f: FnGen, s: TStmt, view: string | null = null): void {
  const h = STMT[s.kind] as Handler<TStmt["kind"]> | undefined;
  if (!h) ice(`no emitter for statement kind ${s.kind}`, s.span);
  h(f, s, view);
}

/** Is the place inside a `Map` entry (`m[k]`, `m[k].field`)? Finding it hashes the key. */
function hasMapIndex(e: TExpr): boolean {
  if (e.kind === "Index") return e.coll === "map" || hasMapIndex(e.obj);
  return (e.kind === "Field" || e.kind === "TupleField" || e.kind === "Deref") && hasMapIndex(e.obj);
}
