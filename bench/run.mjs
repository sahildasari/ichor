#!/usr/bin/env node
// Benchmark driver:  node bench/run.mjs [name-substring] [--runs N]
//
// For every bench/NAME.c with a sibling NAME.ic:
//   1. builds the C version with `gcc -std=c11 -O3` and the Ichor version with
//      `ichor build --release` (which itself compiles the generated C with -O3 and link-time optimisation);
//   2. runs each once and checks the output: C against bench/expected/NAME.out, and Ichor
//      against the same file, so both must print the identical checksum;
//   3. times each executable (wall clock, best of N runs, default 5);
//   4. prints a markdown table of times and the Ichor/C ratio.
//
// An Ichor benchmark that does not compile yet, crashes, or prints something else is
// reported in the table and skipped; that does not fail the run. A C version that fails
// to build or disagrees with its expected output does (exit status 1).
//
// Executables go in a fresh directory under the OS temp dir, removed on exit.
// The timings include process start-up. Nothing is written to the repository.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const benchDir = dirname(fileURLToPath(import.meta.url));
const ichor = join(benchDir, "..", "bin", "ichor");

let filter = "";
let runs = 5;
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--runs") {
    runs = Number(argv[++i]);
    if (!Number.isInteger(runs) || runs < 1) {
      console.error("--runs needs a positive integer");
      process.exit(2);
    }
  } else if (argv[i] === "-h" || argv[i] === "--help") {
    console.log("usage: node bench/run.mjs [name-substring] [--runs N]");
    process.exit(0);
  } else {
    filter = argv[i];
  }
}

const names = readdirSync(benchDir)
  .filter((f) => f.endsWith(".c"))
  .map((f) => f.slice(0, -2))
  .filter((n) => existsSync(join(benchDir, `${n}.ic`)) && n.includes(filter))
  .sort();

if (names.length === 0) {
  console.error(`no benchmark matches "${filter}"`);
  process.exit(2);
}

const outDir = mkdtempSync(join(tmpdir(), "ichor-bench-"));
process.on("exit", () => rmSync(outDir, { recursive: true, force: true }));
process.on("SIGINT", () => process.exit(130));

// Runs a command; returns { ok, stdout, detail } where detail is a one-line reason on failure.
function run(cmd, args, timeoutMs) {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: timeoutMs, maxBuffer: 1 << 26 });
  if (r.error) return { ok: false, stdout: "", detail: r.error.code ?? String(r.error) };
  if (r.status !== 0) {
    const text = (r.stderr || r.stdout || "").trim().split("\n")[0] ?? "";
    const how = r.signal ? `killed by ${r.signal}` : `exit status ${r.status}`;
    return { ok: false, stdout: r.stdout ?? "", detail: text ? `${how}: ${text}` : how };
  }
  return { ok: true, stdout: r.stdout, detail: "" };
}

// Best wall-clock time in milliseconds over `runs` runs, or null if a run fails.
function bestOf(exe) {
  let best = Infinity;
  for (let i = 0; i < runs; i++) {
    const t0 = process.hrtime.bigint();
    const r = spawnSync(exe, [], { stdio: "ignore", timeout: 600_000 });
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    if (r.error || r.status !== 0) return null;
    if (ms < best) best = ms;
  }
  return best;
}

const cell = (s) => String(s).replaceAll("|", "\\|");
const ms = (t) => t.toFixed(1);

const rows = [];
let cFailed = false;

for (const name of names) {
  const row = { name, c: null, ic: null, note: "" };
  rows.push(row);
  process.stderr.write(`${name} ...\n`);

  const expectedPath = join(benchDir, "expected", `${name}.out`);
  const expected = existsSync(expectedPath) ? readFileSync(expectedPath, "utf8") : null;

  // ---- C reference
  const cExe = join(outDir, `${name}.c.bin`);
  const cBuild = run("gcc", ["-std=c11", "-O3", join(benchDir, `${name}.c`), "-o", cExe, "-lm"], 300_000);
  if (!cBuild.ok) {
    row.note = `C build failed (${cBuild.detail})`;
    cFailed = true;
    continue;
  }
  const cRun = run(cExe, [], 600_000);
  if (!cRun.ok) {
    row.note = `C run failed (${cRun.detail})`;
    cFailed = true;
    continue;
  }
  if (expected === null) {
    row.note = `missing bench/expected/${name}.out`;
    cFailed = true;
    continue;
  }
  if (cRun.stdout !== expected) {
    row.note = "C output differs from the expected file";
    cFailed = true;
    continue;
  }
  row.c = bestOf(cExe);

  // ---- Ichor
  const icExe = join(outDir, `${name}.ic.bin`);
  const icBuild = run(ichor, ["build", join(benchDir, `${name}.ic`), "-o", icExe, "--release"], 300_000);
  if (!icBuild.ok || !existsSync(icExe)) {
    row.note = `skipped: Ichor build failed (${icBuild.detail || "no executable produced"})`;
    continue;
  }
  const icRun = run(icExe, [], 600_000);
  if (!icRun.ok) {
    row.note = `skipped: Ichor run failed (${icRun.detail})`;
    continue;
  }
  if (icRun.stdout !== expected) {
    row.note = "skipped: Ichor output differs from the C output";
    continue;
  }
  row.ic = bestOf(icExe);
  if (row.ic === null) row.note = "skipped: Ichor run failed while timing";
}

console.log(`Wall-clock time, best of ${runs} run${runs === 1 ? "" : "s"}, process start-up included.`);
console.log("C: `gcc -std=c11 -O3`. Ichor: `ichor build --release`.");
console.log("");
console.log("| benchmark | C (ms) | Ichor (ms) | Ichor / C | note |");
console.log("|---|---:|---:|---:|---|");
for (const r of rows) {
  const c = r.c === null ? "-" : ms(r.c);
  const ic = r.ic === null ? "-" : ms(r.ic);
  const ratio = r.c !== null && r.ic !== null && r.c > 0 ? (r.ic / r.c).toFixed(2) : "-";
  console.log(`| ${r.name} | ${c} | ${ic} | ${ratio} | ${cell(r.note || "outputs match")} |`);
}

process.exit(cFailed ? 1 : 0);
