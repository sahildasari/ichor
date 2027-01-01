// The `ichor` command line (SPEC.md §13). Loaded by main.ts.
//
//   ichor run FILE [-- ARGS]        compile and run
//   ichor run FILE --record REC     and keep what the program was given
//   ichor replay FILE REC           run it again with the same input, clock, files, ...
//   ichor build FILE [-o OUT] [--release] [--recordable]
//   ichor check FILE                type-check only
//   ichor fix FILE [--write]        make the changes that the errors suggest
//   ichor test [FILE|DIR] [-k TEXT] [--seed N] [--cases N]
//   ichor audit FILE [--allow LIST] what the program can reach outside itself
//   ichor add [ADDRESS|NAME] [--rev TAG] [--allow LIST]   packages; the only command that goes online
//   ichor emit-c FILE [--test]      print the generated C
//   ichor parse FILE                print the syntax tree as JSON
//   ichor explain CODE              what an error code means and how to fix it
//   ichor lsp [FILE]                language server: JSON-RPC over stdio
//   ichor --version
//
// Exit status: 0 success; 1 compile errors, failing tests; 70 panic (from the program);
// 71 a replay that no longer matches its recording; 2 bad command line; 101 internal compiler error.

import { writeSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { copyFileSync, chmodSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { constants as osConstants, machine } from "node:os";
import { InternalError, fileProblem, renderDiagnostic } from "./diag.ts";
import type { Diagnostics } from "./diag.ts";
import { astToJson } from "./ast.ts";
import { AddError, add } from "./add.ts";
import { auditProgram, notAllowed, renderAudit } from "./audit.ts";
import { BuildError, SetupError, buildExecutable, checkFile, generateC, hostMethods, parseFile, version } from "./driver.ts";
import { codeOf, explain } from "./explain.ts";
import { fixAll, renderChanges } from "./fix.ts";
import { runLsp } from "./lsp.ts";
import { stepThrough } from "./step.ts";

const USAGE = `ichor ${version()} - the Ichor compiler

usage:
  ichor run FILE [-- ARGS]                 compile and run a program
        [--record REC]                     and record what it reads: input, files, network, ...
  ichor replay FILE REC                    run it again exactly as recorded
        [--trace[=N]]                      then list its last N calls, 200 if N is not given
        [--step]                           then go through it step by step, backward too
  ichor build FILE [-o OUT] [--release]    produce an executable
        [--recordable]                     that records when ICHOR_RECORD=REC is set
  ichor check FILE                         check a program without building it
  ichor fix FILE                           show the changes that its errors suggest, such as a
        [--write]                          misspelled name corrected; with --write make them
  ichor test [FILE|DIR] [-k TEXT]          run the tests of a file or directory
        [--cases N] [--seed N]             property tests: cases to try, random seed
  ichor audit FILE                         list what a program can reach: files, network, ...
        [--allow Console,Fs.read,...]      and fail if it can reach anything else
  ichor add ADDRESS [--rev TAG]            use a package from a Git repository; shows what
        [--allow Fs.read,...]              it can reach and asks, or allows only the list
  ichor add NAME [--rev TAG]               change to its newest version, or to TAG
  ichor add                                download what ichor.toml and ichor.lock name
  ichor explain CODE                       what an error such as E0401 means, with a fix
  ichor emit-c FILE [--test]               print the generated C
  ichor parse FILE                         print the syntax tree as JSON
  ichor lsp [FILE]                         language server for editors (JSON-RPC over stdio)
  ichor --version
`;

class UsageError extends Error {}

// The compiler runs in a worker thread (see main.ts), where `process.stdout` is forwarded to
// the main thread asynchronously. Writing to the descriptors directly keeps the compiler's
// output in order with that of the programs it runs (which inherit the same descriptors).
function writeAll(fd: number, text: string): void {
  const data = Buffer.from(text, "utf8");
  let at = 0;
  while (at < data.length) {
    try {
      at += writeSync(fd, data, at);
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === "EAGAIN") continue; // a non-blocking pipe that is full: try again
      if (code === "EPIPE") return; // the reader went away
      throw e;
    }
  }
}
function out(text: string): void {
  writeAll(1, text);
}
function err(text: string): void {
  writeAll(2, text);
}

function report(diags: Diagnostics): void {
  const text = diags.render();
  if (text) err(text + "\n");
  const n = diags.errorCount();
  if (n > 0) {
    err(`error: could not compile: ${n} error${n === 1 ? "" : "s"}\n`);
    const first = diags.list.find((d) => d.severity === "error")!;
    err(`for an explanation with an example: ichor explain ${first.code}\n`);
  }
}

interface Args {
  positional: string[];
  rest: string[];
  out: string | null;
  release: boolean;
  filter: string | null;
  testMode: boolean;
  seed: string | null;
  cases: string | null;
  allow: string[] | null;
  record: string | null;
  recordable: boolean;
  rev: string | null;
  /** the lines that `--trace` prints at most */
  trace: string | null;
  step: boolean;
  write: boolean;
}

function parseArgs(argv: string[]): Args {
  const a: Args = { positional: [], rest: [], out: null, release: false, filter: null, testMode: false, seed: null, cases: null, allow: null, record: null, recordable: false, rev: null, trace: null, step: false, write: false };
  for (let i = 0; i < argv.length; i++) {
    const s = argv[i]!;
    const value = (): string => {
      const v = argv[++i];
      if (v === undefined) throw new UsageError(`option \`${s}\` needs a value`);
      return v;
    };
    if (s === "--") {
      a.rest = argv.slice(i + 1);
      break;
    } else if (s === "-o") a.out = value();
    else if (s === "--release") a.release = true;
    else if (s === "-k") a.filter = value();
    else if (s === "--allow") a.allow = allowList(value());
    else if (s === "--rev") a.rev = value();
    else if (s === "--record") a.record = value();
    else if (s === "--recordable") a.recordable = true;
    else if (s === "--trace") a.trace = "200";
    else if (s.startsWith("--trace=")) a.trace = count("--trace", s.slice("--trace=".length), 1n, 1_000_000_000n);
    else if (s === "--step") a.step = true;
    else if (s === "--write") a.write = true;
    else if (s === "--test") a.testMode = true;
    else if (s === "--seed") a.seed = count(s, value(), 0n, (1n << 64n) - 1n);
    else if (s === "--cases") a.cases = count(s, value(), 1n, 1_000_000_000n);
    else if (s.startsWith("-") && s !== "-") throw new UsageError(`unknown option \`${s}\``);
    else a.positional.push(s);
  }
  return a;
}

/** The value of `--allow`: `Console,Fs.read`; an empty list allows nothing. */
function allowList(text: string): string[] {
  const names = text.split(",").map((n) => n.trim()).filter((n) => n !== "");
  const known = hostMethods();
  for (const n of names) {
    const [iface, method, more] = n.split(".");
    const methods = known.get(iface!);
    if (!methods || more !== undefined || (method !== undefined && !methods.includes(method))) {
      throw new UsageError(`\`--allow\` does not know \`${n}\`; use ${[...known.keys()].join(", ")} or a method such as \`Fs.read\``);
    }
  }
  return names;
}

function cmdAudit(a: Args): number {
  const fe = checkFile(oneFile(a, "audit"), "library");
  report(fe.diags);
  if (fe.diags.hasErrors() || fe.program === null) return 1;
  const audit = auditProgram(fe.program);
  const what = fe.program.main !== null ? "This program" : "This library";
  if (a.allow === null) {
    out(renderAudit(audit, what));
    return 0;
  }
  const extra = notAllowed(audit, a.allow);
  if (extra.length === 0) return 0;
  err(renderAudit({ accesses: extra, unused: [] }));
  err(`error: ${what.toLowerCase().replace("this", "the")} can reach ${extra.length} thing${extra.length === 1 ? "" : "s"} that \`--allow\` does not cover\n`);
  return 1;
}

const counted = (n: number, what: string): string => `${n} ${what}${n === 1 ? "" : "s"}`;

/** `ichor fix`: status 0 if no error is left, or none would be with `--write`. */
function cmdFix(a: Args): number {
  const path = oneFile(a, "fix");
  const fe = checkFile(path, "test");
  if (fe.file === null || fe.ast === null || fe.program === null) {
    report(fe.diags); // it cannot be read, or not be parsed
    return 1;
  }
  const before = fe.file.text;
  const r = fixAll(fe, (text) => checkFile(path, "test", new Map([[resolve(path), text]])));
  out(renderChanges(path, before, r.text));
  for (const { fix, why } of r.refused) {
    const at = fix.span.file.lineCol(fix.span.start);
    out(`not done: ${path}:${at.line}:${at.col}: ${fix.title}\n  ${why}\n`);
  }
  if (r.count === 0) out(r.left === 0 ? "no errors\n" : "nothing to change\n");
  else if (a.write) {
    try {
      const bom = readFileSync(path).subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));
      writeFileSync(path, (bom ? "\ufeff" : "") + r.text);
    } catch (e) {
      throw new SetupError(`cannot write \`${path}\`: ${fileProblem(e)}`);
    }
    out(`${counted(r.count, "change")} written to ${path}\n`);
  } else out(`${counted(r.count, "change")}, not written yet: ichor fix ${path} --write\n`);
  if (r.left > 0) out(`${counted(r.left, "error")} left for you: ichor check ${path}\n`);
  return r.left > 0 ? 1 : 0;
}

/** The value of `--seed` / `--cases`: a decimal integer in range. */
function count(option: string, text: string, lo: bigint, hi: bigint): string {
  if (!/^[0-9]+$/.test(text) || BigInt(text) < lo || BigInt(text) > hi) {
    throw new UsageError(`option \`${option}\` needs an integer from ${lo} to ${hi}, not \`${text}\``);
  }
  return BigInt(text).toString();
}

function oneFile(a: Args, cmd: string): string {
  if (a.positional.length !== 1) throw new UsageError(`\`ichor ${cmd}\` takes exactly one file`);
  return a.positional[0]!;
}

/** ThreadSanitizer (gcc 13) refuses some randomised address layouts: run its programs without ASLR. */
function program(exe: string, args: string[]): [string, string[]] {
  return process.env.ICHOR_SANITIZE === "thread" ? ["setarch", [machine(), "-R", exe, ...args]] : [exe, args];
}

/** Runs a compiled program with inherited stdio; returns the exit status to pass on. */
function execute(exe: string, args: string[], env: Record<string, string> = {}): number {
  const r = spawnSync(...program(exe, args), { stdio: "inherit", env: { ...process.env, ...env } });
  if (r.error) throw new BuildError(`cannot run the compiled program: ${r.error.message}`);
  if (r.signal) {
    err(`error: the program was terminated by ${r.signal}\n`);
    const signo = (osConstants.signals as Record<string, number>)[r.signal] ?? 0;
    return 128 + signo;
  }
  return r.status ?? 1;
}

function compile(path: string, mode: "run" | "test", release: boolean, recordable = false, trace = false, sources?: Map<string, string>): string | null {
  const fe = checkFile(path, mode);
  report(fe.diags);
  if (fe.diags.hasErrors() || fe.program === null) return null;
  for (const m of fe.program.modules) sources?.set(m.file.path, m.file.text);
  const c = generateC(fe.program, mode === "test" ? "test" : "program", recordable, trace);
  return buildExecutable(c, { release, recordable, trace });
}

function collectTestFiles(path: string, out: string[]): void {
  const st = statSync(path);
  if (st.isDirectory()) {
    for (const name of readdirSync(path).sort()) {
      if (name.startsWith(".") || name === "node_modules") continue;
      const p = join(path, name);
      if (statSync(p).isDirectory() || name.endsWith(".ic")) collectTestFiles(p, out);
    }
  } else {
    out.push(path);
  }
}

function cmdTest(a: Args): number {
  const target = a.positional[0] ?? ".";
  if (a.positional.length > 1) throw new UsageError("`ichor test` takes one file or directory");
  const files: string[] = [];
  try {
    collectTestFiles(target, files);
  } catch (e) {
    err(`error: cannot read \`${target}\`: ${fileProblem(e)}\n`);
    return 1;
  }
  let passed = 0;
  let failed = 0;
  let broken = false;
  for (const file of files) {
    const exe = compile(file, "test", a.release);
    if (exe === null) {
      broken = true;
      continue;
    }
    const args = a.filter !== null ? ["-k", a.filter] : [];
    if (a.seed !== null) args.push("--seed", a.seed);
    if (a.cases !== null) args.push("--cases", a.cases);
    const r = spawnSync(...program(exe, args), {
      encoding: "utf8",
      stdio: ["inherit", "pipe", "inherit"],
      maxBuffer: 1 << 28,
    });
    const lines = (r.stdout ?? "").split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    const summary = /^tests: (\d+) passed, (\d+) failed$/.exec(lines[lines.length - 1] ?? "");
    if (summary) lines.pop();
    if (lines.length > 0) out(lines.join("\n") + "\n");
    if (!summary || r.signal) {
      err(`error: the test program for \`${file}\` crashed${r.signal ? ` (${r.signal})` : ""}\n`);
      broken = true;
      continue;
    }
    passed += Number(summary[1]);
    failed += Number(summary[2]);
  }
  out(`tests: ${passed} passed, ${failed} failed\n`);
  return failed > 0 || broken ? 1 : 0;
}

function main(argv: string[]): number {
  const cmd = argv[0];
  if (cmd === undefined || cmd === "help" || cmd === "--help" || cmd === "-h") {
    out(USAGE);
    return cmd === undefined ? 2 : 0;
  }
  if (cmd === "--version" || cmd === "-V" || cmd === "version") {
    out(`ichor ${version()}\n`);
    return 0;
  }
  const a = parseArgs(argv.slice(1));
  switch (cmd) {
    case "parse": {
      const fe = parseFile(oneFile(a, cmd));
      if (fe.diags.hasErrors() || fe.ast === null) {
        report(fe.diags);
        return 1;
      }
      out(astToJson(fe.ast) + "\n");
      return 0;
    }
    case "check": {
      const fe = checkFile(oneFile(a, cmd), "check");
      report(fe.diags);
      return fe.diags.hasErrors() ? 1 : 0;
    }
    case "fix":
      return cmdFix(a);
    case "audit":
      return cmdAudit(a);
    case "explain": {
      const [name, more] = a.positional;
      if (name === undefined || more !== undefined) throw new UsageError("`ichor explain` takes one code: `ichor explain E0401`");
      const code = codeOf(name);
      const text = code === null ? null : explain(code);
      if (text === null) {
        err(`error: there is no error code \`${name}\`\n`);
        return 1;
      }
      out(text);
      return 0;
    }
    case "emit-c": {
      const fe = checkFile(oneFile(a, cmd), a.testMode ? "test" : "run");
      report(fe.diags);
      if (fe.diags.hasErrors() || fe.program === null) return 1;
      out(generateC(fe.program, a.testMode ? "test" : "program"));
      return 0;
    }
    case "build": {
      const file = oneFile(a, cmd);
      const exe = compile(file, "run", a.release, a.recordable);
      if (exe === null) return 1;
      const out = a.out ?? basename(file).replace(/\.ic$/, "");
      // An existing output may name the source through a symlink, hard link, or `./`.
      const aliasesSource = (() => {
        try {
          const source = statSync(file);
          const destination = statSync(out, { throwIfNoEntry: false });
          const sourcePath = realpathSync(file);
          let outputPath = resolve(out);
          try {
            outputPath = realpathSync(out);
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; // a new output has no real path yet
          }
          return resolve(file) === outputPath || sourcePath === outputPath ||
            (destination !== undefined && destination.dev === source.dev && destination.ino === source.ino);
        } catch (e) {
          throw new SetupError(`cannot write \`${out}\`: ${fileProblem(e)}`);
        }
      })();
      if (aliasesSource) throw new UsageError("the output would overwrite the source file; use `-o OUT`");
      try {
        copyFileSync(exe, out);
        chmodSync(out, 0o755);
      } catch (e) {
        throw new SetupError(`cannot write \`${out}\`: ${fileProblem(e)}`);
      }
      return 0;
    }
    case "run": {
      const exe = compile(oneFile(a, cmd), "run", a.release, a.record !== null);
      if (exe === null) return 1;
      return execute(exe, a.rest, a.record !== null ? { ICHOR_RECORD: a.record, ICHOR_REPLAY: "" } : {});
    }
    case "replay": {
      const [file, recording, more] = a.positional;
      if (file === undefined || recording === undefined || more !== undefined) {
        throw new UsageError("`ichor replay` takes a program and a recording: `ichor replay main.ic run.rec`");
      }
      if (a.rest.length > 0) throw new UsageError("`ichor replay` takes no arguments for the program: they are in the recording");
      if (a.trace !== null && a.step) throw new UsageError("use either `--trace` or `--step`");
      const special = a.trace !== null || a.step;
      if (special && a.release) throw new UsageError("a replay with `--trace` or `--step` has a build of its own; leave out `--release`");
      const sources = new Map<string, string>();
      const exe = compile(file, "run", a.release, true, special, sources);
      if (exe === null) return 1;
      const env = { ICHOR_REPLAY: recording, ICHOR_RECORD: "", ICHOR_TRACE: a.trace ?? "", ICHOR_STEP: "" };
      return a.step ? stepThrough({ command: program(exe, []), env, sources, out, err }) : execute(exe, [], env);
    }
    case "test":
      return cmdTest(a);
    case "add": {
      const [what, more] = a.positional;
      if (more !== undefined) throw new UsageError("`ichor add` takes one package: `ichor add https://.. [--rev TAG]`");
      if (what === undefined && a.rev !== null) throw new UsageError("`--rev` needs a package: `ichor add NAME --rev TAG`");
      return add({ what: what ?? null, rev: a.rev, allow: a.allow, out, report });
    }
    case "lsp": {
      if (a.positional.length > 1) throw new UsageError("`ichor lsp` takes at most one entry file");
      runLsp(a.positional[0] ?? null);
      return 0;
    }
    default:
      throw new UsageError(`unknown command \`${cmd}\``);
  }
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (e) {
  if (e instanceof UsageError) {
    err(`error: ${e.message}\n\n${USAGE}`);
    process.exitCode = 2;
  } else if (e instanceof SetupError || e instanceof AddError) {
    err(`error: ${e.message}\n`);
    process.exitCode = 1;
  } else if (e instanceof BuildError) {
    err(`internal compiler error: ${e.message}\n`);
    process.exitCode = 101;
  } else if (e instanceof InternalError) {
    err(`internal compiler error: ${e.message}\n`);
    if (e.span) {
      err(renderDiagnostic({ severity: "error", code: "E0000", message: "while compiling this", span: e.span, label: "", fix: null }));
    }
    err((e.stack ?? "") + "\n");
    process.exitCode = 101;
  } else if (e instanceof RangeError && /call stack/i.test(e.message)) {
    // the parser limits nesting (E0106 with a location); this is the net under it, for a
    // chain of operators or calls hundreds of thousands long
    err("error[E0106]: the program is nested too deeply for the compiler\n\nerror: could not compile: 1 error\n");
    process.exitCode = 1;
  } else {
    err(`internal compiler error: ${(e as Error).stack ?? String(e)}\n`);
    process.exitCode = 101;
  }
}
