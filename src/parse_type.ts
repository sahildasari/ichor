// Type syntax (SPEC.md §2) and generic parameter lists.

import type * as A from "./ast.ts";
import type { Parser } from "./parser.ts";
import { parseErrorSet, MAX_NESTING } from "./parser.ts";

export function parseType(p: Parser): A.TypeExpr {
  let t = p.nested(() => parseTypeBase(p));
  // `T?` is Option<T>; the `?` must sit on the same line as the type
  let options = 0;
  while (p.at("?") && !p.peek().nl) {
    if (++options > MAX_NESTING) p.error(`this is nested more than ${MAX_NESTING} levels deep`, p.peek().span, "E0106");
    p.next();
    t = { kind: "TOption", span: p.spanFrom(t.span), inner: t };
  }
  return t;
}

function parseTypeBase(p: Parser): A.TypeExpr {
  const start = p.peek().span;
  if (p.at("(")) {
    p.next();
    let trailingComma = false;
    const elems: A.TypeExpr[] = [];
    while (!p.at(")")) {
      elems.push(parseType(p));
      trailingComma = false;
      if (p.eat(",")) trailingComma = true;
      else break;
    }
    p.expect(")", "to close the tuple type");
    if (elems.length === 1 && !trailingComma) return elems[0]!;
    return { kind: "TTuple", span: p.spanFrom(start), elems };
  }
  if (p.at("fn")) {
    p.next();
    p.expect("(", "after `fn` in a function type");
    const params = p.list(")", () => {
      let mode: A.ParamMode = "read";
      if (p.eat("inout")) mode = "inout";
      else if (p.eat("own")) mode = "own";
      // an optional parameter name is allowed for documentation: fn(x: i64) -> i64
      if (p.atIdent() && p.at(":", 1)) {
        p.next();
        p.next();
      }
      return { mode, type: parseType(p) };
    });
    let ret: A.TypeExpr | null = null;
    let errors: A.TypeExpr[] = [];
    let uses: A.TypeExpr[] = [];
    if (p.at("->") && !p.peek().nl) {
      p.next();
      ret = parseType(p);
    }
    if (p.at("!") && !p.peek().nl) {
      p.next();
      errors = parseErrorSet(p);
    }
    if (p.at("uses") && !p.peek().nl) {
      p.next();
      uses = parseTypeList(p);
    }
    return { kind: "TFn", span: p.spanFrom(start), params, ret, errors, uses };
  }
  const path: A.Ident[] = [];
  if (p.at("Self")) {
    const t = p.next();
    path.push({ name: "Self", span: t.span });
  } else {
    path.push(p.ident("a type"));
  }
  while (p.at(".") && (p.atIdent(1) || p.at("Self", 1))) {
    p.next();
    const t = p.next();
    path.push({ name: t.text, span: t.span });
  }
  let args: A.TypeExpr[] = [];
  if (p.at("<") && !p.peek().nl) {
    p.next();
    args = parseTypeArgs(p);
  }
  return { kind: "TName", span: p.spanFrom(start), path, args };
}

/** The rest of `<A, B>` after the `<`. */
export function parseTypeArgs(p: Parser): A.TypeExpr[] {
  const args: A.TypeExpr[] = [];
  for (;;) {
    args.push(parseType(p));
    if (p.eat(",")) {
      if (p.at(">")) break;
      continue;
    }
    break;
  }
  p.expectCloseAngle();
  return args;
}

/** `A, B, C` (after `uses`). */
export function parseTypeList(p: Parser): A.TypeExpr[] {
  const out: A.TypeExpr[] = [];
  out.push(parseType(p));
  // Interface names are uppercase, so in `f: fn() uses A, x: i64` the list ends before `x`.
  // A module-qualified name (`uses A, svc.Log`) continues it too.
  const qualified = (): boolean => p.at(".", 2) && p.atIdent(3) && /^[A-Z]/.test(p.peek(3).text);
  while (p.at(",") && p.atIdent(1) && (/^[A-Z]/.test(p.peek(1).text) || qualified())) {
    p.next();
    out.push(parseType(p));
  }
  return out;
}

/** `<T: Ord + Show, U>` or nothing. */
export function parseGenericParams(p: Parser): A.GenericParam[] {
  const out: A.GenericParam[] = [];
  if (!p.at("<") || p.peek().nl) return out;
  p.next();
  for (;;) {
    const name = p.ident("a generic parameter name");
    const bounds: A.TypeExpr[] = [];
    if (p.eat(":")) {
      do bounds.push(parseType(p));
      while (p.eat("+"));
    }
    out.push({ name, bounds });
    if (p.eat(",")) {
      if (p.at(">")) break;
      continue;
    }
    break;
  }
  p.expectCloseAngle();
  return out;
}
