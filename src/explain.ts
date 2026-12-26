// `ichor explain CODE`: the entry of docs/diagnostics.md for one code, as plain text.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PAGE = join(dirname(fileURLToPath(import.meta.url)), "..", "docs", "diagnostics.md");

/** `E0401`, `e0401` and `401` name the same code; null if `text` cannot be one. */
export function codeOf(text: string): string | null {
  const m = /^([EW]?)0*(\d{1,4})$/i.exec(text);
  return m ? (m[1] || "E").toUpperCase() + m[2]!.padStart(4, "0") : null;
}

/** The entry for `code`, or null if there is none. */
export function explain(code: string): string | null {
  const lines = readFileSync(PAGE, "utf8").split("\n");
  const start = lines.findIndex((l) => l.startsWith(`### ${code} `));
  if (start < 0) return null;
  const out = [lines[start]!.replace(/^### /, "").replace(" — ", ": ")];
  let inCode = false;
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("```")) {
      inCode = !inCode;
      continue;
    }
    if (!inCode && /^#{1,3} /.test(line)) break;
    out.push(inCode ? (line === "" ? "" : `    ${line}`) : plain(line));
  }
  return out.join("\n").trimEnd() + "\n";
}

/** Without the marks for bold text, and with the text of a link instead of the link. */
function plain(line: string): string {
  return line.replace(/\*\*([^*]+)\*\*/g, "$1").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
}
