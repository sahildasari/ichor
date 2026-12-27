// The front end as one call: load, parse and check a program. Used by driver.ts, and by the website,
// which runs it in the browser (site/lib/play.mjs).

import type { Module } from "./ast.ts";
import { checkProgram } from "./check_decl.ts";
import type { SourceFile } from "./diag.ts";
import { Diagnostics } from "./diag.ts";
import { loadProgram } from "./modules.ts";
import type { Program } from "./types.ts";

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

/** Parses and checks a program with everything it imports. Check `diags.hasErrors()` before using `program`. */
export function checkFile(path: string, mode: Mode, stdDir: string, sources?: ReadonlyMap<string, string>): Frontend {
  const diags = new Diagnostics();
  const loaded = loadProgram(path, stdDir, diags, sources);
  if (loaded === null) return { diags, file: null, ast: null, program: null };
  const fe: Frontend = { diags, file: loaded.entry.file, ast: loaded.entry.ast, program: null };
  // Syntax errors stop here: checking a tree with holes produces misleading follow-up errors.
  if (diags.hasErrors()) return fe;
  const program = checkProgram(loaded, diags, { tests: mode !== "run" });
  fe.program = program;
  const hasTests = loaded.entry.ast.items.some((i) => i.kind === "Test" || i.kind === "Prop");
  if (program.main === null && (mode === "run" || (mode === "check" && !hasTests))) {
    const named = program.entry.items.get("main");
    if (!named) {
      diags.error("E0307", `missing \`main\`: the program \`${path}\` has no \`fn main()\``, null);
    } else if (named.kind !== "fn") {
      diags.error("E0307", "`main` must be a function", named.span);
    }
  }
  return fe;
}
