// Loading the modules of a program (SPEC.md §4 "Modules").
//
// One file is one module. Starting from the entry file, every `import a.b` is resolved to
// `<project root>/a/b.ic` (`std.*` to the `std/` directory shipped with the compiler), parsed
// once, and followed in turn; cycles are fine. `std/prelude.ic` is loaded into every program.
// The result is the list of parsed modules plus, for each `import` item, the module it names;
// name resolution itself happens in check_decl.ts.

import type { Diagnostics } from "./diag.ts";
import { SourceFile, fileProblem } from "./diag.ts";
import { absolute, dirname, exists, isFile, join, readSourceText, realPath, shownPath } from "./files.ts";
import type * as A from "./ast.ts";
import { parseSource } from "./parser.ts";

export interface LoadedModule {
  /** dotted name: "main" for the entry file, else the import path that first named it */
  name: string;
  /** absolute, symlink-free path: the identity of the module */
  realPath: string;
  file: SourceFile;
  ast: A.Module;
  isPrelude: boolean;
  /** the module each `import` item of this file refers to (absent when it was not found) */
  imports: Map<A.Item, LoadedModule>;
}

export interface LoadResult {
  /** the prelude first (when there is one), then the entry module, then the others in load order */
  modules: LoadedModule[];
  entry: LoadedModule;
  prelude: LoadedModule | null;
}

type ImportItem = Extract<A.Item, { kind: "Import" }>;

/** The directory holding `ichor.toml` at or above the entry file, else the entry file's directory. */
export function projectRoot(entryPath: string): string {
  const start = dirname(absolute(entryPath));
  for (let dir = start; ; dir = dirname(dir)) {
    if (exists(join(dir, "ichor.toml"))) return dir;
    if (dirname(dir) === dir) return start;
  }
}

/**
 * Parses the entry file and everything it imports. Returns null if the entry file cannot be
 * read (reported as E0203). Problems in imports are reported and loading goes on.
 *
 * `sources` (used by the language server) maps an absolute or resolved path to the text the
 * file should have instead of what is on disk; a path that only exists there still loads.
 */
export function loadProgram(entryPath: string, stdDir: string, diags: Diagnostics, sources?: ReadonlyMap<string, string>): LoadResult | null {
  const byPath = new Map<string, LoadedModule>();
  const order: LoadedModule[] = [];
  const root = projectRoot(entryPath);
  const preludePath = join(stdDir, "prelude.ic");

  const load = (displayPath: string, name: string, isPrelude: boolean): LoadedModule | null => {
    const resolved = absolute(displayPath);
    let real: string;
    try {
      real = realPath(displayPath);
    } catch {
      real = resolved;
    }
    const overlay = sources?.get(real) ?? sources?.get(resolved) ?? sources?.get(displayPath);
    let text: string;
    try {
      text = overlay ?? readSourceText(real);
    } catch (e) {
      if (overlay !== undefined) {
        // a file the editor has but the disk does not (yet)
        text = overlay;
      } else {
        diags.error("E0203", `cannot read \`${displayPath}\`: ${fileProblem(e)}`, null);
        return null;
      }
    }
    const known = byPath.get(real);
    if (known) return known;
    const file = new SourceFile(displayPath, text);
    const mod: LoadedModule = { name, realPath: real, file, ast: parseSource(file, diags), isPrelude, imports: new Map() };
    byPath.set(real, mod);
    order.push(mod);
    for (const item of mod.ast.items) {
      if (item.kind === "Import") follow(mod, item);
    }
    return mod;
  };

  const follow = (from: LoadedModule, item: ImportItem): void => {
    const segs = item.path.map((p) => p.name);
    const dotted = segs.join(".");
    const isStd = segs[0] === "std" && segs.length > 1;
    const rel = (isStd ? segs.slice(1) : segs).join("/") + ".ic";
    const path = join(isStd ? stdDir : root, rel);
    if (!isFile(path)) {
      diags.error(
        "E0203",
        `import not found: there is no module \`${dotted}\``,
        item.span,
        isStd ? `the standard library has no \`${rel}\`` : `looked for \`${rel}\` in \`${root}\``,
      );
      return;
    }
    const target = load(shownPath(path), dotted, realSame(path, preludePath));
    if (target !== null) from.imports.set(item, target);
  };

  const realSame = (a: string, b: string): boolean => {
    try {
      return realPath(a) === realPath(b);
    } catch {
      return false;
    }
  };

  let prelude: LoadedModule | null = null;
  if (isFile(preludePath)) prelude = load(preludePath, "std.prelude", true);
  const entry = load(entryPath, "main", false);
  if (entry === null) return null;
  if (prelude !== null && entry === prelude) entry.name = "std.prelude";
  return { modules: order, entry, prelude };
}
