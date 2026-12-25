// Pattern code generation: a side-effect-free C test for "does this value match", and the
// declarations that bind the pattern's variables. Matches are compiled as a chain of tests,
// arm by arm (no decision tree yet).

import type { TPat } from "./tast.ts";
import type { Type, IntType } from "./types.ts";
import { prune } from "./types.ts";
import type { FnGen } from "./emit.ts";
import { fieldName, variantMember, localCName } from "./emit.ts";
import { cInt, cConst } from "./emit_types.ts";

function scalar(t: Type, v: bigint): string {
  const p = prune(t);
  return p.k === "int" ? cInt(p as IntType, v) : `UINT32_C(${v})`;
}

/** The sub-values of an aggregate pattern as (sub-pattern, C access path). */
function parts(p: TPat, v: string): { pat: TPat; value: string }[] {
  switch (p.kind) {
    case "Variant":
      return p.fields.map((sub, i) => ({
        pat: sub,
        value: `${v}.u.${variantMember(p.variant.name)}.${fieldName(p.variant.fields[i]!.name)}`,
      }));
    case "Struct":
      return p.fields.map((sub, i) => ({ pat: sub, value: `${v}.${fieldName(p.decl.fields[i]!.name)}` }));
    case "Tuple":
      return p.elems.map((sub, i) => ({ pat: sub, value: `${v}._${i}` }));
    default:
      return [];
  }
}

/** A C condition that is true when the value `v` matches; "1" when it always does. */
export function patTest(f: FnGen, p: TPat, v: string): string {
  switch (p.kind) {
    case "Wild":
    case "Bind":
      return "1";
    case "Lit": {
      const val = p.value;
      if (val.k === "bool") return val.v ? `(${v})` : `(!${v})`;
      if (val.k === "str") return `ic_str_eq(${v}, ${cConst(p.type, val)})`;
      if (val.k === "unit") return "1";
      return `(${v} == ${cConst(p.type, val)})`;
    }
    case "Range":
      if (p.lo === p.hi) return `(${v} == ${scalar(p.type, p.lo)})`;
      return `(${v} >= ${scalar(p.type, p.lo)} && ${v} <= ${scalar(p.type, p.hi)})`;
    case "Or": {
      const tests = p.alts.map((a) => patTest(f, a, v));
      if (tests.includes("1")) return "1";
      return `(${tests.join(" || ")})`;
    }
    default: {
      const tests: string[] = [];
      if (p.kind === "Variant") tests.push(`${v}.tag == ${p.variant.index}`);
      for (const part of parts(p, v)) {
        const t = patTest(f, part.pat, part.value);
        if (t !== "1") tests.push(t);
      }
      if (tests.length === 0) return "1";
      return `(${tests.join(" && ")})`;
    }
  }
}

function hasOr(p: TPat): boolean {
  if (p.kind === "Or") return true;
  return parts(p, "").some((x) => hasOr(x.pat));
}

/** Declares a binding of a mutable match: a pointer to the matched part (`init` null: set later). */
function declRef(f: FnGen, p: Extract<TPat, { kind: "Bind" }>, init: string | null): void {
  f.scope.locals.push(p.local);
  const name = localCName(p.local);
  f.line(`${f.g.ctype(p.local.type)} *${name}${init === null ? "" : ` = &${init}`};`);
  f.line(`(void)${name};`);
}

/** Declares (without a value) every variable the pattern binds. */
function declareAll(f: FnGen, p: TPat, byRef: boolean): void {
  switch (p.kind) {
    case "Bind":
      if (byRef) declRef(f, p, null);
      else f.declLocal(p.local, null);
      return;
    case "Or":
      // every alternative binds the same variables
      declareAll(f, p.alts[0]!, byRef);
      return;
    default:
      for (const part of parts(p, "")) declareAll(f, part.pat, byRef);
  }
}

function assignAll(f: FnGen, p: TPat, v: string, byRef: boolean): void {
  switch (p.kind) {
    case "Bind":
      f.line(`${localCName(p.local)} = ${byRef ? "&" : ""}${v};`);
      return;
    case "Or":
      p.alts.forEach((alt, i) => {
        const last = i === p.alts.length - 1;
        const test = patTest(f, alt, v);
        f.open(i === 0 ? `if (${test}) {` : last ? "else {" : `else if (${test}) {`);
        assignAll(f, alt, v, byRef);
        f.close();
      });
      return;
    default:
      for (const part of parts(p, v)) assignAll(f, part.pat, part.value, byRef);
  }
}

/**
 * Binds the pattern's variables from `v`, which is known to match. The bindings are shallow
 * copies of their parts (who owns them is decided by the caller: emit_own.ts); with `byRef`
 * (mutable match) they are pointers into `v`, which must be an lvalue.
 */
export function patBind(f: FnGen, p: TPat, v: string, byRef = false): void {
  if (hasOr(p)) {
    // which alternative matched is only known at run time: declare first, then assign
    declareAll(f, p, byRef);
    assignAll(f, p, v, byRef);
    return;
  }
  switch (p.kind) {
    case "Bind":
      if (byRef) declRef(f, p, v);
      else f.declLocal(p.local, v);
      return;
    default:
      for (const part of parts(p, v)) patBind(f, part.pat, part.value, byRef);
  }
}
