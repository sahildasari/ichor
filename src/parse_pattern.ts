// Pattern syntax (SPEC.md §5).

import type * as A from "./ast.ts";
import type { Parser } from "./parser.ts";
import { parseType } from "./parse_type.ts";

export function isUpper(name: string): boolean {
  const c = name.charCodeAt(0);
  return c >= 65 && c <= 90;
}

/** A full pattern, including `A | B` alternatives. */
export function parsePattern(p: Parser): A.Pattern {
  const first = parsePatternNoOr(p);
  if (!p.at("|")) return first;
  const alts = [first];
  while (p.eat("|")) alts.push(parsePatternNoOr(p));
  return { kind: "POr", span: p.spanFrom(first.span), alts };
}

/** A catch arm also accepts the typed binding `name: Type`. */
export function parseCatchPattern(p: Parser): A.Pattern {
  if (p.atIdent() && p.at(":", 1) && !isUpper(p.peek().text)) {
    const name = p.ident();
    p.next();
    const type = parseType(p);
    return { kind: "PTyped", span: p.spanFrom(name.span), name, type };
  }
  return parsePattern(p);
}

function literalPattern(p: Parser): A.Expr | null {
  const t = p.peek();
  if (t.kind === "op" && t.text === "-") {
    const n = p.peek(1);
    if (n.kind === "int") {
      p.next();
      p.next();
      return { kind: "IntLit", span: p.spanFrom(t.span), value: -(n.value as bigint), text: "-" + n.text };
    }
    if (n.kind === "float") {
      p.next();
      p.next();
      return { kind: "FloatLit", span: p.spanFrom(t.span), value: -(n.value as number), text: "-" + n.text };
    }
    p.error("expected a number after `-` in a pattern", n.span);
  }
  switch (t.kind) {
    case "int":
      p.next();
      return { kind: "IntLit", span: t.span, value: t.value as bigint, text: t.text };
    case "float":
      p.next();
      return { kind: "FloatLit", span: t.span, value: t.value as number, text: t.text };
    case "char":
      p.next();
      return { kind: "CharLit", span: t.span, value: t.value as number };
    case "str": {
      p.next();
      const parts = t.parts!;
      if (parts.some((x) => !("text" in x))) p.error("a string pattern cannot use interpolation", t.span);
      return { kind: "StrLit", span: t.span, parts: [parts.map((x) => (x as { text: string }).text).join("")] };
    }
    case "kw":
      if (t.text === "true" || t.text === "false") {
        p.next();
        return { kind: "BoolLit", span: t.span, value: t.text === "true" };
      }
  }
  return null;
}

export function parsePatternNoOr(p: Parser): A.Pattern {
  return p.nested(() => parsePatternNoOrInner(p));
}

function parsePatternNoOrInner(p: Parser): A.Pattern {
  const t = p.peek();
  const lit = literalPattern(p);
  if (lit !== null) {
    if (p.at("..") || p.at("..=")) {
      const inclusive = p.next().text === "..=";
      const hi = literalPattern(p);
      if (hi === null) p.error(`expected a literal as the end of the range pattern, found ${p.describe(p.peek())}`);
      return { kind: "PRange", span: p.spanFrom(t.span), lo: lit, hi, inclusive };
    }
    return { kind: "PLit", span: lit.span, value: lit };
  }
  if (p.at("(")) {
    p.next();
    const elems: A.Pattern[] = [];
    let trailingComma = false;
    while (!p.at(")")) {
      elems.push(parsePattern(p));
      trailingComma = false;
      if (p.eat(",")) trailingComma = true;
      else break;
    }
    p.expect(")", "to close the pattern");
    if (elems.length === 1 && !trailingComma) return elems[0]!;
    return { kind: "PTuple", span: p.spanFrom(t.span), elems };
  }
  if (t.kind === "ident" || (t.kind === "kw" && t.text === "Self")) {
    p.next();
    if (t.text === "_") return { kind: "PWild", span: t.span };
    const path: A.Ident[] = [{ name: t.text, span: t.span }];
    while (p.at(".") && p.atIdent(1)) {
      p.next();
      path.push(p.ident());
    }
    const last = path[path.length - 1]!;
    if (path.length === 1 && !isUpper(last.name)) {
      return { kind: "PBind", span: t.span, name: last };
    }
    if (!isUpper(last.name)) {
      p.error(`expected a variant or constant name (uppercase) in the pattern, found \`${last.name}\``, last.span);
    }
    if (p.at("(") && !p.peek().nl) {
      p.next();
      const args = p.list(")", () => parsePattern(p));
      return { kind: "PVariant", span: p.spanFrom(t.span), path, args };
    }
    if (p.at("{") && !p.peek().nl) {
      p.next();
      let rest = false;
      const fields: A.PatField[] = [];
      while (!p.at("}")) {
        if (p.at("..")) {
          p.next();
          rest = true;
          p.eat(",");
          if (!p.at("}")) p.error("`..` must be the last item of a struct pattern");
          break;
        }
        const name = p.ident("a field name");
        const pat = p.eat(":") ? parsePattern(p) : null;
        fields.push({ name, pat });
        if (p.eat(",")) continue;
        if (p.at("}")) break;
        if (p.peek().nl) continue;
        p.error(`expected \`,\` or \`}\` in struct pattern, found ${p.describe(p.peek())}`);
      }
      p.expect("}");
      return { kind: "PStruct", span: p.spanFrom(t.span), path, fields, rest };
    }
    return { kind: "PName", span: p.spanFrom(t.span), path };
  }
  return p.error(`expected a pattern, found ${p.describe(t)}`);
}

/** True for patterns that can never fail by their syntax alone: `x`, `_`, tuples of those. */
export function syntacticallyIrrefutable(pat: A.Pattern): boolean {
  switch (pat.kind) {
    case "PWild":
    case "PBind":
      return true;
    case "PTuple":
      return pat.elems.every(syntacticallyIrrefutable);
    default:
      return false;
  }
}
