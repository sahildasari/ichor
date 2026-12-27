// `ichor fix` (SPEC.md §13), for tests/cli/cases.mjs: each kind of change with the file before and
// after it. A second run has to change nothing more, and without `--write` nothing is written.

const main = (body, above = "") => `${above}fn main() {\n    ${body}\n}\n`;
const P = "struct Point { left: i64, right: i64 }\n";

/** `before` becomes `after`, without an error left. */
const fixes = (name, before, after, files = {}) => ({
  name: `fix_${name}`, files: { "a.ic": before, ...files }, args: ["fix", "a.ic"], status: 0, stderr: "", stdout: /, not written yet: ichor fix a\.ic --write\n$/, leaves: { "a.ic": before },
  then: [
    { args: ["fix", "a.ic", "--write"], status: 0, stderr: "", stdout: /\n\d+ changes? written to a\.ic\n$/, leaves: { "a.ic": after, ...files } },
    { args: ["fix", "a.ic", "--write"], status: 0, stderr: "", stdout: "no errors\n", leaves: { "a.ic": after } },
  ],
});

/** Nothing is changed; `stdout` says why. */
const keeps = (name, text, stdout, files = {}) => ({
  name: `fix_not_${name}`, files: { "a.ic": text, ...files }, args: ["fix", "a.ic", "--write"], status: 1, stderr: "", stdout, leaves: { "a.ic": text, ...files },
});

export const fix = [
  // misspelled names
  fixes("variable", main("let total = 1\n    println(totl)"), main("let total = 1\n    println(total)")),
  fixes("in_text", main('let total = 1\n    println("\u00e4 {totl + 1}")'), main('let total = 1\n    println("\u00e4 {total + 1}")')),
  fixes("function", main("prinln(1)"), main("println(1)")),
  fixes("type", main("println(size(Point { left: 1, right: 2 }))", `${P}fn size(p: Piont) -> i64 { p.left }\n`), main("println(size(Point { left: 1, right: 2 }))", `${P}fn size(p: Point) -> i64 { p.left }\n`)),
  fixes("field", main("let p = Point { left: 1, right: 2 }\n    println(p.rihgt)", P), main("let p = Point { left: 1, right: 2 }\n    println(p.right)", P)),
  fixes("field_in_literal", main("let p = Point { left: 1, rigth: 2 }\n    println(p.right)", P), main("let p = Point { left: 1, right: 2 }\n    println(p.right)", P)),
  fixes("field_in_pattern", main("let Point { letf: a, right: b } = Point { left: 1, right: 2 }\n    println(a + b)", P), main("let Point { left: a, right: b } = Point { left: 1, right: 2 }\n    println(a + b)", P)),
  fixes("method", main("let xs = [1, 2]\n    println(xs.revresed().len())\n    println(xs.lenn())").replace("xs.revresed()", "xs"), main("let xs = [1, 2]\n    println(xs.len())\n    println(xs.len())")),
  fixes("variant", main("let k = Kind.Smal\n    match k { Small => println(1), Large => println(2) }", "enum Kind { Small, Large }\n"), main("let k = Kind.Small\n    match k { Small => println(1), Large => println(2) }", "enum Kind { Small, Large }\n")),
  fixes("host_method", main("println(Clock.now_sm() > 0)"), main("println(Clock.now_ms() > 0)")),
  fixes("import", main("println(double(2))", "import other.{duoble, double}\n").replace("duoble, double", "duoble"), main("println(double(2))", "import other.{double}\n"), { "other.ic": "pub fn double(x: i64) -> i64 { x * 2 }\n" }),
  fixes("in_module", main("println(other.duoble(2))", "import other\n"), main("println(other.double(2))", "import other\n"), { "other.ic": "pub fn double(x: i64) -> i64 { x * 2 }\n" }),
  // names of other languages with exactly one counterpart
  fixes("other_languages",
    main("let a: boolean = True\n    let b: Vec<String> = []\n    let c: HashMap<string, usize> = Map.new()\n    let d: double = 1.5\n    println(a && !False && b.len() + c.len() == 0 && d > 1.0)"),
    main("let a: bool = true\n    let b: List<str> = []\n    let c: Map<str, u64> = Map.new()\n    let d: f64 = 1.5\n    println(a && !false && b.len() + c.len() == 0 && d > 1.0)")),
  fixes("this", main("println(Point { left: 1, right: 2 }.sum())", `${P}impl Point { fn sum(self) -> i64 { this.left + this.right } }\n`), main("println(Point { left: 1, right: 2 }.sum())", `${P}impl Point { fn sum(self) -> i64 { self.left + self.right } }\n`)),
  // a method without `()`
  fixes("call", main("println([1, 2].len)"), main("println([1, 2].len())")),
  fixes("call_own", main("println(Point { left: 1, right: 2 }.sum + 1)", `${P}impl Point { fn sum(self) -> i64 { self.left + self.right } }\n`), main("println(Point { left: 1, right: 2 }.sum() + 1)", `${P}impl Point { fn sum(self) -> i64 { self.left + self.right } }\n`)),
  // `deriving` and the import it needs
  fixes("deriving", main("println(Point { left: 1, right: 2 })", P), main("println(Point { left: 1, right: 2 })", P.replace("}", "} deriving Show"))),
  fixes("deriving_two", main("println(A.B)\n    println(A.B == A.C)", "enum A { B, C }\n"), main("println(A.B)\n    println(A.B == A.C)", "enum A { B, C } deriving Show, Eq\n")),
  fixes("deriving_more", main("println(A.B == A.C)", "enum A {\n    B, C\n} deriving Show\n"), main("println(A.B == A.C)", "enum A {\n    B, C\n} deriving Show, Eq\n")),
  fixes("deriving_error", `struct Oops { n: i64 }\nfn main() ! Oops { raise Oops { n: 1 } }\n`, `struct Oops { n: i64 } deriving Show\nfn main() ! Oops { raise Oops { n: 1 } }\n`),
  fixes("deriving_prop", 'struct S { n: u8 } deriving Show\nprop "small" (s: S) { assert s.n < 255 || s.n == 255 }\n', 'struct S { n: u8 } deriving Show, Arbitrary\nprop "small" (s: S) { assert s.n < 255 || s.n == 255 }\n'),
  fixes("deriving_json", main("println(json.encode(Point { left: 1, right: 2 }))", `import std.json\n\n${P}`), main("println(json.encode(Point { left: 1, right: 2 }))", `import std.json\n\n${P.replace("}", "} deriving Json")}`)),
  fixes("import_json", `// About this file.\n\n// A place.\n${P.replace("}", "} deriving Json")}fn main() {}\n`, `// About this file.\n\nimport std.json\n\n// A place.\n${P.replace("}", "} deriving Json")}fn main() {}\n`),
  fixes("import_json_after", `import std.math\n${P.replace("}", "} deriving Json")}fn main() { println(math.PI > 3.0) }\n`, `import std.math\nimport std.json\n${P.replace("}", "} deriving Json")}fn main() { println(math.PI > 3.0) }\n`),
  // one change can show the next error, which is fixed as well
  fixes("follow_up", main("println(pount.letf)", `${P}`).replace("println", "let point = Point { left: 1, right: 2 }\n    println"), main("println(point.left)", `${P}`).replace("println", "let point = Point { left: 1, right: 2 }\n    println")),
  // the rest of the file stays byte for byte as it was
  fixes("bom_crlf_tabs", "\uFEFFfn main() {\r\n\tlet total = 1  \r\n\tprintln(totl)\r\n}", "\uFEFFfn main() {\r\n\tlet total = 1  \r\n\tprintln(total)\r\n}"),

  // what it shows
  {
    name: "fix_output", files: { "a.ic": main("let total = 1\n    println(totl)\n    println(size(1))\n    let x: i64 = true", "fn seize(x: str) {}\n") }, args: ["fix", "a.ic"], status: 1, stderr: "",
    stdout: "a.ic:4\n  -     println(totl)\n  +     println(total)\n"
      + "not done: a.ic:5:13: Change `size` to `seize`\n  it would lead to E0301: type mismatch: expected `str`, found `{integer}`\n"
      + "1 change, not written yet: ichor fix a.ic --write\n2 errors left for you: ichor check a.ic\n",
  },
  { name: "fix_no_errors", files: { "a.ic": 'fn main() { println("hi") }\n' }, args: ["fix", "a.ic"], status: 0, stdout: "no errors\n", stderr: "" },
  { name: "fix_syntax_error", files: { "a.ic": "fn main( { totl }\n" }, args: ["fix", "a.ic", "--write"], status: 1, stdout: "", stderr: /^error\[E0101\]/, leaves: { "a.ic": "fn main( { totl }\n" } },
  { name: "fix_no_file", args: ["fix", "none.ic"], status: 1, stdout: "", stderr: /cannot read `none\.ic`/ },
  { name: "fix_nothing_named", args: ["fix"], status: 2, stderr: /`ichor fix` takes exactly one file/ },

  // what is left to a person
  keeps("clone", main('let a = "x".repeat(2)\n    let b = a\n    println(a + b)'), "nothing to change\n1 error left for you: ichor check a.ic\n"),
  keeps("uses", main("f()", "fn f() { println(1) }\n").replace("fn f()", "pub fn f()").replace("println(1)", 'Fs.remove("x") else ()'), /^nothing to change\n/),
  keeps("copy", main("twice(Point { left: 1, right: 2 })", `${P}fn twice<T: Copy>(x: T) {}\n`), /^nothing to change\n/),
  keeps("two_candidates", main("let item1 = 1\n    let item2 = 2\n    println(item3 + item1 + item2)"), "nothing to change\n1 error left for you: ichor check a.ic\n"),
  keeps("misspelled_declaration", main("let totl = 1\n    println(total)\n    println(total + 1)"), "not done: a.ic:3:13: Change `total` to `totl`\n  `totl` is only declared, not used: the declaration may be what is misspelled\nnothing to change\n2 errors left for you: ichor check a.ic\n"),
  fixes("same_mistake_twice", main("let total = 1\n    println(totl)\n    println(totl + total)"), main("let total = 1\n    println(total)\n    println(total + total)")),
  fixes("builtin_twice", main("prinln(1)\n    prinln(2)\n    println(3)"), main("println(1)\n    println(2)\n    println(3)")),
  keeps("new_error", main("let total = true\n    println(totl + 1)"), /^not done: a\.ic:3:13: Change `totl` to `total`\n {2}it would lead to E03\d\d: .*\nnothing to change\n1 error left/),
  keeps("deriving_impossible", main("println(S { f: x => x })", "struct S { f: fn(i64) -> i64 }\n"), /^not done: .*Add `deriving Show` to `S`\n {2}it would/),
  keeps("other_file", main("println(other.f())", "import other\n"), "nothing to change\n1 error left for you: ichor check a.ic\n", { "other.ic": "pub fn f() -> i64 {\n    let total = 1\n    totl\n}\n" }),
];
