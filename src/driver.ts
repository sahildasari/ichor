// The compilation pipeline: source file -> AST -> typed program -> C -> executable.
// Build artifacts live in a cache directory, never next to sources (CLAUDE.md rule 7).

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Diagnostics, SourceFile } from "./diag.ts";
import { parseSource } from "./parser.ts";
import type { Module } from "./ast.ts";
import { checkProgram } from "./check_decl.ts";
import { emitProgram } from "./emit.ts";
import type { Program } from "./types.ts";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RUNTIME_DIR = join(ROOT, "runtime");

/**
 * Runtime translation units linked into every program, and the headers they share.
 * Add new units here (e.g. "ic_map", "ic_task") as the runtime grows.
 */
const RUNTIME_UNITS = ["ic_rt"];
const RUNTIME_HEADERS = ["ic_rt.h"];
const LINK_FLAGS = ["-lm"];

export function version(): string {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string };
  return pkg.version;
}

export type Mode =
  | "run" // needs `main`; tests are not compiled
  | "check" // everything is checked; `main` is required unless the file has tests
  | "test"; // tests are compiled; `main` is optional

export interface Frontend {
  diags: Diagnostics;
  file: SourceFile | null;
  ast: Module | null;
  program: Program | null;
}

export function readSource(path: string, diags: Diagnostics): SourceFile | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    diags.error("E0203", `cannot read \`${path}\`: ${(e as Error).message}`, null);
    return null;
  }
  return new SourceFile(path, text);
}

export function parseFile(path: string): Frontend {
  const diags = new Diagnostics();
  const file = readSource(path, diags);
  if (file === null) return { diags, file, ast: null, program: null };
  const ast = parseSource(file, diags);
  return { diags, file, ast, program: null };
}

/** Parses and checks a program. Check `diags.hasErrors()` before using `program`. */
export function checkFile(path: string, mode: Mode): Frontend {
  const fe = parseFile(path);
  if (fe.ast === null || fe.file === null) return fe;
  // Syntax errors stop here: checking a tree with holes produces misleading follow-up errors.
  if (fe.diags.hasErrors()) return fe;
  const program = checkProgram(fe.ast, fe.file, fe.diags, { tests: mode !== "run" });
  fe.program = program;
  const hasTests = fe.ast.items.some((i) => i.kind === "Test" || i.kind === "Prop");
  if (program.main === null && (mode === "run" || (mode === "check" && !hasTests))) {
    const named = program.entry.items.get("main");
    if (!named) {
      fe.diags.error("E0307", `missing \`main\`: the program \`${path}\` has no \`fn main()\``, null);
    } else if (named.kind !== "fn") {
      fe.diags.error("E0307", "`main` must be a function", named.span);
    }
  }
  return fe;
}

export function generateC(program: Program, mode: "program" | "test"): string {
  return emitProgram(program, { mode });
}

// ---------------------------------------------------------------- C compiler and cache

export class BuildError extends Error {}

let cacheDirMemo: string | null = null;

export function cacheDir(): string {
  if (cacheDirMemo !== null) return cacheDirMemo;
  const candidates = [
    process.env.ICHOR_CACHE_DIR,
    join(ROOT, ".ichor-cache"),
    join(tmpdir(), `ichor-cache-${process.getuid?.() ?? "user"}`),
  ];
  for (const dir of candidates) {
    if (!dir) continue;
    try {
      mkdirSync(dir, { recursive: true });
      cacheDirMemo = dir;
      return dir;
    } catch {
      // try the next candidate
    }
  }
  throw new BuildError("cannot create a cache directory (set ICHOR_CACHE_DIR)");
}

function cc(): string {
  return process.env.ICHOR_CC ?? process.env.CC ?? "cc";
}

function hash(...parts: string[]): string {
  const h = createHash("sha256");
  for (const p of parts) {
    h.update(p);
    h.update("\0");
  }
  return h.digest("hex").slice(0, 24);
}

function runCc(args: string[], what: string): void {
  const r = spawnSync(cc(), args, { encoding: "utf8" });
  if (r.error) throw new BuildError(`cannot run the C compiler \`${cc()}\`: ${r.error.message}`);
  if (r.status !== 0) {
    throw new BuildError(`the C compiler failed on ${what}:\n${r.stderr}`);
  }
}

/** With ICHOR_STRICT_C=1 (set by the test driver) C warnings are errors. */
function warnFlags(): string[] {
  return process.env.ICHOR_STRICT_C === "1" ? ["-Wall", "-Werror"] : ["-w"];
}

let tmpCounter = 0;
function tmpName(base: string): string {
  return `${base}.tmp-${process.pid}-${tmpCounter++}`;
}

/** Compiles the runtime once per content hash; returns the object files. */
function runtimeObjects(): { objects: string[]; key: string } {
  const dir = cacheDir();
  const headers = RUNTIME_HEADERS.map((h) => readFileSync(join(RUNTIME_DIR, h), "utf8"));
  const objects: string[] = [];
  const keys: string[] = [];
  for (const unit of RUNTIME_UNITS) {
    const src = join(RUNTIME_DIR, `${unit}.c`);
    const flags = ["-std=c11", "-O2", ...warnFlags()];
    const key = hash(readFileSync(src, "utf8"), ...headers, flags.join(" "), cc());
    const obj = join(dir, `${unit}-${key}.o`);
    if (!existsSync(obj)) {
      const tmp = tmpName(obj);
      runCc([...flags, "-I", RUNTIME_DIR, "-c", src, "-o", tmp], `runtime/${unit}.c`);
      renameSync(tmp, obj); // atomic: parallel compilers may race here
    }
    objects.push(obj);
    keys.push(key);
  }
  return { objects, key: keys.join("-") };
}

export interface BuildOptions {
  release: boolean;
}

/** Compiles generated C to an executable in the cache and returns its path. */
export function buildExecutable(c: string, opts: BuildOptions): string {
  const dir = cacheDir();
  const rt = runtimeObjects();
  const flags = ["-std=c11", opts.release ? "-O2" : "-O0", ...warnFlags()];
  const key = hash(c, flags.join(" "), rt.key, cc());
  const exe = join(dir, `prog-${key}`);
  if (existsSync(exe)) return exe;
  const src = join(dir, `prog-${key}.c`);
  writeFileSync(src, c);
  const tmp = tmpName(exe);
  try {
    runCc([...flags, "-I", RUNTIME_DIR, "-o", tmp, src, ...rt.objects, ...LINK_FLAGS], "the generated code");
    renameSync(tmp, exe);
  } finally {
    rmSync(tmp, { force: true });
  }
  return exe;
}
