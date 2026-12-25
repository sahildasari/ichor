// Sanity check for syntaxes/ichor.tmLanguage.json:   node editors/vscode/test/check.mjs
//
// A small TextMate-grammar interpreter (match / begin-end / captures / include), enough for
// this grammar. It is NOT VS Code's engine: VS Code uses Oniguruma regexes, this script uses
// JavaScript regexes, so the grammar sticks to syntax both understand. The script checks that
//   1. every JSON file of the extension parses, every regex compiles, every include resolves;
//   2. chosen tokens of sample.ic (and a few malformed snippets) get the expected scope;
//   3. every scope the grammar can produce occurs in sample.ic (except `invalid.*`).

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const readJson = (rel) => JSON.parse(readFileSync(join(root, rel), "utf8"));

const pkg = readJson("package.json");
readJson("language-configuration.json");
const grammar = readJson("syntaxes/ichor.tmLanguage.json");

let failures = 0;
const fail = (msg) => {
  failures++;
  console.log(`FAIL ${msg}`);
};

// ---- manifest ----------------------------------------------------------------------------

const lang = pkg.contributes.languages[0];
const gram = pkg.contributes.grammars[0];
if (lang.id !== "ichor" || gram.language !== "ichor") fail("language id must be `ichor`");
if (lang.extensions.length !== 1 || lang.extensions[0] !== ".ic") fail("the only extension must be `.ic`");
if (gram.scopeName !== grammar.scopeName) fail("scopeName differs between package.json and the grammar");
for (const rel of [lang.configuration, gram.path]) readFileSync(join(root, rel));

// ---- interpreter -------------------------------------------------------------------------

const regexes = new Map();
function regex(src) {
  let re = regexes.get(src);
  if (!re) {
    re = new RegExp(src, "dg");
    regexes.set(src, re);
  }
  return re;
}

/** Flattens a pattern list to its match/begin rules, in priority order. */
function flatten(patterns, out = [], seen = new Set()) {
  for (const p of patterns ?? []) {
    let rule = p;
    if (p.include) {
      if (seen.has(p.include)) continue;
      seen.add(p.include);
      rule = p.include === "$self" ? grammar : grammar.repository[p.include.slice(1)];
      if (!rule) throw new Error(`unresolved include ${p.include}`);
    }
    if (rule.match || rule.begin) out.push(rule);
    else flatten(rule.patterns, out, seen);
  }
  return out;
}

const names = (s) => (s ? s.split(/\s+/) : []);

/** Returns, for each line, an array giving the scope list (one string) of every character. */
function tokenize(text) {
  const stack = [{ rule: grammar, scopes: [grammar.scopeName], content: [grammar.scopeName] }];
  const result = [];
  for (const line of text.split("\n")) {
    const scopes = new Array(line.length).fill("");
    const paint = (from, to, list) => {
      for (let i = from; i < to; i++) scopes[i] = list.join(" ");
    };
    const paintMatch = (m, base, captures) => {
      paint(m.index, m.index + m[0].length, base);
      for (const [key, cap] of Object.entries(captures ?? {})) {
        const range = m.indices[Number(key)];
        if (range) paint(range[0], range[1], [...base, ...names(cap.name)]);
      }
    };
    let pos = 0;
    for (let guard = 0; pos <= line.length; guard++) {
      if (guard > 10 * line.length + 100) throw new Error(`no progress on line: ${line}`);
      const top = stack[stack.length - 1];
      let best = null;
      let bestRule = null; // null means "the end pattern of the current region"
      if (stack.length > 1) {
        const re = regex(top.rule.end);
        re.lastIndex = pos;
        best = re.exec(line);
      }
      for (const rule of flatten(top.rule.patterns)) {
        const re = regex(rule.match ?? rule.begin);
        re.lastIndex = pos;
        const m = re.exec(line);
        if (m && (!best || m.index < best.index)) {
          best = m;
          bestRule = rule;
        }
      }
      if (!best) break;
      paint(pos, best.index, top.content);
      const end = best.index + best[0].length;
      if (!bestRule) {
        paintMatch(best, top.scopes, top.rule.endCaptures ?? top.rule.captures);
        stack.pop();
      } else if (bestRule.match) {
        paintMatch(best, [...top.content, ...names(bestRule.name)], bestRule.captures);
        if (end === pos && best.index === pos) {
          pos++;
          continue;
        }
      } else {
        const own = [...top.content, ...names(bestRule.name)];
        paintMatch(best, own, bestRule.beginCaptures ?? bestRule.captures);
        stack.push({ rule: bestRule, scopes: own, content: [...own, ...names(bestRule.contentName)] });
      }
      pos = end;
      if (pos >= line.length && best[0].length === 0 && bestRule) break;
    }
    paint(pos, line.length, stack[stack.length - 1].content);
    result.push(scopes);
  }
  return { lines: text.split("\n"), scopes: result, depth: stack.length - 1 };
}

// ---- 1. every regex compiles, every include resolves -------------------------------------

const produced = new Set();
(function walk(node) {
  if (Array.isArray(node)) return node.forEach(walk);
  if (!node || typeof node !== "object") return;
  for (const key of ["match", "begin", "end"]) {
    if (typeof node[key] === "string") {
      try {
        regex(node[key]);
      } catch (e) {
        fail(`regex does not compile: ${node[key]} (${e.message})`);
      }
    }
  }
  for (const key of ["name", "contentName"]) {
    if (typeof node[key] === "string" && node !== grammar) names(node[key]).forEach((n) => produced.add(n));
  }
  if (typeof node.include === "string" && node.include !== "$self" && !grammar.repository[node.include.slice(1)]) {
    fail(`unresolved include ${node.include}`);
  }
  Object.values(node).forEach(walk);
})(grammar);

// ---- 2. expected scopes ------------------------------------------------------------------

/** `needle` picks the line (first line containing it); `token` is a part of `needle`. */
function expect(tok, needle, token, scope, absent = false) {
  const row = tok.lines.findIndex((l) => l.includes(needle));
  if (row < 0) return fail(`line not found: ${needle}`);
  const col = tok.lines[row].indexOf(needle) + needle.indexOf(token);
  if (needle.indexOf(token) < 0) return fail(`token ${token} is not part of ${needle}`);
  for (let i = col; i < col + token.length; i++) {
    const has = tok.scopes[row][i].split(" ").some((s) => s === scope || s.startsWith(scope + "."));
    if (has === absent) {
      return fail(
        `line ${row + 1} \`${needle}\`: \`${token}\` should ${absent ? "not " : ""}be ${scope}, is: ${tok.scopes[row][i]}`,
      );
    }
  }
}

const sample = tokenize(readFileSync(join(here, "sample.ic"), "utf8"));
const yes = (needle, token, scope) => expect(sample, needle, token, scope);
const no = (needle, token, scope) => expect(sample, needle, token, scope, true);

if (sample.depth !== 0) fail(`sample.ic ends inside ${sample.depth} unclosed region(s)`);

// comments
yes("// Ichor syntax sample", "Ichor", "comment.line.double-slash");
yes("comments: E0401, E0105", "E0401", "constant.other.error-code");
yes("comments: E0401, E0105, W0001", "W0001", "constant.other.error-code");
yes("//! error: E0401 @12", "//!", "comment.line.directive");
yes("//! error: E0401 @12", "error", "keyword.other.directive");
yes("//! error: E0401 @12", "E0401", "constant.other.error-code");
yes("//! panic: index", "panic", "keyword.other.directive");
yes("//! tests: 3 passed", "tests", "keyword.other.directive");
yes("/// A doc comment", "doc", "comment.line.documentation");
yes("a code such as E0311", "E0311", "constant.other.error-code");
yes("/* A block comment /* with", "A block", "comment.block");
yes("nested one, E0102 */ that is still open here. */", "still open", "comment.block");
yes("nested one, E0102 */", "E0102", "constant.other.error-code");
no("import std.math as m", "import", "comment");

// imports, constants, numbers
yes("import std.math as m", "import", "keyword.control.import");
yes("import std.math as m", "std.math", "entity.name.namespace");
yes("import std.math as m", "as", "keyword.other");
yes("import std.math.{PI}", "PI", "variable.other.constant");
yes("const MAX_ROWS: u64 = 25", "const", "storage.type");
yes("const MAX_ROWS: u64 = 25", "MAX_ROWS", "variable.other.constant");
yes("const MAX_ROWS: u64 = 25", "u64", "support.type.primitive");
yes("const MAX_ROWS: u64 = 25", "25", "constant.numeric.integer.decimal");
yes("= 1_000_000", "1_000_000", "constant.numeric.integer.decimal");
yes("= 0xff_FF", "0xff_FF", "constant.numeric.integer.hexadecimal");
yes("= 0b1010_0101", "0b1010_0101", "constant.numeric.integer.binary");
yes("= 0o17", "0o17", "constant.numeric.integer.octal");
yes("= 0.5", "0.5", "constant.numeric.float");
yes("= 2.5e-3", "2.5e-3", "constant.numeric.float");
yes("= 1e21", "1e21", "constant.numeric.float");
yes("for i in 0..3 {", "0", "constant.numeric.integer.decimal");
yes("for i in 0..3 {", "..", "keyword.operator.range");
yes("for i in 0..3 {", "3", "constant.numeric.integer.decimal");
yes("for i in 0..=3 {", "..=", "keyword.operator.range");
yes("{deep.0.1}", "0", "constant.numeric.integer.tuple-index");
yes("{deep.0.1}", "1", "constant.numeric.integer.tuple-index");
no("{deep.0.1}", "0.1", "constant.numeric.float");

// types by the uppercase rule, definitions
yes("struct Point { x: f64", "struct", "storage.type");
yes("struct Point { x: f64", "Point", "entity.name.type");
yes("} deriving Eq, Show, Copy", "deriving", "keyword.other");
yes("} deriving Eq, Show, Copy", "Show", "entity.name.type");
yes("enum Shape {", "Shape", "entity.name.type");
yes("    Circle(f64),", "Circle", "entity.name.type");
yes("type Grid = List<List<i64>>", "type", "storage.type");
yes("type Grid = List<List<i64>>", "List", "entity.name.type");
yes("type Grid = List<List<i64>>", "i64", "support.type.primitive");
yes("struct Pair<A, B> { a: A, b: B }", "A", "entity.name.type");
yes("trait Measure {", "trait", "storage.type");
yes("other: Self", "Self", "storage.type.self");
yes("fn bigger(self, other", "self", "variable.language.self");
yes("impl Measure for Shape {", "impl", "storage.type");
yes("impl Measure for Shape {", "for", "keyword.control");
yes("-> Never {", "Never", "entity.name.type");
yes("var slot: i64? = None", "?", "keyword.operator.question");
yes("var slot: i64? = None", "None", "support.constant.variant");
yes("slot = Some(ys[0])", "Some", "support.constant.variant");
yes("interface Store {", "interface", "storage.type");
yes("interface Store {", "Store", "entity.name.type");

// functions at definitions and calls
yes("fn area(self) -> f64", "fn", "storage.type.function");
yes("fn area(self) -> f64", "area", "entity.name.function");
yes("fn area(self) -> f64", "->", "keyword.operator.arrow");
yes("pub fn total<T: Measure>", "pub", "storage.modifier");
yes("pub fn total<T: Measure>", "total", "entity.name.function");
yes("fn shift(inout self, dx: f64)", "inout", "storage.modifier");
yes("fn into_pair(own self)", "own", "storage.modifier");
yes("(f: fn(i64) -> i64", "fn", "storage.type");
no("(f: fn(i64) -> i64", "fn", "entity.name.function");
yes("xs.fold(0.0, (acc, s) => acc + s.area())", "fold", "entity.name.function.call");
yes("xs.fold(0.0, (acc, s) => acc + s.area())", "=>", "keyword.operator.arrow.fat");
yes("u64(u32(c) - u32('0'))", "u64", "support.type.primitive");
yes("max(depth(*l), depth(*r))", "max", "support.function.prelude");
yes("max(depth(*l), depth(*r))", "depth", "entity.name.function.call");
yes("Channel<i64>.new(0)", "new", "entity.name.function.call");
yes("println(literals())", "println", "support.function.prelude");
yes("println(literals())", "literals", "entity.name.function.call");
yes("math.PI * r * r", "math", "source.ichor");
no("math.PI * r * r", "math", "entity");
yes("e: TooBig => e.limit", "limit", "variable.other.member");
yes("u32.try(n) else u32.MAX", "try", "entity.name.function.call");
no("u32.try(n) else u32.MAX", "try", "keyword");
yes("u32.try(n) else u32.MAX", "else", "keyword.control");
yes("u32.try(n) else u32.MAX", "MAX", "variable.other.constant");
yes("{ try digit(c) }", "try", "keyword.control");
no("if let Some(v) = xs.first() {", "first", "keyword");

// chars and strings
yes("let letter = 'a'", "'a'", "string.quoted.single");
yes("let newline = '\\n'", "\\n", "constant.character.escape");
yes("let quote = '\\''", "'\\''", "string.quoted.single");
yes("let quote = '\\''", "\\'", "constant.character.escape");
yes("let slash = '\\\\'", "\\\\", "constant.character.escape");
yes("'\\u{1F600}'", "\\u{1F600}", "constant.character.escape");
yes("'a'..='z' | 'A'..='Z'", "'z'", "string.quoted.single");
yes("'a'..='z' | 'A'..='Z'", "..=", "keyword.operator.range");
yes("'a'..='z' | 'A'..='Z'", "|", "keyword.operator.bitwise");
yes('let name = "Ada"', '"Ada"', "string.quoted.double");
for (const esc of ["\\t", "\\r", "\\0", "\\\\", '\\"', "\\{", "\\}", "\\u{48}", "\\n"]) {
  yes('let plain = "tab\\t cr\\r nul\\0 slash\\\\ quote\\" braces \\{ \\} unicode \\u{48}\\n"', esc, "constant.character.escape");
}
yes('unicode \\u{48}\\n"', "unicode", "string.quoted.double");
no('unicode \\u{48}\\n"', "unicode", "meta.interpolation");
yes('"hi {name}, you are {age + 1}"', "hi ", "string.quoted.double");
yes('"hi {name}, you are {age + 1}"', "{name}", "meta.interpolation");
yes('"hi {name}, you are {age + 1}"', "{", "punctuation.section.interpolation.begin");
yes('"hi {name}, you are {age + 1}"', "+", "keyword.operator.arithmetic");
yes('"hi {name}, you are {age + 1}"', "1", "constant.numeric.integer");
no('"hi {name}, you are {age + 1}"', ", you are ", "meta.interpolation");
yes('"outer {"inner {name.len()}"} done"', "inner ", "string.quoted.double");
yes('"outer {"inner {name.len()}"} done"', "inner ", "meta.interpolation");
yes('"outer {"inner {name.len()}"} done"', "len", "entity.name.function.call");
yes('"outer {"inner {name.len()}"} done"', " done", "string.quoted.double");
no('"outer {"inner {name.len()}"} done"', " done", "meta.interpolation");
yes('"at {Point { x: 1.0, y: 2.0 }}"', "Point", "entity.name.type");
yes('"at {Point { x: 1.0, y: 2.0 }}"', "2.0", "constant.numeric.float");
yes('"at {Point { x: 1.0, y: 2.0 }}"', "}}", "meta.interpolation");
no("    let raw = r", "raw", "string");
yes('r"C:\\dir\\{not interpolated}\\n"', "r", "storage.type.string");
yes('r"C:\\dir\\{not interpolated}\\n"', "C:\\dir\\{not interpolated}\\n", "string.quoted.double.raw");
no('r"C:\\dir\\{not interpolated}\\n"', "C:\\dir\\{not interpolated}\\n", "constant.character.escape");
no('r"C:\\dir\\{not interpolated}\\n"', "{not interpolated}", "meta.interpolation");
yes('span lines"', "span lines", "string.quoted.double");
yes("let chars = ", "let", "storage.type");
no("let chars = ", "let", "string");

// operators
yes("var x = a + b - a * b / 3 % 5", "=", "keyword.operator.assignment");
for (const op of ["+", "-", "*", "/", "%"]) yes("a + b - a * b / 3 % 5", op, "keyword.operator.arithmetic");
for (const op of ["+=", "-=", "*=", "/=", "%="]) yes("x += 1; x -= 1; x *= 2; x /= 2; x %= 7", op, "keyword.operator.assignment.compound");
for (const op of ["&=", "|=", "^=", "<<=", ">>="]) yes("x &= 0xff; x |= 0b1; x ^= 0o7; x <<= 2; x >>= 1", op, "keyword.operator.assignment.compound");
yes("x += 1; x -= 1", ";", "punctuation.terminator");
for (const op of ["+%", "-%", "*%"]) yes("a +% b -% 1 *% 2", op, "keyword.operator.arithmetic.wrapping");
for (const op of ["~", "&", "|", "^"]) yes("~a & b | a ^ b << 1 >> 1", op, "keyword.operator.bitwise");
for (const op of ["<<", ">>"]) yes("~a & b | a ^ b << 1 >> 1", op, "keyword.operator.bitwise.shift");
for (const op of ["< ", "<=", "> ", ">=", "==", "!="]) yes("a < b && a <= b || a > b && a >= b || a == b || !(a != b)", op.trim(), "keyword.operator.comparison");
for (const op of ["&&", "||"]) yes("a < b && a <= b || a > b", op, "keyword.operator.logical");
yes("|| !(a != b)", "!", "keyword.operator.bang");
yes("-> u64 ! DigitError | TooBig {", "!", "keyword.operator.bang");
yes("digit(c)? }", "?", "keyword.operator.question");
yes("swap(&p, &q)", "&", "keyword.operator.bitwise");
yes("swap(&p, &q)", "swap", "support.function.prelude");

// keywords
for (const [needle, kw] of [
  ["if x < 0 { continue } else if x > limit { break } else", "if"],
  ["if x < 0 { continue } else if x > limit { break } else", "continue"],
  ["if x < 0 { continue } else if x > limit { break } else", "else"],
  ["if x < 0 { continue } else if x > limit { break } else", "break"],
  ["for x in xs {", "in"],
  ["while n < 10", "while"],
  ["let found = loop {", "loop"],
  ["let kind = match last {", "match"],
  ["else { return sum }", "return"],
  ["defer println(kind)", "defer"],
  ["{ raise BadDigit(c) }", "raise"],
  ["small(s) catch {", "catch"],
  ["with Store = &store {", "with"],
  ["spawn worker(1, results)", "spawn"],
]) {
  yes(needle, kw, "keyword.control");
}
yes("-> i64 uses Console {", "uses", "keyword.other");
yes('assert bump("hits") == 1', "assert", "keyword.other");
yes("var sum = 0", "var", "storage.type");
yes("let deep = ((1, 'x'), true, false)", "true", "constant.language.boolean");
yes("let deep = ((1, 'x'), true, false)", "false", "constant.language.boolean");
yes("    group {", "group", "keyword.control.concurrency");
yes("= gather { crunch(2)", "gather", "keyword.control.concurrency");
yes("let winner = first { crunch(4)", "first", "keyword.control.concurrency");
no("let first = results.try_recv()", "first", "keyword");
no("a + b + winner + first", "first", "keyword");

// test and prop names
yes('test "bump counts up" {', "test", "storage.type.test");
yes('test "bump counts up" {', "bump counts up", "entity.name.function.test");
yes('test "digits parse, \\"quoted\\" names too" {', "names too", "entity.name.function.test");
yes('test "digits parse, \\"quoted\\" names too" {', '\\"', "constant.character.escape");
yes('prop "reversing twice is the identity" (xs: List<i64>) {', "prop", "storage.type.test");
yes('prop "reversing twice is the identity" (xs: List<i64>) {', "reversing twice", "entity.name.function.test");
yes('prop "reversing twice is the identity" (xs: List<i64>) {', "List", "entity.name.type");
yes("b: i64 in 0..=500) {", "in", "keyword.control");

// malformed input (cannot live in sample.ic, which is meant to be a valid program)
const bad = tokenize(['let a = "x \\q {} y"', "let b = '\\q'", "let c = 12"].join("\n"));
expect(bad, '"x \\q {} y"', "\\q", "invalid.illegal.escape");
expect(bad, '"x \\q {} y"', "{}", "invalid.illegal.empty-interpolation");
expect(bad, "'\\q'", "'\\q'", "invalid.illegal.char");
expect(bad, "let c = 12", "12", "constant.numeric.integer.decimal");

// ---- 3. coverage: every scope the grammar can produce occurs in sample.ic ----------------

const seen = new Set(sample.scopes.flat().flatMap((s) => s.split(" ")));
for (const scope of [...produced].sort()) {
  if (!scope.startsWith("invalid.") && !seen.has(scope)) fail(`sample.ic never produces ${scope}`);
}

console.log(failures === 0 ? `ok: ${produced.size} scopes, all checks passed` : `${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
