// `prop` items (SPEC.md §11): parameter types and ranges, `assume`, and which types can be
// generated at all. The C side is emit_prop.ts.

import type { Label, Span } from "./diag.ts";
import type * as A from "./ast.ts";
import { addDeriving, showHint } from "./suggest.ts";
import type { Checker, BodyCx } from "./check.ts";
import { resolveType } from "./check_types.ts";
import { checkEscapes } from "./check_closure.ts";
import { checkOwnership } from "./own.ts";
import type { TExpr } from "./tast.ts";
import type { Type, TestInfo, InterfaceInfo, PropParam, EnumType, StructType, VariantInfo } from "./types.ts";
import { prune, typeStr, hasTrait, fieldTypeIn, BOOL, UNIT, NEVER } from "./types.ts";
import { typeKey } from "./emit_types.ts";
import type { BuiltinDef } from "./builtins.ts";

// ---------------------------------------------------------------- the item

/** Checks one `prop`: parameter types, ranges and body. Fills `t.prop.params` and `t.body`. */
export function checkProp(cx: Checker, t: TestInfo, ast: Extract<A.Item, { kind: "Prop" }>, caps: InterfaceInfo[]): void {
  const body: BodyCx = { fn: null, test: t, ret: UNIT, loops: [], selfType: null, caps: new Set(caps), anyError: true };
  cx.body = body;
  const errorsBefore = cx.diags.errorCount();
  cx.scoped(() => {
    // ranges first: they cannot mention the parameters
    const params: Omit<PropParam, "local">[] = [];
    for (const p of ast.params) {
      const type = resolveType(cx, p.type);
      const bad = prune(type).k === "error" ? null : whyNotArbitrary(type);
      if (bad !== null) {
        cx.error("E0701", `property parameter \`${p.name.name}\` cannot be generated: ${bad.why}`, p.type.span, bad.help);
      } else if (prune(type).k !== "error" && !hasTrait(type, "Show")) {
        cx.error(
          "E0602",
          `\`${typeStr(type)}\` does not implement \`Show\`, needed to print a counterexample`,
          p.type.span,
          showHint(type),
        );
      }
      params.push({ type, range: p.range === null ? null : checkRange(cx, type, p.range) });
    }
    cx.finishInference();
    if (cx.diags.errorCount() === errorsBefore) {
      for (const p of params) {
        if (p.range === null) continue;
        checkOwnership(cx.diags, p.range.lo, []);
        checkOwnership(cx.diags, p.range.hi, []);
      }
    }
    const seen = new Set<string>();
    const full: PropParam[] = ast.params.map((p, i) => {
      if (seen.has(p.name.name)) cx.error("E0202", `parameter \`${p.name.name}\` is declared more than once`, p.name.span);
      seen.add(p.name.name);
      const local = cx.newLocal(p.name.name, params[i]!.type, false, "let", p.name.span);
      cx.declare(local);
      return { ...params[i]!, local };
    });
    t.prop!.params = full;
    if (cx.diags.errorCount() !== errorsBefore) return;
    body.inProp = true;
    t.body = cx.checkBody(ast.body, UNIT);
    checkEscapes(cx, t.body);
  });
  cx.body = null;
}

function checkRange(cx: Checker, type: Type, range: A.Expr): PropParam["range"] {
  const t = prune(type);
  if (t.k !== "int") {
    if (t.k !== "error") cx.error("E0701", `only an integer parameter can have a range, not \`${typeStr(t)}\``, range.span);
    return null;
  }
  if (range.kind !== "Range") {
    cx.error("E0701", "expected a range `a..b` or `a..=b` after `in`", range.span);
    return null;
  }
  return { lo: cx.expect(range.lo, type), hi: cx.expect(range.hi, type), inclusive: range.inclusive, span: range.span };
}

// ---------------------------------------------------------------- assume

const DISCARD: BuiltinDef = {
  id: "__discard",
  name: "__discard",
  self: null,
  params: [],
  ret: UNIT,
  effect: "effect",
  atoms: false,
  hidden: true,
  c: () => "ic_pt_discard()",
};

/** `assume(c)` is `if !c { <discard the case>; return }` in the body of the property. */
export function checkAssume(cx: Checker, args: A.Expr[], span: Span): TExpr {
  if (args.length !== 1) {
    cx.error("E0306", `\`assume\` takes 1 argument, not ${args.length}`, span);
    return cx.errorExpr(span);
  }
  const cond = cx.expect(args[0]!, BOOL);
  if (!cx.body?.inProp) {
    cx.error("E0701", "`assume` can only be used directly in the body of a `prop`", span, "not in a closure or a helper function");
    return cx.errorExpr(span);
  }
  const discard: TExpr = { kind: "Builtin", def: DISCARD, typeArgs: [], args: [], text: "", type: UNIT, span };
  const leave: TExpr = { kind: "Return", value: null, type: NEVER, span };
  return {
    kind: "If",
    cond: { kind: "Unary", op: "!", operand: cond, type: BOOL, span },
    then: { kind: "Block", stmts: [{ kind: "Expr", span, expr: discard }], tail: leave, type: NEVER, span },
    else: null,
    type: UNIT,
    span,
  };
}

// ---------------------------------------------------------------- Arbitrary

type Nominal = StructType | EnumType;

/** Past this nesting of type arguments something is instantiating without end (E0331 reports that). */
const MAX_TYPE_DEPTH = 48;

/** The types a generator for `t` calls generators for. */
function parts(t: Type): Type[] {
  const p = prune(t);
  if (p.k === "tuple") return p.elems;
  if (p.k === "app") return p.args;
  if (p.k === "struct") return p.decl.fields.map((f) => fieldTypeIn(p, f));
  if (p.k === "enum") return p.decl.variants.flatMap((v) => v.fields.map((f) => fieldTypeIn(p, f)));
  return [];
}

/** Is `t` nested more than `left` type arguments deep? */
function deeper(t: Type, left: number): boolean {
  const p = prune(t);
  const args = p.k === "tuple" ? p.elems : p.k === "app" || p.k === "struct" || p.k === "enum" ? p.args : [];
  return args.length > 0 && (left === 0 || args.some((a) => deeper(a, left - 1)));
}

/** Every type a generator for the roots would need; null if there is no end to them. */
function reachable(roots: Type[]): Map<string, Type> | null {
  const all = new Map<string, Type>();
  const work = [...roots];
  while (work.length > 0) {
    const t = prune(work.pop()!);
    if (deeper(t, MAX_TYPE_DEPTH)) return null;
    const key = typeKey(t);
    if (all.has(key)) continue;
    all.set(key, t);
    work.push(...parts(t));
  }
  return all;
}

/** The least nesting depth of a value of each reachable type; Infinity: it has no finite value. */
function ranks(all: Map<string, Type>): (t: Type) => number {
  const rank = new Map<string, number>();
  const of = (t: Type): number => {
    const p = prune(t);
    return p.k === "tuple" || p.k === "app" || p.k === "struct" || p.k === "enum" ? rank.get(typeKey(p)) ?? Infinity : 0;
  };
  const max = (ts: Type[]): number => ts.reduce((m, t) => Math.max(m, of(t)), 0);
  for (let changed = true; changed; ) {
    changed = false;
    for (const [key, t] of all) {
      let r: number;
      if (t.k === "tuple") r = max(t.elems);
      // a collection can be empty; a box needs its contents
      else if (t.k === "app") r = t.name === "Box" ? of(t.args[0]!) : 0;
      else if (t.k === "struct") r = 1 + max(parts(t));
      else if (t.k === "enum") r = Math.min(Infinity, ...t.decl.variants.map((v) => 1 + max(v.fields.map((f) => fieldTypeIn(t, f)))));
      else continue;
      if (r < (rank.get(key) ?? Infinity)) {
        rank.set(key, r);
        changed = true;
      }
    }
  }
  return of;
}

export function isRecursive(t: Nominal): boolean {
  return reachable(parts(t))?.has(typeKey(t)) ?? false;
}

/**
 * The variants of an enum in the order a generator numbers them: choice 0 is what a failing
 * case shrinks toward, and generating choice 0 everywhere must terminate. Variants that do not
 * contain the type itself come first, in declaration order; then the recursive ones, the least
 * deeply nested first.
 */
export function variantOrder(t: EnumType): VariantInfo[] {
  const key = typeKey(t);
  // only types that passed `whyNotArbitrary` are generated: they are finite
  const rank = ranks(reachable([t])!);
  const weigh = (v: VariantInfo): [number, number] => {
    const fields = v.fields.map((f) => fieldTypeIn(t, f));
    if (!reachable(fields)!.has(key)) return [0, 0];
    return [1, fields.reduce((m, f) => Math.max(m, rank(f)), 0)];
  };
  return t.decl.variants
    .map((v) => ({ v, w: weigh(v) }))
    .sort((a, b) => a.w[0] - b.w[0] || a.w[1] - b.w[1] || a.v.index - b.v.index)
    .map((x) => x.v);
}

/** Why values of `type` cannot be generated; null if they can. */
export function whyNotArbitrary(type: Type): { why: string; help: Label } | null {
  if (!hasTrait(type, "Arbitrary")) {
    const t = prune(type);
    return {
      why: `\`${typeStr(t)}\` does not implement \`Arbitrary\``,
      help: t.k === "struct" || t.k === "enum" ? { label: "add `deriving Arbitrary`", fix: addDeriving(t.decl, "Arbitrary") } : "there is no generator for this type",
    };
  }
  const all = reachable([type]);
  if (all === null) return null; // E0331, from the pass over instances
  const rank = ranks(all);
  for (const t of all.values()) {
    if (!hasTrait(t, "Arbitrary")) {
      return { why: `it contains \`${typeStr(t)}\`, which does not implement \`Arbitrary\``, help: "" };
    }
    if (rank(t) === Infinity) {
      return { why: `\`${typeStr(t)}\` has no finite value`, help: "every value of it contains another one" };
    }
  }
  return null;
}
