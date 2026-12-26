// A minimal LSP client for the protocol tests: spawns `ichor lsp`, frames messages with
// Content-Length, and records everything the server sends. Only what tests/lsp/cases.mjs
// needs: requests with responses by id, notifications collected per method, and a way to
// wait for a notification (diagnostics arrive after a debounce).

import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const MAIN = join(ROOT, "src", "main.ts");

export class Session {
  /** @param {Record<string, string>} files written to the session's temp dir */
  constructor(files = {}) {
    this.dir = mkdtempSync(join(tmpdir(), "ichor-lsp-"));
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(this.dir, name)), { recursive: true });
      writeFileSync(join(this.dir, name), text);
    }
    this.child = spawn(process.execPath, [MAIN, "lsp"], {
      cwd: this.dir,
      env: { ...process.env, ICHOR_STRICT_C: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.buffer = Buffer.alloc(0);
    this.nextId = 1;
    this.pending = new Map();
    /** @type {any[]} every notification the server sent, in order */
    this.notes = [];
    this.stderr = "";
    this.exit = new Promise((done) => this.child.on("close", (status, signal) => done({ status, signal })));
    this.child.stdout.on("data", (d) => this.onData(d));
    this.child.stderr.setEncoding("utf8").on("data", (d) => (this.stderr += d));
  }

  onData(d) {
    this.buffer = Buffer.concat([this.buffer, d]);
    for (;;) {
      const he = this.buffer.indexOf("\r\n\r\n");
      if (he < 0) return;
      const head = this.buffer.subarray(0, he).toString("latin1");
      const m = /content-length:\s*(\d+)/i.exec(head);
      if (m === null) {
        this.buffer = this.buffer.subarray(he + 4);
        continue;
      }
      const len = Number(m[1]);
      const start = he + 4;
      if (this.buffer.length < start + len) return;
      const body = this.buffer.subarray(start, start + len).toString("utf8");
      this.buffer = this.buffer.subarray(start + len);
      let msg;
      try {
        msg = JSON.parse(body);
      } catch {
        continue;
      }
      if (msg.id !== undefined && msg.method === undefined) {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
          else p.resolve(msg.result);
        }
      } else if (msg.method !== undefined) {
        this.notes.push(msg);
      }
    }
  }

  send(msg) {
    const body = JSON.stringify(msg);
    this.child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  }

  notify(method, params) {
    this.send({ jsonrpc: "2.0", method, params });
  }

  /** @returns {Promise<any>} the response result */
  request(method, params, timeoutMs = 30000) {
    const id = this.nextId++;
    return new Promise((resolveP, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`no response to ${method} after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => (clearTimeout(timer), resolveP(v)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  /** file:// URI for a path inside (or given to) the session directory */
  uri(name) {
    return new URL(`file://${join(this.dir, name)}`).href;
  }

  /** All publishDiagnostics notifications received so far. */
  diagnostics() {
    return this.notes.filter((n) => n.method === "textDocument/publishDiagnostics");
  }

  /** Wait until `pred(notes)` holds for the notifications received; resolves the notes. */
  async waitFor(pred, timeoutMs = 10000) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const hit = this.notes.find(pred);
      if (hit) return hit;
      if (Date.now() > end) throw new Error(`timed out waiting for a notification; saw ${JSON.stringify(this.notes).slice(0, 800)}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  didOpen(name, text) {
    this.notify("textDocument/didOpen", {
      textDocument: { uri: this.uri(name), languageId: "ichor", version: 1, text },
    });
  }

  didChange(name, text, version = 2) {
    this.notify("textDocument/didChange", {
      textDocument: { uri: this.uri(name), version },
      contentChanges: [{ text }],
    });
  }

  /** LSP position of the first character of `needle` in `text`. */
  posOf(text, needle) {
    const i = text.indexOf(needle);
    if (i < 0) throw new Error(`needle ${JSON.stringify(needle)} not in text`);
    const before = text.slice(0, i);
    const lines = before.split("\n");
    return { line: lines.length - 1, character: lines[lines.length - 1].length };
  }

  async close() {
    try {
      await this.request("shutdown", {}, 5000);
    } catch {
      /* already gone */
    }
    this.notify("exit", {});
    const r = await Promise.race([this.exit, new Promise((d) => setTimeout(() => d({ status: null, signal: "timeout" }), 5000))]);
    this.child.stdin.destroy();
    this.child.kill("SIGKILL");
    return r;
  }
}

/** Runs `fn(session)` and always shuts the server down; the exit must be clean. */
export async function runSession(files, fn) {
  const s = new Session(files);
  try {
    const init = await s.request("initialize", {
      processId: null,
      rootUri: null,
      capabilities: {},
    });
    s.notify("initialized", {});
    await fn(s, init);
    const end = await s.close();
    if (end.status !== 0) throw new Error(`server exited with ${end.status ?? end.signal}, expected 0`);
  } finally {
    s.child.kill("SIGKILL");
  }
}
