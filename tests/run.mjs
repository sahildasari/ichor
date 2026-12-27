#!/usr/bin/env node
// Ichor test driver.
//
//   node tests/run.mjs [options] [path-substring-filter ...]
//
// Test kinds (see CLAUDE.md). A test is `NAME.ic`, or a directory `NAME/` holding `main.ic`.
// The directive is the first line of the entry file.
//
//   tests/run/**     must compile and run with status 0; stdout must equal NAME.out (main.out)
//   tests/reject/**  `//! error: E0401` or `//! error: E0401 @LINE` : `ichor check` must fail
//                    with status 1 and report that code (at that line, if given; with a final
//                    `only`, as the only error)
//   tests/panic/**   `//! panic: <substring>` : must compile, exit with status 70 and print
//                    the substring on stderr
//                    `//! exit: 1 <substring>` in the same directory: an error escaping `main`
//                    (status 1, `error: ...` on stderr) instead of a panic
//   tests/itest/**   `//! tests: N passed, M failed` : the last line `ichor test` prints. With a
//                    NAME.out (main.out) the whole of stdout must equal it.
//   tests/parse/**   `ichor parse` must succeed; if NAME.ast exists its JSON must match
//
//   tests/cli/cases.mjs  the command line itself: options, exit statuses, unreadable files
//   tests/net/server.mjs the local server for the cases about `Net`
//   tests/lsp/cases.mjs  the language server: JSON-RPC over stdin/stdout (tests/lsp/client.mjs)
//
// The same five kinds are looked for under tests/spec/<kind>/ and tests/found/<kind>/.
//
// tests/known_failing/*.txt lists tests that are expected to fail for now: one repo-relative
// path per line, then ` # reason`. They are reported separately; a listed test that passes is
// reported as "unexpectedly passing" so its entry can be removed.
//
// Options:  -v  list every test     -j N  number of parallel jobs     --bless  write missing
// .out / .ast files from the actual output (review them before committing!)
//           --asan  build every program with `gcc -fsanitize=address,undefined` and fail a
//           test on any sanitizer report: invalid access, double free, undefined behaviour and
//           (for `run` tests, which end normally) any memory still allocated at exit. Only the
//           kinds that execute programs are run (run, panic, itest).
//           --tsan  the same with `gcc -fsanitize=thread`: fails a test on any data race.
//
// Summary line:  suite: P passed, F failed, K known-failing, U unexpectedly-passing
// Exit status 1 if F > 0.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, symlinkSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import cliCases from "./cli/cases.mjs";
import { startServer } from "./net/server.mjs";
import lspCases from "./lsp/cases.mjs";
import { runSession } from "./lsp/client.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MAIN = join(ROOT, "src", "main.ts");
const KINDS = ["run", "reject", "panic", "itest", "parse"];
const TIMEOUT_MS = 120_000;

// ------------------------------------------------------------------ options

let verbose = false;
let bless = false;
let asan = false;
let tsan = false;
let jobs = availableParallelism();
const filters = [];
{
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-v") verbose = true;
    else if (a === "--bless") bless = true;
    else if (a === "--asan") asan = true;
    else if (a === "--tsan") tsan = true;
    else if (a === "-j") jobs = Math.max(1, Number(argv[++i]) || 1);
    else if (a.startsWith("-")) {
      console.error(`unknown option ${a}`);
      process.exit(2);
    } else filters.push(a);
  }
}

// ------------------------------------------------------------------ discovery

/** @typedef {{ kind: string, path: string, entry: string, expectBase: string }} Test */

/** @param {string} dir @param {string} kind @param {Test[]} out */
function collect(dir, kind, out) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      const main = join(p, "main.ic");
      if (existsSync(main)) {
        out.push({ kind, path: relative(ROOT, p), entry: relative(ROOT, main), expectBase: join(p, "main") });
      } else {
        collect(p, kind, out);
      }
    } else if (name.endsWith(".ic")) {
      out.push({ kind, path: relative(ROOT, p), entry: relative(ROOT, p), expectBase: p.slice(0, -3) });
    }
  }
}

/** @type {Test[]} */
const all = [];
for (const base of ["tests", "tests/spec", "tests/found"]) {
  for (const kind of KINDS) collect(join(ROOT, base, kind), kind, all);
}
// the command line itself: tests/cli/cases.mjs
for (const c of cliCases) all.push({ kind: "cli", path: `tests/cli/${c.name}`, entry: "", expectBase: "", cli: c });
// the language server: tests/lsp/cases.mjs
for (const c of lspCases) all.push({ kind: "lsp", path: `tests/lsp/${c.name}`, entry: "", expectBase: "", lsp: c });
const tests = all.filter(
  (t) => (filters.length === 0 || filters.some((f) => t.path.includes(f))) && (!(asan || tsan) || ["run", "panic", "itest"].includes(t.kind)),
);

/** @type {Map<string, string>} path -> reason */
const known = new Map();
{
  const dir = join(ROOT, "tests", "known_failing");
  if (existsSync(dir)) {
    for (const name of readdirSync(dir).sort()) {
      if (!name.endsWith(".txt")) continue;
      for (const raw of readFileSync(join(dir, name), "utf8").split("\n")) {
        const line = raw.trim();
        if (line === "" || line.startsWith("#")) continue;
        const hash = line.indexOf("#");
        let path = (hash >= 0 ? line.slice(0, hash) : line).trim().replace(/\/+$/, "");
        const reason = hash >= 0 ? line.slice(hash + 1).trim() : "";
        if (path.endsWith("/main.ic") && !all.some((t) => t.path === path)) path = path.slice(0, -"/main.ic".length);
        known.set(path, reason);
      }
    }
  }
}

// ------------------------------------------------------------------ running

/**
 * @param {string[]} args
 * @returns {Promise<{ status: number | null, signal: string | null, stdout: string, stderr: string, timedOut: boolean }>}
 */
function ichor(args, leaks = false) {
  return new Promise((done) => {
    // --asan: leaks are only an error where the program ends normally (a panic or a failed
    // test abandons what it was doing)
    /** @type {Record<string, string>} */
    const sanitize = asan
      ? {
          ICHOR_SANITIZE: "1",
          ASAN_OPTIONS: `detect_leaks=${leaks ? 1 : 0}:exitcode=97:abort_on_error=0:allocator_may_return_null=1`,
          UBSAN_OPTIONS: "halt_on_error=1:exitcode=97:print_stacktrace=1",
          LSAN_OPTIONS: "exitcode=97",
        }
      : {};
    if (tsan) {
      sanitize.ICHOR_SANITIZE = "thread";
      sanitize.TSAN_OPTIONS = "exitcode=97:halt_on_error=1";
    }
    const child = spawn(process.execPath, [MAIN, ...args], {
      cwd: ROOT,
      env: { ...process.env, ICHOR_STRICT_C: "1", ...sanitize },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, TIMEOUT_MS);
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      done({ status, signal, stdout, stderr, timedOut });
    });
  });
}

function clip(text, max = 2500) {
  const t = text.trimEnd();
  return t.length > max ? t.slice(0, max) + "\n... (truncated)" : t;
}

function indent(text) {
  return text
    .split("\n")
    .map((l) => "      " + l)
    .join("\n");
}

function firstDiff(actual, expected) {
  const a = actual.split("\n");
  const e = expected.split("\n");
  for (let i = 0; i < Math.max(a.length, e.length); i++) {
    if (a[i] !== e[i]) {
      return `first difference at line ${i + 1}:\n  expected: ${JSON.stringify(e[i] ?? "<end of output>")}\n  actual:   ${JSON.stringify(a[i] ?? "<end of output>")}`;
    }
  }
  return "outputs differ";
}

/** @param {Test} t @returns {Promise<string | null>} null = pass, otherwise why it failed */
async function runTest(t) {
  const src = readFileSync(join(ROOT, t.entry), "utf8");
  const first = src.split("\n", 1)[0].trim();
  const crashed = (r) => {
    if (r.timedOut) return `timed out after ${TIMEOUT_MS / 1000}s`;
    if (r.status === 101) return `internal compiler error:\n${indent(clip(r.stderr))}`;
    if (r.signal) return `killed by ${r.signal}\n${indent(clip(r.stderr))}`;
    if ((asan || tsan) && (r.status === 97 || /(ERROR|WARNING): (Address|Leak|Thread)Sanitizer|runtime error:/.test(r.stderr + r.stdout))) {
      return `sanitizer report\n${indent(clip(r.stderr, 4000))}`;
    }
    return null;
  };
  switch (t.kind) {
    case "run": {
      const outFile = t.expectBase + ".out";
      const r = await ichor(["run", t.entry], true);
      const c = crashed(r);
      if (c) return c;
      if (r.status !== 0) return `exit status ${r.status}, expected 0\n${indent(clip(r.stderr || r.stdout))}`;
      if (!existsSync(outFile)) {
        if (bless) {
          writeFileSync(outFile, r.stdout);
          return null;
        }
        return `missing expected-output file ${relative(ROOT, outFile)}`;
      }
      const expected = readFileSync(outFile, "utf8");
      if (r.stdout !== expected) return `stdout differs from ${relative(ROOT, outFile)}\n${indent(firstDiff(r.stdout, expected))}`;
      return null;
    }
    case "reject": {
      const m = /^\/\/!\s*error:\s*(E\d{4})(?:\s+@\s*(\d+))?(\s+only)?\s*$/.exec(first);
      if (!m) return "first line must be `//! error: E0000` or `//! error: E0000 @LINE`, and may end in `only`";
      const r = await ichor(["check", t.entry]);
      const c = crashed(r);
      if (c) return c;
      if (r.status === 0) return `compiled without errors, expected ${m[1]}`;
      if (r.status !== 1) return `exit status ${r.status}, expected 1\n${indent(clip(r.stderr))}`;
      const found = [];
      const re = /^error\[(E\d{4})\][^\n]*(?:\n\s*--> [^\n]*?:(\d+):\d+)?/gm;
      for (let d; (d = re.exec(r.stderr)); ) found.push({ code: d[1], line: d[2] ? Number(d[2]) : null });
      const ok = found.some((d) => d.code === m[1] && (m[2] === undefined || d.line === Number(m[2])));
      if (!ok) {
        const got = found.map((d) => d.code + (d.line !== null ? ` @${d.line}` : "")).join(", ") || "no error code";
        return `expected ${m[1]}${m[2] ? ` @${m[2]}` : ""}, got ${got}\n${indent(clip(r.stderr))}`;
      }
      if (m[3] && found.length !== 1) return `expected this error only, got ${found.length} errors\n${indent(clip(r.stderr))}`;
      return null;
    }
    case "panic": {
      const escaped = /^\/\/!\s*exit:\s*1\s+(.*)$/.exec(first);
      if (escaped) {
        // an error escaping `main`: the program ends normally (leaks count), with status 1
        const want = escaped[1].trim();
        const r = await ichor(["run", t.entry], true);
        const c = crashed(r);
        if (c) return c;
        if (r.status !== 1) return `exit status ${r.status}, expected 1 (an error escaping main)\n${indent(clip(r.stderr || r.stdout))}`;
        if (!/^error: /m.test(r.stderr)) return `stderr has no \`error: \` line\n${indent(clip(r.stderr))}`;
        if (!r.stderr.includes(want)) return `stderr does not contain ${JSON.stringify(want)}\n${indent(clip(r.stderr))}`;
        return null;
      }
      const m = /^\/\/!\s*panic:\s*(.*)$/.exec(first);
      if (!m) return "first line must be `//! panic: <substring of stderr>`";
      const want = m[1].trim();
      const r = await ichor(["run", t.entry]);
      const c = crashed(r);
      if (c) return c;
      if (r.status !== 70) return `exit status ${r.status}, expected 70 (a panic)\n${indent(clip(r.stderr || r.stdout))}`;
      if (!/^panic: /m.test(r.stderr)) return `stderr has no \`panic: \` line\n${indent(clip(r.stderr))}`;
      if (!r.stderr.includes(want)) return `stderr does not contain ${JSON.stringify(want)}\n${indent(clip(r.stderr))}`;
      return null;
    }
    case "itest": {
      const m = /^\/\/!\s*(tests: \d+ passed, (\d+) failed)\s*$/.exec(first);
      if (!m) return "first line must be `//! tests: N passed, M failed`";
      // with nothing failing, every test ran to its end: leaks are errors (--asan)
      const r = await ichor(["test", t.entry], Number(m[2]) === 0);
      const c = crashed(r);
      if (c) return c;
      const lines = r.stdout.trimEnd().split("\n");
      const last = lines[lines.length - 1];
      if (last !== m[1]) return `last line is ${JSON.stringify(last)}, expected ${JSON.stringify(m[1])}\n${indent(clip(r.stdout + r.stderr))}`;
      const wantStatus = Number(m[2]) > 0 ? 1 : 0;
      if (r.status !== wantStatus) return `exit status ${r.status}, expected ${wantStatus}\n${indent(clip(r.stderr))}`;
      const outFile = t.expectBase + ".out";
      if (existsSync(outFile)) {
        const expected = readFileSync(outFile, "utf8");
        if (r.stdout !== expected) return `stdout differs from ${relative(ROOT, outFile)}\n${indent(firstDiff(r.stdout, expected))}`;
      }
      return null;
    }
    case "parse": {
      const r = await ichor(["parse", t.entry]);
      const c = crashed(r);
      if (c) return c;
      if (r.status !== 0) return `does not parse (exit status ${r.status})\n${indent(clip(r.stderr))}`;
      const astFile = t.expectBase + ".ast";
      if (existsSync(astFile)) {
        const expected = readFileSync(astFile, "utf8");
        if (r.stdout !== expected) return `syntax tree differs from ${relative(ROOT, astFile)}\n${indent(firstDiff(r.stdout, expected))}`;
      } else if (bless) {
        writeFileSync(astFile, r.stdout);
      }
      return null;
    }
  }
  return `unknown test kind ${t.kind}`;
}

/**
 * One case of tests/cli/cases.mjs. `links`: symbolic links to make, name to target. `net`: start
 * tests/net/server.mjs and put its addresses into the environment. `then`: more commands in the same directory, each checked
 * like the first (its `files` are written before it runs, its `repos` made); `exec` runs a program the case has built instead of `ichor`.
 */
let server = null;

async function runCli(c) {
  if (c.net) server ??= startServer();
  const env = c.net ? await server : {};
  const dir = mkdtempSync(join(tmpdir(), "ichor-cli-"));
  try {
    for (const [name, target] of Object.entries(c.links ?? {})) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      symlinkSync(target, join(dir, name));
    }
    for (const [i, step] of [c, ...(c.then ?? [])].entries()) {
      const problem = await runCliStep(dir, { ...step, env: { ...env, ...c.env, ...step.env } });
      if (problem) return i === 0 ? problem : `step ${i + 1}: ${problem}`;
    }
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Adds commits to the Git repository `dir/repos/name`: each `{ tag, files, links }` replaces all its files. */
function commitTo(dir, name, versions) {
  const at = join(dir, "repos", name);
  const git = (...args) => {
    const r = spawnSync("git", ["-C", at, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  };
  mkdirSync(at, { recursive: true });
  if (!existsSync(join(at, ".git"))) git("init", "-q");
  for (const v of versions) {
    for (const f of readdirSync(at)) if (f !== ".git") rmSync(join(at, f), { recursive: true });
    writeFiles(at, v.files, dir);
    for (const [path, target] of Object.entries(v.links ?? {})) symlinkSync(target, join(at, path));
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", "x");
    if (v.tag) git("tag", "-f", v.tag);
  }
}

/** `{DIR}` in a text stands for the directory of the case. */
function writeFiles(at, files, dir) {
  for (const [name, text] of Object.entries(files ?? {})) {
    mkdirSync(dirname(join(at, name)), { recursive: true });
    writeFileSync(join(at, name), typeof text === "string" ? text.replaceAll("{DIR}", dir) : text);
  }
}

async function runCliStep(dir, c) {
  for (const [name, versions] of Object.entries(c.repos ?? {})) commitTo(dir, name, versions);
  writeFiles(dir, c.files, dir);
  for (const f of c.removes ?? []) rmSync(join(dir, f), { recursive: true });
  const r = await new Promise((done) => {
    const [cmd, args] = c.exec ? [join(dir, c.exec), c.args ?? []] : [process.execPath, [MAIN, ...c.args.map((a) => a.replaceAll("{DIR}", dir))]];
    const child = spawn(cmd, args, { cwd: dir, env: { ...process.env, ICHOR_STRICT_C: "1", ...c.env } });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
    child.stdin.on("error", () => {});
    child.stdin.end(c.stdin ?? "");
    const timer = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_MS);
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      done({ status, signal, stdout, stderr });
    });
  });
  // a commit is a different one on every run
  for (const s of ["stdout", "stderr"]) r[s] = r[s].replaceAll(dir, "{DIR}").replace(/\b[0-9a-f]{12}([0-9a-f]{28})?\b/g, "{COMMIT}");
  const output = indent(clip(r.stdout + r.stderr));
  if (r.status !== c.status) return `exit status ${r.status ?? r.signal}, expected ${c.status}\n${output}`;
  for (const s of ["stdout", "stderr"]) {
    const want = c[s];
    if (want !== undefined && !(want instanceof RegExp ? want.test(r[s]) : r[s] === want)) return `unexpected ${s}\n${output}`;
  }
  if (c.creates && !(statSync(join(dir, c.creates), { throwIfNoEntry: false })?.mode & 0o100)) return `no executable \`${c.creates}\``;
  for (const [name, want] of Object.entries(c.leaves ?? {})) {
    const text = existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8").replaceAll(dir, "{DIR}").replace(/\b[0-9a-f]{40}\b/g, "{COMMIT}").replace(/sha256:[0-9a-f]{64}/g, "{HASH}") : "";
    if (text !== want) return `\`${name}\` is not as expected:\n${indent(text)}`;
  }
  if (c.absent && existsSync(join(dir, c.absent))) return `\`${c.absent}\` exists`;
  return null;
}

/** One case of tests/lsp/cases.mjs: a whole server session, ended by shutdown + exit. */
async function runLspCase(c) {
  try {
    await runSession(c.files ?? {}, (s, init) => c.run(s, init));
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

// ------------------------------------------------------------------ main

const started = Date.now();
let passed = 0;
const failed = [];
const knownFailing = [];
const unexpected = [];

/** @param {Test} t */
async function one(t) {
  let why;
  try {
    why = t.kind === "cli" ? await runCli(t.cli) : t.kind === "lsp" ? await runLspCase(t.lsp) : await runTest(t);
  } catch (e) {
    why = `test driver error: ${e && e.stack ? e.stack : e}`;
  }
  const isKnown = known.has(t.path);
  if (why === null) {
    if (isKnown) unexpected.push(t);
    else passed++;
    if (verbose) console.log(`ok    ${t.path}`);
  } else if (isKnown) {
    knownFailing.push(t);
    if (verbose) console.log(`known ${t.path}  # ${known.get(t.path)}`);
  } else {
    failed.push(t);
    console.log(`FAIL  ${t.path}\n      ${why}`);
  }
}

if (tests.length > 0) {
  // The first test runs alone: it builds the cached runtime object the others reuse.
  await one(tests[0]);
  let next = 1;
  const worker = async () => {
    while (next < tests.length) await one(tests[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(jobs, tests.length) }, worker));
}

if (filters.length === 0) {
  for (const path of known.keys()) {
    if (!all.some((t) => t.path === path)) console.log(`warning: tests/known_failing lists ${path}, which is not a test`);
  }
}
if (unexpected.length > 0) {
  console.log("\nunexpectedly passing (remove them from tests/known_failing/):");
  for (const t of unexpected.sort((a, b) => a.path.localeCompare(b.path))) console.log(`  ${t.path}`);
}
if (failed.length > 0) {
  console.log("\nfailed:");
  for (const t of failed.sort((a, b) => a.path.localeCompare(b.path))) console.log(`  ${t.path}`);
}
const secs = ((Date.now() - started) / 1000).toFixed(1);
console.log(`\n${tests.length} tests in ${secs}s`);
console.log(
  `suite: ${passed} passed, ${failed.length} failed, ${knownFailing.length} known-failing, ${unexpected.length} unexpectedly-passing`,
);
process.exit(failed.length > 0 ? 1 : 0);
