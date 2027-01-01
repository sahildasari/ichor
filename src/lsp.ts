// `ichor lsp`: the language server (SPEC.md §13). JSON-RPC over stdio, no dependencies.
//
// It reuses the real pipeline: every open `.ic` document is an entry root checked with
// `loadProgram` + `checkProgram`, so diagnostics are what `ichor check` reports (minus the
// program-level "missing `main`" check, which makes no sense for a module). Unsaved editor
// text reaches the loader through the `sources` overlay of modules.ts.
//
// In the worker thread stdin/stdout are dummies, so main.ts relays them: messages
// `{lspIn: Buffer}` / `{lspEnd: true}` in, `{lspOut: string}` out.

import { writeSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isMainThread, parentPort } from "node:worker_threads";
import { Diagnostics, InternalError } from "./diag.ts";
import type { Diagnostic, Span, SourceFile } from "./diag.ts";
import { ROOT, version } from "./driver.ts";
import { loadProgram } from "./modules.ts";
import { openPackages } from "./packages.ts";
import { checkPermissions } from "./permissions.ts";
import { checkProgram } from "./check_decl.ts";
import type { Program } from "./types.ts";
import { hoverAt, definitionAt, completionAt, moduleOf } from "./lsp_features.ts";

const STD_DIR = join(ROOT, "std");

// ---------------------------------------------------------------- documents and results

interface Doc {
  path: string; // resolve() of the file's absolute path
  text: string;
  version: number;
  lineStarts: number[] | null;
}

interface RootResult {
  program: Program | null;
  diags: Diagnostics;
  /** resolved paths of every file the check loaded (for change propagation) */
  files: Set<string>;
}

const docs = new Map<string, Doc>();
/** entry roots: every open document, plus any file named on the command line */
const roots = new Set<string>();
const results = new Map<string, RootResult>();
/** texts the loader should see instead of the disk, keyed by resolve()d path */
const overlays = new Map<string, string>();
/** last diagnostics sent per file path, to send only changes */
const published = new Map<string, string>();

function canon(path: string): string {
  return resolve(path);
}

function docFor(uri: string): Doc | null {
  try {
    return docs.get(canon(fileURLToPath(uri))) ?? null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- positions

function lineStarts(text: string): number[] {
  const s = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) s.push(i + 1);
  return s;
}

function starts(doc: Doc): number[] {
  return (doc.lineStarts ??= lineStarts(doc.text));
}

interface Pos {
  line: number;
  character: number;
}

/** LSP position (0-based line, UTF-16 units — the unit JS string indices use) -> char offset. */
function offsetAt(doc: Doc, line: number, character: number): number {
  const s = starts(doc);
  const i = Math.max(0, Math.min(line, s.length - 1));
  const start = s[i]!;
  const next = s[i + 1] ?? doc.text.length + 1;
  const end = next <= doc.text.length && doc.text.charCodeAt(next - 1) === 10 ? next - 1 : next;
  return Math.min(doc.text.length, Math.max(start, Math.min(start + Math.max(0, character), end)));
}

/** Reject malformed coordinates instead of letting NaN select an unrelated syntax node. */
function checkPosition(p: any): void {
  if (p === null || typeof p !== "object" || !Number.isSafeInteger(p.line) || p.line < 0 || !Number.isSafeInteger(p.character) || p.character < 0) {
    throw Object.assign(new Error("position must have non-negative integer line and character"), { lspCode: -32602 });
  }
}

function offsetOfLine(doc: Doc, line: number): number {
  return starts(doc)[line] ?? doc.text.length;
}

/** offset -> LSP position via a SourceFile (its text is the checked, possibly unsaved, text). */
function posAt(file: SourceFile, offset: number): Pos {
  const { line, col } = file.lineCol(offset);
  return { line: line - 1, character: col - 1 };
}

// ---------------------------------------------------------------- checking

function checkRoot(root: string): void {
  const diags = new Diagnostics();
  const files = new Set<string>();
  let program: Program | null = null;
  try {
    const packages = openPackages(root, diags);
    const loaded = loadProgram(root, STD_DIR, diags, overlays, packages);
    if (loaded !== null) {
      for (const m of loaded.modules) {
        files.add(resolve(m.realPath));
        files.add(resolve(m.file.path));
      }
      // syntax errors stop here, exactly like `ichor check`
      if (!diags.hasErrors()) program = checkProgram(loaded, diags, { tests: true });
      if (program !== null && packages !== null && !diags.hasErrors()) checkPermissions(program, packages, diags);
    }
  } catch (e) {
    // the checker is recursive; a pathological file can still overflow it. Report it as a
    // diagnostic instead of dying: the server must survive incomplete code.
    const span = e instanceof InternalError ? e.span : null;
    const msg = e instanceof Error ? e.message : String(e);
    diags.error("E0000", `internal compiler error while checking: ${String(msg).split("\n")[0]}`, span);
  }
  if (files.size === 0) files.add(root);
  results.set(root, { program, diags, files });
}

let dirtyTimer: ReturnType<typeof setTimeout> | null = null;
/** files changed since the last check; "all" means recheck every root; null means clean */
let dirty: Set<string> | "all" | null = null;

function markDirty(changed: string | null): void {
  if (dirty === "all" || changed === null) dirty = "all";
  else if (dirty !== null) dirty.add(changed);
  else dirty = new Set([changed]);
}

/** Recheck soon after typing stops; a query flushes it first (see handleRequest). */
function scheduleRecheck(changed: string | null): void {
  markDirty(changed);
  if (dirtyTimer !== null) clearTimeout(dirtyTimer);
  dirtyTimer = setTimeout(flushDirty, 120);
}

function flushDirty(): void {
  if (dirtyTimer !== null) {
    clearTimeout(dirtyTimer);
    dirtyTimer = null;
  }
  const d = dirty;
  dirty = null;
  if (d === null) return;
  if (d === "all") recheckDirty(null);
  else for (const p of d) recheckDirty(p);
  publishAll();
}

function recheckDirty(changed: string | null): void {
  for (const root of roots) {
    const r = results.get(root);
    if (r === undefined || changed === null || root === changed || r.files.has(changed)) checkRoot(root);
  }
}

// ---------------------------------------------------------------- diagnostics out

const SEVERITY = { error: 1, warning: 2 } as const;

interface LspDiag {
  range: { start: Pos; end: Pos };
  severity: number;
  code: string;
  source: string;
  message: string;
}

function toLsp(d: Diagnostic, fallback: string): { path: string; diag: LspDiag } | null {
  // the program-level "missing `main`" check does not apply: open files are modules too
  if (d.span === null && d.code === "E0307") return null;
  const range =
    d.span !== null
      ? { start: posAt(d.span.file, d.span.start), end: posAt(d.span.file, d.span.end) }
      : { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
  return {
    path: d.span !== null ? resolve(d.span.file.path) : fallback,
    diag: { range, severity: SEVERITY[d.severity], code: d.code, source: "ichor", message: d.message },
  };
}

function publishAll(): void {
  const byFile = new Map<string, LspDiag[]>();
  const seen = new Map<string, Set<string>>();
  for (const [root, r] of results) {
    for (const d of r.diags.list) {
      const x = toLsp(d, root);
      if (x === null) continue;
      const key = JSON.stringify(x.diag);
      let s = seen.get(x.path);
      if (s === undefined) seen.set(x.path, (s = new Set()));
      if (s.has(key)) continue;
      s.add(key);
      const list = byFile.get(x.path);
      if (list === undefined) byFile.set(x.path, [x.diag]);
      else list.push(x.diag);
    }
  }
  for (const [path, list] of byFile) {
    const uri = pathToFileURL(path).href;
    const payload = JSON.stringify(list);
    if (published.get(path) === payload) continue;
    published.set(path, payload);
    notify("textDocument/publishDiagnostics", { uri, diagnostics: list });
  }
  for (const path of [...published.keys()]) {
    if (!byFile.has(path)) {
      published.delete(path);
      notify("textDocument/publishDiagnostics", { uri: pathToFileURL(path).href, diagnostics: [] });
    }
  }
}

// ---------------------------------------------------------------- requests

/** The checked program to answer a query about `doc` with, and the file's display path. */
function programFor(doc: Doc): { program: Program; path: string } | null {
  const res =
    results.get(doc.path) ??
    [...results.entries()].find(([, v]) => v.program !== null && v.files.has(doc.path))?.[1];
  if (res === undefined || res.program === null) return null;
  // the loader may display the path relative to the cwd; find its spelling
  const m = res.program.modules.find((mm) => resolve(mm.file.path) === doc.path);
  return { program: res.program, path: m?.file.path ?? doc.path };
}

/** The changes that `ichor fix` would try, for the diagnostics in the range asked about. */
function quickFixes(doc: Doc, params: any): unknown[] {
  const only: unknown = params.context?.only;
  if (Array.isArray(only) && !only.some((k) => k === "" || k === "quickfix")) return [];
  const from = offsetAt(doc, params.range.start.line, params.range.start.character);
  const to = offsetAt(doc, params.range.end.line, params.range.end.character);
  if (from > to) throw Object.assign(new Error("a range cannot end before it starts"), { lspCode: -32602 });
  const out = new Map<string, unknown>();
  for (const [root, r] of results) {
    for (const d of r.diags.list) {
      if (d.fix === null || d.span === null || d.span.start > to || d.span.end < from) continue;
      if (resolve(d.span.file.path) !== doc.path || d.fix.span.file !== d.span.file) continue;
      const { title, span, text } = d.fix;
      const range = { start: posAt(span.file, span.start), end: posAt(span.file, span.end) };
      out.set(`${span.start}:${span.end}:${text}`, {
        title,
        kind: "quickfix",
        isPreferred: true,
        diagnostics: [toLsp(d, root)!.diag],
        edit: { changes: { [params.textDocument.uri]: [{ range, newText: text }] } },
      });
    }
  }
  return [...out.values()];
}

function handleRequest(method: string, params: any): unknown {
  if (["textDocument/hover", "textDocument/definition", "textDocument/completion"].includes(method)) checkPosition(params.position);
  if (method === "textDocument/codeAction") {
    checkPosition(params.range?.start);
    checkPosition(params.range?.end);
  }
  flushDirty(); // answer about the latest text, not the last debounced check
  switch (method) {
    case "initialize":
      return {
        capabilities: {
          textDocumentSync: 1, // full: the client sends the whole document on each change
          hoverProvider: true,
          definitionProvider: true,
          codeActionProvider: { codeActionKinds: ["quickfix"] },
          completionProvider: { triggerCharacters: ["."], resolveProvider: false },
        },
        serverInfo: { name: "ichor", version: version() },
      };
    case "shutdown":
      return null;
    case "textDocument/hover": {
      const doc = docFor(params.textDocument.uri);
      if (doc === null) return null;
      const pp = programFor(doc);
      if (pp === null) return null;
      const off = offsetAt(doc, params.position.line, params.position.character);
      const value = hoverAt(pp.program, pp.path, off);
      return value === null ? null : { contents: { kind: "markdown", value } };
    }
    case "textDocument/definition": {
      const doc = docFor(params.textDocument.uri);
      if (doc === null) return null;
      const pp = programFor(doc);
      if (pp === null) return null;
      const off = offsetAt(doc, params.position.line, params.position.character);
      const span: Span | null = definitionAt(pp.program, pp.path, off);
      if (span === null) return null;
      return {
        uri: pathToFileURL(resolve(span.file.path)).href,
        range: { start: posAt(span.file, span.start), end: posAt(span.file, span.end) },
      };
    }
    case "textDocument/completion": {
      const doc = docFor(params.textDocument.uri);
      if (doc === null) return null;
      const pp = programFor(doc);
      if (pp === null) return null;
      const mod = moduleOf(pp.program, pp.path);
      if (mod === null) return null;
      const line = params.position.line;
      const off = offsetAt(doc, line, params.position.character);
      const prefix = doc.text.slice(offsetOfLine(doc, line), off);
      const items = completionAt(pp.program, mod, pp.path, off, doc.text, prefix);
      return { isIncomplete: false, items };
    }
    case "textDocument/codeAction": {
      const doc = docFor(params.textDocument.uri);
      return doc === null ? [] : quickFixes(doc, params);
    }
    default:
      throw Object.assign(new Error(`no such method ${method}`), { lspCode: -32601 });
  }
}

function handleNotification(method: string, params: any): void {
  switch (method) {
    case "initialized":
      markDirty(null);
      flushDirty();
      return;
    case "textDocument/didOpen": {
      const td = params.textDocument;
      const path = canon(fileURLToPath(td.uri));
      docs.set(path, { path, text: td.text, version: td.version ?? 0, lineStarts: null });
      roots.add(path);
      overlays.set(path, td.text);
      flushDirty();
      recheckDirty(path);
      publishAll();
      return;
    }
    case "textDocument/didChange": {
      const doc = docFor(params.textDocument.uri);
      if (doc === null) return;
      doc.version = params.textDocument.version ?? doc.version;
      const changes = params.contentChanges ?? [];
      const last = changes[changes.length - 1];
      if (last === undefined) return;
      if (last.range === undefined || last.range === null) {
        doc.text = last.text;
      } else {
        // a non-compliant incremental change: apply it anyway
        const s = offsetAt(doc, last.range.start.line, last.range.start.character);
        const e = offsetAt(doc, last.range.end.line, last.range.end.character);
        doc.text = doc.text.slice(0, s) + last.text + doc.text.slice(e);
      }
      doc.lineStarts = null;
      overlays.set(doc.path, doc.text);
      scheduleRecheck(doc.path);
      return;
    }
    case "textDocument/didClose": {
      const doc = docFor(params.textDocument.uri);
      if (doc === null) return;
      docs.delete(doc.path);
      roots.delete(doc.path);
      overlays.delete(doc.path);
      scheduleRecheck(doc.path);
      return;
    }
    case "exit":
      process.exit(0);
  }
}

// ---------------------------------------------------------------- stdio plumbing

function writeAll(fd: number, text: string): void {
  const data = Buffer.from(text, "utf8");
  let at = 0;
  while (at < data.length) {
    try {
      at += writeSync(fd, data, at);
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === "EAGAIN") continue;
      if (code === "EPIPE") return;
      throw e;
    }
  }
}

/** One framed LSP message on the wire (direct stdout, or relayed by main.ts). */
function emit(body: string): void {
  const text = `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`;
  if (!isMainThread && parentPort !== null) parentPort.postMessage({ lspOut: text });
  else writeAll(1, text);
}

function respond(id: unknown, result: unknown): void {
  emit(JSON.stringify({ jsonrpc: "2.0", id, result }));
}

function respondError(id: unknown, code: number, message: string): void {
  emit(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));
}

function notify(method: string, params: unknown): void {
  emit(JSON.stringify({ jsonrpc: "2.0", method, params }));
}

function log(text: string): void {
  if (process.env.ICHOR_LSP_DEBUG) writeAll(2, `[ichor lsp] ${text}\n`);
}

let buf = Buffer.alloc(0);

function pump(chunk: Buffer | string): void {
  buf = Buffer.concat([buf, typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk]);
  for (;;) {
    const headEnd = buf.indexOf("\r\n\r\n");
    if (headEnd < 0) return;
    const head = buf.subarray(0, headEnd).toString("latin1");
    const m = /content-length:\s*(\d+)/i.exec(head);
    if (m === null) {
      log("ignoring a message without Content-Length");
      buf = buf.subarray(headEnd + 4);
      continue;
    }
    const len = Number(m[1]);
    const start = headEnd + 4;
    if (buf.length < start + len) return;
    const body = buf.subarray(start, start + len).toString("utf8");
    buf = buf.subarray(start + len);
    let msg: any;
    try {
      msg = JSON.parse(body);
    } catch {
      log("ignoring an unparseable message");
      continue;
    }
    dispatch(msg);
  }
}

function dispatch(msg: any): void {
  if (msg === null || typeof msg !== "object") return;
  const hasId = msg.id !== undefined && msg.id !== null;
  try {
    if (hasId) {
      if (typeof msg.method !== "string") {
        respondError(msg.id, -32600, "invalid request");
        return;
      }
      let result: unknown;
      try {
        result = handleRequest(msg.method, msg.params ?? {});
      } catch (e) {
        if ((e as { lspCode?: number }).lspCode === -32601 || (e as { lspCode?: number }).lspCode === -32602) {
          respondError(msg.id, (e as { lspCode: number }).lspCode, (e as Error).message);
          return;
        }
        log(`${msg.method} failed: ${(e as Error).stack ?? e}`);
        result = null;
      }
      respond(msg.id, result);
    } else if (typeof msg.method === "string") {
      handleNotification(msg.method, msg.params ?? {});
    }
  } catch (e) {
    log(`message handling failed: ${(e as Error).stack ?? e}`);
  }
}

/** Runs the server until `exit` or end of input. */
export function runLsp(entry: string | null): void {
  if (entry !== null) roots.add(canon(entry));
  if (!isMainThread && parentPort !== null) {
    parentPort.on("message", (m: unknown) => {
      const msg = m as { lspIn?: Buffer; lspEnd?: boolean };
      if (msg.lspIn !== undefined) pump(msg.lspIn);
      else if (msg.lspEnd === true) process.exit(0);
    });
  } else {
    process.stdin.on("data", (d: Buffer) => pump(d));
    process.stdin.on("end", () => process.exit(0));
    process.stdin.resume();
  }
}
