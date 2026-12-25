// Parser core: token cursor, error recovery, and items (SPEC.md §4, §7, §9, §11).
// Types, patterns, expressions and statements live in parse_*.ts as functions over `Parser`.

import type { Diagnostics, Span } from "./diag.ts";
import { SourceFile, joinSpans } from "./diag.ts";
import type { Token } from "./lexer.ts";
import { lex } from "./lexer.ts";
import type * as A from "./ast.ts";
import { parseType, parseGenericParams, parseTypeList } from "./parse_type.ts";
import { parseBlock, parseExpr } from "./parse_expr.ts";

export class ParseError extends Error {
  code: string;
  span: Span;
  label: string;
  constructor(code: string, message: string, span: Span, label = "") {
    super(message);
    this.code = code;
    this.span = span;
    this.label = label;
  }
}

/**
 * A block that is never closed: the next item, in the first column, or the end of the file comes
 * first. Not something to recover from inside the blocks around it: it ends them all.
 */
export class UnclosedBlock extends ParseError {}

export interface Mark {
  pos: number;
  half: Token | null;
}

/** Deepest nesting of expressions, blocks, types and patterns the parser accepts. */
export const MAX_NESTING = 1000;

export class Parser {
  toks: Token[];
  pos = 0;
  diags: Diagnostics;
  /** Set when the first `>` of a `>>`, `>=` or `>>=` token was consumed as a closing angle. */
  half: Token | null = null;

  // Context flags; all are cleared inside brackets and blocks.
  /** In the header of if/while/for/match: `Name {` is not a struct literal. */
  noStruct = false;
  /** In a handler of `with I = H { .. }`: the `{` may start a struct literal or the body. */
  inWith = false;
  /** In a match guard: `x => ...` is the arm arrow, not a closure. */
  noClosure = false;
  /** In the initialiser of `let PATTERN = e else { .. }`: `else` belongs to the `let`. */
  noElse = false;

  constructor(toks: Token[], diags: Diagnostics) {
    this.toks = toks;
    this.diags = diags;
  }

  peek(n = 0): Token {
    if (this.half !== null) {
      if (n === 0) return this.half;
      return this.toks[Math.min(this.pos + n, this.toks.length - 1)]!;
    }
    return this.toks[Math.min(this.pos + n, this.toks.length - 1)]!;
  }

  next(): Token {
    if (this.half !== null) {
      const t = this.half;
      this.half = null;
      this.pos++;
      return t;
    }
    const t = this.toks[this.pos]!;
    if (t.semi !== undefined) {
      throw new ParseError("E0101", "unexpected `;`: a `;` only ends a statement", t.semi);
    }
    if (t.kind !== "eof") this.pos++;
    return t;
  }

  /** How deeply the construct being parsed is nested (expressions, types, patterns). */
  private depth = 0;

  /**
   * Runs `f` one nesting level down. The compiler is recursive over the syntax tree, so
   * nesting is limited (E0106) rather than left to overflow the stack somewhere later.
   */
  nested<T>(f: () => T): T {
    if (this.depth >= MAX_NESTING) {
      this.error(`this is nested more than ${MAX_NESTING} levels deep`, this.peek().span, "E0106");
    }
    this.depth++;
    try {
      return f();
    } finally {
      this.depth--;
    }
  }

  /**
   * A statement or item may start here (or its block may end), so a `;` before the current
   * token ended the previous statement. Any other `;` is an error, reported by `next`.
   */
  acceptSemi(): void {
    const t = this.toks[Math.min(this.pos, this.toks.length - 1)]!;
    t.semi = undefined;
  }

  mark(): Mark {
    return { pos: this.pos, half: this.half };
  }

  reset(m: Mark): void {
    this.pos = m.pos;
    this.half = m.half;
  }

  /**
   * After a type name: does a struct literal body start here? Not in the header of an `if` or
   * `match`. A handler of `with` may be a literal (`with Log = File { .. } { body }`) or the
   * name of a unit struct followed by the body (`with Log = Silent { body }`).
   */
  atStructBody(): boolean {
    if (!this.at("{") || this.peek().nl || this.noStruct) return false;
    if (!this.inWith) return true;
    // `{ name: ..` and `{ ..base` are fields; `{ f(x)` is not
    if (this.at("..", 1)) return true;
    if (this.at("}", 1)) return this.atWithBody(2);
    if (this.peek(1).kind !== "ident") return false;
    if (this.at(":", 2)) return true;
    if (!this.at(",", 2) && !this.at("}", 2) && !this.peek(2).nl) return false;
    // `{ a, b }`: fields if something that goes on with the header follows the `}`
    let depth = 0;
    for (let i = 0; this.peek(i).kind !== "eof"; i++) {
      if (this.at("{", i)) depth++;
      else if (this.at("}", i) && --depth === 0) return this.atWithBody(i + 1);
    }
    return false;
  }

  private atWithBody(n: number): boolean {
    return !this.peek(n).nl && (this.at("{", n) || this.at(",", n) || this.at(".", n));
  }

  /** Is the current token the operator or keyword `text`? */
  at(text: string, n = 0): boolean {
    const t = this.peek(n);
    return (t.kind === "op" || t.kind === "kw") && t.text === text;
  }

  atIdent(n = 0): boolean {
    return this.peek(n).kind === "ident";
  }

  eat(text: string): boolean {
    if (this.at(text)) {
      this.next();
      return true;
    }
    return false;
  }

  describe(t: Token): string {
    if (t.kind === "eof") return "end of file";
    if (t.kind === "str") return "string literal";
    return `\`${t.text}\``;
  }

  /** Token index where the statement or item being parsed starts (see `error`). */
  stmtStart = 0;

  error(message: string, span?: Span, code = "E0101", label = ""): never {
    if (span === undefined) {
      const t = this.peek();
      const prev = this.toks[this.pos - 1];
      span = t.span;
      // Something is missing at the end of a line: point there, not at the next line.
      if ((t.nl || t.kind === "eof") && prev && this.pos > this.stmtStart) {
        span = { file: prev.span.file, start: prev.span.end, end: prev.span.end + 1 };
      }
    }
    throw new ParseError(code, message, span, label);
  }

  expect(text: string, context = ""): Token {
    if (this.at(text)) return this.next();
    const t = this.peek();
    return this.error(`expected \`${text}\`${context ? " " + context : ""}, found ${this.describe(t)}`);
  }

  /** Consumes a closing `>`, splitting `>>`, `>=` and `>>=` when needed. */
  expectCloseAngle(): void {
    const t = this.peek();
    if (t.kind === "op" && (t.text === ">>" || t.text === ">=" || t.text === ">>=")) {
      const rest = t.text.slice(1);
      this.half = {
        kind: "op",
        text: rest,
        span: { file: t.span.file, start: t.span.start + 1, end: t.span.end },
        nl: false,
        glued: true,
      };
      return;
    }
    this.expect(">");
  }

  ident(what = "a name"): A.Ident {
    const t = this.peek();
    if (t.kind !== "ident") this.error(`expected ${what}, found ${this.describe(t)}`);
    this.next();
    return { name: t.text, span: t.span };
  }

  /** A member name after `.`: keywords are allowed there (`T.try(x)`, `xs.first()`). */
  memberName(): A.Ident {
    const t = this.peek();
    if (t.kind !== "ident" && t.kind !== "kw") this.error(`expected a name after \`.\`, found ${this.describe(t)}`);
    this.next();
    return { name: t.text, span: t.span };
  }

  prevEnd(): number {
    const t = this.toks[this.pos - 1];
    return t ? t.span.end : 0;
  }

  spanFrom(start: Span): Span {
    return { file: start.file, start: start.start, end: Math.max(start.end, this.prevEnd()) };
  }

  /** Runs `f` with the context flags cleared (inside brackets and blocks). */
  fresh<T>(f: () => T): T {
    const s = this.noStruct;
    const w = this.inWith;
    const c = this.noClosure;
    const e = this.noElse;
    this.noStruct = false;
    this.inWith = false;
    this.noClosure = false;
    this.noElse = false;
    try {
      return f();
    } finally {
      this.noStruct = s;
      this.inWith = w;
      this.noClosure = c;
      this.noElse = e;
    }
  }

  /**
   * Parses items up to `close`. Items are separated by `,` or by newlines; a trailing comma is
   * allowed. Inside `(` and `[` the lexer never reports newlines, so a comma is required there.
   */
  list<T>(close: string, item: () => T): T[] {
    const out: T[] = [];
    while (!this.at(close)) {
      if (this.peek().kind === "eof") this.error(`expected \`${close}\`, found end of file`);
      out.push(item());
      if (this.eat(",")) continue;
      if (this.at(close)) break;
      if (this.peek().nl) continue;
      this.error(`expected \`,\` or \`${close}\`, found ${this.describe(this.peek())}`);
    }
    this.expect(close);
    return out;
  }

  /**
   * Error recovery. Inside braces: skips to the start of the next line at this nesting depth, or
   * to the closing `}`. At top level: skips to the next line that starts with an item keyword.
   */
  recover(inBraces: boolean, from: number = this.pos): void {
    // brackets opened between the start of the failed statement and here
    const open: string[] = [];
    const track = (t: Token): void => {
      if (t.kind !== "op") return;
      if (t.text === "(" || t.text === "[" || t.text === "{") open.push(t.text);
      else if (t.text === ")" || t.text === "]" || t.text === "}") {
        const at = open.lastIndexOf(t.text === ")" ? "(" : t.text === "]" ? "[" : "{");
        if (at >= 0 && (t.text === "}" || at === open.length - 1)) open.length = at;
      }
    };
    for (let i = from; i < this.pos; i++) track(this.toks[i]!);
    let first = true;
    this.half = null;
    for (;;) {
      const t = this.peek();
      if (t.kind === "eof") return;
      // the `}` of the enclosing block, also from inside an unclosed `(`
      if (inBraces && t.kind === "op" && t.text === "}" && !open.includes("{")) return;
      if ((inBraces || !first) && atLineStart(t) && t.kind === "kw" && ITEM_START.has(t.text)) return;
      if (open.length === 0 && !first) {
        if (inBraces && t.nl) return;
        if (!inBraces && t.nl && t.kind === "kw" && ITEM_START.has(t.text)) return;
      }
      track(t);
      t.semi = undefined;
      this.next();
      first = false;
    }
  }

  /** The `{` of a body. If the line ends without one, reports that and goes on as if it were there. */
  openBrace(context: string, members = false): Token {
    const t = this.peek();
    const item = t.kind === "kw" && ITEM_START.has(t.text);
    if (this.at("{") || this.at("}") || (!t.nl && t.kind !== "kw") || t.kind === "eof" || atLineStart(t) || (item && !members)) return this.expect("{", context);
    const end = this.prevEnd();
    const span = { file: t.span.file, start: end, end: end + 1 };
    this.diags.error("E0101", `expected \`{\` ${context}, found ${this.describe(t)}`, span);
    return { kind: "op", text: "{", span, nl: false };
  }

  /** Has an error been reported since the current item started? */
  private errorsBefore = 0;

  startItem(): void {
    this.errorsBefore = this.diags.errorCount();
    this.suspect = null;
  }

  /**
   * The opening `{` of a block whose `}` stands further left than the line of the `{`: if a `}`
   * turns out to be missing, it is most likely this block's.
   */
  private suspect: Span | null = null;

  closing(open: Span, close: Token): void {
    if (this.suspect === null && close.nl && column(close.span) < indentOf(open)) this.suspect = open;
  }

  /** At an item in the first column, or the end of the file. */
  atItem(): boolean {
    const t = this.peek();
    return t.kind === "eof" || (t.kind === "kw" && ITEM_START.has(t.text) && atLineStart(t));
  }

  /** Inside the block opened at `open`: does the block go on? Throws if it is never closed. */
  checkUnclosed(open: Span, members = false): void {
    const t = this.peek();
    // in a method: the next `fn`, no deeper than the line of the `{`
    const member = !members && t.nl && t.kind === "kw" && t.text === "fn" && column(t.span) <= indentOf(open);
    if ((!this.atItem() && !member) || (members && (this.at("fn") || this.at("type") || this.at("pub")))) return;
    const what = t.kind === "eof" ? "the end of the file" : `\`${t.text}\` on line ${t.span.file.lineCol(t.span.start).line}`;
    throw new UnclosedBlock("E0101", `this \`{\` is not closed before ${what}`, this.suspect ?? open, "missing `}`");
  }

  report(e: unknown): void {
    if (!(e instanceof ParseError)) throw e;
    // The lexer already reported an unterminated literal or comment that swallowed the rest of
    // the file: whatever is missing at the end of the file is a consequence of that.
    const t = this.peek();
    if (t.kind === "eof" && t.truncated) return;
    // a missing `}` is most often a consequence of an error before it
    if (e instanceof UnclosedBlock && this.diags.errorCount() > this.errorsBefore) return;
    this.diags.error(e.code, e.message, e.span, e.label);
  }
}

/** Is the token the first of its line, in the first column? */
function atLineStart(t: Token): boolean {
  return column(t.span) === 0;
}

function column(s: Span): number {
  return s.start - (s.file.text.lastIndexOf("\n", s.start - 1) + 1);
}

/** The indentation of the line that holds `s`. */
function indentOf(s: Span): number {
  let at = s.start - column(s);
  const line = at;
  while (s.file.text[at] === " " || s.file.text[at] === "\t") at++;
  return at - line;
}

/** What other languages call the items of a module. */
const ITEM_HINTS: Record<string, string> = Object.assign(Object.create(null), {
  def: "a function is `fn name(x: T) -> R { .. }`",
  func: "a function is `fn name(x: T) -> R { .. }`",
  function: "a function is `fn name(x: T) -> R { .. }`",
  class: "use `struct` for the data and `impl` for the methods",
  use: "write `import a.b`",
  from: "write `import a.b.{X, f}`",
  include: "write `import a.b`",
  let: "a module holds only constants: `const NAME: T = ..`",
  var: "there are no mutable globals; a constant is `const NAME: T = ..`",
  mod: "one file is one module; write `import name`",
});

const ITEM_START = new Set([
  "fn", "pub", "struct", "enum", "trait", "impl", "interface", "import", "const", "type", "test", "prop",
]);

export function parseSource(file: SourceFile, diags: Diagnostics): A.Module {
  const toks = lex(file, diags);
  return parseModule(new Parser(toks, diags), file);
}

export function parseModule(p: Parser, file: SourceFile): A.Module {
  const items: A.Item[] = [];
  for (;;) {
    p.acceptSemi();
    if (p.peek().kind === "eof") break;
    const before = p.pos;
    p.stmtStart = before;
    p.startItem();
    try {
      const item = parseItem(p);
      items.push(item);
      const t = p.peek();
      if (t.kind !== "eof" && !t.nl) {
        p.error(`expected a newline after the item, found ${p.describe(t)}`);
      }
    } catch (e) {
      p.report(e);
      if (e instanceof UnclosedBlock) continue; // at the next item
      p.recover(false, before);
      if (p.pos === before) {
        p.acceptSemi();
        p.next();
      }
    }
  }
  return { kind: "Module", span: { file, start: 0, end: file.text.length }, items };
}

function stringName(p: Parser, what: string): string {
  const t = p.peek();
  if (t.kind !== "str") p.error(`expected a string literal naming the ${what}, found ${p.describe(t)}`);
  p.next();
  const parts = t.parts!;
  if (parts.length !== 1 || !("text" in parts[0]!)) {
    p.error(`the name of a ${what} cannot use interpolation`, t.span);
  }
  return (parts[0] as { text: string }).text;
}

export function parseItem(p: Parser): A.Item {
  const start = p.peek().span;
  let pub = false;
  if (p.at("pub")) {
    p.next();
    pub = true;
  }
  const t = p.peek();
  if (t.kind !== "kw") {
    p.error(`expected an item (\`fn\`, \`struct\`, \`enum\`, \`const\`, ...), found ${p.describe(t)}`, undefined, "E0101", ITEM_HINTS[t.text] ?? "");
  }
  switch (t.text) {
    case "fn":
      return parseFn(p, pub, start, "free");
    case "import": {
      if (pub) p.error("`pub` cannot be applied to an import", start);
      p.next();
      const path = [p.ident("a module name")];
      let names: A.Ident[] | null = null;
      let alias: A.Ident | null = null;
      while (p.eat(".")) {
        if (p.at("{")) {
          p.next();
          names = p.fresh(() => p.list("}", () => p.ident("a name to import")));
          break;
        }
        path.push(p.ident("a module name"));
      }
      if (names === null && p.eat("as")) alias = p.ident("an alias");
      return { kind: "Import", span: p.spanFrom(start), path, alias, names };
    }
    case "const": {
      p.next();
      const name = p.ident("a constant name");
      const type = p.eat(":") ? parseType(p) : null;
      p.expect("=", "in constant declaration");
      const value = parseExpr(p);
      return { kind: "Const", span: p.spanFrom(start), pub, name, type, value };
    }
    case "struct": {
      p.next();
      const name = p.ident("a struct name");
      const generics = parseGenericParams(p);
      let fields: { name: A.Ident; type: A.TypeExpr }[] = [];
      if (p.at("{") && !p.peek().nl) {
        p.next();
        fields = p.fresh(() =>
          p.list("}", () => {
            p.eat("pub");
            const fname = p.ident("a field name");
            p.expect(":", "after the field name");
            return { name: fname, type: parseType(p) };
          }),
        );
      }
      const deriving = parseDeriving(p);
      return { kind: "Struct", span: p.spanFrom(start), pub, name, generics, fields, deriving };
    }
    case "enum": {
      p.next();
      const name = p.ident("an enum name");
      const generics = parseGenericParams(p);
      p.expect("{", "to start the enum body");
      const variants = p.fresh(() => p.list("}", () => parseVariant(p)));
      const deriving = parseDeriving(p);
      return { kind: "Enum", span: p.spanFrom(start), pub, name, generics, variants, deriving };
    }
    case "type": {
      p.next();
      const name = p.ident("a type name");
      const generics = parseGenericParams(p);
      p.expect("=", "in type alias");
      const type = parseType(p);
      return { kind: "TypeAlias", span: p.spanFrom(start), pub, name, generics, type };
    }
    case "trait": {
      p.next();
      const name = p.ident("a trait name");
      const generics = parseGenericParams(p);
      const supers: A.TypeExpr[] = [];
      if (p.eat(":")) {
        do supers.push(parseType(p));
        while (p.eat("+"));
      }
      const items = parseMembers(p, "trait");
      return { kind: "Trait", span: p.spanFrom(start), pub, name, generics, supers, items };
    }
    case "impl": {
      if (pub) p.error("`pub` cannot be applied to an impl block", start);
      p.next();
      const generics = parseGenericParams(p);
      let target = parseType(p);
      let trait: A.TypeExpr | null = null;
      if (p.eat("for")) {
        trait = target;
        target = parseType(p);
      }
      const items = parseMembers(p, "impl");
      return { kind: "Impl", span: p.spanFrom(start), generics, trait, target, items };
    }
    case "interface": {
      p.next();
      const name = p.ident("an interface name");
      if (p.at("<")) p.error("interfaces may not be generic");
      const items = parseMembers(p, "interface");
      return { kind: "Interface", span: p.spanFrom(start), pub, name, methods: items as A.FnDecl[] };
    }
    case "test": {
      if (pub) p.error("`pub` cannot be applied to a test", start);
      p.next();
      const name = stringName(p, "test");
      const body = parseBlock(p);
      return { kind: "Test", span: p.spanFrom(start), name, body };
    }
    case "prop": {
      if (pub) p.error("`pub` cannot be applied to a property", start);
      p.next();
      const name = stringName(p, "property");
      p.expect("(", "to start the property's parameters");
      const params = p.fresh(() =>
        p.list(")", (): A.PropParam => {
          const pname = p.ident("a parameter name");
          p.expect(":", "after the parameter name");
          const type = parseType(p);
          const range = p.eat("in") ? parseExpr(p) : null;
          return { name: pname, type, range };
        }),
      );
      const body = parseBlock(p);
      return { kind: "Prop", span: p.spanFrom(start), name, params, body };
    }
  }
  return p.error(`expected an item (\`fn\`, \`struct\`, \`enum\`, \`const\`, ...), found ${p.describe(t)}`, undefined, "E0101", ITEM_HINTS[t.text] ?? "");
}

function parseDeriving(p: Parser): A.Ident[] {
  const out: A.Ident[] = [];
  if (!p.eat("deriving")) return out;
  do out.push(p.ident("a trait name"));
  while (p.eat(","));
  return out;
}

function parseVariant(p: Parser): A.VariantDecl {
  const name = p.ident("a variant name");
  if (p.at("(") && !p.peek().nl) {
    p.next();
    const types = p.list(")", () => parseType(p));
    return {
      span: p.spanFrom(name.span),
      name,
      shape: "tuple",
      fields: types.map((type) => ({ name: null, type })),
    };
  }
  if (p.at("{") && !p.peek().nl) {
    p.next();
    const fields = p.list("}", () => {
      const fname = p.ident("a field name");
      p.expect(":", "after the field name");
      return { name: fname as A.Ident | null, type: parseType(p) };
    });
    return { span: p.spanFrom(name.span), name, shape: "struct", fields };
  }
  return { span: name.span, name, shape: "unit", fields: [] };
}

/** The `{ ... }` body of a trait, impl or interface. */
function parseMembers(p: Parser, owner: "trait" | "impl" | "interface"): (A.FnDecl | A.AssocType)[] {
  const open = p.openBrace(`to start the ${owner} body`, true).span;
  const items: (A.FnDecl | A.AssocType)[] = [];
  while (!p.at("}")) {
    p.checkUnclosed(open, true);
    p.startItem();
    const before = p.pos;
    p.stmtStart = before;
    try {
      const start = p.peek().span;
      const pub = p.eat("pub");
      if (p.at("type") && owner !== "interface") {
        p.next();
        const name = p.ident("an associated type name");
        const type = p.eat("=") ? parseType(p) : null;
        if (owner === "impl" && type === null) p.error("an associated type in an impl needs `= Type`");
        items.push({ kind: "AssocType", span: p.spanFrom(start), name, type });
      } else if (p.at("fn")) {
        items.push(parseFn(p, pub, start, owner));
      } else {
        p.error(`expected \`fn\`${owner === "interface" ? "" : " or `type`"} in ${owner} body, found ${p.describe(p.peek())}`);
      }
      if (!p.at("}") && !p.peek().nl) {
        p.error(`expected a newline after the member, found ${p.describe(p.peek())}`);
      }
    } catch (e) {
      if (e instanceof UnclosedBlock && p.atItem()) throw e;
      p.report(e);
      if (e instanceof UnclosedBlock) continue; // at the next member
      p.recover(true, before);
      if (p.pos === before && !p.at("}")) p.next();
      // the rest of what is not a member belongs to the same mistake
      while (!p.at("}") && !p.at("fn") && !p.at("type") && !p.at("pub") && !p.atItem()) {
        const at = p.pos;
        p.recover(true, at);
        if (p.pos === at) {
          p.acceptSemi();
          p.next();
        }
      }
    }
  }
  p.closing(open, p.expect("}"));
  return items;
}

export function parseFn(p: Parser, pub: boolean, start: Span, owner: "free" | "trait" | "impl" | "interface"): A.FnDecl {
  p.expect("fn");
  const name = p.ident("a function name");
  const generics = parseGenericParams(p);
  p.expect("(", "to start the parameter list");
  let self: A.ParamMode | null = null;
  let selfSpan: Span | null = null;
  const params: A.Param[] = [];
  p.fresh(() => {
    let first = true;
    p.list(")", () => {
      const pstart = p.peek().span;
      let mode: A.ParamMode = "read";
      if (p.at("inout")) {
        p.next();
        mode = "inout";
      } else if (p.at("own")) {
        p.next();
        mode = "own";
      }
      if (p.at("self")) {
        const t = p.next();
        if (!first) p.error("`self` must be the first parameter", t.span);
        if (owner === "free") p.error("`self` is only allowed in methods of an `impl` or `trait`", t.span);
        if (owner === "interface") {
          p.error("interface methods have no receiver; the `impl` adds `self`", t.span);
        }
        self = mode;
        selfSpan = joinSpans(pstart, t.span);
        first = false;
        return;
      }
      first = false;
      const pname = p.ident("a parameter name");
      p.expect(":", "after the parameter name (parameter types are always written out)");
      params.push({ mode, name: pname, type: parseType(p) });
    });
  });
  let ret: A.TypeExpr | null = null;
  let errors: A.TypeExpr[] = [];
  let uses: A.TypeExpr[] = [];
  let where: A.GenericParam[] = [];
  if (p.at("->") && !p.peek().nl) {
    p.next();
    ret = parseType(p);
  }
  if (p.at("!") && !p.peek().nl) {
    p.next();
    errors = parseErrorSet(p);
  }
  if (p.eat("uses")) {
    uses = parseTypeList(p);
  }
  if (p.eat("where")) {
    do {
      const tname = p.ident("a generic parameter name");
      p.expect(":", "in where clause");
      const bounds: A.TypeExpr[] = [];
      do bounds.push(parseType(p));
      while (p.eat("+"));
      where.push({ name: tname, bounds });
    } while (p.eat(","));
  }
  let body: A.Block | null = null;
  if (p.at("{") && !p.peek().nl) {
    body = parseBlock(p);
  } else if (p.at("{")) {
    // allow the brace on its own line after a long signature
    body = parseBlock(p);
  } else if (owner === "free" || owner === "impl") {
    body = parseBlock(p, `to start the body of \`${name.name}\``);
  }
  if (owner === "interface" && body !== null) {
    p.error("interface methods cannot have a body", body.span);
  }
  return {
    kind: "Fn",
    span: p.spanFrom(start),
    pub,
    name,
    generics,
    self,
    selfSpan,
    params,
    ret,
    errors,
    uses,
    where,
    body,
  };
}

/** `A | B | C` after the `!` of a signature or fn type. */
export function parseErrorSet(p: Parser): A.TypeExpr[] {
  const out: A.TypeExpr[] = [];
  do out.push(parseType(p));
  while (p.eat("|"));
  return out;
}
