#!/usr/bin/env node
// Replays programs with `--trace` and compares with the run that was recorded:
//   node tests/step.mjs [--asan] [--measure] [path-substring-filter ...]
//
// Test 1 of design/step-back.md: every program of tests/run/, tests/panic/ (and the same under spec/ and found/) and
// examples/ without tasks is recorded and replayed by the build that counts steps. Standard output, standard error
// before the trace, and the exit status must be the same. `--measure` times programs of bench/ instead.

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

const argv = process.argv.slice(2);
if (argv.includes("--asan")) process.env.ICHOR_SANITIZE = "1";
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
    const p = spawn(command, args, { cwd: ROOT, env: { ...process.env, ICHOR_RECORD: "", ICHOR_REPLAY: "", ASAN_OPTIONS: "exitcode=97:detect_leaks=1", ...env }, stdio: [input === null ? "ignore" : "pipe", "pipe", "pipe"] });
    p.stdin?.on("error", () => {}).end(input);
    let out = "", err = "";
    const timer = setTimeout(() => p.kill("SIGKILL"), limit);
    if (interrupt > 0) setTimeout(() => p.kill("SIGINT"), interrupt);
    p.stdout.setEncoding("latin1").on("data", (d) => (out += d));
    p.stderr.setEncoding("latin1").on("data", (d) => (err += d));
    p.on("close", (status, signal) => (clearTimeout(timer), done({ status: status ?? signal, out, err })));
  });
}

function build(path, trace, release = false) {
  const checked = checkFile(path, "run");
  if (checked.program === null || checked.diags.hasErrors()) throw new Error(`${path} does not compile`);
  if (usesTasks(checked.program)) return null;
  return buildExecutable(generateC(checked.program, "program", true, trace), { release, recordable: true, trace });
}

const before = (err) => (err.startsWith("trace:\n") ? "" : err.split("\ntrace:\n")[0] + (err.includes("\ntrace:\n") ? "\n" : ""));

async function one(path) {
  const plain = build(path, false);
  if (plain === null) return "tasks";
  const stepping = build(path, true);
  const rec = join(tmp, "r.rec");
  const was = await start(plain, [], { ICHOR_RECORD: rec }, { input: "one\n\nthree\n" });
  const now = await start(stepping, [], { ICHOR_REPLAY: rec, ICHOR_TRACE: "200" });
  if (was.status === now.status && was.out === now.out && was.err === before(now.err) && /(^|\n)trace:\n/.test(now.err)) return "same";
  const brief = (r) => `status ${r.status}\n    out ${JSON.stringify(r.out.slice(-200))}\n    err ${JSON.stringify(r.err.slice(-500))}`;
  return `different\n  recorded: ${brief(was)}\n  traced:   ${brief(now)}`;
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
    console.log(`${name.padEnd(14)} ichor run ${await best(plain, {})}  --trace ${await best(stepping, { ICHOR_REPLAY: rec, ICHOR_TRACE: "200" })}  steps ${steps}`);
  }
} else {
  const areas = ["run", "panic"].flatMap((k) => [`tests/${k}`, `tests/spec/${k}`, `tests/found/${k}`]);
  const all = [...areas, "examples"].flatMap((d) => programs(join(ROOT, d))).map((p) => relative(ROOT, p));
  const chosen = all.filter((p) => filters.length === 0 || filters.some((f) => p.includes(f)));
  const count = { same: 0, tasks: 0 };
  const seen = new Set();
  const PARTS = 4;
  await Promise.all(Array.from({ length: PARTS }, async (_, k) => {
    const mine = chosen.filter((_p, i) => i % PARTS === k);
    if (mine.length === 0) return;
    const r = await start(process.execPath, [import.meta.filename, "--part", ...(argv.includes("--asan") ? ["--asan"] : []), ...mine], {}, { limit: 1_800_000 });
    for (const line of r.out.split("\n").filter((l) => l !== "")) {
      const [path, said] = JSON.parse(line);
      seen.add(path);
      if (said in count) count[said]++;
      else fail(`${path}: ${said}`);
    }
    for (const path of mine) if (!seen.has(path)) fail(`${path}: no result. ${r.err}`);
  }));

  if (filters.length === 0) {
    // a program that hangs: Ctrl-C shows where it is, also in a loop that the C compiler could keep in registers
    const path = join(tmp, "hangs.ic");
    writeFileSync(path, "fn spin(n: u64) -> u64 {\n    var k = n\n    while k > 0 {\n        k = k ^ 2\n    }\n    k\n}\n\nfn main() {\n    println(\"{spin(1)}\")\n}\n");
    const rec = join(tmp, "hangs.rec");
    await start(build(path, false), [], { ICHOR_RECORD: rec }, { interrupt: 300 });
    const r = await start(build(path, true), [], { ICHOR_REPLAY: rec, ICHOR_TRACE: "200" }, { interrupt: 300 });
    const said = /^trace:\n {5}1 {2}main\n {5}2 {4}spin \(.*hangs\.ic:10\)\n *(\d+) {2}interrupted, at .*hangs\.ic:[34]\n$/.exec(r.err);
    if (r.status !== "SIGINT" || said === null || Number(said[1]) < 1_000_000) fail(`hangs: status ${r.status}, ${r.err}`);
    else count.same++;
  }
  console.log(`step: ${count.same} the same with --trace, ${failures} not, ${count.tasks} with tasks left out`);
}
process.exitCode = failures > 0 ? 1 : 0;
