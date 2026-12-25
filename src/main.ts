// Entry point: `node src/main.ts ARGS` (see bin/ichor). The command line itself is in cli.ts.
// This file only turns on Node's compile cache first, which makes start-up several times
// faster: the compiler's TypeScript sources are stripped and compiled once, not on every run.

import { enableCompileCache } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

try {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  enableCompileCache(join(process.env.ICHOR_CACHE_DIR ?? join(root, ".ichor-cache"), "node"));
} catch {
  // the cache is only an optimisation
}

await import("./cli.ts");
