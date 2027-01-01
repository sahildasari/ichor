// The packages of a project as they are on disk (SPEC.md §4 "Packages"). Nothing here goes online:
// `ichor add` (add.ts) puts packages into `.ichor/packages/`, and a build only reads them there,
// after comparing every file with the hash in `ichor.lock`.

import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Diagnostics, Span } from "./diag.ts";
import { SourceFile, fileProblem } from "./diag.ts";
import { readSourceText, shownPath } from "./files.ts";
import type { Dependency, Lock, Manifest } from "./manifest.ts";
import { readLock, readManifest } from "./manifest.ts";
import { hostMethods } from "./driver.ts";
import type { FoundPackage, PackageSet } from "./modules.ts";
import { projectRoot } from "./modules.ts";

export const PACKAGES = join(".ichor", "packages");
let knownPermissions: ReadonlyMap<string, string[]> | null = null;
export type Files = Map<string, Uint8Array>;

/** The same for the same names and contents, whatever the order. */
export function hashFiles(files: Files): string {
  const h = createHash("sha256");
  for (const path of [...files.keys()].sort()) {
    const data = files.get(path)!;
    h.update(`${path}\0${data.length}\0`);
    h.update(data);
  }
  return `sha256:${h.digest("hex")}`;
}

/** Every file below `dir`, by its path from there. Throws on anything but files and directories. */
export function readTree(dir: string): Files {
  const files: Files = new Map();
  const walk = (below: string): void => {
    for (const name of readdirSync(join(dir, below)).sort()) {
      const path = below === "" ? name : `${below}/${name}`;
      const st = lstatSync(join(dir, path));
      if (st.isDirectory()) walk(path);
      else if (st.isFile()) files.set(path, readFileSync(join(dir, path)));
      else throw new Error(`\`${path}\` is not a file`);
    }
  };
  walk("");
  return files;
}

export function readFileFor(path: string, diags: Diagnostics): SourceFile | null {
  if (!existsSync(path)) return null;
  try {
    return new SourceFile(shownPath(path), readSourceText(path));
  } catch (e) {
    diags.error("E0205", `cannot read \`${shownPath(path)}\`: ${fileProblem(e)}`, null);
    return null;
  }
}

/** The project that an entry file belongs to. A file of an installed package belongs to the project it is installed in. */
export function projectOf(entryPath: string): { root: string; entryPackage: string | null } {
  const root = projectRoot(entryPath);
  const project = dirname(dirname(dirname(root)));
  return root === join(project, PACKAGES, basename(root)) ? { root: project, entryPackage: basename(root) } : { root, entryPackage: null };
}

export interface Installed {
  manifest: Manifest;
  lock: Lock;
  /** holds one directory per package */
  dir: string;
  entryPackage: string | null;
  /** let the project import every package, also those that only packages depend on */
  all?: boolean;
}

export function packageSet(of: Installed, diags: Diagnostics): PackageSet {
  const checked = new Map<string, Manifest | null>();
  /** The manifest of an installed package, once its files are known to be the locked ones. */
  const open = (name: string, span: Span | null, wanted: Dependency | undefined): Manifest | null => {
    const locked = of.lock.get(name);
    if (locked === undefined || (wanted !== undefined && (wanted.git !== locked.git || wanted.rev !== locked.rev))) {
      diags.error("E0205", `the package \`${name}\` in \`ichor.toml\` is not the one in \`ichor.lock\``, span, "run `ichor add`");
      return null;
    }
    const known = checked.get(name);
    if (known !== undefined) return known;
    checked.set(name, null);
    const dir = join(of.dir, name);
    if (!existsSync(dir)) {
      diags.error("E0205", `the package \`${name}\` is not installed`, span, "run `ichor add` to download it");
      return null;
    }
    let hash: string;
    try {
      hash = hashFiles(readTree(dir));
    } catch (e) {
      hash = fileProblem(e);
    }
    if (hash !== locked.hash) {
      diags.error("E0205", `the files of the package \`${name}\` are not the ones in \`ichor.lock\``, span, `delete \`${shownPath(dir)}\` and run \`ichor add\` to get them again`);
      return null;
    }
    const file = readFileFor(join(dir, "ichor.toml"), diags);
    const manifest = file === null ? null : readManifest(file, diags, (knownPermissions ??= hostMethods()));
    checked.set(name, manifest);
    return manifest;
  };
  return {
    entryPackage: of.entryPackage,
    onlyPackages: of.all === true,
    find(from: string | null, name: string, span: Span): FoundPackage {
      const wanted = from === null ? (of.all ? of.lock : of.manifest.dependencies).get(name) : open(from, span, of.manifest.dependencies.get(from))?.dependencies.get(name);
      if (wanted === undefined) return "none";
      // The project's explicit version wins over the versions its packages ask for (see
      // `ichor add`). Once that override is removed, however, this requester decides.
      return open(name, span, of.manifest.dependencies.get(name) ?? wanted) === null ? "broken" : { dir: join(of.dir, name) };
    },
    allowed: (name) => of.manifest.permissions.get(name) ?? [],
  };
}

/** The packages for a program, or null if its project has none. */
export function openPackages(entryPath: string, diags: Diagnostics): PackageSet | null {
  const { root, entryPackage } = projectOf(entryPath);
  const file = readFileFor(join(root, "ichor.toml"), diags);
  if (file === null) return null;
  const manifest = readManifest(file, diags, (knownPermissions ??= hostMethods()));
  if (manifest.dependencies.size === 0) return null;
  const lock = readFileFor(join(root, "ichor.lock"), diags);
  return packageSet({ manifest, lock: lock === null ? new Map() : readLock(lock, diags), dir: join(root, PACKAGES), entryPackage }, diags);
}
