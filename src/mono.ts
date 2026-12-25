// Monomorphisation: the typed body of a generic function, copied with its type parameters
// replaced by the type arguments of one instance.
//
// The checker types a generic function once, with `param` types. The emitter asks for an
// instance per distinct list of type arguments (`CGen.fnName`), and this module produces the
// instance's tree: every type is substituted, every local variable is copied (so instances do
// not share `LocalVar` objects), and the type arguments of calls inside the body become
// concrete, which is how instances of the functions it calls get requested in turn.
// After this stage no `param` type exists; the emitter never substitutes.

import type { TExpr, TStmt, TPat, TArg, TArm, LocalVar, FieldInitT } from "./tast.ts";
import type { Type, FnInfo, Subst } from "./types.ts";
import { makeSubst, substType, prune } from "./types.ts";
import { flattenErrs } from "./errsets.ts";

export interface FnBody {
  ret: Type;
  selfLocal: LocalVar | null;
  paramLocals: LocalVar[];
  body: TExpr;
}

/** The body of `fn` for the given type arguments (`fn.generics` order). */
export function instantiate(fn: FnInfo, typeArgs: Type[]): FnBody {
  if (fn.body === null) throw new Error(`function ${fn.name} has no checked body`);
  if (fn.generics.length === 0) {
    return { ret: fn.ret, selfLocal: fn.selfLocal, paramLocals: fn.paramLocals, body: fn.body };
  }
  const m = new Mono(makeSubst(fn.generics, typeArgs));
  return {
    ret: m.type(fn.ret),
    selfLocal: fn.selfLocal ? m.local(fn.selfLocal) : null,
    paramLocals: fn.paramLocals.map((l) => m.local(l)),
    body: m.expr(fn.body),
  };
}

/** The error set of a fallible operand, once its types are concrete. */
function operandErrs(e: TExpr): Type[] {
  if (e.kind === "Call") return flattenErrs(e.fn.errors.map((t) => substType(t, makeSubst(e.fn.generics, e.typeArgs))));
  if (e.kind === "IfaceCall") return e.method.errors;
  if (e.kind === "CallValue") {
    const t = prune(e.callee.type);
    return t.k === "fn" ? flattenErrs(t.errs) : [];
  }
  return [];
}

class Mono {
  private subst: Subst;
  private locals = new Map<LocalVar, LocalVar>();

  constructor(subst: Subst) {
    this.subst = subst;
  }

  type(t: Type): Type {
    return substType(t, this.subst);
  }

  local(l: LocalVar): LocalVar {
    let c = this.locals.get(l);
    if (!c) {
      c = { ...l, type: this.type(l.type) };
      this.locals.set(l, c);
    }
    return c;
  }

  private args(args: TArg[]): TArg[] {
    return args.map((a) => ({ mode: a.mode, expr: this.expr(a.expr) }));
  }

  private inits(inits: FieldInitT[]): FieldInitT[] {
    return inits.map((i) => ({ field: i.field, value: this.expr(i.value) }));
  }

  private opt(e: TExpr | null): TExpr | null {
    return e === null ? null : this.expr(e);
  }

  expr(e: TExpr): TExpr {
    const type = this.type(e.type);
    switch (e.kind) {
      case "IntLit":
      case "FloatLit":
      case "BoolLit":
      case "CharLit":
      case "StrLit":
      case "Unit":
      case "Const":
      case "Default":
      case "Continue":
      case "Error":
        return { ...e, type };
      case "Interp":
        return { ...e, type, parts: e.parts.map((p) => (typeof p === "string" ? p : this.expr(p))) };
      case "Local":
        return { ...e, type, local: this.local(e.local) };
      case "Unary":
      case "Conv":
        return { ...e, type, operand: this.expr(e.operand) };
      case "Binary":
      case "Logical":
        return { ...e, type, lhs: this.expr(e.lhs), rhs: this.expr(e.rhs) };
      case "Call":
      case "Builtin":
        return { ...e, type, typeArgs: e.typeArgs.map((t) => this.type(t)), args: this.args(e.args) };
      case "Tuple":
      case "ListLit":
        return { ...e, type, elems: e.elems.map((x) => this.expr(x)) };
      case "TupleField":
      case "Field":
      case "Deref":
        return { ...e, type, obj: this.expr(e.obj) };
      case "Index":
        return { ...e, type, obj: this.expr(e.obj), index: this.expr(e.index) };
      case "StructLit":
        return { ...e, type, inits: this.inits(e.inits), base: this.opt(e.base) };
      case "Variant":
        return { ...e, type, inits: this.inits(e.inits) };
      case "Block":
        return { ...e, type, stmts: e.stmts.map((s) => this.stmt(s)), tail: this.opt(e.tail) };
      case "If":
        return { ...e, type, cond: this.expr(e.cond), then: this.expr(e.then), else: this.opt(e.else) };
      case "IfLet":
        return { ...e, type, pat: this.pat(e.pat), scrut: this.expr(e.scrut), then: this.expr(e.then), else: this.opt(e.else) };
      case "Match":
        return { ...e, type, scrut: this.expr(e.scrut), arms: e.arms.map((a) => this.arm(a)) };
      case "While":
        return { ...e, type, cond: this.expr(e.cond), body: this.expr(e.body) };
      case "WhileLet":
        return { ...e, type, pat: this.pat(e.pat), scrut: this.expr(e.scrut), body: this.expr(e.body) };
      case "Loop":
        return { ...e, type, body: this.expr(e.body) };
      case "ForRange":
        return { ...e, type, local: this.local(e.local), lo: this.expr(e.lo), hi: this.expr(e.hi), body: this.expr(e.body) };
      case "ForEach":
        return { ...e, type, pat: this.pat(e.pat), iter: this.expr(e.iter), body: this.expr(e.body) };
      case "Break":
      case "Return":
        return { ...e, type, value: this.opt(e.value) };
      case "NeverTo":
        return { ...e, type, inner: this.expr(e.inner) };
      case "FnRef":
        return { ...e, type, typeArgs: e.typeArgs.map((t) => this.type(t)) };
      case "CallValue":
        return { ...e, type, callee: this.expr(e.callee), args: this.args(e.args) };
      case "Closure":
        return {
          ...e,
          type,
          params: e.params.map((l) => this.local(l)),
          body: this.expr(e.body),
          ret: this.type(e.ret),
          captures: e.captures.map((c) => ({ local: this.local(c.local), mutated: c.mutated })),
        };
      case "Raise":
        return { ...e, type, value: this.expr(e.value) };
      case "Question": {
        const operand = this.expr(e.operand);
        // `?` on a call that cannot fail in this instance (its error parameter is `Never`)
        if (e.mode === "fallible" && operandErrs(operand).length === 0) return operand;
        return { ...e, type, operand };
      }
      case "Try":
        return { ...e, type, operand: this.expr(e.operand) };
      case "Catch": {
        const operand = this.expr(e.operand);
        if (operandErrs(operand).length === 0) {
          // nothing to catch in this instance: just the value (discarded if the `catch` is)
          if (type.k !== "unit" || operand.type.k === "unit") return operand;
          return { kind: "Block", stmts: [{ kind: "Expr", expr: operand, span: e.span }], tail: null, type, span: e.span };
        }
        return {
          ...e,
          type,
          operand,
          arms: e.arms.map((a) => ({
            errType: a.errType === null ? null : this.type(a.errType),
            pat: this.pat(a.pat),
            guard: this.opt(a.guard),
            body: this.expr(a.body),
            span: a.span,
          })),
        };
      }
      case "IfaceCall":
        return { ...e, type, args: this.args(e.args) };
      case "With":
        return {
          ...e,
          type,
          bindings: e.bindings.map((b) => ({ ...b, handler: this.expr(b.handler), local: b.local ? this.local(b.local) : null })),
          body: this.expr(e.body),
        };
    }
  }

  private arm(a: TArm): TArm {
    return { pat: this.pat(a.pat), guard: this.opt(a.guard), body: this.expr(a.body), span: a.span };
  }

  private stmt(s: TStmt): TStmt {
    switch (s.kind) {
      case "Let":
        return { ...s, pat: this.pat(s.pat), init: this.expr(s.init), else: this.opt(s.else) };
      case "Assign":
        return { ...s, target: this.expr(s.target), value: this.expr(s.value) };
      case "Expr":
      case "Defer":
        return { ...s, expr: this.expr(s.expr) };
      case "Assert":
        return { ...s, cond: this.expr(s.cond), message: this.opt(s.message) };
    }
  }

  private pat(p: TPat): TPat {
    const type = this.type(p.type);
    switch (p.kind) {
      case "Wild":
      case "Lit":
      case "Range":
        return { ...p, type };
      case "Bind":
        return { ...p, type, local: this.local(p.local) };
      case "Variant":
      case "Struct":
        return { ...p, type, fields: p.fields.map((x) => this.pat(x)) };
      case "Tuple":
        return { ...p, type, elems: p.elems.map((x) => this.pat(x)) };
      case "Or":
        return { ...p, type, alts: p.alts.map((x) => this.pat(x)) };
    }
  }
}
