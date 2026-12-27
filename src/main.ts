// Entry point: `node src/main.ts ARGS` (see bin/ichor). The command line itself is in cli.ts.
//
// This file does two things first:
// - it turns on Node's compile cache, which makes start-up several times faster: the
//   compiler's TypeScript sources are stripped and compiled once, not on every run;
// - it runs the compiler in a worker thread with a large stack. The compiler is recursive
//   over the syntax tree, and the default stack overflows on long but reasonable input (a
//   sum of two thousand terms, a long `else if` or method chain).

import { enableCompileCache } from "node:module";
import { writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker, isMainThread } from "node:worker_threads";

const STACK_MB = 256;

if (isMainThread) {
  try {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    enableCompileCache(join(process.env.ICHOR_CACHE_DIR ?? join(root, ".ichor-cache"), "node"));
  } catch {
    // the cache is only an optimisation
  }
  const worker = new Worker(new URL(import.meta.url), {
    argv: process.argv.slice(2),
    resourceLimits: { stackSizeMb: STACK_MB },
  });
  worker.on("error", (e: Error) => {
    process.stderr.write(`internal compiler error: ${e.stack ?? String(e)}\n`);
    process.exitCode = 101;
  });
  worker.on("exit", (code) => {
    if (process.exitCode === undefined) process.exitCode = code;
  });
  // Ctrl-C in `ichor replay --step`: while the program runs it is meant for that (step.ts)
  worker.on("message", (m: unknown) => {
    const runs = (m as { programRuns?: Int32Array }).programRuns;
    if (runs === undefined) return;
    const interrupted = () => {
      if (Atomics.load(runs, 0) === 1) return;
      // (`process.exit` would wait for the worker, which waits for a line of input)
      process.off("SIGINT", interrupted);
      process.kill(process.pid, "SIGINT");
    };
    process.on("SIGINT", interrupted);
  });
  // `ichor lsp` speaks JSON-RPC over stdio, but a worker's process.stdin is a dummy:
  // the main thread relays stdin to the worker and the worker's replies back out.
  if (process.argv[2] === "lsp") {
    worker.on("message", (m: unknown) => {
      const out = (m as { lspOut?: unknown }).lspOut;
      if (typeof out === "string") writeSync(1, out);
    });
    process.stdin.on("data", (d: Buffer) => worker.postMessage({ lspIn: d }));
    process.stdin.on("end", () => worker.postMessage({ lspEnd: true }));
    process.stdin.resume();
    // the relayed stdin keeps this process alive after the worker is gone
    worker.on("exit", (code) => process.exit(code ?? 0));
  }
} else {
  await import("./cli.ts");
}
