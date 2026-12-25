// Entry point: `node src/main.ts ARGS` (see bin/ichor). The command line itself is in cli.ts.
//
// This file does two things first:
// - it turns on Node's compile cache, which makes start-up several times faster: the
//   compiler's TypeScript sources are stripped and compiled once, not on every run;
// - it runs the compiler in a worker thread with a large stack. The compiler is recursive
//   over the syntax tree, and the default stack overflows on long but reasonable input (a
//   sum of two thousand terms, a long `else if` or method chain).

import { enableCompileCache } from "node:module";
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
} else {
  await import("./cli.ts");
}
