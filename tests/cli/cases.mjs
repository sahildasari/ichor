// Tests of the `ichor` command line itself: options, exit statuses (SPEC.md §13), files that
// cannot be read or written, standard input. Run by tests/run.mjs, each in an empty temporary
// directory with `files` written to it. `stdout` / `stderr`: exact text, or a RegExp to match.
// No case may ever end in an internal compiler error (status 101).

const HELLO = 'fn main() { println("hi") }\n';
const USAGE = /\nusage:\n {2}ichor run FILE/;

/** A program whose first argument selects how it ends. */
const ENDINGS = `struct Oops { code: i64 } deriving Show
fn main() ! Oops {
    let how = Env.args()[0].clone()
    defer println("deferred")
    if how == "exit" { exit(7) }
    if how == "error" { raise Oops { code: 3 } }
    if how == "panic" { panic("boom") }
}
`;

const TESTS = `test "adds" { assert 1 + 1 == 2 }
test "breaks" { assert 1 + 1 == 3 }
prop "holds" (n: u8) { assert n >= 0 }
`;

/** The start of a valid program, cut at every fortieth character. */
const WHOLE = `struct P { x: i64, s: str } deriving Show
fn f<T: Show>(xs: List<T>, own g: fn(T) -> str) -> str ! ParseError uses Console {
    for (i, x) in xs.enumerate() { println("{i}: {g(x)}") }
    match xs.first() { Some(v) if true => "a\\u{41}{v}", _ => 'c'.show() }
}
`;

export default [
  { name: "run", files: { "a.ic": HELLO }, args: ["run", "a.ic"], status: 0, stdout: "hi\n", stderr: "" },
  { name: "run_release", files: { "a.ic": HELLO }, args: ["run", "a.ic", "--release"], status: 0, stdout: "hi\n" },
  {
    name: "run_passes_arguments", args: ["run", "a.ic", "--", "x", "--release", "-o"], status: 0, stdout: "[x, --release, -o]\n",
    files: { "a.ic": "fn main() { println(Env.args()) }\n" },
  },
  {
    name: "run_reads_stdin", args: ["run", "a.ic"], stdin: "one\ntwo", status: 0, stdout: "[one]\n[two]\n",
    files: { "a.ic": 'fn main() { while let Some(l) = Console.read_line() { println("[{l}]") } }\n' },
  },
  {
    name: "run_replaces_invalid_utf8_in_stdin", args: ["run", "a.ic"], status: 0,
    stdin: Buffer.from([0x61, 0xff, 0x62, 0x0d, 0x0a, 0xc3, 0xa9, 0xe2, 0x82, 0x0a, 0x0a, 0xf0, 0x9f, 0x90, 0x9d, 0xed, 0xa0, 0x80]),
    stdout: "a\uFFFDb 5 3\n\u00e9\uFFFD\uFFFD 8 3\n 0 0\n\u{1F41D}\uFFFD\uFFFD\uFFFD 13 4\n",
    files: { "a.ic": 'fn main() { while let Some(l) = Console.read_line() { println("{l} {l.len()} {l.chars().len()}") } }\n' },
  },
  {
    // lines longer than the runtime's input buffer, and one that ends exactly at its end
    name: "run_reads_long_lines", args: ["run", "a.ic"], status: 0,
    stdin: "x".repeat(65535) + "\n\n" + "\u00e9".repeat(100000) + "\r\nend\r\n" + "z".repeat(70000),
    stdout: "65535\n0\n200000\n3\n70000\n",
    files: { "a.ic": "fn main() { while let Some(l) = Console.read_line() { println(l.len()) } }\n" },
  },
  { name: "status_exit", files: { "a.ic": ENDINGS }, args: ["run", "a.ic", "--", "exit"], status: 7, stdout: "" },
  { name: "status_error", files: { "a.ic": ENDINGS }, args: ["run", "a.ic", "--", "error"], status: 1, stdout: "deferred\n", stderr: "error: Oops { code: 3 }\n" },
  { name: "status_panic", files: { "a.ic": ENDINGS }, args: ["run", "a.ic", "--", "panic"], status: 70, stdout: "", stderr: /^panic: boom\n {2}at a\.ic:7\n$/ },
  { name: "status_ok", files: { "a.ic": ENDINGS }, args: ["run", "a.ic", "--", "ok"], status: 0, stdout: "deferred\n" },
  {
    name: "audit_follows_handlers", args: ["audit", "a.ic"], status: 0, stderr: "",
    // a wrapper around the host's files is an access, an in-memory file system is not; traits,
    // closures, named functions, tasks, recursion and `exit` are followed, unreachable code is not
    files: { "a.ic": `struct Logged { n: u64 }
impl Fs for Logged {
    fn read(self, path: str) -> str ! IoError uses Fs { Fs.read(path)? }
    fn write(self, path: str, data: str) ! IoError {}
    fn append(self, path: str, data: str) ! IoError {}
    fn exists(self, path: str) -> bool { false }
    fn remove(self, path: str) ! IoError {}
    fn list(self, path: str) -> List<str> ! IoError { [] }
}
trait Source { fn load(self) -> u64 uses Random }
struct Dice {}
impl Source for Dice { fn load(self) -> u64 uses Random { Random.next_u64() } }
fn draw<S: Source>(s: S) -> u64 uses Random { s.load() }
fn deep(n: u64) -> str ! IoError uses Fs {
    if n == 0 { Fs.read("deep.txt")? } else { with Fs = Logged { n: n } { deep(n - 1)? } }
}
fn now() -> u64 uses Clock { Clock.now_ms() }
fn call(f: fn() -> u64) -> u64 { f() }
fn never() uses Fs { Fs.exists("never.txt") }
fn stop() uses Env { exit(3) }
fn main() ! IoError {
    let fs = MemFs.new()
    with Fs = fs { let _ = Fs.exists("memory.txt") }
    let _ = draw(Dice {})
    let _ = call(() => Clock.now_ms())
    let _ = call(now)
    let (_, _) = gather { deep(2), Fs.exists("task.txt") }?
    stop()
}
` },
    stdout: `Clock
  now_ms  a.ic:17  main > now
  now_ms  a.ic:25  main

Env
  exit  a.ic:20  main > stop

Fs
  exists "task.txt"  a.ic:27  main
  read (computed)    a.ic:3   main > deep > deep > Logged.read
  read "deep.txt"    a.ic:15  main > deep

Random
  next_u64  a.ic:12  main > draw > Dice.load

Not used: Console
`,
  },
  { name: "audit_nothing", args: ["audit", "a.ic"], files: { "a.ic": "fn main() { let _ = 1 + 1 }\n" }, status: 0, stdout: "This program reaches nothing outside itself.\n" },
  { name: "audit_allowed", args: ["audit", "a.ic", "--allow", "Console,Fs.read"], files: { "a.ic": 'fn main() { println(Fs.read("x") else "") }\n' }, status: 0, stdout: "", stderr: "" },
  {
    name: "audit_not_allowed", args: ["audit", "a.ic", "--allow", "Console,Fs.read"], status: 1, stdout: "",
    files: { "a.ic": 'fn main() ! IoError {\n    Fs.write("x", "y")?\n    println(Fs.read("x")?)\n}\n' },
    stderr: 'Fs\n  write "x"  a.ic:2  main\nerror: the program can reach 1 thing that `--allow` does not cover\n',
  },
  { name: "audit_unknown_name", args: ["audit", "a.ic", "--allow", "Fs.open"], files: { "a.ic": HELLO }, status: 2, stderr: /does not know `Fs\.open`/ },
  { name: "check_ok", files: { "a.ic": HELLO }, args: ["check", "a.ic"], status: 0, stdout: "", stderr: "" },
  { name: "check_error", files: { "a.ic": "fn main() { x }\n" }, args: ["check", "a.ic"], status: 1, stderr: /^error\[E0201\].*\n {1,}--> a\.ic:1:13\n/ },
  { name: "build_and_name", files: { "a.ic": HELLO }, args: ["build", "a.ic", "-o", "prog"], status: 0, creates: "prog" },
  { name: "build_default_name", files: { "a.ic": HELLO }, args: ["build", "a.ic"], status: 0, creates: "a" },
  { name: "build_bad_output", files: { "a.ic": HELLO }, args: ["build", "a.ic", "-o", "no/such/dir/x"], status: 1, stderr: "error: cannot write `no/such/dir/x`: no such file or directory\n" },
  { name: "build_over_source", files: { a: HELLO }, args: ["build", "a"], status: 2, stderr: /would overwrite the source/ },
  { name: "emit_c", files: { "a.ic": HELLO }, args: ["emit-c", "a.ic"], status: 0, stdout: /#include "ic_rt\.h"/ },
  { name: "emit_c_test", files: { "a.ic": TESTS }, args: ["emit-c", "a.ic", "--test"], status: 0, stdout: /#include "ic_rt\.h"/ },
  { name: "parse", files: { "a.ic": HELLO }, args: ["parse", "a.ic"], status: 0, stdout: /^\{\n {2}"kind": "Module"/ },
  { name: "version", args: ["--version"], status: 0, stdout: /^ichor \d+\.\d+\.\d+\n$/ },
  { name: "help", args: ["help"], status: 0, stdout: USAGE },
  { name: "no_command", args: [], status: 2, stdout: USAGE },
  { name: "unknown_command", args: ["frob"], status: 2, stderr: /^error: unknown command `frob`\n/ },
  { name: "unknown_option", args: ["run", "a.ic", "--fast"], status: 2, stderr: /^error: unknown option `--fast`\n/ },
  { name: "option_without_value", args: ["test", "a.ic", "--seed"], status: 2, stderr: /needs a value/ },
  { name: "option_bad_number", args: ["test", "a.ic", "--cases", "many"], status: 2, stderr: /needs an integer/ },
  { name: "two_files", args: ["run", "a.ic", "b.ic"], status: 2, stderr: /exactly one file/ },
  { name: "missing_file", args: ["run", "a.ic"], status: 1, stderr: /^error\[E0203\]: cannot read `a\.ic`: no such file or directory\n/ },
  { name: "file_is_a_directory", args: ["check", "."], status: 1, stderr: /cannot read `\.`: it is a directory/ },
  { name: "test_missing_directory", args: ["test", "nope"], status: 1, stderr: "error: cannot read `nope`: no such file or directory\n" },
  { name: "not_utf8", files: { "a.ic": Buffer.from("fn main() {\n  println(\"\xff\")\n}\n", "latin1") }, args: ["run", "a.ic"], status: 1, stderr: /not valid UTF-8 \(line 2\)/ },
  { name: "byte_order_mark", files: { "a.ic": "\uFEFF" + HELLO }, args: ["run", "a.ic"], status: 0, stdout: "hi\n" },
  { name: "crlf", files: { "a.ic": 'fn main() {\r\n  let x = 1 +\r\n    2\r\n  println(x)\r\n}\r\n' }, args: ["run", "a.ic"], status: 0, stdout: "3\n" },
  { name: "empty_file", files: { "a.ic": "" }, args: ["run", "a.ic"], status: 1, stderr: /^error\[E0307\]: missing `main`/ },
  { name: "no_c_compiler", files: { "a.ic": HELLO }, env: { ICHOR_CC: "/no/such/cc", ICHOR_CACHE_DIR: "cache" }, args: ["run", "a.ic"], status: 1, stderr: /^error: cannot run the C compiler `\/no\/such\/cc`/ },
  { name: "test_summary", files: { "a.ic": TESTS }, args: ["test", "a.ic"], status: 1, stdout: /^ok {3}adds\nFAIL breaks\n[^]*\nok {3}holds\ntests: 2 passed, 1 failed\n$/ },
  { name: "test_filter", files: { "a.ic": TESTS }, args: ["test", "a.ic", "-k", "ds"], status: 0, stdout: "ok   adds\nok   holds\ntests: 2 passed, 0 failed\n" },
  {
    name: "test_directory", args: ["test"], status: 0, stdout: "ok   one\nok   two\ntests: 2 passed, 0 failed\n",
    files: { "a.ic": 'test "one" {}\n', "sub/b.ic": 'test "two" {}\n', "c.txt": "not a program" },
  },
  {
    name: "test_replay_is_deterministic", args: ["test", "a.ic", "--seed", "42", "--cases", "300"], status: 1, stdout: /--seed 42 --cases 300|--cases 300 --seed 42/,
    files: { "a.ic": 'prop "small" (n: u64) { assert n < 100 }\n' },
  },
  // truncated programs: a diagnostic with a location, never a crash
  ...Array.from({ length: Math.floor(WHOLE.length / 40) }, (_, i) => (i + 1) * 40).map((n) => ({
    name: `truncated_at_${n}`, files: { "a.ic": WHOLE.slice(0, n) }, args: ["check", "a.ic"], status: 1, stderr: /^error\[E\d{4}\]/,
  })),
];
