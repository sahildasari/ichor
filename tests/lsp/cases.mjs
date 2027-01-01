// Protocol tests for `ichor lsp`: each case gets a Session (tests/lsp/client.mjs) in a temp
// directory with `files` written to it, already past `initialize`/`initialized`. `run`
// throws on the first failed expectation. Every case ends with shutdown + exit (status 0).

import { hashFiles } from "../../src/packages.ts";

const GOOD = `struct Point { x: i64, y: i64 }

fn dist(a: Point, b: Point) -> i64 {
    a.x - b.x + (a.y - b.y)
}

fn main() {
    let p = Point { x: 1, y: 2 }
    let q = Point { x: 3, y: 4 }
    println(dist(p, q))
    println(p.x)
}
`;

const DERIVED = `import std.json

struct Point { x: i64 } deriving Json

fn main() {
    println(json.encode(Point { x: 1 }))
}
`;

const BROKEN = `fn main() {
    let x: i64 = "no"
`;

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

/** diagnostics for one uri, latest first is not guaranteed: take the last notification for it */
function latestFor(s, uri) {
  const hits = s.diagnostics().filter((n) => n.params.uri === uri);
  return hits.length === 0 ? null : hits[hits.length - 1].params.diagnostics;
}

export default [
  {
    name: "initialize",
    files: {},
    run: async (s, init) => {
      assert(init.serverInfo?.name === "ichor", `serverInfo.name: ${JSON.stringify(init.serverInfo)}`);
      assert(init.capabilities?.hoverProvider === true, "no hoverProvider");
      assert(init.capabilities?.definitionProvider === true, "no definitionProvider");
      assert(init.capabilities?.completionProvider !== undefined, "no completionProvider");
      assert(init.capabilities?.textDocumentSync === 1, `textDocumentSync ${init.capabilities?.textDocumentSync}, expected 1 (full)`);
    },
  },
  {
    name: "diagnostics",
    files: { "bad.ic": BROKEN },
    run: async (s) => {
      const uri = s.uri("bad.ic");
      s.didOpen("bad.ic", BROKEN);
      const note = await s.waitFor((n) => n.method === "textDocument/publishDiagnostics" && n.params.uri === uri && n.params.diagnostics.length > 0);
      const d = note.params.diagnostics[0];
      assert(d.severity === 1, `severity ${d.severity}, expected 1 (error)`);
      assert(typeof d.code === "string" && /^E\d{4}$/.test(d.code), `code ${JSON.stringify(d.code)}`);
      assert(d.source === "ichor", `source ${JSON.stringify(d.source)}`);
      assert(d.range.start.line >= 0 && d.message.length > 0, "bad range or empty message");
      // fixing the file clears the squiggles
      const fixed = `fn main() {\n    let x: i64 = 1\n}\n`;
      s.didChange("bad.ic", fixed, 2);
      await s.waitFor(
        (n) => n.method === "textDocument/publishDiagnostics" && n.params.uri === uri && n.params.diagnostics.length === 0,
      );
      assert(latestFor(s, uri).length === 0, "diagnostics did not clear");
    },
  },
  {
    name: "hover",
    files: { "good.ic": GOOD },
    run: async (s) => {
      s.didOpen("good.ic", GOOD);
      const uri = s.uri("good.ic");
      const doc = { uri };
      // hover on the `dist` call shows the signature
      const call = await s.request("textDocument/hover", {
        textDocument: doc,
        position: s.posOf(GOOD, "dist(p"),
      });
      const sig = call?.contents?.value ?? "";
      assert(sig.includes("fn dist") && sig.includes("Point"), `call hover: ${JSON.stringify(sig)}`);
      // hover on the local `p` shows its type
      const local = await s.request("textDocument/hover", {
        textDocument: doc,
        position: s.posOf(GOOD, "p.x"),
      });
      const lt = local?.contents?.value ?? "";
      assert(lt.includes("Point"), `local hover: ${JSON.stringify(lt)}`);
      // hover on the field `x` in `p.x` shows the field
      const field = await s.request("textDocument/hover", {
        textDocument: doc,
        position: { line: s.posOf(GOOD, "p.x").line, character: s.posOf(GOOD, "p.x").character + 2 },
      });
      const ft = field?.contents?.value ?? "";
      assert(ft.includes("i64"), `field hover: ${JSON.stringify(ft)}`);
      // hover on `Point` in the struct literal shows the declaration
      const st = await s.request("textDocument/hover", {
        textDocument: doc,
        position: s.posOf(GOOD, "Point { x: 1"),
      });
      const stext = st?.contents?.value ?? "";
      assert(stext.includes("struct Point"), `struct hover: ${JSON.stringify(stext)}`);
    },
  },
  {
    name: "definition",
    files: { "good.ic": GOOD },
    run: async (s) => {
      s.didOpen("good.ic", GOOD);
      const uri = s.uri("good.ic");
      const doc = { uri };
      const lineOf = (needle, from = 0) => {
        const i = GOOD.indexOf(needle, from);
        assert(i >= 0, `needle ${needle} not found`);
        return GOOD.slice(0, i).split("\n").length - 1;
      };
      // call -> the `fn dist` declaration
      const fnDef = await s.request("textDocument/definition", {
        textDocument: doc,
        position: s.posOf(GOOD, "dist(p"),
      });
      assert(fnDef?.uri === uri, `definition uri ${fnDef?.uri}`);
      assert(fnDef.range.start.line === lineOf("fn dist"), `fn def line ${fnDef.range.start.line}, expected ${lineOf("fn dist")}`);
      // field access -> the field in the struct declaration
      const fieldDef = await s.request("textDocument/definition", {
        textDocument: doc,
        position: { line: s.posOf(GOOD, "p.x").line, character: s.posOf(GOOD, "p.x").character + 2 },
      });
      assert(fieldDef?.uri === uri, "field definition uri");
      assert(fieldDef.range.start.line === lineOf("x: i64"), `field def line ${fieldDef.range.start.line}`);
      // struct name in a literal -> the struct declaration (`Point { x: 1`, not the decl)
      const structDef = await s.request("textDocument/definition", {
        textDocument: doc,
        position: s.posOf(GOOD, "Point { x: 1"),
      });
      assert(structDef?.uri === uri, "struct definition uri");
      assert(structDef.range.start.line === lineOf("struct Point"), `struct def line ${structDef.range.start.line}`);
      // a position with nothing to define answers null, not an error
      const none = await s.request("textDocument/definition", {
        textDocument: doc,
        position: { line: 0, character: 0 },
      });
      assert(none === null, `expected null, got ${JSON.stringify(none)}`);
    },
  },
  {
    name: "completion",
    files: { "good.ic": GOOD },
    run: async (s) => {
      s.didOpen("good.ic", GOOD);
      const uri = s.uri("good.ic");
      const doc = { uri };
      // member completion: cursor between `.` and `x` of `p.x`
      const at = s.posOf(GOOD, "p.x");
      const member = await s.request("textDocument/completion", {
        textDocument: doc,
        position: { line: at.line, character: at.character + 2 },
      });
      const labels = (member?.items ?? []).map((i) => i.label);
      assert(labels.includes("x") && labels.includes("y"), `member items: ${labels.join(",")}`);
      // word completion inside `println` offers it back
      const p = s.posOf(GOOD, "println") ;
      const word = await s.request("textDocument/completion", {
        textDocument: doc,
        position: { line: p.line, character: p.character + 4 },
      });
      const wlabels = (word?.items ?? []).map((i) => i.label);
      assert(wlabels.includes("println"), `word items lack println: ${wlabels.slice(0, 30).join(",")}`);
    },
  },
  {
    // the impl that `deriving Json` writes stays out of sight
    name: "derived_json",
    files: { "derived.ic": DERIVED },
    run: async (s) => {
      s.didOpen("derived.ic", DERIVED);
      const textDocument = { uri: s.uri("derived.ic") };
      const word = await s.request("textDocument/hover", { textDocument, position: s.posOf(DERIVED, "Json\n") });
      assert(word === null, `hover on the derive: ${JSON.stringify(word)}`);
      const at = s.posOf(DERIVED, "json.encode");
      const items = await s.request("textDocument/completion", { textDocument, position: { line: at.line, character: at.character + 5 } });
      const labels = (items?.items ?? []).map((i) => i.label);
      assert(labels.includes("encode") && labels.includes("decode"), `module items: ${labels.join(",")}`);
      assert(!labels.some((l) => l.startsWith("__")), `internal items: ${labels.join(",")}`);
    },
  },
  {
    name: "incomplete_code",
    files: {},
    run: async (s) => {
      const uri = s.uri("half.ic");
      s.didOpen("half.ic", BROKEN);
      await s.waitFor(
        (n) => n.method === "textDocument/publishDiagnostics" && n.params.uri === uri && n.params.diagnostics.length > 0,
      );
      // the server survives: requests still answer (null here — nothing to hover)
      const h = await s.request("textDocument/hover", {
        textDocument: { uri },
        position: { line: 0, character: 0 },
      });
      assert(h === null, `hover on broken file: ${JSON.stringify(h)}`);
      // and a fix restores a working server with clean diagnostics
      const good = `fn main() {\n    let x: i64 = 1\n    println(x)\n}\n`;
      s.didChange("half.ic", good, 2);
      await s.waitFor(
        (n) => n.method === "textDocument/publishDiagnostics" && n.params.uri === uri && n.params.diagnostics.length === 0,
      );
      const p0 = s.posOf(good, "println");
      const c = await s.request("textDocument/completion", {
        textDocument: { uri },
        position: { line: p0.line, character: p0.character + 4 },
      });
      assert((c?.items ?? []).some((i) => i.label === "println"), "completion dead after recovery");
    },
  },
  {
    name: "unsaved_text",
    files: { "disk.ic": `fn main() {\n    println("disk")\n}\n` },
    run: async (s) => {
      // the editor buffer wins over what is on disk: an unsaved error shows up
      const dirty = `fn main() {\n    println("unsaved")\n    let x: i64 = "no"\n}\n`;
      s.didOpen("disk.ic", dirty);
      const uri = s.uri("disk.ic");
      await s.waitFor(
        (n) => n.method === "textDocument/publishDiagnostics" && n.params.uri === uri && n.params.diagnostics.length > 0,
      );
      // and hover sees the unsaved contents too: `x` has no definition on disk
      const h = await s.request("textDocument/hover", {
        textDocument: { uri },
        position: s.posOf(dirty, '"no"'),
      });
      assert(h !== null, "hover saw stale disk text");
    },
  },
  {
    name: "quick_fixes",
    files: { "fix.ic": "fn main() {}\n" },
    run: async (s) => {
      const text = `struct P { x: i64 }\nfn main() {\n    let total = 1\n    println(totl)\n    println(P { x: 1 })\n    let y: i64 = true\n}\n`;
      s.didOpen("fix.ic", text);
      const textDocument = { uri: s.uri("fix.ic") };
      const ask = (part, context = { diagnostics: [] }) => {
        const at = s.posOf(text, part);
        return s.request("textDocument/codeAction", { textDocument, range: { start: at, end: at }, context });
      };
      const [name, ...more] = await ask("totl");
      assert(more.length === 0 && name.title === "Change `totl` to `total`" && name.kind === "quickfix", JSON.stringify(name));
      const [edit] = name.edit.changes[textDocument.uri];
      const at = s.posOf(text, "totl");
      assert(edit.newText === "total" && edit.range.start.line === at.line && edit.range.start.character === at.character && edit.range.end.character === at.character + 4, JSON.stringify(edit));
      assert(name.diagnostics[0].code === "E0201", JSON.stringify(name.diagnostics));
      // the change can be elsewhere in the file than the error
      const [show] = await ask("P { x: 1 }");
      const [add] = show.edit.changes[textDocument.uri];
      assert(add.newText === " deriving Show" && add.range.start.line === 0 && add.range.start.character === 19, JSON.stringify(show));
      assert((await ask("true")).length === 0, "a fix for a type mismatch");
      assert((await ask("totl", { diagnostics: [], only: ["refactor"] })).length === 0, "a quick fix where only refactorings were asked for");
    },
  },
  {
    name: "packages",
    files: (() => {
      const pack = { "ichor.toml": 'name = "p"\n', "lib.ic": 'pub fn f() uses Fs { Fs.remove("x") else () }\n' };
      const hash = hashFiles(new Map(Object.entries(pack).map(([n, text]) => [n, Buffer.from(text)])));
      const from = 'git = "https://a.invalid/p"';
      return {
        "main.ic": "import p\nfn main() { p.f() }\n",
        "ichor.toml": `[dependencies]\np = { ${from}, rev = "v1.0.0" }\n`,
        "ichor.lock": `[p]\n${from}\nrev = "v1.0.0"\ncommit = "${"0".repeat(40)}"\nhash = "${hash}"\n`,
        ...Object.fromEntries(Object.entries(pack).map(([n, text]) => [`.ichor/packages/p/${n}`, text])),
      };
    })(),
    run: async (s) => {
      s.didOpen("main.ic", "import p\nfn main() { p.f() }\n");
      const note = await s.waitFor((n) => n.method === "textDocument/publishDiagnostics" && n.params.diagnostics.length > 0);
      const d = note.params.diagnostics[0];
      assert(d.code === "E0513" && d.message.includes("Fs.remove"), JSON.stringify(note.params));
    },
  },
  {
    name: "invalid_positions",
    files: { "a.ic": "fn main() { let total = 1; println(totl) }\n" },
    run: async s => {
      const invalid = async (method, params) => {
        let error = null;
        try { await s.request(method, params); } catch (e) { error = String(e); }
        assert(error?.includes("-32602"), `${method} did not return InvalidParams: ${error}`);
      };
      const text = "fn main() { let total = 1; println(totl) }\n";
      s.didOpen("a.ic", text);
      const textDocument = { uri: s.uri("a.ic") };
      for (const position of [{ line: 0.5, character: 0 }, { line: -1, character: 0 }, {}]) {
        for (const method of ["textDocument/hover", "textDocument/definition", "textDocument/completion"]) {
          await invalid(method, { textDocument, position });
        }
      }
      await invalid("textDocument/codeAction", { textDocument, range: { start: {}, end: {} }, context: {} });
      await invalid("textDocument/codeAction", {
        textDocument, range: { start: { line: 0, character: 35 }, end: { line: 0, character: 15 } }, context: {},
      });
      const normal = await s.request("textDocument/hover", { textDocument, position: s.posOf(text, "total =") });
      assert(normal?.contents?.value?.includes("i64"), "a valid position still gives hover");
    },
  },
];
