// Declarations: collecting items, imports and scopes, signatures, derives, recursive types,
// constants, and driving the body checks. Entry point: `checkProgram`.
//
// Every pass runs over all modules before the next one starts, so modules may import each
// other in cycles: names first, then scopes, then signatures, and bodies last.

import { checkProp } from "./check_prop.ts";
import type { Fix, Span } from "./diag.ts";
import { Diagnostics } from "./diag.ts";
import type * as A from "./ast.ts";
import { didYouMean, showHint } from "./suggest.ts";
import { Checker } from "./check.ts";
import type { CheckOptions } from "./check.ts";
import { resolveType } from "./check_types.ts";
import { evalConst } from "./consteval.ts";
import { checkInstances } from "./check_inst.ts";
import { JSON_ALIAS, jsonImpl } from "./derive_json.ts";
import { implementsTrait } from "./traits.ts";
import { isUpper } from "./parse_pattern.ts";
import { resolveErrorSet } from "./check_errors.ts";
import { resolveUses, resolveInterface, HOST_INTERFACES, hostInterface } from "./check_caps.ts";
import type { LoadResult, LoadedModule } from "./modules.ts";
import {
  TraitDecls, collectTrait, importTrait, finishTraitScope, traitBound, declareTraits, declareImpls, traitSignatures, checkImpls,
} from "./check_traits.ts";
import { checkEscapes } from "./check_closure.ts";
import { noteParamType } from "./check_fnuses.ts";
import { checkShareable } from "./check_task.ts";
import type {
  Type, FnInfo, StructInfo, EnumInfo, ConstInfo, ModuleInfo, Program, NominalInfo, FieldInfo, VariantInfo,
  TypeParam, ItemInfo, AliasInfo, AppName, InterfaceInfo, IfaceImpl, TraitInfo,
} from "./types.ts";
import {
  ERROR, UNIT, STR, DERIVABLE, BOUND_TRAITS, APP_ARITY, hasTrait, nominalType, prune, typeStr, substType, makeSubst, typeEq,
} from "./types.ts";

/** Reports E0105 unless `name` starts with the right case. */
export function checkCase(cx: Checker, name: A.Ident, upper: boolean, what: string): void {
  if (name.name === "_" && !upper) return;
  if (isUpper(name.name) !== upper) {
    cx.error(
      "E0105",
      `${what} \`${name.name}\` must start with ${upper ? "an uppercase letter" : "a lowercase letter or `_`"}`,
      name.span,
    );
  }
}

function sanitize(s: string): string {
  return s.replace(/[^A-Za-z0-9_]/g, "_");
}

export type { Decls };

export function checkProgram(loaded: LoadResult, diags: Diagnostics, opts: CheckOptions): Program {
  const cnames = new Set<string>();
  const infos = new Map<LoadedModule, ModuleInfo>();
  for (const lm of loaded.modules) {
    let cname = sanitize(lm.name);
    for (let n = 2; cnames.has(cname); n++) cname = `${sanitize(lm.name)}_${n}`;
    cnames.add(cname);
    infos.set(lm, {
      name: lm.name,
      cname,
      file: lm.file,
      ast: lm.ast,
      isPrelude: lm.isPrelude,
      pkg: lm.pkg,
      items: new Map(),
      scope: new Map(),
      imports: new Map(),
      traitNames: new Set(),
      traits: new Map(),
      traitScope: new Map(),
      variants: new Map(),
      structs: [],
      enums: [],
      consts: [],
      fns: [],
      tests: [],
    });
  }
  const entry = infos.get(loaded.entry)!;
  const prelude = loaded.prelude ? infos.get(loaded.prelude)! : null;
  const program: Program = {
    modules: [...infos.values()],
    entry,
    main: null,
    prelude,
    lang: { option: null, result: null, ordering: null },
    ext: new Map(),
  };
  const cx = new Checker(program, diags, opts);
  const decls = loaded.modules.map((lm) => new Decls(cx, infos.get(lm)!, lm, infos));
  for (const d of decls) d.collect();
  if (prelude !== null) {
    const lang = (name: string): EnumInfo | null => {
      const item = prelude.items.get(name);
      return item && item.kind === "enum" ? item : null;
    };
    program.lang = { option: lang("Option"), result: lang("Result"), ordering: lang("Ordering") };
  }
  for (const d of decls) d.scopes();
  // every module records its derives before any signature is resolved (bounds of generic
  // types are checked there) and before any derive is validated: types of different modules
  // may refer to each other
  for (const d of decls) d.recordDerives();
  // traits (check_traits.ts): members of every trait, then the header of every impl, before
  // any signature mentions `T.Item` or needs a bound checked
  for (const d of decls) declareTraits(d);
  for (const d of decls) declareImpls(d);
  for (const d of decls) d.signatures();
  for (const d of decls) d.conformance();
  for (const d of decls) checkImpls(d);
  for (const d of decls) d.derives();
  for (const d of decls) d.recursion();
  for (const d of decls) d.constants();
  for (const d of decls) d.bodies();
  checkShareable(cx, program.modules);
  decls.find((d) => d.mod === entry)!.entry();
  // needs complete, error-free bodies: an erroneous call has no meaningful type arguments
  if (!diags.hasErrors()) checkInstances(cx, program);
  return program;
}

type ImplItem = Extract<A.Item, { kind: "Impl" }>;

/** What an `impl` block is for: a struct or enum of this module, or (prelude only) a built-in type. */
type ImplTarget = { decl: NominalInfo } | { key: "str" | AppName };

class Decls {
  cx: Checker;
  mod: ModuleInfo;
  loaded: LoadedModule;
  infos: Map<LoadedModule, ModuleInfo>;
  /** functions whose signature uses something not implemented: their bodies are not checked */
  skip = new Set<FnInfo>();
  impls: ImplItem[] = [];
  freeFns: FnInfo[] = [];
  /** state of the trait passes (check_traits.ts) */
  tr = new TraitDecls();
  /** `impl X for Type`: X may be an interface (handled here) or a trait */
  forImpls: ImplItem[] = [];
  ifaces: InterfaceInfo[] = [];
  /** interface impls of this module, checked against their interface by `conformance` */
  ifaceImpls: { info: IfaceImpl; ast: ImplItem }[] = [];

  constructor(cx: Checker, mod: ModuleInfo, loaded: LoadedModule, infos: Map<LoadedModule, ModuleInfo>) {
    this.cx = cx;
    this.mod = mod;
    this.loaded = loaded;
    this.infos = infos;
  }

  private define(name: A.Ident, info: ItemInfo): boolean {
    if (this.mod.items.has(name.name)) {
      this.cx.error("E0202", `\`${name.name}\` is defined more than once in this module`, name.span, "duplicate definition");
      return false;
    }
    this.mod.items.set(name.name, info);
    return true;
  }

  /** The generic parameters of a declaration, with their bounds on built-in traits. */
  generics(gs: A.GenericParam[]): TypeParam[] {
    const cx = this.cx;
    const out: TypeParam[] = [];
    for (const g of gs) {
      checkCase(cx, g.name, true, "generic parameter");
      if (out.some((p) => p.name === g.name.name)) {
        cx.error("E0202", `generic parameter \`${g.name.name}\` is defined more than once`, g.name.span);
        continue;
      }
      const p: TypeParam = { k: "param", name: g.name.name, bounds: new Set(), span: g.name.span };
      this.bounds(p, g.bounds);
      out.push(p);
    }
    return out;
  }

  private bounds(p: TypeParam, bounds: A.TypeExpr[]): void {
    for (const b of bounds) {
      const name = b.kind === "TName" && b.path.length === 1 && b.args.length === 0 ? b.path[0]!.name : null;
      if (name !== null && (BOUND_TRAITS.has(name) || (name === "Num" && this.mod.isPrelude))) {
        p.bounds.add(name);
      } else {
        // a user trait, an operator trait or `Iterator`: check_traits.ts
        traitBound(this, p, b);
      }
    }
  }

  // ------------------------------------------------------------ pass 1: names

  collect(): void {
    const cx = this.cx;
    cx.mod = this.mod;
    for (const item of this.mod.ast.items) {
      switch (item.kind) {
        case "Import":
          break; // see scopes()
        case "Struct": {
          checkCase(cx, item.name, true, "struct name");
          const info: StructInfo = {
            kind: "struct",
            name: item.name.name,
            module: this.mod,
            pub: item.pub,
            span: item.name.span,
            generics: this.generics(item.generics),
            fields: [],
            derives: new Set(),
            methods: new Map(),
            ast: item,
          };
          if (this.define(item.name, info)) this.mod.structs.push(info);
          break;
        }
        case "Enum": {
          checkCase(cx, item.name, true, "enum name");
          const info: EnumInfo = {
            kind: "enum",
            name: item.name.name,
            module: this.mod,
            pub: item.pub,
            span: item.name.span,
            generics: this.generics(item.generics),
            variants: [],
            derives: new Set(),
            methods: new Map(),
            ast: item,
          };
          if (!this.define(item.name, info)) break;
          this.mod.enums.push(info);
          const seen = new Set<string>();
          for (const v of item.variants) {
            checkCase(cx, v.name, true, "enum variant");
            if (seen.has(v.name.name)) {
              cx.error("E0202", `variant \`${v.name.name}\` is defined more than once in \`${info.name}\``, v.name.span);
              continue;
            }
            seen.add(v.name.name);
            info.variants.push({
              kind: "variant",
              name: v.name.name,
              index: info.variants.length,
              shape: v.shape,
              fields: [],
              owner: info,
              span: v.name.span,
            });
          }
          break;
        }
        case "TypeAlias": {
          checkCase(cx, item.name, true, "type alias");
          if (item.generics.length > 0) cx.diags.unimplemented("generic type aliases", item.generics[0]!.name.span);
          const info: AliasInfo = {
            kind: "alias",
            name: item.name.name,
            module: this.mod,
            pub: item.pub,
            span: item.name.span,
            ast: item,
            type: ERROR,
            state: item.generics.length ? "done" : "todo",
          };
          this.define(item.name, info);
          break;
        }
        case "Fn": {
          const info = this.fnInfo(item, null, []);
          if (this.define(item.name, info)) this.freeFns.push(info);
          break;
        }
        case "Const": {
          checkCase(cx, item.name, true, "constant");
          const info: ConstInfo = {
            kind: "const",
            name: item.name.name,
            module: this.mod,
            pub: item.pub,
            span: item.name.span,
            type: ERROR,
            value: null,
            state: "todo",
            ast: item,
          };
          if (this.define(item.name, info)) this.mod.consts.push(info);
          break;
        }
        case "Trait":
          collectTrait(this, item);
          break;
        case "Interface": {
          checkCase(cx, item.name, true, "interface name");
          const info: InterfaceInfo = {
            kind: "interface",
            name: item.name.name,
            module: this.mod,
            pub: item.pub,
            span: item.name.span,
            methods: new Map(),
            impls: new Map(),
            ast: item,
          };
          if (!this.define(item.name, info)) break;
          this.ifaces.push(info);
          for (const m of item.methods) {
            const fn = this.fnInfo(m, null, []);
            fn.ownerName = info.name;
            if (info.methods.has(fn.name)) {
              cx.error("E0202", `\`${fn.name}\` is declared more than once in \`${info.name}\``, m.name.span);
              continue;
            }
            if (m.body !== null) cx.diags.unimplemented("default bodies of interface methods", m.name.span);
            if (m.generics.length > 0) cx.diags.unimplemented("generic interface methods", m.generics[0]!.name.span);
            if (m.uses.length > 0) cx.diags.unimplemented("`uses` on an interface method (put it on the impl's method)", m.uses[0]!.span);
            info.methods.set(fn.name, fn);
          }
          break;
        }
        case "Impl":
          if (item.trait !== null) this.tr.impls.push(item);
          // `impl X for T`: X is a trait (check_traits.ts `declareImpls`) or an interface
          // (`signatures` below); each side skips the other's
          if (item.trait !== null) this.forImpls.push(item);
          else this.impls.push(item);
          break;
        case "Test":
          this.mod.tests.push({ kind: "test", name: item.name, module: this.mod, span: item.span, ast: item, body: null });
          break;
        case "Prop":
          this.mod.tests.push({ kind: "test", name: item.name, module: this.mod, span: item.span, ast: item, body: null, prop: { params: [] } });
          break;
      }
    }
  }

  /**
   * A function or method. `implGenerics` are the parameters of the enclosing `impl`: every
   * method gets its own copy, so a `where` clause can add bounds for that method alone.
   */
  fnInfo(item: A.FnDecl, target: ImplTarget | null, implGenerics: A.GenericParam[]): FnInfo {
    const cx = this.cx;
    checkCase(cx, item.name, false, "function name");
    const own = this.generics(item.generics);
    const impl = this.generics(implGenerics);
    for (const p of own) {
      if (impl.some((q) => q.name === p.name)) {
        cx.error("E0202", `generic parameter \`${p.name}\` is already a parameter of the \`impl\``, p.span);
      }
    }
    const generics = [...impl, ...own.filter((p) => !impl.some((q) => q.name === p.name))];
    for (const w of item.where) {
      const p = generics.find((g) => g.name === w.name.name);
      if (p) this.bounds(p, w.bounds);
      else cx.error("E0201", `\`where\` names \`${w.name.name}\`, which is not a generic parameter here`, w.name.span);
    }
    let selfType: Type | null = null;
    let ownerName: string | null = null;
    if (target !== null && "decl" in target) {
      selfType = nominalType(target.decl, impl);
      ownerName = target.decl.name;
    } else if (target !== null) {
      selfType = target.key === "str" ? STR : { k: "app", name: target.key, args: impl };
      ownerName = target.key;
    }
    const info: FnInfo = {
      kind: "fn",
      name: item.name.name,
      module: this.mod,
      pub: item.pub,
      span: item.name.span,
      owner: target !== null && "decl" in target ? target.decl : null,
      ownerName,
      selfType,
      self: item.self,
      generics,
      implGenerics: impl.length,
      params: [],
      ret: UNIT,
      uses: [],
      errors: [],
      ast: item,
      body: null,
      selfLocal: null,
      paramLocals: [],
    };
    return info;
  }

  // ------------------------------------------------------------ pass 2: imports and scopes

  scopes(): void {
    const cx = this.cx;
    const mod = this.mod;
    cx.mod = mod;
    const scope = mod.scope;
    const variants = mod.variants;
    const addVariants = (e: EnumInfo, replace: boolean): void => {
      for (const v of e.variants) {
        const list = variants.get(v.name);
        if (list && !replace) {
          if (!list.includes(v)) list.push(v);
        } else variants.set(v.name, [v]);
      }
    };
    // the module's own items win over everything else
    for (const [name, item] of mod.items) scope.set(name, item);
    for (const e of mod.enums) addVariants(e, false);
    // a constant and a variant are both values named in the module's scope
    for (const e of mod.enums) {
      for (const v of e.variants) {
        const other = mod.items.get(v.name);
        if (other && other.kind === "const") {
          const later = other.span.start > v.span.start ? other.span : v.span;
          cx.error("E0202", `\`${v.name}\` is defined more than once in this module`, later, `it is both a constant and a variant of \`${e.name}\``);
        }
      }
    }
    const importedEnums: EnumInfo[] = [];
    const importedVariants: VariantInfo[] = [];
    for (const item of mod.ast.items) {
      if (item.kind !== "Import") continue;
      const target = this.loaded.imports.get(item);
      if (!target) continue; // not found: reported by the loader
      const tm = this.infos.get(target)!;
      if (item.names === null) {
        const alias = item.alias ?? item.path[item.path.length - 1]!;
        checkCase(cx, alias, false, "module name");
        if (mod.imports.has(alias.name) || mod.items.has(alias.name)) {
          cx.error("E0202", `\`${alias.name}\` is defined more than once in this module`, alias.span, "use `as` to give the import another name");
          continue;
        }
        mod.imports.set(alias.name, tm);
        continue;
      }
      for (const name of item.names) {
        const found = tm.items.get(name.name);
        if (!found && importTrait(cx, mod, tm, name)) continue;
        if (!found) {
          // a variant is a constructor in its enum's module scope: it can be imported by name
          const vs = tm.enums.flatMap((e) => e.variants.filter((v) => v.name === name.name));
          const usable = vs.filter((v) => v.owner.pub || tm === mod);
          if (usable.length > 0) {
            const other = scope.get(name.name);
            if (other && other.kind === "const") {
              cx.error("E0202", `\`${name.name}\` is defined more than once in this module`, name.span, "the import clashes with another definition");
              continue;
            }
            importedVariants.push(...usable);
            continue;
          }
          if (vs.length > 0) {
            cx.error("E0203", `cannot import \`${name.name}\`: its enum \`${vs[0]!.owner.name}\` is private to module \`${tm.name}\``, name.span, "mark the enum `pub`");
            continue;
          }
          cx.error("E0203", `import not found: module \`${tm.name}\` has no item \`${name.name}\``, name.span, didYouMean(name.name, [...tm.items].filter(([, i]) => i.pub).map(([n]) => n)));
          continue;
        }
        if (!found.pub && tm !== mod) {
          cx.error("E0203", `cannot import \`${name.name}\`: it is private to module \`${tm.name}\``, name.span, "mark it `pub`");
          continue;
        }
        const prev = scope.get(name.name);
        if (prev && prev !== found) {
          cx.error("E0202", `\`${name.name}\` is defined more than once in this module`, name.span, "the import clashes with another definition");
          continue;
        }
        scope.set(name.name, found);
        if (found.kind === "enum") importedEnums.push(found);
      }
    }
    for (const e of importedEnums) addVariants(e, false);
    for (const v of importedVariants) {
      const list = variants.get(v.name);
      if (!list) variants.set(v.name, [v]);
      else if (!list.includes(v)) list.push(v);
    }
    // the prelude is the outermost scope: anything above hides it
    const prelude = cx.program.prelude;
    if (prelude !== null && prelude !== mod) {
      for (const [name, item] of prelude.items) {
        if (!item.pub) continue;
        // a variant is a name of its own: hiding the enum's type name does not hide it
        if (item.kind === "enum") {
          for (const v of item.variants) if (!variants.has(v.name)) variants.set(v.name, [v]);
        }
        if (!scope.has(name)) scope.set(name, item);
      }
    }
    finishTraitScope(cx, mod);
  }

  // ------------------------------------------------------------ pass 3: signatures

  resolveIn(generics: TypeParam[], self: Type | null, f: () => void): void {
    const cx = this.cx;
    cx.typeParams = new Map(generics.map((g) => [g.name, g]));
    cx.selfTypeForSignature = self;
    const mark = cx.inferenceMark();
    try {
      f();
    } finally {
      cx.finishInference(mark);
      cx.typeParams = new Map();
      cx.selfTypeForSignature = null;
    }
  }

  private fields(
    decls: { name: A.Ident | null; type: A.TypeExpr }[],
    what: string,
  ): FieldInfo[] {
    const cx = this.cx;
    const out: FieldInfo[] = [];
    const seen = new Set<string>();
    decls.forEach((f, i) => {
      const name = f.name ? f.name.name : String(i);
      if (f.name) {
        checkCase(cx, f.name, false, "field");
        if (seen.has(name)) {
          cx.error("E0202", `field \`${name}\` is defined more than once in ${what}`, f.name.span);
          return;
        }
        seen.add(name);
      }
      out.push({ name, type: resolveType(cx, f.type), index: out.length, span: f.name ? f.name.span : f.type.span });
    });
    return out;
  }

  signature(info: FnInfo): void {
    const cx = this.cx;
    this.resolveIn(info.generics, info.selfType, () => {
      const seen = new Set<string>();
      for (const p of info.ast.params) {
        checkCase(cx, p.name, false, "parameter");
        if (seen.has(p.name.name)) {
          cx.error("E0202", `parameter \`${p.name.name}\` is defined more than once`, p.name.span);
        }
        seen.add(p.name.name);
        noteParamType(p.mode, p.type);
        info.params.push({ name: p.name.name, mode: p.mode, type: resolveType(cx, p.type), span: p.name.span });
      }
      info.ret = info.ast.ret ? resolveType(cx, info.ast.ret) : UNIT;
      info.errors = resolveErrorSet(cx, info.ast.errors);
      info.uses = resolveUses(cx, info.ast.uses);
    });
  }

  /**
   * The target of an inherent `impl`. A generic type is implemented for all its arguments at
   * once: `impl<T> Stack<T>` must name each parameter of the `impl` exactly once, in order.
   */
  private implTarget(impl: ImplItem): ImplTarget | null {
    const cx = this.cx;
    const t = impl.target;
    if (t.kind !== "TName" || t.path.length !== 1) {
      resolveType(cx, t);
      cx.diags.unimplemented("`impl` blocks on anything but a struct or enum of this module", t.span);
      return null;
    }
    const name = t.path[0]!.name;
    const own = this.mod.items.get(name);
    let target: ImplTarget;
    let arity: number;
    if (own && (own.kind === "struct" || own.kind === "enum")) {
      target = { decl: own };
      arity = own.generics.length;
    } else if (this.mod.isPrelude && !own && (name === "str" || Object.hasOwn(APP_ARITY, name))) {
      target = { key: name as "str" | AppName };
      arity = name === "str" ? 0 : APP_ARITY[name as AppName];
    } else {
      this.resolveIn(this.generics(impl.generics), null, () => {
        const ty = resolveType(cx, t);
        if (prune(ty).k !== "error") {
          cx.diags.unimplemented(`\`impl\` blocks on \`${typeStr(ty)}\` (only structs and enums of this module; a trait can add methods to any type)`, t.span);
        }
      });
      return null;
    }
    if (t.args.length !== arity) {
      cx.error(
        "E0303",
        arity === 0
          ? `type \`${name}\` takes no generic arguments`
          : `type \`${name}\` takes ${arity} generic argument${arity === 1 ? "" : "s"}, found ${t.args.length}`,
        t.span,
        arity === 0 ? "" : `write \`impl<${"TUVW".slice(0, arity).split("").join(", ")}> ${name}<${"TUVW".slice(0, arity).split("").join(", ")}>\``,
      );
      return null;
    }
    const plain = t.args.every(
      (a, i) => a.kind === "TName" && a.path.length === 1 && a.args.length === 0 && a.path[0]!.name === impl.generics[i]?.name.name,
    );
    if (!plain || impl.generics.length !== arity) {
      cx.diags.unimplemented(
        `\`impl\` blocks for particular type arguments: write \`impl<T> ${name}<T>\`, naming each parameter of the \`impl\` once, in order`,
        t.span,
      );
      return null;
    }
    return target;
  }

  signatures(): void {
    const cx = this.cx;
    cx.mod = this.mod;
    for (const s of this.mod.structs) {
      this.resolveIn(s.generics, null, () => {
        s.fields = this.fields(s.ast.fields, `struct \`${s.name}\``);
      });
    }
    for (const e of this.mod.enums) {
      this.resolveIn(e.generics, null, () => {
        for (const v of e.variants) {
          const vd = e.ast.variants.find((x) => x.name.name === v.name)!;
          v.fields = this.fields(vd.fields, `variant \`${v.name}\``);
        }
      });
    }
    for (const item of this.mod.items.values()) {
      if (item.kind === "alias") cx.resolveAlias(item, item.span);
    }
    for (const f of this.freeFns) {
      this.signature(f);
      if (f.ast.body) this.mod.fns.push(f);
    }
    for (const i of this.ifaces) for (const m of i.methods.values()) this.signature(m);
    for (const impl of this.forImpls) {
      const iface = resolveInterface(cx, impl.trait!, true);
      // (an impl of a trait, or of an unknown name, was handled by `declareImpls`)
      if (iface !== null) this.ifaceImpl(impl, iface);
    }
    for (const impl of this.impls) {
      const target = this.implTarget(impl);
      if (target === null) continue;
      const methods = "decl" in target ? target.decl.methods : this.extTable(target.key);
      const ownerName = "decl" in target ? target.decl.name : target.key;
      for (const m of impl.items) {
        if (m.kind === "AssocType") {
          cx.diags.unimplemented("associated types", m.span);
          continue;
        }
        const info = this.fnInfo(m, target, impl.generics);
        if (methods.has(info.name)) {
          cx.error("E0202", `\`${info.name}\` is defined more than once for \`${ownerName}\``, m.name.span, "duplicate definition");
          continue;
        }
        if ("decl" in target && target.decl.kind === "enum" && target.decl.variants.some((v) => v.name === info.name)) {
          cx.error("E0202", `\`${info.name}\` is already a variant of \`${ownerName}\``, m.name.span);
          continue;
        }
        methods.set(info.name, info);
        this.signature(info);
        this.mod.fns.push(info);
      }
    }
    traitSignatures(this);
  }

  /** `impl Interface for Type` (SPEC.md §9): records the impl and its methods. */
  private ifaceImpl(impl: ImplItem, iface: InterfaceInfo): void {
    const cx = this.cx;
    if (impl.generics.length > 0) {
      cx.diags.unimplemented("generic interface impls", impl.generics[0]!.name.span);
      return;
    }
    const tn = impl.target;
    const own = tn.kind === "TName" && tn.path.length === 1 ? this.mod.items.get(tn.path[0]!.name) : undefined;
    if (!(own && (own.kind === "struct" || own.kind === "enum")) && iface.module !== this.mod) {
      const t = resolveType(cx, tn);
      if (prune(t).k !== "error") {
        cx.error(
          "E0603",
          `orphan impl: neither the interface \`${iface.name}\` nor the type \`${typeStr(t)}\` is declared in this module`,
          tn.span,
        );
      }
      return;
    }
    const target = this.implTarget(impl);
    if (target === null) return;
    if (!("decl" in target) || target.decl.generics.length > 0) {
      cx.diags.unimplemented("interface impls for built-in or generic types", tn.span);
      return;
    }
    const decl = target.decl;
    if (iface.impls.has(decl)) {
      cx.error("E0604", `\`${iface.name}\` is implemented more than once for \`${decl.name}\``, impl.trait!.span, "duplicate impl");
      return;
    }
    const info: IfaceImpl = { iface, decl, methods: new Map(), uses: [], span: impl.trait!.span };
    iface.impls.set(decl, info);
    for (const m of impl.items) {
      if (m.kind === "AssocType") {
        cx.error("E0601", "an interface impl has no associated types", m.span);
        continue;
      }
      const fn = this.fnInfo(m, target, []);
      // the impl's methods are not methods of the type: they are reached through the interface
      fn.ownerName = `${iface.name} for ${decl.name}`;
      if (info.methods.has(fn.name)) {
        cx.error("E0202", `\`${fn.name}\` is defined more than once in this impl`, m.name.span, "duplicate definition");
        continue;
      }
      info.methods.set(fn.name, fn);
      this.signature(fn);
      if (m.body !== null) this.mod.fns.push(fn);
      for (const u of fn.uses) if (!info.uses.includes(u)) info.uses.push(u);
    }
    this.ifaceImpls.push({ info, ast: impl });
  }

  /** Pass 3b: every interface impl has exactly the interface's methods, with matching signatures (E0601). */
  conformance(): void {
    const cx = this.cx;
    cx.mod = this.mod;
    for (const { info, ast } of this.ifaceImpls) {
      const iface = info.iface;
      const missing = [...iface.methods.keys()].filter((n) => !info.methods.has(n));
      if (missing.length > 0) {
        cx.error(
          "E0601",
          `\`impl ${iface.name} for ${info.decl.name}\` is missing ${missing.map((n) => `\`${n}\``).join(", ")}`,
          ast.trait!.span,
          "every method of the interface must be implemented",
        );
      }
      for (const m of info.methods.values()) {
        const want = iface.methods.get(m.name);
        const bad = (msg: string, label = ""): void => cx.error("E0601", `method \`${m.name}\`: ${msg}`, m.span, label);
        if (!want) {
          bad(`the interface \`${iface.name}\` has no such method`);
          continue;
        }
        if (m.ast.body === null) bad("an impl method needs a body");
        if (m.generics.length > 0) bad("an impl method of an interface cannot be generic");
        if (m.self !== "read" && m.self !== "inout") {
          bad("a method of an interface impl takes `self` or `inout self`", m.self === null ? "add a receiver" : "a handler is borrowed, never consumed");
        }
        if (m.params.length !== want.params.length) {
          bad(`the interface declares ${want.params.length} parameter(s), found ${m.params.length}`);
          continue;
        }
        m.params.forEach((p, i) => {
          const w = want.params[i]!;
          if (p.mode !== w.mode || !typeEq(p.type, w.type)) {
            const show = (q: typeof p): string => `${q.mode === "read" ? "" : q.mode + " "}${typeStr(q.type)}`;
            bad(`parameter \`${p.name}\` is \`${show(p)}\`, the interface declares \`${show(w)}\``);
          }
        });
        if (!typeEq(m.ret, want.ret)) bad(`it returns \`${typeStr(m.ret)}\`, the interface declares \`${typeStr(want.ret)}\``);
        for (const e of m.errors) {
          if (!want.errors.some((w) => typeEq(w, e))) {
            bad(`it can fail with \`${typeStr(e)}\`, which the interface method does not declare`);
          }
        }
      }
    }
  }

  private extTable(key: string): Map<string, FnInfo> {
    let t = this.cx.program.ext.get(key);
    if (!t) this.cx.program.ext.set(key, (t = new Map()));
    return t;
  }

  // ------------------------------------------------------------ pass 4: derives

  recordDerives(): void {
    const cx = this.cx;
    cx.mod = this.mod;
    for (const decl of [...this.mod.structs, ...this.mod.enums] as NominalInfo[]) {
      let json = false;
      for (const d of decl.ast.deriving) {
        if (d.name === "Json") {
          if (json) cx.error("E0202", "`Json` is derived more than once", d.span);
          else this.recordJson(decl, d);
          json = true;
          continue;
        }
        if (!DERIVABLE.has(d.name)) {
          cx.error("E0201", `\`${d.name}\` is not a derivable trait`, d.span, "derivable: Eq, Ord, Hash, Show, Copy, Default, Arbitrary, Json");
          continue;
        }
        if (decl.derives.has(d.name)) {
          cx.error("E0202", `\`${d.name}\` is derived more than once`, d.span);
          continue;
        }
        decl.derives.add(d.name);
      }
    }
  }

  /** `deriving Json`: an impl of `JsonType` of `std.json`, which the module has to import. */
  private recordJson(decl: NominalInfo, at: A.Ident): void {
    const cx = this.cx;
    const json = [...this.loaded.imports.values()].find((m) => m.name === "std.json");
    if (json === undefined) {
      cx.error("E0201", "`deriving Json` needs the module `std.json`", at.span, { label: "add `import std.json`", fix: addImport(at.span.file, cx.mod.ast, "std.json") });
      return;
    }
    if (decl.kind === "enum" && decl.variants.length === 0) {
      cx.error("E0602", `cannot derive \`Json\` for \`${decl.name}\`: it has no variants`, at.span);
      return;
    }
    this.mod.imports.set(JSON_ALIAS, this.infos.get(json)!);
    const impl = jsonImpl(decl.ast, at.span);
    this.tr.impls.push(impl);
    this.tr.derived.set(impl, { decl, fns: [] });
  }

  /** Every field of a type that derives `Json` must have a JSON form itself. */
  private validateJson(): void {
    const cx = this.cx;
    for (const [impl, { decl, fns }] of this.tr.derived) {
      const trait = this.mod.imports.get(JSON_ALIAS)!.traits.get("JsonType")!;
      const fields = decl.kind === "struct" ? decl.fields : decl.variants.flatMap((v) => v.fields);
      // a generic parameter counts as having a JSON form, as in the impl
      const bounds = decl.generics.map((g) => g.traits);
      for (const g of decl.generics) g.traits = [...(g.traits ?? []), trait];
      const bad = fields.find((f) => !implementsTrait(f.type, trait));
      decl.generics.forEach((g, i) => (g.traits = bounds[i]));
      if (bad === undefined) continue;
      for (const f of fns) this.skip.add(f);
      cx.error(
        "E0602",
        `cannot derive \`Json\` for \`${decl.name}\`: field \`${bad.name}\` of type \`${typeStr(bad.type)}\` has no JSON form`,
        impl.span,
        this.jsonHint(bad.type, trait),
      );
    }
  }

  /** Why a type has no JSON form: looks for the innermost part that is to blame. */
  private jsonHint(type: Type, trait: TraitInfo): string {
    const t = prune(type);
    if (t.k === "app" && t.name === "Map" && prune(t.args[0]!).k !== "str") return "the keys of the `Map` must be `str`";
    const parts = t.k === "tuple" ? t.elems : t.k === "app" || t.k === "struct" || t.k === "enum" ? t.args : [];
    const bad = parts.find((p) => !implementsTrait(p, trait));
    if (bad !== undefined) return this.jsonHint(bad, trait);
    if ((t.k === "struct" || t.k === "enum") && !t.decl.module.isPrelude) return `add \`deriving Json\` to \`${t.decl.name}\``;
    return t.k === "tuple" && t.elems.length > 3 ? "only a tuple of two or three has one" : "";
  }

  derives(): void {
    const cx = this.cx;
    cx.mod = this.mod;
    this.validateJson();
    for (const decl of [...this.mod.structs, ...this.mod.enums] as NominalInfo[]) {
      for (const d of decl.ast.deriving) {
        const trait = d.name;
        if (trait !== "Copy" && trait !== "Eq" && trait !== "Ord" && trait !== "Show" && trait !== "Hash" && trait !== "Default" && trait !== "Arbitrary") continue;
        // `Default` of an enum is its first variant: only that variant's fields matter
        const fields: FieldInfo[] =
          decl.kind === "struct"
            ? decl.fields
            : trait === "Default"
              ? decl.variants[0]?.fields ?? []
              : decl.variants.flatMap((v) => v.fields);
        if (trait === "Default" && decl.kind === "enum" && decl.variants.length === 0) {
          cx.error("E0602", `cannot derive \`Default\` for \`${decl.name}\`: it has no variants`, d.span);
          decl.derives.delete(trait);
          continue;
        }
        for (const f of fields) {
          // a generic parameter counts as having the trait: `Pair<A, B>` is `Eq` when `A` and `B` are
          if (prune(f.type).k === "error" || hasTrait(f.type, trait, true)) continue;
          if (trait === "Copy") {
            cx.error(
              "E0408",
              `cannot derive \`Copy\` for \`${decl.name}\`: field \`${f.name}\` of type \`${typeStr(f.type)}\` is not \`Copy\``,
              d.span,
            );
          } else {
            cx.error(
              "E0602",
              `cannot derive \`${trait}\` for \`${decl.name}\`: field \`${f.name}\` of type \`${typeStr(f.type)}\` does not implement \`${trait}\``,
              d.span,
            );
          }
          decl.derives.delete(trait);
          break;
        }
      }
    }
  }

  // ------------------------------------------------------------ pass 5: infinite size

  /**
   * A type has infinite size when it contains itself without indirection. Fields are followed
   * through tuples and through other structs and enums with their type arguments filled in
   * (`Option<Node>` holds a `Node`); `Box`, `List`, `Map` and `Set` stop the walk.
   */
  recursion(): void {
    const busy = new Set<string>();
    const done = new Set<string>();
    let reported = false;
    // `span` is the field of the declaration under test through which the walk left it:
    // that is where the cycle is reported, also when it closes inside another type
    const visitType = (t0: Type, span: Span, depth: number): void => {
      const t = prune(t0);
      if (t.k === "tuple") t.elems.forEach((e) => visitType(e, span, depth));
      else if (t.k === "struct" || t.k === "enum") visit(t, span, depth + 1);
    };
    const visit = (t: Extract<Type, { k: "struct" | "enum" }>, via: Span | null, depth: number): void => {
      const d = t.decl;
      const key = `${d.module.name}.${typeStr(t)}`;
      if (done.has(key) || reported) return;
      if (busy.has(key) || depth > 48) {
        reported = true;
        this.cx.error(
          "E0330",
          `recursive type \`${d.name}\` has infinite size`,
          via ?? d.span,
          "recursive without indirection; use `Box`",
        );
        return;
      }
      busy.add(key);
      const s = d.generics.length ? makeSubst(d.generics, t.args) : null;
      const fields = d.kind === "struct" ? d.fields : d.variants.flatMap((v) => v.fields);
      for (const f of fields) visitType(substType(f.type, s), via ?? f.span, depth);
      busy.delete(key);
      done.add(key);
    };
    for (const d of [...this.mod.structs, ...this.mod.enums] as NominalInfo[]) {
      reported = false;
      visit(nominalType(d), null, 0);
    }
  }

  // ------------------------------------------------------------ pass 6: constants

  constants(): void {
    this.cx.mod = this.mod;
    for (const c of this.mod.consts) evalConst(this.cx, c);
  }

  // ------------------------------------------------------------ pass 7: bodies

  bodies(): void {
    const cx = this.cx;
    cx.mod = this.mod;
    const isEntry = this.mod === cx.program.entry;
    for (const f of this.mod.fns) {
      if (this.skip.has(f) || f.ast.body === null) continue;
      const selfType = f.selfType;
      const isMain = isEntry && f.owner === null && f.ownerName === null && f.name === "main";
      if (isMain) {
        // `main` implicitly uses every host interface; the runtime supplies the handlers
        const hosts = HOST_INTERFACES.map((n) => hostInterface(cx, n)).filter((h): h is InterfaceInfo => h !== null);
        f.uses = [...hosts, ...f.uses.filter((u) => !hosts.includes(u))];
      }
      const caps = new Set(f.uses);
      cx.body = { fn: f, test: null, ret: f.ret, loops: [], selfType, caps, errors: f.errors };
      cx.typeParams = new Map(f.generics.map((g) => [g.name, g]));
      cx.scoped(() => {
        if (f.self !== null && selfType !== null) {
          f.selfLocal = cx.newLocal("self", selfType, f.self === "inout", "self", f.ast.selfSpan ?? f.span, f.self);
          cx.declare(f.selfLocal);
        }
        for (const p of f.params) {
          const local = cx.newLocal(p.name, p.type, p.mode === "inout", "param", p.span, p.mode);
          f.paramLocals.push(local);
          cx.declare(local);
        }
        f.body = cx.checkBody(f.ast.body!, f.ret);
        checkEscapes(cx, f.body);
      });
      cx.typeParams = new Map();
      cx.body = null;
    }
    // functions with an unsupported signature are dropped from code generation
    this.mod.fns = this.mod.fns.filter((f) => !this.skip.has(f));
    if (cx.opts.tests && isEntry) {
      const names = new Set<string>();
      for (const t of this.mod.tests) {
        if (names.has(t.name)) cx.error("E0202", `test "${t.name}" is defined more than once`, t.span);
        names.add(t.name);
        const console = hostInterface(cx, "Console");
        if (t.ast.kind === "Prop") {
          checkProp(cx, t, t.ast, console ? [console] : []);
          continue;
        }
        const ast = t.ast;
        cx.body = { fn: null, test: t, ret: UNIT, loops: [], selfType: null, caps: new Set(console ? [console] : []), anyError: true };
        cx.scoped(() => {
          t.body = cx.checkBody(ast.body, UNIT);
          checkEscapes(cx, t.body);
        });
        cx.body = null;
      }
    }
  }

  // ------------------------------------------------------------ pass 8: main

  entry(): void {
    const cx = this.cx;
    const main = this.mod.items.get("main");
    if (!main || main.kind !== "fn") return;
    this.cx.program.main = main;
    if (main.generics.length > 0) {
      cx.error("E0307", "`main` cannot be generic", main.span);
    }
    if (main.params.length > 0) {
      cx.error("E0307", "`main` takes no parameters", main.ast.params[0]!.name.span);
    }
    if (prune(main.ret).k !== "unit" && prune(main.ret).k !== "error") {
      cx.error("E0307", "`main` must return `()`", main.ast.ret?.span ?? main.span);
    }
    // an error escaping `main` is printed with its `Show` text (SPEC.md §8)
    main.errors.forEach((e, i) => {
      if (!hasTrait(e, "Show")) {
        cx.error(
          "E0602",
          `\`${typeStr(e)}\` does not implement \`Show\`, needed to report an error that escapes \`main\``,
          main.ast.errors[i]?.span ?? main.span,
          showHint(e),
        );
      }
    });
  }
}

/** `import NAME` on a line of its own: after the other imports, else below the comment that opens the file. */
function addImport(file: Span["file"], ast: A.Module, name: string): Fix {
  const { text } = file;
  const last = ast.items.filter((i) => i.kind === "Import").at(-1);
  let at = 0;
  if (last !== undefined) {
    const end = text.indexOf("\n", last.span.end);
    at = end < 0 ? text.length : end + 1;
  } else {
    // a comment with an empty line under it is about the file, not about its first item
    const header = /^(?:\/\/.*\n)+\r?\n/.exec(text);
    if (header !== null) at = header[0].length;
  }
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const line = `import ${name}${newline}`;
  return { title: `Add \`import ${name}\``, span: { file, start: at, end: at }, text: last === undefined ? line + newline : line };
}
