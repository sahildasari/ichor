// `ichor add`: the one command that goes online (SPEC.md §4 "Packages"). It works out which
// packages the project needs, downloads those that are not there, checks them, shows what they can
// reach, asks, and only then changes the project: `.ichor/packages/`, `ichor.lock`, `ichor.toml`.

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Audit } from "./audit.ts";
import { auditPackage, notAllowed, renderAudit } from "./audit.ts";
import { Diagnostics, SourceFile, fileProblem } from "./diag.ts";
import { checkFile, hostMethods } from "./driver.ts";
import { shownPath } from "./files.ts";
import { FetchError, fetchPackage, newestRev } from "./git.ts";
import { readLine } from "./input.ts";
import type { Dependency, Lock, Manifest } from "./manifest.ts";
import { badAddress, badRev, readLock, readManifest } from "./manifest.ts";
import { projectRoot } from "./modules.ts";
import type { Files } from "./packages.ts";
import { PACKAGES, hashFiles, packageSet, readFileFor, readTree } from "./packages.ts";
import { quote, setEntry } from "./toml.ts";

/** The user has to do something about it: printed as `error: ..`, exit status 1. */
export class AddError extends Error {}

interface Pack extends Dependency {
  commit: string;
  hash: string;
  files: Files;
  manifest: Manifest;
  /** who asked for it, for messages */
  by: string;
}

export interface AddOptions {
  /** an address, the name of a dependency, or null: only make everything match `ichor.toml` */
  what: string | null;
  rev: string | null;
  /** permissions to grant without asking */
  allow: string[] | null;
  out(text: string): void;
  report(diags: Diagnostics): void;
}

export function add(o: AddOptions): number {
  try {
    return addInProject(o);
  } catch (e) {
    if (e instanceof AddError) throw e;
    if (e !== null && typeof e === "object" && "code" in e && typeof e.code === "string") {
      throw new AddError(`cannot update the project packages: ${fileProblem(e)}`);
    }
    throw e;
  }
}

function addInProject(o: AddOptions): number {
  const root = projectRoot(resolve("main.ic"));
  const tomlPath = join(root, "ichor.toml");
  const installed = join(root, PACKAGES);
  const diags = new Diagnostics();
  const file = readFileFor(tomlPath, diags) ?? new SourceFile(shownPath(tomlPath), "");
  const manifest = readManifest(file, diags, hostMethods());
  const lockFile = readFileFor(join(root, "ichor.lock"), diags);
  const lock: Lock = lockFile === null ? new Map() : readLock(lockFile, diags);
  if (diags.hasErrors()) {
    o.report(diags);
    return 1;
  }

  unchanged(lock, installed);

  let fetched: { git: string; rev: string; pack: Pack } | null = null;
  if (o.what !== null) {
    const known = manifest.dependencies.get(o.what);
    const git = known?.git ?? o.what;
    if (known === undefined && !o.what.includes("://")) throw new AddError(`\`ichor.toml\` has no dependency \`${o.what}\`; to add a package, give its address: \`ichor add https://..\``);
    const bad = badAddress(git) ?? (o.rev === null ? null : badRev(o.rev));
    if (bad !== null) throw new AddError(bad);
    const rev = o.rev ?? online(git, () => newestRev(git));
    const name = known !== undefined ? o.what : ((fetched = { git, rev, pack: download(git, rev, null, "ichor.toml") }), fetched.pack.manifest.name!);
    const other = manifest.dependencies.get(name);
    if (other !== undefined && other.git !== git) throw new AddError(`\`ichor.toml\` already has another package named \`${name}\`, from ${other.git}`);
    manifest.dependencies.set(name, { git, rev });
  }

  const packs = resolveAll(manifest, lock, installed, fetched);
  const next: Lock = new Map([...packs].sort(([a], [b]) => (a < b ? -1 : 1)).map(([n, p]) => [n, { git: p.git, rev: p.rev, commit: p.commit, hash: p.hash }]));

  // everything is tried out in a directory of its own, so that a refusal leaves no trace
  const staging = join(root, ".ichor", `new-${process.pid}`);
  try {
    for (const [name, p] of packs) {
      for (const [path, data] of p.files) {
        const to = join(staging, name, path);
        mkdirSync(dirname(to), { recursive: true });
        writeFileSync(to, data);
      }
    }
    const audits = examine(root, staging, installed, manifest, next, packs, o);
    if (audits === null) return 1;

    const permissions = new Map<string, string[]>();
    const more: Audit["accesses"] = [];
    for (const [name, a] of audits) {
      const had = manifest.permissions.get(name) ?? [];
      const extra = notAllowed(a, had);
      const useful = had.filter((h) => a.accesses.some((x) => h === x.iface || h === `${x.iface}.${x.method}`));
      permissions.set(name, [...useful, ...[...new Set(extra.map((x) => `${x.iface}.${x.method}`))].sort()]);
      more.push(...extra);
      const p = packs.get(name)!;
      const before = lock.get(name);
      if (before !== undefined && before.commit === p.commit && extra.length === 0) continue;
      const from = before !== undefined && before.rev !== p.rev ? `${before.rev} -> ` : "";
      o.out(`${name} ${from}${p.rev}${p.rev === p.commit ? "" : ` (commit ${p.commit.slice(0, 12)})`}\n`);
      if (extra.length > 0) {
        o.out(before === undefined ? "It can reach:\n\n" : "It can reach something that is not allowed yet:\n\n");
        o.out(renderAudit({ accesses: extra, unused: [] }) + "\n");
      } else o.out(a.accesses.length === 0 ? "It reaches nothing outside the program.\n\n" : "It reaches nothing that is not allowed already.\n\n");
    }
    if (more.length > 0 && !agreed(o, more)) {
      o.out("Nothing was changed.\n");
      return 1;
    }

    const text = renderToml(tomlPath, manifest, permissions);
    install(root, installed, staging, packs.size, lockFile?.text ?? null, existsSync(tomlPath) ? file.text : null, renderLock(next), text);
    o.out(packs.size === 0 ? "The project uses no packages.\n" : `${packs.size} ${packs.size === 1 ? "package is" : "packages are"} ready.\n`);
    return 0;
  } finally {
    rmSync(staging, { recursive: true, force: true });
    const own = join(root, ".ichor");
    if (existsSync(own) && readdirSync(own).length === 0) rmdirSync(own);
  }
}

function renderToml(tomlPath: string, manifest: Manifest, permissions: ReadonlyMap<string, string[]>): string {
  let text = existsSync(tomlPath) ? readFileSync(tomlPath, "utf8") : "";
  for (const [name, d] of manifest.dependencies) {
    const old = readManifest(new SourceFile("", text), new Diagnostics()).dependencies.get(name);
    if (old?.git !== d.git || old.rev !== d.rev) text = setEntry(text, "dependencies", name, `{ git = ${quote(d.git)}, rev = ${quote(d.rev)} }`);
  }
  for (const name of manifest.permissions.keys()) if (!permissions.has(name)) text = setEntry(text, "permissions", name, null);
  for (const [name, list] of permissions) {
    const had = manifest.permissions.get(name) ?? [];
    if (list.length === had.length && list.every((p, i) => p === had[i])) continue;
    text = setEntry(text, "permissions", name, list.length === 0 ? null : `[${list.map(quote).join(", ")}]`);
  }
  return text;
}

/** Exchange the installed packages for the checked ones, without losing the old project on a write error. */
function install(root: string, installed: string, staging: string, packages: number, oldLock: string | null, oldToml: string | null, lock: string, toml: string): void {
  const backup = join(dirname(installed), `old-${process.pid}`);
  const hadInstalled = existsSync(installed);
  let failed = false;
  if (hadInstalled) renameSync(installed, backup);
  try {
    if (packages > 0) renameSync(staging, installed);
    if (packages > 0 || oldLock !== null) writeFileSync(join(root, "ichor.lock"), lock);
    if (toml !== (oldToml ?? "")) writeFileSync(join(root, "ichor.toml"), toml);
  } catch (e) {
    failed = true;
    const why = fileProblem(e);
    try {
      rmSync(installed, { recursive: true, force: true });
      if (hadInstalled) renameSync(backup, installed);
      restore(join(root, "ichor.lock"), oldLock);
      restore(join(root, "ichor.toml"), oldToml);
    } catch (recovery) {
      throw new AddError(`cannot update the project packages: ${why}; restoring the previous files also failed: ${fileProblem(recovery)}`);
    }
    throw new AddError(`cannot update the project packages: ${why}; the previous files were kept.`);
  } finally {
    if (!failed) rmSync(backup, { recursive: true, force: true });
  }
}

function restore(path: string, text: string | null): void {
  if (text === null) rmSync(path, { force: true });
  else writeFileSync(path, text);
}

function online<T>(address: string, f: () => T): T {
  try {
    return f();
  } catch (e) {
    if (e instanceof FetchError) throw new AddError(`cannot get ${address}: ${e.message}`);
    throw e;
  }
}

/** Fetches a package, at the commit `locked` if there is one, and reads its `ichor.toml`. */
function download(git: string, rev: string, locked: { commit: string; hash: string } | null, by: string): Pack {
  const got = online(git, () => fetchPackage(git, locked?.commit ?? rev));
  const hash = hashFiles(got.files);
  if (locked !== null && hash !== locked.hash) throw new AddError(`the files of ${git} at ${rev} are not the ones in \`ichor.lock\``);
  return opened({ git, rev, commit: got.commit, hash, files: got.files, by });
}

function opened(p: Omit<Pack, "manifest">): Pack {
  const where = `${p.git} at ${p.rev}`;
  const toml = p.files.get("ichor.toml");
  if (toml === undefined) throw new AddError(`${where} is not a package: it has no \`ichor.toml\``);
  const diags = new Diagnostics();
  const manifest = readManifest(new SourceFile("ichor.toml", Buffer.from(toml).toString("utf8")), diags, hostMethods());
  if (diags.hasErrors()) throw new AddError(`the \`ichor.toml\` of ${where} is wrong\n${diags.render()}`);
  if (manifest.name === null) throw new AddError(`${where} is not a package: its \`ichor.toml\` has no \`name\``);
  return { ...p, manifest };
}

/** All packages the project needs, one of each name. */
function resolveAll(root: Manifest, lock: Lock, installed: string, fetched: { git: string; rev: string; pack: Pack } | null): Map<string, Pack> {
  const packs = new Map<string, Pack>();
  const queue = [...root.dependencies].map(([name, d]) => ({ name, d, by: "ichor.toml" }));
  for (let at = 0; at < queue.length; at++) {
    const { name, d, by } = queue[at]!;
    const known = packs.get(name);
    if (known !== undefined) {
      if (known.git !== d.git) throw new AddError(`two different packages are named \`${name}\`: ${known.git} (for ${known.by}) and ${d.git} (for ${by})`);
      // what the project itself asks for comes first and counts
      if (known.rev !== d.rev && known.by !== "ichor.toml") {
        throw new AddError(`${known.by} needs \`${name}\` ${known.rev} and ${by} needs ${d.rev}: choose one with \`ichor add ${d.git} --rev ..\``);
      }
      continue;
    }
    if (by !== "ichor.toml" && !d.git.startsWith("https://") && !(d.git.startsWith("file://") && packs.get(by)!.git.startsWith("file://"))) {
      throw new AddError(`\`${by}\` depends on ${d.git}: packages may only depend on \`https://\` addresses`);
    }
    const l = lock.get(name);
    const locked = l !== undefined && l.git === d.git && l.rev === d.rev ? l : null;
    const pack = (locked === null ? null : fromDisk(join(installed, name), { ...locked, by })) ??
      (fetched !== null && locked === null && fetched.git === d.git && fetched.rev === d.rev ? fetched.pack : download(d.git, d.rev, locked, by));
    if (pack.manifest.name !== name) throw new AddError(`${d.git} is named \`${pack.manifest.name}\`, not \`${name}\``);
    packs.set(name, pack);
    for (const [n, dep] of pack.manifest.dependencies) queue.push({ name: n, d: dep, by: name });
  }
  return packs;
}

/** The installed copy, if there is one (`unchanged` has seen that it is the locked one). */
function fromDisk(dir: string, p: Omit<Pack, "manifest" | "files">): Pack | null {
  return existsSync(dir) ? opened({ ...p, files: readTree(dir) }) : null;
}

/** Installed packages are about to be replaced: somebody's changes to them are not thrown away. */
function unchanged(lock: Lock, installed: string): void {
  for (const [name, l] of lock) {
    const dir = join(installed, name);
    if (!existsSync(dir)) continue;
    let hash = "";
    try {
      hash = hashFiles(readTree(dir));
    } catch {
      // something that is no file: not what was installed
    }
    if (hash !== l.hash) throw new AddError(`the files in \`${shownPath(dir)}\` were changed; delete that directory to download them again`);
  }
}

/** Checks every module of every package and works out what each package can reach; null (reported) on errors. */
function examine(root: string, dir: string, installed: string, manifest: Manifest, lock: Lock, packs: Map<string, Pack>, o: AddOptions): Map<string, Audit> | null {
  const imports = [...packs].flatMap(([name, p]) =>
    [...p.files.keys()].filter((f) => f.endsWith(".ic")).map((f) => (f === "lib.ic" ? name : `${name}.${f.slice(0, -3).replaceAll("/", ".")}`)),
  );
  // a program that imports them all; it exists in memory only
  const entry = join(root, "ichor add");
  const text = imports.map((m, i) => `import ${m} as m${i}\n`).join("");
  const fe = checkFile(entry, "library", new Map([[entry, text]]), (_, diags) => ({
    ...packageSet({ manifest, lock, dir, entryPackage: null, all: true }, diags),
    allowed: () => [...hostMethods().keys()],
  }));
  // name the files as they will be called once they are installed
  const files = new Set([...fe.diags.list.map((d) => d.span?.file), ...(fe.program?.modules.map((m) => m.file) ?? [])]);
  for (const f of files) if (f?.path.startsWith(shownPath(dir))) f.path = shownPath(installed) + f.path.slice(shownPath(dir).length);
  if (fe.diags.hasErrors() || fe.program === null) {
    o.report(fe.diags);
    return null;
  }
  return new Map([...packs.keys()].map((name) => [name, auditPackage(fe.program!, name)]));
}

function agreed(o: AddOptions, more: Audit["accesses"]): boolean {
  if (o.allow !== null) {
    const rest = notAllowed({ accesses: more, unused: [] }, o.allow);
    if (rest.length === 0) return true;
    o.out(`\`--allow\` does not cover ${[...new Set(rest.map((a) => `${a.iface}.${a.method}`))].sort().join(", ")}.\n`);
    return false;
  }
  o.out("Allow this? [y/N] ");
  const answer = readLine();
  if (answer === null) o.out("\n");
  return /^\s*(y|yes)\s*$/i.test(answer ?? "");
}

function renderLock(lock: Lock): string {
  const parts = ["# Written by `ichor add`. Keep it with the project, and do not edit it.\n"];
  for (const [name, l] of lock) {
    parts.push(`\n[${name}]\ngit = ${quote(l.git)}\nrev = ${quote(l.rev)}\ncommit = ${quote(l.commit)}\nhash = ${quote(l.hash)}\n`);
  }
  return parts.join("");
}
