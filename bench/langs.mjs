#!/usr/bin/env node
// Times the benchmarks in every language installed on this machine.
//
//   node bench/langs.mjs [--only LANG,LANG] [--bench TEXT] [--runs N] [--budget SECONDS] [--json FILE] [--stations ROWS]
//
// Each program in bench/langs/ runs the same algorithm as bench/NAME.ic, with the containers
// its language provides and without vectorised libraries such as NumPy. The output of every run
// is compared with bench/expected/NAME.out; a program that prints anything else is not timed.
//
// The figure is the best wall-clock time, start-up included, of up to N runs (default 10). A slow program
// stops early once it has used its budget (default 20 s) and run at least twice (once with
// --quick), and the number of runs is reported. Languages that are not installed are skipped, and
// so are programs a language has no version of. RUSTC, GO and ZIG name compilers outside PATH.
//
// With --stations ROWS the runner also writes that many lines of `station;temperature` to a
// temporary file (14 bytes a line) and times bench/stations.ic and its counterparts on it, at most
// three runs each. It is reported by itself and is not part of the average.
//
// Native programs are built for the baseline x86-64 processor in every language. Zig is built with
// ReleaseFast, which removes its overflow and bounds checks; Rust's release mode keeps bounds
// checks and drops overflow checks; Go keeps bounds checks and wraps; Ichor keeps both.

import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = dirname(fileURLToPath(import.meta.url));
const src = join(dir, "langs");
const opt = { only: "", bench: "", runs: 10, budget: 20, json: "", quick: false, stations: 0 };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const k = argv[i].replace(/^--/, "");
  if (k === "quick") opt.quick = true;
  else if (k in opt && i + 1 < argv.length) opt[k] = typeof opt[k] === "number" ? Number(argv[++i]) : argv[++i];
  else {
    console.error("usage: node bench/langs.mjs [--only LANG,LANG] [--bench TEXT] [--runs N] [--budget S] [--json FILE] [--stations ROWS] [--quick]");
    process.exit(2);
  }
}

const out = mkdtempSync(join(tmpdir(), "ichor-langs-"));
process.on("exit", () => rmSync(out, { recursive: true, force: true }));
process.on("SIGINT", () => process.exit(130));

const exe = (id, b) => join(out, `${b}.${id}`);
const RUSTC = process.env.RUSTC ?? "rustc", GO = process.env.GO ?? "go", ZIG = process.env.ZIG ?? "zig";
const native = (id, file, cmd) => ({
  file,
  build: (b) => cmd(file(b), exe(id, b)),
  run: (b) => [exe(id, b)],
});
const script = (ext, ...cmd) => ({ file: (b) => join(src, `${b}.${ext}`), run: (b) => [...cmd, join(src, `${b}.${ext}`)] });
const line = (cmd, args = ["--version"]) => {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  return r.error || r.status !== 0 ? null : (r.stdout || r.stderr).trim().split("\n").find((l) => l.trim()) ?? "";
};

// id, shown name, version probe, how to build and run, what the flags were
const LANGS = [
  { id: "c", name: "C", version: () => line("gcc"), flags: "gcc -std=c11 -O3",
    ...native("c", (b) => join(dir, `${b}.c`), (f, o) => ["gcc", "-std=c11", "-O3", f, "-o", o, "-lm"]) },
  { id: "cpp", name: "C++", version: () => line("g++"), flags: "g++ -std=c++20 -O3",
    ...native("cpp", (b) => join(src, `${b}.cpp`), (f, o) => ["g++", "-std=c++20", "-O3", f, "-o", o]) },
  { id: "ichor", name: "Ichor", version: () => line(join(dir, "..", "bin", "ichor")), flags: "ichor build --release",
    ...native("ichor", (b) => join(dir, `${b}.ic`), (f, o) => [join(dir, "..", "bin", "ichor"), "build", f, "-o", o, "--release"]) },
  { id: "rust", name: "Rust", version: () => line(RUSTC), flags: "rustc -C opt-level=3 -C lto=fat -C codegen-units=1 -C panic=abort",
    ...native("rust", (b) => join(src, `${b}.rs`), (f, o) => [RUSTC, "--edition", "2024", "-C", "opt-level=3", "-C", "lto=fat", "-C", "codegen-units=1", "-C", "panic=abort", f, "-o", o]) },
  { id: "zig", name: "Zig", version: () => { const v = line(ZIG, ["version"]); return v && `Zig ${v}`; }, flags: "zig build-exe -O ReleaseFast -mcpu=baseline",
    ...native("zig", (b) => join(src, `${b}.zig`), (f, o) => [ZIG, "build-exe", f, "-O", "ReleaseFast", "-mcpu=baseline", "--cache-dir", join(out, "zig"), `-femit-bin=${o}`]) },
  { id: "go", name: "Go", version: () => line(GO, ["version"]), flags: "go build, default settings",
    ...native("go", (b) => join(src, `${b}.go`), (f, o) => [GO, "build", "-o", o, f]) },
  { id: "java", name: "Java", version: () => line("java"), flags: "java, default settings",
    file: (b) => join(src, `${b}.java`),
    build: (b) => ["java", "-m", "jdk.compiler/com.sun.tools.javac.Main", "-d", out, join(src, `${b}.java`)],
    run: (b) => ["java", "-cp", out, b] },
  { id: "js", name: "JavaScript", version: () => `Node ${line("node")}`, flags: "node, default settings", ...script("mjs", "node") },
  { id: "python", name: "Python", version: () => line("python3"), flags: "CPython, default settings", ...script("py", "python3") },
  { id: "ruby", name: "Ruby", version: () => line("ruby"), flags: "CRuby, default settings (no YJIT)", ...script("rb", "ruby") },
  { id: "perl", name: "Perl", version: () => line("perl", ["-e", 'print "perl $^V"']), flags: "perl, default settings", ...script("pl", "perl") },
];
const BENCHES = ["binary_trees", "fannkuch", "nbody", "sieve", "spectral_norm", "word_count", "sorting", "text", "int_map", "matmul"].filter((b) => b.includes(opt.bench));
const TIMED = opt.stations > 0 ? [...BENCHES, "stations"] : BENCHES;

const only = opt.only ? opt.only.split(",") : null;
const langs = [];
for (const l of LANGS) {
  if (only && !only.includes(l.id)) continue;
  const v = l.version();
  if (v === null) console.error(`${l.name}: not installed, skipped`);
  else langs.push({ ...l, v });
}

const results = {};
let bad = 0;
const started = loadavg()[0];
for (const b of TIMED) {
  const rows = b === "stations" ? { data: join(out, "rows.txt"), answer: join(out, "rows.out") } : null;
  if (rows) {
    const gen = join(out, "stations_gen");
    for (const [cmd, ...args] of [["gcc", "-std=c11", "-O2", join(dir, "stations_gen.c"), "-o", gen], [gen, String(opt.stations), rows.data, rows.answer]]) {
      const g = spawnSync(cmd, args, { encoding: "utf8" });
      if (g.status !== 0) throw new Error(`could not write the input: ${g.stderr}`);
    }
  }
  const maxRuns = rows ? Math.min(opt.runs, 3) : opt.runs;
  const want = readFileSync(rows ? rows.answer : join(dir, "expected", `${b}.out`), "utf8");
  results[b] = {};
  // Build everything first, then take turns, so that drift hits every language alike.
  const live = [];
  for (const l of langs) {
    if (!existsSync(l.file(b))) continue;
    if (l.build) {
      const [cmd, ...args] = l.build(b);
      const r = spawnSync(cmd, args, { encoding: "utf8" });
      if (r.error || r.status !== 0) {
        console.error(`${b} ${l.name}: build failed\n${r.stderr}`);
        bad++;
        continue;
      }
    }
    live.push({ l, best: Infinity, runs: 0, spent: 0, done: false });
  }
  while (live.some((s) => !s.done)) {
    for (const s of live) {
      if (s.done) continue;
      const [cmd, ...args] = s.l.run(b);
      const input = rows ? openSync(rows.data, "r") : "ignore";
      const t0 = process.hrtime.bigint();
      const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 600_000, stdio: [input, "pipe", "pipe"] });
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      if (rows) closeSync(input);
      if (r.error || r.status !== 0 || r.stdout !== want) {
        console.error(`${b} ${s.l.name}: wrong output or failure\n${r.error ?? r.stderr}\n${r.stdout.slice(0, 300)}`);
        bad++;
        s.done = true;
        s.best = null;
        continue;
      }
      s.best = Math.min(s.best, ms);
      s.runs++;
      s.spent += ms / 1000;
      s.done = s.runs >= maxRuns || (s.spent >= opt.budget && s.runs >= (opt.quick ? 1 : 2));
    }
  }
  for (const s of live) if (s.best !== null) results[b][s.l.id] = { ms: Math.round(s.best * 10) / 10, runs: s.runs };
  console.error(`${b}: ${live.map((s) => `${s.l.id} ${s.best?.toFixed(0)}`).join("  ")}`);
}

// Geometric mean of time / time of Ichor, for languages with a version of every program.
const geo = (xs) => Math.exp(xs.reduce((a, x) => a + Math.log(x), 0) / xs.length);
const summary = {};
for (const l of langs) {
  const rs = BENCHES.map((b) => results[b][l.id] && results[b].ichor && results[b][l.id].ms / results[b].ichor.ms);
  summary[l.id] = rs.every(Boolean) ? Math.round(geo(rs) * 100) / 100 : null;
}
console.log(`Best wall-clock time in ms, start-up included. Load average ${started.toFixed(2)} at the start.\n`);
console.log(`| Program | ${langs.map((l) => l.name).join(" | ")} |`);
console.log(`|---|${langs.map(() => "---:|").join("")}`);
for (const b of BENCHES) console.log(`| ${b} | ${langs.map((l) => results[b][l.id]?.ms.toFixed(0) ?? "-").join(" | ")} |`);
console.log(`| *relative to Ichor, geometric mean* | ${langs.map((l) => summary[l.id]?.toFixed(2) ?? "-").join(" | ")} |`);
if (opt.stations > 0) console.log(`\nstations, ${opt.stations} lines, in seconds: ${langs.map((l) => `${l.name} ${results.stations[l.id] ? (results.stations[l.id].ms / 1000).toFixed(2) : "-"}`).join(", ")}`);
console.log("");
for (const l of langs) console.log(`- ${l.name}: ${l.v}; ${l.flags}`);
if (opt.json) {
  writeFileSync(opt.json, JSON.stringify({ date: new Date().toISOString().slice(0, 10), load: started, runs: opt.runs, budget_s: opt.budget, stations: opt.stations,
    languages: langs.map((l) => ({ id: l.id, name: l.name, version: l.v, flags: l.flags, times_ichor: summary[l.id] })), results }, null, 2) + "\n");
}
process.exit(bad ? 1 : 0);
