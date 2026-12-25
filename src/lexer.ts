// Lexer for Ichor (SPEC.md §1).
//
// Newline handling: the lexer does not emit newline tokens. Each token carries `nl`, which is
// true when a statement-terminating newline (or `;`) precedes it. `nl` is never set for tokens
// directly inside `( ... )` or `[ ... ]`. The parser looks at `nl` only where a statement or
// list item could end, which gives the rest of the §1 rules (a newline after a token that
// cannot end an expression is ignored because the parser is not looking for an end there).

import type { Diagnostics, Span } from "./diag.ts";
import { SourceFile } from "./diag.ts";

export type TokenKind = "int" | "float" | "str" | "char" | "ident" | "kw" | "op" | "eof";

/** A piece of a string literal: literal text, or the tokens of an interpolated expression. */
export type StrPart = { text: string } | { tokens: Token[]; span: Span };

export interface Token {
  kind: TokenKind;
  text: string;
  span: Span;
  /** A statement-ending newline or `;` precedes this token. */
  nl: boolean;
  /**
   * A `;` precedes this token (its span). A `;` only ends a statement: the parser clears this
   * where a statement may start and reports any other `;` (see Parser.acceptSemi).
   */
  semi?: Span;
  /** eof: an unterminated literal or comment (already reported) swallowed the rest of the file. */
  truncated?: boolean;
  /** int: value; char: code point. */
  value?: bigint | number;
  /** str: the parts of the literal. */
  parts?: StrPart[];
  /** op: no whitespace between this token and the previous one (used to split `>>`). */
  glued?: boolean;
}

export const KEYWORDS = new Set([
  "fn", "let", "var", "if", "else", "match", "for", "in", "while", "loop", "break", "continue",
  "return", "struct", "enum", "trait", "impl", "interface", "uses", "with", "raise", "catch",
  "import", "pub", "as", "const", "test", "prop", "assert", "defer", "own", "inout", "self",
  "Self", "true", "false", "deriving", "type", "spawn", "where", "try",
]);

/**
 * `group`, `gather` and `first` are listed as keywords in the spec but `first` is also a
 * method and function name there, so they are contextual: the parser treats them as block
 * introducers only when they start an expression and are directly followed by `{`.
 */
export const CONTEXTUAL = new Set(["group", "gather", "first"]);

const OPS = [
  "<<=", ">>=", "..=", "+%", "-%", "*%",
  "==", "!=", "<=", ">=", "&&", "||", "<<", ">>", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=",
  "=>", "->", "..",
  "+", "-", "*", "/", "%", "=", "<", ">", "!", "~", "&", "|", "^", "?", ".", ",", ":", ";",
  "(", ")", "[", "]", "{", "}",
];

function isIdentStart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}
function isDigit(c: number): boolean {
  return c >= 48 && c <= 57;
}
function isIdentPart(c: number): boolean {
  return isIdentStart(c) || isDigit(c);
}

export function lex(file: SourceFile, diags: Diagnostics): Token[] {
  const lx = new Lexer(file, diags);
  const toks = lx.run(false);
  if (lx.truncated) toks[toks.length - 1]!.truncated = true;
  return toks;
}

const ITEM_AT_LINE_START = /(?:fn\s+\w|(?:pub|struct|enum|trait|impl|interface|import|const|type|test|prop)\b)/y;

class Lexer {
  file: SourceFile;
  src: string;
  pos = 0;
  diags: Diagnostics;
  /** Open brackets; newlines matter only when the innermost is `{` or there is none. */
  brackets: string[] = [];
  /** An unterminated literal or comment swallowed the rest of the file. */
  truncated = false;

  constructor(file: SourceFile, diags: Diagnostics) {
    this.file = file;
    this.src = file.text;
    this.diags = diags;
  }

  span(start: number, end: number = this.pos): Span {
    return { file: this.file, start, end };
  }

  /** Does `fn name`, `struct`, `test`, ... start here, in the first column? */
  private itemAtLineStart(): boolean {
    if (this.pos > 0 && this.src[this.pos - 1] !== "\n") return false;
    ITEM_AT_LINE_START.lastIndex = this.pos;
    return ITEM_AT_LINE_START.test(this.src);
  }

  /** Lex tokens to end of input, or (inside an interpolation) to the unmatched `}`. */
  run(inInterp: boolean): Token[] {
    const out: Token[] = [];
    const depth0 = this.brackets.length;
    let pendingNl = false;
    let pendingSemi: Span | undefined;
    let tagAt = -1;
    let tagSemi: Span | undefined;
    for (;;) {
      if (tagAt >= 0) {
        if (out.length > tagAt) out[tagAt]!.semi = tagSemi;
        else pendingSemi ??= tagSemi; // nothing was pushed (an invalid character)
        tagAt = -1;
      }
      const sawNl = this.skipTrivia();
      if (sawNl) pendingNl = true;
      const start = this.pos;
      if (this.pos >= this.src.length) {
        if (!inInterp) out.push({ kind: "eof", text: "", span: this.span(start), nl: true, semi: pendingSemi });
        return out;
      }
      const c = this.src.charCodeAt(this.pos);
      const ch = this.src[this.pos]!;
      if (inInterp && ch === "}" && this.brackets.length === depth0) {
        return out;
      }
      if (!inInterp && this.itemAtLineStart()) {
        // only a missing `)` or `]` can put an item inside parentheses: newlines count again
        while (this.brackets.length > 0 && this.brackets[this.brackets.length - 1] !== "{") this.brackets.pop();
      }
      const top = this.brackets[this.brackets.length - 1];
      const significant = top === undefined || top === "{";
      const nl: boolean = pendingNl && significant;
      const prev = out[out.length - 1];
      const glued = prev !== undefined && prev.span.end === start;
      pendingNl = false;

      if (ch === ";") {
        this.pos++;
        pendingNl = true;
        pendingSemi ??= this.span(start);
        continue;
      }
      const mark = out.length;
      const semi = pendingSemi;
      pendingSemi = undefined;
      // the token lexed below is pushed at `mark`; it is tagged at the top of the next round
      if (semi !== undefined) {
        tagAt = mark;
        tagSemi = semi;
      }
      if (isIdentStart(c)) {
        // raw string r"..."
        if (ch === "r" && this.src[this.pos + 1] === '"') {
          out.push(this.rawString(nl));
          continue;
        }
        let e = this.pos + 1;
        while (e < this.src.length && isIdentPart(this.src.charCodeAt(e))) e++;
        const text = this.src.slice(this.pos, e);
        this.pos = e;
        out.push({ kind: KEYWORDS.has(text) ? "kw" : "ident", text, span: this.span(start), nl });
        continue;
      }
      if (isDigit(c)) {
        const afterDot = prev !== undefined && prev.kind === "op" && prev.text === "." && glued;
        out.push(this.number(nl, afterDot));
        continue;
      }
      if (ch === '"') {
        out.push(this.string(nl));
        continue;
      }
      if (ch === "'") {
        out.push(this.char(nl));
        continue;
      }
      let matched: string | null = null;
      for (const op of OPS) {
        if (this.src.startsWith(op, this.pos)) {
          matched = op;
          break;
        }
      }
      if (matched === null) {
        const cp = this.src.codePointAt(this.pos)!;
        const s = String.fromCodePoint(cp);
        this.pos += s.length;
        this.diags.error("E0101", `unexpected character \`${s}\``, this.span(start));
        pendingNl = nl;
        continue;
      }
      this.pos += matched.length;
      if (matched === "(" || matched === "[" || matched === "{") this.brackets.push(matched);
      else if (matched === ")" || matched === "]" || matched === "}") {
        const open = matched === ")" ? "(" : matched === "]" ? "[" : "{";
        // a bracket that does not fit closes what it can: `}` ends the block around an unclosed
        // `(`, a stray `)` ends nothing
        const at = this.brackets.lastIndexOf(open);
        if (at >= depth0 && (matched === "}" || at === this.brackets.length - 1)) this.brackets.length = at;
      }
      out.push({ kind: "op", text: matched, span: this.span(start), nl, glued });
    }
  }

  /** Skips whitespace and comments. Returns true if a newline was crossed. */
  skipTrivia(): boolean {
    let nl = false;
    const s = this.src;
    for (;;) {
      const c = s[this.pos];
      if (c === "\n") {
        nl = true;
        this.pos++;
      } else if (c === " " || c === "\t" || c === "\r") {
        this.pos++;
      } else if (c === "/" && s[this.pos + 1] === "/") {
        while (this.pos < s.length && s[this.pos] !== "\n") this.pos++;
      } else if (c === "/" && s[this.pos + 1] === "*") {
        const start = this.pos;
        let depth = 1;
        this.pos += 2;
        while (this.pos < s.length && depth > 0) {
          if (s[this.pos] === "/" && s[this.pos + 1] === "*") {
            depth++;
            this.pos += 2;
          } else if (s[this.pos] === "*" && s[this.pos + 1] === "/") {
            depth--;
            this.pos += 2;
          } else {
            if (s[this.pos] === "\n") nl = true;
            this.pos++;
          }
        }
        if (depth > 0) {
          this.truncated = true;
          this.diags.error("E0102", "unterminated block comment", this.span(start, start + 2));
        }
      } else {
        return nl;
      }
    }
  }

  number(nl: boolean, afterDot: boolean): Token {
    const s = this.src;
    const start = this.pos;
    const bad = (msg: string): void => this.diags.error("E0103", msg, this.span(start));
    if (afterDot) {
      // tuple index: digits only, so `t.0.1` is two indexes rather than a float
      while (isDigit(s.charCodeAt(this.pos))) this.pos++;
      const text = s.slice(start, this.pos);
      return { kind: "int", text, span: this.span(start), nl, value: BigInt(text) };
    }
    let radix = 10;
    if (s[start] === "0" && (s[start + 1] === "x" || s[start + 1] === "b" || s[start + 1] === "o")) {
      radix = s[start + 1] === "x" ? 16 : s[start + 1] === "b" ? 2 : 8;
      this.pos += 2;
      const ds = this.pos;
      while (this.pos < s.length && (isIdentPart(s.charCodeAt(this.pos)))) this.pos++;
      const digits = s.slice(ds, this.pos).replace(/_/g, "");
      const text = s.slice(start, this.pos);
      const ok =
        digits.length > 0 &&
        (radix === 16 ? /^[0-9a-fA-F]+$/ : radix === 2 ? /^[01]+$/ : /^[0-7]+$/).test(digits);
      if (!ok) {
        bad(`invalid ${radix === 16 ? "hexadecimal" : radix === 2 ? "binary" : "octal"} literal \`${text}\``);
        return { kind: "int", text, span: this.span(start), nl, value: 0n };
      }
      return { kind: "int", text, span: this.span(start), nl, value: BigInt(text.replace(/_/g, "")) };
    }
    const digitsRun = (): void => {
      while (this.pos < s.length && (isDigit(s.charCodeAt(this.pos)) || s[this.pos] === "_")) this.pos++;
    };
    digitsRun();
    let isFloat = false;
    if (s[this.pos] === "." && isDigit(s.charCodeAt(this.pos + 1))) {
      isFloat = true;
      this.pos++;
      digitsRun();
    }
    if (s[this.pos] === "e" || s[this.pos] === "E") {
      let p = this.pos + 1;
      if (s[p] === "+" || s[p] === "-") p++;
      if (isDigit(s.charCodeAt(p))) {
        isFloat = true;
        this.pos = p;
        digitsRun();
      }
    }
    // a literal running straight into letters (`12abc`, `1.5x`) is malformed
    if (this.pos < s.length && isIdentStart(s.charCodeAt(this.pos))) {
      while (this.pos < s.length && isIdentPart(s.charCodeAt(this.pos))) this.pos++;
      const text = s.slice(start, this.pos);
      bad(`invalid number literal \`${text}\``);
      return { kind: "int", text, span: this.span(start), nl, value: 0n };
    }
    const text = s.slice(start, this.pos);
    const clean = text.replace(/_/g, "");
    if (isFloat) return { kind: "float", text: clean, span: this.span(start), nl, value: Number(clean) };
    return { kind: "int", text, span: this.span(start), nl, value: BigInt(clean) };
  }

  /** Reads one escape sequence after the backslash; returns the text it stands for. */
  escape(inString: boolean): string {
    const s = this.src;
    const start = this.pos - 1;
    const c = s[this.pos];
    this.pos++;
    switch (c) {
      case "n": return "\n";
      case "t": return "\t";
      case "r": return "\r";
      case "0": return "\0";
      case "\\": return "\\";
      case '"': return '"';
      case "'": return "'";
      case "{":
      case "}":
        if (inString) return c;
        break;
      case "u": {
        if (s[this.pos] !== "{") break;
        const close = s.indexOf("}", this.pos);
        const hex = close < 0 ? "" : s.slice(this.pos + 1, close);
        if (close < 0 || !/^[0-9a-fA-F]{1,6}$/.test(hex)) break;
        this.pos = close + 1;
        const cp = parseInt(hex, 16);
        if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
          this.diags.error("E0103", `\`\\u{${hex}}\` is not a Unicode scalar value`, this.span(start));
          return "?";
        }
        return String.fromCodePoint(cp);
      }
    }
    this.diags.error("E0103", `invalid escape sequence \`\\${c ?? ""}\``, this.span(start, Math.min(this.pos, s.length)));
    return "";
  }

  string(nl: boolean): Token {
    const s = this.src;
    const start = this.pos;
    this.pos++;
    const parts: StrPart[] = [];
    let cur = "";
    for (;;) {
      if (this.pos >= s.length) {
        this.truncated = true;
        this.diags.error("E0102", "unterminated string literal", this.span(start, start + 1));
        break;
      }
      const c = s[this.pos]!;
      if (c === '"') {
        this.pos++;
        break;
      }
      if (c === "\\") {
        this.pos++;
        cur += this.escape(true);
        continue;
      }
      if (c === "{") {
        const open = this.pos;
        this.pos++;
        if (cur !== "") parts.push({ text: cur });
        cur = "";
        // inside the braces newlines are insignificant, as inside parentheses
        this.brackets.push("(");
        const depth = this.brackets.length;
        const tokens = this.run(true);
        this.brackets.length = depth - 1;
        if (this.pos >= s.length || s[this.pos] !== "}") {
          this.truncated = true;
          this.diags.error("E0102", "unterminated interpolation in string literal", this.span(open, open + 1));
          break;
        }
        this.pos++;
        if (tokens.length === 0) {
          this.diags.error("E0101", "empty interpolation `{}`; write `\\{` for a literal brace", this.span(open, this.pos));
        } else {
          parts.push({ tokens, span: this.span(open, this.pos) });
        }
        continue;
      }
      cur += c;
      this.pos++;
    }
    if (cur !== "" || parts.length === 0) parts.push({ text: cur });
    return { kind: "str", text: s.slice(start, this.pos), span: this.span(start), nl, parts };
  }

  rawString(nl: boolean): Token {
    const s = this.src;
    const start = this.pos;
    this.pos += 2;
    const close = s.indexOf('"', this.pos);
    let text: string;
    if (close < 0) {
      this.truncated = true;
      this.diags.error("E0102", "unterminated raw string literal", this.span(start, start + 2));
      text = s.slice(this.pos);
      this.pos = s.length;
    } else {
      text = s.slice(this.pos, close);
      this.pos = close + 1;
    }
    return { kind: "str", text: s.slice(start, this.pos), span: this.span(start), nl, parts: [{ text }] };
  }

  char(nl: boolean): Token {
    const s = this.src;
    const start = this.pos;
    this.pos++;
    let value = "";
    if (this.pos >= s.length || s[this.pos] === "\n") {
      this.diags.error("E0102", "unterminated character literal", this.span(start, start + 1));
      return { kind: "char", text: "'", span: this.span(start), nl, value: 0 };
    }
    if (s[this.pos] === "\\") {
      this.pos++;
      value = this.escape(false);
    } else if (s[this.pos] === "'") {
      this.pos++;
      this.diags.error("E0103", "empty character literal", this.span(start));
      return { kind: "char", text: "''", span: this.span(start), nl, value: 0 };
    } else {
      const cp = s.codePointAt(this.pos)!;
      value = String.fromCodePoint(cp);
      this.pos += value.length;
    }
    if (s[this.pos] !== "'") {
      // find a closing quote on this line to report the right problem
      let e = this.pos;
      while (e < s.length && s[e] !== "'" && s[e] !== "\n") e++;
      if (s[e] === "'") {
        this.pos = e + 1;
        this.diags.error("E0103", "character literal must hold exactly one character", this.span(start));
      } else {
        this.diags.error("E0102", "unterminated character literal", this.span(start, start + 1));
      }
      return { kind: "char", text: s.slice(start, this.pos), span: this.span(start), nl, value: 0 };
    }
    this.pos++;
    const cp = value === "" ? 0 : value.codePointAt(0)!;
    return { kind: "char", text: s.slice(start, this.pos), span: this.span(start), nl, value: cp };
  }
}
