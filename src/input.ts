// Standard input, read line by line while the compiler waits: for the question of `ichor add` and the commands of `ichor replay --step`.

import { readSync } from "node:fs";

/** The next line without its end; null when there is no more input. */
export function readLine(): string | null {
  const bytes: number[] = [];
  const one = Buffer.alloc(1);
  for (;;) {
    let n: number;
    try {
      n = readSync(0, one, 0, 1, null);
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === "EAGAIN") {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); // a non-blocking terminal: try again
        continue;
      }
      if (code === "EOF") n = 0;
      else throw e;
    }
    if (n === 0) return bytes.length === 0 ? null : Buffer.from(bytes).toString("utf8");
    if (one[0] === 10) return Buffer.from(bytes).toString("utf8");
    bytes.push(one[0]!);
  }
}
