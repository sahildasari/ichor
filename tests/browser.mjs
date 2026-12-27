// node tests/browser.mjs [path-substring]
//
// The website checks programs in the browser with the compiler's own front end (site/lib/play.mjs).
// This builds that copy and lets both check every program under tests/ and examples/: they have to
// say exactly the same. It also tries what differs in a browser: files in memory, a small stack.

import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const STD = join(ROOT, "std");

if (isMainThread) {
  const { writeChecker } = await import("../site/lib/play.mjs");
  const filter = process.argv[2] ?? "";
  const dir = mkdtempSync(join(tmpdir(), "ichor-browser-"));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  writeChecker(dir);
  writeFileSync(join(dir, "package.json"), '{ "type": "module" }');

  const problems = [];
  const { check } = await import(pathToFileURL(join(dir, "worker.js")));
  const expect = (what, text, want) => {
    const got = check(text).map((d) => `${d.code}@${d.line}:${d.col}`).join(" ");
    if (got !== want) problems.push(`${what}: got \`${got}\`, expected \`${want}\``);
  };
  expect("a correct program", 'fn main() { println("hi") }\n', "");
  expect("the standard library", "import std.json.{Json}\nfn main() { let _: Json = 1 }\n", "E0301@2:27");
  expect("two errors, in order", "fn main() {\n    let a: str = 1\n    b\n}\n", "E0301@2:18 E0201@3:5");
  expect("a missing module", "import other\nfn main() {}\n", "E0203@1:1");
  expect("no main", "fn f() {}\n", "E0307@0:0");
  // an expression this long needs more stack than Node or a browser gives by default
  const long = check(`fn main() { println(${"1 + ".repeat(200_000)}1) }\n`);
  if (long.length !== 1 || !/too deeply/.test(long[0].message)) problems.push(`a very long expression: got ${JSON.stringify(long).slice(0, 300)}`);

  const entries = [];
  const walk = (at) => {
    const items = readdirSync(join(ROOT, at), { withFileTypes: true });
    if (items.some((e) => e.name === "main.ic")) return void entries.push(`${at}/main.ic`);
    for (const e of items) {
      if (e.isDirectory()) walk(`${at}/${e.name}`);
      else if (e.name.endsWith(".ic")) entries.push(`${at}/${e.name}`);
    }
  };
  for (const at of ["tests", "examples", "exercises"]) walk(at);
  const chosen = entries.filter((f) => f.includes(filter));
  const rejected = chosen.filter((f) => f.split("/").includes("reject")).length;
  process.chdir(ROOT);
  const n = Math.min(availableParallelism(), 4);
  await Promise.all(Array.from({ length: n }, (_, i) => new Promise((done, fail) => {
    const w = new Worker(new URL(import.meta.url), { workerData: { dir, files: chosen.filter((_, k) => k % n === i) }, resourceLimits: { stackSizeMb: 256 } });
    w.on("message", (p) => problems.push(...p)).on("error", fail).on("exit", done);
  })));
  for (const p of problems) console.log(`FAIL ${p}`);
  console.log(`browser: ${chosen.length} programs (${rejected} from reject/) checked both ways, ${problems.length} problems`);
  process.exitCode = problems.length || chosen.length === 0 ? 1 : 0;
} else {
  const { dir, files } = workerData;
  const real = await import("../src/frontend.ts");
  const { readSourceText } = await import("../src/files.ts");
  const { projectRoot } = await import("../src/modules.ts");
  const copy = await import(pathToFileURL(join(dir, "compiler/frontend.js")));
  const { setDisk } = await import(pathToFileURL(join(dir, "compiler/files.js")));
  const texts = (at) => readdirSync(at, { recursive: true }).filter((f) => f.endsWith(".ic") || basename(f) === "ichor.toml").flatMap((f) => {
    try { return [[join(at, f), readSourceText(join(at, f))]]; } catch { return []; }
  });
  const std = texts(STD);
  const say = (checkFile, path) => {
    try { return checkFile(path, "check", STD).diags.render(); } catch (e) { return `threw ${e.message}`; }
  };
  const problems = [];
  for (const path of files) {
    const full = join(ROOT, path);
    const near = basename(path) === "main.ic" ? texts(projectRoot(full)) : [[full, null]];
    try { near[0][1] ??= readSourceText(full); } catch { continue; } // not UTF-8, which no text in a page can be
    setDisk(new Map([...std, ...near]), ROOT);
    const [want, got] = [say(real.checkFile, path), say(copy.checkFile, path)];
    if (want !== got) problems.push(`${path}\n--- compiler\n${want}--- browser\n${got}`);
    const code = /^\/\/! error: (E\d{4})/.exec(readFileSync(full, "utf8"))?.[1];
    if (code && !got.includes(`error[${code}]`)) problems.push(`${path}: no ${code}\n${got}`);
  }
  parentPort.postMessage(problems);
}
