// `ichor add` has to leave the old project usable when a filesystem write fails.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { mock, test } from "node:test";

let failOnce = null;
const write = fs.writeFileSync;
mock.module("node:fs", {
  exports: {
    ...Object.fromEntries(Object.entries(fs).filter(([name]) => name !== "constants" && name !== "promises")),
    writeFileSync(path, ...args) {
      if (failOnce !== null && String(path).endsWith(failOnce)) {
        failOnce = null;
        throw Object.assign(new Error("permission denied"), { code: "EACCES", path });
      }
      return write(path, ...args);
    },
  },
});

const { add, AddError } = await import("../../src/add.ts");

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
}
function application() {
  const root = fs.mkdtempSync(join(tmpdir(), "ichor-add-test-"));
  git(root, "init", "repo");
  git(join(root, "repo"), "config", "user.name", "Ichor tests");
  git(join(root, "repo"), "config", "user.email", "ichor@localhost");
  const version = (rev) => {
    fs.writeFileSync(join(root, "repo", "ichor.toml"), 'name = "p"\n');
    fs.writeFileSync(join(root, "repo", "lib.ic"), `pub fn value() -> i64 { ${rev === "v1" ? 1 : 2} }\n`);
    git(join(root, "repo"), "add", ".");
    git(join(root, "repo"), "commit", "-m", rev);
    git(join(root, "repo"), "tag", rev);
  };
  version("v1");
  const app = fs.mkdtempSync(join(root, "app-"));
  return { root, app, address: `file://${join(root, "repo")}`, version };
}
const options = {
  rev: null,
  allow: null,
  out() {},
  report(diags) { throw new Error(diags.render()); },
};
function install(app, address, rev = null) {
  const cwd = process.cwd();
  process.chdir(app);
  try {
    assert.throws(() => add({ ...options, what: address, rev }), (error) => {
      assert.ok(error instanceof AddError);
      assert.match(error.message, /permission denied/);
      return true;
    });
  } finally {
    process.chdir(cwd);
  }
}

test("a failed first write leaves no partially installed project", () => {
  const { root, app, address } = application();
  fs.writeFileSync(join(app, "ichor.toml"), `[dependencies]\np = { git = "${address}", rev = "v1" }\n`);
  failOnce = "ichor.lock";
  try {
    install(app, null);
    assert.equal(fs.existsSync(join(app, ".ichor")), false);
    assert.deepEqual(readFileSync(join(app, "ichor.toml"), "utf8"), `[dependencies]\np = { git = "${address}", rev = "v1" }\n`);
    assert.equal(fs.existsSync(join(app, "ichor.lock")), false);
  } finally {
    failOnce = null;
    rmSync(root, { recursive: true, force: true });
  }
});

for (const failedFile of ["ichor.lock", "ichor.toml"]) {
test(`a failed upgrade through ${failedFile} restores the previous package and configuration`, () => {
  const { root, app, address, version } = application();
  const cwd = process.cwd();
  process.chdir(app);
  try {
    assert.equal(add({ ...options, what: address, rev: "v1" }), 0);
    version("v2");
    const before = fs.readFileSync(join(app, "ichor.lock"), "utf8");
    const beforeToml = fs.readFileSync(join(app, "ichor.toml"), "utf8");
    failOnce = failedFile;
    install(app, address, "v2");
    assert.equal(readFileSync(join(app, "ichor.lock"), "utf8"), before);
    assert.equal(readFileSync(join(app, "ichor.toml"), "utf8"), beforeToml);
    assert.match(fs.readFileSync(join(app, ".ichor", "packages", "p", "lib.ic"), "utf8"), /\{ 1 \}/);
  } finally {
    failOnce = null;
    process.chdir(cwd);
    rmSync(root, { recursive: true, force: true });
  }
});
}
