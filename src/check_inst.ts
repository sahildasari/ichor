// Instances of generics must be finitely many (SPEC.md §4): every generic function and type
// is compiled once per distinct list of type arguments. Two things make that set endless, and
// both are reported here as E0331 instead of hanging or overflowing the code generator:
//
//   fn grow<T>(x: T, n: i64) -> i64 { .. grow((x, x), n - 1) }       polymorphic recursion
//   struct Nest<T> { inner: Option<Box<Nest<Nest<T>>>>, v: T }       a type nesting itself at
//                                                                   an ever larger argument
//
// The check walks the instances the way the code generator would, without building bodies,
// and stops at a type nested deeper than MAX_TYPE_DEPTH or after MAX_INSTANCES instances.
// Types are shared DAGs here (`(x, x)` at a huge `x` is two pointers), so everything is
// memoised per type object and nothing prints or flattens a type.

import type { Span } from "./diag.ts";
import type { Checker } from "./check.ts";
import type { TExpr } from "./tast.ts";
import { childExprs } from "./tast.ts";
import type { Type, FnInfo, Program, NominalInfo, TypeParam } from "./types.ts";
import { prune, makeSubst, substType, nominalType } from "./types.ts";
import { resolveTraitCall } from "./traits.ts";

const MAX_TYPE_DEPTH = 48;
export const MAX_INSTANCES = 20000;

/** Structural identity and nesting depth of types, memoised per type object. */
class TypeTable {
  private byObject = new WeakMap<Type, { id: number; depth: number }>();
  private byKey = new Map<string, number>();
  private objectIds = new WeakMap<object, number>();
  private nextObject = 0;

  private objectId(o: object): number {
    let id = this.objectIds.get(o);
    if (id === undefined) {
      id = this.nextObject++;
      this.objectIds.set(o, id);
    }
    return id;
  }

  info(t0: Type): { id: number; depth: number } {
    const t = prune(t0);
    const known = this.byObject.get(t);
    if (known) return known;
    let key: string;
    let depth = 0;
    const kids = (ts: Type[]): string =>
      ts
        .map((x) => {
          const i = this.info(x);
          depth = Math.max(depth, i.depth + 1);
          return i.id;
        })
        .join(",");
    switch (t.k) {
      case "int":
      case "float":
        key = t.name;
        break;
      case "tuple":
        key = `(${kids(t.elems)})`;
        break;
      case "struct":
      case "enum":
        key = `#${this.objectId(t.decl)}<${kids(t.args)}>`;
        break;
      case "app":
        key = `${t.name}<${kids(t.args)}>`;
        break;
      case "fn":
        key = `fn(${t.params.map((p) => p.mode).join(",")};${kids([...t.params.map((p) => p.type), t.ret])}!${kids(t.errs)})`;
        break;
      case "errset":
        key = `!(${kids(t.types)})`;
        break;
      case "param":
      case "var":
      case "proj":
        key = `?${this.objectId(t)}`;
        break;
      default:
        key = t.k;
    }
    let id = this.byKey.get(key);
    if (id === undefined) {
      id = this.byKey.size;
      this.byKey.set(key, id);
    }
    const out = { id, depth };
    this.byObject.set(t, out);
    return out;
  }

  fnId(fn: object): number {
    return this.objectId(fn);
  }
}

interface Site {
  callee: FnInfo;
  typeArgs: Type[];
  span: Span;
}

/** The calls of generic functions in a body. */
function callSites(body: TExpr): Site[] {
  const out: Site[] = [];
  const stack: TExpr[] = [body];
  while (stack.length > 0) {
    const e = stack.pop()!;
    // (a named generic function used as a value is instantiated like a call of it)
    if ((e.kind === "Call" || e.kind === "FnRef") && e.typeArgs.length > 0) out.push({ callee: e.fn, typeArgs: e.typeArgs, span: e.span });
    for (const c of childExprs(e)) stack.push(c);
  }
  return out;
}

function checkFunctions(cx: Checker, program: Program, table: TypeTable): void {
  const sites = new Map<FnInfo, Site[]>();
  const sitesOf = (fn: FnInfo): Site[] => {
    let s = sites.get(fn);
    if (s === undefined) {
      s = fn.body === null ? [] : callSites(fn.body);
      sites.set(fn, s);
    }
    return s;
  };
  const seen = new Set<string>();
  const work: { sites: Site[]; generics: TypeParam[]; args: Type[] }[] = [];
  for (const m of program.modules) {
    for (const fn of m.fns) if (fn.generics.length === 0) work.push({ sites: sitesOf(fn), generics: [], args: [] });
    for (const t of m.tests) if (t.body !== null) work.push({ sites: callSites(t.body), generics: [], args: [] });
  }
  while (work.length > 0) {
    const inst = work.pop()!;
    const subst = inst.generics.length ? makeSubst(inst.generics, inst.args) : null;
    for (const site of inst.sites) {
      let args = site.typeArgs.map((t) => substType(t, subst));
      let callee = site.callee;
      if (callee.trait) {
        // a trait method: the body that runs is the impl's method for this `Self` (traits.ts),
        // as in the code generator
        try {
          ({ fn: callee, typeArgs: args } = resolveTraitCall(callee, args));
        } catch {
          // no impl can be chosen here: only the declaration's own (default) body is followed
        }
      }
      const infos = args.map((a) => table.info(a));
      const key = `${table.fnId(callee)}<${infos.map((i) => i.id).join(",")}>`;
      if (seen.has(key)) continue;
      if (infos.some((i) => i.depth > MAX_TYPE_DEPTH) || seen.size >= MAX_INSTANCES) {
        cx.error(
          "E0331",
          `\`${site.callee.name}\` would need endlessly many instances: this call instantiates it with ever larger (or ever more) type arguments`,
          site.span,
          "generic functions are compiled once per list of type arguments",
        );
        return;
      }
      seen.add(key);
      work.push({ sites: sitesOf(callee), generics: callee.generics, args });
    }
  }
}

function checkTypes(cx: Checker, program: Program, table: TypeTable): void {
  for (const m of program.modules) {
    for (const d of [...m.structs, ...m.enums] as NominalInfo[]) {
      if (d.generics.length === 0) continue;
      // the instances of struct and enum types that a value of `d` contains, through fields,
      // tuples and the built-in collections
      const seen = new Set<number>();
      let own = 0;
      let endless = false;
      const work: Type[] = [nominalType(d)];
      while (work.length > 0 && !endless) {
        const t = prune(work.pop()!);
        if (t.k === "tuple") work.push(...t.elems);
        else if (t.k === "app") work.push(...t.args);
        else if (t.k === "struct" || t.k === "enum") {
          const info = table.info(t);
          if (seen.has(info.id)) continue;
          seen.add(info.id);
          if (t.decl === d) own++;
          if (info.depth > MAX_TYPE_DEPTH || seen.size > 4000) {
            endless = true;
            break;
          }
          const s = t.decl.generics.length ? makeSubst(t.decl.generics, t.args) : null;
          const fields = t.decl.kind === "struct" ? t.decl.fields : t.decl.variants.flatMap((v) => v.fields);
          for (const f of fields) work.push(substType(f.type, s));
        }
      }
      // reported on the types that take part in the growth (they show up at many arguments)
      if (endless && own > 1) {
        cx.error(
          "E0331",
          `\`${d.name}\` would need endlessly many instances: it contains itself at an ever larger type argument`,
          d.span,
          "a generic type may contain itself only at type arguments that do not keep growing",
        );
      }
    }
  }
}

export function checkInstances(cx: Checker, program: Program): void {
  const table = new TypeTable();
  checkTypes(cx, program, table);
  if (cx.diags.hasErrors()) return;
  checkFunctions(cx, program, table);
}
