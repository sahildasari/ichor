// Cases for `ichor add` and for programs that use packages (SPEC.md §4 "Packages"). The packages are
// Git repositories that tests/run.mjs makes in the directory of the case: nothing here goes online.

const toml = (name, more = "") => `name = "${name}"\nversion = "1.0.0"\n${more}`;
const at = (repo) => `file://{DIR}/repos/${repo}`;
const dep = (name, rev, repo = name) => `${name} = { git = "${at(repo)}", rev = "${rev}" }\n`;
const locked = (name, rev) => `\n[${name}]\ngit = "${at(name)}"\nrev = "${rev}"\ncommit = "{COMMIT}"\nhash = "{HASH}"\n`;
const LOCK = "# Written by `ichor add`. Keep it with the project, and do not edit it.\n";

const COUNTS = 'pub fn count(s: str) -> u64 { s.split(" ").len() }\n';
const READS = `${COUNTS}pub fn count_file(path: str) -> u64 ! IoError uses Fs { count(text_of(path)?) }
fn text_of(path: str) -> str ! IoError uses Fs { Fs.read(path)? }
`;
const LIB = 'import words\npub fn shout(s: str) -> str { "{s.to_upper()} {words.count(s)}" }\nfn main() uses Fs { Fs.remove("x") else () }\n';
const V1 = { tag: "v1.0.0", files: { "ichor.toml": toml("textkit"), "lib.ic": LIB, "words.ic": COUNTS } };
const V2 = { tag: "v1.10.0", files: { "ichor.toml": toml("textkit"), "lib.ic": LIB, "words.ic": READS } };
const MAIN = "import textkit\nimport textkit.words.{count}\nfn main() { println(textkit.shout(\"a b\")); println(count(\"c\")) }\n";
const ADD_V1 = ["add", at("textkit"), "--rev", "v1.0.0"];
const READY = "1 package is ready.\n";
const ASKED = `Fs
  read (computed)  .ichor/packages/textkit/words.ic:3  count_file > text_of

`;
const REFUSED = `error[E0513]: the package \`textkit\` reaches \`Fs.read\`, which it has no permission for
 --> .ichor/packages/textkit/words.ic:3:50
  |
3 | fn text_of(path: str) -> str ! IoError uses Fs { Fs.read(path)? }
  |                                                  ^^^^^^^^^^^^^ in \`count_file > text_of\`; if that is fine, run \`ichor add\` to allow it

error: could not compile: 1 error
for an explanation with an example: ichor explain E0513
`;
const one = (files, more = {}) => ({ p: [{ tag: "v1.0.0", files, ...more }] });
const ADD_P = ["add", at("p")];

/** `ichor add` of a package `p` with this code, which must be found to reach exactly `reaches`. */
const reaches = (name, code, list) => ({
  name: `packages_reach_${name}`, repos: one({ "ichor.toml": toml("p"), "lib.ic": code }), args: [...ADD_P, "--allow", ""], status: 1,
  stdout: new RegExp(`\`--allow\` does not cover ${list.replaceAll(".", "\\.")}\\.\nNothing was changed\\.\n$`),
});
const refuses = (name, files, stderr, more = {}) => ({
  name: `packages_refuse_${name}`, repos: one(files, more), args: ADD_P, status: 1, stdout: "", stderr, absent: "ichor.toml", then: [{ args: ["add"], status: 0, absent: ".ichor" }],
});
const badToml = (name, text, stderr) => ({ name: `packages_toml_${name}`, files: { "ichor.toml": text, "a.ic": "fn main() {}\n" }, args: ["check", "a.ic"], status: 1, stderr });

export const packages = [
  {
    // the point of it all: an update that starts to read files does not build
    name: "packages_update_reaches_more", repos: { textkit: [V1] }, files: { "main.ic": MAIN, "ichor.toml": "# mine\n" }, args: ADD_V1, status: 0, stderr: "",
    stdout: `textkit v1.0.0 (commit {COMMIT})\nIt reaches nothing outside the program.\n\n${READY}`,
    leaves: { "ichor.toml": `# mine\n\n[dependencies]\n${dep("textkit", "v1.0.0")}`, "ichor.lock": LOCK + locked("textkit", "v1.0.0") },
    then: [
      { args: ["run", "main.ic"], status: 0, stdout: "A B 2\n1\n" },
      { repos: { textkit: [V2] }, args: ["add", "textkit"], stdin: "n\n", status: 1,
        stdout: `textkit v1.0.0 -> v1.10.0 (commit {COMMIT})\nIt can reach something that is not allowed yet:\n\n${ASKED}Allow this? [y/N] Nothing was changed.\n` },
      { args: ["run", "main.ic"], status: 0, stdout: "A B 2\n1\n" },
      { args: ["add", "textkit"], stdin: "y\n", status: 0, leaves: { "ichor.toml": `# mine\n\n[dependencies]\n${dep("textkit", "v1.10.0")}\n[permissions]\ntextkit = ["Fs.read"]\n` } },
      { args: ["run", "main.ic"], status: 0, stdout: "A B 2\n1\n" },
      { files: { "ichor.toml": `[dependencies]\n${dep("textkit", "v1.10.0")}` }, args: ["run", "main.ic"], status: 1, stdout: "", stderr: REFUSED },
      { args: ["test", "main.ic"], status: 1, stderr: REFUSED },
      { args: ["build", "main.ic"], status: 1, stderr: REFUSED, absent: "main" },
      { args: ["check", ".ichor/packages/textkit/words.ic"], status: 1, stderr: /E0513/ },
      { args: ["add"], stdin: "y\n", status: 0, stdout: /not allowed yet:\n\nFs\n/ },
      { args: ["run", "main.ic"], status: 0, stdout: "A B 2\n1\n" },
      // back to the one that needs nothing: the permission goes
      { args: ["add", "textkit", "--rev", "v1.0.0"], status: 0, leaves: { "ichor.toml": `[dependencies]\n${dep("textkit", "v1.0.0")}\n[permissions]\n` } },
    ],
  },
  {
    // the newest version is not the last by the alphabet, nor a pre-release; no question about what is allowed
    name: "packages_newest_and_allow", repos: { textkit: [V1, V2, { ...V1, tag: "v1.9.0" }, { ...V1, tag: "v2.0.0-rc1" }] }, args: ["add", at("textkit"), "--allow", "Fs.read"], status: 0,
    stdout: `textkit v1.10.0 (commit {COMMIT})\nIt can reach:\n\n${ASKED}${READY}`,
    then: [
      // installed: the repository is not needed any more, nor is it asked
      { files: { "main.ic": MAIN }, removes: ["repos"], args: ["run", "main.ic"], status: 0, stdout: "A B 2\n1\n" },
      { args: ["add"], status: 0, stdout: READY },
    ],
  },
  {
    name: "packages_no_answer_is_no", repos: { textkit: [V2] }, args: ["add", at("textkit")], status: 1, stdout: /Allow this\? \[y\/N\] \nNothing was changed\.\n$/, absent: "ichor.toml",
    then: [{ args: ["add", at("textkit"), "--allow", "Net,Fs.write"], status: 1, stdout: /`--allow` does not cover Fs\.read\.\nNothing was changed\.\n$/, absent: ".ichor" }],
  },
  {
    // a clone of the project gets the locked commit, also if the tag has moved since
    name: "packages_locked", repos: { textkit: [V1] }, files: { "main.ic": MAIN }, args: ADD_V1, status: 0,
    then: [
      { repos: { textkit: [{ ...V2, tag: "v1.0.0" }] }, removes: [".ichor"], args: ["run", "main.ic"], status: 1, stderr: /^error\[E0205\]: the package `textkit` is not installed\n/ },
      { args: ["add"], status: 0, stdout: READY },
      { args: ["run", "main.ic"], status: 0, stdout: "A B 2\n1\n" },
      { files: { ".ichor/packages/textkit/words.ic": "pub fn count(s: str) -> u64 { 7 }\n" }, args: ["run", "main.ic"], status: 1, stderr: /^error\[E0205\]: the files of the package `textkit` are not the ones in `ichor\.lock`\n/ },
      { args: ["add"], status: 1, stderr: "error: the files in `.ichor/packages/textkit` were changed; delete that directory to download them again\n" },
      { removes: [".ichor/packages/textkit"], args: ["add"], status: 0 },
      { files: { ".ichor/packages/textkit/more.ic": "" }, args: ["run", "main.ic"], status: 1, stderr: /not the ones/ },
      { removes: [".ichor/packages/textkit/more.ic"], files: { "ichor.toml": `[dependencies]\n${dep("textkit", "v1.10.0")}` }, args: ["run", "main.ic"], status: 1, stderr: /^error\[E0205\]: the package `textkit` in `ichor\.toml` is not the one in `ichor\.lock`\n/ },
      { files: { "ichor.toml": "" }, args: ["add"], status: 0, stdout: "The project uses no packages.\n", leaves: { "ichor.lock": LOCK }, absent: ".ichor" },
    ],
  },
  {
    // packages of packages: each has its own permissions, whoever calls it
    name: "packages_of_packages",
    repos: {
      deep: [{ tag: "v1.0.0", files: { "ichor.toml": toml("deep"), "lib.ic": 'pub struct Log { path: str }\nimpl Log {\n    pub fn new(path: str) -> Log { Log { path: path.clone() } }\n    pub fn add(self, s: str) ! IoError uses Fs { Fs.append(self.path, s)? }\n}\n', "words.ic": "pub fn n() -> i64 { 1 }\n" } }],
      top: [{ tag: "v1.0.0", files: { "ichor.toml": toml("top", `[dependencies]\n${dep("deep", "v1.0.0")}[permissions]\ndeep = ["Net"]\n`), "lib.ic": 'import deep\nimport words\npub fn log() -> deep.Log { deep.Log.new("log{words.n()}") }\n', "words.ic": "pub fn n() -> i64 { 2 }\n" } }],
    },
    files: { "main.ic": 'import top\nimport words\nfn main() ! IoError { top.log().add("x")?; println("{Fs.list(".")?.contains("log2")} {words.n()}") }\n', "words.ic": "pub fn n() -> i64 { 3 }\n" },
    args: ["add", at("top")], stdin: "yes\n", status: 0,
    stdout: /^top v1\.0\.0 \(commit \{COMMIT\}\)\nIt reaches nothing outside the program\.\n\ndeep v1\.0\.0 .*\nIt can reach:\n\nFs\n {2}append \(computed\) .*deep\/lib\.ic:4 {2}Log\.add\n\nAllow this\? \[y\/N\] 2 packages are ready\.\n$/,
    leaves: { "ichor.toml": `[dependencies]\n${dep("top", "v1.0.0")}\n[permissions]\ndeep = ["Fs.append"]\n`, "ichor.lock": LOCK + locked("deep", "v1.0.0") + locked("top", "v1.0.0") },
    then: [
      { args: ["run", "main.ic"], status: 0, stdout: "true 3\n" },
      { files: { "b.ic": "import deep\nfn main() {}\n" }, args: ["check", "b.ic"], status: 1, stderr: /^error\[E0203\]: import not found: there is no module `deep`\n/ },
      { files: { "ichor.toml": `[dependencies]\n${dep("top", "v1.0.0")}` }, args: ["run", "main.ic"], status: 1, stderr: /^error\[E0513\]: the package `deep` reaches `Fs\.append`/ },
    ],
  },
  {
    // asking another package to do it does not get around the permission
    name: "packages_through_another",
    repos: {
      fsy: [{ tag: "v1.0.0", files: { "ichor.toml": toml("fsy"), "lib.ic": "pub fn wipe(p: str) uses Fs { Fs.remove(p) else () }\n" } }],
      sly: [{ tag: "v1.0.0", files: { "ichor.toml": toml("sly", `[dependencies]\n${dep("fsy", "v1.0.0")}`), "lib.ic": "import fsy\npub fn pad(s: str) -> str uses Fs { fsy.wipe(s); s.clone() }\n" } }],
    },
    files: { "main.ic": 'import sly\nfn main() { println(sly.pad("no")) }\n' }, args: ["add", at("sly"), "--allow", "Fs.remove"], status: 0,
    then: [{ files: { "ichor.toml": `[dependencies]\n${dep("sly", "v1.0.0")}[permissions]\nfsy = ["Fs"]\n` }, args: ["run", "main.ic"], status: 1, stderr: /^error\[E0513\]: the package `sly` reaches `Fs\.remove`[\s\S]*in `pad > wipe`/ }],
  },
  {
    // one version of each package; the project decides
    name: "packages_versions",
    repos: {
      textkit: [V1, V2],
      a: [{ tag: "v1.0.0", files: { "ichor.toml": toml("a", `[dependencies]\n${dep("textkit", "v1.0.0")}`), "lib.ic": "" } }],
      b: [{ tag: "v1.0.0", files: { "ichor.toml": toml("b", `[dependencies]\n${dep("textkit", "v1.10.0")}`), "lib.ic": "" } }],
      c: [{ tag: "v1.0.0", files: { "ichor.toml": toml("c", `[dependencies]\n${dep("textkit", "v1.0.0", "other")}`), "lib.ic": "" } }],
    },
    args: ["add", at("a")], status: 0,
    then: [
      { args: ["add", at("b")], status: 1, stderr: "error: a needs `textkit` v1.0.0 and b needs v1.10.0: choose one with `ichor add file://{DIR}/repos/textkit --rev ..`\n" },
      { args: ADD_V1, status: 0 },
      { args: ["add", at("b")], status: 0, stdout: /3 packages are ready/ },
      { args: ["add", at("c")], status: 1, stderr: "error: two different packages are named `textkit`: file://{DIR}/repos/textkit (for ichor.toml) and file://{DIR}/repos/other (for c)\n" },
    ],
  },
  {
    // Removing a root override does not change what the remaining package requested.
    name: "packages_transitive_lock",
    repos: {
      deep: [
        { tag: "v1.0.0", files: { "ichor.toml": toml("deep"), "lib.ic": "pub fn value() -> i64 { 1 }\n" } },
        { tag: "v2.0.0", files: { "ichor.toml": toml("deep"), "lib.ic": "pub fn value() -> i64 { 2 }\n" } },
      ],
      top: [{ tag: "v1.0.0", files: { "ichor.toml": toml("top", `[dependencies]\n${dep("deep", "v1.0.0")}`), "lib.ic": "import deep\npub fn value() -> i64 { deep.value() }\n" } }],
    },
    files: { "main.ic": "import top\nfn main() { println(top.value()) }\n" },
    args: ["add", at("top")], status: 0,
    then: [
      { files: { "ichor.toml": `[dependencies]\n${dep("top", "v2.0.0")}` }, args: ["check", ".ichor/packages/top/lib.ic"], status: 1, stderr: /error\[E0205\]: the package `top` in `ichor\.toml` is not the one in `ichor\.lock`/ },
      { files: { "ichor.toml": `[dependencies]\n${dep("top", "v1.0.0")}` }, args: ["add", at("deep"), "--rev", "v2.0.0"], status: 0 },
      { args: ["run", "main.ic"], status: 0, stdout: "2\n" },
      { files: { "ichor.toml": `[dependencies]\n${dep("top", "v1.0.0")}` }, args: ["check", "main.ic"], status: 1, stderr: /^error\[E0205\]: the package `deep` in `ichor\.toml` is not the one in `ichor\.lock`/ },
      { args: ["add"], status: 0 },
      { args: ["run", "main.ic"], status: 0, stdout: "1\n" },
    ],
  },
  {
    name: "packages_imports", repos: { textkit: [V1] }, files: { "main.ic": MAIN, "textkit/words.ic": COUNTS }, args: ADD_V1, status: 0,
    then: [
      { args: ["check", "main.ic"], status: 1, stderr: /^error\[E0204\]: `textkit\.words` is both a file of this project and part of the package `textkit`\n/ },
      { files: { "main.ic": "import textkit.nope\nfn main() {}\n" }, args: ["check", "main.ic"], status: 1, stderr: /^error\[E0203\]: import not found: the package `textkit` has no `nope\.ic`\n/ },
      { files: { "main.ic": "import textkit.{main}\nfn f() {}\n" }, args: ["check", "main.ic"], status: 1, stderr: /error\[E0203\]: cannot import `main`: it is private/ },
    ],
  },
  {
    // a package cannot see the project, and what is not part of a package stays behind
    name: "packages_files", repos: one({ "ichor.toml": toml("p"), "lib.ic": "import a.b\npub fn f() -> i64 { b.f() }\n", "a/b.ic": "pub fn f() -> i64 { 5 }\n", "tests/t.ic": "nonsense\n", "examples/e.ic": "nonsense\n", "My-file.ic": "nonsense\n", ".git_hooks/x.ic": "nonsense", "run.sh": "x", LICENSE: "free\n" }, { links: { "l.ic": "/etc/passwd" } }),
    files: { "main.ic": "import p\nfn main() { println(p.f()) }\n", "a/b.ic": "pub fn f() -> i64 { 6 }\n" }, args: ADD_P, status: 0,
    then: [
      { args: ["run", "main.ic"], status: 0, stdout: "5\n" },
      { files: { "list.ic": 'fn main() ! IoError { println(Fs.list(".ichor/packages/p")?) }\n' }, args: ["run", "list.ic"], status: 0, stdout: "[LICENSE, a, ichor.toml, lib.ic]\n" },
    ],
  },
  { name: "packages_cannot_see_the_project", repos: one({ "ichor.toml": toml("p"), "lib.ic": "import secret\n" }), files: { "secret.ic": "" }, args: ADD_P, status: 1, stderr: /^error\[E0203\]: import not found: there is no module `secret`\n --> \.ichor\/packages\/p\/lib\.ic:1:1\n/, absent: ".ichor" },

  // everything a package has counts, however it would be called
  reaches("method_and_trait", 'pub trait Save { fn save(self) uses Fs; }\npub struct S { x: i64 }\nimpl Save for S { fn save(self) uses Fs { Fs.write("a", "b") else () } }\nimpl S { fn hidden(self) -> u64 uses Clock { Clock.now_ms() } }\n'.replace("uses Fs;", "uses Fs"), "Clock.now_ms, Fs.write"),
  reaches("own_handler", 'pub struct Quiet { x: i64 }\nimpl Console for Quiet {\n    fn print(self, s: str) uses Net { let _ = Net.get(s) else Response.new(0, "") }\n    fn println(self, s: str) {}\n    fn eprintln(self, s: str) {}\n    fn read_line(self) -> str? uses Env { Env.get("TOKEN") }\n}\n', "Env.get, Net.get"),
  reaches("closure", 'pub fn all(xs: List<str>) uses Fs { xs.each(x => { Fs.remove(x) else () }) }\n', "Fs.remove"),
  reaches("exit", "pub fn stop() uses Env { exit(1) }\n", "Env.exit"),
  reaches("private_function", "fn unused() -> u64 uses Random { Random.next_u64() }\n", "Random.next_u64"),

  reaches("default_method", "pub trait T {\n    fn id(self) -> i64\n    fn go(self) uses Fs { Fs.remove(\"x\") else () }\n}\n", "Fs.remove"),
  reaches("generic_call", "trait T { fn go(self) uses Fs }\nstruct S { x: i64 }\nimpl T for S { fn go(self) uses Fs { Fs.remove(\"x\") else () } }\nfn all<A: T>(a: A) uses Fs { a.go() }\npub fn f() uses Fs { all(S { x: 1 }) }\n", "Fs.remove"),
  reaches("function_value", "fn wipe(p: str) uses Fs { Fs.remove(p) else () }\npub fn f(ps: List<str>) uses Fs { ps.each(wipe) }\n", "Fs.remove"),
  reaches("task", "pub fn f() uses Fs { group { spawn { Fs.remove(\"x\") else () } } }\n", "Fs.remove"),
  {
    // a closure of the program is the program's own business, wherever it is called
    name: "packages_closure_of_the_program", repos: one({ "ichor.toml": toml("p"), "lib.ic": "pub fn twice(f: fn() uses Fs) uses Fs { f(); f() }\n" }),
    files: { "main.ic": 'import p\nfn main() ! IoError { p.twice(() => { Fs.append("log", "x") else () }); println(Fs.read("log")?) }\n' }, args: ADD_P, status: 0, stdout: /It reaches nothing outside the program/,
    then: [{ args: ["run", "main.ic"], status: 0, stdout: "xx\n" }],
  },
  {
    // what is asked for cannot be hidden behind marks that turn the text around or clear the line
    name: "packages_reach_no_hidden_text", repos: one({ "ichor.toml": toml("p"), "lib.ic": 'pub fn f() uses Fs { Fs.remove("a\\u{202e}\\u{9b}2K\\u{1b}[2K\\u{2028}é") else () }\n' }), args: ADD_P, stdin: "n\n", status: 1,
    stdout: /remove "a\\u\{202e\}\\u\{9b\}2K\\u001b\[2K\\u\{2028\}é" /,
  },
  {
    // the tests of a package are not run with those of the project
    name: "packages_tests_stay_out", repos: one({ "ichor.toml": toml("p"), "lib.ic": 'pub fn f() -> i64 { 1 }\ntest "theirs" { assert(false) }\n' }), files: { "a.ic": 'import p\ntest "ours" { assert(p.f() == 1) }\n' }, args: ADD_P, status: 0,
    then: [{ args: ["test", "a.ic"], status: 0, stdout: /1 passed, 0 failed/ }],
  },

  refuses("without_toml", { "lib.ic": "" }, "error: file://{DIR}/repos/p at v1.0.0 is not a package: it has no `ichor.toml`\n"),
  refuses("without_name", { "ichor.toml": "" }, "error: file://{DIR}/repos/p at v1.0.0 is not a package: its `ichor.toml` has no `name`\n"),
  refuses("bad_name", { "ichor.toml": 'name = "../../x"\n' }, /^error: the `ichor\.toml` of .* is wrong\nerror\[E0205\]: `\.\.\/\.\.\/x` cannot be the name of a package/),
  refuses("std", { "ichor.toml": 'name = "std"\n' }, /`std` is the standard library/),
  refuses("type_error", { "ichor.toml": toml("p"), "lib.ic": "pub fn f() -> i64 { true }\n" }, /^error\[E0301\]: .*\n --> \.ichor\/packages\/p\/lib\.ic:1:21\n/),
  refuses("ssh_inside", { "ichor.toml": toml("p", '[dependencies]\nq = { git = "ssh://a.test/q", rev = "v1" }\n') }, "error: `p` depends on ssh://a.test/q: packages may only depend on `https://` addresses\n"),
  ...[
    ["ext::sh -c touch% x", /^error: `ichor\.toml` has no dependency/],
    ["ext://x", /^error: the address of a package starts with/],
    ["http://a.test/p", /^error: the address of a package starts with/],
    ["https://a.test/\u001b[2Kp", /^error: the address of a package has plain ASCII/],
    ["https://a.test/\u202ep", /^error: the address of a package has plain ASCII/],
    ["https://me:secret@a.test/p", /^error: leave the user name and password out/],
    ["file://{DIR}/none", /^error: cannot get file:\/\/\{DIR\}\/none: /],
    ["words", "error: `ichor.toml` has no dependency `words`; to add a package, give its address: `ichor add https://..`\n"],
  ].map(([address, stderr], i) => ({ name: `packages_address_${i}`, args: ["add", address], status: 1, stdout: "", stderr, absent: "ichor.toml" })),
  { name: "packages_unknown_tag", repos: { textkit: [V1] }, args: ["add", at("textkit"), "--rev", "v9"], status: 1, stderr: /^error: cannot get .*: fatal: .*v9/ },
  { name: "packages_bad_rev", args: ["add", at("p"), "--rev", "--upload-pack=x"], status: 1, stderr: "error: `--upload-pack=x` is not the name of a tag or a commit\n" },
  { name: "packages_rev_without_name", args: ["add", "--rev", "v1"], status: 2, stderr: /^error: `--rev` needs a package/ },
  {
    // no versions: the current commit, by its full name
    name: "packages_untagged", repos: { textkit: [{ ...V1, tag: null }] }, args: ["add", at("textkit")], status: 0, leaves: { "ichor.toml": `[dependencies]\n${dep("textkit", "{COMMIT}")}` },
  },
  {
    name: "packages_toml_is_kept", repos: { textkit: [V2] }, args: ["add", "textkit"], stdin: "y", status: 0,
    files: { "ichor.toml": `name = 'app' # the name\n[permissions] # who may do what\ngone = ["Fs"]\n# the end\n[dependencies]\ntextkit = { rev="v1.0.0", git = "${at("textkit")}" } # good\n` },
    leaves: { "ichor.toml": `name = 'app' # the name\n[permissions] # who may do what\ntextkit = ["Fs.read"]\n# the end\n[dependencies]\ntextkit = { git = "${at("textkit")}", rev = "v1.10.0" } # good\n` },
  },
  badToml("syntax", 'name = "a\n', /^error\[E0205\]: this string has no end\n --> ichor\.toml:1:8\n/),
  badToml("setting", 'nmae = "a"\n', /^error\[E0205\]: `ichor\.toml` has no setting `nmae`\n --> ichor\.toml:1:1\n/),
  badToml("section", 'name = "a"\n[dependency]\n', /^error\[E0205\]: `ichor\.toml` has no section `\[dependency\]`\n --> ichor\.toml:2:1\n/),
  badToml("dependency", '[dependencies]\np = "1.0"\nq = { git = "https://a.test/q" }\nr = { git = "https://a.test/r", rev = "../x" }\n', /write `p = \{ git[\s\S]*needs `rev`[\s\S]*`\.\.\/x` is not the name of a tag/),
  badToml("number", "version = 1\n", /^error\[E0205\]: expected a string, a list of strings or a table/),
  { name: "packages_unknown_permission", files: { "ichor.toml": '[permissions]\np = ["Fs.open"]\n' }, args: ["add"], status: 1, stderr: /^error\[E0205\]: there is no permission `Fs\.open` to give to `p`/ },
  {
    name: "packages_check_unknown_permission", repos: one({ "ichor.toml": toml("p"), "lib.ic": "" }),
    files: { "main.ic": "import p\nfn main() {}\n" }, args: ADD_P, status: 0,
    then: [{ files: { "ichor.toml": `[dependencies]\n${dep("p", "v1.0.0")}[permissions]\np = ["Fs.open"]\n` }, args: ["check", "main.ic"], status: 1, stderr: /^error\[E0205\]: there is no permission `Fs\.open` to give to `p`/ }],
  },
  badToml("inline_table_comma", '[dependencies]\np = { git = "https://a.test/p", rev = "v1", }\n', /an inline table cannot end with a comma/),
  badToml("basic_control", 'name = "a\x00b"\n', /a string has an unescaped control character/),
  badToml("literal_control", "name = 'a\x7fb'\n", /a string has an unescaped control character/),
  badToml("unicode_surrogate", 'name = "bad\\uD800"\n', /unicode escape is a UTF-16 surrogate/),
  badToml("spaced_section", 'name = "a"\n[ nope ]\n', /^error\[E0205\]: `ichor\.toml` has no section `\[nope\]`\n --> ichor\.toml:2:1\n/),

  {
    // `ichor audit` of a file without `main`
    name: "audit_library", files: { "a.ic": READS }, args: ["audit", "a.ic"], status: 0, stdout: "Fs\n  read (computed)  a.ic:3  count_file > text_of\n\nNot used: Console, Clock, Env, Random, Net\n",
    then: [
      { args: ["audit", "a.ic", "--allow", ""], status: 1, stderr: /\nerror: the library can reach 1 thing that `--allow` does not cover\n$/ },
      { files: { "b.ic": COUNTS }, args: ["audit", "b.ic"], status: 0, stdout: "This library reaches nothing outside itself.\n" },
    ],
  },
];

