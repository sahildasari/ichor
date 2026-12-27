// Loading the modules of a program (SPEC.md §4 "Modules").
//
// One file is one module. Starting from the entry file, every `import a.b` is resolved to
// `<project root>/a/b.ic` (`std.*` to the `std/` directory shipped with the compiler), parsed
// once, and followed in turn; cycles are fine. `std/prelude.ic` is loaded into every program.
// The result is the list of parsed modules plus, for each `import` item, the module it names;
// name resolution itself happens in check_decl.ts.

import type { Diagnostics, Span } from "./diag.ts";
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
  /** the package it belongs to; null for the program's own modules and the standard library */
  pkg: string | null;
  /** the module each `import` item of this file refers to (absent when it was not found) */
  imports: Map<A.Item, LoadedModule>;
}

export interface LoadResult {
  /** the prelude first (when there is one), then the entry module, then the others in load order */
  modules: LoadedModule[];
  entry: LoadedModule;
  prelude: LoadedModule | null;
}

/** `none`: nothing of that name is depended on. `broken`: it is, but cannot be used, which has been reported. */
export type FoundPackage = "none" | "broken" | { dir: string };

/** The packages a program may import from (packages.ts; the website has none). */
export interface PackageSet {
  /** the package the entry file itself belongs to */
  entryPackage: string | null;
  /** the entry file imports packages only (the one `ichor add` makes up) */
  onlyPackages: boolean;
  /** what `name` means at the start of an import in the package `from` (null: the program itself) */
  find(from: string | null, name: string, span: Span): FoundPackage;
  /** the permissions `ichor.toml` grants to a package */
  allowed(name: string): string[];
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
export function loadProgram(entryPath: string, stdDir: string, diags: Diagnostics, sources?: ReadonlyMap<string, string>, packages: PackageSet | null = null): LoadResult | null {
  const byPath = new Map<string, LoadedModule>();
  const order: LoadedModule[] = [];
  const root = projectRoot(entryPath);
  const preludePath = join(stdDir, "prelude.ic");

  const load = (displayPath: string, name: string, isPrelude: boolean, pkg: string | null, pkgRoot: string): LoadedModule | null => {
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
    const mod: LoadedModule = { name, realPath: real, file, ast: parseSource(file, diags), isPrelude, pkg, imports: new Map() };
    byPath.set(real, mod);
    order.push(mod);
    for (const item of mod.ast.items) {
      if (item.kind === "Import") follow(mod, item, pkgRoot);
    }
    return mod;
  };

  /** `here`: where the modules of the importing package are */
  const follow = (from: LoadedModule, item: ImportItem, here: string): void => {
    const segs = item.path.map((p) => p.name);
    const dotted = segs.join(".");
    const isStd = segs[0] === "std" && segs.length > 1;
    const rel = (isStd ? segs.slice(1) : segs).join("/") + ".ic";
    const found = isStd || packages === null ? "none" : packages.find(from.pkg, segs[0]!, item.span);
    if (found === "broken") return;
    if (found !== "none") {
      // `import textkit` is its `lib.ic`, `import textkit.words` its `words.ic`
      const inside = (segs.length === 1 ? "lib" : segs.slice(1).join("/")) + ".ic";
      if (!(packages!.onlyPackages && from.pkg === null) && isFile(join(here, rel))) {
        diags.error("E0204", `\`${dotted}\` is both a file of this project and part of the package \`${segs[0]}\``, item.span, `rename \`${rel}\``);
        return;
      }
      const file = join(found.dir, inside);
      if (!isFile(file)) {
        diags.error("E0203", `import not found: the package \`${segs[0]}\` has no \`${inside}\``, item.span, `looked in \`${shownPath(found.dir)}\``);
        return;
      }
      const target = load(shownPath(file), dotted, false, segs[0]!, found.dir);
      if (target !== null) from.imports.set(item, target);
      return;
    }
    const path = join(isStd ? stdDir : here, rel);
    if (!isFile(path)) {
      diags.error(
        "E0203",
        `import not found: there is no module \`${dotted}\``,
        item.span,
        isStd ? `the standard library has no \`${rel}\`` : `looked for \`${rel}\` in \`${here}\``,
      );
      return;
    }
    const target = isStd
      ? load(shownPath(path), dotted, realSame(path, preludePath), null, stdDir)
      : load(shownPath(path), from.pkg === null ? dotted : `${from.pkg}.${dotted}`, realSame(path, preludePath), from.pkg, here);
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
  if (isFile(preludePath)) prelude = load(preludePath, "std.prelude", true, null, stdDir);
  const entry = load(entryPath, "main", false, packages?.entryPackage ?? null, root);
  if (entry === null) return null;
  if (prelude !== null && entry === prelude) entry.name = "std.prelude";
  return { modules: order, entry, prelude };
}
