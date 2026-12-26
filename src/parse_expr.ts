// Expression, block and statement syntax (SPEC.md §3, §5, §8–§11).

import type { Span } from "./diag.ts";
import type { Token } from "./lexer.ts";
import { CONTEXTUAL } from "./lexer.ts";
import type * as A from "./ast.ts";
import { Parser, ParseError, UnclosedBlock } from "./parser.ts";
import { parseType, parseTypeArgs } from "./parse_type.ts";
import { parsePattern, parseCatchPattern, parsePatternNoOr, isUpper, syntacticallyIrrefutable } from "./parse_pattern.ts";

// Binary operator precedence levels of SPEC.md §3 (level 1 is `else`/`catch`, handled apart).
const BIN_LEVEL: Record<string, number> = {
  "||": 2,
  "&&": 3,
  "==": 4, "!=": 4, "<": 4, "<=": 4, ">": 4, ">=": 4,
  "..": 5, "..=": 5,
  "|": 6,
  "^": 7,
  "&": 8,
  "<<": 9, ">>": 9,
  "+": 10, "-": 10, "+%": 10, "-%": 10,
  "*": 11, "/": 11, "%": 11, "*%": 11,
};
const NON_ASSOC = new Set([4, 5]);

const ASSIGN_OPS = new Set(["=", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "<<=", ">>="]);

const EXPR_START_KW = new Set([
  "if", "match", "while", "loop", "for", "return", "break", "continue", "raise", "try", "with",
  "spawn", "self", "Self", "true", "false",
]);
const EXPR_START_OP = new Set(["(", "[", "{", "-", "!", "~", "*", "&"]);

/** Can this token begin an expression? Decides whether `return`/`break` take a value. */
function startsExpr(t: Token): boolean {
  switch (t.kind) {
    case "int":
    case "float":
    case "str":
    case "char":
    case "ident":
      return true;
    case "kw":
      return EXPR_START_KW.has(t.text);
    case "op":
      return EXPR_START_OP.has(t.text);
    default:
      return false;
  }
}

// ---------------------------------------------------------------- expressions

/** Level 1: postfix `else` and `catch`. */
export function parseExpr(p: Parser): A.Expr {
  let e = parseBinary(p, 2);
  for (;;) {
    if (p.at("else") && !p.noElse) {
      p.next();
      const fallback = parseBinary(p, 2);
      e = { kind: "Else", span: p.spanFrom(e.span), expr: e, fallback };
    } else if (p.at("catch")) {
      p.next();
      p.expect("{", "after `catch`");
      const arms = p.fresh(() => p.list("}", () => parseArm(p, true)));
      e = { kind: "Catch", span: p.spanFrom(e.span), expr: e, arms };
    } else {
      return e;
    }
  }
}

function parseBinary(p: Parser, minLevel: number): A.Expr {
  let lhs = parseUnary(p);
  for (;;) {
    const t = p.peek();
    if (t.kind !== "op" || t.nl) return lhs;
    const level = BIN_LEVEL[t.text];
    if (level === undefined || level < minLevel) return lhs;
    p.next();
    const rhs = parseBinary(p, level + 1);
    if (level === 5) {
      lhs = { kind: "Range", span: p.spanFrom(lhs.span), lo: lhs, hi: rhs, inclusive: t.text === "..=" };
    } else {
      lhs = { kind: "Binary", span: p.spanFrom(lhs.span), op: t.text as A.BinOp, lhs, rhs };
    }
    if (NON_ASSOC.has(level)) {
      const n = p.peek();
      if (n.kind === "op" && !n.nl && BIN_LEVEL[n.text] === level) {
        p.error(
          level === 4
            ? "comparison operators cannot be chained; use `&&` to combine comparisons"
            : "range operators cannot be chained",
          n.span,
        );
      }
    }
  }
}

function parseUnary(p: Parser): A.Expr {
  return p.nested(() => parseUnaryInner(p));
}

function parseUnaryInner(p: Parser): A.Expr {
  const t = p.peek();
  if (t.kind === "op") {
    if (t.text === "-" || t.text === "!" || t.text === "~" || t.text === "*") {
      p.next();
      const operand = parseUnary(p);
      return { kind: "Unary", span: p.spanFrom(t.span), op: t.text as A.UnOp, operand };
    }
    if (t.text === "&") {
      p.next();
      const operand = parseUnary(p);
      return { kind: "Ref", span: p.spanFrom(t.span), operand };
    }
  }
  return parsePostfix(p);
}

/**
 * `<` after a name starts generic arguments if what follows parses as a type list, a `>`, and
 * then `(`, `.` or (for an uppercase name outside a header) `{`. Otherwise it is "less than".
 */
function tryTypeArgs(p: Parser, name: string): A.TypeExpr[] | null {
  if (!p.at("<") || p.peek().nl) return null;
  const m = p.mark();
  try {
    p.next();
    const args = parseTypeArgs(p);
    const n = p.peek();
    if (n.kind === "op" && !n.nl && (n.text === "(" || n.text === "." || (n.text === "{" && isUpper(name) && !p.noStruct))) {
      return args;
    }
  } catch (e) {
    if (!(e instanceof ParseError)) throw e;
  }
  p.reset(m);
  return null;
}

function parseArgs(p: Parser): A.Expr[] {
  return p.fresh(() => p.list(")", () => parseExpr(p)));
}

function parseStructLitBody(p: Parser, start: Span, path: A.Ident[], typeArgs: A.TypeExpr[] | null): A.Expr {
  p.expect("{");
  return p.fresh(() => {
    const fields: A.FieldInit[] = [];
    let base: A.Expr | null = null;
    while (!p.at("}")) {
      if (p.at("..")) {
        p.next();
        base = parseExpr(p);
        p.eat(",");
        if (!p.at("}")) p.error("the `..base` of a struct literal must come last");
        break;
      }
      const name = p.ident("a field name");
      const value = p.eat(":") ? parseExpr(p) : null;
      fields.push({ name, value });
      if (p.eat(",")) continue;
      if (p.at("}")) break;
      if (p.peek().nl) continue;
      p.error(`expected \`,\` or \`}\` in struct literal, found ${p.describe(p.peek())}`);
    }
    p.expect("}");
    return { kind: "StructLit", span: p.spanFrom(start), path, typeArgs, fields, base };
  });
}

/** If `e` is a dotted path of plain names (`Shape.Rect`, `geo.Shape`), returns its parts. */
function asPath(e: A.Expr): A.Ident[] | null {
  if (e.kind === "Name") return e.typeArgs === null ? [{ name: e.name, span: e.span }] : null;
  if (e.kind === "Field" && e.typeArgs === null) {
    const head = asPath(e.obj);
    return head ? [...head, e.name] : null;
  }
  return null;
}

function parsePostfix(p: Parser): A.Expr {
  let e = parsePrimary(p);
  for (;;) {
    const t = p.peek();
    if (t.kind !== "op") return e;
    if (t.text === ".") {
      // a line starting with `.` continues the expression (method chains)
      const n = p.peek(1);
      if (n.kind === "int") {
        p.next();
        p.next();
        e = { kind: "TupleIndex", span: p.spanFrom(e.span), obj: e, index: Number(n.value) };
        continue;
      }
      if (n.kind !== "ident" && n.kind !== "kw") {
        p.next();
        p.error(`expected a field or method name after \`.\`, found ${p.describe(n)}`);
      }
      p.next();
      const name = p.memberName();
      const typeArgs = tryTypeArgs(p, name.name);
      const field: A.Expr = { kind: "Field", span: p.spanFrom(e.span), obj: e, name, typeArgs };
      if (isUpper(name.name) && p.atStructBody()) {
        const head = asPath(e);
        if (head !== null) {
          e = parseStructLitBody(p, e.span, [...head, name], typeArgs);
          continue;
        }
      }
      e = field;
      continue;
    }
    if (t.nl) return e;
    if (t.text === "?") {
      p.next();
      e = { kind: "Question", span: p.spanFrom(e.span), operand: e };
    } else if (t.text === "(") {
      p.next();
      const args = parseArgs(p);
      e = { kind: "Call", span: p.spanFrom(e.span), callee: e, args };
    } else if (t.text === "[") {
      p.next();
      const index = p.fresh(() => parseExpr(p));
      p.expect("]", "to close the index");
      e = { kind: "Index", span: p.spanFrom(e.span), obj: e, index };
    } else {
      return e;
    }
  }
}

/** Finds the token index just past the `)` matching the `(` at the cursor. */
function afterMatchingParen(p: Parser): number {
  let depth = 0;
  for (let i = 0; ; i++) {
    const t = p.peek(i);
    if (t.kind === "eof") return -1;
    if (t.kind !== "op") continue;
    if (t.text === "(" || t.text === "[" || t.text === "{") depth++;
    else if (t.text === ")" || t.text === "]" || t.text === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
}

function parseClosureParam(p: Parser): A.ClosureParam {
  const pat = parsePatternNoOr(p);
  const type = p.eat(":") ? parseType(p) : null;
  return { pat, type };
}

function strLiteral(p: Parser, t: Token): A.Expr {
  const parts: (string | A.Expr)[] = [];
  for (const part of t.parts!) {
    if ("text" in part) {
      parts.push(part.text);
      continue;
    }
    const eof: Token = {
      kind: "eof",
      text: "",
      span: { file: part.span.file, start: part.span.end - 1, end: part.span.end },
      nl: false,
    };
    const sub = new Parser([...part.tokens, eof], p.diags);
    const e = parseExpr(sub);
    if (sub.peek().kind !== "eof") {
      sub.error(`unexpected ${sub.describe(sub.peek())} in string interpolation; write \`\\{\` for a literal brace, or \`r"..."\` for text without interpolation`);
    }
    parts.push(e);
  }
  return { kind: "StrLit", span: t.span, parts };
}

function parsePrimary(p: Parser): A.Expr {
  const t = p.peek();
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
    case "str":
      p.next();
      return strLiteral(p, t);
    case "ident": {
      if (p.at("=>", 1) && !p.noClosure) {
        const pat = parsePatternNoOr(p);
        p.expect("=>");
        const body = parseExpr(p);
        return { kind: "Closure", span: p.spanFrom(t.span), params: [{ pat, type: null }], body };
      }
      if (CONTEXTUAL.has(t.text) && p.at("{", 1) && !p.peek(1).nl && !p.noStruct) {
        p.next();
        if (t.text === "group") {
          const body = parseBlock(p);
          return { kind: "Group", span: p.spanFrom(t.span), body };
        }
        p.expect("{");
        const exprs = p.fresh(() => p.list("}", () => parseExpr(p)));
        return { kind: t.text === "gather" ? "Gather" : "First", span: p.spanFrom(t.span), exprs };
      }
      p.next();
      const typeArgs = tryTypeArgs(p, t.text);
      if (isUpper(t.text) && p.atStructBody()) {
        return parseStructLitBody(p, t.span, [{ name: t.text, span: t.span }], typeArgs);
      }
      return { kind: "Name", span: p.spanFrom(t.span), name: t.text, typeArgs };
    }
    case "kw":
      return parseKeywordExpr(p, t);
    case "op":
      break;
    case "eof":
      p.error("expected an expression, found end of file");
  }
  if (t.text === "(") {
    if (!p.noClosure) {
      const after = afterMatchingParen(p);
      if (after > 0 && p.at("=>", after)) {
        p.next();
        const params = p.fresh(() => p.list(")", () => parseClosureParam(p)));
        p.expect("=>");
        const body = parseExpr(p);
        return { kind: "Closure", span: p.spanFrom(t.span), params, body };
      }
    }
    p.next();
    return p.fresh(() => {
      const elems: A.Expr[] = [];
      let trailingComma = false;
      while (!p.at(")")) {
        elems.push(parseExpr(p));
        trailingComma = false;
        if (p.eat(",")) trailingComma = true;
        else break;
      }
      p.expect(")", "to close the parenthesis");
      // a parenthesised expression: the same node, with the parentheses in its span
      if (elems.length === 1 && !trailingComma) return { ...elems[0]!, span: p.spanFrom(t.span) };
      return { kind: "Tuple", span: p.spanFrom(t.span), elems };
    });
  }
  if (t.text === "[") {
    p.next();
    const elems = p.fresh(() => p.list("]", () => parseExpr(p)));
    return { kind: "List", span: p.spanFrom(t.span), elems };
  }
  if (t.text === "{") return parseBlock(p);
  const prev = p.toks[p.pos - 1]?.text;
  const step = (t.text === "+" || prev === "-") && prev !== undefined && "+-".includes(prev) && !(t.nl && t.text === "+");
  return p.error(`expected an expression, found ${p.describe(t)}`, undefined, "E0101", step ? `there is no \`${prev}${prev}\`; write \`x ${prev}= 1\`` : "");
}

/** A header expression: `Name {` is not a struct literal here. */
function parseHeaderExpr(p: Parser): A.Expr {
  const s = p.noStruct;
  const c = p.noClosure;
  const e = p.noElse;
  p.noStruct = true;
  p.noClosure = false;
  p.noElse = false;
  try {
    return parseExpr(p);
  } finally {
    p.noStruct = s;
    p.noClosure = c;
    p.noElse = e;
  }
}

function parseKeywordExpr(p: Parser, t: Token): A.Expr {
  switch (t.text) {
    case "true":
    case "false":
      p.next();
      return { kind: "BoolLit", span: t.span, value: t.text === "true" };
    case "self":
      p.next();
      return { kind: "Name", span: t.span, name: "self", typeArgs: null };
    case "Self": {
      p.next();
      if (p.atStructBody()) {
        return parseStructLitBody(p, t.span, [{ name: "Self", span: t.span }], null);
      }
      return { kind: "Name", span: t.span, name: "Self", typeArgs: null };
    }
    case "if": {
      p.next();
      let letPat: A.Pattern | null = null;
      if (p.eat("let")) {
        letPat = parsePattern(p);
        p.expect("=", "in `if let`");
      }
      const cond = parseHeaderExpr(p);
      const then = parseBlock(p);
      let els: A.Expr | null = null;
      if (p.at("else")) {
        p.next();
        if (p.at("if")) els = parseKeywordExpr(p, p.peek());
        else els = parseBlock(p);
      }
      return { kind: "If", span: p.spanFrom(t.span), letPat, cond, then, else: els };
    }
    case "match": {
      p.next();
      const scrut = parseHeaderExpr(p);
      p.expect("{", "to start the match arms");
      const arms = p.fresh(() => p.list("}", () => parseArm(p, false)));
      return { kind: "Match", span: p.spanFrom(t.span), scrut, arms };
    }
    case "while": {
      p.next();
      let letPat: A.Pattern | null = null;
      if (p.eat("let")) {
        letPat = parsePattern(p);
        p.expect("=", "in `while let`");
      }
      const cond = parseHeaderExpr(p);
      const body = parseBlock(p);
      return { kind: "While", span: p.spanFrom(t.span), letPat, cond, body };
    }
    case "loop": {
      p.next();
      const body = parseBlock(p);
      return { kind: "Loop", span: p.spanFrom(t.span), body };
    }
    case "for": {
      p.next();
      const pat = parsePattern(p);
      p.expect("in", "after the loop pattern");
      const iter = parseHeaderExpr(p);
      const body = parseBlock(p);
      return { kind: "For", span: p.spanFrom(t.span), pat, iter, body };
    }
    case "return":
    case "break": {
      p.next();
      const n = p.peek();
      let value: A.Expr | null = null;
      // in a header (`while x { if y { break } }` is fine, but `if c { break } else ..`)
      // a `{` directly after would be a block value; take it only outside headers
      if (!n.nl && startsExpr(n) && !(n.kind === "op" && n.text === "{" && p.noStruct)) {
        value = parseExpr(p);
      }
      return t.text === "return"
        ? { kind: "Return", span: p.spanFrom(t.span), value }
        : { kind: "Break", span: p.spanFrom(t.span), value };
    }
    case "continue":
      p.next();
      return { kind: "Continue", span: t.span };
    case "raise": {
      p.next();
      const value = parseExpr(p);
      return { kind: "Raise", span: p.spanFrom(t.span), value };
    }
    case "try": {
      p.next();
      const operand = parseUnary(p);
      return { kind: "Try", span: p.spanFrom(t.span), operand };
    }
    case "with": {
      p.next();
      const bindings: { iface: A.TypeExpr; handler: A.Expr }[] = [];
      do {
        const iface = parseType(p);
        p.expect("=", "after the interface name in `with`");
        // struct literals are allowed here: `with Store = MemStore { .. } { body }`
        const handler = p.fresh(() => {
          p.inWith = true;
          return parseBinary(p, 2);
        });
        bindings.push({ iface, handler });
      } while (p.eat(","));
      const body = parseBlock(p);
      return { kind: "With", span: p.spanFrom(t.span), bindings, body };
    }
    case "spawn": {
      p.next();
      const expr = parseExpr(p);
      return { kind: "Spawn", span: p.spanFrom(t.span), expr };
    }
  }
  return p.error(`expected an expression, found ${p.describe(t)}`, undefined, "E0101",
    t.text === "assert" || t.text === "let" || t.text === "var" ? `\`${t.text}\` is a statement: write \`{ ${t.text} .. }\` to use it here` : "");
}

function parseArm(p: Parser, isCatch: boolean): A.MatchArm {
  const start = p.peek().span;
  const pat = isCatch ? parseCatchPattern(p) : parsePattern(p);
  let guard: A.Expr | null = null;
  if (p.at("if")) {
    p.next();
    const c = p.noClosure;
    p.noClosure = true;
    try {
      guard = parseExpr(p);
    } finally {
      p.noClosure = c;
    }
  }
  p.expect("=>", "after the pattern");
  let body = parseExpr(p);
  const n = p.peek();
  if (n.kind === "op" && ASSIGN_OPS.has(n.text) && !n.nl) {
    // `Some(v) => v += 1`: an assignment as an arm body is a one-statement block
    p.next();
    const value = parseExpr(p);
    const span = p.spanFrom(body.span);
    body = { kind: "Block", span, stmts: [{ kind: "Assign", span, op: n.text as A.AssignOp, target: body, value }] };
  }
  return { span: p.spanFrom(start), pat, guard, body };
}

// ---------------------------------------------------------------- blocks and statements

export function parseBlock(p: Parser, context = "to start a block"): A.Block {
  const open = p.openBrace(context);
  return p.fresh(() => {
    const stmts: A.Stmt[] = [];
    for (;;) {
      p.acceptSemi();
      if (p.at("}")) break;
      p.checkUnclosed(open.span);
      const before = p.pos;
      p.stmtStart = before;
      try {
        stmts.push(parseStmt(p));
        const t = p.peek();
        if (!(t.kind === "op" && t.text === "}") && !t.nl) {
          p.error(`expected a newline or \`;\` after the statement, found ${p.describe(t)}`, undefined, "E0101",
            t.text === "as" ? "conversions are written `i64(x)`, `i64.wrap(x)`, `i64.sat(x)`, `i64.try(x)` or `f64.from(x)`" : "");
        }
      } catch (e) {
        if (e instanceof UnclosedBlock) throw e;
        p.report(e);
        p.recover(true, before);
        if (p.pos === before && !p.at("}")) {
          p.acceptSemi();
          p.next();
        }
      }
    }
    p.closing(open.span, p.expect("}"));
    return { kind: "Block", span: p.spanFrom(open.span), stmts };
  });
}

export function parseStmt(p: Parser): A.Stmt {
  const t = p.peek();
  if (t.kind === "kw") {
    switch (t.text) {
      case "let":
      case "var": {
        p.next();
        const pat = parsePattern(p);
        const type = p.eat(":") ? parseType(p) : null;
        if (!p.at("=")) {
          p.error(`expected \`=\` in \`${t.text}\` (a binding needs an initial value), found ${p.describe(p.peek())}`, undefined, "E0101",
            pat.kind === "PBind" && pat.name.name === "mut" ? "a mutable variable is `var x = ..`" : "");
        }
        p.next();
        // With a refutable-looking pattern a trailing `else` is the let-else block;
        // otherwise `else` is the fallback operator of the initialiser.
        const letElse = !syntacticallyIrrefutable(pat);
        const saved = p.noElse;
        p.noElse = letElse;
        let init: A.Expr;
        try {
          init = parseExpr(p);
        } finally {
          p.noElse = saved;
        }
        let els: A.Block | null = null;
        if (letElse && p.at("else")) {
          p.next();
          els = parseBlock(p);
        }
        return { kind: "Let", span: p.spanFrom(t.span), mutable: t.text === "var", pat, type, init, else: els };
      }
      case "defer": {
        p.next();
        let expr = parseExpr(p);
        const n = p.peek();
        if (n.kind === "op" && ASSIGN_OPS.has(n.text) && !n.nl) {
          // `defer count += 1`: a deferred assignment is a one-statement block
          p.next();
          const value = parseExpr(p);
          const span = p.spanFrom(expr.span);
          expr = { kind: "Block", span, stmts: [{ kind: "Assign", span, op: n.text as A.AssignOp, target: expr, value }] };
        }
        return { kind: "Defer", span: p.spanFrom(t.span), expr };
      }
      case "assert": {
        p.next();
        const cond = parseExpr(p);
        const message = p.eat(",") ? parseExpr(p) : null;
        return { kind: "Assert", span: p.spanFrom(t.span), cond, message };
      }
      case "fn":
      case "struct":
      case "enum":
      case "trait":
      case "impl":
      case "interface":
      case "const":
      case "import":
      case "type":
      case "test":
      case "prop":
        p.error(`\`${t.text}\` items are only allowed at the top level of a module`);
    }
  }
  const expr = parseExpr(p);
  const n = p.peek();
  if (n.kind === "op" && ASSIGN_OPS.has(n.text) && !n.nl) {
    p.next();
    const value = parseExpr(p);
    return { kind: "Assign", span: p.spanFrom(t.span), op: n.text as A.AssignOp, target: expr, value };
  }
  return { kind: "ExprStmt", span: expr.span, expr };
}
