// Checking of patterns (SPEC.md §5) against the type they are matched with.

import { f32FromDecimal } from "./f32.ts";
import type * as A from "./ast.ts";
import { didYouMean } from "./suggest.ts";
import type { Checker } from "./check.ts";
import { resolvePath, instNominal } from "./check_expr.ts";
import { evalConst } from "./consteval.ts";
import type { TPat, LocalVar } from "./tast.ts";
import type { Type, VariantInfo, StructInfo, FieldInfo, ConstValue, StructType, EnumType, NominalInfo } from "./types.ts";
import { prune, unify, typeStr, typeEq, intMin, intMax, fieldTypeIn, ERROR, I64, F64 } from "./types.ts";

export type Bindings = Map<string, LocalVar>;

/** Puts the bindings of a checked pattern into the current scope. */
export function declareBindings(cx: Checker, binds: Bindings): void {
  for (const local of binds.values()) cx.declare(local);
}

/**
 * Checks `pat` against values of type `type`. New bindings are added to `binds` (the caller
 * declares them); `mutable` makes them assignable (`var (a, b) = ..`).
 */
export function checkPattern(
  cx: Checker,
  pat: A.Pattern,
  type: Type,
  binds: Bindings,
  mutable: boolean,
  origin: LocalVar["origin"] = "pattern",
): TPat {
  return new PatCx(cx, binds, mutable, origin, null).check(pat, type);
}

class PatCx {
  cx: Checker;
  binds: Bindings;
  mutable: boolean;
  origin: LocalVar["origin"];
  /** inside a later alternative of an or-pattern: the bindings of the first alternative */
  reuse: Bindings | null;

  constructor(cx: Checker, binds: Bindings, mutable: boolean, origin: LocalVar["origin"], reuse: Bindings | null) {
    this.cx = cx;
    this.binds = binds;
    this.mutable = mutable;
    this.origin = origin;
    this.reuse = reuse;
  }

  wild(type: Type, pat: A.Pattern): TPat {
    return { kind: "Wild", type, span: pat.span };
  }

  check(pat: A.Pattern, type0: Type): TPat {
    const cx = this.cx;
    const type = cx.resolved(type0);
    switch (pat.kind) {
      case "PWild":
        return this.wild(type, pat);
      case "PBind": {
        const name = pat.name.name;
        if (this.binds.has(name)) {
          cx.error("E0202", `\`${name}\` is bound more than once in this pattern`, pat.span);
          return this.wild(type, pat);
        }
        let local: LocalVar;
        const prior = this.reuse?.get(name);
        if (this.reuse !== null) {
          if (!prior) {
            cx.error("E0301", `\`${name}\` is not bound in every alternative of the or-pattern`, pat.span);
            return this.wild(type, pat);
          }
          if (!unify(prior.type, type)) {
            cx.error(
              "E0301",
              `\`${name}\` has type \`${typeStr(type)}\` here but \`${typeStr(prior.type)}\` in another alternative`,
              pat.span,
            );
          }
          local = prior;
        } else {
          local = cx.newLocal(name, type, this.mutable, this.origin, pat.span);
        }
        this.binds.set(name, local);
        return { kind: "Bind", local, type, span: pat.span };
      }
      case "PLit":
        return this.literal(pat, type);
      case "PRange":
        return this.range(pat, type);
      case "PTuple": {
        if (pat.elems.length === 0) {
          if (type.k !== "unit" && type.k !== "error") this.mismatch(pat, type, "`()`");
          return this.wild(type, pat);
        }
        if (type.k === "error") {
          return { kind: "Tuple", elems: pat.elems.map((p) => this.check(p, ERROR)), type, span: pat.span };
        }
        if (type.k !== "tuple" || type.elems.length !== pat.elems.length) {
          this.mismatch(pat, type, `a tuple of ${pat.elems.length} elements`);
          pat.elems.forEach((p) => this.check(p, ERROR));
          return this.wild(ERROR, pat);
        }
        const elems = pat.elems.map((p, i) => this.check(p, type.elems[i]!));
        return { kind: "Tuple", elems, type, span: pat.span };
      }
      case "POr": {
        const before = new Map(this.binds);
        const alts = [this.check(pat.alts[0]!, type)];
        // the names the first alternative binds; the others must bind exactly the same
        const fresh: Bindings = new Map([...this.binds].filter(([k]) => !before.has(k)));
        for (let i = 1; i < pat.alts.length; i++) {
          const sub = new PatCx(cx, new Map(before), this.mutable, this.origin, fresh);
          alts.push(sub.check(pat.alts[i]!, type));
          for (const name of fresh.keys()) {
            if (!sub.binds.has(name)) {
              cx.error("E0301", `\`${name}\` is not bound in every alternative of the or-pattern`, pat.alts[i]!.span);
            }
          }
        }
        return { kind: "Or", alts, type, span: pat.span };
      }
      case "PName":
        return this.named(pat, type);
      case "PVariant": {
        const target = this.resolve(pat.path, pat);
        if (target === null || target.kind !== "variant") {
          if (target !== null) cx.error("E0301", `\`${target.name}\` is a struct, not a variant; use \`${target.name} { .. }\``, pat.span);
          pat.args.forEach((p) => this.check(p, ERROR));
          return this.wild(ERROR, pat);
        }
        const vt = this.variantType(target, type, pat);
        if (vt === null) {
          pat.args.forEach((p) => this.check(p, ERROR));
          return this.wild(ERROR, pat);
        }
        if (target.shape !== "tuple" || target.fields.length !== pat.args.length) {
          cx.error(
            "E0303",
            target.shape === "tuple"
              ? `variant \`${target.name}\` has ${target.fields.length} field${target.fields.length === 1 ? "" : "s"}, the pattern has ${pat.args.length}`
              : target.shape === "unit"
                ? `variant \`${target.name}\` has no fields: write just \`${target.name}\``
                : `variant \`${target.name}\` has named fields: write \`${target.name} { .. }\``,
            pat.span,
          );
          pat.args.forEach((p) => this.check(p, ERROR));
          return this.wild(ERROR, pat);
        }
        const fields = pat.args.map((p, i) => this.check(p, fieldTypeIn(vt, target.fields[i]!)));
        return { kind: "Variant", variant: target, fields, type: vt, span: pat.span };
      }
      case "PStruct": {
        const target = this.resolve(pat.path, pat);
        const loose = (): TPat => {
          for (const f of pat.fields) {
            this.check(f.pat ?? { kind: "PBind", span: f.name.span, name: f.name }, ERROR);
          }
          return this.wild(ERROR, pat);
        };
        if (target === null) return loose();
        if (target.kind === "variant") {
          const vt = this.variantType(target, type, pat);
          if (vt === null) return loose();
          if (target.shape !== "struct") {
            cx.error("E0303", `variant \`${target.name}\` has no named fields`, pat.span);
            return loose();
          }
          const fields = this.fieldPats(pat, target.fields, vt, `variant \`${target.name}\``);
          return { kind: "Variant", variant: target, fields, type: vt, span: pat.span };
        }
        const st = this.structType(target, type, pat);
        if (st === null) return loose();
        const fields = this.fieldPats(pat, target.fields, st, `struct \`${target.name}\``);
        return { kind: "Struct", decl: target, fields, type: st, span: pat.span };
      }
      case "PTyped":
        cx.diags.unimplemented("typed catch arms (`name: Type`)", pat.span);
        return this.wild(ERROR, pat);
    }
  }

  private mismatch(pat: A.Pattern, type: Type, found: string): void {
    this.cx.error(
      "E0301",
      `type mismatch: the pattern is ${found} but the value has type \`${typeStr(type)}\``,
      pat.span,
      `expected \`${typeStr(type)}\``,
    );
  }

  /** A scrutinee whose type is not inferred yet takes the type the pattern asks for. */
  private scrutinee(decl: NominalInfo, type: Type, pat: A.Pattern): Type {
    if (type.k !== "var" || type.lit !== null) return type;
    unify(type, instNominal(this.cx, decl, null, pat.span, null));
    return prune(type);
  }

  /** The enum type the variant pattern matches, or null (reported) if the value is of another type. */
  private variantType(v: VariantInfo, type0: Type, pat: A.Pattern): EnumType | null {
    const type = this.scrutinee(v.owner, type0, pat);
    if (type.k === "error") return null;
    if (type.k !== "enum" || type.decl !== v.owner) {
      this.mismatch(pat, type, `a variant of \`${v.owner.name}\``);
      return null;
    }
    return type;
  }

  private structType(decl: StructInfo, type0: Type, pat: A.Pattern): StructType | null {
    const type = this.scrutinee(decl, type0, pat);
    if (type.k === "error") return null;
    if (type.k !== "struct" || type.decl !== decl) {
      this.mismatch(pat, type, `struct \`${decl.name}\``);
      return null;
    }
    return type;
  }

  private fieldPats(
    pat: Extract<A.Pattern, { kind: "PStruct" }>,
    fields: FieldInfo[],
    type: StructType | EnumType,
    what: string,
  ): TPat[] {
    const cx = this.cx;
    const out: (TPat | null)[] = fields.map(() => null);
    for (const fp of pat.fields) {
      const f = fields.find((x) => x.name === fp.name.name);
      const sub: A.Pattern = fp.pat ?? { kind: "PBind", span: fp.name.span, name: fp.name };
      if (!f) {
        cx.error("E0305", `${what} has no field \`${fp.name.name}\``, fp.name.span, didYouMean(fp.name.name, fields.map((x) => x.name)));
        this.check(sub, ERROR);
        continue;
      }
      if (out[f.index] !== null) {
        cx.error("E0202", `field \`${f.name}\` appears more than once in the pattern`, fp.name.span);
        this.check(sub, ERROR);
        continue;
      }
      out[f.index] = this.check(sub, fieldTypeIn(type, f));
    }
    const missing = fields.filter((f) => out[f.index] === null);
    if (missing.length > 0 && !pat.rest) {
      cx.error(
        "E0306",
        `the pattern does not mention field${missing.length === 1 ? "" : "s"} ${missing.map((f) => `\`${f.name}\``).join(", ")} of ${what}`,
        pat.span,
        "add `..` to ignore the other fields",
      );
    }
    return out.map((p, i) => p ?? { kind: "Wild", type: fieldTypeIn(type, fields[i]!), span: pat.span });
  }

  /** Resolves the path of a variant / struct pattern. */
  private resolve(path: A.Ident[], pat: A.Pattern): VariantInfo | StructInfo | null {
    const cx = this.cx;
    let target = resolvePath(cx, path, "variant or struct");
    if (target === null) return null;
    if (target.kind === "alias") {
      const t = prune(cx.resolveAlias(target, pat.span));
      if (t.k === "struct") target = t.decl;
    }
    if (target.kind === "variant" || target.kind === "struct") return target;
    cx.error("E0301", `\`${path.map((p) => p.name).join(".")}\` is not a struct or a variant`, pat.span);
    return null;
  }

  /** An uppercase name: a unit variant or a constant. */
  private named(pat: Extract<A.Pattern, { kind: "PName" }>, type: Type): TPat {
    const cx = this.cx;
    // a constant: `MAX_ROWS`, `module.MAX_ROWS`
    let item = pat.path.length === 1 ? cx.item(pat.path[0]!.name) : undefined;
    if (pat.path.length === 2) {
      const mod = cx.moduleAlias(pat.path[0]!.name);
      if (mod !== null && mod.items.get(pat.path[1]!.name)?.kind === "const") item = cx.itemOf(mod, pat.path[1]!) ?? undefined;
    }
    if (item && item.kind === "const") {
      evalConst(cx, item);
      if (item.value === null) return this.wild(ERROR, pat);
      if (type.k !== "error" && !unify(type, item.type)) {
        this.mismatch(pat, type, `the constant \`${item.name}\` of type \`${typeStr(item.type)}\``);
        return this.wild(ERROR, pat);
      }
      if (item.value.k === "unit") return this.wild(type, pat);
      return { kind: "Lit", value: item.value, type, span: pat.span };
    }
    const target = this.resolve(pat.path, pat);
    if (target === null) return this.wild(ERROR, pat);
    if (target.kind !== "variant") {
      if (target.fields.length === 0) {
        const st = this.structType(target, type, pat);
        if (st === null) return this.wild(ERROR, pat);
        return { kind: "Struct", decl: target, fields: [], type: st, span: pat.span };
      }
      cx.error("E0301", `\`${target.name}\` is a struct: write \`${target.name} { .. }\` to match it`, pat.span);
      return this.wild(ERROR, pat);
    }
    const vt = this.variantType(target, type, pat);
    if (vt === null) return this.wild(ERROR, pat);
    if (target.shape !== "unit") {
      cx.error(
        "E0303",
        target.shape === "tuple"
          ? `variant \`${target.name}\` has fields: write \`${target.name}(..)\``
          : `variant \`${target.name}\` has fields: write \`${target.name} { .. }\``,
        pat.span,
      );
      return this.wild(ERROR, pat);
    }
    return { kind: "Variant", variant: target, fields: [], type: vt, span: pat.span };
  }

  private litValue(e: A.Expr, type: Type, pat: A.Pattern): ConstValue | null {
    const cx = this.cx;
    switch (e.kind) {
      case "IntLit":
        if (type.k === "int") {
          if (e.value < intMin(type) || e.value > intMax(type)) {
            cx.error("E0311", `literal \`${e.value}\` does not fit in \`${type.name}\``, e.span);
            return null;
          }
          return { k: "int", v: e.value };
        }
        if (type.k !== "error") this.mismatch(pat, type, `an integer (\`${typeStr(I64)}\` by default)`);
        return null;
      case "FloatLit":
        if (type.k === "float") return { k: "float", v: type.bits === 32 ? f32FromDecimal(e.text) : e.value };
        if (type.k !== "error") this.mismatch(pat, type, `a float (\`${typeStr(F64)}\` by default)`);
        return null;
      case "CharLit":
        if (type.k === "char") return { k: "char", v: e.value };
        if (type.k !== "error") this.mismatch(pat, type, "a `char`");
        return null;
      case "BoolLit":
        if (type.k === "bool") return { k: "bool", v: e.value };
        if (type.k !== "error") this.mismatch(pat, type, "a `bool`");
        return null;
      case "StrLit":
        if (type.k === "str") return { k: "str", v: e.parts.join("") };
        if (type.k !== "error") this.mismatch(pat, type, "a `str`");
        return null;
      default:
        return null;
    }
  }

  private literal(pat: Extract<A.Pattern, { kind: "PLit" }>, type: Type): TPat {
    const value = this.litValue(pat.value, type, pat);
    if (value === null) return this.wild(ERROR, pat);
    return { kind: "Lit", value, type, span: pat.span };
  }

  private range(pat: Extract<A.Pattern, { kind: "PRange" }>, type: Type): TPat {
    const cx = this.cx;
    if (type.k !== "int" && type.k !== "char") {
      if (type.k !== "error") {
        cx.error(
          "E0301",
          `range patterns work on integers and chars, not \`${typeStr(type)}\``,
          pat.span,
        );
      }
      return this.wild(ERROR, pat);
    }
    const lo = this.litValue(pat.lo, type, pat);
    const hi = this.litValue(pat.hi, type, pat);
    if (lo === null || hi === null) return this.wild(ERROR, pat);
    const lov = BigInt((lo as { v: bigint | number }).v);
    let hiv = BigInt((hi as { v: bigint | number }).v);
    if (!pat.inclusive) hiv -= 1n;
    if (hiv < lov) {
      cx.error("E0301", "empty range pattern: the start is greater than the end", pat.span);
      return this.wild(ERROR, pat);
    }
    return { kind: "Range", lo: lov, hi: hiv, type, span: pat.span };
  }
}

export { prune, typeEq };
