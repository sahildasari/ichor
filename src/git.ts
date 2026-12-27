// Fetching packages with the `git` command. Used by `ichor add` and nothing else: no other command
// goes online (SPEC.md §4 "Packages"). Nothing is ever checked out: files are read out of a
// repository of our own in a temporary directory, so no hook, filter or submodule of a package runs.

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileProblem } from "./diag.ts";
import { isCommit } from "./manifest.ts";
import type { Files } from "./packages.ts";

export class FetchError extends Error {}

function git(args: string[], input?: string): Buffer {
  const env = { ...process.env };
  // set when a hook or an alias of git calls us: they are about another repository
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR", "GIT_NAMESPACE"]) delete env[name];
  Object.assign(env, { GIT_ALLOW_PROTOCOL: "https:ssh:file", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" });
  const r = spawnSync("git", args, { env, input: input ?? "", maxBuffer: 1 << 28 });
  if (r.error) throw new FetchError(`cannot run \`git\`, which \`ichor add\` needs: ${fileProblem(r.error)}`);
  if (r.status !== 0) {
    const said = r.stderr.toString("utf8").trim().split("\n").filter((l) => l !== "");
    throw new FetchError(said.find((l) => /^(fatal|error|remote):/.test(l)) ?? said[0] ?? `git ended with status ${r.status}`);
  }
  return r.stdout;
}

/** The highest version among the tags `v1.2.3` and `1.2.3`; pre-releases such as `v2.0.0-rc1` do not count. */
export function newestVersion(tags: string[]): string | null {
  const parts = (t: string): number[] => t.replace(/^v/, "").split(".").map(Number);
  const versions = tags.filter((t) => /^v?\d+\.\d+\.\d+$/.test(t));
  versions.sort((a, b) => {
    const [x, y] = [parts(a), parts(b)];
    return x[0]! - y[0]! || x[1]! - y[1]! || x[2]! - y[2]!;
  });
  return versions.at(-1) ?? null;
}

/** The newest version of the repository, or its current commit if it has no versions. */
export function newestRev(address: string): string {
  const refs = git(["ls-remote", "--", address]).toString("utf8").trim().split("\n").map((l) => l.split("\t"));
  const newest = newestVersion(refs.flatMap(([, ref]) => (ref?.startsWith("refs/tags/") ? [ref.slice(10).replace(/\^\{\}$/, "")] : [])));
  const head = refs.find(([, ref]) => ref === "HEAD")?.[0];
  if (newest === null && head === undefined) throw new FetchError("the repository is empty");
  return newest ?? head!;
}

/**
 * The files of a package at a tag or commit: `ichor.toml`, the modules that an `import` can name,
 * and licences. `tests/`, `examples/` and everything else stay behind.
 */
export function fetchPackage(address: string, rev: string): { commit: string; files: Files } {
  const dir = mkdtempSync(join(tmpdir(), "ichor-add-"));
  try {
    const at = `--git-dir=${dir}`;
    git(["init", "-q", "--bare", "--template=", dir]);
    git([at, "fetch", "-q", "--depth=1", "--no-tags", "--no-recurse-submodules", "--", address, isCommit(rev) ? rev : `refs/tags/${rev}`]);
    const commit = git([at, "rev-parse", "FETCH_HEAD^{commit}"]).toString("utf8").trim();
    const files: Files = new Map();
    for (const line of git([at, "ls-tree", "-r", "-z", commit]).toString("utf8").split("\0")) {
      const m = /^100\d{3} blob ([0-9a-f]+)\t([\s\S]*)$/.exec(line);
      if (m !== null && belongs(m[2]!)) files.set(m[2]!, git([at, "cat-file", "blob", m[1]!]));
    }
    return { commit, files };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function belongs(path: string): boolean {
  if (path === "ichor.toml" || /^(LICEN[CS]E|COPYING|NOTICE)[\w.-]*$/.test(path)) return true;
  return /^([a-z_][A-Za-z0-9_]*\/)*[a-z_][A-Za-z0-9_]*\.ic$/.test(path) && !/^(tests|examples)\//.test(path);
}
