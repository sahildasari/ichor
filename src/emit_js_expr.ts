// The JavaScript backend: expressions, places and patterns. See emit_js.ts.
//
// `emitExpr(f, e)` writes the statements that `e` needs and returns an expression for its value,
// to be used once and at once: `operandsOf` stores it first if something else comes in between.
// A failed call returns an `$Err`, which only the nodes that take a fallible operand ever see.

import { ice } from "./diag.ts";
import type { BinOp } from "./ast.ts";
import type { TExpr, TArg, TPat, TTask, Capture, FieldInitT, LocalVar } from "./tast.ts";
import { isPlace } from "./tast.ts";
import type { Type, IntType, FieldInfo, ConstValue, VariantInfo } from "./types.ts";
import { prune, isCopy, hasTrait, typeStr, intMin, intMax } from "./types.ts";
import { flattenErrs } from "./errsets.ts";
import { typeKey } from "./emit_types.ts";
import { errsOfFn, show, eq, cmp, defaultOf, cloneFn } from "./emit_js_data.ts";
import { emitBuiltin } from "./emit_js_builtins.ts";
import type { Dest, Place } from "./emit_js.ts";
import { Fn, RETURN, callsOut, emitStmt, isAtom, isDirect, isNever, isUnit, jsStr, operandsOf } from "./emit_js.ts";

type Of<K extends TExpr["kind"]> = Extract<TExpr, { kind: K }>;

// ---------------------------------------------------------------- numbers

export function jsInt(v: bigint): string {
  const s = v >= -9007199254740991n && v <= 9007199254740991n ? String(v) : `${v}n`;
  return v < 0n ? `(${s})` : s;
}
export const jsMin = (t: IntType): string => jsInt(intMin(t));
export const jsMax = (t: IntType): string => jsInt(intMax(t));

export function jsFloat(v: number): string {
  if (Number.isNaN(v)) return "NaN";
  if (Object.is(v, -0)) return "(-0)";
  return v < 0 ? `(${v})` : String(v);
}

function jsConst(v: ConstValue, t: Type): string {
  switch (v.k) {
    case "int":
      return jsInt(v.v);
    case "float": {
      const p = prune(t);
      return jsFloat(p.k === "float" && p.bits === 32 ? Math.fround(v.v) : v.v);
    }
    case "bool":
    case "char":
      return String(v.v);
    case "str":
      return jsStr(v.v);
    case "unit":
      return "undefined";
  }
}

// ---------------------------------------------------------------- operators

const TRAIT_OF: Record<string, string> = { "+": "Add", "-": "Sub", "*": "Mul", "/": "Div", "%": "Rem", neg: "Neg" };

function operatorCall(f: Fn, op: string, t: Type, args: string[], loc: string): string {
  const name = TRAIT_OF[op]!;
  const trait = f.g.program.prelude?.traits.get(name) ?? ice(`no trait ${name}`);
  const fn = trait.methods.get(name.toLowerCase()) ?? ice(`no method in ${name}`);
  const js = f.g.fnName(fn, [t]);
  f.g.edge(f.node, js);
  return `${f.g.callOf(js)}${js}(${[...args, ...f.g.extraArgs(fn, [t], loc, f.evidence)].join(", ")}))`;
}

export function binary(f: Fn, op: Exclude<BinOp, "&&" | "||">, t0: Type, a: string, b: string, span: TExpr["span"]): string {
  const t = prune(t0);
  switch (op) {
    case "==":
      return eq(f.g, t, a, b);
    case "!=":
      return `(!${eq(f.g, t, a, b)})`.replace(/^\(!\((.*) === (.*)\)\)$/, (all, x: string, y: string) => (x.includes(" === ") || y.includes(" === ") ? all : `(${x} !== ${y})`));
    case "<":
    case "<=":
    case ">":
    case ">=":
      if (["int", "float", "bool", "char", "str"].includes(t.k)) return `(${a} ${op} ${b})`;
      return `(${cmp(f.g, t, a, b)} ${op} 0)`;
  }
  const loc = f.loc(span);
  if (t.k === "str") return `(${a} + ${b})`;
  if (t.k === "float") return t.bits === 32 ? `Math.fround(${a} ${op} ${b})` : `(${a} ${op} ${b})`;
  if (t.k === "bool") return op === "&" ? `(${a} && ${b})` : op === "|" ? `(${a} || ${b})` : `(${a} !== ${b})`;
  if (t.k !== "int") return operatorCall(f, op, t, [a, b], loc);
  const wide = t.bits === 64;
  const how = `${t.bits}, ${t.signed}`;
  switch (op) {
    case "+":
    case "-":
    case "*": {
      if (!wide) return `$small(${a} ${op} ${b}, ${jsMin(t)}, ${jsMax(t)}, ${loc})`;
      return `$${{ "+": "add", "-": "sub", "*": "mul" }[op]}_${t.name}(${a}, ${b}, ${loc})`;
    }
    case "/":
      return `$div(${a}, ${b}, ${jsMax(t)}, ${loc})`;
    case "%":
      return `$rem(${a}, ${b}, ${loc})`;
    case "+%":
    case "-%":
      if (t.bits === 32) return t.signed ? `((${a} ${op[0]} ${b}) | 0)` : `((${a} ${op[0]} ${b}) >>> 0)`;
      return `$w${op === "+%" ? "add" : "sub"}(${a}, ${b}, ${how})`;
    case "*%":
      if (t.bits === 32) return t.signed ? `Math.imul(${a}, ${b})` : `(Math.imul(${a}, ${b}) >>> 0)`;
      return `$wmul(${a}, ${b}, ${how})`;
    case "&":
    case "|":
    case "^":
      if (wide) return `$${{ "&": "and", "|": "or", "^": "xor" }[op]}(${a}, ${b})`;
      return t.bits === 32 && !t.signed ? `((${a} ${op} ${b}) >>> 0)` : `(${a} ${op} ${b})`;
    case "<<":
      return `$shl(${a}, ${b}, ${how}, ${loc})`;
    case ">>":
      return `$shr(${a}, ${b}, ${t.bits}, ${loc})`;
  }
}

function conversion(e: Of<"Conv">, a: string): string {
  const to = prune(e.type);
  const from = prune(e.operand.type);
  if (to.k === "int") {
    if (e.mode === "sat") {
      if (from.k === "float") return `$sat_f(${a}, ${jsMin(to)}, ${jsMax(to)})`;
      return `$min($max(${a}, ${jsMin(to)}), ${jsMax(to)})`;
    }
    if (e.mode === "wrap") return `$wrap(${a}, ${to.bits}, ${to.signed})`;
    return from.k === "bool" ? `(+${a})` : a;
  }
  if (to.k === "float" && from.k !== "float") return to.bits === 32 ? `$f32(${a})` : `Number(${a})`;
  if (to.k === "float" && to.bits === 32) return `Math.fround(${a})`;
  return a;
}

// ---------------------------------------------------------------- places

const fieldKey = (name: string): string => `_${name}`;

/** A place for a value that has no other: a stored rvalue, or something only read. */
export function valuePlace(v: string): Place {
  return { get: v, set: () => ice("a write to a value that is not a place"), ref: () => v };
}

/** The place of a part of `p`, whose type is `t`; `make` builds a new whole from a new part. */
function partOf(p: Place, t: Type, access: string, key: string, make: (whole: string, v: string) => string): Place {
  const get = `${p.get}${access}`;
  if (!isCopy(t)) return { get, set: (v) => `${get} = ${v}`, ref: () => `new $Ref(${p.get}, ${key})` };
  // a Copy value never changes: the whole is replaced
  const set = (v: string): string => p.set(make(p.get, v));
  return { get, set, ref: () => `{ get v() { return ${get}; }, set v(x) { ${set("x")}; } }` };
}

function fieldPlace(p: Place, t: Type, fields: FieldInfo[], at: FieldInfo, tag = ""): Place {
  const key = fieldKey(at.name);
  return partOf(p, t, `.${key}`, jsStr(key), (whole, v) =>
    `{ ${tag}${fields.map((x) => `${fieldKey(x.name)}: ${x === at ? v : `${whole}.${fieldKey(x.name)}`}`).join(", ")} }`);
}
function elemPlace(p: Place, t: Type, n: number, at: number): Place {
  return partOf(p, t, `[${at}]`, String(at), (whole, v) => `[${Array.from({ length: n }, (_, i) => (i === at ? v : `${whole}[${i}]`)).join(", ")}]`);
}

/** `x` keeps its value here: a name that is not assigned to while the place is in use. */
function steady(f: Fn, e: TExpr): string {
  const v = emitExpr(f, e);
  return isAtom(v) || (e.kind === "Local" && !e.local.mutable) ? v : f.keep(v);
}

/** The place of an expression. */
export function emitPlace(f: Fn, e: TExpr): Place {
  return placeLater(f, e)();
}

/**
 * Evaluates the index and key expressions of a place now. What it returns finds the place, by the
 * path as it is then: an index, or the value to assign, may have changed something on the way.
 */
export function placeLater(f: Fn, e: TExpr): () => Place {
  const find = pathOf(f, e);
  if (!isDirect(e.type)) return find;
  return () => {
    const p = find();
    return { ...p, ref: () => p.get };
  };
}

function pathOf(f: Fn, e: TExpr): () => Place {
  if (!isPlace(e)) {
    const v = valuePlace(f.keep(emitExpr(f, e)));
    return () => v;
  }
  switch (e.kind) {
    case "Local":
      return () => localPlace(f, e.local);
    case "Field": {
      const t = prune(e.obj.type);
      if (t.k !== "struct") return ice("a field of something that is not a struct", e.span);
      const base = stored(f, e.obj);
      return () => fieldPlace(base(), t, t.decl.fields, e.field);
    }
    case "TupleField": {
      const t = prune(e.obj.type);
      if (t.k !== "tuple") return ice("an element of something that is not a tuple", e.span);
      const base = stored(f, e.obj);
      return () => elemPlace(base(), t, t.elems.length, e.index);
    }
    case "Deref": {
      const base = stored(f, e.obj);
      return () => {
        const b = base().get;
        return { get: `${b}.v`, set: (v) => `${b}.v = ${v}`, ref: () => b };
      };
    }
    case "Index": {
      if (e.coll === "slot") {
        const slot = steady(f, e.index);
        return () => ({ get: `${slot}.v`, set: (v) => `${slot}.v = ${v}`, ref: () => slot });
      }
      const base = stored(f, e.obj);
      const i = steady(f, e.index);
      const loc = f.loc(e.span);
      return () => {
        const xs = base().get;
        if (e.coll === "map") {
          const entry = f.keep(`$map_at(${xs}, ${i}, ${loc})`);
          return { get: `${entry}.v`, set: (v) => `${entry}.v = ${v}`, ref: () => entry };
        }
        return { get: `$at(${xs}, ${i}, ${loc})`, set: (v) => `$put(${xs}, ${i}, ${v}, ${loc})`, ref: () => `$ref_at(${xs}, ${i}, ${loc})` };
      };
    }
    default:
      return ice(`not a place: ${e.kind}`, e.span);
  }
}

function localPlace(f: Fn, l: LocalVar): Place {
  const get = f.local(l);
  const name = f.name(l);
  if (f.isRef(l) && isDirect(l.type)) {
    // somebody else holds the object: it gets new contents
    const t = prune(l.type);
    const list = t.k === "tuple" || (t.k === "app" && t.name === "List");
    return {
      get,
      set: (v) => `${list ? "$into_list" : "$into"}(${get}, ${v})`,
      ref: () => get,
      take: list ? `${get}.slice()` : `Object.assign(Object.create(Object.getPrototypeOf(${get})), ${get})`,
    };
  }
  const set = (v: string): string => `${get} = ${v}`;
  const ref = f.boxed.has(l) || f.isRef(l) ? name : `{ get v() { return ${get}; }, set v(x) { ${set("x")}; } }`;
  return { get, set, ref: () => ref };
}

/** The object of a field or element, in a constant if it is one that changes in place. */
function stored(f: Fn, obj: TExpr): () => Place {
  const find = placeLater(f, obj);
  if (isCopy(obj.type)) return find;
  return () => {
    const p = find();
    return /^[\w$]+$/.test(p.get) ? p : { ...p, get: f.keep(p.get) };
  };
}

// ---------------------------------------------------------------- calls

/** Arguments: an `inout` one is what the place gives for `&`. */
function emitArgs(f: Fn, args: TArg[]): string[] {
  return operandsOf(f, args.map((a) => () => (a.mode === "inout" ? emitPlace(f, a.expr).ref() : emitExpr(f, a.expr))));
}

/** The node of all functions that a value of this `fn` type can be: they wait if one of them does. */
function valueNode(t0: Type): string {
  const t = prune(t0);
  if (t.k !== "fn") return ice("a call of something that is not a function");
  return `value ${t.params.map((p) => `${p.mode} ${typeKey(p.type)}`).join(",")}`;
}

function callText(f: Fn, e: TExpr): string {
  const g = f.g;
  switch (e.kind) {
    case "Call": {
      const js = g.fnName(e.fn, e.typeArgs);
      const args = emitArgs(f, e.args);
      g.edge(f.node, js);
      return `${g.callOf(js)}${js}(${[...args, ...g.extraArgs(e.fn, e.typeArgs, f.loc(e.span), f.evidence)].join(", ")}))`;
    }
    case "CallValue": {
      const node = valueNode(e.callee.type);
      const [callee, ...args] = operandsOf(f, [() => emitExpr(f, e.callee), ...e.args.map((a) => () => (a.mode === "inout" ? emitPlace(f, a.expr).ref() : emitExpr(f, a.expr)))]);
      g.edge(f.node, node);
      // (0, f): a function in a field must not get the struct as `this`
      return `${g.callOf(node)}${/^[\w$]+$/.test(callee!) ? callee : `(0, ${callee})`}(${args.join(", ")}))`;
    }
    case "IfaceCall": {
      const node = g.ifaceNode(e.iface, e.method.name);
      const args = emitArgs(f, e.args);
      g.edge(f.node, node);
      return `${g.callOf(node)}${f.evidence(e.iface)}.m_${e.method.name}(${args.join(", ")}))`;
    }
    case "Gather": {
      f.waits();
      return `(yield* $gather([${e.tasks.map((t) => `[${taskText(f, t)}]`).join(", ")}]))`;
    }
    default:
      return emitExpr(f, e);
  }
}

/** The error types a fallible operand can fail with. */
function operandErrs(e: TExpr): Type[] {
  switch (e.kind) {
    case "Call":
      return errsOfFn(e.fn, e.typeArgs);
    case "IfaceCall":
      return e.method.errors;
    case "CallValue": {
      const t = prune(e.callee.type);
      return t.k === "fn" ? flattenErrs(t.errs) : [];
    }
    case "Gather":
      return e.tasks.flatMap((t) => t.errors);
    default:
      return [];
  }
}

/** How a captured variable enters a function that keeps its own: parameters, and what they get. */
function owned(f: Fn, captures: Capture[], clone: boolean): { names: string[]; values: string[] } {
  const names: string[] = [];
  const values: string[] = [];
  for (const { local } of captures) {
    const name = f.name(local);
    const boxed = (f.boxed.has(local) || f.isRef(local)) && !isDirect(local.type);
    const copy = (v: string): string => (clone ? `${cloneFn(f.g, local.type)}(${v})` : v);
    names.push(name);
    values.push(boxed ? `{ v: ${copy(`${name}.v`)} }` : copy(name));
  }
  return { names, values };
}

/** `body, [captured]` for `$spawn` and the like. */
function taskText(f: Fn, t: TTask): string {
  const node = f.g.fresh("task");
  const inner = f.inner(node, t.body.type);
  // variables that are copied can change in the parent before the task starts
  const copied = t.captures.filter((c) => !c.mutated && isCopy(c.local.type));
  const { names, values } = owned(f, copied, false);
  if (t.errors.length > 0) {
    const v = inner.keep(callText(inner, t.body));
    inner.line(`return ${v};`);
  } else inner.body(t.body);
  return `function* (${names.join(", ")}) {\n${inner.text()}\n}, [${values.join(", ")}]`;
}

function closure(f: Fn, e: Of<"Closure">): string {
  const node = valueNode(e.type);
  const inner = f.inner(node, e.ret);
  inner.isTest = false;
  const params = e.params.map((p) => inner.param(p));
  inner.body(e.body);
  const fn = `${f.g.head(node)} (${params.join(", ")}) {\n${inner.text()}\n}`;
  const kept = e.escaping ? e.captures.filter((c) => !c.borrowed) : [];
  if (kept.length === 0) return `(${fn})`;
  const { names, values } = owned(f, kept, false);
  if (!kept.some((c) => c.mutated)) return `((${names.join(", ")}) => (${fn}))(${values.join(", ")})`;
  // it changes what it owns: a copy of the function value has its own
  const busy = kept.some((c) => c.mutated && !isCopy(c.local.type));
  const loc = f.loc(e.span);
  const mk = f.fresh("make");
  const run = `${f.g.callOf(node)}run(...args))`;
  const guarded = busy
    ? `let busy = false;\nconst run = ${fn};\nconst fn = ${f.g.head(node)} (...args) { if (busy) $panic($BUSY, ${loc}); busy = true; const r = ${run}; busy = false; return r; };`
    : `const fn = ${fn};`;
  f.line(`const ${mk} = (${names.join(", ")}) => {\n${guarded}\nfn.$clone = () => ${mk}(${owned(f, kept, true).values.join(", ")});\nreturn fn;\n};`);
  return `${mk}(${values.join(", ")})`;
}

// ---------------------------------------------------------------- patterns

export interface PatternCode {
  /** an expression: does the value match? */
  test: string;
  /** the pattern binds in alternatives: `test` stores what they bind */
  ors: boolean;
  /** declares the variables that `test` stores */
  before: () => void;
  /** declares the others, once the test has passed */
  bind: () => void;
}

function binds(p: TPat): LocalVar[] {
  switch (p.kind) {
    case "Bind":
      return [p.local];
    case "Variant":
    case "Struct":
      return p.fields.flatMap(binds);
    case "Tuple":
      return p.elems.flatMap(binds);
    case "Or":
      return binds(p.alts[0]!);
    default:
      return [];
  }
}

/** The parts of a value that sub-patterns look at. */
function parts(p: TPat, at: Place): [TPat, Place][] {
  if (p.kind === "Variant") {
    const { variant } = p;
    return p.fields.map((x, i) => [x, fieldPlace(at, p.type, variant.fields, variant.fields[i]!, `t: ${variant.index}, `)]);
  }
  if (p.kind === "Struct") return p.fields.map((x, i) => [x, fieldPlace(at, p.type, p.decl.fields, p.decl.fields[i]!)]);
  if (p.kind === "Tuple") return p.elems.map((x, i) => [x, elemPlace(at, p.type, p.elems.length, i)]);
  return [];
}

/** Code for matching `at` against a pattern. With `byRef` the bindings stand for places. */
export function pattern(f: Fn, pat: TPat, at: Place, byRef = false): PatternCode {
  const tests: string[] = [];
  const stored: LocalVar[] = [];
  const bound: (() => void)[] = [];
  const refOf = (l: LocalVar, p: Place): string => (isDirect(l.type) ? p.get : p.ref());
  if (byRef) for (const l of binds(pat)) f.refs.add(l);
  const walk = (p: TPat, here: Place): void => {
    switch (p.kind) {
      case "Wild":
        return;
      case "Bind":
        bound.push(() => (byRef ? f.declareRef(p.local, refOf(p.local, here)) : f.declare(p.local, here.get)));
        return;
      case "Lit":
        if (p.value.k !== "unit") tests.push(`${here.get} === ${jsConst(p.value, p.type)}`);
        return;
      case "Range":
        tests.push(`${here.get} >= ${jsInt(p.lo)} && ${here.get} <= ${jsInt(p.hi)}`);
        return;
      case "Or": {
        const vars = binds(p);
        const alts = p.alts.map((a) => {
          if (vars.length === 0) return pattern(f, a, here).test;
          // the alternative's variables are stored as part of the test
          const { lines, value } = f.capture(() => {
            const code = pattern(f, a, here, byRef);
            code.bind();
            return code.test;
          });
          const stores = lines.map((l) => storeOf(l));
          return `(${[value, ...stores.map((s) => `(${s}, true)`)].join(" && ")})`;
        });
        if (vars.length > 0) stored.push(...vars);
        tests.push(`(${alts.join(" || ")})`);
        return;
      }
      default:
        if (p.kind === "Variant" && p.variant.owner.variants.length > 1) tests.push(`${here.get}.t === ${p.variant.index}`);
        for (const [sub, place] of parts(p, here)) walk(sub, place);
    }
  };
  walk(pat, at);
  return {
    test: tests.length === 0 ? "true" : `(${tests.join(" && ")})`,
    ors: stored.length > 0,
    before: () => stored.forEach((l) => f.line(`let ${f.name(l)};`)),
    bind: () => bound.forEach((b) => b()),
  };
}

/** `let x = v;` as an assignment to a variable that exists already. */
function storeOf(line: string): string {
  const m = /^(?:let|const) ([\w$]+) = ([^]*);$/.exec(line);
  if (!m) return ice(`not a declaration: ${line}`);
  return `${m[1]} = ${m[2]}`;
}

// ---------------------------------------------------------------- control flow

/** Stores the value of an expression without statements in `dest`. */
function store(f: Fn, dest: Dest, v: string, t: Type): void {
  if (dest === null || isNever(t)) {
    if (!isAtom(v)) f.line(`(${v});`);
  } else if (dest === RETURN) f.return(v);
  else f.line(`${dest as string} = ${v};`);
}

/** A block or branch in a scope of its own. */
function branch(f: Fn, e: TExpr, dest: Dest): void {
  f.enter("block");
  emitInto(f, e, dest);
  f.leave(dest !== RETURN && !isNever(e.type));
}

function loopBody(f: Fn, body: TExpr): void {
  emitInto(f, body, null);
  f.leave(!isNever(body.type));
}

/** The scrutinee of a match: its place if the patterns bind by reference, else its value. */
function scrutinee(f: Fn, e: TExpr, byRef: boolean): Place {
  if (!byRef) return valuePlace(f.keep(emitExpr(f, e)));
  const p = emitPlace(f, e);
  return isCopy(e.type) ? p : { ...p, get: f.keep(p.get) };
}

interface Arm {
  pat: PatternCode | null;
  guard: TExpr | null;
  body: TExpr;
}

/** Tries the arms in order; the text after the last one is reached when none matched. */
function arms(f: Fn, list: (() => Arm)[], dest: Dest, end: string): boolean {
  for (const make of list) {
    f.line("{");
    f.enter("block");
    const a = make();
    a.pat?.before();
    const test = a.pat?.test ?? "true";
    const always = test === "true" && a.guard === null;
    if (test !== "true") f.line(`if ${test} {`);
    a.pat?.bind();
    if (a.guard !== null) f.line(`if (${emitExpr(f, a.guard)}) {`);
    emitInto(f, a.body, dest);
    if (dest !== RETURN && !isNever(a.body.type)) f.line(`break ${end};`);
    if (a.guard !== null) f.line("}");
    if (test !== "true") f.line("}");
    f.leave(false);
    f.line("}");
    if (always) return true;
  }
  return false;
}

/** The alternatives of a pattern that binds inside `|`: a guard is tried with each of them. */
function split(p: TPat): TPat[] {
  const each = (subs: TPat[], make: (subs: TPat[]) => TPat): TPat[] => {
    let all: TPat[][] = [[]];
    for (const s of subs) {
      const alts = split(s);
      all = all.flatMap((done) => alts.map((a) => [...done, a]));
    }
    return all.map(make);
  };
  switch (p.kind) {
    case "Or":
      return binds(p).length === 0 ? [p] : p.alts.flatMap(split);
    case "Variant":
    case "Struct":
      return each(p.fields, (fields) => ({ ...p, fields }));
    case "Tuple":
      return each(p.elems, (elems) => ({ ...p, elems }));
    default:
      return [p];
  }
}

function match(f: Fn, e: Of<"Match">, dest: Dest): void {
  f.line("{");
  const byRef = e.mode === "ref";
  const at = scrutinee(f, e.scrut, byRef);
  const end = f.fresh("end");
  f.line(`${end}: {`);
  const list = e.arms.flatMap((a) =>
    (a.guard === null ? [a.pat] : split(a.pat)).map((p) => (): Arm => ({ pat: pattern(f, p, at, byRef), guard: a.guard, body: a.body })));
  if (!arms(f, list, dest, end)) f.line(`$panic("internal error: no match arm matched", ${f.loc(e.span)});`);
  f.line("}");
  f.line("}");
}

function catchErr(f: Fn, e: Of<"Catch">, dest: Dest): void {
  const errs = operandErrs(e.operand);
  if (errs.length === 0) return store(f, dest, callText(f, e.operand), e.operand.type);
  f.line("{");
  const r = f.keep(callText(f, e.operand));
  f.line(`if (!(${r} instanceof $Err)) {`);
  store(f, dest, r, e.operand.type);
  f.line("} else {");
  const end = f.fresh("end");
  f.line(`${end}: {`);
  const list = e.arms.flatMap((a) =>
    (a.guard === null ? [a.pat] : split(a.pat)).map((p) => (): Arm => {
      if (a.errType === null) return { pat: null, guard: a.guard, body: a.body };
      const pat = pattern(f, p, valuePlace(`${r}.e`));
      const own = `${r}.k === ${f.g.errId(a.errType)}`;
      return { pat: { ...pat, test: pat.test === "true" ? `(${own})` : `(${own} && ${pat.test})` }, guard: a.guard, body: a.body };
    }));
  if (!arms(f, list, dest, end)) f.line(`$panic("internal error: no match arm matched", ${f.loc(e.span)});`);
  f.line("}");
  f.line("}");
  f.line("}");
}

function forEach(f: Fn, e: Of<"ForEach">): void {
  f.line("{");
  const xs = f.keep(emitExpr(f, e.iter));
  if (e.source === "list") {
    const i = f.fresh("i");
    f.line(`for (let ${i} = 0; ${i} < ${xs}.length; ${i}++) {`);
    f.enter("loop");
    if (e.byRef) {
      if (e.pat.kind === "Bind") f.declareRef(e.pat.local, isDirect(e.pat.local.type) ? `${xs}[${i}]` : `new $Ref(${xs}, ${i})`);
    } else if (e.enumerate) pair(f, e.pat, i, `${xs}[${i}]`);
    else bindAll(f, e.pat, `${xs}[${i}]`);
  } else {
    const en = f.fresh("e");
    f.line(`for (const ${en} of ${xs}.entries()) {`);
    f.enter("loop");
    if (e.source === "map") pair(f, e.pat, `${en}.k`, `${en}.v`);
    else bindAll(f, e.pat, `${en}.k`);
  }
  loopBody(f, e.body);
  f.line("}");
  f.line("}");
}

/** Binds a pattern that always matches. */
function bindAll(f: Fn, p: TPat, v: string): void {
  if (p.kind === "Bind") return f.declare(p.local, v);
  if (p.kind === "Wild") return;
  const code = pattern(f, p, valuePlace(f.keep(v)));
  code.before();
  if (code.ors) f.line(`${code.test};`);
  code.bind();
}
/** Binds `(a, b)` without making the tuple if the pattern takes it apart. */
function pair(f: Fn, p: TPat, a: string, b: string): void {
  if (p.kind === "Tuple") {
    bindAll(f, p.elems[0]!, a);
    bindAll(f, p.elems[1]!, b);
  } else bindAll(f, p, `[${a}, ${b}]`);
}

function forRange(f: Fn, e: Of<"ForRange">): void {
  f.line("{");
  const [lo, hi] = operandsOf(f, [() => emitExpr(f, e.lo), () => emitExpr(f, e.hi)]);
  const first = f.keep(lo!);
  const end = f.keep(hi!);
  const t = prune(e.local.type);
  const plain = !e.local.mutable && !f.boxed.has(e.local);
  const i = plain ? f.name(e.local) : f.fresh("i");
  const wide = t.k === "int" && t.bits === 64;
  // a char range has a gap where the surrogates are; the others count up
  const next = t.k === "char" ? `(${i} === 0xd7ff ? 0xe000 : ${i} + 1)` : wide ? `$inc(${i})` : `${i} + 1`;
  const last = e.inclusive && wide ? ` && ${i} !== ${end}` : "";
  f.line(e.inclusive && wide
    ? `for (let ${i} = ${first}, more = ${i} <= ${end}; more; more = true${last}, ${i} = ${next}) {`
    : `for (let ${i} = ${first}; ${i} ${e.inclusive ? "<=" : "<"} ${end}; ${i} = ${next}) {`);
  f.enter("loop");
  if (!plain) f.declare(e.local, i);
  loopBody(f, e.body);
  f.line("}");
  f.line("}");
}

function withHandlers(f: Fn, e: Of<"With">, dest: Dest): void {
  f.line("{");
  f.enter("block");
  const outer = f.env;
  const inner = new Map(outer);
  for (const b of e.bindings) {
    let self: string;
    if (b.byRef) self = f.keep(emitPlace(f, b.handler).ref());
    else {
      const l = b.local ?? ice("a handler without its variable", e.span);
      if (!isDirect(l.type)) f.boxed.add(l);
      f.declare(l, emitExpr(f, b.handler));
      self = f.name(l);
    }
    const ev = f.fresh(`ev_${b.iface.name}`);
    f.line(`const ${ev} = ${f.g.handler(b.impl, self, isDirect(b.handler.type) ? self : `${self}.v`, f.evidence, false)};`);
    inner.set(b.iface, ev);
  }
  f.env = inner;
  emitInto(f, e.body, dest);
  f.env = outer;
  f.leave(dest !== RETURN && !isNever(e.type));
  f.line("}");
}

/** Evaluates `e` and stores its value in `dest`. */
export function emitInto(f: Fn, e: TExpr, dest: Dest): void {
  switch (e.kind) {
    case "Block": {
      if (e.stmts.length === 0 && e.tail !== null) return emitInto(f, e.tail, dest);
      f.line("{");
      f.enter("block");
      for (const s of e.stmts) emitStmt(f, s);
      if (e.tail !== null) emitInto(f, e.tail, dest);
      f.leave((dest !== RETURN || e.tail === null) && !isNever(e.type));
      f.line("}");
      return;
    }
    case "If": {
      f.line(`if (${emitExpr(f, e.cond)}) {`);
      branch(f, e.then, dest);
      if (e.else !== null) {
        f.line("} else {");
        branch(f, e.else, dest);
      }
      f.line("}");
      return;
    }
    case "IfLet": {
      f.line("{");
      const byRef = e.mode === "ref";
      const p = pattern(f, e.pat, scrutinee(f, e.scrut, byRef), byRef);
      p.before();
      f.line(`if (${p.test}) {`);
      f.enter("block");
      p.bind();
      emitInto(f, e.then, dest);
      f.leave(dest !== RETURN && !isNever(e.then.type));
      if (e.else !== null) {
        f.line("} else {");
        branch(f, e.else, dest);
      }
      f.line("}");
      f.line("}");
      return;
    }
    case "Match":
      return match(f, e, dest);
    case "Catch":
      return catchErr(f, e, dest);
    case "While": {
      f.enter("loop");
      const { lines, value } = f.capture(() => emitExpr(f, e.cond));
      if (lines.length === 0) f.line(`while (${value}) {`);
      else {
        f.line("for (;;) {");
        f.lines.push(...lines);
        f.line(`if (!${value}) break;`);
      }
      loopBody(f, e.body);
      f.line("}");
      return;
    }
    case "WhileLet": {
      f.line("for (;;) {");
      f.enter("loop");
      const byRef = e.mode === "ref";
      const p = pattern(f, e.pat, scrutinee(f, e.scrut, byRef), byRef);
      p.before();
      if (p.test !== "true") f.line(`if (!${p.test}) break;`);
      p.bind();
      loopBody(f, e.body);
      f.line("}");
      return;
    }
    case "Loop": {
      const l = f.enter("loop");
      // the value of `break` leaves through the function's result only once the loop has ended
      const result = dest === null || isUnit(e.type) ? null : dest === RETURN ? f.fresh("r") : (dest as string);
      if (dest === RETURN && result !== null) f.line(`let ${result};`);
      l.result = result;
      f.line("for (;;) {");
      loopBody(f, e.body);
      f.line("}");
      if (dest === RETURN && !isNever(e.type)) f.return(result ?? "undefined");
      return;
    }
    case "ForRange":
      return forRange(f, e);
    case "ForEach":
      return forEach(f, e);
    case "With":
      return withHandlers(f, e, dest);
    case "Group": {
      f.line("{");
      const g = f.fresh("group");
      f.line(`const ${g} = $group();`);
      f.enter("block").group = g;
      f.waits();
      emitInto(f, e.body, dest);
      f.leave(dest !== RETURN && !isNever(e.body.type));
      f.line("}");
      return;
    }
    case "Spawn": {
      let g: string | null = null;
      for (let s: typeof f.scope | null = f.scope; s !== null && g === null; s = s.parent) g = s.group;
      f.line(`$spawn(${g ?? ice("spawn outside a group", e.span)}, ${taskText(f, e.task)});`);
      return;
    }
    case "NeverTo":
      return emitInto(f, e.inner, null);
    default:
      return store(f, dest, emitExpr(f, e), e.type);
  }
}

/** Written through `emitInto`; as an operand it needs a variable. */
const STRUCTURED: ReadonlySet<TExpr["kind"]> = new Set([
  "Block", "If", "IfLet", "Match", "Catch", "While", "WhileLet", "Loop", "ForRange", "ForEach", "With", "Group", "Spawn", "NeverTo",
]);

/** An expression that is likely to need no statements: worth trying `c ? a : b`. */
function isPlain(e: TExpr): boolean {
  switch (e.kind) {
    case "IntLit":
    case "FloatLit":
    case "BoolLit":
    case "CharLit":
    case "StrLit":
    case "Local":
    case "Const":
      return true;
    case "Block":
      return e.stmts.length === 0 && e.tail !== null && isPlain(e.tail);
    case "Field":
    case "TupleField":
    case "Deref":
      return isPlain(e.obj);
    case "Index":
      return isPlain(e.obj) && isPlain(e.index);
    case "Unary":
    case "Conv":
      return isPlain(e.operand);
    case "Binary":
    case "Logical":
      return isPlain(e.lhs) && isPlain(e.rhs);
    case "Call":
      return e.args.every((a) => a.mode !== "inout" && isPlain(a.expr));
    case "Variant":
      return e.inits.every((i) => isPlain(i.value));
    case "If":
      return isPlain(e.cond) && isPlain(e.then) && e.else !== null && isPlain(e.else);
    default:
      return false;
  }
}

function raise(f: Fn, t: Type, v: string, span: TExpr["span"]): void {
  if (f.isTest) {
    const shown = hasTrait(t, "Show") ? show(f.g, t, v) : jsStr(typeStr(t));
    f.line(`throw new $Failed("error: " + ${shown}, ${f.loc(span)});`);
  } else f.return(`new $Err(${v}, ${f.g.errId(t)})`, true);
}

function question(f: Fn, e: Of<"Question">): string {
  if (e.mode === "fallible") {
    const errs = operandErrs(e.operand);
    const call = callText(f, e.operand);
    if (errs.length === 0) return call;
    const r = f.keep(call);
    f.line(`if (${r} instanceof $Err) {`);
    if (f.isTest) {
      for (const t of errs) {
        f.line(`if (${r}.k === ${f.g.errId(t)}) {`);
        raise(f, t, `${r}.e`, e.span);
        f.line("}");
      }
    } else f.return(r, true);
    f.line("}");
    return r;
  }
  const r = f.keep(emitExpr(f, e.operand));
  const t = prune(e.operand.type);
  if (t.k !== "enum") return ice("`?` on a value that is neither a Result nor an Option", e.span);
  if (e.mode === "result") {
    f.line(`if (${r}.t === 1) {`);
    if (e.via === "raise" || f.isTest) raise(f, t.args[1]!, `${r}._0`, e.span);
    else f.return(r, true);
  } else {
    f.line(`if (${r}.t === 0) {`);
    if (f.isTest) f.line(`throw new $Failed("error: \`?\` on \`None\`", ${f.loc(e.span)});`);
    else f.return("$V[0]", true);
  }
  f.line("}");
  return `${r}._0`;
}

/** The values of fields as they are written: stored if the declaration has another order. */
function inits(f: Fn, list: FieldInitT[], fields: FieldInfo[]): (() => string)[] {
  const at = list.map((i) => fields.findIndex((x) => x.name === i.field.name));
  const sorted = at.every((x, i) => i === 0 || x > at[i - 1]!);
  return list.map((i) => () => (sorted ? emitExpr(f, i.value) : f.keep(emitExpr(f, i.value))));
}

function variantText(v: VariantInfo, value: (f: FieldInfo) => string): string {
  if (v.fields.length === 0) return v.index < 256 ? `$V[${v.index}]` : `{ t: ${v.index} }`;
  return `{ t: ${v.index}, ${v.fields.map((x) => `${fieldKey(x.name)}: ${value(x)}`).join(", ")} }`;
}

export function emitExpr(f: Fn, e: TExpr): string {
  if (STRUCTURED.has(e.kind)) {
    if (e.kind === "Block" && e.stmts.length === 0 && e.tail !== null) return emitExpr(f, e.tail);
    if (isUnit(e.type) || e.kind === "Spawn") {
      emitInto(f, e, null);
      return "undefined";
    }
    if (e.kind === "NeverTo") {
      emitInto(f, e.inner, null);
      return "undefined";
    }
    if (e.kind === "If" && isPlain(e)) {
      const c = emitExpr(f, e.cond);
      const a = f.capture(() => emitExpr(f, e.then));
      const b = f.capture(() => emitExpr(f, e.else!));
      if (a.lines.length === 0 && b.lines.length === 0) return `(${c} ? ${a.value} : ${b.value})`;
      const r = f.fresh();
      f.line(`let ${r};`);
      f.line(`if (${c}) {`);
      f.lines.push(...a.lines, `${r} = ${a.value};`, "} else {", ...b.lines, `${r} = ${b.value};`, "}");
      return r;
    }
    const r = f.fresh();
    f.line(`let ${r};`);
    emitInto(f, e, r);
    return r;
  }
  switch (e.kind) {
    case "IntLit": {
      const t = prune(e.type);
      return t.k === "float" ? jsFloat(Number(e.value)) : jsInt(e.value);
    }
    case "FloatLit": {
      const t = prune(e.type);
      return jsFloat(t.k === "float" && t.bits === 32 ? e.value32 : e.value);
    }
    case "BoolLit":
    case "CharLit":
      return String(e.value);
    case "StrLit":
      return jsStr(e.value);
    case "Unit":
      return "undefined";
    case "Interp": {
      const values = e.parts.filter((p): p is TExpr => typeof p !== "string");
      const shown = operandsOf(f, values.map((p) => () => show(f.g, p.type, emitExpr(f, p))));
      const texts = e.parts.map((p) => (typeof p === "string" ? jsStr(p) : shown.shift()!));
      return texts.length === 0 ? `""` : `("" + ${texts.join(" + ")})`;
    }
    case "Local":
      return f.local(e.local);
    case "Const":
      return jsConst(e.decl.value ?? ice(`constant ${e.decl.name} has no value`, e.span), e.decl.type);
    case "Unary": {
      const a = emitExpr(f, e.operand);
      const t = prune(e.type);
      if (e.op === "!") return `(!${a})`;
      if (t.k === "float") return `(-${a})`;
      if (t.k !== "int") return operatorCall(f, "neg", t, [a], f.loc(e.span));
      if (e.op === "-") return `$neg(${a}, ${jsMax(t)}, ${f.loc(e.span)})`;
      if (t.bits === 64) return `$not(${a}, 64, ${t.signed})`;
      return t.signed ? `(~${a})` : t.bits === 32 ? `(~${a} >>> 0)` : `(~${a} & ${jsMax(t)})`;
    }
    case "Binary": {
      const [a, b] = operandsOf(f, [() => emitExpr(f, e.lhs), () => emitExpr(f, e.rhs)]);
      return binary(f, e.op, e.lhs.type, a!, b!, e.span);
    }
    case "Logical": {
      const a = emitExpr(f, e.lhs);
      const b = f.capture(() => emitExpr(f, e.rhs));
      if (b.lines.length === 0) return `(${a} ${e.op} ${b.value})`;
      const r = f.fresh();
      f.line(`let ${r} = ${a};`);
      f.line(`if (${e.op === "&&" ? "" : "!"}${r}) {`);
      f.lines.push(...b.lines, `${r} = ${b.value};`, "}");
      return r;
    }
    case "Call":
    case "CallValue":
    case "IfaceCall":
    case "Gather":
      return callText(f, e);
    case "Builtin":
      return emitBuiltin(f, e);
    case "Conv":
      return conversion(e, emitExpr(f, e.operand));
    case "Tuple":
    case "ListLit":
      return `[${operandsOf(f, e.elems.map((x) => () => emitExpr(f, x))).join(", ")}]`;
    case "Index": {
      if (e.coll === "slot") return `${emitExpr(f, e.index)}.v`;
      if (isPlace(e) && callsOut(e.index)) return emitPlace(f, e).get;
      const [xs, i] = operandsOf(f, [() => emitExpr(f, e.obj), () => emitExpr(f, e.index)]);
      return e.coll === "map" ? `$map_at(${xs}, ${i}, ${f.loc(e.span)}).v` : `$at(${xs}, ${i}, ${f.loc(e.span)})`;
    }
    case "Deref":
      return `${emitExpr(f, e.obj)}.v`;
    case "TupleField":
      return `${emitExpr(f, e.obj)}[${e.index}]`;
    case "Field":
      return `${emitExpr(f, e.obj)}.${fieldKey(e.field.name)}`;
    case "Default":
      return defaultOf(f.g, e.type);
    case "StructLit": {
      const made = operandsOf(f, [...inits(f, e.inits, e.decl.fields), ...(e.base ? [() => f.keep(emitExpr(f, e.base!))] : [])]);
      const base = e.base ? made[made.length - 1]! : "";
      return `{ ${e.decl.fields.map((x) => {
        const at = e.inits.findIndex((i) => i.field.name === x.name);
        return `${fieldKey(x.name)}: ${at >= 0 ? made[at] : `${base}.${fieldKey(x.name)}`}`;
      }).join(", ")} }`;
    }
    case "Variant": {
      const made = operandsOf(f, inits(f, e.inits, e.variant.fields));
      return variantText(e.variant, (x) => made[e.inits.findIndex((i) => i.field.name === x.name)] ?? ice(`no value for ${x.name}`, e.span));
    }
    case "Closure":
      return closure(f, e);
    case "FnRef": {
      const node = valueNode(e.type);
      const js = f.g.fnName(e.fn, e.typeArgs);
      f.g.edge(node, js);
      const args = [...(e.fn.self !== null ? ["self"] : []), ...e.fn.params.map((_p, i) => `a${i}`)];
      const more = f.g.extraArgs(e.fn, e.typeArgs, f.loc(e.span), f.evidence);
      return `(${f.g.head(node)} (${args.join(", ")}) { return ${f.g.callOf(js)}${js}(${[...args, ...more].join(", ")})); })`;
    }
    case "Raise":
      raise(f, e.value.type, f.keep(emitExpr(f, e.value)), e.span);
      return "undefined";
    case "Question":
      return question(f, e);
    case "Try": {
      const r = f.keep(callText(f, e.operand));
      return `(${r} instanceof $Err ? { t: 1, _0: ${r}.e } : { t: 0, _0: ${r} })`;
    }
    case "Break": {
      const loop = f.loop();
      if (e.value !== null) {
        if (loop.result !== null) f.line(`${loop.result} = ${emitExpr(f, e.value)};`);
        else emitInto(f, e.value, null);
      }
      f.unwind(loop);
      f.line("break;");
      return "undefined";
    }
    case "Continue":
      f.unwind(f.loop());
      f.line("continue;");
      return "undefined";
    case "Return":
      if (e.value === null) f.return("undefined");
      else if (isUnit(f.ret)) {
        emitInto(f, e.value, null);
        f.return("undefined");
      } else f.return(emitExpr(f, e.value));
      return "undefined";
    case "First":
      f.waits();
      return `(yield* $first([${e.tasks.map((t) => `[${taskText(f, t)}]`).join(", ")}]))`;
    case "Error":
      return ice("a program with errors reached code generation", e.span);
    default:
      return ice(`no JavaScript for ${(e as TExpr).kind}`, e.span);
  }
}
