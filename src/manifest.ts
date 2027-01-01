// What `ichor.toml` and `ichor.lock` say (SPEC.md §4 "Packages"). Problems are reported as E0205.

import type { Diagnostics } from "./diag.ts";
import { SourceFile } from "./diag.ts";
import { KEYWORDS } from "./lexer.ts";
import type { TomlEntry, TomlSection } from "./toml.ts";
import { TomlError, parseToml } from "./toml.ts";

export interface Dependency {
  git: string;
  rev: string;
}

export interface Manifest {
  file: SourceFile;
  name: string | null;
  version: string | null;
  dependencies: Map<string, Dependency>;
  /** package name to what it may reach: `Fs` or `Fs.read` */
  permissions: Map<string, string[]>;
}

export interface Locked extends Dependency {
  commit: string;
  hash: string;
}
export type Lock = Map<string, Locked>;

const COMMIT = /^[0-9a-f]{40}$/;

export function isCommit(rev: string): boolean {
  return COMMIT.test(rev);
}

export function badName(name: string): string | null {
  if (!/^[a-z][a-z0-9_]*$/.test(name) || KEYWORDS.has(name)) return `\`${name}\` cannot be the name of a package: use small letters, digits and \`_\`, and no keyword`;
  return name === "std" ? "`std` is the standard library, so no package can have that name" : null;
}

/** Why this address cannot be used, or null. */
export function badAddress(git: string): string | null {
  if (!/^[!-~]+$/.test(git) || /["'\\]/.test(git)) return "the address of a package has plain ASCII characters only, and no spaces, quotes or `\\`";
  if (!/^(https|ssh|file):\/\/./.test(git)) return "the address of a package starts with `https://`, `ssh://` or `file://`";
  if (/^https:\/\/[^/]*@/.test(git)) return "leave the user name and password out of the address: it is written to files that others see";
  return null;
}

export function badRev(rev: string): string | null {
  return /^[0-9A-Za-z][\w.+/-]*$/.test(rev) && !rev.includes("..") ? null : `\`${rev}\` is not the name of a tag or a commit`;
}

type Problem = (message: string, e?: TomlEntry) => void;

function read(file: SourceFile, diags: Diagnostics, use: (sections: Map<string, TomlSection>, problem: Problem) => void): void {
  try {
    use(parseToml(file.text), (message, e) => diags.error("E0205", message, { file, start: e?.start ?? 0, end: e?.end ?? 0 }));
  } catch (e) {
    if (!(e instanceof TomlError)) throw e;
    diags.error("E0205", e.message, { file, start: e.start, end: e.end });
  }
}

/** The strings `keys` of a table; anything else in it, or one of them missing, is a problem. */
function strings(of: string, table: Map<string, TomlEntry>, keys: string[], optional: string[], problem: Problem, at?: TomlEntry): Record<string, string> | null {
  const out: Record<string, string> = {};
  let ok = true;
  for (const [key, e] of table) {
    if (!keys.includes(key) && !optional.includes(key)) problem(`${of} has no setting \`${key}\``, e);
    else if (typeof e.value !== "string") problem(`\`${key}\` has to be a string`, e);
    else {
      out[key] = e.value;
      continue;
    }
    ok = false;
  }
  for (const key of keys) {
    if (table.has(key)) continue;
    problem(`${of} needs \`${key}\``, at);
    ok = false;
  }
  return ok ? out : null;
}

function dependency(d: Record<string, string>, problem: Problem, e?: TomlEntry): void {
  const bad = badAddress(d.git!) ?? badRev(d.rev!);
  if (bad !== null) problem(bad, e);
}

export function readManifest(file: SourceFile, diags: Diagnostics, known?: ReadonlyMap<string, string[]>): Manifest {
  const m: Manifest = { file, name: null, version: null, dependencies: new Map(), permissions: new Map() };
  read(file, diags, (sections, problem) => {
    for (const [section, { entries, start }] of sections) {
      if (section === "") {
        const top = strings("`ichor.toml`", entries, [], ["name", "version"], problem);
        m.name = top?.name ?? null;
        m.version = top?.version ?? null;
        const bad = m.name === null ? null : badName(m.name);
        if (bad !== null) problem(bad, entries.get("name"));
        if (m.version !== null && !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(m.version)) problem('`version` has to look like "1.4.0"', entries.get("version"));
      } else if (section === "dependencies") {
        for (const [name, e] of entries) {
          const bad = badName(name);
          if (bad !== null) problem(bad, e);
          if (!(e.value instanceof Map)) {
            problem(`write \`${name} = { git = "https://..", rev = ".." }\``, e);
            continue;
          }
          const d = strings("a dependency", e.value, ["git", "rev"], [], problem, e);
          if (d === null) continue;
          dependency(d, problem, e);
          m.dependencies.set(name, { git: d.git!, rev: d.rev! });
        }
      } else if (section === "permissions") {
        for (const [name, e] of entries) {
          if (Array.isArray(e.value)) {
            m.permissions.set(name, e.value);
            for (const permission of e.value) {
              const [iface, method, more] = permission.split(".");
              const methods = known?.get(iface!);
              if (known !== undefined && (!methods || more !== undefined || (method !== undefined && !methods.includes(method)))) {
                problem(`there is no permission \`${permission}\` to give to \`${name}\`; there is ${[...known.keys()].join(", ")}, or a method such as \`Fs.read\``, e);
              }
            }
          } else problem(`write \`${name} = ["Fs.read"]\``, e);
        }
      } else {
        problem(`\`ichor.toml\` has no section \`[${section}]\``, { value: "", start, end: start + section.length + 2 });
      }
    }
  });
  return m;
}

export function readLock(file: SourceFile, diags: Diagnostics): Lock {
  const lock: Lock = new Map();
  read(file, diags, (sections, problem) => {
    for (const [name, { entries }] of sections) {
      if (name === "" && entries.size === 0) continue;
      const first = [...entries.values()][0];
      const bad = badName(name);
      if (bad !== null) problem(bad, first);
      const l = strings("an entry of `ichor.lock`", entries, ["git", "rev", "commit", "hash"], [], problem, first);
      if (l === null) continue;
      dependency(l, problem, first);
      if (!isCommit(l.commit!)) problem("`commit` has to be a full commit id", entries.get("commit"));
      lock.set(name, { git: l.git!, rev: l.rev!, commit: l.commit!, hash: l.hash! });
    }
  });
  return lock;
}
