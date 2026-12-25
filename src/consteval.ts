// Compile-time evaluation of `const` initialisers (SPEC.md §4): literals, operators,
// conversions and other constants.

import { f32FromBigInt } from "./f32.ts";
import type { Span } from "./diag.ts";
import type { Checker } from "./check.ts";
import { resolveType } from "./check_types.ts";
import type { TExpr } from "./tast.ts";
import type { ConstInfo, ConstValue, Type, IntType } from "./types.ts";
import { prune, intMin, intMax, ERROR, typeStr } from "./types.ts";

class ConstError extends Error {
  span: Span;
  code: string;
  constructor(code: string, message: string, span: Span) {
    super(message);
    this.code = code;
    this.span = span;
  }
}

/** Type-checks and evaluates a constant (once); reports cycles. */
export function evalConst(cx: Checker, c: ConstInfo): void {
  if (c.state === "done") return;
  if (c.state === "busy") {
    cx.error("E0301", `constant \`${c.name}\` depends on itself`, c.span);
    return;
  }
  c.state = "busy";
  // a constant is checked outside any function body and scope
  const savedBody = cx.body;
  const savedScope = cx.scope;
  cx.body = null;
  cx.scope = null;
  cx.pushScope();
  try {
    // a constant is checked in its own module, whoever asks for its value first
    cx.inModule(c.module, () => {
      const mark = cx.inferenceMark();
      let te: TExpr;
      if (c.ast.type) {
        c.type = resolveType(cx, c.ast.type);
        te = cx.expect(c.ast.value, c.type);
      } else {
        te = cx.checkExpr(c.ast.value, null);
        cx.finishInference(mark);
        c.type = prune(te.type);
      }
      cx.finishInference(mark);
      if (prune(te.type).k !== "error" && prune(c.type).k !== "error") {
        try {
          c.value = evalExpr(cx, te);
        } catch (e) {
          if (!(e instanceof ConstError)) throw e;
          cx.error(e.code, e.message, e.span, e.code === "E0301" ? "a constant is built from literals, operators and other constants; for anything else write a function" : "");
          c.type = ERROR;
        }
      } else {
        c.type = ERROR;
      }
    });
  } finally {
    cx.popScope();
    cx.body = savedBody;
    cx.scope = savedScope;
    c.state = "done";
  }
}

function wrapTo(t: IntType, v: bigint): bigint {
  return t.signed ? BigInt.asIntN(t.bits, v) : BigInt.asUintN(t.bits, v);
}

function fits(t: IntType, v: bigint): boolean {
  return v >= intMin(t) && v <= intMax(t);
}

function checked(t: Type, v: bigint, span: Span): ConstValue {
  if (t.k === "int" && !fits(t, v)) {
    throw new ConstError("E0311", `constant expression overflows \`${t.name}\` (value ${v})`, span);
  }
  return { k: "int", v };
}

function compare(a: ConstValue, b: ConstValue): number {
  if (a.k === "str" && b.k === "str") {
    const x = Buffer.from(a.v, "utf8");
    const y = Buffer.from(b.v, "utf8");
    return Buffer.compare(x, y);
  }
  if (a.k === "unit" || b.k === "unit") return 0;
  const x = (a as { v: bigint | number | boolean }).v;
  const y = (b as { v: bigint | number | boolean }).v;
  if (typeof x === "number" && typeof y === "number" && (Number.isNaN(x) || Number.isNaN(y))) return NaN;
  return x < y ? -1 : x > y ? 1 : 0;
}

function roundTo(t: Type, v: number): number {
  return t.k === "float" && t.bits === 32 ? Math.fround(v) : v;
}

export function evalExpr(cx: Checker, e: TExpr): ConstValue {
  const t = prune(e.type);
  const notConst = (): never => {
    throw new ConstError("E0301", "this is not a compile-time constant expression", e.span);
  };
  switch (e.kind) {
    case "IntLit":
      return { k: "int", v: e.value };
    case "FloatLit":
      return { k: "float", v: t.k === "float" && t.bits === 32 ? e.value32 : e.value };
    case "BoolLit":
      return { k: "bool", v: e.value };
    case "CharLit":
      return { k: "char", v: e.value };
    case "StrLit":
      return { k: "str", v: e.value };
    case "Unit":
      return { k: "unit" };
    case "Const": {
      evalConst(cx, e.decl);
      if (e.decl.value === null) throw new ConstError("E0301", `constant \`${e.decl.name}\` has no value`, e.span);
      return e.decl.value;
    }
    case "Logical": {
      const l = evalExpr(cx, e.lhs) as { k: "bool"; v: boolean };
      if (e.op === "&&" ? !l.v : l.v) return l;
      return evalExpr(cx, e.rhs);
    }
    case "Unary": {
      const v = evalExpr(cx, e.operand);
      if (e.op === "!" && v.k === "bool") return { k: "bool", v: !v.v };
      if (e.op === "-" && v.k === "int") return checked(t, -v.v, e.span);
      if (e.op === "-" && v.k === "float") return { k: "float", v: -v.v };
      if (e.op === "~" && v.k === "int" && t.k === "int") return { k: "int", v: wrapTo(t, ~v.v) };
      return notConst();
    }
    case "Binary": {
      const a = evalExpr(cx, e.lhs);
      const b = evalExpr(cx, e.rhs);
      switch (e.op) {
        case "==":
          return { k: "bool", v: compare(a, b) === 0 };
        case "!=":
          return { k: "bool", v: compare(a, b) !== 0 };
        case "<":
          return { k: "bool", v: compare(a, b) < 0 };
        case "<=":
          return { k: "bool", v: compare(a, b) <= 0 };
        case ">":
          return { k: "bool", v: compare(a, b) > 0 };
        case ">=":
          return { k: "bool", v: compare(a, b) >= 0 };
      }
      if (a.k === "str" && b.k === "str" && e.op === "+") return { k: "str", v: a.v + b.v };
      if (a.k === "float" && b.k === "float") {
        switch (e.op) {
          case "+":
            return { k: "float", v: roundTo(t, a.v + b.v) };
          case "-":
            return { k: "float", v: roundTo(t, a.v - b.v) };
          case "*":
            return { k: "float", v: roundTo(t, a.v * b.v) };
          case "/":
            return { k: "float", v: roundTo(t, a.v / b.v) };
          case "%":
            return { k: "float", v: roundTo(t, a.v % b.v) };
        }
        return notConst();
      }
      if (a.k === "int" && b.k === "int" && t.k === "int") {
        const zero = (): never => {
          throw new ConstError("E0311", "division by zero in a constant expression", e.span);
        };
        switch (e.op) {
          case "+":
            return checked(t, a.v + b.v, e.span);
          case "-":
            return checked(t, a.v - b.v, e.span);
          case "*":
            return checked(t, a.v * b.v, e.span);
          case "/":
            if (b.v === 0n) zero();
            return checked(t, a.v / b.v, e.span);
          case "%":
            if (b.v === 0n) zero();
            return checked(t, a.v % b.v, e.span);
          case "+%":
            return { k: "int", v: wrapTo(t, a.v + b.v) };
          case "-%":
            return { k: "int", v: wrapTo(t, a.v - b.v) };
          case "*%":
            return { k: "int", v: wrapTo(t, a.v * b.v) };
          case "&":
            return { k: "int", v: a.v & b.v };
          case "|":
            return { k: "int", v: a.v | b.v };
          case "^":
            return { k: "int", v: a.v ^ b.v };
          case "<<":
          case ">>":
            if (b.v < 0n || b.v >= BigInt(t.bits)) {
              throw new ConstError("E0311", `shift count ${b.v} is out of range for \`${t.name}\``, e.span);
            }
            return { k: "int", v: e.op === "<<" ? wrapTo(t, a.v << b.v) : a.v >> b.v };
        }
      }
      return notConst();
    }
    case "Conv": {
      const v = evalExpr(cx, e.operand);
      if (t.k === "int") {
        if (v.k === "int" || v.k === "char") {
          const n = v.k === "char" ? BigInt(v.v) : v.v;
          if (e.mode === "wrap") return { k: "int", v: wrapTo(t, n) };
          if (e.mode === "sat") return { k: "int", v: n < intMin(t) ? intMin(t) : n > intMax(t) ? intMax(t) : n };
          return checked(t, n, e.span);
        }
        if (v.k === "float" && e.mode === "sat") {
          if (Number.isNaN(v.v)) return { k: "int", v: 0n };
          if (v.v === Infinity) return { k: "int", v: intMax(t) };
          if (v.v === -Infinity) return { k: "int", v: intMin(t) };
          const n = BigInt(Math.trunc(v.v));
          return { k: "int", v: n < intMin(t) ? intMin(t) : n > intMax(t) ? intMax(t) : n };
        }
      }
      if (t.k === "float") {
        if (v.k === "int") return { k: "float", v: t.bits === 32 ? f32FromBigInt(v.v) : Number(v.v) };
        if (v.k === "float") return { k: "float", v: roundTo(t, v.v) };
      }
      if (t.k === "char" && v.k === "int") return { k: "char", v: Number(v.v) };
      return notConst();
    }
    case "Error":
      throw new ConstError("E0301", `constant of type \`${typeStr(t)}\` could not be evaluated`, e.span);
    default:
      return notConst();
  }
}
