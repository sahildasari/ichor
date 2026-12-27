#!/usr/bin/env node
// Replays programs with `--trace` and compares with the run that was recorded:
//   node tests/step.mjs [--asan | --tsan] [--measure] [path-substring-filter ...]
//
// Test 1 of design/step-back.md: every program of tests/run/, tests/panic/ (and the same under spec/ and found/) and
// examples/ is recorded and replayed by the build that counts steps. Standard output, standard error
// before the trace, and the exit status must be the same. Test 2: also when all variables are read on the way (with --asan
// that finds a variable whose memory is gone). Test 3: what steps show for variables is what `dbg` prints there. Test 4: `last` finds the
// step that a search through the variables of all steps finds. In a program with tasks 3 and 4 are done in the steps of up to 6
// tasks, and all that is said must be the same in a second replay. `--tsan`: only tests 1 and 2, for programs with tasks.
// `--measure` times programs of bench/ instead.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

const argv = process.argv.slice(2);
const tsan = argv.includes("--tsan");
if (argv.includes("--asan")) process.env.ICHOR_SANITIZE = "1";
if (tsan) process.env.ICHOR_SANITIZE = "thread";
process.env.ICHOR_STRICT_C = "1";
const filters = argv.filter((a) => !a.startsWith("-"));
const { ROOT, buildExecutable, checkFile, generateC } = await import("../src/driver.ts");
const { usesTasks } = await import("../src/emit_task.ts");

const tmp = mkdtempSync(join(tmpdir(), "ichor-step-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
let failures = 0;
const fail = (what) => (failures++, console.log(`FAIL ${what}`));

function start(command, args, env = {}, { input = null, interrupt = 0, limit = 120_000 } = {}) {
  return new Promise((done) => {
    if (tsan && command !== process.execPath) [command, args] = ["setarch", ["-R", command, ...args]];
    // threads that still run when the program ends early are no leak
    const p = spawn(command, args, { cwd: ROOT, env: { ...process.env, ICHOR_RECORD: "", ICHOR_REPLAY: "", TSAN_OPTIONS: "exitcode=97:halt_on_error=1:report_thread_leaks=0", ASAN_OPTIONS: "exitcode=97:detect_leaks=1", ...env }, stdio: [input === null ? "ignore" : "pipe", "pipe", "pipe", "pipe"] });
    p.stdin?.on("error", () => {}).end(input);
    let out = "", err = "", said = "";
    const timer = setTimeout(() => p.kill("SIGKILL"), limit);
    if (interrupt > 0) setTimeout(() => p.kill("SIGINT"), interrupt);
    p.stdout.setEncoding("latin1").on("data", (d) => (out += d));
    p.stderr.setEncoding("latin1").on("data", (d) => (err.length < 1 << 26 ? (err += d) : p.kill("SIGKILL"))); // `dbg` in a long loop
    p.stdio[3].setEncoding("latin1").on("data", (d) => (said += d));
    p.on("close", (status, signal) => (clearTimeout(timer), done({ status: status ?? signal, out, err, said })));
  });
}

/** Has the compiler `pid` started the program? */
function running(pid) {
  const r = spawnSync("ps", ["-o", "comm=", "--ppid", String(pid)], { encoding: "utf8" });
  return r.stdout.split("\n").some((c) => c.startsWith("prog-"));
}

let withTasks = false; // whether the program that was built last has any
function build(path, trace, release = false) {
  const checked = checkFile(path, "run");
  if (checked.program === null || checked.diags.hasErrors()) throw new Error(`${path} does not compile`);
  withTasks = usesTasks(checked.program);
  return buildExecutable(generateC(checked.program, "program", true, trace), { release, recordable: true, trace });
}

/** Standard error without the trace, and whether there was one. */
function split(err) {
  const at = err.search(/(?<=^|\n)(other tasks(, at their last recorded event)?:\n( .*\n)+)?trace( of task \d+(, started in .*)?)?:\n/);
  return at < 0 ? [err, false] : [err.slice(0, at), true];
}

async function one(path) {
  const plain = build(path, false);
  const tasks = withTasks;
  if (tsan && !tasks) return "left out";
  const stepping = build(path, true);
  const rec = join(tmp, "r.rec");
  const was = await start(plain, [], { ICHOR_RECORD: rec }, { input: "one\n\nthree\n" });
  const trace = () => start(stepping, [], { ICHOR_REPLAY: rec, ICHOR_TRACE: "200" });
  const now = await trace();
  const [err, traced] = split(now.err);
  const same = was.status === now.status && was.out === now.out && was.err === err && traced;
  // the same again, reading all variables of all frames at the first 2000 steps and then at more and more distant ones
  const read = same ? await start(stepping, [], { ICHOR_REPLAY: rec, ICHOR_STEP: "check" }) : now;
  if (same && was.status === read.status && was.out === read.out && was.err === read.err) {
    const again = tasks ? await trace() : now;
    if (again.err !== now.err || again.out !== now.out) return `another trace the second time:\n${now.err}\n${again.err}`;
    if (tsan) return "same";
    const of = await tasksOf(stepping, rec);
    if (tasks) {
      for (let i = 0; i < 2; i++) if (JSON.stringify(await tasksOf(stepping, rec)) !== JSON.stringify(of)) return `other steps the second time: ${JSON.stringify(of)}`;
      const said = await stops(stepping, rec, of, was.out);
      if (said !== "same") return said;
    }
    const some = of.length <= 6 ? of : [...of.slice(0, 3), ...of.slice(-3)];
    for (const [task, steps] of some) {
      const said = await lasts(path, stepping, rec, task, steps);
      if (said !== "same") return said;
    }
    const said = argv.includes("--asan") ? "same" : await values(path, stepping, rec, of);
    return said === "same" && tasks ? "tasks" : said;
  }
  const brief = (r) => `status ${r.status}\n    out ${JSON.stringify(r.out.slice(-200))}\n    err ${JSON.stringify(r.err.slice(-500))}`;
  return `different\n  recorded: ${brief(was)}\n  ${same ? "read" : "traced"}:   ${brief(read)}`;
}

/** The tasks that have steps which are certain to happen: `[number, steps]`. */
async function tasksOf(stepping, rec) {
  const { said } = await start(stepping, [], { ICHOR_REPLAY: rec, ICHOR_STEP: "end" });
  return said.split("\n").slice(1, -1).map((l) => l.split(" ", 2).map(Number)).filter(([, steps]) => steps > 0);
}

/** In every task the last step can be reached, and what is shown there and has been printed is the same each time. */
async function stops(stepping, rec, of, all) {
  for (const [task, steps] of of.slice(0, 12)) {
    for (const what of [`show ${task} ${steps} 0`, `output ${task} ${1 + (steps >> 1)} 0`]) {
      const [a, b] = [await start(stepping, [], { ICHOR_REPLAY: rec, ICHOR_STEP: what }), await start(stepping, [], { ICHOR_REPLAY: rec, ICHOR_STEP: what })];
      const output = what.startsWith("output");
      if (a.said !== b.said || (output ? a.out !== b.out || !all.startsWith(a.out) : !a.said.startsWith(`stop ${steps} `))) return `${what}: ${JSON.stringify([a, b])}`;
    }
  }
  return "same";
}

// what ICHOR_STEP=dump says: for each step its line, and the variables of the innermost function as text
function parseDump(text, path) {
  const steps = [];
  for (const l of text.split("\n")) {
    const head = /^step \d+ (.*):(\d+)$/.exec(l);
    if (head !== null) steps.push({ line: head[1] === path ? Number(head[2]) : 0, vars: new Map() });
    else if (l.startsWith("  ")) steps.at(-1).vars.set(...l.slice(2).split(/ = (.*)/s, 2));
  }
  return steps;
}

// a value as `Show` writes it: texts and characters without quotes and escapes
const plain = (v) =>
  v.replace(/"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)+)'/g, (_, a, b) =>
    (a ?? b).replace(/\\(?:u\{([0-9a-f]+)\}|x([0-9a-f]{2})|(.))/g, (_m, u, x, c) => (c === undefined ? Buffer.from(String.fromCodePoint(parseInt(u ?? x, 16))).toString("latin1") : ({ n: "\n", t: "\t", r: "\r", 0: "\0" }[c] ?? c))));

// what ICHOR_STEP=all says: for each step its functions, the innermost first
function parseAll(text) {
  const steps = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (/^step \d/.test(lines[i])) steps.push([]);
    const head = /^frame (\d+) (\d+) (\d+)$/.exec(lines[i]);
    if (head === null) continue;
    const f = { key: `${head[1]} ${head[2]}`, step: Number(head[3]), vars: new Map() };
    for (const v of lines[++i].split(" ").filter((x) => x !== "")) {
      const [name, slot] = v.split(":");
      f.vars.set(slot, { name, value: lines[++i].split(/ = (.*)/s, 2)[1] });
    }
    steps.at(-1).push(f);
  }
  return steps;
}

/** Test 4: `last` against a search through what all variables are at every step, as text. */
async function lasts(path, stepping, rec, task, certain) {
  const N = Math.min(600, certain);
  const steps = parseAll((await start(stepping, [], { ICHOR_REPLAY: rec, ICHOR_STEP: `all ${task} ${N}` })).said);
  let seed = [...path].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 11);
  const random = (n) => ((seed = (seed * 1103515245 + 12345) >>> 0) >>> 8) % n;
  let compared = 0;
  for (let tries = 0; tries < 24 && compared < 8 && steps.length > 1; tries++) {
    const n = 1 + random(steps.length);
    const frames = steps[n - 1];
    const f = frames[random(frames.length)];
    const all = [...f.vars].filter(([, v]) => !/<(in use|function|channel|hasher)/.test(v.value) && v.name !== "");
    if (all.length === 0) continue;
    const [slot, { name, value: end }] = all[random(all.length)];
    let was, value; // before the last change and since
    let may = [0];
    for (let i = 0; i < n; i++) {
      const g = steps[i].find((x) => x.key === f.key);
      if (g === undefined) continue;
      const v = g.vars.get(slot);
      if (v !== undefined && v.value.includes("<in use>")) continue;
      const now = v === undefined ? "" : v.value;
      if (now === value) continue;
      // the step before did it, or one of those that had called functions, after such a call
      if (value !== undefined) may = [i, ...steps[i - 1].slice(1).map((x) => x.step)];
      [was, value] = [value, now];
    }
    const want = may[0] === 0 ? null : end === "<moved>" ? "moved" : was === "" || was === "<moved>" ? "got" : "changed";
    // both ways: with a comparison at every step of the function, and starting shortly before
    for (const from of [0, n - 40].filter((x, i) => i === 0 || (x > Number(f.key.split(" ")[1]) && may.every((s) => s === 0 || s >= x)))) {
      const r = await start(stepping, [], { ICHOR_REPLAY: rec, ICHOR_STEP: `last ${task} ${n} 0 ${f.key} ${from} ${slot}`, ICHOR_PLACE: name });
      const got = /^last (\d+) (\w+)\n/.exec(r.said);
      if (got === null || !may.includes(Number(got[1])) || (want !== null && got[2] !== want)) return `last ${name} in task ${task} at step ${n}, frame ${f.key}, from ${from}: ${JSON.stringify(r.said + r.err.slice(-1500))}, not one of ${may} ${want}`;
    }
    compared++;
  }
  parentPort.postMessage(["last", compared]);
  return "same";
}

/** Test 3: `dbg(x)` in some places of the program prints what the step there shows for `x`. */
async function values(path, stepping, rec, of) {
  const text = readFileSync(path, "utf8");
  if (/impl Show for/.test(text)) return "same"; // steps show the fields, not what the program makes of them
  const N = 1000;
  // the first steps of each task
  const dump = async (exe, rec, of, path) => {
    const all = [];
    for (const [task, steps] of of.slice(0, 12)) all.push(...parseDump((await start(exe, [], { ICHOR_REPLAY: rec, ICHOR_STEP: `dump ${task} ${Math.min(N, steps)}` })).said, path));
    return all;
  };
  const places = new Map();
  for (const s of await dump(stepping, rec, of, path)) {
    for (const [x, v] of s.vars) if (s.line > 0 && v !== "<moved>") places.set(`${s.line} ${x}`, [s.line, x]);
  }
  // six of them, always the same ones for a program
  let seed = [...path].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
  const left = [...places.values()];
  const chosen = [];
  const lines = text.split("\n");
  const withDbg = (all) => lines.flatMap((l, i) => [...all.filter(([n]) => n === i + 1).map(([, x]) => `dbg(${x})`), l]).join("\n");
  const other = path.endsWith("/main.ic") ? join(dirname(path), "step_test_main.ic") : join(tmp, basename(path));
  try {
    for (let tries = 0; tries < 15 && left.length > 0 && chosen.length < 6; tries++) {
      seed = (seed * 1103515245 + 12345) >>> 0;
      const [place] = left.splice((seed >>> 8) % left.length, 1);
      writeFileSync(other, withDbg([...chosen, place]));
      const c = checkFile(other, "run"); // not where a value was moved, has no `Show`, or no statement can stand
      if (c.program !== null && !c.diags.hasErrors()) chosen.push(place);
    }
    if (chosen.length === 0) return "same";
    writeFileSync(other, withDbg(chosen));
    const exe = build(other, true);
    const again = `${rec}2`;
    const was = await start(exe, [], { ICHOR_RECORD: again }, { input: "one\n\nthree\n" });
    const tasks = withTasks;
    const steps = await dump(exe, again, await tasksOf(exe, again), other);
    let at = 0;
    let compared = 0;
    const source = readFileSync(other, "utf8").split("\n");
    for (const s of steps) {
      const x = /^dbg\((\w+)\)$/.exec(source[s.line - 1] ?? "")?.[1];
      if (x === undefined) continue;
      const want = `:${s.line}] ${x} = `;
      const value = plain(s.vars.get(x) ?? "nothing");
      if (tasks) {
        // what the tasks print is mixed: each line is for one step
        const from = was.err.indexOf(`${want}${value}\n`);
        if (from < 0) return `line ${s.line}, ${x}: no task printed ${JSON.stringify(value)}`;
        was.err = was.err.slice(0, from) + was.err.slice(from + want.length + value.length);
        compared++;
        continue;
      }
      const from = was.err.indexOf(want, at);
      if (from < 0) return `at line ${s.line} the program did not print ${x}`;
      at = from + want.length;
      if (!was.err.startsWith(`${value}\n`, at)) return `line ${s.line}, ${x}: the step shows ${JSON.stringify(value)}, the program ${JSON.stringify(was.err.slice(at, at + value.length + 40))}`;
      compared++;
    }
    parentPort.postMessage(["", compared]);
    return "same";
  } finally {
    rmSync(other, { force: true });
  }
}

function programs(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const path = join(dir, d.name);
    if (d.isFile()) return d.name.endsWith(".ic") ? [path] : [];
    return existsSync(join(path, "main.ic")) ? [join(path, "main.ic")] : programs(path);
  });
}

if (!isMainThread) {
  for (const path of workerData) parentPort.postMessage([path, await one(join(ROOT, path)).catch((e) => String(e.stack))]);
} else if (argv.includes("--part")) {
  // a process of its own, because compiling blocks; and a thread in it, for a stack as large as in src/main.ts
  const part = new Worker(import.meta.filename, { argv, workerData: filters, resourceLimits: { stackSizeMb: 256, maxOldGenerationSizeMb: 4096 } });
  part.on("message", (m) => console.log(JSON.stringify(m)));
} else if (argv.includes("--measure")) {
  const best = async (exe, env) => {
    let least = Infinity;
    for (let i = 0; i < 3; i++) {
      const t = performance.now();
      const r = await start(exe, [], env);
      if (r.status !== 0) throw new Error(`status ${r.status}: ${r.err}`);
      least = Math.min(least, performance.now() - t);
    }
    return (least / 1000).toFixed(2);
  };
  for (const name of filters.length > 0 ? filters : ["nbody", "fannkuch", "word_count", "int_map", "sorting", "binary_trees"]) {
    const path = join(ROOT, "bench", `${name}.ic`);
    const [plain, stepping] = [build(path, false), build(path, true)];
    const rec = join(tmp, `${name}.rec`);
    await start(plain, [], { ICHOR_RECORD: rec });
    const steps = /(\d+) {2}the program ends\n$/.exec((await start(stepping, [], { ICHOR_REPLAY: rec, ICHOR_TRACE: "200" })).err)?.[1];
    // `last` for each variable at the end, comparing at every step
    const end = (await start(stepping, [], { ICHOR_REPLAY: rec, ICHOR_STEP: `show 0 ${steps} 0` })).said.split("\n");
    const [, , , depth, born] = end[0].split(" ");
    const lasts = [];
    for (const v of end[1].split(" ")) {
      const [x, slot] = v.split(":");
      const t = performance.now();
      const r = await start(stepping, [], { ICHOR_REPLAY: rec, ICHOR_STEP: `last 0 ${steps} 0 ${depth} ${born} 0 ${slot}`, ICHOR_PLACE: x }, { limit: 30_000 });
      lasts.push(`${x} ${r.said === "" ? "over 30" : ((performance.now() - t) / 1000).toFixed(2)}`);
    }
    console.log(`${name.padEnd(14)} ichor run ${await best(plain, {})}  --trace ${await best(stepping, { ICHOR_REPLAY: rec, ICHOR_TRACE: "200" })}  steps ${steps}  last ${lasts.join(", ")}`);
  }
} else {
  const areas = ["run", "panic"].flatMap((k) => [`tests/${k}`, `tests/spec/${k}`, `tests/found/${k}`]);
  const all = [...areas, "examples"].flatMap((d) => programs(join(ROOT, d))).map((p) => relative(ROOT, p));
  const chosen = all.filter((p) => filters.length === 0 || filters.some((f) => p.includes(f)));
  const count = { same: 0, tasks: 0, "left out": 0 };
  const seen = new Set();
  let compared = 0;
  let searched = 0;
  const PARTS = 4;
  await Promise.all(Array.from({ length: PARTS }, async (_, k) => {
    const mine = chosen.filter((_p, i) => i % PARTS === k);
    if (mine.length === 0) return;
    const r = await start(process.execPath, [import.meta.filename, "--part", ...argv.filter((a) => a === "--asan" || a === "--tsan"), ...mine], {}, { limit: 1_800_000 });
    for (const line of r.out.split("\n").filter((l) => l !== "")) {
      const [path, said] = JSON.parse(line);
      if (path === "last") {
        searched += said;
        continue;
      }
      if (path === "") {
        compared += said;
        continue;
      }
      seen.add(path);
      if (said in count) count[said]++;
      else fail(`${path}: ${said}`);
    }
    for (const path of mine) if (!seen.has(path)) fail(`${path}: no result. ${r.err}`);
  }));

  if (filters.length === 0 && !tsan) {
    // a program that hangs: Ctrl-C shows where it is, also in a loop that the C compiler could keep in registers
    const path = join(tmp, "hangs.ic");
    writeFileSync(path, "fn spin(n: u64) -> u64 {\n    var k = n\n    while k > 0 {\n        k = k ^ 2\n    }\n    k\n}\n\nfn main() {\n    println(\"{spin(1)}\")\n}\n");
    const rec = join(tmp, "hangs.rec");
    await start(build(path, false), [], { ICHOR_RECORD: rec }, { interrupt: 300 });
    const r = await start(build(path, true), [], { ICHOR_REPLAY: rec, ICHOR_TRACE: "200" }, { interrupt: 300 });
    const said = /^trace:\n {5}1 {2}main\n {5}2 {4}spin \(.*hangs\.ic:10\)\n *(\d+) {2}interrupted, at .*hangs\.ic:[34]\n$/.exec(r.err);
    if (r.status !== "SIGINT" || said === null || Number(said[1]) < 1_000_000) fail(`hangs: status ${r.status}, ${r.err}`);
    else count.same++;

    // and --step stops there too: the first Ctrl-C is for the program, the one at the prompt ends the session
    const interrupted = async (path, rec, commands, { early, late }) => {
      const p = spawn(process.execPath, [join(ROOT, "src/main.ts"), "replay", path, rec, "--step"], { cwd: tmp, stdio: ["pipe", "pipe", "pipe"], detached: true });
      let out = "";
      let prompts = 0;
      const interrupt = () => process.kill(-p.pid, "SIGINT"); // all of its process group, as a terminal does
      const status = await new Promise((done) => {
        const timer = setTimeout(() => process.kill(-p.pid, "SIGKILL"), 20_000);
        const waiting = early ? setInterval(() => out === "" && running(p.pid) && interrupt(), 300) : null;
        p.stdout.setEncoding("utf8").on("data", (d) => {
          out += d;
          for (; out.split("\n> ").length - 1 > prompts; prompts++) {
            if (prompts >= commands.length) interrupt();
            else p.stdin.write(`${commands[prompts]}\n`);
            if (prompts < commands.length && late) setTimeout(interrupt, 1000);
          }
        });
        p.on("close", (_code, signal) => (clearTimeout(timer), clearInterval(waiting), done(signal)));
      });
      return { status, out };
    };
    const s = await interrupted(path, rec, ["show n"], { early: true, late: false });
    if (s.status !== "SIGINT" || !/^step \d{6,}, spin, called from main at .*hangs\.ic:10\n {3}[34] \|.*\n {2}k = \d+\n {2}n = 1\n> 1\n> /.test(s.out)) fail(`hangs with --step: status ${s.status}, ${s.out}`);
    else count.same++;

    // Ctrl-C with tasks: the one that runs answers, whichever thread the signal went to
    const two = join(tmp, "two.ic");
    writeFileSync(two, "fn spin(n: u64) -> u64 {\n    var k = n\n    while k > 0 { k = k ^ 2 }\n    k\n}\n\nfn main() {\n    let none: Channel<u64> = Channel.new(0)\n    group {\n        spawn println(none.recv() else 0)\n        spawn println(spin(1))\n    }\n}\n");
    await start(build(two, false), [], { ICHOR_RECORD: rec }, { interrupt: 500 });
    const t = await start(build(two, true), [], { ICHOR_REPLAY: rec, ICHOR_TRACE: "200" }, { interrupt: 500 });
    if (t.status !== "SIGINT" || !/^other tasks, at their last recorded event:\n {2}main: step 3, main \(.*two\.ic:11\)\n {2}task 1: no event since its start in main \(.*two\.ic:10\)\ntrace of task 2, started in main \(.*two\.ic:11\):\n {5}1 {2}task in main\n {5}2 {4}spin \(.*two\.ic:11\)\n *\d+ {2}interrupted, at .*two\.ic:3\n$/.test(t.err)) fail(`two tasks: status ${t.status}, ${t.err}`);
    else count.same++;
    const u = await interrupted(two, rec, ["task 0"], { early: true, late: false });
    if (u.status !== "SIGINT" || !/^task 2, step \d{6,}, spin, called from task in main at .*two\.ic:11\n[^]*\n> main, step 3, main\n {2}11 \|[^]*\n> $/.test(u.out)) fail(`two tasks with --step: status ${u.status}, ${u.out}`);
    else count.same++;

    // a recording that was cut because the program hung: all tasks wait, which is the same each time
    const lock = join(tmp, "lock.ic");
    writeFileSync(lock, "fn relay(from: Channel<i64>, to: Channel<i64>) {\n    let first = from.recv() else 0\n    to.send(first + 1) else {}\n}\n\nfn main() {\n    let a: Channel<i64> = Channel.new(0)\n    let b: Channel<i64> = Channel.new(0)\n    group {\n        spawn relay(a, b)\n        spawn relay(b, a)\n    }\n}\n");
    await start(build(lock, false), [], { ICHOR_RECORD: rec }, { interrupt: 500 });
    const w = await start(build(lock, true), [], { ICHOR_REPLAY: rec, ICHOR_TRACE: "200" });
    if (w.status !== 71 || !/\nother tasks:\n {2}task 1: step 2, relay \(.*lock\.ic:2\)\n {2}task 2: step 2, relay \(.*lock\.ic:2\)\ntrace:\n {5}1 {2}main\n {5}5 {2}the replay stops\n$/.test(w.err)) fail(`all wait: status ${w.status}, ${w.err}`);
    else count.same++;

    // `last` compares a long list at millions of steps: Ctrl-C ends that command and not the session
    const slow = join(tmp, "slow.ic");
    writeFileSync(slow, "fn main() {\n    let xs = (0..300_000).collect()\n    var n = 0\n    while n < 3_000_000 { n += 1 }\n    println(xs.len())\n}\n");
    await start(build(slow, false), [], { ICHOR_RECORD: rec });
    const l = await interrupted(slow, rec, ["last xs"], { early: false, late: true });
    if (l.status !== "SIGINT" || !/\n> interrupted\n> $/.test(l.out)) fail(`last xs, interrupted: status ${l.status}, ${l.out}`);
    else count.same++;
  }
  console.log(`step: ${tsan ? count.same : count.same + count.tasks} the same with --trace${tsan ? "" : ` (${count.tasks} with tasks)`}, ${failures} not${argv.includes("--asan") || tsan ? "" : `, ${compared} values compared, ${searched} changes found by last`}`);
}
process.exitCode = failures > 0 ? 1 : 0;
