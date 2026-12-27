// Tests of the `ichor` command line itself: options, exit statuses (SPEC.md §13), files that
// cannot be read or written, standard input. Run by tests/run.mjs, each in an empty temporary
// directory with `files` written to it. `stdout` / `stderr`: exact text, or a RegExp to match.
// No case may ever end in an internal compiler error (status 101).

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fix } from "./fix.mjs";
import { packages } from "./packages.mjs";
import { HALVES, LAST_CASES, PLACES, PLACES_SESSION, RULES, RULES_OUT, RULES_SESSION, session, SHARE_COMMANDS, SHOP_COMMANDS } from "./step.mjs";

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

/** Uses everything a recording holds; its first line of input selects how it ends. */
const TOUCHES_ALL = `fn deep(n: u64) -> u64 { if n == 0 { 0 } else { deep(n + 1) + 1 } }
fn main() ! IoError {
    let how = Console.read_line() else ""
    let t = Clock.now_ms()
    println("{Env.args()} {Env.get("REC_X")} {Env.get("REC_NONE")} {t}")
    println("{Random.next_u64()} {Random.next_u64()}")
    var h = Hasher.new()
    h.write_u64(7)
    println(h.finish())
    while let Some(l) = Console.read_line() { println("[{l}]") }
    println("{Fs.exists("in.txt")} {Fs.exists("none.txt")} {Fs.read("in.txt")?} {Fs.list(".")?}")
    println("{Fs.is_dir(".")} {Fs.is_dir("in.txt")} {Fs.is_link("in.txt")}")
    match try Fs.read("none.txt") { Ok(_) => println("?"), Err(e) => println(e.reason) }
    Fs.write("out.txt", "written")?
    Fs.append("out.txt", "more")?
    Fs.remove("in.txt")?
    Clock.sleep(20)
    println(Clock.now_ms() - t >= 20)
    if how == "panic" { panic("boom") }
    if how == "deep" { println(deep(1)) }
    if how == "exit" { exit(9) }
    Fs.write("no/such/dir", "")?
}
`;
/** Records a run, takes its files away, and replays it: the output has to be the same. */
function replays(how, status, stderr) {
  let recorded = "";
  const keep = { test: (s) => ((recorded = s), /^\[p, q r\] Some\(\u00e9\) None \d+\n/.test(s)) };
  const same = { test: (s) => s !== "" && s === recorded };
  for (const m of [keep, same]) Object.setPrototypeOf(m, RegExp.prototype);
  return {
    name: `replay_${how}`, files: { "a.ic": TOUCHES_ALL, "in.txt": "hello" }, stdin: `${how}\none\n\nl\u00e4st`,
    args: ["run", "a.ic", "--record", "r.rec", "--", "p", "q r"], env: { REC_X: "\u00e9" }, status, stderr, stdout: keep,
    then: [{ args: ["replay", "a.ic", "r.rec"], removes: ["out.txt"], absent: "out.txt", status, stderr, stdout: same }],
  };
}
const ASKS = 'fn main() { println(Env.get("A") else "-"); println(Env.get("B") else "-") }\n';

/** examples/: each program against examples/expected/, and the tests written in it. A program whose
 *  output varies has the output of its tests there instead, as NAME.test.out. */
const EXAMPLES = fileURLToPath(new URL("../../examples", import.meta.url));
const examples = readdirSync(EXAMPLES).filter((f) => f.endsWith(".ic") || existsSync(join(EXAMPLES, f, "main.ic"))).flatMap((f) => {
  const name = f.replace(/\.ic$/, "");
  const path = join(EXAMPLES, f);
  const out = join(EXAMPLES, "expected", `${name}.out`);
  const testOut = join(EXAMPLES, "expected", `${name}.test.out`);
  return [
    { name: `example_${name}_tests`, args: ["test", path], status: 0, stdout: existsSync(testOut) ? readFileSync(testOut, "utf8") : /\ntests: [1-9]\d* passed, 0 failed\n$/ },
    ...(existsSync(out) ? [{ name: `example_${name}`, args: ["run", f.endsWith(".ic") ? path : join(path, "main.ic")], status: 0, stdout: readFileSync(out, "utf8") }] : []),
  ];
});

/** exercises/: each fails as it is, its solution passes, and both have the same tests. */
const EXERCISES = fileURLToPath(new URL("../../exercises", import.meta.url));
const testsIn = (path) => {
  const text = readFileSync(path, "utf8");
  return text.slice(text.search(/^(test|prop) /m));
};
const exercises = readdirSync(EXERCISES).filter((f) => f.endsWith(".ic")).flatMap((f) => {
  const [task, solution] = [join(EXERCISES, f), join(EXERCISES, "solutions", f)];
  if (testsIn(task) !== testsIn(solution)) throw new Error(`exercises/${f} and its solution have different tests`);
  const name = f.replace(/\.ic$/, "");
  return [
    { name: `exercise_${name}`, args: ["test", task], status: 1, stdout: /^tests: 0 passed, \d+ failed\n$/m },
    { name: `exercise_${name}_solution`, args: ["test", solution], status: 0, stdout: /\ntests: [1-9]\d* passed, 0 failed\n$/ },
  ];
});

/** `Fs.read` and so on, read from the declarations in std/prelude.ic. */
const PRELUDE = readFileSync(fileURLToPath(new URL("../../std/prelude.ic", import.meta.url)), "utf8");
const PERMISSIONS = [...PRELUDE.matchAll(/^pub interface (\w+) \{\n([\s\S]*?)^\}/gm)]
  .flatMap(([, name, body]) => [...body.matchAll(/^    fn (\w+)/gm)].map((m) => `${name}.${m[1]}`));
if (!PERMISSIONS.includes("Net.send") || !PERMISSIONS.includes("Fs.is_dir")) throw new Error("std/prelude.ic is not read as it should be");

const LINKS = "d: true false\nd/: true false\nd/f.txt: false false\nto_dir: true true\nto_file: false true\nnowhere: false true\nitself: false true\nnone: false false\n: false false\ntrue\n";

/** From a section of docs/recipes.md: its program, or what the command starting with `command` prints. */
const recipe = (heading, command = null, file = "recipes.md") => {
  const section = readFileSync(fileURLToPath(new URL(`../../docs/${file}`, import.meta.url)), "utf8").split(`# ${heading}\n`)[1].split("\n## ")[0];
  const blocks = [...section.matchAll(/^```\w*\n([^]*?)^```$/gm)].map((m) => m[1]);
  return command === null ? blocks[0] : blocks.find((b) => b.startsWith(command)).replace(/^.*\n/, "");
};

/** The program in docs/cli.md whose tasks take turns, so that every run is the same. */
const SHARE_CRASH = "panic: division by zero\n  at share.ic:5\n";
const SHARE_OUT = "tea 12 4: 3 each\nrice 9 3: 3 each\n";
const parts = (text) => ({ stdout: SHARE_OUT, stderr: text.replace(SHARE_OUT, "") });
const sharing = (text) => {
  const s = session(text);
  return { stdin: s.stdin, stdout: SHARE_OUT + s.stdout };
};
const LINES_200 = Array.from({ length: 200 }, (_, i) => `line ${i}\n`).join("");
const tasksDoc = (command = null) => recipe("Find out what a task was given", command, "cli.md");
const CRASH = "panic: division by zero\n  at shop.ic:13\n";

/** Prints what `Net` gives for the paths named as arguments, at the server in the variable AT. */
const FETCH = `fn show(url: str, request: Request) uses Net, Console {
    match try Net.send(url, request) {
        Ok(r) => println("{r.status} {r.header("x-two")} {r.header("link")} {r.body.trim()}"),
        Err(e) => println("failed: {e.reason}"),
    }
}
fn main() {
    let at = Env.get(Env.get("AT") else "PLAIN") else ""
    for path in Env.args() { show(at + path, Request.get().with_timeout(20_000)) }
}
`;
/** A program about `Net`; `body` is its main, with the server's address in \`at\`. */
const online = (name, body, stdout, more = {}) => ({
  name: `net_${name}`, net: true, args: ["run", "a.ic"], status: 0, stdout, stderr: "",
  files: { "a.ic": `fn main() ! NetError {\n    let at = Env.get("PLAIN") else ""\n    ${body}\n}\n` }, ...more,
});
/** No usable libcurl can be found with this. */
const NO_CURL = { files: { "lib/libcurl.so.4": "", "lib/libcurl-gnutls.so.4": "" }, env: { LD_LIBRARY_PATH: "lib" } };

export default [
  {
    name: "net_responses", net: true, files: { "a.ic": FETCH }, status: 0, stderr: "",
    args: ["run", "a.ic", "--", "/hello", "/hints", "/none", "/moved"],
    // the headers of an interim response are not the response's, and a redirect is not followed
    stdout: "200 Some(one) None hi \u00e9\n200 None None after hints\n404 None None no such page\n302 None None \n",
  },
  {
    name: "net_no_usable_response", net: true, files: { "a.ic": FETCH }, status: 0, stderr: "",
    args: ["run", "a.ic", "--", "/binary", "/broken", "/big"],
    stdout: /^failed: the response is not valid UTF-8\nfailed: .+\nfailed: the response is longer than 64 MiB\n$/,
  },
  {
    name: "net_https", net: true, files: { "a.ic": FETCH }, env: { AT: "SECURE" }, status: 0, stderr: "",
    args: ["run", "a.ic", "--", "/hello"], stdout: "200 Some(one) None hi \u00e9\n",
    then: [ // an unknown authority, and a certificate for another name
      { args: ["run", "a.ic", "--", "/hello"], env: { SSL_CERT_FILE: "" }, status: 0, stdout: /^failed: .*certificate.*\n$/i },
      { args: ["run", "a.ic", "--", "/hello"], env: { AT: "WRONG_NAME" }, status: 0, stdout: /^failed: .*(name|match).*\n$/i },
    ],
  },
  online("request", `for r in [
        Request.post("a=1&b").with_header("X-A", "yes").with_header("X-Blank", ""),
        Request.new("PUT", "").with_header("Content-Type", "text/plain").with_header("User-Agent", "me"),
        Request.new("DELETE", ""), Request.new("GET", "odd"), Request.new("HEAD", ""),
    ] { println(Net.send(at + "/echo", r)?.body) }`,
    "POST [a=1&b] yes blank ichor undefined\nPUT [] undefined undefined me text/plain\nDELETE [] undefined undefined ichor undefined\nGET [odd] undefined undefined ichor undefined\n\n"),
  online("time_limit", `for path in ["/slow", "/drip"] {
        let start = Clock.now_ms()
        match try Net.send(at + path, Request.get().with_timeout(300)) { Ok(_) => println("?"), Err(e) => println(e.reason) }
        let took = Clock.now_ms() - start
        println(took >= 290 && took < 5000)
    }`, "no complete response within 300 ms\ntrue\nno complete response within 300 ms\ntrue\n"),
  online("cancelled", `let start = Clock.now_ms()
    let first = first {
        match try Net.get(at + "/slow") { Ok(_) => "?", Err(e) => { println(e.reason); "request" } },
        { Clock.sleep(200); "sleep" },
    }
    println("{first} {Clock.now_ms() - start < 5000}")`, "cancelled\nsleep true\n"),
  // the host's `Net` takes no turns: one slow request does not hold up another task's
  online("tasks", `let (a, b) = gather { Net.get(at + "/hello"), Net.get(at + "/none") }?
    println(a.status + b.status)
    let done = first {
        { let r = Net.get(at + "/slow") else Response.new(0, ""); r.status },
        { let r = Net.get(at + "/hello") else Response.new(1, ""); r.status },
    }
    println(done)`, "604\n200\n"),
  online("error_escapes", `println(Net.get("http://127.0.0.1:1/")?.body)`, "", { status: 1, stderr: /^error: NetError \{ url: http:\/\/127\.0\.0\.1:1\/, reason: .+ \}\n$/ }),
  {
    // `/count` answers differently every time, and the replay has no library to ask with
    name: "net_replay", net: true, args: ["run", "a.ic", "--record", "r.rec", "--", "/count", "/hello", "/binary"], status: 0, stderr: "",
    files: { "a.ic": FETCH, "b.ic": FETCH.replace("Request.get()", 'Request.new("PUT", "")'), ...NO_CURL.files }, stdout: /^200 None None \d+\n200 Some\(one\) .*\nfailed: .*UTF-8\n$/,
    then: [
      { args: ["run", "a.ic", "--", "/hello"], env: NO_CURL.env, status: 0, stdout: /^failed: requests need the library libcurl, which is not installed .*\n$/ },
      { args: ["replay", "a.ic", "r.rec"], env: NO_CURL.env, status: 0, stderr: "", stdout: /^200 None None \d+\n200 Some\(one\) .*\nfailed: .*UTF-8\n$/ },
      { args: ["replay", "b.ic", "r.rec"], status: 71, stdout: "", stderr: /call 4 now: {6}Net\.send\("PUT http.*\/count"\)\n {2}in the recording: Net\.send\("GET http.*\/count"\)\n$/ },
    ],
  },
  {
    name: "audit_net", args: ["audit", "a.ic"], status: 0, stderr: "",
    files: { "a.ic": `fn main() {
    let id = "x"
    let _ = Net.get("https://a.test/") else Response.new(0, "")
    let _ = Net.send("https://a.test/{id}/b", Request.get()) else Response.new(0, "")
    let _ = Net.get(id) else Response.new(0, "")
    with Net = FakeNet.new() { let _ = Net.get("https://fake.test/") else Response.new(0, "") }
}
` },
    stdout: `Net
  get "https://a.test/"         a.ic:3  main
  get (computed)                a.ic:5  main
  send "https://a.test/{..}/b"  a.ic:4  main

Not used: Console, Fs, Clock, Env, Random
`,
  },
  {
    name: "audit_net_not_allowed", args: ["audit", join(EXAMPLES, "newest.ic"), "--allow", "Console,Env,Clock"], status: 1, stdout: "",
    stderr: /^Net\n {2}send "https:\/\/pypi\.org\/pypi\/\{\.\.\}\/json" .* main > report > newest > ask\nerror: the program can reach 1 thing/,
  },
  ...examples,
  ...exercises,
  ...fix,
  ...packages,
  {
    name: "fs_is_dir_and_is_link", links: { "to_dir": "d", "to_file": "d/f.txt", "nowhere": "gone", "itself": "itself" }, args: ["run", "a.ic", "--record", "r.rec"], status: 0,
    files: { "d/f.txt": "x", "a.ic": 'fn main() ! IoError {\n    for p in ["d", "d/", "d/f.txt", "to_dir", "to_file", "nowhere", "itself", "none", ""] { println("{p}: {Fs.is_dir(p)} {Fs.is_link(p)}") }\n    if Fs.is_link("to_file") { Fs.remove("to_file")? }\n    println(Fs.exists("d/f.txt"))\n}\n' },
    stdout: LINKS,
    then: [{ args: ["replay", "a.ic", "r.rec"], removes: ["d/f.txt", "to_dir"], status: 0, stdout: LINKS }],
  },
  {
    // a directory that contains itself through a link: links on the way are skipped, a named one is not
    name: "hunt_skips_links", files: { "d/a.txt": "fish\n", "d/e/b.txt": "fish\n" }, links: { "d/e/up": "..", "d/again.txt": "a.txt", "l": "d" },
    args: ["run", join(EXAMPLES, "hunt/main.ic"), "--", "fish", "d", "l"], status: 0, stderr: "",
    stdout: "d/a.txt:1:fish\nd/e/b.txt:1:fish\nl/a.txt:1:fish\nl/e/b.txt:1:fish\n",
  },
{
    name: "println_from_tasks_keeps_lines_whole", args: ["run", "a.ic"], status: 0,
    files: {
      "a.ic": `fn say(word: str) uses Console { for _ in 0..20000 { println(word); eprintln(word) } }
fn main() { group { spawn say("aaaa"); spawn say("bbbb"); spawn say("cccc") } }
`,
    },
    stdout: /^(?![^]*([a-c]{5}|\n\n))[^]{300000}$/, stderr: /^(?![^]*([a-c]{5}|\n\n))[^]{300000}$/,
  },
  replays("panic", 70, /^panic: boom\n {2}at a\.ic:\d+\n$/),
  replays("deep", 70, "panic: stack overflow\n  at runtime\n"),
  replays("exit", 9, ""),
  replays("error", 1, /^error: IoError \{ path: no\/such\/dir, reason: No such file or directory \}\n$/),
  {
    name: "replay_built_program", files: { "a.ic": ASKS }, args: ["build", "a.ic", "-o", "a", "--recordable", "--release"], status: 0,
    then: [
      { exec: "a", env: { A: "1" }, status: 0, stdout: "1\n-\n" },
      { exec: "a", env: { A: "2", B: "3", ICHOR_RECORD: "r.rec" }, status: 0, stdout: "2\n3\n" },
      { args: ["replay", "a.ic", "r.rec"], status: 0, stdout: "2\n3\n", stderr: "" },
    ],
  },
  {
    name: "replay_changed_program", args: ["run", "a.ic", "--record", "r.rec"], env: { A: "1", B: "2" }, status: 0, stdout: "1\n2\n",
    files: {
      "a.ic": ASKS,
      "same.ic": 'fn main() { println("first {Env.get("A") else "-"}"); println(Env.get("B") else "-") }\n',
      "other.ic": 'fn main() { println(Env.get("A") else "-"); println(Env.get("C") else "-") }\n',
      "less.ic": 'fn main() { println(Env.get("A") else "-") }\n',
      "more.ic": ASKS.replace("}\n", '; println(Fs.exists("x")) }\n'),
    },
    then: [
      { args: ["replay", "same.ic", "r.rec"], status: 0, stdout: "first 1\n2\n", stderr: "replay: the program has changed since this recording was made\n" },
      {
        args: ["replay", "other.ic", "r.rec"], status: 71, stdout: "1\n",
        stderr: /\nreplay: the program no longer does what was recorded\n {2}call 2 now: {6}Env\.get\("C"\)\n {2}in the recording: Env\.get\("B"\)\n$/,
      },
      { args: ["replay", "less.ic", "r.rec"], status: 0, stdout: "1\n", stderr: /\nreplay: the program ended before the recording did, after 1 calls?\n$/ },
      { args: ["replay", "more.ic", "r.rec"], status: 71, stdout: "1\n2\n", stderr: /\nreplay: the recording ends here, after 2 calls; the program goes on with Fs\.exists\("x"\)\n$/ },
    ],
  },
  {
    name: "record_keeps_other_files", files: { "a.ic": HELLO }, args: ["run", "a.ic", "--record", "a.ic"], status: 1, stdout: "",
    stderr: "error: cannot record to `a.ic`: the file exists and is not a recording\n",
    then: [
      { args: ["run", "a.ic", "--record", "r.rec"], status: 0, stdout: "hi\n" },
      { args: ["run", "a.ic", "--record", "r.rec"], status: 0, stdout: "hi\n" },
      { args: ["replay", "a.ic", "a.ic"], status: 1, stderr: "error: cannot replay `a.ic`: not a recording\n" },
      { args: ["replay", "a.ic", "none"], status: 1, stderr: "error: cannot replay `none`: No such file or directory\n" },
    ],
  },
  // tests/replay.mjs has the thorough ones for programs with tasks
  (() => {
    let recorded = "";
    const keep = { test: (s) => ((recorded = s), s.split("\n").length === 401) }, same = { test: (s) => s === recorded };
    for (const m of [keep, same]) Object.setPrototypeOf(m, RegExp.prototype);
    const replay = { args: ["replay", "a.ic", "r.rec"], status: 70, stdout: same, stderr: "panic: enough\n  at a.ic:2\n" };
    return {
      name: "replay_tasks", args: ["run", "a.ic", "--record", "r.rec"], status: 70, stdout: keep, stderr: "panic: enough\n  at a.ic:2\n",
      files: { "a.ic": `fn count(id: u64, a: Atomic) uses Console {
    for i in 0..400 { if a.add(1) > 400 { panic("enough") } else { println("{id} {i}"); if a.load() < 0 { println("never") } } }
}
fn main() { let a = Atomic.new(0); group { spawn count(1, a); spawn count(2, a) } }
` },
      then: [replay, replay, replay],
    };
  })(),
  {
    name: "replay_tasks_changed", args: ["run", "a.ic", "--record", "r.rec"], status: 0, stdout: "2\n",
    files: {
      "a.ic": 'fn main() {\n    let c: Channel<u64> = Channel.new(1)\n    group {\n        spawn send(c)\n        println(c.recv() else 0)\n    }\n}\nfn send(c: Channel<u64>) { c.send(2) else {} }\n',
      "dbg.ic": 'fn main() {\n    let c: Channel<u64> = Channel.new(1)\n    group {\n        spawn send(c)\n        println(c.recv() else 0)\n    }\n}\nfn send(c: Channel<u64>) { dbg(1); c.send(2) else {} }\n',
      "close.ic": 'fn main() {\n    let c: Channel<u64> = Channel.new(1)\n    group {\n        spawn send(c)\n        println(c.recv() else 0)\n    }\n}\nfn send(c: Channel<u64>) { c.close() }\n',
    },
    then: [
      { args: ["replay", "dbg.ic", "r.rec"], status: 0, stdout: "2\n", stderr: "replay: the program has changed since this recording was made\n[dbg.ic:8] 1 = 1\n" },
      { args: ["replay", "close.ic", "r.rec"], status: 71, stdout: "", stderr: /\n {2}event 2 now: +Channel\.close in task 1\n {2}in the recording: Channel\.send\n$/ },
    ],
  },
  {
    name: "replay_tasks_built", args: ["build", "a.ic", "-o", "a", "--recordable", "--release"], status: 0,
    files: { "a.ic": 'fn main() { let (a, b) = gather { Env.get("A") else "-", Env.get("B") else "-" }; println("{a} {b}") }\n' },
    then: [
      { exec: "a", env: { A: "1", B: "2", ICHOR_RECORD: "r.rec" }, status: 0, stdout: "1 2\n" },
      { args: ["replay", "a.ic", "r.rec"], status: 0, stdout: "1 2\n", stderr: "" },
    ],
  },
  // the program and its trace are also in docs/recipes.md
  {
    name: "trace", args: ["run", "shop.ic", "--record", "r.rec"], stdin: "tea 300 20\nrice 450 1O\nsalt 90 3\n", status: 70, stdout: "", stderr: "panic: division by zero\n  at shop.ic:13\n",
    files: { "shop.ic": recipe("See what led to a crash") },
    then: [
      { args: ["replay", "shop.ic", "r.rec", "--trace"], status: 70, stdout: "", stderr: recipe("See what led to a crash", "$ ichor replay") },
      { args: ["replay", "shop.ic", "r.rec", "--trace=2"], status: 70, stdout: "", stderr: "panic: division by zero\n  at shop.ic:13\ntrace:\n    .. 7 earlier lines\n    21  Console.read_line -> None\n    23  cheapest (shop.ic:24)\n    29  panic: division by zero, at shop.ic:13\n" },
      { args: ["replay", "shop.ic", "r.rec"], status: 70, stdout: "", stderr: "panic: division by zero\n  at shop.ic:13\n" },
    ],
  },
  {
    // counted by hand: what is a step, and the line of a call that comes after a block, a closure, a loop or a `defer`
    name: "trace_steps", args: ["run", "a.ic", "--record", "r.rec"], status: 0, stdout: "9 1 true\nbye 9\n", stderr: "",
    files: {
      "geo.ic": "pub struct Point { pub x: i64 }\n\nimpl Point {\n    pub fn far(self) -> bool { self.x > 2 }\n}\n\npub fn twice(n: i64) -> i64 { n * 2 }\n",
      "a.ic": `import geo

struct Bad { why: str }

fn id(n: i64) -> i64 { n }

fn half(n: i64) -> i64 ! Bad {
    if n % 2 == 1 { raise Bad { why: "odd" } }
    n / 2
}

fn main() {
    let a = match id(1) {
        1 if id(5) == 5 => id(2),
        _ => 0,
    } + id(3)
    defer println("bye {id(9)}")
    let xs = [1, 2, 3]
    let ys = xs.map(x =>
        id(x))
    for y in ys.clone() {
        if y == 2 { continue }
        id(y)
    }
    let h = (half(3) catch { _ => id(7) }) + geo.twice(1)
    let p = geo.Point { x: a }
    while !p.far() { break }
    var n = 0
    for i in 0..2 { n += i }
    println("{h} {n} {Env.get("NOPE").is_none()}")
}
`,
    },
    then: [{
      args: ["replay", "a.ic", "r.rec", "--trace"], status: 0, stdout: "9 1 true\nbye 9\n",
      stderr: `trace:
     1  main
     3    id (a.ic:13)
     5    id (a.ic:14)
     7    id (a.ic:14)
     8    id (a.ic:13)
    12    closure in main (a.ic:19)
    13      id (a.ic:20)
    14    closure in main (a.ic:19)
    15      id (a.ic:20)
    16    closure in main (a.ic:19)
    17      id (a.ic:20)
    21    id (a.ic:23)
    28    id (a.ic:23)
    31    half (a.ic:25)
    34    id (a.ic:25)
    35    geo.twice (a.ic:25)
    38    geo.Point.far (a.ic:27)
    45    Env.get("NOPE") -> None
    47    id (a.ic:17)
    47  the program ends
`,
    }],
  },
  {
    name: "trace_answers", args: ["run", "a.ic", "--record", "r.rec", "--", "x", "y"], stdin: `\n${"\u00e4".repeat(61)}\n"\\\t\u001b[31m\u0085\n`, env: { A: "1" }, status: 0, stdout: "", stderr: "",
    files: {
      "in.txt": "one\ntwo\n",
      "a.ic": `fn main() {
    for _ in 0..3 { Console.read_line() }
    Env.args()
    Env.get("A")
    Fs.exists("none")
    Fs.is_dir(".")
    Fs.is_link("in.txt")
    try Fs.read("in.txt")
    try Fs.read("none")
    try Fs.write("out.txt", "text")
    try Fs.append("out.txt", "text")
    try Fs.remove("out.txt")
    try Fs.remove("out.txt")
    try Fs.list("d")
    Random.next_u64()
    Random.next_u64()
}
`, "d/f": "" },
    then: [{
      args: ["replay", "a.ic", "r.rec", "--trace"], status: 0, stdout: "",
      stderr: `trace:
     1  main
     2    Console.read_line -> ""
     4    Console.read_line -> "${"\u00e4".repeat(60)}.."
     6    Console.read_line -> "\\"\\\\\\t\\u{1b}[31m\\u{85}"
     8    Env.args -> 2 arguments
     9    Env.get("A") -> "1"
    10    Fs.exists("none") -> false
    11    Fs.is_dir(".") -> true
    12    Fs.is_link("in.txt") -> false
    13    Fs.read("in.txt") -> "one\\ntwo\\n"
    14    Fs.read("none") -> error "No such file or directory"
    15    Fs.write("out.txt") -> done
    16    Fs.append("out.txt") -> done
    17    Fs.remove("out.txt") -> done
    18    Fs.remove("out.txt") -> error "No such file or directory"
    19    Fs.list("d") -> 1 name
    20    Random.next_u64 -> the seed
    21  the program ends
`,
    }],
  },
  {
    name: "trace_other_ends", args: ["run", "a.ic", "--record", "r.rec"], env: { A: "1", B: "2" }, status: 0, stdout: "1\n2\n",
    files: {
      "a.ic": ASKS,
      "other.ic": 'fn main() { println(Env.get("A") else "-"); println(Env.get("C") else "-") }\n',
      "deep.ic": 'fn down(n: u64) -> u64 { if n == 0 { 0 } else { down(n + 1) + 1 } }\nfn main() { println("{down(1)}") }\n',
      "error.ic": 'struct Bad { why: str } deriving Show\nfn main() ! Bad { raise Bad { why: "so" } }\n',
      "exit.ic": "fn main() {\n    stop()\n}\nfn stop() uses Env { exit(3) }\n",
    },
    then: [
      { args: ["replay", "other.ic", "r.rec", "--trace"], status: 71, stdout: "1\n", stderr: /\n {2}in the recording: Env\.get\("B"\)\ntrace:\n {5}1 {2}main\n {5}2 {4}Env\.get\("A"\) -> "1"\n {5}5 {2}the replay stops\n$/ },
      { args: ["replay", "deep.ic", "r.rec", "--trace=2"], status: 70, stdout: "", stderr: /\npanic: stack overflow\n {2}at runtime\ntrace:\n {4}\.\. \d{5,} earlier lines\n *\d+ {2}down \(deep\.ic:1\)\n *\d+ {4}down \(deep\.ic:1\)\n *\d+ {2}panic: stack overflow\n$/ },
      { args: ["replay", "error.ic", "r.rec", "--trace"], status: 1, stdout: "", stderr: /\nerror: Bad \{ why: so \}\n[^]*\ntrace:\n {5}1 {2}main\n {5}1 {2}error: Bad \{ why: so \}\n$/ },
      { args: ["replay", "exit.ic", "r.rec", "--trace"], status: 3, stdout: "", stderr: /\ntrace:\n {5}1 {2}main\n {5}2 {4}stop \(exit\.ic:2\)\n {5}2 {2}exit\(3\)\n$/ },
      { args: ["replay", "a.ic", "r.rec", "--trace=0"], status: 2, stdout: "", stderr: /`--trace` needs an integer from 1/ },
      { args: ["replay", "a.ic", "r.rec", "--trace", "--release"], status: 2, stdout: "", stderr: /leave out `--release`/ },
    ],
  },
  {
    name: "step", args: ["run", "shop.ic", "--record", "r.rec"], stdin: "tea 300 20\nrice 450 1O\nsalt 90 3\n", status: 70, stderr: CRASH,
    files: { "shop.ic": recipe("See what led to a crash") },
    then: [
      // the session in docs/recipes.md
      { args: ["replay", "shop.ic", "r.rec", "--step"], status: 0, ...session(recipe("See what led to a crash", "$ ichor replay shop.ic shop.rec --step").replace(CRASH, "")), stderr: CRASH },
      { args: ["replay", "shop.ic", "r.rec", "--step"], status: 0, ...session(SHOP_COMMANDS), stderr: CRASH },
    ],
  },
  {
    name: "step_tasks", args: ["run", "share.ic", "--record", "r.rec"], status: 70, stdout: SHARE_OUT, stderr: SHARE_CRASH,
    files: { "share.ic": tasksDoc() },
    then: [
      { args: ["replay", "share.ic", "r.rec", "--trace"], status: 70, ...parts(tasksDoc("$ ichor replay share.ic share.rec --trace")) },
      { args: ["replay", "share.ic", "r.rec", "--step"], status: 0, ...sharing(tasksDoc("$ ichor replay share.ic share.rec --step").replace(SHARE_CRASH, "").replace(SHARE_OUT, "")), stderr: SHARE_CRASH },
      { args: ["replay", "share.ic", "r.rec", "--step"], status: 0, ...sharing(SHARE_COMMANDS), stderr: SHARE_CRASH },
    ],
  },
  {
    // more tasks than `task` lists, tasks of tasks, a task that failed, and one stack for each that is large enough for this build
    name: "step_many_tasks", args: ["run", "halves.ic", "--record", "r.rec"], status: 1, stderr: /^error: Odd \{ n: 7 \}/,
    files: {
      "halves.ic": HALVES,
      "deep.ic": "fn down(n: u64) -> u64 { if n == 0 { 0 } else { down(n + 1) + 1 } }\nfn main() {\n    group { spawn println(down(1)) }\n}\n",
    },
    then: [
      { args: ["replay", "halves.ic", "r.rec", "--trace"], status: 1, stdout: "", stderr: /\ntrace:\n {5}1 {2}main\n(.*both \(halves\.ic:15\)\n){9} *\d+ {2}error: Odd \{ n: 7 \}\n$/ },
      { args: ["replay", "halves.ic", "r.rec", "--step"], stdin: "task\nt 1\nb\n", status: 0,
        stdout: /\n> \* main: 39 steps, at its end, where the run ends\n {2}and \d\d that had ended\n> task 1, step 3, half, called from task in both at halves\.ic:9\n {3}5 \| {5}n \/ 2\n {2}n = 0\n> task 1, step 2, half, / },
      { args: ["run", "deep.ic", "--record", "r.rec"], status: 70, stdout: "", stderr: /stack overflow/ },
      { args: ["replay", "deep.ic", "r.rec", "--trace=1"], status: 70, stdout: "", stderr: /^panic: stack overflow\n {2}at runtime\nother tasks, at their last recorded event:\n {2}main: step 1, main \(deep\.ic:3\)\ntrace of task 1, started in main \(deep\.ic:3\):\n {4}\.\. \d{5,} earlier lines\n *\d+ {2}down \(deep\.ic:1\)\n *\d+ {2}panic: stack overflow\n$/ },
      { args: ["replay", "deep.ic", "r.rec", "--step"], stdin: "b\ntask 0\n", status: 0, stdout: /^task 1, step \d{5,}, down, [^]*\n> task 1, step \d{5,}, down, [^]*\n> main, step 1, main\n/, stderr: /stack overflow/ },
    ],
  },
  {
    // `output` waits for what other tasks print before the next event of this one, and has nothing that comes after it
    name: "step_output_of_tasks", args: ["run", "a.ic", "--record", "r.rec"], status: 0, stdout: `${LINES_200}got 7\n`,
    files: { "a.ic": 'fn talk(done: Channel<i64>) uses Console {\n    for i in 0..200 { println("line {i}") }\n    done.send(7) else {}\n}\n\nfn main() {\n    let done: Channel<i64> = Channel.new(1)\n    group {\n        spawn talk(done)\n        println("got {done.recv() else 0}")\n    }\n}\n' },
    then: [{ args: ["replay", "a.ic", "r.rec", "--step"], stdin: "b\no\n", status: 0, stderr: "",
      stdout: `${LINES_200}got 7\nmain, step 4, main\n  11 |     }\n  done = <channel>\n> main, step 3, main\n  10 |         println("got {done.recv() else 0}")\n  done = <channel>\n> ${LINES_200}> \n` }],
  },
  // what must not be read wrongly (design/step-back.md, section 5); tests/step.mjs reads all of it, with AddressSanitizer
  {
    name: "step_rules", args: ["run", "rules.ic", "--record", "r.rec"], status: 0, stdout: RULES_OUT, stderr: "",
    files: { "rules.ic": RULES },
    then: [{ args: ["replay", "rules.ic", "r.rec", "--step"], status: 0, stdin: RULES_SESSION.stdin, stdout: RULES_OUT + RULES_SESSION.stdout, stderr: "" }],
  },
  ...LAST_CASES,
  {
    name: "step_places", args: ["run", "places.ic", "--record", "r.rec"], status: 0, stdout: "done\n",
    files: { "places.ic": PLACES },
    then: [
      { args: ["replay", "places.ic", "r.rec", "--step"], status: 0, stdin: PLACES_SESSION.stdin, stdout: `done\n${PLACES_SESSION.stdout}`, stderr: "" },
      { args: ["replay", "places.ic", "r.rec", "--step"], stdin: 'last tree.left.1\ngo 22\nlast by_text["\\u{e4}"]\ngo 22\nlast by_char[\'a\']\n', status: 0,
        stdout: /> `tree\.left\.1` got its value in this step:\nstep 3, [^]*> `by_text\["\\u\{e4\}"\]` got its value in this step:\nstep 15, [^]*> `by_char\['a'\]` got its value in this step:\nstep 11, /, stderr: "" },
    ],
  },
  {
    name: "step_other_ends", args: ["run", "a.ic", "--record", "r.rec"], env: { A: "1", B: "2" }, status: 0, stdout: "1\n2\n",
    files: {
      "a.ic": ASKS,
      "other.ic": 'fn main() { println(Env.get("A") else "-"); println(Env.get("C") else "-") }\n',
      "deep.ic": 'fn down(n: u64) -> u64 { if n == 0 { 0 } else { down(n + 1) + 1 } }\nfn main() { println("{down(1)}") }\n',
      "error.ic": 'struct Bad { why: str } deriving Show\nfn main() ! Bad {\n    let x = 1\n    raise Bad { why: "so" }\n}\n',
      "none.ic": "fn main() {}\n",
      "chain.ic": "enum Chain { End, Link(i64, Box<Chain>) }\nfn main() {\n    var c = End\n    var n = 0\n    while n < 20000 {\n        c = Link(n, Box.new(c))\n        n += 1\n    }\n    println(n)\n}\n",
    },
    then: [
      { args: ["replay", "other.ic", "r.rec", "--step"], stdin: "q\n", status: 0, stdout: /^1\nstep \d+, main\n {3}1 \| fn main/, stderr: /\n {2}in the recording: Env\.get\("B"\)\n$/ },
      { args: ["replay", "deep.ic", "r.rec", "--step"], stdin: "where\nlast n\nq\n", status: 0, stdout: /^step \d{5,}, down, called from down at deep\.ic:1\n[^]*\n {2}n = \d{5,}\n> [^]* {2}main at deep\.ic:2\n> `n` has not changed since down was called, by down at deep\.ic:1\n> $/, stderr: /panic: stack overflow\n {2}at runtime\n$/ },
      { args: ["replay", "error.ic", "r.rec", "--step"], stdin: "", status: 0, stdout: 'step 2, main\n   4 |     raise Bad { why: "so" }\n  x = 1\n> \n', stderr: /error: Bad \{ why: so \}\n/ },
      { args: ["replay", "chain.ic", "r.rec", "--step"], stdin: "last c\nlast n\n", status: 0, stdout: /> `c` is nested too deeply to compare\n> `n` changed in this step:\nstep 60002, / },
      { args: ["replay", "none.ic", "r.rec", "--step"], stdin: "q\n", status: 0, stdout: "the program ended without a step\n" },
      { args: ["replay", "a.ic", "r.rec", "--step", "--trace"], status: 2, stdout: "", stderr: /either `--trace` or `--step`/ },
      { args: ["replay", "a.ic", "r.rec", "--step", "--release"], status: 2, stdout: "", stderr: /leave out `--release`/ },
      { args: ["replay", "a.ic", "r.rec", "--step"], stdin: "output\n", status: 0, stdout: /^1\n2\nstep \d+, main\n[^]*\n> 1\n> \n$/, stderr: "" },
    ],
  },
  {
    // all of a message, also after a NUL character
    name: "nul_in_messages", args: ["run", "a.ic"], status: 70, stdout: "", stderr: "[a.ic:1] \"a\\u{0}b\" = a\0b\npanic: c\0d\n  at a.ic:1\n",
    files: { "a.ic": 'fn main() { dbg("a\\u{0}b"); panic("c\\u{0}d") }\n' },
  },
  { name: "nul_in_error", args: ["run", "a.ic"], status: 1, stdout: "", stderr: /^error: a\0b\n/, files: { "a.ic": 'struct Bad { why: str }\nimpl Show for Bad { fn show(self) -> str { self.why.clone() } }\nfn main() ! Bad { raise Bad { why: "a\\u{0}b" } }\n' } },
  { name: "replay_needs_a_recording", args: ["replay", "a.ic"], files: { "a.ic": HELLO }, status: 2, stderr: /takes a program and a recording/ },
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
    fn is_dir(self, path: str) -> bool { false }
    fn is_link(self, path: str) -> bool { false }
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
  now_ms  a.ic:19  main > now
  now_ms  a.ic:27  main

Env
  exit  a.ic:22  main > stop

Fs
  exists "task.txt"  a.ic:29  main
  read (computed)    a.ic:3   main > deep > deep > Logged.read
  read "deep.txt"    a.ic:17  main > deep

Random
  next_u64  a.ic:14  main > draw > Dice.load

Not used: Console, Net
`,
  },
  { name: "audit_nothing", args: ["audit", "a.ic"], files: { "a.ic": "fn main() { let _ = 1 + 1 }\n" }, status: 0, stdout: "This program reaches nothing outside itself.\n" },
  { name: "audit_allowed", args: ["audit", "a.ic", "--allow", "Console,Fs.read"], files: { "a.ic": 'fn main() { println(Fs.read("x") else "") }\n' }, status: 0, stdout: "", stderr: "" },
  {
    name: "audit_not_allowed", args: ["audit", "a.ic", "--allow", "Console,Fs.read"], status: 1, stdout: "",
    files: { "a.ic": 'fn main() ! IoError {\n    Fs.write("x", "y")?\n    println(Fs.read("x")?)\n}\n' },
    stderr: 'Fs\n  write "x"  a.ic:2  main\nerror: the program can reach 1 thing that `--allow` does not cover\n',
  },
  {
    // every interface and method there is can be named
    name: "audit_allow_names", files: { "a.ic": HELLO }, status: 0, stdout: "", stderr: "",
    args: ["audit", "a.ic", "--allow", ["Net,Clock,Console,Env,Fs,Random", ...PERMISSIONS].join(",")],
  },
  { name: "audit_allow_net", args: ["audit", join(EXAMPLES, "newest.ic"), "--allow", "Console,Env.args,Clock,Net.send"], status: 0, stdout: "", stderr: "" },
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
  { name: "explain", args: ["explain", "E0401"], status: 0, stdout: /^E0401: use of a moved \(or maybe-moved\) value\n[^]*\n {4}fn main\(\) \{\n[^]*Fix:/ },
  { name: "explain_short", args: ["explain", "w2"], status: 0, stdout: /^W0002: / },
  { name: "explain_unknown", args: ["explain", "E0400"], status: 1, stderr: "error: there is no error code `E0400`\n" },
  { name: "explain_nothing", args: ["explain"], status: 2, stderr: USAGE },
  { name: "error_names_explain", files: { "a.ic": "fn main() { let x: i64 = true }\n" }, args: ["check", "a.ic"], status: 1, stderr: /could not compile: 1 error\nfor an explanation with an example: ichor explain E0301\n$/ },
  { name: "warn_number_in_braces", files: { "a.ic": 'fn main() { println("a{2}") }\n' }, args: ["run", "a.ic"], status: 0, stdout: "a2\n", stderr: /^warning\[W0002\]/ },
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
