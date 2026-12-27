#!/usr/bin/env node
// Records and replays programs with tasks:
//   node tests/replay.mjs [--programs N] [--seed S] [--replays N] [--tsan | --asan] [--only order|locks|net|programs|changed|cuts|left-out]
//                         [--measure | --measure-replay [--which NAME,NAME]]
//
// The tests that design/replay-tasks.md asks for. This script builds the programs itself, with a recorder that can
// also pause at random around events and leave out one kind of event on purpose. A replay is right when standard
// output, standard error and the exit status are the same bytes as in the recorded run.

import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "./net/server.mjs";

const argv = process.argv.slice(2);
const number = (name, otherwise) => (argv.includes(name) ? Number(argv[argv.indexOf(name) + 1]) : otherwise);
const tsan = argv.includes("--tsan");
if (tsan) process.env.ICHOR_SANITIZE = "thread";
if (argv.includes("--asan")) process.env.ICHOR_SANITIZE = "1";
const { buildExecutable, checkFile, generateC } = await import("../src/driver.ts");

const tmp = mkdtempSync(join(tmpdir(), "ichor-replay-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const WORKERS = 4;
let failures = 0;
const fail = (what) => (failures++, console.log(`FAIL ${what}`));

function build(name, source, options = { release: false, recordable: true, orderTest: true }) {
  const path = join(tmp, `${name}.ic`);
  writeFileSync(path, source);
  const checked = checkFile(path, "program");
  if (checked.program === null || checked.diags.list.length > 0) throw new Error(`${name} does not compile:\n${checked.diags.list.map((d) => `${d.code} ${d.message} @${d.span?.start}`).join("\n")}\n${source}`);
  return buildExecutable(generateC(checked.program, "program", options.recordable), options);
}

function run(exe, env = {}, limit = 60_000, { args: given = [], input = null } = {}) {
  return new Promise((done) => {
    const [command, args] = tsan ? ["setarch", ["-R", exe, ...given]] : [exe, given];
    // threads that still run when the program ends early are no leak
    const clean = { ...process.env, ICHOR_RECORD: "", ICHOR_REPLAY: "", TSAN_OPTIONS: "exitcode=97:halt_on_error=1:report_thread_leaks=0", ASAN_OPTIONS: "exitcode=97:detect_leaks=1", ...env };
    const p = spawn(command, args, { env: clean, stdio: [input === null ? "ignore" : "pipe", "pipe", "pipe"] });
    p.stdin?.on("error", () => {}).end(input); // the program may end without reading it
    let out = "", err = "", hung = false;
    const timer = setTimeout(() => ((hung = true), p.kill("SIGKILL")), limit);
    p.stdout.setEncoding("latin1").on("data", (d) => (out += d));
    p.stderr.setEncoding("latin1").on("data", (d) => (err += d));
    p.on("close", (status, signal) => (clearTimeout(timer), done({ status: hung ? "hung" : (status ?? signal), out, err })));
  });
}
const same = (a, b) => a.status === b.status && a.out === b.out && a.err === b.err;
const brief = (r) => `status ${r.status}\n  out: ${JSON.stringify(r.out.slice(-300))}\n  err: ${JSON.stringify(r.err.slice(-300))}`;

/** Runs `job` on 0..n-1, a few at a time. */
async function each(n, job) {
  let next = 0;
  await Promise.all(Array.from({ length: WORKERS }, async () => {
    while (next < n) await job(next++);
  }));
}

// ---------------------------------------------------------------- random programs

function generator(seed) {
  let x = (BigInt(seed) * 0x9e3779b97f4a7c15n + 1n) & 0xffffffffffffffffn;
  return (n) => {
    x = (x + 0x9e3779b97f4a7c15n) & 0xffffffffffffffffn;
    let z = x;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & 0xffffffffffffffffn;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & 0xffffffffffffffffn;
    return Number((z ^ (z >> 31n)) % BigInt(n));
  };
}

/** Tasks that send, receive, print, close, draw random numbers, ask the host (files are in `dir`) and start groups of
 *  their own. Everything a task sees goes into its checksum `h`, which decides what it does next. It ends in one of
 *  several ways. */
function randomProgram(seed, dir) {
  const pick = generator(seed);
  const channels = 1 + pick(3), tasks = 2 + pick(4);
  const names = Array.from({ length: channels }, (_, i) => `c${i}`);
  const params = names.map((c) => `${c}: Channel<List<u64>>`).join(", ") + ", m: Mutex<List<u64>>, a: Atomic";
  // with --tsan no stack overflow: it can happen inside the sanitizer, which then hangs on its own lock
  const ending = ["normal", "normal", "panic", "exit", "raise", tsan ? "panic" : "overflow"][pick(6)];
  const uses = "uses Clock, Console, Env, Fs, Random, Tally";
  const host = () => {
    const file = `"${dir}/f{h % 3}"`;
    const failed = "else { h = mix(h, 7) }";
    return [
      `h = mix(h, Random.next_u64() % 1000)`,
      `h = mix(h, Random.next_u64() % 1000)`,
      `h = mix(h, Clock.now_ms() % 1000)`,
      `h = mix(h, (Console.read_line() else "").len())`,
      `h = mix(h, Env.args().len())`,
      `h = mix(h, (Env.get("ONLY_WHEN_RECORDING") else "").len())`,
      `Fs.write(${file}, "{h}") ${failed}`,
      `Fs.append(${file}, "{id} {h}") ${failed}`,
      `Fs.remove(${file}) ${failed}`,
      `h = mix(h, (Fs.read(${file}) else "none").len())`,
      `h = mix(h, (Fs.list("${dir}") else []).len())`,
      `if Fs.exists(${file}) { h = mix(h, 17) }`,
      `if Fs.is_dir("${dir}") { h = mix(h, 19) }`,
      `if Fs.is_link("${dir}/link") { h = mix(h, 23) }`,
    ][pick(14)];
  };
  const shared = (c) => [
    `h = mix(h, m.lock(l => {\n            l[0] = mix(l[0], h)\n            l[0]\n        }))`,
    `h = mix(h, m.lock(l => {\n            println("{id} holds {l[0]}")\n            l.push(id)\n            l.len()\n        }))`,
    `h = mix(h, m.lock(l => {\n            l[0] = mix(l[0], first_of(${c}.try_recv()))\n            l[0]\n        }))`,
    `h = mix(h, m.clone().lock(l => l[0]))`,
    `h = mix(h, Tally.add(h))`,
    `h = mix(h, Tally.say(id))`,
    `Tally.each((n) => { h = mix(h, n + Tally.now()) })`,
    `h = mix(h, u64.wrap(a.load()))`,
    `h = mix(h, u64.wrap(a.add(1)))`,
    `a.store(i64.wrap(h))`,
  ][pick(10)];
  const op = (blocking) => {
    const c = names[pick(channels)];
    if (pick(4) === 0) return host();
    if (pick(3) === 0) return shared(c);
    switch (pick(blocking ? 11 : 5)) {
      case 0: return `h = mix(h, first_of(${c}.try_recv()))`;
      case 1: return `println("{id} {h}")`;
      case 2: return `if h % 5 == 0 { eprintln("{id} err {h}") }`;
      case 3: return `if h % 3 == 0 { print("{id}.") }`;
      case 4: return `h = mix(h, first_of(${c}.try_recv()))`;
      case 5: case 6: case 7: return `${c}.send([h, id]) else { h = mix(h, 7) }`;
      default: return `{\n            let got = ${c}.recv() else [999]\n            h = mix(h, got[0])\n        }`;
    }
  };
  const end = {
    panic: `if h % ${11 + pick(60)} == 0 { panic("{id} at {h}") }`,
    exit: `if h % ${11 + pick(60)} == 0 { exit(3) }`,
    overflow: `if h % ${31 + pick(60)} == 0 { println("{deep(h)}") }`,
  }[ending];
  const body = (blocking, n) => Array.from({ length: n }, () => `        ${op(blocking)}`).join("\n");
  // `first` and `gather`, in some tasks: elements like tasks, and ones that ask `cancelled()` until it is true
  const all = names.join(", ") + ", m, a";
  const several = () => {
    const [a, b] = [pick(2), pick(2)];
    return "        " + [
      `if n % 5 == 2 { h = mix(h, first { element${a}(${all}, id * 10 + 1), element${b}(${all}, id * 10 + 2) }) }`,
      `if n % 5 == 2 { h = mix(h, first { element${a}(${all}, id * 10 + 1), spin(id * 10 + 2), spin(id * 10 + 3) }) }`,
      `if n % 5 == 2 {
            let (a, b, c) = gather { may_fail${a}(${all}, id * 10 + 1, h % 2 == 0), may_fail${b}(${all}, id * 10 + 2, h % 3 == 0), mix(h, 1) } else (1, 2, 3)
            h = mix(h, a + b + c)
        }`,
      `if n % 5 == 2 {
            let (a, b) = gather { may_fail${a}(${all}, id * 10 + 1, true), spin(id * 10 + 2) } else (h, 2)
            h = mix(h, a + b)
        }`,
      `if cancelled() { h = mix(h, 11) }`,
    ][pick(5)] + "\n";
  };
  const element = (i) => {
    const steps = body(true, 1 + pick(3));
    const loop = `    var h: u64 = id
    for n in 0..${1 + pick(8)} {
        h = mix(h, u64.wrap(n))
${steps}
        if cancelled() { h = mix(h, 13) }
    }
    println("element {id} {h}")
`;
    return `fn element${i}(${params}, id: u64) -> u64 ${uses} {
${loop}    h
}
fn may_fail${i}(${params}, id: u64, fails: bool) -> u64 ! Stop ${uses} {
${loop}    if fails { raise Stop {} }
    h
}
`;
  };
  const task = (i) => `fn task${i}(${params}, id: u64) ${uses} {
    var h: u64 = id
    for n in 0..${3 + pick(20)} {
        h = mix(h, u64.wrap(n))
${body(true, 1 + pick(5))}
${pick(2) === 0 ? several() : ""}${end !== undefined ? `        ${end}\n` : ""}${pick(12) === 0 ? `        if h % 40 == 1 { ${names[pick(channels)]}.close() }\n` : ""}    }
    println("task {id} {h}")
}
`;
  const nested = pick(3) === 0;
  const call = (i, id) => `spawn task${i}(${all}, ${id})`;
  return `interface Tally {
    fn add(v: u64) -> u64
    fn say(id: u64) -> u64
    fn each(f: fn(u64) -> ()) -> ()
    fn now() -> u64
}
struct Counter { n: u64 }
impl Tally for Counter {
    fn add(inout self, v: u64) -> u64 {
        self.n = mix(self.n, v)
        self.n
    }
    fn say(self, id: u64) -> u64 uses Console {
        println("{id} counts {self.n}")
        self.n
    }
    fn each(self, f: fn(u64) -> ()) {
        f(self.n)
        f(self.n + 1)
    }
    fn now(self) -> u64 { self.n }
}
struct Stop {} deriving Show
fn mix(h: u64, v: u64) -> u64 { (h * 31 + v + 1) % 1000003 }
fn first_of(got: List<u64>?) -> u64 {
    match got {
        Some(v) => v[0]
        None => 5
    }
}
fn deep(n: u64) -> u64 { if n > 5000000 { 0 } else { deep(n + 1) + 1 } }
fn leave(yes: bool) ! Stop { if yes { raise Stop {} } }
fn spin(id: u64) -> u64 uses Console {
    var asked: u64 = 0
    while !cancelled() { asked += 1 }
    println("{id} asked {asked} times, {cancelled()}")
    id
}
${element(0)}${element(1)}${Array.from({ length: tasks }, (_, i) => task(i)).join("")}${nested ? `fn parent(${params}, id: u64) ${uses} {
    group {
        ${call(0, "id + 1")}
        ${call(1, "id + 2")}
    }
    println("parent {id}")
}
` : ""}fn work(${params}) ! Stop ${uses} {
    let id: u64 = 0
    var h: u64 = 1
    group {
${Array.from({ length: tasks }, (_, i) => `        ${call(i, i + 1)}`).join("\n")}
${nested ? `        spawn parent(${all}, 100)\n` : ""}        for n in 0..${3 + pick(12)} {
            h = mix(h, u64.wrap(n))
${body(false, 2)}
            if n % 4 == 0 { Clock.sleep(1) }
        }
        leave(${ending === "raise"})?
${names.map((c) => `        ${c}.close()`).join("\n")}
    }
    println("main {h}")
}
fn main() {
${pick(2) === 0 ? '    println("{Random.next_u64() % 1000} {Clock.now_ms() % 10}")\n' : ""}${names.map((c) => `    let ${c}: Channel<List<u64>> = Channel.new(${[0, 1, 1, 2, 5][pick(5)]})`).join("\n")}
    let m: Mutex<List<u64>> = Mutex.new([1])
    let a = Atomic.new(0)
    with Tally = Counter { n: 1 } {
        match try work(${all}) {
            Ok(_) => println("done")
            Err(e) => println("stopped {e}")
        }
        println("{Tally.now()} {a.load()} {m.lock(l => l.clone())}")
    }
    println("{first_of(c0.try_recv())} {Random.next_u64() % 1000} {(Fs.read("${dir}/f1") else "none").len()}")
}
`;
}

const LINES = Array.from({ length: 60 }, (_, i) => "x".repeat(i % 11)).join("\n");

/** Every operation of `randomProgram`'s `host`, in tasks that run at the same time. */
const hostProgram = (dir) => `fn mix(h: u64, v: u64) -> u64 { (h * 31 + v + 1) % 1000003 }
fn ask(id: u64) uses Clock, Console, Env, Fs, Random {
    var h: u64 = id
    for n in 0..30 {
        let file = "${dir}/f{n % 3}"
        h = mix(h, Random.next_u64() % 1000)
        h = mix(h, Clock.now_ms() % 100000)
        h = mix(h, (Console.read_line() else "").len())
        h = mix(h, Env.args().len() + (Env.get("ONLY_WHEN_RECORDING") else "").len())
        Fs.write(file, "{h}") else { h = mix(h, 7) }
        Fs.append(file, "{id} {h}") else { h = mix(h, 7) }
        h = mix(h, (Fs.read(file) else "none").len())
        h = mix(h, (Fs.list("${dir}") else []).len())
        if Fs.exists(file) { h = mix(h, 17) }
        if n % 7 == 0 { Fs.remove(file) else { h = mix(h, 7) } }
        if Fs.is_dir("${dir}") { h = mix(h, 19) }
        if Fs.is_link("${dir}/link") { h = mix(h, 23) }
        println("{id} {h}")
    }
}
fn main() {
    group {
        spawn ask(1)
        spawn ask(2)
        spawn ask(3)
        spawn ask(4)
    }
    println("{Random.next_u64()}")
}
`;

/** Records one run of `source(dir)`. Its input, files, arguments and environment are gone when this returns. */
async function record(name, source, env) {
  const dir = join(tmp, `${name}.files`), rec = join(tmp, `${name}.rec`);
  mkdirSync(dir);
  symlinkSync("nowhere", join(dir, "link"));
  const exe = build(name, source(dir));
  const first = await run(exe, { ...env, ONLY_WHEN_RECORDING: "yes", ICHOR_RECORD: rec }, 60_000, { args: ["a", "b"], input: LINES });
  rmSync(dir, { recursive: true });
  return { exe, rec, first, dir };
}

// ---------------------------------------------------------------- the tests

/** The number of events in a recording, by tag. */
function events(file) {
  const b = readFileSync(file);
  const end = Number(b.readBigUInt64LE(8));
  const seen = {};
  let i = headerBytes;
  const num = () => {
    let v = 0;
    for (let shift = 0; ; shift += 7) {
      v += (b[i] & 0x7f) * 2 ** shift;
      if (!(b[i++] & 0x80)) return v;
    }
  };
  const str = () => { const n = num(); i += n; };
  const strs = () => { for (let n = num(); n > 0; n--) str(); };
  while (i < end) {
    const c = String.fromCharCode(b[i++]);
    const tag = c === "X" ? c + String.fromCharCode(b[i++]) : c;
    seen[tag] = (seen[tag] ?? 0) + 1;
    if ("@qT".includes(c)) num();
    else if (c === "S") i += 32;
    else if (c === "o") i += 4;
    else if (c === "A") strs();
    else if (c === "I") b[i++] && str();
    else if ("GEFKRWPDLN".includes(c)) {
      str();
      const ok = b[i++] !== 0;
      if (c === "N" && ok) num();
      if ("LN".includes(c) && ok) strs();
      else if (c === "R" || (c === "G" && ok) || ("WPDLN".includes(c) && !ok)) str();
    }
  }
  if (i !== end) fail(`${file}: the last event is not whole`);
  return seen;
}
let headerBytes = 0;

const pauses = (on, seed) => (on ? { ICHOR_ORDER_PAUSES: String(seed + 1) } : {});

/** Tests 2 and 3; with `skip`, test 4: how many of the programs were not replayed exactly. */
async function randomPrograms(count, firstSeed, { paused = false, skip = "", replays = 3 } = {}) {
  const total = {}, endings = {};
  let wrong = 0;
  await each(count, async (i) => {
    const seed = firstSeed + i;
    const env = skip === "" ? {} : { ICHOR_ORDER_SKIP: skip };
    const { exe, rec, first, dir } = await record(`random${seed}${paused ? "p" : ""}${skip}`, (d) => randomProgram(seed, d), { ...env, ...pauses(paused, seed * 10) });
    endings[first.status] = (endings[first.status] ?? 0) + 1;
    if (skip === "" && ![0, 3, 70].includes(first.status)) return fail(`program ${seed}: the recorded run: ${brief(first)}`);
    if (skip === "") for (const [tag, n] of Object.entries(events(rec))) total[tag] = (total[tag] ?? 0) + n;
    for (let r = 0; r < replays; r++) {
      const again = await run(exe, { ...env, ...pauses(paused, seed * 10 + r + 1), ICHOR_REPLAY: rec }, skip === "" ? 60_000 : 5_000);
      if (same(first, again)) continue;
      wrong++;
      if (skip === "") fail(`program ${seed}${paused ? " with pauses" : ""}, replay ${r + 1}:\n recorded ${brief(first)}\n replayed ${brief(again)}`);
      break;
    }
    if (skip === "" && existsSync(dir)) fail(`program ${seed}: a replay made files`);
    rmSync(rec, { force: true });
  });
  return { total, endings, wrong };
}

/** Fails only when `b` happens to arrive between the two messages of `a`. */
const SOMETIMES = `fn from_a(ch: Channel<u64>) uses Console {
    for i in 0..50 {
        ch.send(1) else {}
        ch.send(2) else {}
    }
    println("a is done")
}
fn from_b(ch: Channel<u64>) uses Console {
    var n: u64 = 0
    for i in 0..3000 { n = (n * 7 + 1) % 1009 }
    ch.send(n % 1 + 3) else {}
    println("b is done")
}
fn reader(ch: Channel<u64>) uses Console {
    var last: u64 = 2
    var got: u64 = 0
    for x in ch {
        got += 1
        if x == 3 && last == 1 { panic("message {got} came in the middle of a pair") }
        if x != 3 { last = x }
        if got % 20 == 0 { println("{got} so far") }
        if got == 101 { break }
    }
}
fn main() {
    let ch: Channel<u64> = Channel.new(0)
    group {
        spawn reader(ch)
        spawn from_a(ch)
        spawn from_b(ch)
    }
    println("fine")
}
`;

/** Many races of `first` between equals: who wins depends on nothing but timing. */
const RACES = `fn runner(id: u64) -> u64 { id }
fn asks(id: u64) -> u64 uses Console {
    var asked: u64 = 0
    while !cancelled() { asked += 1 }
    println("asked {asked} times")
    id
}
fn main() {
    var won: List<u64> = []
    for i in 0..60 { won.push(first { runner(1), runner(2), runner(3) }) }
    for i in 0..10 { won.push(first { asks(4), runner(5) }) }
    println("{won}")
}
`;

/** Tasks that fight over one mutex, one handler and one atomic. Every result depends on who came before. */
const FIGHTS = `interface Tally {
    fn add(v: u64) -> u64
    fn each(f: fn(u64) -> ()) -> ()
}
struct Counter { n: u64 }
fn mix(h: u64, v: u64) -> u64 { (h * 31 + v + 1) % 1000003 }
impl Tally for Counter {
    fn add(inout self, v: u64) -> u64 {
        self.n = mix(self.n, v)
        self.n
    }
    fn each(self, f: fn(u64) -> ()) { f(self.n) }
}
fn on_mutex(m: Mutex<u64>, id: u64) uses Console {
    var h = id
    for n in 0..2000 {
        h = m.lock(v => {
            v = mix(v, h)
            v
        })
    }
    println("mutex {id} {h}")
}
fn on_handler(id: u64) uses Console, Tally {
    var h = id
    for n in 0..1000 {
        h = Tally.add(h)
        Tally.each(v => { h = mix(h, v) })
    }
    println("handler {id} {h}")
}
fn on_atomic(a: Atomic, id: u64) uses Console {
    var h = id
    for n in 0..1000 {
        h = mix(h, u64.wrap(a.add(1)))
        a.store(i64.wrap(h))
        h = mix(h, u64.wrap(a.load()))
    }
    println("atomic {id} {h}")
}
fn main() {
    let m: Mutex<u64> = Mutex.new(1)
    let a = Atomic.new(1)
    with Tally = Counter { n: 1 } {
        group {
            for id in 0..3 {
                let id = u64.wrap(id)
                spawn on_mutex(m, id)
                spawn on_handler(id)
                spawn on_atomic(a, id)
            }
        }
        println("{m.lock(v => v)} {Tally.add(1)} {a.load()}")
    }
}
`;

/** Ends in the middle of an operation, or while a lock is held, with other tasks at work. */
const ending = (how) => `interface Tally { fn each(f: fn(u64) -> u64) -> u64 }
struct Counter { n: u64 }
impl Tally for Counter { fn each(self, f: fn(u64) -> u64) -> u64 { f(self.n) } }
fn deep_lock(m: Mutex<u64>, n: u64) -> u64 {
    let got = m.lock(v => { v += 1
        v })
    if n > 5000000 { got } else { deep_lock(m, n + 1) + 1 }
}
fn deep_handler(n: u64) -> u64 uses Tally {
    let got = Tally.each(v => v + 1)
    if n > 5000000 { got } else { deep_handler(n + 1) + 1 }
}
fn nested_handler(n: u64) -> u64 uses Tally { Tally.each(v => if n > 5000000 { v } else { nested_handler(n + 1) + 1 }) }
fn deep_atomic(a: Atomic, n: u64) -> u64 { if a.add(1) < 0 { 1 } else { if n > 5000000 { 0 } else { deep_atomic(a, n + 1) + 1 } } }
fn deep_channel(c: Channel<u64>, n: u64) -> u64 {
    c.send(n) else {}
    let got = c.recv() else 0
    if n > 5000000 { got } else { deep_channel(c, n + 1) + 1 }
}
fn busy(m: Mutex<u64>, a: Atomic, id: u64) uses Console, Tally {
    for i in 0..300 {
        let x = m.lock(v => { v += 1
            v })
        println("{id} {x} {a.add(1)} {Tally.each(v => v)}")
    }
}
fn last(m: Mutex<u64>, a: Atomic) uses Console, Tally {
    for i in 0..50 { println("last {m.lock(v => v)}") }
    let c: Channel<u64> = Channel.new(1)
    ${how}
}
fn main() {
    let m: Mutex<u64> = Mutex.new(1)
    let a = Atomic.new(1)
    with Tally = Counter { n: 1 } {
        group {
            spawn busy(m, a, 1)
            spawn busy(m, a, 2)
            spawn last(m, a)
        }
    }
}
`;
const ENDINGS = {
  "panic with the mutex": `m.lock(v => { if v > 0 { panic("held") } })`,
  "panic in a handler": `println("{Tally.each(v => if v > 0 { panic("in the handler") } else { v })}")`,
  "the same mutex twice": `m.lock(v => { m.lock(w => { w += 1 }) })`,
  "Atomic.add overflow": `a.store(9223372036854775807)\n    for i in 0..100000 { a.add(9223372036854775807) }`,
  ...(tsan ? {} : {
    "stack overflow with a mutex": `println("{deep_lock(m, 0)}")`,
    "stack overflow with a handler": `println("{deep_handler(0)}")`,
    "stack overflow in a handler": `println("{nested_handler(0)}")`,
    "stack overflow with an atomic": `println("{deep_atomic(a, 0)}")`,
    "stack overflow with a channel": `println("{deep_channel(c, 0)}")`,
  }),
};

async function fights(replays, skip = "") {
  const env = skip === "" ? {} : { ICHOR_ORDER_SKIP: skip };
  const exe = build("fights", FIGHTS);
  const rec = join(tmp, `fights${skip}.rec`);
  let wrong = 0;
  await each(4, async (k) => {
    const first = await run(exe, { ...env, ...pauses(k % 2 === 1, k), ICHOR_RECORD: `${rec}${k}` });
    if (first.status !== 0) fail(`fights: ${brief(first)}`);
    for (let i = 0; i < replays / 4; i++) {
      const r = await run(exe, { ...env, ...pauses(i % 2 === 1, i), ICHOR_REPLAY: `${rec}${k}` }, 20_000);
      if (same(first, r)) continue;
      if (wrong++ === 0 && skip === "") fail(`fights, replay ${i}:\n recorded ${brief(first)}\n replayed ${brief(r)}`);
    }
  });
  return wrong;
}

async function endings(recordings, replays) {
  let wrong = 0;
  for (const [name, how] of Object.entries(ENDINGS)) {
    const exe = build(`ending${Object.keys(ENDINGS).indexOf(name)}`, ending(how));
    await each(recordings, async (k) => {
      const rec = join(tmp, `ending.rec${k}`);
      const first = await run(exe, { ...pauses(k % 2 === 1, k), ICHOR_RECORD: rec });
      if (first.status !== 70) return fail(`${name}: ${brief(first)}`);
      for (let i = 0; i < replays; i++) {
        const r = await run(exe, { ...pauses(i % 2 === 1, i), ICHOR_REPLAY: rec }, 20_000);
        if (!same(first, r) && wrong++ < 3) fail(`${name}, replay ${i}:\n recorded ${brief(first)}\n replayed ${brief(r)}`);
      }
    });
  }
  console.log(`endings: ${Object.keys(ENDINGS).length} programs, ${recordings} recordings of each, ${replays} replays of each, ${wrong} different`);
}

async function races(replays, env = {}) {
  const exe = build("races", RACES);
  const rec = join(tmp, "races.rec");
  let wrong = 0;
  await each(4, async (k) => {
    const first = await run(exe, { ...env, ...pauses(k % 2 === 1, k), ICHOR_RECORD: `${rec}${k}` });
    if (first.status !== 0) fail(`races: ${brief(first)}`);
    for (let i = 0; i < replays / 4; i++) {
      const r = await run(exe, { ...env, ...pauses(i % 2 === 1, i), ICHOR_REPLAY: `${rec}${k}` }, 20_000);
      if (same(first, r)) continue;
      wrong++;
      if (env.ICHOR_ORDER_SKIP === undefined) fail(`races, replay ${i}:\n recorded ${brief(first)}\n replayed ${brief(r)}`);
    }
  });
  return wrong;
}

async function hosts(replays, skip = "") {
  const env = skip === "" ? {} : { ICHOR_ORDER_SKIP: skip };
  const { exe, rec, first, dir } = await record(`hosts${skip}`, hostProgram, env);
  if (first.status !== 0) fail(`hosts: ${brief(first)}`);
  let wrong = 0;
  await each(replays, async (i) => {
    const r = await run(exe, { ...env, ...pauses(i % 2 === 1, i), ICHOR_REPLAY: rec }, 5_000);
    if (same(first, r)) return;
    if (wrong++ === 0 && skip === "") fail(`hosts, replay ${i}:\n recorded ${brief(first)}\n replayed ${brief(r)}`);
  });
  if (skip === "" && existsSync(dir)) fail("hosts: a replay made files");
  return wrong;
}

/** Requests in tasks, some of them cancelled while they wait for `/slow`. */
const REQUESTS = `fn body(url: str) -> str uses Net {
    match try Net.get(url) {
        Ok(r) => "{r.status} {r.body}"
        Err(e) => "{e}"
    }
}
fn ask(url: str) -> str uses Net, Console {
    let got = body(url)
    var asked: u64 = 0
    while url.ends_with("/slow") && !cancelled() { asked += 1 }
    println("{url} {got.trim()} {asked}")
    got
}
fn main() {
    let at = Env.get("PLAIN") else "none"
    for i in 0..5 {
        let won = first { ask("{at}/count"), ask("{at}/slow"), ask("{at}/count") }
        println(won)
        let (a, b, c) = gather { ask("{at}/count"), ask("{at}/nothing"), ask("{at}/count") }
        println("{a} {b} {c} {body("{at}/count")}")
    }
}
`;

async function requests(replays) {
  const server = await startServer();
  const exe = build("requests", REQUESTS);
  const rec = join(tmp, "requests.rec");
  const count = async () => Number(await (await fetch(`${server.PLAIN}/count`)).text());
  const first = await run(exe, { ...server, ICHOR_RECORD: rec });
  if (first.status !== 0 || !first.out.includes("cancelled")) return fail(`requests: ${brief(first)}`);
  const before = await count();
  let wrong = 0;
  await each(replays, async (i) => {
    const r = await run(exe, { ...pauses(i % 2 === 1, i), ICHOR_REPLAY: rec }, 20_000);
    if (!same(first, r) && wrong++ === 0) fail(`requests, replay ${i}:\n recorded ${brief(first)}\n replayed ${brief(r)}`);
  });
  if ((await count()) !== before + 1) fail("requests: a replay asked the server");
  console.log(`requests: ${replays} replays, ${wrong} different; events ${JSON.stringify(events(rec))}`);
}

async function rareFailure(replays) {
  const exe = build("sometimes", SOMETIMES);
  const rec = join(tmp, "sometimes.rec");
  let failed = null, runs = 0, bad = 0;
  while (runs < 200 || (failed === null && runs < 5000)) {
    const r = await run(exe, { ICHOR_RECORD: failed === null ? rec : `${rec}.more` });
    runs++;
    if (r.status === 70) bad++, (failed ??= r);
    else if (r.status !== 0) return fail(`sometimes: ${brief(r)}`);
  }
  if (failed === null) return fail("sometimes: it never failed");
  const wrong = [0, 0];
  await each(2 * replays, async (i) => {
    const r = await run(exe, { ...pauses(i % 2 === 1, i), ICHOR_REPLAY: rec });
    if (!same(failed, r) && wrong[i % 2]++ === 0) fail(`sometimes, replay ${i}:\n recorded ${brief(failed)}\n replayed ${brief(r)}`);
  });
  console.log(`a failure in some orders: ${bad} of ${runs} runs; ${replays} replays, ${wrong[0]} different; ${replays} with pauses, ${wrong[1]} different`);
}

const CHANGED = "replay: the program has changed since this recording was made\n";

/** Is each line of `some` in `all`, in this order? What `print` wrote ("4.") may stand before another line. */
function within(some, all) {
  const [a, b] = [some, all].map((text) => text.replace(/\d+\./g, "").split("\n"));
  let at = 0;
  return a.every((line) => {
    while (at < b.length && b[at] !== line) at++;
    return at++ < b.length;
  });
}

/** Random programs, replayed after their output was changed: with more of it, and with less. Everything else stays.
 *  If one task ended the recorded program, a replay may also print what others were about to print then: to the
 *  replay that is no different from new output. */
async function changedPrograms(count, firstSeed) {
  let wrong = 0, added = 0, removed = 0;
  await each(count, async (i) => {
    const seed = firstSeed + i, name = `changed${seed}`;
    const { exe: _, rec, first, dir } = await record(name, (d) => randomProgram(seed, d), pauses(i % 2 === 1, seed));
    const source = randomProgram(seed, dir);
    let n = 0;
    // on the same line, so that a panic is still reported at the same place
    const more = source.replace(/^( *)(?=println\()/gm, (space) => `${space}${n++ % 2 === 0 ? 'println("<+>")' : 'dbg("<+>")'}; `);
    const less = source.replace(/^( *)println\(.*\)$/gm, (line, space) => (!/Random|Clock|Fs|try_recv|lock/.test(line) && n++ % 3 === 0 ? `${space}()` : line));
    if (more === source || less === source) return fail(`${name}: nothing to change`);
    const without = (text) => text.replace(/\[[^\]\n]*\] "<\+>" = [^\n]*<\+>[^\n]*\n/g, "").replaceAll("<+>\n", "").replace(CHANGED, "");
    const exeMore = build(name, more);
    const exeLess = build(name, less);
    for (let r = 0; r < 3; r++) {
      const env = { ...pauses(r === 2, seed + r), ICHOR_REPLAY: rec };
      const a = await run(exeMore, env, 20_000);
      added += a.out.split("<+>").length - 1;
      const kept = { status: a.status, out: without(a.out), err: without(a.err) };
      const whole = first.status === 0;
      if (!a.err.startsWith(CHANGED) || !(whole ? same(first, kept) : first.status === kept.status && within(first.out, kept.out) && within(first.err, kept.err))) {
        if (wrong++ < 3) fail(`${name} with more output:\n recorded ${brief(first)}\n replayed ${brief(a)}`);
      }
      const b = await run(exeLess, env, 20_000);
      removed += first.out.split("\n").length - b.out.split("\n").length;
      if (b.status !== first.status || (whole && !within(b.out, first.out))) {
        if (wrong++ < 3) fail(`${name} with less output:\n recorded ${brief(first)}\n replayed ${brief(b)}`);
      }
    }
    rmSync(rec, { force: true });
  });
  if (added === 0 || removed === 0) fail("changed programs: the output did not change");
  console.log(`changed output: ${count} random programs, 6 replays each, ${wrong} wrong; ${added} lines more, ${removed} lines less`);
}

/** What a replay does with a program that differs in more than its output: [recorded, changed, status, output, message]. */
const two = (a, b, rest = "") => `fn main() {
    let c: Channel<u64> = Channel.new(4)
    let m: Mutex<u64> = Mutex.new(1)
    let n: Mutex<u64> = Mutex.new(1)
    group {
        spawn a(c, m, n)
        spawn b(c, m, n)
    }
    println("end")
}
fn a(c: Channel<u64>, m: Mutex<u64>, n: Mutex<u64>) uses Clock, Console { ${a} }
fn b(c: Channel<u64>, m: Mutex<u64>, n: Mutex<u64>) uses Clock, Console { ${b} }
${rest}`;
const SEND = "c.send(1) else {}", RECV = `println("{c.recv() else 0}")`;
const DIFFERENT = {
  "a different operation": [two(SEND, RECV), two("c.close()", RECV), 71, "", /no longer does what was recorded\n {2}event \d+ now: +Channel\.close in task 1\n {2}in the recording: Channel\.send\n$/],
  "one operation less": [two(`${SEND}; ${SEND}`, RECV), two(SEND, RECV), 71, null, /now: +the end of the task in task 1\n {2}in the recording: Channel\.send\n$/],
  "one operation more": [two(SEND, RECV), two(`${SEND}; ${SEND}`, RECV), 71, null, /no task can go on\n {2}in the recording: main goes on with .*\n {2}now:\n {2}main: waits for task 1 to end\n {2}task 1: Channel\.send\n$/],
  "a task that is not started": [two(SEND, RECV), "fn main() { println(\"end\") }\n", 0, "end\n", /the program ended before the recording did/],
  "one task more": [two(SEND, RECV), two(SEND, RECV).replace("spawn b", "spawn a(c, m, n)\n        spawn b"), 71, null, /no longer does what was recorded/],
  "no tasks were recorded": [`fn main() { println("end") }\n`, two(SEND, RECV), 71, "", /the recording ends here/],
  "a new panic": [two(SEND, RECV), two(`${SEND}; panic("new")`, RECV), 70, "1\n", /\npanic: new\n {2}at .*\nreplay: the program ended before the recording did/],
  "no panic any more": [two(SEND, `${RECV}; panic("old")`), two(SEND, RECV), 0, "1\nend\n", /^replay: the program has changed[^\n]*\n$/],
  "no panic any more, and more to do": [two(SEND, `${RECV}; panic("old")`), two(SEND, `${RECV}; c.close()`), 71, "1\n", /the recording ends here, after \d+ events; the program goes on with Channel\.close in task 2\n$/],
  "another host call": [two("dbg(Clock.now_ms() > 0)", RECV.replace("recv", "try_recv")), two("dbg(Console.read_line().is_some())", RECV.replace("recv", "try_recv")), 71, null, /now: +Console\.read_line\(\) in task 1\n {2}in the recording: Clock\.now_ms\(\)/],
  "output while others wait for the lock": [
    two(`m.lock(v => { v += 1 }); ${SEND}; println("x")`, `${RECV}; m.lock(v => { v += 1 })`),
    two(`m.lock(v => { v += 1; println("x"); println("new") }); ${SEND}`, `${RECV}; m.lock(v => { v += 1 })`), 0, null, /^replay: the program has changed[^\n]*\n$/],
};

async function different(replays) {
  let runs = 0;
  for (const [name, [before, after, status, out, message]] of Object.entries(DIFFERENT)) {
    const id = `different${Object.keys(DIFFERENT).indexOf(name)}`, rec = join(tmp, `${id}.rec`);
    const first = await run(build(id, before), { ICHOR_RECORD: rec });
    if (![0, 70].includes(first.status)) fail(`${name}: ${brief(first)}`);
    const exe = build(id, after);
    await each(replays, async (i) => {
      const r = await run(exe, { ...pauses(i % 2 === 1, i), ICHOR_REPLAY: rec }, 10_000);
      runs++;
      if (r.status !== status || (out !== null && r.out !== out) || !message.test(r.err)) fail(`${name}: ${brief(r)}`);
    });
  }
  console.log(`changed programs: ${Object.keys(DIFFERENT).length} kinds of change, ${runs} replays`);
}

/** Recordings from before tasks could be recorded: they can be replayed, and overwritten. */
async function oldRecordings() {
  const exe = build("old", 'fn main() { println(Env.get("OLD") else "-") }\n');
  const rec = join(tmp, "old.rec");
  await run(exe, { OLD: "yes", ICHOR_RECORD: rec });
  const b = readFileSync(rec);
  if (b.toString("latin1", 0, 8) !== "ICHREC2\n") fail("the magic number is not ICHREC2");
  b.write("ICHREC1\n", "latin1");
  writeFileSync(rec, b);
  const old = await run(exe, { ICHOR_REPLAY: rec });
  if (old.status !== 0 || old.out !== "yes\n" || old.err !== "") fail(`an old recording: ${brief(old)}`);
  const over = await run(exe, { OLD: "new", ICHOR_RECORD: rec });
  const again = await run(exe, { ICHOR_REPLAY: rec });
  if (over.status !== 0 || again.out !== "new\n") fail(`over an old recording: ${brief(over)} ${brief(again)}`);
}

/** Programs that hung until they were killed: a replay stops, and says what each task waits for. */
const HANGS = {
  "two locks in two orders": [two("m.lock(v => { c.send(1) else {}; Clock.sleep(200); n.lock(w => { w += 1 }) })", "n.lock(v => { c.send(1) else {}; Clock.sleep(200); m.lock(w => { w += 1 }) })"), /What each task does next:\n {2}main: waits for task 1 to end\n {2}task 1: Mutex\.lock\n {2}task 2: Mutex\.lock\n$/],
  "nobody sends": [two(RECV, RECV), /\n {2}main: waits for task 1 to end\n {2}task 1: Channel\.recv\n {2}task 2: Channel\.recv\n$/],
  "asks forever": [two("while !cancelled() { Clock.sleep(1) }", SEND), /\n {2}main: waits for task 1 to end\n {2}task 1: cancelled\(\)\n$/],
};

async function hangs(replays) {
  for (const [name, [source, message]] of Object.entries(HANGS)) {
    const id = `hang${Object.keys(HANGS).indexOf(name)}`, rec = join(tmp, `${id}.rec`);
    const exe = build(id, source);
    const first = await run(exe, { ICHOR_RECORD: rec }, tsan ? 3000 : 1000);
    if (first.status !== "hung") fail(`${name}: ${brief(first)}`);
    await each(replays, async (i) => {
      const r = await run(exe, { ...pauses(i % 2 === 1, i), ICHOR_REPLAY: rec }, 10_000);
      if (r.status !== 71 || r.out !== first.out || !message.test(r.err)) fail(`${name}: ${brief(r)}`);
    });
  }
  console.log(`programs that hung: ${Object.keys(HANGS).length}, ${replays} replays of each`);
}

async function cutRecordings(programs, firstSeed) {
  let cuts = 0;
  for (let k = 0, seed = firstSeed; k < programs; seed++) {
    const { exe, rec, first } = await record(`cut${seed}`, (d) => randomProgram(seed, d), {});
    const whole = readFileSync(rec);
    const end = Number(whole.readBigUInt64LE(8));
    if (end - headerBytes > 1500) continue; // every byte is tried, so not a long one
    k++;
    await each(end - headerBytes, async (i) => {
      const at = headerBytes + i, file = `${rec}.${at}`;
      copyFileSync(rec, file);
      const b = Buffer.from(whole);
      b.writeBigUInt64LE(BigInt(at), 8);
      writeFileSync(file, b);
      const r = await run(exe, { ICHOR_REPLAY: file }, 20_000);
      rmSync(file);
      cuts++;
      if (r.status !== 71 || !first.out.startsWith(r.out)) fail(`program ${seed}, recording cut at byte ${i}: ${brief(r)}`);
    });
  }
  console.log(`cut recordings: ${cuts} cuts of ${programs} recordings, each has to stop with 71`);
}

// ---------------------------------------------------------------- what recording costs

const WORDS = readFileSync(new URL("../examples/parallel_wc.ic", import.meta.url), "utf8");
const SETUP = (then) => WORDS.slice(0, WORDS.indexOf("fn main(")) + `fn main() {
    var lines: List<str> = List.new()
    for i in 0..400000 { lines.push("the quick brown fox number {i % 997} jumps over the lazy dog and runs to the river") }
    println("{lines.len()}")
    ${then}
}
`;
const MEASURED = {
  // most of `parallel_wc` is one task building the input; `setup` is that part alone
  setup: SETUP(""),
  parallel_wc: SETUP(`println("{parallel_frequencies(lines).len()}")`),
  pipeline: `fn pass(from: Channel<u64>, to: Channel<u64>) {
    for x in from { to.send(x + 1) else {} }
    to.close()
}
fn fill(to: Channel<u64>) {
    for i in 0..1000000 { to.send(u64.wrap(i)) else {} }
    to.close()
}
fn main() {
    let a: Channel<u64> = Channel.new(64)
    let b: Channel<u64> = Channel.new(64)
    let c: Channel<u64> = Channel.new(64)
    var sum: u64 = 0
    group {
        spawn fill(a)
        spawn pass(a, b)
        spawn pass(b, c)
        for x in c { sum += x }
    }
    println("{sum}")
}
`,
  asking: `fn ask(n: i64) -> u64 {
    var yes: u64 = 0
    for i in 0..n { if cancelled() { yes += 1 } }
    yes
}
fn main() {
    let (a, b, c, d) = gather { ask(500000000), ask(500000000), ask(500000000), ask(500000000) }
    println("{a + b + c + d}")
}
`,
  drawing: `fn draw(n: i64) -> u64 uses Random {
    var h: u64 = 0
    for i in 0..n { h = h ^ Random.next_u64() }
    h
}
fn main() {
    let (a, b, c, d) = gather { draw(500000), draw(500000), draw(500000), draw(500000) }
    println("{(a ^ b ^ c ^ d) != 0}")
}
`,
  clock: `fn read(n: i64) -> u64 uses Clock {
    var last: u64 = 0
    for i in 0..n { last = Clock.now_ms() }
    last
}
fn main() {
    let (a, b, c, d) = gather { read(500000), read(500000), read(500000), read(500000) }
    println("{a > 0 && b > 0 && c > 0 && d > 0}")
}
`,
  locking: `fn lock(m: Mutex<u64>, n: i64) { for i in 0..n { m.lock(v => { v += 1 }) } }
fn main() {
    let m: Mutex<u64> = Mutex.new(0)
    group {
        spawn lock(m, 500000)
        spawn lock(m, 500000)
        spawn lock(m, 500000)
        spawn lock(m, 500000)
    }
    println("{m.lock(v => v)}")
}
`,
  handling: `interface Tally { fn add() -> u64 }
struct Counter { n: u64 }
impl Tally for Counter {
    fn add(inout self) -> u64 {
        self.n += 1
        self.n
    }
}
fn call(n: i64) uses Tally { for i in 0..n { Tally.add() } }
fn main() {
    with Tally = Counter { n: 0 } {
        group {
            spawn call(500000)
            spawn call(500000)
            spawn call(500000)
            spawn call(500000)
        }
        println("{Tally.add()}")
    }
}
`,
  adding: `fn add(a: Atomic, n: i64) { for i in 0..n { a.add(1) } }
fn main() {
    let a = Atomic.new(0)
    group {
        spawn add(a, 500000)
        spawn add(a, 500000)
        spawn add(a, 500000)
        spawn add(a, 500000)
    }
    println("{a.load()}")
}
`,
  // four tasks take turns, and ask in a loop whether it is theirs
  waiting: `fn wait(a: Atomic, id: i64) {
    for i in 0..300 {
        while a.load() % 4 != id { }
        a.add(1)
    }
}
fn main() {
    let a = Atomic.new(0)
    group {
        spawn wait(a, 0)
        spawn wait(a, 1)
        spawn wait(a, 2)
        spawn wait(a, 3)
    }
    println("{a.load()}")
}
`,
  separate: `fn alone(id: u64) uses Console {
    let ch: Channel<u64> = Channel.new(0)
    var sum: u64 = 0
    for i in 0..2000000 {
        ch.send(u64.wrap(i)) else {}
        sum += ch.recv() else 0
    }
    println("{sum}")
}
fn main() {
    group {
        spawn alone(1)
        spawn alone(2)
        spawn alone(3)
        spawn alone(4)
    }
}
`,
};

async function measure() {
  const long = argv.includes("--measure-replay");
  const which = argv.includes("--which") ? argv[argv.indexOf("--which") + 1].split(",") : Object.keys(MEASURED);
  for (const [name, source] of Object.entries(MEASURED).filter(([name]) => which.includes(name))) {
    const plain = build(name, source, { release: true, recordable: false });
    const recorder = build(name, source, { release: true, recordable: true });
    const rec = join(tmp, `${name}.rec`);
    const time = { plain: [], idle: [], recording: [], replaying: [] };
    for (let i = 0; i < 7; i++) {
      for (const [how, exe, env] of [["plain", plain, {}], ["idle", recorder, {}], ["recording", recorder, { ICHOR_RECORD: rec }], ["replaying", recorder, { ICHOR_REPLAY: rec }]]) {
        if (how === "replaying" && (!long || i > 0)) continue;
        const start = performance.now();
        const r = await run(exe, env, 600_000);
        if (r.status !== 0) fail(`${name} ${how}: ${brief(r)}`);
        time[how].push(performance.now() - start);
      }
    }
    const mid = (l) => l.sort((a, b) => a - b)[l.length >> 1];
    const base = mid(time.plain);
    const n = Object.entries(events(rec));
    console.log(`${name.padEnd(12)} ${Object.entries(time).filter(([, l]) => l.length > 0).map(([how, l]) => `${how} ${(mid(l) / 1000).toFixed(3)} s (${(mid(l) / base).toFixed(2)}x)`).join("  ")}  events ${JSON.stringify(Object.fromEntries(n))}  ${(Number(readFileSync(rec).readBigUInt64LE(8)) / 1e6).toFixed(1)} MB`);
    rmSync(rec);
  }
}

// ----------------------------------------------------------------

{
  // where the events begin: a program that does nothing records none
  const rec = join(tmp, "nothing.rec");
  await run(build("nothing", "fn main() {}\n"), { ICHOR_RECORD: rec });
  headerBytes = Number(readFileSync(rec).readBigUInt64LE(8));
}

if (argv.some((a) => a.startsWith("--measure"))) {
  await measure();
} else {
  const programs = number("--programs", 100), seed = number("--seed", 1);
  const only = argv.includes("--only") ? argv[argv.indexOf("--only") + 1] : "";
  const part = (name) => only === "" || only === name;
  if (part("order")) {
    const replays = number("--replays", 100);
    await rareFailure(replays);
    console.log(`races of \`first\`: ${replays} replays of 4 recordings, ${await races(replays)} different`);
  }
  if (part("order")) console.log(`host calls and Random: ${number("--replays", 100)} replays, ${await hosts(number("--replays", 100))} different`);
  if (part("locks")) {
    console.log(`fights over a mutex, a handler and an atomic: ${number("--replays", 100)} replays of 4 recordings, ${await fights(number("--replays", 100))} different`);
    await endings(8, 6);
  }
  if (part("net")) await requests(40);
  if (part("programs")) for (const paused of [false, true]) {
    const { total, endings, wrong } = await randomPrograms(programs, seed, { paused });
    console.log(`random programs${paused ? " with pauses" : ""}: ${programs}, not replayed exactly: ${wrong}; events ${JSON.stringify(total)}; exit statuses ${JSON.stringify(endings)}`);
  }
  if (part("changed")) {
    await changedPrograms(Math.ceil(programs / 2), seed);
    await different(12);
    await hangs(12);
    await oldRecordings();
  }
  if (part("cuts")) await cutRecordings(3, seed);
  // `t` is not left out, nor `z`, which stands in for `s` or `r`: without it a replay does not know its tasks
  const enough = 30; // with fewer, a kind of event may go unnoticed
  if (part("left-out")) for (const skip of "uTIAGEFKRWPDL") {
    const wrong = await hosts(8, skip);
    if (wrong === 0) fail(`nothing notices a recording without \`${skip}\``);
    else console.log(`left out \`${skip}\`: ${wrong} of 8 replays noticed`);
  }
  if (part("left-out")) for (const skip of "mha") {
    const wrong = await fights(8, skip);
    if (wrong === 0) fail(`nothing notices a recording without \`${skip}\``);
    else console.log(`left out \`${skip}\`: ${wrong} of 8 replays noticed`);
  }
  if (part("left-out")) for (const skip of ["s", "r", "y", "c", "o", "e", "q"]) {
    const { wrong } = await randomPrograms(enough, seed, { paused: true, skip });
    console.log(`left out \`${skip}\`: ${wrong} of ${enough} programs noticed`);
    if (skip === "e" && (await races(8, { ICHOR_ORDER_SKIP: "e" })) === 0) fail("the races do not notice a recording without `e`");
    if (wrong === 0 && skip !== "e") fail(`nothing notices a recording without \`${skip}\``);
  }
}
console.log(failures === 0 ? "ok" : `${failures} failures`);
process.exit(failures === 0 ? 0 : 1); // the server of `requests` would keep it alive
