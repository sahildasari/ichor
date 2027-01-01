import assert from "node:assert/strict";
import test from "node:test";
import { renderChanges } from "../../src/fix.ts";

test("fix preview keeps inserted imports aligned with their old lines", () => {
  assert.equal(renderChanges("a.ic", "import a\nimport b\nold\n", "import a\nimport c\nimport b\nnew\n"), "a.ic:2\n  + import c\na.ic:4\n  - old\n  + new\n");
});

test("fix preview pairs line replacements and insertions at the same location", () => {
  assert.equal(renderChanges("a.ic", "one\ntwo\n", "three\none\ntwo\n"), "a.ic:1\n  + three\n");
  assert.equal(renderChanges("a.ic", "one\n", "three\nfour\n"), "a.ic:1\n  - one\n  + three\na.ic:2\n  + four\n");
  assert.equal(renderChanges("a.ic", "one\ntwo\n", "one\n"), "a.ic:2\n  - two\n");
});

test("fix preview handles repeated-line edits", () => {
  const texts = [""];
  for (let length = 1; length <= 4; length++) {
    for (let bits = 0; bits < 4 ** length; bits++) {
      let n = bits;
      let text = "";
      for (let k = 0; k < length; k++) {
        text += "abcd"[n % 4] + "\n";
        n = Math.floor(n / 4);
      }
      texts.push(text);
    }
  }
  // A deterministic sample covers common suffixes, repeated lines, insertions and removals.
  let seed = 157;
  for (let t = 0; t < 1000; t++) {
    const pick = () => (seed = (seed * 1103515245 + 12345) >>> 0) % texts.length;
    const before = texts[pick()];
    const after = texts[pick()];
    const old = before.split(/\r?\n/);
    const now = after.split(/\r?\n/);
    const lcs = Array.from({ length: now.length + 1 }, () => Array(old.length + 1).fill(0));
    for (let j = now.length - 1; j >= 0; j--) {
      for (let i = old.length - 1; i >= 0; i--) lcs[j][i] = old[i] === now[j] ? lcs[j + 1][i + 1] + 1 : Math.max(lcs[j + 1][i], lcs[j][i + 1]);
    }
    const out = renderChanges("a.ic", before, after);
    const removed = [...out.matchAll(/^  - (.*)$/gm)].map(m => m[1]);
    const added = [...out.matchAll(/^  \+ (.*)$/gm)].map(m => m[1]);
    assert.equal(removed.length, old.length - lcs[0][0], `${JSON.stringify({ before, after, out })}`);
    assert.equal(added.length, now.length - lcs[0][0], `${JSON.stringify({ before, after, out })}`);
    assert(removed.every(line => old.includes(line)) && added.every(line => now.includes(line)), JSON.stringify({ before, after, out }));
    for (const m of out.matchAll(/^a\.ic:(\d+)$/gm)) assert(Number(m[1]) >= 1 && Number(m[1]) <= now.length);
  }
});
