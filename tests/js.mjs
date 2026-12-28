// node tests/js.mjs [-v] [path-substring ...]
//
// The website runs programs in the browser, as JavaScript that src/emit_js.ts makes and
// runtime/js/rt.js supports. This runs the test programs (run, panic, itest), the examples
// and the solutions of the exercises that way and expects what tests/run.mjs expects of the compiled ones: the same output, the same
// panic, the same exit status.
//
// SKIP lists what the page cannot do, with the reason; a test there that passes is reported.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker, isMainThread, parentPort } from "node:worker_threads";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const LIMIT = 20_000;

/** path-substring, why the page does not do this */
const SKIP = [
  ["tests/run/net/refused.ic", "no network: every request is refused, for that reason"],
  ["tests/run/capabilities/host_fs.ic", "the files are in memory, and there are no symbolic links"],
  ["tests/found/panic/audit_safety/stack_overflow_deep_clone.ic", "a copy takes less stack here: it does not overflow"],
];
const NO_PROPS = "property tests (`prop`) run only with";

if (isMainThread) {
  const args = process.argv.slice(2);
  const verbose = args.includes("-v");
  const filters = args.filter((a) => a !== "-v");
  const cases = [];
  const walk = (at, kind) => {
    if (!existsSync(join(ROOT, at))) return;
    const items = readdirSync(join(ROOT, at), { withFileTypes: true });
    if (items.some((e) => e.name === "main.ic")) return void cases.push({ kind, file: `${at}/main.ic` });
    for (const e of items) {
      if (e.isDirectory()) walk(`${at}/${e.name}`, kind);
      else if (e.name.endsWith(".ic")) cases.push({ kind, file: `${at}/${e.name}` });
    }
  };
  for (const base of ["tests", "tests/spec", "tests/found"]) for (const kind of ["run", "panic", "itest"]) walk(`${base}/${kind}`, kind);
  for (const c of readdirSync(join(ROOT, "examples/expected"))) {
    const file = [`examples/${c.replace(/\.out$/, "")}.ic`, `examples/${c.replace(/\.out$/, "")}/main.ic`].find((f) => existsSync(join(ROOT, f)));
    if (file) cases.push({ kind: "run", file, out: `examples/expected/${c}` });
  }
  for (const f of existsSync(join(ROOT, "exercises/solutions")) ? readdirSync(join(ROOT, "exercises/solutions")) : []) {
    if (f.endsWith(".ic")) cases.push({ kind: "itest", file: `exercises/solutions/${f}` });
  }
  const todo = cases.filter((c) => filters.length === 0 || filters.some((f) => c.file.includes(f)));
  const total = todo.length;
  const failures = [];
  let passed = 0;
  let skipped = 0;
  process.chdir(ROOT);

  const judge = (c, r) => {
    if (r.crash) return r.crash;
    const text = readFileSync(join(ROOT, c.file), "utf8");
    const first = text.slice(0, text.indexOf("\n"));
    const want = join(ROOT, c.out ?? c.file.replace(/\.ic$/, ".out"));
    const sameOut = () => {
      const expected = readFileSync(want, "utf8");
      if (r.out === expected) return null;
      const a = expected.split("\n");
      const b = r.out.split("\n");
      const at = a.findIndex((l, i) => l !== b[i]);
      return `line ${at + 1} of the output is ${JSON.stringify(b[at])}, expected ${JSON.stringify(a[at])}${r.err ? `\n    stderr: ${r.err.slice(0, 400)}` : ""}`;
    };
    if (c.kind === "run") return r.status !== 0 ? `exit status ${r.status}: ${r.err.slice(0, 400)}` : sameOut();
    if (c.kind === "itest") {
      if (c.file.startsWith("exercises/")) return r.status === 0 ? null : r.out.slice(-600);
      const m = /^\/\/! tests: (\d+) passed, (\d+) failed/.exec(first);
      if (!r.out.endsWith(`tests: ${m[1]} passed, ${m[2]} failed\n`)) return `expected ${m[0]}, got\n${r.out.slice(-600)}`;
      return existsSync(want) ? sameOut() : null;
    }
    const m = /^\/\/! (panic|exit): (?:1 )?(.*)$/.exec(first);
    const status = m[1] === "panic" ? 70 : 1;
    if (r.status !== status) return `exit status ${r.status}, expected ${status}: ${(r.err || r.out).slice(0, 400)}`;
    if (!r.err.includes(m[2])) return `stderr is ${JSON.stringify(r.err.slice(0, 400))}, expected ${JSON.stringify(m[2])}`;
    return existsSync(want) ? sameOut() : null;
  };

  // one worker per lane, replaced when a program does not end or takes it down
  const lane = () => new Promise((done) => {
    let current = null;
    const start = () => {
      const w = new Worker(new URL(import.meta.url), { resourceLimits: { stackSizeMb: 256, maxOldGenerationSizeMb: 3000 } });
      w.on("message", (r) => w === worker && finish(r));
      w.on("error", (e) => {
        if (w !== worker) return;
        worker = start();
        finish({ crash: `the worker died: ${e.message}` });
      });
      return w;
    };
    const next = () => {
      const c = todo.shift();
      if (!c) return void worker.terminate().then(done);
      const timer = setTimeout(() => {
        void worker.terminate();
        worker = start();
        finish({ crash: `not done after ${LIMIT / 1000} s` });
      }, LIMIT);
      current = { c, timer };
      worker.postMessage(c);
    };
    const finish = (r) => {
      const { c, timer } = current;
      clearTimeout(timer);
      const why = judge(c, r);
      const skip = r.crash?.includes(NO_PROPS) || SKIP.find(([part]) => c.file.includes(part));
      if (skip && why !== null) skipped++;
      else if (skip) failures.push(`${c.file}: passes, but is listed as impossible: ${skip[1]}`);
      else if (why === null) passed++;
      else failures.push(`${c.file}: ${why}`);
      if (verbose) console.log(`${why === null ? "ok  " : skip ? "skip" : "FAIL"} ${c.file}`);
      next();
    };
    let worker = start();
    next();
  });
  await Promise.all(Array.from({ length: Math.min(availableParallelism(), 4) }, lane));
  for (const f of failures) console.log(`FAIL ${f}`);
  console.log(`js: ${passed} of ${total} programs behave as the compiled ones, ${skipped} skipped, ${failures.length} failures`);
  process.exitCode = failures.length > 0 || total === 0 ? 1 : 0;
} else {
  const { checkFile } = await import("../src/frontend.ts");
  const { emitJs } = await import("../src/emit_js.ts");
  const rt = readFileSync(join(ROOT, "runtime/js/rt.js"), "utf8");
  parentPort.on("message", async (c) => {
    const r = { out: "", err: "", status: null };
    try {
      const mode = c.kind === "itest" ? "test" : "run";
      const { diags, program } = checkFile(c.file, mode, join(ROOT, "std"));
      if (diags.hasErrors() || !program) throw new Error("does not compile");
      const js = emitJs(program, mode);
      const host = { out: (s) => void (r.out += s), err: (s) => void (r.err += s), readLine: async () => null, args: [], env: [], files: new Map() };
      r.status = await new Function("$host", `${rt}\n${js}`)(host);
    } catch (e) {
      r.crash = String(e?.stack ?? e).split("\n").slice(0, 5).join("\n    ");
    }
    parentPort.postMessage(r);
  });
}
