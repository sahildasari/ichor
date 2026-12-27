// What the language server answers from a checked program: hover text, go-to-definition
// targets and completion items. Everything is read off the typed tree (tast.ts): every
// expression node knows its type and the declaration it refers to.

import type { Span } from "./diag.ts";
import type * as A from "./ast.ts";
import type { TExpr, TPat, LocalVar } from "./tast.ts";
import { childExprs } from "./tast.ts";
import type { Program, ModuleInfo, FnInfo, TestInfo, Type, ItemInfo, VariantInfo, NominalInfo, TypeParam } from "./types.ts";
import { prune, typeStr, fieldTypeIn, nominalType, declSubst, substType, PRIMITIVES } from "./types.ts";
import { typeKeyOf, builtinMethodNames, BUILTIN_FNS, BUILTIN_STATICS, BUILTIN_METHODS } from "./builtins.ts";
import type { TypeKey } from "./builtins.ts";
import { KEYWORDS, CONTEXTUAL } from "./lexer.ts";

// ---------------------------------------------------------------- tree walks

/** The module whose file is `path` (both absolute). */
export function moduleOf(program: Program, path: string): ModuleInfo | null {
  for (const m of program.modules) if (m.file.path === path) return m;
  return null;
}

function* bodies(program: Program): Generator<TExpr> {
  for (const m of program.modules) {
    for (const f of m.fns) if (f.body !== null && f.generated !== true) yield f.body;
    for (const t of m.tests) if (t.body !== null) yield t.body;
  }
}

type Visit = (node: TExpr | TPat, isPat: boolean) => void;

function walkPat(p: TPat, visit: Visit): void {
  visit(p, true);
  switch (p.kind) {
    case "Or":
      for (const a of p.alts) walkPat(a, visit);
      break;
    case "Variant":
    case "Struct":
      for (const f of p.fields) walkPat(f, visit);
      break;
    case "Tuple":
      for (const x of p.elems) walkPat(x, visit);
      break;
  }
}

function walkExpr(e: TExpr, visit: Visit): void {
  visit(e, false);
  for (const c of childExprs(e)) walkExpr(c, visit);
  switch (e.kind) {
    case "Match":
      for (const a of e.arms) walkPat(a.pat, visit);
      break;
    case "IfLet":
    case "WhileLet":
      walkPat(e.pat, visit);
      break;
    case "ForEach":
      walkPat(e.pat, visit);
      break;
    case "Catch":
      for (const a of e.arms) walkPat(a.pat, visit);
      break;
    case "Block":
      for (const s of e.stmts) if (s.kind === "Let") walkPat(s.pat, visit);
      break;
  }
}

interface Node {
  expr: TExpr | null;
  pat: TPat | null;
  span: Span;
}

/** The smallest expression or pattern of `path`'s file containing `offset`. */
function nodeAt(program: Program, path: string, offset: number): Node | null {
  let best: Node | null = null;
  let bestSize = Infinity;
  const consider = (n: TExpr | TPat, isPat: boolean) => {
    const s = n.span;
    if (s.file.path !== path || s.start > offset || offset > s.end) return;
    // an Interp shares its span with the expression it wraps (println's argument becomes
    // one); the expression inside is what the cursor is really on
    if (!isPat && (n as TExpr).kind === "Interp") return;
    const size = s.end - s.start;
    if (size < bestSize) {
      bestSize = size;
      best = { expr: isPat ? null : (n as TExpr), pat: isPat ? (n as TPat) : null, span: s };
    }
  };
  for (const body of bodies(program)) {
    if (body.span.file.path !== path) continue; // a body lives in its own module's file
    walkExpr(body, consider);
  }
  return best;
}

// ---------------------------------------------------------------- signatures

function modePrefix(mode: A.ParamMode | null): string {
  return mode === null || mode === "read" ? "" : mode + " ";
}

function typeParamsStr(params: TypeParam[]): string {
  if (params.length === 0) return "";
  const inner = params.map((p) => {
    const bounds = [...p.bounds, ...(p.traits ?? []).map((t) => t.name)];
    return p.name + (bounds.length ? ": " + bounds.join(" + ") : "");
  });
  return "<" + inner.join(", ") + ">";
}

/** `fn name<T>(a: T, inout b: U) -> R ! E uses I` — the hover text of a function. */
export function signatureOf(fn: FnInfo): string {
  const parts: string[] = [];
  if (fn.self !== null) parts.push(`${modePrefix(fn.self)}self`);
  for (const p of fn.params) parts.push(`${modePrefix(p.mode)}${p.name}: ${typeStr(p.type)}`);
  const ret = prune(fn.ret).k === "unit" ? "" : ` -> ${typeStr(fn.ret)}`;
  const errs = fn.errors.length ? ` ! ${fn.errors.map(typeStr).join(" | ")}` : "";
  const uses = fn.uses.length ? ` uses ${fn.uses.map((i) => i.name).join(", ")}` : "";
  const generics = typeParamsStr(fn.generics);
  const owner = fn.owner !== null && fn.self === null ? `${fn.owner.name}.` : "";
  return `fn ${owner}${fn.name}${generics}(${parts.join(", ")})${ret}${errs}${uses}`;
}

function variantSig(v: VariantInfo, subst: ReturnType<typeof declSubst>): string {
  const t = (x: Type) => typeStr(subst === null ? x : substType(x, subst));
  if (v.shape === "unit") return v.name;
  if (v.shape === "tuple") return `${v.name}(${v.fields.map((f) => t(f.type)).join(", ")})`;
  return `${v.name} { ${v.fields.map((f) => `${f.name}: ${t(f.type)}`).join(", ")} }`;
}

function nominalSig(decl: NominalInfo, type: Type | null): string {
  const t = type !== null && (type.k === "struct" || type.k === "enum") ? type : nominalType(decl);
  const subst = declSubst(t as Parameters<typeof declSubst>[0]);
  const head = `${decl.kind} ${decl.name}${typeParamsStr(decl.generics)}`;
  if (decl.kind === "struct") {
    const fields = decl.fields.map((f) => `  ${f.name}: ${typeStr(substType(f.type, subst))},`);
    return `${head} {\n${fields.join("\n")}\n}`;
  }
  const variants = decl.variants.map((v) => `  ${variantSig(v, subst)},`);
  return `${head} {\n${variants.join("\n")}\n}`;
}

function localDesc(v: LocalVar): string {
  const t = typeStr(v.type);
  if (v.origin === "self") return `self: ${t}`;
  if (v.origin === "param") return `${modePrefix(v.mode)}${v.name}: ${t}`;
  return `${v.mutable ? "var" : "let"} ${v.name}: ${t}`;
}

const md = (s: string) => "```ichor\n" + s + "\n```";

// ---------------------------------------------------------------- hover

function exprHover(e: TExpr): string {
  switch (e.kind) {
    case "Local":
      return md(localDesc(e.local));
    case "Const":
      return md(`const ${e.decl.name}: ${typeStr(e.decl.type)}`);
    case "Call":
    case "FnRef":
      return md(signatureOf(e.fn));
    case "IfaceCall":
      return md(signatureOf(e.method));
    case "Builtin":
      return md(`${e.def.id}(..) -> ${typeStr(e.type)}`);
    case "Field": {
      const t = prune(e.obj.type);
      const ft = t.k === "struct" || t.k === "enum" ? fieldTypeIn(t, e.field) : e.field.type;
      return md(`${e.field.name}: ${typeStr(ft)}`);
    }
    case "Variant": {
      const owner = e.variant.owner;
      const args = e.type.k === "enum" ? e.type.args : owner.generics;
      return md(variantSig(e.variant, declSubst(nominalType(owner, args))));
    }
    case "StructLit":
      return md(nominalSig(e.decl, e.type));
    default:
      return md(typeStr(e.type));
  }
}

function patHover(p: TPat): string {
  switch (p.kind) {
    case "Bind":
      return md(localDesc(p.local));
    case "Variant": {
      const owner = p.variant.owner;
      return md(variantSig(p.variant, declSubst(nominalType(owner))));
    }
    case "Struct":
      return md(nominalSig(p.decl, p.type));
    default:
      return md(typeStr(p.type));
  }
}

interface DeclSite {
  span: Span;
  text: string;
}

function addGenerics(out: DeclSite[], params: TypeParam[] | undefined): void {
  for (const g of params ?? []) out.push({ span: g.span, text: g.name });
}

/** Names declared at top level and in signatures: hover targets outside expression bodies. */
function declSites(program: Program): DeclSite[] {
  const out: DeclSite[] = [];
  const add = (span: Span, text: string) => out.push({ span, text });
  for (const m of program.modules) {
    for (const i of m.items.values()) {
      switch (i.kind) {
        case "fn":
          add(i.span, signatureOf(i));
          addGenerics(out, i.generics);
          break;
        case "struct":
          add(i.span, nominalSig(i, null));
          addGenerics(out, i.generics);
          for (const f of i.fields) add(f.span, `${f.name}: ${typeStr(f.type)}`);
          break;
        case "enum":
          add(i.span, nominalSig(i, null));
          addGenerics(out, i.generics);
          for (const v of i.variants) {
            add(v.span, variantSig(v, null));
            for (const f of v.fields) add(f.span, `${f.name}: ${typeStr(f.type)}`);
          }
          break;
        case "const":
          add(i.span, `const ${i.name}: ${typeStr(i.type)}`);
          break;
        case "alias":
          add(i.span, `type ${i.name} = ${i.state === "done" ? typeStr(i.type) : "…"}`);
          break;
        case "interface":
          add(i.span, `interface ${i.name}`);
          for (const f of i.methods.values()) add(f.span, signatureOf(f));
          break;
      }
    }
    for (const t of m.traits.values()) {
      add(t.span, `trait ${t.name}`);
      for (const f of t.methods.values()) add(f.span, signatureOf(f));
    }
    for (const f of m.fns) {
      if (f.generated === true) continue;
      add(f.span, signatureOf(f));
      if (f.selfLocal !== null) add(f.selfLocal.span, `self: ${typeStr(f.selfType ?? f.selfLocal.type)}`);
      for (const p of f.params) add(p.span, `${modePrefix(p.mode)}${p.name}: ${typeStr(p.type)}`);
    }
    for (const t of m.tests) {
      for (const p of t.prop?.params ?? []) add(p.local.span, `${p.local.name}: ${typeStr(p.local.type)}`);
    }
  }
  return out;
}

/** Hover at `offset` (a char index into the file's text) of `path`. */
export function hoverAt(program: Program, path: string, offset: number): string | null {
  const n = nodeAt(program, path, offset);
  if (n !== null) return n.pat !== null ? patHover(n.pat) : exprHover(n.expr!);
  let best: DeclSite | null = null;
  let bestSize = Infinity;
  for (const d of declSites(program)) {
    const s = d.span;
    if (s.file.path !== path || s.start > offset || offset > s.end) continue;
    const size = s.end - s.start;
    if (size < bestSize) {
      bestSize = size;
      best = d;
    }
  }
  return best === null ? null : md(best.text);
}

// ---------------------------------------------------------------- definition

function targetOf(n: Node): Span | null {
  if (n.pat !== null) {
    const p = n.pat;
    switch (p.kind) {
      case "Bind":
        return p.local.span;
      case "Variant":
        return p.variant.span;
      case "Struct":
        return p.decl.span;
      default:
        return null;
    }
  }
  const e = n.expr!;
  switch (e.kind) {
    case "Local":
      return e.local.span;
    case "Const":
      return e.decl.span;
    case "Call":
    case "FnRef":
      return e.fn.span;
    case "IfaceCall":
      return e.method.span;
    case "Field":
      return e.field.span;
    case "Variant":
      return e.variant.span;
    case "StructLit":
      return e.decl.span;
    default:
      return null;
  }
}

/** Where the name at `offset` of `path` is defined. */
export function definitionAt(program: Program, path: string, offset: number): Span | null {
  const n = nodeAt(program, path, offset);
  return n === null ? null : targetOf(n);
}

// ---------------------------------------------------------------- locals in scope

interface Binding {
  local: LocalVar;
  from: number;
  to: number;
}

function patBinds(p: TPat, from: number, to: number, out: Binding[]): void {
  walkPat(p, (n, isPat) => {
    if (isPat && n.kind === "Bind") out.push({ local: (n as TPat & { kind: "Bind" }).local, from, to });
  });
}

function exprBinds(e: TExpr, out: Binding[]): void {
  switch (e.kind) {
    case "Block": {
      const to = e.span.end;
      for (const s of e.stmts) if (s.kind === "Let") patBinds(s.pat, s.span.end, to, out);
      break;
    }
    case "Match":
      for (const a of e.arms) patBinds(a.pat, a.pat.span.end, a.span.end, out);
      break;
    case "IfLet":
      patBinds(e.pat, e.scrut.span.end, e.then.span.end, out);
      break;
    case "WhileLet":
      patBinds(e.pat, e.scrut.span.end, e.body.span.end, out);
      break;
    case "ForRange":
      out.push({ local: e.local, from: e.body.span.start, to: e.body.span.end });
      break;
    case "ForEach":
      patBinds(e.pat, e.body.span.start, e.body.span.end, out);
      break;
    case "Catch":
      for (const a of e.arms) patBinds(a.pat, a.pat.span.end, a.span.end, out);
      break;
    case "Closure":
      for (const p of e.params) out.push({ local: p, from: e.body.span.start, to: e.body.span.end });
      break;
    case "With":
      for (const b of e.bindings) if (b.local !== null) out.push({ local: b.local, from: e.body.span.start, to: e.body.span.end });
      break;
  }
  for (const c of childExprs(e)) exprBinds(c, out);
}

/** The function or test whose body contains `offset` of `path`. */
function bodyAt(program: Program, path: string, offset: number): { fn: FnInfo | null; test: TestInfo | null } | null {
  for (const m of program.modules) {
    for (const f of m.fns) {
      if (f.body !== null && f.generated !== true && f.body.span.file.path === path && f.body.span.start <= offset && offset <= f.body.span.end) {
        return { fn: f, test: null };
      }
    }
    for (const t of m.tests) {
      if (t.body !== null && t.body.span.file.path === path && t.body.span.start <= offset && offset <= t.body.span.end) {
        return { fn: null, test: t };
      }
    }
  }
  return null;
}

/** Local variables in scope at `offset` of `path`, innermost shadowing winning. */
export function localsAt(program: Program, path: string, offset: number): LocalVar[] {
  const at = bodyAt(program, path, offset);
  if (at === null) return [];
  const body = (at.fn ?? at.test)!.body!;
  const out: Binding[] = [];
  exprBinds(body, out);
  const params: LocalVar[] = [];
  if (at.fn !== null) {
    if (at.fn.selfLocal !== null) params.push(at.fn.selfLocal);
    params.push(...at.fn.paramLocals);
  }
  if (at.test !== null) for (const p of at.test.prop?.params ?? []) params.push(p.local);
  for (const p of params) out.push({ local: p, from: -1, to: body.span.end });
  const best = new Map<string, Binding>();
  for (const b of out) {
    if (b.from > offset || offset >= b.to) continue;
    const cur = best.get(b.local.name);
    if (cur === undefined || b.from >= cur.from) best.set(b.local.name, b);
  }
  return [...best.values()].map((b) => b.local);
}

// ---------------------------------------------------------------- completion

export interface CompletionItem {
  label: string;
  kind: number;
  detail?: string;
}

const KIND = {
  method: 2,
  func: 3,
  field: 5,
  variable: 6,
  "class": 7,
  iface: 8,
  module: 9,
  enum: 13,
  keyword: 14,
  constant: 21,
  struct: 22,
  member: 20,
} as const;

function itemKind(i: ItemInfo): number {
  switch (i.kind) {
    case "fn":
      return KIND.func;
    case "struct":
    case "alias":
      return KIND.struct;
    case "enum":
      return KIND.enum;
    case "const":
      return KIND.constant;
    case "interface":
      return KIND.iface;
  }
}

function itemDetail(i: ItemInfo): string {
  switch (i.kind) {
    case "fn":
      return signatureOf(i);
    case "const":
      return `const ${i.name}: ${typeStr(i.type)}`;
    case "alias":
      return `type ${i.name} = ${i.state === "done" ? typeStr(i.type) : "…"}`;
    default:
      return `${i.kind} ${i.name}`;
  }
}

/** The expression whose value ends right before the `.` at `dotOffset`, if any. */
function receiverAt(program: Program, path: string, dotOffset: number, text: string): TExpr | null {
  let best: TExpr | null = null;
  const consider = (n: TExpr | TPat, isPat: boolean) => {
    if (isPat) return;
    const e = n as TExpr;
    const s = e.span;
    if (s.file.path !== path || s.end > dotOffset) return;
    if (text.slice(s.end, dotOffset).trim() !== "") return;
    if (best === null || s.end > best.span.end || (s.end === best.span.end && s.start > best.span.start)) best = e;
  };
  for (const body of bodies(program)) {
    if (body.span.file.path !== path) continue;
    walkExpr(body, consider);
  }
  return best;
}

/** Methods a `impl Trait for Type` gives `decl`. */
function traitImplMethods(program: Program, decl: NominalInfo, staticOnly: boolean): FnInfo[] {
  const out: FnInfo[] = [];
  for (const m of program.modules) {
    for (const t of m.traits.values()) {
      for (const impl of t.impls) {
        const target = prune(impl.target);
        if ((target.k === "struct" || target.k === "enum") && target.decl === decl) {
          for (const f of impl.methods.values()) if (staticOnly ? f.self === null : f.self !== null) out.push(f);
        }
      }
    }
  }
  return out;
}

function builtinDef(t: Type, name: string) {
  const key = typeKeyOf(t);
  const own = key !== null ? BUILTIN_METHODS.get(key)?.get(name) : undefined;
  if (own !== undefined) return own;
  return BUILTIN_METHODS.get("any")?.get(name) ?? null;
}

/** Completion items for `value.` where `value` has type `t0`. */
function memberItems(program: Program, t0: Type): CompletionItem[] {
  const t = prune(t0);
  const out = new Map<string, CompletionItem>();
  const push = (label: string, kind: number, detail?: string) => {
    if (!out.has(label)) out.set(label, { label, kind, ...(detail !== undefined ? { detail } : {}) });
  };
  if (t.k === "struct" || t.k === "enum") {
    if (t.k === "struct") {
      const subst = declSubst(t);
      for (const f of t.decl.fields) push(f.name, KIND.field, typeStr(substType(f.type, subst)));
    }
    for (const m of t.decl.methods.values()) if (m.self !== null) push(m.name, KIND.method, signatureOf(m));
    for (const m of traitImplMethods(program, t.decl, false)) push(m.name, KIND.method, signatureOf(m));
  }
  for (const name of builtinMethodNames(t)) {
    const def = builtinDef(t, name);
    push(name, KIND.method, def !== null ? def.id : name);
  }
  const key = typeKeyOf(t);
  if (key !== null) for (const [n, m] of program.ext.get(key) ?? []) if (m.self !== null) push(n, KIND.method, signatureOf(m));
  return [...out.values()];
}

const BUILTIN_TYPE_NAMES = new Set(["List", "Map", "Set", "Box", "Channel", "Mutex", "Atomic", "Hasher"]);

/** Completion items for `Name.` where `Name` is a type: statics, trait impls, variants. */
function typeMemberItems(program: Program, mod: ModuleInfo, name: string): CompletionItem[] | null {
  const out = new Map<string, CompletionItem>();
  const push = (label: string, kind: number, detail?: string) => {
    if (!out.has(label)) out.set(label, { label, kind, ...(detail !== undefined ? { detail } : {}) });
  };
  const prim = PRIMITIVES[name];
  const primKey = prim !== undefined ? typeKeyOf(prim) : null;
  const key: TypeKey | null = primKey ?? (BUILTIN_TYPE_NAMES.has(name) ? (name as TypeKey) : null);
  if (key !== null) {
    for (const [n, d] of BUILTIN_STATICS.get(key) ?? []) push(n, KIND.func, d.id);
    for (const [n, m] of program.ext.get(key) ?? []) if (m.self === null) push(n, KIND.func, signatureOf(m));
    return [...out.values()];
  }
  const item = mod.scope.get(name);
  if (item === undefined || (item.kind !== "struct" && item.kind !== "enum")) return null;
  if (item.kind === "enum") for (const v of item.variants) push(v.name, KIND.member, variantSig(v, null));
  for (const m of item.methods.values()) if (m.self === null) push(m.name, KIND.func, signatureOf(m));
  for (const m of traitImplMethods(program, item, true)) push(m.name, KIND.func, signatureOf(m));
  return [...out.values()];
}

/** Completion items at `offset` in `path`; `prefix` is the line's text before the cursor. */
export function completionAt(program: Program, mod: ModuleInfo, path: string, offset: number, text: string, prefix: string): CompletionItem[] {
  // member access: an identifier-ish tail after a `.`
  const tail = /[A-Za-z_][A-Za-z0-9_]*$/.exec(prefix)?.[0] ?? "";
  const head = prefix.slice(0, prefix.length - tail.length);
  if (head.endsWith(".")) {
    const dotOffset = offset - tail.length - 1;
    const recv = receiverAt(program, path, dotOffset, text);
    if (recv !== null) return memberItems(program, recv.type);
    // no value before the dot: `module.` or `Type.`
    const name = /([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(head.slice(0, -1))?.[1];
    if (name !== undefined) {
      const alias = mod.imports.get(name);
      if (alias !== null && alias !== undefined) {
        return [...alias.items.values()].filter((i) => i.pub && !i.name.startsWith("__")).map((i) => ({ label: i.name, kind: itemKind(i), detail: itemDetail(i) }));
      }
      const tm = typeMemberItems(program, mod, name);
      if (tm !== null) return tm;
    }
    return [];
  }

  // word completion: keywords, items in scope, variants, locals
  const out = new Map<string, CompletionItem>();
  const push = (label: string, kind: number, detail?: string) => {
    if (!out.has(label)) out.set(label, { label, kind, ...(detail !== undefined ? { detail } : {}) });
  };
  for (const kw of [...KEYWORDS, ...CONTEXTUAL]) push(kw, KIND.keyword);
  // builtins are not module items: `println`, `panic`, `unreachable`, ...
  for (const [name, d] of BUILTIN_FNS) {
    if (!d.hidden) push(name, KIND.func, `fn ${name}(..)${d.uses !== undefined ? ` uses ${d.uses}` : ""}`);
  }
  for (const i of mod.scope.values()) push(i.name, itemKind(i), itemDetail(i));
  for (const [name, vs] of mod.variants) push(name, KIND.member, vs[0]!.owner.name);
  for (const name of mod.traitScope.keys()) if (!out.has(name)) push(name, KIND.iface, "trait");
  for (const v of localsAt(program, path, offset)) push(v.name, KIND.variable, localDesc(v));
  return [...out.values()];
}
