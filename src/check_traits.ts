// Traits (SPEC.md §7): `trait` declarations, `impl Trait for Type` blocks, trait bounds,
// associated types, and finding trait methods for calls.
//
// The passes below are driven by check_decl.ts (`checkProgram`), in this order:
//   collectTrait      pass 1: the trait's name
//   importTrait, finishTraitScope   pass 2: which traits a module can name
//   declareTraits     the methods and associated types of each trait; bounds that name traits
//   declareImpls      impl headers: trait, target type, associated types (E0603, E0604)
//   traitSignatures   with the other signatures: parameter and result types
//   checkImpls        every impl against its trait (E0601)
// Bodies of default methods and impl methods are ordinary functions in `ModuleInfo.fns`.
//
// A method declared in a trait is a function whose first generic parameter is `Self`. A call
// of it is a `Call` node with that declaration as `fn` and the receiver type as the first type
// argument; which body runs is decided per instance in the emitter (traits.ts
// `resolveTraitCall`), so the same node works in generic code (`T: Trait`) and on concrete types.

import { resolveInterface } from "./check_caps.ts";
import type { Span } from "./diag.ts";
import type * as A from "./ast.ts";
import { checkLooseArg } from "./check_closure.ts";
import type { Checker } from "./check.ts";
import type { Decls } from "./check_decl.ts";
import { checkCase } from "./check_decl.ts";
import { resolveType } from "./check_types.ts";
import { HOST_CAPS } from "./builtins.ts";
import type { Type, TypeParam, TraitInfo, ImplInfo, FnInfo, NominalInfo, ModuleInfo, Program, Subst, BuiltinTrait } from "./types.ts";
import { ERROR, DERIVABLE, prune, typeStr, typeEq, unify, substType, freshVar, makeSubst } from "./types.ts";
import { findImpl, implementsTrait } from "./traits.ts";
import { callFn } from "./check_call.ts";
import type { TExpr } from "./tast.ts";

type TraitItem = Extract<A.Item, { kind: "Trait" }>;
type ImplItem = Extract<A.Item, { kind: "Impl" }>;

/** Prelude traits that built-in types have by rule and `deriving` generates. */
const STRUCTURAL: ReadonlySet<string> = new Set(["Eq", "Ord", "Hash", "Show", "Default"]);
/** Prelude traits behind operators (SPEC.md §7). */
export const OP_OF_TRAIT: Record<string, string> = { Add: "+", Sub: "-", Mul: "*", Div: "/", Rem: "%", Neg: "neg" };

/** What check_traits.ts keeps per module between its passes. */
export class TraitDecls {
  impls: ImplItem[] = [];
  /** bounds written before the module scopes exist (pass 1) */
  pendingBounds: { p: TypeParam; b: A.TypeExpr }[] = [];
  scoped = false;
  /** the impls that `deriving Json` wrote (derive_json.ts), with their methods once declared */
  derived: Map<ImplItem, { decl: NominalInfo; fns: FnInfo[] }> = new Map();
  declared: { info: ImplInfo; item: ImplItem }[] = [];
}

/** The impl whose signatures are being resolved (for `Self.Item`). */
let sigImpl: ImplInfo | null = null;

function sanitize(s: string): string {
  return s.replace(/[^A-Za-z0-9_]/g, "_");
}

export function allTraits(program: Program): TraitInfo[] {
  const out: TraitInfo[] = [];
  for (const m of program.modules) for (const t of m.traits.values()) out.push(t);
  return out;
}

// ---------------------------------------------------------------- pass 1 and 2: names

export function collectTrait(d: Decls, item: TraitItem): void {
  const cx = d.cx;
  const mod = d.mod;
  checkCase(cx, item.name, true, "trait name");
  mod.traitNames.add(item.name.name);
  if (mod.traits.has(item.name.name) || mod.items.has(item.name.name)) {
    cx.error("E0202", `\`${item.name.name}\` is defined more than once in this module`, item.name.span, "duplicate definition");
    return;
  }
  if (item.generics.length > 0) cx.diags.unimplemented("generic traits", item.generics[0]!.name.span);
  if (item.supers.length > 0) cx.diags.unimplemented("supertraits", item.supers[0]!.span);
  const self: TypeParam = { k: "param", name: "Self", bounds: new Set(), traits: [], span: item.name.span };
  const name = item.name.name;
  const info: TraitInfo = {
    kind: "trait",
    name,
    module: mod,
    pub: item.pub,
    span: item.name.span,
    ast: item,
    self,
    assoc: [],
    methods: new Map(),
    impls: [],
    structural: mod.isPrelude && STRUCTURAL.has(name) ? (name as BuiltinTrait) : null,
    op: mod.isPrelude ? OP_OF_TRAIT[name] ?? null : null,
  };
  self.traits!.push(info);
  mod.traits.set(name, info);
  mod.traitScope.set(name, info);
}

/** `import m.{Name}` where `Name` is a trait of `m`. Returns false if `m` has no such trait. */
export function importTrait(cx: Checker, mod: ModuleInfo, from: ModuleInfo, name: A.Ident): boolean {
  const t = from.traits.get(name.name);
  if (!t) return false;
  if (!t.pub && from !== mod) {
    cx.error("E0203", `cannot import \`${name.name}\`: it is private to module \`${from.name}\``, name.span, "mark it `pub`");
    return true;
  }
  const prev = mod.traitScope.get(name.name);
  if ((prev && prev !== t) || mod.items.has(name.name)) {
    cx.error("E0202", `\`${name.name}\` is defined more than once in this module`, name.span, "the import clashes with another definition");
    return true;
  }
  mod.traitScope.set(name.name, t);
  return true;
}

/** The prelude's traits are in scope everywhere, unless hidden by a trait of the same name. */
export function finishTraitScope(cx: Checker, mod: ModuleInfo): void {
  const prelude = cx.program.prelude;
  if (prelude === null || prelude === mod) return;
  for (const [name, t] of prelude.traits) {
    if (t.pub && !mod.traitScope.has(name)) mod.traitScope.set(name, t);
  }
}

/** The trait a type expression names: `Name` or `module.Name`. Null (not reported) if there is none. */
function lookupTrait(cx: Checker, t: A.TypeExpr): TraitInfo | null {
  if (t.kind !== "TName" || t.args.length > 0) return null;
  if (t.path.length === 1) return cx.mod.traitScope.get(t.path[0]!.name) ?? null;
  if (t.path.length === 2) {
    const m = cx.moduleAlias(t.path[0]!.name);
    const tr = m?.traits.get(t.path[1]!.name);
    if (tr && (tr.pub || m === cx.mod)) return tr;
  }
  return null;
}

function typeExprName(t: A.TypeExpr): string {
  return t.kind === "TName" ? t.path.map((p) => p.name).join(".") : "this type";
}

// ---------------------------------------------------------------- bounds

/** A bound `P: Name` where `Name` is not one of the built-in structural traits. */
export function traitBound(d: Decls, p: TypeParam, b: A.TypeExpr): void {
  if (!d.tr.scoped) {
    d.tr.pendingBounds.push({ p, b });
    return;
  }
  const cx = d.cx;
  const trait = lookupTrait(cx, b);
  if (trait === null) {
    const name = typeExprName(b);
    if (DERIVABLE.has(name)) cx.diags.unimplemented(`bounds on \`${name}\``, b.span);
    else cx.error("E0201", `unknown trait \`${name}\``, b.span);
    return;
  }
  if (trait.structural !== null) p.bounds.add(trait.structural);
  else if (!(p.traits ??= []).includes(trait)) p.traits.push(trait);
}

// ---------------------------------------------------------------- trait members

export function declareTraits(d: Decls): void {
  const cx = d.cx;
  cx.mod = d.mod;
  d.tr.scoped = true;
  for (const { p, b } of d.tr.pendingBounds.splice(0)) traitBound(d, p, b);
  for (const trait of d.mod.traits.values()) {
    for (const m of trait.ast.items) {
      if (m.kind === "AssocType") {
        checkCase(cx, m.name, true, "associated type");
        if (m.type !== null) cx.diags.unimplemented("default associated types", m.span);
        if (trait.assoc.includes(m.name.name)) cx.error("E0202", `associated type \`${m.name.name}\` is defined more than once`, m.name.span);
        else trait.assoc.push(m.name.name);
        continue;
      }
      if (trait.methods.has(m.name.name)) {
        cx.error("E0202", `\`${m.name.name}\` is defined more than once in trait \`${trait.name}\``, m.name.span, "duplicate definition");
        continue;
      }
      const fi = d.fnInfo(m, null, []);
      // `Self` is the first generic parameter of every trait method
      fi.generics = [trait.self, ...fi.generics];
      fi.implGenerics = 1;
      fi.selfType = trait.self;
      fi.ownerName = trait.name;
      fi.trait = trait;
      trait.methods.set(fi.name, fi);
    }
  }
}

function freshSubst(params: TypeParam[]): Subst {
  return makeSubst(params, params.map(() => freshVar(null)));
}

export function declareImpls(d: Decls): void {
  const cx = d.cx;
  const mod = d.mod;
  cx.mod = mod;
  for (const item of d.tr.impls) {
    const traitRef = item.trait!;
    const trait = lookupTrait(cx, traitRef);
    if (trait === null) {
      const name = typeExprName(traitRef);
      // `impl Interface for Type` is handled by `Decls.signatures` (check_decl.ts)
      if (resolveInterface(cx, traitRef, true) !== null) continue;
      if (name === "Copy" || name === "Arbitrary") {
        cx.diags.unimplemented(`hand-written impls of \`${name}\` (use \`deriving ${name}\`)`, traitRef.span);
      } else cx.error("E0201", `unknown trait \`${name}\``, traitRef.span);
      continue;
    }
    const generics = d.generics(item.generics);
    let target: Type = ERROR;
    d.resolveIn(generics, null, () => {
      target = resolveType(cx, item.target);
    });
    const tt = prune(target);
    if (tt.k === "error") continue;
    // coherence: the impl lives with the trait or with the type
    const typeMod = tt.k === "struct" || tt.k === "enum" ? tt.decl.module : null;
    if (trait.module !== mod && typeMod !== mod) {
      cx.error(
        "E0603",
        `orphan impl: neither the trait \`${trait.name}\` nor the type \`${typeStr(tt)}\` is declared in this module`,
        traitRef.span,
        "an impl must be in the module of its trait or of its type",
      );
      continue;
    }
    if (trait.structural !== null && tt.k !== "struct" && tt.k !== "enum") {
      cx.error("E0604", `\`${typeStr(tt)}\` has the built-in trait \`${trait.name}\` already`, traitRef.span);
      continue;
    }
    let duplicate = false;
    if (trait.structural !== null && (tt.k === "struct" || tt.k === "enum") && tt.decl.derives.has(trait.name)) {
      cx.error(
        "E0604",
        `duplicate impl: \`${tt.decl.name}\` derives \`${trait.name}\` and implements it by hand`,
        traitRef.span,
        `remove the impl or \`deriving ${trait.name}\``,
      );
      duplicate = true;
    }
    for (const other of trait.impls) {
      if (duplicate) break;
      if (unify(substType(other.target, freshSubst(other.generics)), substType(target, freshSubst(generics)))) {
        cx.error(
          "E0604",
          `duplicate impl of \`${trait.name}\` for \`${typeStr(tt)}\``,
          traitRef.span,
          other.module === mod ? `already implemented on line ${other.span.file.lineCol(other.span.start).line}` : `already implemented in module \`${other.module.name}\``,
        );
        duplicate = true;
      }
    }
    if (duplicate) continue;
    const info: ImplInfo = { trait, module: mod, span: traitRef.span, generics, target, assoc: new Map(), methods: new Map() };
    for (const m of item.items) {
      if (m.kind !== "AssocType") continue;
      if (!trait.assoc.includes(m.name.name)) {
        cx.error("E0601", `trait \`${trait.name}\` has no associated type \`${m.name.name}\``, m.name.span);
        continue;
      }
      if (info.assoc.has(m.name.name)) {
        cx.error("E0202", `associated type \`${m.name.name}\` is given more than once`, m.name.span);
        continue;
      }
      if (m.type === null) {
        cx.error("E0601", `associated type \`${m.name.name}\` needs a type: \`type ${m.name.name} = ..\``, m.span);
        continue;
      }
      const ty = m.type;
      d.resolveIn(generics, target, () => {
        info.assoc.set(m.name.name, resolveType(cx, ty));
      });
    }
    for (const a of trait.assoc) {
      if (!info.assoc.has(a)) {
        cx.error("E0601", `impl of \`${trait.name}\` is missing the associated type \`${a}\``, traitRef.span, `add \`type ${a} = ..\``);
        info.assoc.set(a, ERROR);
      }
    }
    trait.impls.push(info);
    if (trait.structural !== null && (tt.k === "struct" || tt.k === "enum")) {
      const hand = (tt.decl.hand ??= new Map());
      hand.set(trait.name, [...(hand.get(trait.name) ?? []), info]);
    }
    const ownerName = `${sanitize(typeStr(tt))}_as_${trait.module.cname}_${trait.name}`;
    for (const m of item.items) {
      if (m.kind !== "Fn") continue;
      if (info.methods.has(m.name.name)) {
        cx.error("E0202", `\`${m.name.name}\` is defined more than once in this impl`, m.name.span, "duplicate definition");
        continue;
      }
      if (!trait.methods.has(m.name.name)) {
        cx.error("E0601", `trait \`${trait.name}\` has no method \`${m.name.name}\``, m.name.span, "an impl may only define the trait's methods");
        continue;
      }
      const fi = d.fnInfo(m, null, item.generics);
      d.resolveIn(fi.generics, null, () => {
        fi.selfType = resolveType(cx, item.target);
      });
      fi.ownerName = ownerName;
      fi.impl = info;
      info.methods.set(fi.name, fi);
      const derived = d.tr.derived.get(item);
      if (derived !== undefined) {
        fi.generated = true;
        derived.fns.push(fi);
      }
    }
    d.tr.declared.push({ info, item });
  }
}

export function traitSignatures(d: Decls): void {
  const mod = d.mod;
  for (const trait of mod.traits.values()) {
    for (const fi of trait.methods.values()) {
      d.signature(fi);
      if (fi.ast.body !== null) mod.fns.push(fi);
    }
  }
  for (const { info } of d.tr.declared) {
    for (const fi of info.methods.values()) {
      sigImpl = info;
      try {
        d.signature(fi);
      } finally {
        sigImpl = null;
      }
      mod.fns.push(fi);
    }
  }
}

// ---------------------------------------------------------------- E0601

/** Does the type mention an already-reported error? */
function hasError(t: Type): boolean {
  return typeStr(t).includes("<error>");
}

const MODE_TEXT: Record<string, string> = { read: "self", inout: "inout self", own: "own self" };

export function checkImpls(d: Decls): void {
  const cx = d.cx;
  cx.mod = d.mod;
  for (const { info, item } of d.tr.declared) {
    const trait = info.trait;
    const missing: string[] = [];
    for (const [name, tm] of trait.methods) {
      const im = info.methods.get(name);
      if (!im) {
        if (tm.ast.body === null && !item.items.some((i) => i.kind === "Fn" && i.name.name === name)) missing.push(`\`${name}\``);
        continue;
      }
      conforms(cx, trait, tm, im);
    }
    if (missing.length > 0) {
      cx.error(
        "E0601",
        `impl of \`${trait.name}\` for \`${typeStr(info.target)}\` is missing ${missing.length === 1 ? "the method" : "the methods"} ${missing.join(", ")}`,
        info.span,
      );
    }
  }
}

function conforms(cx: Checker, trait: TraitInfo, tm: FnInfo, im: FnInfo): void {
  const bad = (what: string, span: Span = im.span): void => {
    cx.error("E0601", `method \`${im.name}\` does not match its declaration in trait \`${trait.name}\`: ${what}`, span);
  };
  const tOwn = tm.generics.slice(1);
  const iOwn = im.generics.slice(im.implGenerics);
  if (tOwn.length !== iOwn.length) return bad(`the trait declares ${tOwn.length} generic parameter(s), the impl ${iOwn.length}`);
  if (tm.self !== im.self) {
    const show = (m: A.ParamMode | null): string => (m === null ? "no `self`" : `\`${MODE_TEXT[m]}\``);
    return bad(`the trait declares ${show(tm.self)}, the impl ${show(im.self)}`, im.ast.selfSpan ?? im.span);
  }
  if (tm.params.length !== im.params.length) return bad(`the trait declares ${tm.params.length} parameter(s), the impl ${im.params.length}`);
  const s: Subst = makeSubst([trait.self, ...tOwn], [im.selfType ?? ERROR, ...iOwn]);
  for (let i = 0; i < tm.params.length; i++) {
    const tp = tm.params[i]!;
    const ip = im.params[i]!;
    if (tp.mode !== ip.mode) return bad(`parameter \`${ip.name}\` is \`${ip.mode}\` here but \`${tp.mode}\` in the trait`, ip.span);
    const want = substType(tp.type, s);
    if (!hasError(want) && !hasError(ip.type) && !typeEq(want, ip.type)) {
      return bad(`parameter \`${ip.name}\` has type \`${typeStr(ip.type)}\`, the trait declares \`${typeStr(want)}\``, ip.span);
    }
  }
  const want = substType(tm.ret, s);
  if (!hasError(want) && !hasError(im.ret) && !typeEq(want, im.ret)) {
    return bad(`it returns \`${typeStr(im.ret)}\`, the trait declares \`${typeStr(want)}\``, im.ast.ret?.span ?? im.span);
  }
  // the hidden evidence parameters and the result type are part of the C signature, which a
  // call through the trait and the impl's method must agree on
  if (tm.uses.length !== im.uses.length || tm.uses.some((u, i) => u !== im.uses[i])) {
    return bad("the `uses` clauses differ (the same interfaces, in the same order, are required)");
  }
  const wantErrs = tm.errors.map((e) => substType(e, s));
  const sameErrs =
    wantErrs.length === im.errors.length && wantErrs.every((w) => hasError(w) || im.errors.some((e) => hasError(e) || typeEq(w, e)));
  if (!sameErrs) return bad("the error sets (`! E`) differ");
}

// ---------------------------------------------------------------- lookups for the body checker

export interface TraitMember {
  trait: TraitInfo;
  fn: FnInfo;
}

/** The trait methods (or static functions) called `name` that a value of type `t` has. */
export function findTraitMembers(cx: Checker, t0: Type, name: string): TraitMember[] {
  const t = prune(t0);
  const out: TraitMember[] = [];
  if (t.k === "param") {
    for (const trait of t.traits ?? []) {
      const fn = trait.methods.get(name);
      if (fn) out.push({ trait, fn });
    }
    return out;
  }
  for (const trait of allTraits(cx.program)) {
    if (trait.structural !== null) continue;
    const fn = trait.methods.get(name);
    if (!fn) continue;
    if (findImpl(trait, t) !== null || (trait.op !== null && implementsTrait(t, trait))) out.push({ trait, fn });
  }
  return out;
}

/** Traits that declare a member `name` (for "does not implement" messages). */
export function traitsDeclaring(cx: Checker, name: string): TraitInfo[] {
  return allTraits(cx.program).filter((t) => t.structural === null && t.methods.has(name));
}

/** Picks the one candidate; several are E0204. */
export function pickMember(cx: Checker, found: TraitMember[], name: string, span: Span): TraitMember | null {
  if (found.length === 0) return null;
  if (found.length > 1) {
    cx.error(
      "E0204",
      `\`${name}\` is ambiguous: the traits ${found.map((f) => `\`${f.trait.name}\``).join(" and ")} both declare it for this type`,
      span,
    );
  }
  return found[0]!;
}

/** `Base.Name` in a type: an associated type of one of the traits of `base`. */
export function resolveAssoc(cx: Checker, base0: Type, name: A.Ident, span: Span): Type {
  const base = prune(base0);
  if (base.k === "error") return ERROR;
  let traits: TraitInfo[];
  if (base.k === "param") {
    traits = (base.traits ?? []).filter((t) => t.assoc.includes(name.name));
  } else {
    const impl = sigImpl ?? cx.body?.fn?.impl ?? null;
    if (impl !== null && impl.trait.assoc.includes(name.name) && findImpl(impl.trait, base) !== null) traits = [impl.trait];
    else traits = allTraits(cx.program).filter((t) => t.assoc.includes(name.name) && findImpl(t, base) !== null);
  }
  if (traits.length === 0) {
    cx.error(
      "E0201",
      `type \`${typeStr(base)}\` has no associated type \`${name.name}\``,
      span,
      base.k === "param" ? `bound \`${base.name}\` by a trait that declares \`type ${name.name}\`` : "",
    );
    return ERROR;
  }
  if (traits.length > 1) {
    cx.error("E0204", `associated type \`${name.name}\` is ambiguous: ${traits.map((t) => `\`${t.name}\``).join(" and ")} declare it`, span);
  }
  return prune({ k: "proj", base, trait: traits[0]!, name: name.name });
}

function loose(cx: Checker, args: A.Expr[]): void {
  for (const a of args) checkLooseArg(cx, a);
}

/** `obj.name(args)` through a trait of the receiver type `t`; null if no trait gives it that method. */
export function traitMethodCall(
  cx: Checker,
  obj: TExpr,
  t: Type,
  name: A.Ident,
  explicit: A.TypeExpr[] | null,
  args: A.Expr[],
  span: Span,
  expected: Type | null,
): TExpr | null {
  const m = pickMember(cx, findTraitMembers(cx, t, name.name), name.name, name.span);
  if (m === null) return null;
  if (m.fn.self === null) {
    loose(cx, args);
    cx.error("E0305", `\`${name.name}\` is a static function of trait \`${m.trait.name}\`: call it as \`${typeStr(t)}.${name.name}(..)\``, name.span);
    return cx.errorExpr(span);
  }
  if (m.trait.op !== null) {
    // `a.add(b)` is `a + b`: numbers have the operator traits without an impl to call
    const want = m.trait.op === "neg" ? 0 : 1;
    if (args.length !== want) {
      loose(cx, args);
      cx.error("E0303", `\`${name.name}\` takes ${want} argument${want === 1 ? "" : "s"}, found ${args.length}`, span);
      return cx.errorExpr(span);
    }
    if (m.trait.op === "neg") return { kind: "Unary", op: "-", operand: obj, type: obj.type, span };
    const rhs = cx.expect(args[0]!, obj.type);
    return { kind: "Binary", op: m.trait.op as "+", lhs: obj, rhs, type: obj.type, span };
  }
  if (m.fn.self === "inout") cx.requireMutable(obj, "receiver", name.name);
  return callFn(cx, m.fn, obj, args, span, { owner: t, explicit, expected });
}

/** `Type.name(args)` / `T.name(args)`: a static function of a trait the type has. */
export function traitStaticCall(
  cx: Checker,
  self: Type,
  name: A.Ident,
  explicit: A.TypeExpr[] | null,
  args: A.Expr[],
  span: Span,
  expected: Type | null,
): TExpr | null {
  const m = pickMember(cx, findTraitMembers(cx, self, name.name), name.name, name.span);
  if (m === null) return null;
  if (m.fn.self !== null) {
    loose(cx, args);
    cx.error("E0305", `\`${name.name}\` is a method: call it on a value, \`value.${name.name}(..)\``, name.span);
    return cx.errorExpr(span);
  }
  return callFn(cx, m.fn, null, args, span, { owner: self, explicit, expected });
}

/**
 * Reports E0602 when `name` is a method of some trait that the type does not implement
 * (SPEC.md §7). Returns false, reporting nothing, if no trait declares it.
 */
export function missingTraitMethod(cx: Checker, t0: Type, name: A.Ident): boolean {
  const t = prune(t0);
  const traits = traitsDeclaring(cx, name.name);
  if (traits.length === 0 || t.k === "error") return false;
  const list = traits.map((tr) => `\`${tr.name}\``).join(" or ");
  cx.error(
    "E0602",
    `\`${typeStr(t)}\` does not implement ${list}, needed to call \`${name.name}\``,
    name.span,
    t.k === "param" ? `add the bound \`${t.name}: ${traits[0]!.name}\`` : `there is no \`impl ${traits[0]!.name} for ${typeStr(t)}\``,
  );
  return true;
}

/** Does `op` (`+`, `-`, .., or `neg`) work on `t` through an operator trait? */
export function hasOperator(cx: Checker, t: Type, op: string): boolean {
  const name = Object.keys(OP_OF_TRAIT).find((k) => OP_OF_TRAIT[k] === op);
  const trait = name === undefined ? undefined : cx.program.prelude?.traits.get(name);
  const p = prune(t);
  return trait !== undefined && p.k !== "var" && p.k !== "error" && p.k !== "never" && implementsTrait(p, trait);
}
