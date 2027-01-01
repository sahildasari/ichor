import * as fs from "node:fs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const MAIN = fileURLToPath(new URL("../../src/main.ts", import.meta.url));
const SOURCE = 'fn main() { println("hi") }\n';

function ichor(dir, ...args) {
  return spawnSync(process.execPath, [MAIN, ...args], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, ICHOR_STRICT_C: "1" },
  });
}

test("build -o protects the source through path and link aliases", async t => {
  const aliases = ["./a.ic", "linked.c", "linked.hard"];
  for (const alias of aliases) {
    await t.test(alias, () => {
      const dir = fs.mkdtempSync(join(process.cwd(), ".test-build-"));
      try {
        fs.writeFileSync(join(dir, "a.ic"), SOURCE);
        if (alias.endsWith(".c")) fs.symlinkSync("a.ic", join(dir, alias));
        if (alias.endsWith(".hard")) fs.linkSync(join(dir, "a.ic"), join(dir, alias));
        const result = ichor(dir, "build", "a.ic", "-o", alias);
        assert.equal(result.status, 2, result.stderr);
        assert.match(result.stderr, /would overwrite the source/);
        assert.equal(fs.readFileSync(join(dir, "a.ic"), "utf8"), SOURCE);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

test("build -o reports output filesystem errors without touching the source", () => {
  const dir = fs.mkdtempSync(join(process.cwd(), ".test-build-"));
  try {
    fs.writeFileSync(join(dir, "a.ic"), SOURCE);
    fs.symlinkSync("loop", join(dir, "loop"));
    const result = ichor(dir, "build", "a.ic", "-o", "loop");
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /^error: cannot write `loop`: /);
    assert.doesNotMatch(result.stderr, /internal compiler error/);
    assert.equal(fs.readFileSync(join(dir, "a.ic"), "utf8"), SOURCE);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ordinary replay accepts --release", () => {
  const dir = fs.mkdtempSync(join(process.cwd(), ".test-replay-"));
  try {
    fs.writeFileSync(join(dir, "a.ic"), SOURCE);
    const record = ichor(dir, "run", "a.ic", "--record", "r.rec");
    assert.equal(record.status, 0, record.stderr);
    const replay = ichor(dir, "replay", "a.ic", "r.rec", "--release");
    assert.equal(replay.status, 0, replay.stderr);
    assert.equal(replay.stdout, "hi\n");
    const traced = ichor(dir, "replay", "a.ic", "r.rec", "--trace", "--release");
    assert.equal(traced.status, 2, traced.stderr);
    assert.match(traced.stderr, /leave out `--release`/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
