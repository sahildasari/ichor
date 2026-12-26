#!/usr/bin/env node
// Checks the code in the documentation:  node tests/docs.mjs [path-substring] [-v]
//
// Every ```ichor block of README.md and docs/*.md that is a whole program (it has a `fn main` or a
// `test`/`prop`) is compiled. Programs are run, and their tests too. A comment at the end of a
// line that prints is the expected output: those comments have to appear, in order, as lines of the
// output, except comments in parentheses. A block that shows a mistake has a comment or a following
// block with `error[E....]` (in diagnostics.md, a heading with the code); it has to fail with that
// code. A mistake that is commented out is put back, by itself, and has to fail too. Fragments and multi-file examples are counted, not checked.

import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const verbose = args.includes("-v");
const filter = args.find((a) => a !== "-v") ?? "";
const files = ["README.md", ...readdirSync(join(root, "docs")).sort().map((f) => `docs/${f}`)].filter((f) => f.endsWith(".md") && f.includes(filter));
const tmp = mkdtempSync(join(tmpdir(), "ichor-docs-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));

const ichor = (...a) => new Promise((done) => {
  const p = spawn(process.execPath, [join(root, "src/main.ts"), ...a], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  p.stdout.setEncoding("utf8").on("data", (d) => (out += d));
  p.stderr.setEncoding("utf8").on("data", (d) => (err += d));
  p.on("close", (status) => done({ status, out, err }));
});

const jobs = [];
let fragments = 0;
for (const file of files) {
  const lines = readFileSync(join(root, file), "utf8").split("\n");
  const blocks = [];
  let heading = "";
  for (let i = 0; i < lines.length; i++) {
    if (/\*\*Fix/.test(lines[i])) heading = ""; // what follows is the corrected program
    if (/^#+ /.test(lines[i])) heading = /^### (E\d{4})/.exec(lines[i])?.[1] ?? "";
    if (!lines[i].startsWith("```")) continue;
    const start = i + 1;
    while (!lines[++i].startsWith("```"));
    blocks.push({ heading, lang: lines[start - 1].slice(3), line: start, end: i, code: lines.slice(start, i).join("\n") + "\n" });
  }
  blocks.forEach((b, n) => {
    if (b.lang !== "ichor") return;
    const main = /^fn main\(/m.test(b.code), tests = /^(test|prop) "/m.test(b.code);
    if ((!main && !tests) || /^import (?!std\.)/m.test(b.code)) return void fragments++;
    const next = blocks[n + 1];
    const near = next && next.lang !== "ichor" && next.line - b.end < 12 ? next.code : "";
    const live = b.code.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
    const error = (b.heading || null) ?? /error\[(E\d{4})\]/.exec(live)?.[1] ?? /^error\[(E\d{4})\]/m.exec(near)?.[1] ?? null;
    // a message shown after a mistake has to be the one that the compiler prints
    const quoted = error && /^error\[E\d{4}\]: .*$/m.exec(near)?.[0] || null;
    jobs.push({ file, line: b.line, text: b.code, main, tests, error, quoted, panics: /^(panic: |FAIL )/m.test(near) || /\/\/ .*\bpanics?\b/.test(b.code) });
  });
}

const failures = [];
async function verify(j, id) {
  const path = join(tmp, `doc${id}.ic`);
  writeFileSync(path, j.text);
  const fail = (why) => failures.push(`${j.file}:${j.line}: ${why}`);
  if (j.error) {
    const r = await ichor("check", path);
    if (r.status !== 1 || !r.err.includes(j.error)) fail(`expected ${j.error}\n${r.err}`);
    else if (j.quoted !== null && !r.err.includes(j.quoted)) fail(`the message is not\n${j.quoted}\nbut\n${r.err}`);
    return;
  }
  for (const [i, l] of j.text.split("\n").entries()) {
    const m = /^(\s*)\/\/ (.*?)\s*\/\/ error\[(E\d{4})\]/.exec(l);
    if (!m) continue;
    const lines = j.text.split("\n");
    lines[i] = m[1] + m[2];
    writeFileSync(path, lines.join("\n"));
    const r = await ichor("check", path);
    if (r.status !== 1 || !r.err.includes(m[3])) fail(`line ${i + 1} does not fail with ${m[3]}\n${r.err}`);
    writeFileSync(path, j.text);
  }
  if (j.tests) {
    const r = await ichor("test", path);
    if (r.status !== 0 && !j.panics) fail(`its tests fail\n${r.out}${r.err}`);
  }
  if (j.main) {
    const r = await ichor("run", path);
    if (r.err.includes("error: could not compile")) return fail(r.err);
    const got = (r.out + r.err).split("\n").map((l) => l.trim());
    let at = 0;
    for (const l of j.text.split("\n")) {
      const m = /println\(.*\).*?\s\/\/ (.+)$/.exec(l);
      if (!m || /\b(panic|compile|error)/.test(m[1])) continue;
      const want = m[1].trim();
      if (want.startsWith("(")) continue;
      // `44: truncated` explains the line `44`; `3, 2, 1` stands for three lines
      const k = got.findIndex((g, n) => n >= at && (g === want || (g && want.startsWith(g + ":")) || got.slice(n, n + want.split(", ").length).join(", ") === want));
      if (k < 0) { fail(`does not print \`${m[1]}\`; output:\n${r.out}${r.err}`); break; }
      at = k + 1;
    }
  }
}

let next = 0;
await Promise.all(Array.from({ length: Math.min(availableParallelism(), 8) }, async () => {
  while (next < jobs.length) {
    const id = next++;
    await verify(jobs[id], id);
    if (verbose) console.log(`${jobs[id].file}:${jobs[id].line}`);
  }
}));
for (const f of failures.sort()) console.error(f + "\n");
console.log(`docs: ${jobs.length - failures.length} programs passed, ${failures.length} failed, ${fragments} fragments not checked`);
process.exit(failures.length ? 1 : 0);
