#!/usr/bin/env node
// Records and replays programs with tasks:
//   node tests/replay.mjs [--programs N] [--seed S] [--replays N] [--tsan | --asan] [--measure | --measure-replay]
//
// PROTOTYPE (design/replay-tasks.md, section 8). `ichor` still refuses to record such programs; this
// script builds them itself, with a recorder that can also pause at random around events and leave out
// one kind of event on purpose. A replay is right when standard output, standard error and the exit status
// are the same bytes as in the recorded run.

import { spawn } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

function run(exe, env = {}, limit = 60_000) {
  return new Promise((done) => {
    const [command, args] = tsan ? ["setarch", ["-R", exe]] : [exe, []];
    // threads that still run when the program ends early are no leak
    const clean = { ...process.env, ICHOR_RECORD: "", ICHOR_REPLAY: "", TSAN_OPTIONS: "exitcode=97:halt_on_error=1:report_thread_leaks=0", ASAN_OPTIONS: "exitcode=97:detect_leaks=1", ...env };
    const p = spawn(command, args, { env: clean, stdio: ["ignore", "pipe", "pipe"] });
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

/** Tasks that send, receive, print, close and start groups of their own. Everything a task sees goes into its
 *  checksum `h`, which decides what it does next. It ends in one of several ways. */
function randomProgram(seed) {
  const pick = generator(seed);
  const channels = 1 + pick(3), tasks = 2 + pick(4);
  const names = Array.from({ length: channels }, (_, i) => `c${i}`);
  const params = names.map((c) => `${c}: Channel<List<u64>>`).join(", ");
  // with --tsan no stack overflow: it can happen inside the sanitizer, which then hangs on its own lock
  const ending = ["normal", "normal", "panic", "exit", "raise", tsan ? "panic" : "overflow"][pick(6)];
  const uses = ending === "exit" ? "uses Console, Env" : "uses Console";
  const op = (blocking) => {
    const c = names[pick(channels)];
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
  const task = (i) => `fn task${i}(${params}, id: u64) ${uses} {
    var h: u64 = id
    for n in 0..${3 + pick(20)} {
        h = mix(h, u64.wrap(n))
${body(true, 1 + pick(5))}
${end !== undefined ? `        ${end}\n` : ""}${pick(12) === 0 ? `        if h % 40 == 1 { ${names[pick(channels)]}.close() }\n` : ""}    }
    println("task {id} {h}")
}
`;
  const nested = pick(3) === 0;
  const call = (i, id) => `spawn task${i}(${names.join(", ")}, ${id})`;
  return `struct Stop {} deriving Show
fn mix(h: u64, v: u64) -> u64 { (h * 31 + v + 1) % 1000003 }
fn first_of(got: List<u64>?) -> u64 {
    match got {
        Some(v) => v[0]
        None => 5
    }
}
fn deep(n: u64) -> u64 { if n > 5000000 { 0 } else { deep(n + 1) + 1 } }
fn leave(yes: bool) ! Stop { if yes { raise Stop {} } }
${Array.from({ length: tasks }, (_, i) => task(i)).join("")}${nested ? `fn parent(${params}, id: u64) ${uses} {
    group {
        ${call(0, "id + 1")}
        ${call(1, "id + 2")}
    }
    println("parent {id}")
}
` : ""}fn work(${params}) ! Stop ${uses}, Clock {
    let id: u64 = 0
    var h: u64 = 1
    group {
${Array.from({ length: tasks }, (_, i) => `        ${call(i, i + 1)}`).join("\n")}
${nested ? `        spawn parent(${names.join(", ")}, 100)\n` : ""}        for n in 0..${3 + pick(12)} {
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
${names.map((c) => `    let ${c}: Channel<List<u64>> = Channel.new(${[0, 1, 1, 2, 5][pick(5)]})`).join("\n")}
    match try work(${names.join(", ")}) {
        Ok(_) => println("done")
        Err(e) => println("stopped {e}")
    }
    println("{first_of(c0.try_recv())}")
}
`;
}

// ---------------------------------------------------------------- the tests

/** The number of events in a recording, by tag. Only events of tasks: these programs have no others. */
function events(file) {
  const b = readFileSync(file);
  const end = Number(b.readBigUInt64LE(8));
  const seen = {};
  for (let i = headerBytes; i < end; i++) {
    const c = String.fromCharCode(b[i]);
    const tag = c === "X" ? c + String.fromCharCode(b[++i]) : c;
    seen[tag] = (seen[tag] ?? 0) + 1;
    if (tag === "@") while (b[++i] & 0x80);
  }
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
    const exe = build(`random${seed}${paused ? "p" : ""}${skip}`, randomProgram(seed));
    const rec = join(tmp, `random${seed}${paused ? "p" : ""}${skip}.rec`);
    const env = skip === "" ? {} : { ICHOR_ORDER_SKIP: skip };
    const first = await run(exe, { ...env, ...pauses(paused, seed * 10), ICHOR_RECORD: rec });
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

async function cutRecordings(programs, firstSeed) {
  let cuts = 0;
  for (let k = 0, seed = firstSeed; k < programs; seed++) {
    const exe = build(`cut${seed}`, randomProgram(seed));
    const rec = join(tmp, `cut${seed}.rec`);
    const first = await run(exe, { ICHOR_RECORD: rec });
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
  for (const [name, source] of Object.entries(MEASURED)) {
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
  await rareFailure(number("--replays", 100));
  for (const paused of [false, true]) {
    const { total, endings, wrong } = await randomPrograms(programs, seed, { paused });
    console.log(`random programs${paused ? " with pauses" : ""}: ${programs}, not replayed exactly: ${wrong}; events ${JSON.stringify(total)}; exit statuses ${JSON.stringify(endings)}`);
  }
  await cutRecordings(3, seed);
  // `t` is not left out: without it a replay does not know its tasks
  const enough = 30; // with fewer, a kind of event may go unnoticed
  for (const skip of ["s", "r", "y", "c", "o"]) {
    const { wrong } = await randomPrograms(enough, seed, { paused: true, skip });
    console.log(`left out \`${skip}\`: ${wrong} of ${enough} programs noticed`);
    if (wrong === 0) fail(`nothing notices a recording without \`${skip}\``);
  }
}
console.log(failures === 0 ? "ok" : `${failures} failures`);
process.exitCode = failures === 0 ? 0 : 1;
