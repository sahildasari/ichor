// Declarations: collecting items, resolving signatures, derives, recursive types, constants,
// and driving the body checks. Entry point: `checkProgram`.

import type { Span, SourceFile } from "./diag.ts";
import { Diagnostics } from "./diag.ts";
import type * as A from "./ast.ts";
import { Checker } from "./check.ts";
import type { CheckOptions } from "./check.ts";
import { resolveType } from "./check_types.ts";
import { evalConst } from "./consteval.ts";
import { isUpper } from "./parse_pattern.ts";
import { HOST_CAPS } from "./builtins.ts";
import type {
  Type, FnInfo, StructInfo, EnumInfo, ConstInfo, ModuleInfo, Program, NominalInfo, FieldInfo, VariantInfo,
} from "./types.ts";
import { ERROR, UNIT, DERIVABLE, hasTrait, nominalType, prune, typeStr } from "./types.ts";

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

export function checkProgram(ast: A.Module, file: SourceFile, diags: Diagnostics, opts: CheckOptions): Program {
  const mod: ModuleInfo = {
    name: "main",
    file,
    ast,
    items: new Map(),
    variants: new Map(),
    structs: [],
    enums: [],
    consts: [],
    fns: [],
    tests: [],
  };
  const program: Program = { modules: [mod], entry: mod, main: null };
  const cx = new Checker(program, diags, opts);
  const d = new Decls(cx, mod);
  d.collect();
  d.signatures();
  d.derives();
  d.recursion();
  d.constants();
  d.bodies();
  d.entry();
  return program;
}

class Decls {
  cx: Checker;
  mod: ModuleInfo;
  /** functions whose signature uses something not implemented: their bodies are not checked */
  skip = new Set<FnInfo>();
  impls: Extract<A.Item, { kind: "Impl" }>[] = [];
  freeFns: FnInfo[] = [];

  constructor(cx: Checker, mod: ModuleInfo) {
    this.cx = cx;
    this.mod = mod;
  }

  private define(name: A.Ident, info: StructInfo | EnumInfo | FnInfo | ConstInfo): boolean {
    const prev = this.mod.items.get(name.name);
    if (prev || this.cx.aliases.has(name.name)) {
      this.cx.error("E0202", `\`${name.name}\` is defined more than once in this module`, name.span, "duplicate definition");
      return false;
    }
    this.mod.items.set(name.name, info);
    return true;
  }

  private generics(gs: A.GenericParam[], what: string): string[] {
    for (const g of gs) checkCase(this.cx, g.name, true, "generic parameter");
    if (gs.length > 0) this.cx.diags.unimplemented(what, gs[0]!.name.span);
    return gs.map((g) => g.name.name);
  }

  // ------------------------------------------------------------ pass 1: names

  collect(): void {
    const cx = this.cx;
    for (const item of this.mod.ast.items) {
      switch (item.kind) {
        case "Import":
          cx.diags.unimplemented("imports and modules", item.span);
          break;
        case "Struct": {
          checkCase(cx, item.name, true, "struct name");
          const info: StructInfo = {
            kind: "struct",
            name: item.name.name,
            module: this.mod,
            span: item.name.span,
            generics: this.generics(item.generics, "generic types"),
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
            span: item.name.span,
            generics: this.generics(item.generics, "generic types"),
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
            const vi: VariantInfo = {
              kind: "variant",
              name: v.name.name,
              index: info.variants.length,
              shape: v.shape,
              fields: [],
              owner: info,
              span: v.name.span,
            };
            info.variants.push(vi);
            const list = this.mod.variants.get(vi.name);
            if (list) list.push(vi);
            else this.mod.variants.set(vi.name, [vi]);
          }
          break;
        }
        case "TypeAlias": {
          checkCase(cx, item.name, true, "type alias");
          this.generics(item.generics, "generic type aliases");
          if (this.mod.items.has(item.name.name) || cx.aliases.has(item.name.name)) {
            cx.error("E0202", `\`${item.name.name}\` is defined more than once in this module`, item.name.span);
            break;
          }
          cx.aliases.set(item.name.name, { ast: item, type: ERROR, state: item.generics.length ? "done" : "todo" });
          break;
        }
        case "Fn": {
          const info = this.fnInfo(item, null);
          if (this.define(item.name, info)) this.freeFns.push(info);
          break;
        }
        case "Const": {
          checkCase(cx, item.name, true, "constant");
          const info: ConstInfo = {
            kind: "const",
            name: item.name.name,
            module: this.mod,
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
          checkCase(cx, item.name, true, "trait name");
          cx.diags.unimplemented("traits", item.name.span);
          break;
        case "Interface":
          checkCase(cx, item.name, true, "interface name");
          cx.diags.unimplemented("interfaces", item.name.span);
          break;
        case "Impl":
          if (item.trait !== null) cx.diags.unimplemented("trait and interface impls", item.trait.span);
          else this.impls.push(item);
          break;
        case "Test":
          this.mod.tests.push({ kind: "test", name: item.name, module: this.mod, span: item.span, ast: item, body: null });
          break;
        case "Prop":
          cx.diags.unimplemented("property tests", item.span);
          break;
      }
    }
  }

  private fnInfo(item: A.FnDecl, owner: NominalInfo | null): FnInfo {
    const cx = this.cx;
    checkCase(cx, item.name, false, "function name");
    const info: FnInfo = {
      kind: "fn",
      name: item.name.name,
      module: this.mod,
      span: item.name.span,
      owner,
      self: item.self,
      generics: this.generics(item.generics, "generic functions"),
      params: [],
      ret: UNIT,
      uses: [],
      ast: item,
      body: null,
      selfLocal: null,
      paramLocals: [],
    };
    let skip = item.generics.length > 0;
    if (item.errors.length > 0) {
      cx.diags.unimplemented("error sets (`! E`)", item.errors[0]!.span);
      skip = true;
    }
    for (const u of item.uses) {
      const name = u.kind === "TName" && u.path.length === 1 && u.args.length === 0 ? u.path[0]!.name : null;
      if (name !== null && HOST_CAPS.has(name) && !this.mod.items.has(name)) {
        if (info.uses.includes(name)) cx.error("E0202", `capability \`${name}\` is listed more than once`, u.span);
        else info.uses.push(name);
      } else {
        // a user-defined interface (or a mistake: reported once interfaces exist)
        cx.diags.unimplemented("interfaces", u.span);
        skip = true;
      }
    }
    if (item.where.length > 0) {
      cx.diags.unimplemented("`where` clauses", item.where[0]!.name.span);
      skip = true;
    }
    if (skip) this.skip.add(info);
    return info;
  }

  // ------------------------------------------------------------ pass 2: signatures

  private resolveIn(generics: string[], self: Type | null, f: () => void): void {
    const cx = this.cx;
    cx.genericNames = new Set(generics);
    cx.selfTypeForSignature = self;
    try {
      f();
    } finally {
      cx.genericNames = new Set();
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

  private signature(info: FnInfo, self: Type | null): void {
    const cx = this.cx;
    this.resolveIn(info.generics, self, () => {
      const seen = new Set<string>();
      for (const p of info.ast.params) {
        checkCase(cx, p.name, false, "parameter");
        if (seen.has(p.name.name)) {
          cx.error("E0202", `parameter \`${p.name.name}\` is defined more than once`, p.name.span);
        }
        seen.add(p.name.name);
        info.params.push({ name: p.name.name, mode: p.mode, type: resolveType(cx, p.type), span: p.name.span });
      }
      info.ret = info.ast.ret ? resolveType(cx, info.ast.ret) : UNIT;
    });
  }

  signatures(): void {
    const cx = this.cx;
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
    for (const name of cx.aliases.keys()) cx.resolveAlias(name, cx.aliases.get(name)!.ast.name.span);
    for (const f of this.freeFns) {
      this.signature(f, null);
      if (f.ast.body) this.mod.fns.push(f);
    }
    for (const impl of this.impls) {
      const gs = this.generics(impl.generics, "generic impls");
      let owner: NominalInfo | null = null;
      const t = impl.target;
      if (t.kind === "TName" && t.path.length === 1 && t.args.length === 0) {
        const item = this.mod.items.get(t.path[0]!.name);
        if (item && (item.kind === "struct" || item.kind === "enum")) owner = item;
      }
      if (owner === null) {
        let ty: Type = ERROR;
        this.resolveIn(gs, null, () => {
          ty = resolveType(cx, t);
        });
        if (prune(ty).k !== "error") {
          cx.diags.unimplemented(`\`impl\` blocks on \`${typeStr(ty)}\` (only structs and enums of this module)`, t.span);
        }
        continue;
      }
      if (owner.generics.length > 0 || gs.length > 0) continue;
      const selfType = nominalType(owner);
      for (const m of impl.items) {
        if (m.kind === "AssocType") {
          cx.diags.unimplemented("associated types", m.span);
          continue;
        }
        const info = this.fnInfo(m, owner);
        if (owner.methods.has(info.name)) {
          cx.error("E0202", `\`${info.name}\` is defined more than once for \`${owner.name}\``, m.name.span, "duplicate definition");
          continue;
        }
        if (owner.kind === "enum" && owner.variants.some((v) => v.name === info.name)) {
          cx.error("E0202", `\`${info.name}\` is already a variant of \`${owner.name}\``, m.name.span);
          continue;
        }
        owner.methods.set(info.name, info);
        this.signature(info, selfType);
        this.mod.fns.push(info);
      }
    }
  }

  // ------------------------------------------------------------ pass 3: derives

  derives(): void {
    const cx = this.cx;
    for (const decl of [...this.mod.structs, ...this.mod.enums] as NominalInfo[]) {
      for (const d of decl.ast.deriving) {
        if (!DERIVABLE.has(d.name)) {
          cx.error("E0201", `\`${d.name}\` is not a derivable trait`, d.span, "derivable: Eq, Ord, Hash, Show, Copy, Default, Arbitrary");
          continue;
        }
        if (decl.derives.has(d.name)) {
          cx.error("E0202", `\`${d.name}\` is derived more than once`, d.span);
          continue;
        }
        decl.derives.add(d.name);
      }
    }
    for (const decl of [...this.mod.structs, ...this.mod.enums] as NominalInfo[]) {
      if (decl.generics.length > 0) continue;
      const fields: FieldInfo[] =
        decl.kind === "struct" ? decl.fields : decl.variants.flatMap((v) => v.fields);
      for (const d of decl.ast.deriving) {
        if (d.name !== "Copy" && d.name !== "Eq" && d.name !== "Ord" && d.name !== "Show") continue;
        for (const f of fields) {
          if (prune(f.type).k === "error" || hasTrait(f.type, d.name)) continue;
          if (d.name === "Copy") {
            cx.error(
              "E0408",
              `cannot derive \`Copy\` for \`${decl.name}\`: field \`${f.name}\` of type \`${typeStr(f.type)}\` is not \`Copy\``,
              d.span,
            );
          } else {
            cx.error(
              "E0602",
              `cannot derive \`${d.name}\` for \`${decl.name}\`: field \`${f.name}\` of type \`${typeStr(f.type)}\` does not implement \`${d.name}\``,
              d.span,
            );
          }
          decl.derives.delete(d.name);
          break;
        }
      }
    }
  }

  // ------------------------------------------------------------ pass 4: infinite size

  recursion(): void {
    const state = new Map<NominalInfo, "busy" | "done">();
    const visitType = (t0: Type, from: NominalInfo, span: Span): void => {
      const t = prune(t0);
      if (t.k === "tuple") t.elems.forEach((e) => visitType(e, from, span));
      else if (t.k === "struct" || t.k === "enum") visit(t.decl, span);
    };
    const visit = (d: NominalInfo, via: Span | null): void => {
      const s = state.get(d);
      if (s === "done") return;
      if (s === "busy") {
        this.cx.error(
          "E0330",
          `recursive type \`${d.name}\` has infinite size`,
          via ?? d.span,
          "recursive without indirection; use `Box`",
        );
        return;
      }
      state.set(d, "busy");
      const fields = d.kind === "struct" ? d.fields : d.variants.flatMap((v) => v.fields);
      for (const f of fields) visitType(f.type, d, f.span);
      state.set(d, "done");
    };
    for (const d of [...this.mod.structs, ...this.mod.enums] as NominalInfo[]) visit(d, null);
  }

  // ------------------------------------------------------------ pass 5: constants

  constants(): void {
    for (const c of this.mod.consts) evalConst(this.cx, c);
  }

  // ------------------------------------------------------------ pass 6: bodies

  bodies(): void {
    const cx = this.cx;
    for (const f of this.mod.fns) {
      if (this.skip.has(f) || f.ast.body === null) continue;
      const selfType = f.owner ? nominalType(f.owner) : null;
      const isMain = f.owner === null && f.name === "main";
      const caps = new Set(isMain ? HOST_CAPS : f.uses);
      cx.body = { fn: f, test: null, ret: f.ret, loops: [], selfType, caps };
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
      });
      cx.body = null;
    }
    // functions with an unsupported signature are dropped from code generation
    this.mod.fns = this.mod.fns.filter((f) => !this.skip.has(f));
    if (cx.opts.tests) {
      const names = new Set<string>();
      for (const t of this.mod.tests) {
        if (names.has(t.name)) cx.error("E0202", `test "${t.name}" is defined more than once`, t.span);
        names.add(t.name);
        cx.body = { fn: null, test: t, ret: UNIT, loops: [], selfType: null, caps: new Set(["Console"]) };
        cx.scoped(() => {
          t.body = cx.checkBody(t.ast.body, UNIT);
        });
        cx.body = null;
      }
    }
  }

  // ------------------------------------------------------------ pass 7: main

  entry(): void {
    const cx = this.cx;
    const main = this.mod.items.get("main");
    if (!main || main.kind !== "fn") return;
    this.cx.program.main = main;
    if (main.params.length > 0) {
      cx.error("E0307", "`main` takes no parameters", main.ast.params[0]!.name.span);
    }
    if (prune(main.ret).k !== "unit" && prune(main.ret).k !== "error") {
      cx.error("E0307", "`main` must return `()`", main.ast.ret?.span ?? main.span);
    }
  }
}
