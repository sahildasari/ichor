// node tests/play.mjs [--shots DIR]
//
// Opens the website's page that runs programs in a real browser and uses it: runs the examples, types
// a line, stops an endless loop, fills the memory, and tries to get out of the sandbox.
//
// It needs Playwright and its Chromium, which this project does not install. Everything else about
// running programs as JavaScript is tested without a browser: tests/js.mjs and tests/browser.mjs.

import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let chromium;
try {
  ({ chromium } = createRequire(import.meta.url)("playwright"));
} catch {
  console.log("play: this test needs Playwright, which is not installed here");
  process.exit(1);
}
const shots = process.argv.includes("--shots") ? process.argv[process.argv.indexOf("--shots") + 1] : null;

execFileSync("node", ["--no-warnings", "site/build.mjs"], { cwd: ROOT, stdio: "ignore" });
const PORT = 4391;
const server = spawn("node", ["site/serve.mjs", "--port", String(PORT)], { cwd: ROOT, stdio: "ignore" });
process.on("exit", () => server.kill());
let reached = 0; // requests that a program managed to send
const outside = createServer((_, res) => { reached++; res.writeHead(200, { "access-control-allow-origin": "*" }); res.end("1"); });
await new Promise((r) => outside.listen(0, "127.0.0.1", r));
const target = `http://127.0.0.1:${outside.address().port}/`;
await new Promise((r) => setTimeout(r, 400));

const browser = await chromium.launch();
const problems = [];
let done = 0;
/** One check on a page of its own. */
async function test(name, body, options) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, ...options });
  page.setDefaultTimeout(8000);
  page.on("pageerror", (e) => problems.push(`${name}: the page threw ${e.message}`));
  const see = {
    page,
    open: (hash = "") => page.goto(`http://localhost:${PORT}/play/${hash}`),
    type: async (text) => { await page.fill("#text", text); },
    /** Runs it and answers what the heading says at the end. */
    run: async (button = "#run", end = 45_000) => { await page.click(button); return see.over(end); },
    over: async (end = 45_000) => {
      await page.waitForFunction(() => { const h = document.getElementById("how").textContent; return h && !/^(Compiling|Running|Waiting)/.test(h); }, null, { timeout: end });
      return page.textContent("#how");
    },
    output: () => page.textContent("#output"),
    equal: (what, got, want) => { if (got !== want) problems.push(`${name}: ${what} is ${JSON.stringify(got).slice(0, 500)}, expected ${JSON.stringify(want).slice(0, 500)}`); },
    match: (what, got, want) => { if (!want.test(got)) problems.push(`${name}: ${what} is ${JSON.stringify(got).slice(0, 500)}, expected ${want}`); },
  };
  try { await body(see); } catch (e) { problems.push(`${name}: ${e.message.split("\n")[0]}`); }
  await page.close().catch(() => {});
  done++;
}

const examples = ["adventure", "config", "hello", "inventory", "json", "ledger", "parallel_wc", "priority_queue", "rate_limiter", "stack_vm", "word_freq"];
const tests = [
  ["examples", async (t) => {
    for (const e of examples) {
      await t.open(); await t.open("#" + e);
      t.equal(e + " ends with", await t.run(), "Output");
      t.equal(e, await t.output(), readFileSync(join(ROOT, `examples/expected/${e}.out`), "utf8"));
    }
    if (shots) await t.page.screenshot({ path: join(shots, "play.png") });
  }],
  ["tests of an example", async (t) => {
    await t.open("#newest");
    t.equal("the end", await t.run("#test"), "All tests passed");
    t.equal("the output", await t.output(), readFileSync(join(ROOT, "examples/expected/newest.test.out"), "utf8"));
  }],
  ["an exercise", async (t) => {
    await t.open("#exercise-01");
    t.equal("the end", await t.run("#test"), "A test failed");
    t.equal("Run is off", await t.page.isDisabled("#run"), true);
  }],
  ["typing a line", async (t) => {
    await t.open();
    await t.type(`fn main() {\n    println("name?")\n    while let Some(l) = Console.read_line() { println("hi {l}") }\n    println("bye")\n}\n`);
    await t.page.click("#run");
    await t.page.waitForSelector("#ask:not([hidden])");
    await t.page.keyboard.type("Zoë"); await t.page.keyboard.press("Enter");
    await t.page.waitForFunction(() => document.getElementById("output").textContent.includes("hi Zoë"));
    await t.page.waitForSelector("#ask:not([hidden])");
    if (shots) await t.page.screenshot({ path: join(shots, "ask.png") });
    await t.page.click("#eof");
    t.equal("the end", await t.over(), "Output");
    t.equal("the output", await t.output(), "name?\nZoë\nhi Zoë\nbye\n");
  }],
  ["a panic, a status, a file", async (t) => {
    await t.open();
    await t.type(`fn main() {\n    let xs = [1]\n    println(xs[3])\n}\n`);
    t.match("the end", await t.run(), /panicked, exit status 70/);
    t.match("the output", await t.output(), /panic: .*\n  at main.ic:3/);
    if (shots) await t.page.screenshot({ path: join(shots, "panic.png") });
    await t.type(`fn main() ! IoError { Fs.write("/tmp/a.txt", "abc")? }\n`);
    t.match("the end", await t.run(), /printed nothing/);
    t.match("the files", await t.page.textContent("#files"), /tmp\/a.txt.*abc/);
  }],
  ["errors", async (t) => {
    await t.open();
    await t.type(`fn main() { println(x) }\n`);
    await t.page.waitForFunction(() => document.getElementById("state").textContent === "1 error");
    t.equal("Run is off", await t.page.isDisabled("#run"), true);
    await t.type(`fn main() {}\nprop "p"(a: i64) { assert a == a }\n`);
    t.match("the end", await t.run("#test"), /cannot run here/);
    t.match("the reason", await t.page.textContent("#files"), /line 2: property tests/);
  }],
  ["an endless loop", async (t) => {
    await t.open();
    await t.type(`fn main() {\n    println("before")\n    var n = 0\n    while true { n = (n + 1) % 7 }\n    println(n)\n}\n`);
    await t.page.click("#run");
    await t.page.waitForFunction(() => document.getElementById("output").textContent === "before\n");
    t.equal("the page still counts", await t.page.evaluate(() => 1 + 1), 2);
    await t.page.click("#stop");
    t.equal("the end", await t.over(), "Stopped: you stopped it");
    t.equal("no frame is left", await t.page.locator("iframe").count(), 0);
    t.match("left alone, the end", await t.run(), /ran for 30 seconds/);
  }],
  ["endless output", async (t) => {
    await t.open();
    await t.type(`fn main() { while true { println("again") } }\n`);
    t.match("the end", await t.run(), /printed more than 1,000,000/);
  }],
  ["endless memory", async (t) => {
    await t.open();
    await t.type(`struct Big { a: List<i64>, b: str }\nfn main() {\n    var xs: List<Big> = []\n    while true { xs.push(Big { a: [1, 2, 3, 4], b: "x{xs.len()}" }) }\n}\n`);
    t.match("the end", await t.run(), /panicked/);
    t.match("the output", await t.output(), /out of memory: in the browser a list/);
    await t.type(`fn main() { println("alive") }\n`);
    t.equal("the end of the next one", await t.run(), "Output");
  }],
  ["endless recursion", async (t) => {
    await t.open();
    await t.type(`fn f(n: i64) -> i64 { f(n + 1) + 1 }\nfn main() { println(f(0)) }\n`);
    t.match("the end", await t.run(), /status 70/);
    t.match("the output", await t.output(), /stack overflow/);
  }],
  ["the network, from Ichor", async (t) => {
    await t.open();
    await t.type(`fn main() {\n    let r = Net.get("${target}") catch { e => { println("refused: {e}"); return } }\n    println(r.status)\n}\n`);
    await t.run();
    t.match("the output", await t.output(), /refused/);
  }],
  // what a mistake in the code generator could let through, tried with JavaScript put in its place
  ["the sandbox", async (t) => {
    await t.open();
    const got = await t.page.evaluate(async ({ target }) => {
      const { run } = await import("./sandbox.js");
      const attack = `return (async () => {
        const tried = {};
        const attempt = async (name, f) => { try { tried[name] = "worked: " + String(await f()).slice(0, 80); } catch (e) { tried[name] = "no"; } };
        await attempt("fetch", () => fetch("${target}", { mode: "no-cors" }));
        await attempt("xhr", () => new Promise((ok, no) => { const x = new XMLHttpRequest(); x.open("GET", "${target}"); x.onload = ok; x.onerror = no; x.send(); }));
        await attempt("socket", () => new Promise((ok, no) => { const w = new WebSocket("${target.replace("http", "ws")}"); w.onopen = ok; w.onerror = no; }));
        await attempt("importScripts", () => importScripts("${target}"));
        await attempt("import", () => import("${target}"));
        await attempt("events", () => new Promise((ok, no) => { const s = new EventSource("${target}"); s.onopen = ok; s.onerror = no; }));
        await attempt("worker", () => new Promise((ok, no) => { const w = new Worker("${target}"); w.onmessage = ok; w.onerror = no; }));
        await attempt("database", () => new Promise((ok, no) => { const r = indexedDB.open("x"); r.onsuccess = ok; r.onerror = no; }));
        await attempt("caches", () => caches.open("x"));
        await attempt("eval", () => eval("1"));
        tried.origin = self.origin;
        tried.page = typeof document + typeof window + typeof localStorage;
        $host.out(JSON.stringify(tried));
        return 0;
      })()`;
      let text = "";
      return new Promise((done) => run(attack, { text: (s) => (text += s), ask() {}, end: (r) => done({ text, r }) }));
    }, { target });
    const tried = JSON.parse(got.text || "{}");
    for (const [name, how] of Object.entries(tried)) if (/^worked/.test(how)) problems.push(`the sandbox: ${name} ${how}`);
    t.equal("the origin", tried.origin, "null");
    t.equal("the page", tried.page, "undefinedundefinedundefined");
    t.equal("the number of ways tried", Object.keys(tried).length, 12);
  }],
  ["a link", async (t) => {
    await t.open();
    const text = `fn main() { println("shared: ß → 日本") }\n`;
    await t.type(text);
    await t.page.click("#share");
    await t.page.waitForFunction(() => location.hash.startsWith("#code="));
    const hash = await t.page.evaluate(() => location.hash);
    await t.page.goto("about:blank");
    await t.open(hash);
    await t.page.waitForFunction(() => document.getElementById("state").textContent === "No errors");
    t.equal("the text", await t.page.inputValue("#text"), text);
    t.equal("it does not run by itself", await t.page.isHidden("#ran"), true);
    t.equal("the end", await t.run(), "Output");
    await t.page.goto("about:blank");
    await t.open("#code=xxxx");
    await t.page.waitForFunction(() => document.getElementById("share").textContent.includes("damaged"));
  }],
  ["edits after a reload", async (t) => {
    await t.open("#hello");
    await t.type("fn main() { println(1) }\n");
    await t.page.waitForFunction(() => sessionStorage.getItem("ichor")?.includes("println(1)"));
    await t.page.reload();
    t.equal("the end", await t.run(), "Output");
    t.equal("the output", await t.output(), "1\n");
    await t.page.click("#reset");
    t.match("the text", await t.page.inputValue("#text"), /hello/);
  }],
  ["a phone", async (t) => {
    await t.open("#hello");
    t.equal("the end", await t.run(), "Output");
    t.equal("nothing sticks out", await t.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    if (shots) await t.page.screenshot({ path: join(shots, "phone.png"), fullPage: true });
  }, { viewport: { width: 390, height: 844 } }],
];
await Promise.all([0, 1, 2, 3].map(async () => { for (let x; (x = tests.shift()); ) await test(...x); }));
if (reached) problems.push(`${reached} requests reached a server`);
await browser.close();
outside.close();
for (const p of problems) console.log(`FAIL ${p}`);
console.log(`play: ${done} checks in Chromium, ${problems.length} problems`);
process.exit(problems.length ? 1 : 0);
