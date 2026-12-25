// Statement code generation.

import { ice } from "./diag.ts";
import type { TStmt } from "./tast.ts";
import { hasTrait, prune } from "./types.ts";
import type { FnGen } from "./emit.ts";
import { cStrZ } from "./emit_types.ts";
import { enterScope, leaveScope } from "./emit_scope.ts";
import {
  emitExpr, emitDiscard, emitInto, emitOperands, emitPlace, hasIndex, emitScrutinee, binaryExpr, isUnitLike, showValue, exprClass,
} from "./emit_expr.ts";
import { patTest, patBind } from "./emit_pattern.ts";

type Handler<K extends TStmt["kind"]> = (f: FnGen, s: Extract<TStmt, { kind: K }>) => void;

const CMP_OPS = new Set(["==", "!=", "<", "<=", ">", ">="]);

const STMT: { [K in TStmt["kind"]]: Handler<K> } = {
  Let(f, s) {
    if (s.pat.kind === "Bind" && s.else === null) {
      // the common case: `let x = e`
      const v = emitExpr(f, s.init);
      f.declLocal(s.pat.local, isUnitLike(s.pat.local.type) ? "0" : v);
      return;
    }
    const v = emitScrutinee(f, s.init);
    if (s.else !== null) {
      const test = patTest(f, s.pat, v);
      if (test !== "1") {
        f.line(`if (!${test})`);
        emitInto(f, s.else, null); // a block that diverges
      }
    }
    patBind(f, s.pat, v);
  },

  Assign(f, s) {
    const target = s.target;
    if (target.kind === "Index" && target.coll === "map" && s.op === null) {
      // `m[k] = v` inserts the key or overwrites its value
      const map = emitPlace(f, target.obj);
      const k0 = emitExpr(f, target.index);
      const k = f.isTemp(k0) ? k0 : f.spill(target.index.type, k0);
      const v0 = emitExpr(f, s.value);
      const v = f.isTemp(v0) ? v0 : f.spill(s.value.type, v0);
      const key = f.g.derive.keyFns(target.index.type);
      f.line(`ic_map_set(${map}, ${key.hash}(&${k}), &${k}, &${v}, ${key.eq}, sizeof(${f.g.ctype(target.type)}));`);
      return;
    }
    const place = emitPlace(f, target);
    if (s.op === null) {
      let v = emitExpr(f, s.value);
      // the address of an element or of a box's contents is computed in the assignment itself:
      // a value that does more than read is finished first
      if (target.kind !== "Local" && exprClass(s.value) >= 2 && !f.isTemp(v) && !isUnitLike(target.type)) {
        v = f.spill(s.value.type, v);
      }
      if (!isUnitLike(target.type)) f.line(`${place} = ${v};`);
      return;
    }
    // `x op= e` reads x, then evaluates e, then stores: left to right
    // The place was evaluated once, above (its index or key expressions included); reading it
    // again here must not run them a second time.
    const vc = exprClass(s.value);
    const a = vc >= 3 || (vc === 2 && hasIndex(target)) ? f.spill(target.type, place) : place;
    const b = emitExpr(f, s.value);
    f.line(`${place} = ${binaryExpr(f, s.op, s.target.type, a, b, s.span)};`);
  },

  Expr(f, s) {
    emitDiscard(f, s.expr);
  },

  Defer(f, s) {
    // runs when the enclosing scope is left, by any path: see emit_scope.ts
    f.scope.defers.push(s.expr);
  },

  Assert(f, s) {
    const text = cStrZ(s.text);
    const loc = f.loc(s.span);
    const c = s.cond;
    const fail = (left: string, right: string): void => {
      let msg = "0";
      if (s.message !== null) {
        const m = emitExpr(f, s.message);
        msg = `&${f.isTemp(m) ? m : f.spill({ k: "str" }, m)}`;
      }
      f.line(`ic_assert_fail(${text}, ${loc}, ${left}, ${right}, ${msg});`);
    };
    if (c.kind === "Binary" && CMP_OPS.has(c.op) && hasTrait(c.lhs.type, "Show") && !isUnitLike(c.lhs.type)) {
      // keep both operands so a failure can show them
      const t = prune(c.lhs.type);
      const ops = emitOperands(f, [c.lhs, c.rhs]);
      const a = f.isTemp(ops[0]!) ? ops[0]! : f.spill(t, ops[0]!);
      const b = f.isTemp(ops[1]!) ? ops[1]! : f.spill(t, ops[1]!);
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

export function emitStmt(f: FnGen, s: TStmt): void {
  const h = STMT[s.kind] as Handler<TStmt["kind"]> | undefined;
  if (!h) ice(`no emitter for statement kind ${s.kind}`, s.span);
  h(f, s);
}
