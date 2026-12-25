// Checking of statements: let / var, assignment, assert, defer, expression statements.

import type * as A from "./ast.ts";
import type { Checker, StmtHandlers } from "./check.ts";
import { resolveType } from "./check_types.ts";
import { checkPattern, declareBindings } from "./check_pattern.ts";
import { checkBlock } from "./check_control.ts";
import { isIrrefutable } from "./exhaust.ts";
import { checkCase } from "./check_decl.ts";
import { hasOperator } from "./check_traits.ts";
import type { TExpr } from "./tast.ts";
import type { LocalVar } from "./tast.ts";
import type { Type } from "./types.ts";
import { prune, unify, typeStr, isNumeric, isIntLike, BOOL, STR, UNIT } from "./types.ts";

const COMPOUND: Record<string, Exclude<A.BinOp, "&&" | "||">> = {
  "+=": "+", "-=": "-", "*=": "*", "/=": "/", "%=": "%",
  "&=": "&", "|=": "|", "^=": "^", "<<=": "<<", ">>=": ">>",
};

export const stmtHandlers: StmtHandlers = {
  Let(cx, s) {
    // `let X = ..`: an uppercase name is parsed as a constant pattern; say what is wrong
    if (s.pat.kind === "PName" && s.pat.path.length === 1) {
      const id = s.pat.path[0]!;
      if (!cx.item(id.name) && !cx.mod.variants.has(id.name)) {
        checkCase(cx, id, false, "variable");
        cx.checkExpr(s.init, null);
        return null;
      }
    }
    const annotated: Type | null = s.type ? resolveType(cx, s.type) : null;
    let init: TExpr;
    if (annotated !== null) init = cx.expect(s.init, annotated);
    else init = cx.checkExpr(s.init, null);
    // the type of the binding is decided here: `let x = 1` is i64
    cx.finishLiterals();
    const type = annotated ?? cx.resolved(init.type);
    if (prune(type).k === "var" && s.pat.kind !== "PBind" && s.pat.kind !== "PWild") cx.known(type, s.init.span);
    const binds = new Map<string, LocalVar>();
    const pat = checkPattern(cx, s.pat, type, binds, s.mutable, "let");
    let els: TExpr | null = null;
    const refutable = prune(type).k !== "error" && prune(type).k !== "never" && !isIrrefutable(cx, pat);
    if (s.else !== null) {
      els = checkBlock(cx, s.else, null, false);
      const et = prune(els.type);
      if (et.k !== "never" && et.k !== "error") {
        cx.error(
          "E0321",
          "the `else` block of `let ... else` must diverge (`return`, `break`, `continue`, `panic(..)`)",
          s.else.span,
          `this block ends normally with type \`${typeStr(et)}\``,
        );
      }
    } else if (refutable) {
      cx.error(
        "E0322",
        "refutable pattern in `let`: the value might not match",
        s.pat.span,
        "use `let ... else { .. }`, `if let` or `match`",
      );
    }
    declareBindings(cx, binds);
    return { kind: "Let", span: s.span, pat, init, else: els };
  },

  Assign(cx, s) {
    // `m[k] = v` on a map inserts or overwrites; the emitter sees an `Index` target with `coll: "map"`
    const target = cx.checkExpr(s.target, null);
    const tt = prune(target.type);
    const ok = cx.requireMutable(target, "assign");
    if (s.op === "=") {
      const value = cx.expect(s.value, target.type);
      if (!ok) return null;
      return { kind: "Assign", span: s.span, target, op: null, value };
    }
    const op = COMPOUND[s.op]!;
    let value = cx.checkExpr(s.value, target.type);
    const vt = prune(value.type);
    if (vt.k === "never") value = cx.coerce(value, target.type);
    if (tt.k === "error" || vt.k === "error" || !ok) return null;
    if (!unify(target.type, value.type)) {
      cx.error(
        "E0301",
        `mismatched operand types for \`${s.op}\`: \`${typeStr(tt)}\` and \`${typeStr(value.type)}\``,
        s.span,
        "both operands must have the same type",
      );
      return null;
    }
    const numeric = isNumeric(tt);
    const valid =
      op === "+" ? numeric || tt.k === "str" : op === "-" || op === "*" || op === "/" || op === "%" ? numeric : isIntLike(tt);
    // `a += b` on a type with the operator's trait (`Add`, ..) is `a = a + b`
    if (!valid && hasOperator(cx, tt, op)) return { kind: "Assign", span: s.span, target, op, value };
    if (!valid && (tt.k === "struct" || tt.k === "enum" || tt.k === "param") && ["+", "-", "*", "/", "%"].includes(op)) {
      const trait = { "+": "Add", "-": "Sub", "*": "Mul", "/": "Div", "%": "Rem" }[op as "+"];
      cx.error("E0602", `\`${typeStr(tt)}\` does not implement \`${trait}\`, needed by \`${s.op}\``, s.span);
      return null;
    }
    if (!valid) {
      cx.error("E0301", `operator \`${s.op}\` cannot be applied to \`${typeStr(tt)}\``, s.span);
      return null;
    }
    return { kind: "Assign", span: s.span, target, op, value };
  },

  ExprStmt(cx, s) {
    const expr = cx.checkExpr(s.expr, null, true);
    return { kind: "Expr", span: s.span, expr };
  },

  Defer(cx, s) {
    const expr = cx.checkExpr(s.expr, null, true);
    const jump = findJump(s.expr);
    if (jump !== null) {
      cx.error("E0307", `\`${jump}\` cannot leave a \`defer\``, s.expr.span);
    }
    return { kind: "Defer", span: s.span, expr };
  },

  Assert(cx, s) {
    const cond = cx.expect(s.cond, BOOL);
    const message = s.message ? cx.expect(s.message, STR) : null;
    const text = s.cond.span.file.text.slice(s.cond.span.start, s.cond.span.end);
    return { kind: "Assert", span: s.span, cond, message, text };
  },
};

/**
 * A deferred expression runs while its scope is being left, so it must not jump out itself.
 * Finds a `return`/`break`/`continue` that would do so (loops inside the defer may be left).
 */
function findJump(e: A.Expr, inLoop = false): string | null {
  const sub = (x: A.Expr | null, loop = inLoop): string | null => (x ? findJump(x, loop) : null);
  const block = (b: A.Block, loop = inLoop): string | null => {
    for (const st of b.stmts) {
      let r: string | null = null;
      switch (st.kind) {
        case "Let":
          r = sub(st.init, loop) ?? (st.else ? block(st.else, loop) : null);
          break;
        case "Assign":
          r = sub(st.target, loop) ?? sub(st.value, loop);
          break;
        case "ExprStmt":
        case "Defer":
          r = sub(st.expr, loop);
          break;
        case "Assert":
          r = sub(st.cond, loop) ?? sub(st.message, loop);
          break;
      }
      if (r) return r;
    }
    return null;
  };
  switch (e.kind) {
    case "Return":
      return "return";
    case "Break":
      return inLoop ? sub(e.value) : "break";
    case "Continue":
      return inLoop ? null : "continue";
    case "Raise":
      return "raise";
    case "Question":
      return "?";
    case "Block":
      return block(e);
    case "If":
      return sub(e.cond) ?? block(e.then) ?? sub(e.else);
    case "Match":
      return sub(e.scrut) ?? e.arms.map((a) => sub(a.guard) ?? sub(a.body)).find((x) => x) ?? null;
    case "While":
      return sub(e.cond) ?? block(e.body, true);
    case "Loop":
      return block(e.body, true);
    case "For":
      return sub(e.iter) ?? block(e.body, true);
    case "Call":
      if (e.callee.kind === "Name" && e.callee.name === "assume") return "assume";
      return sub(e.callee) ?? e.args.map((a) => sub(a)).find((x) => x) ?? null;
    case "Field":
    case "TupleIndex":
      return sub(e.obj);
    case "Unary":
    case "Ref":
      return sub(e.operand);
    case "Binary":
      return sub(e.lhs) ?? sub(e.rhs);
    case "Tuple":
    case "List":
      return e.elems.map((a) => sub(a)).find((x) => x) ?? null;
    case "StructLit":
      return e.fields.map((f) => sub(f.value)).find((x) => x) ?? sub(e.base);
    case "StrLit":
      return e.parts.map((p) => (typeof p === "string" ? null : sub(p))).find((x) => x) ?? null;
    default:
      return null;
  }
}

export { UNIT };
