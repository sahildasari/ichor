// Ichor for VS Code: syntax highlighting (syntaxes/) and the language server.
//
// This file is a small language client written against the `vscode` API only — no npm
// dependencies, no build step. It starts `ichor lsp` (src/lsp.ts) and speaks
// JSON-RPC with Content-Length framing over its stdio, which is the same protocol the
// tests in tests/lsp/ use.

const vscode = require("vscode");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const LANGUAGE = "ichor";

// ------------------------------------------------------------------ server process

function serverCommand() {
  const custom = vscode.workspace.getConfiguration("ichor").get("serverPath", "");
  if (custom) return { cmd: custom, args: ["lsp"] };
  // running from a checkout: <repo>/editors/vscode -> <repo>/src/main.ts
  const main = path.resolve(__dirname, "..", "..", "src", "main.ts");
  if (fs.existsSync(main)) return { cmd: process.execPath, args: [main, "lsp"] };
  return { cmd: "ichor", args: ["lsp"] };
}

class LspClient {
  constructor(output) {
    this.output = output;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = Buffer.alloc(0);
    this.started = false;
    this.child = null;
  }

  start() {
    const { cmd, args } = serverCommand();
    this.output.appendLine(`starting \`${cmd} ${args.join(" ")}\``);
    this.child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    this.child.stdout.on("data", (d) => this.onData(d));
    this.child.stderr.on("data", (d) => this.output.append(d.toString().trimEnd()));
    this.child.on("exit", (code) => {
      this.output.appendLine(`language server exited (${code})`);
      for (const [, p] of this.pending) p.reject(new Error("language server exited"));
      this.pending.clear();
      this.started = false;
      if (!this.stopped) setTimeout(() => this.start(), 1000);
    });
    this.started = true;
  }

  stop() {
    this.stopped = true;
    try {
      this.child?.kill();
    } catch {
      /* already gone */
    }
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
      this.onMessage(msg);
    }
  }

  onMessage(msg) {
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this.pending.get(msg.id);
      if (p) {
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message));
        else p.resolve(msg.result);
      }
      return;
    }
    // a request from the server: we implement none, answer honestly
    if (msg.id !== undefined) {
      this.sendRaw({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "not supported by this client" } });
      return;
    }
    if (msg.method === "textDocument/publishDiagnostics") {
      this.onDiagnostics(msg.params);
    }
  }

  sendRaw(msg) {
    const body = JSON.stringify(msg);
    this.child?.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  }

  notify(method, params) {
    this.sendRaw({ jsonrpc: "2.0", method, params });
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.sendRaw({ jsonrpc: "2.0", id, method, params });
    });
  }
}

// ------------------------------------------------------------------ protocol glue

const SEVERITY = { 1: vscode.DiagnosticSeverity.Error, 2: vscode.DiagnosticSeverity.Warning };

function toRange(r) {
  return new vscode.Range(r.start.line, r.start.character, r.end.line, r.end.character);
}

const KIND = {
  1: vscode.CompletionItemKind.Text,
  2: vscode.CompletionItemKind.Method,
  3: vscode.CompletionItemKind.Function,
  4: vscode.CompletionItemKind.Constructor,
  5: vscode.CompletionItemKind.Field,
  6: vscode.CompletionItemKind.Variable,
  7: vscode.CompletionItemKind.Class,
  8: vscode.CompletionItemKind.Interface,
  9: vscode.CompletionItemKind.Module,
  10: vscode.CompletionItemKind.Property,
  11: vscode.CompletionItemKind.Unit,
  12: vscode.CompletionItemKind.Value,
  13: vscode.CompletionItemKind.Enum,
  14: vscode.CompletionItemKind.Keyword,
  15: vscode.CompletionItemKind.Snippet,
  16: vscode.CompletionItemKind.Color,
  17: vscode.CompletionItemKind.File,
  18: vscode.CompletionItemKind.Reference,
  19: vscode.CompletionItemKind.Folder,
  20: vscode.CompletionItemKind.EnumMember,
  21: vscode.CompletionItemKind.Constant,
  22: vscode.CompletionItemKind.Struct,
  23: vscode.CompletionItemKind.Event,
  24: vscode.CompletionItemKind.Operator,
  25: vscode.CompletionItemKind.TypeParameter,
};

let activeClient = null;

function activate(context) {
  const output = vscode.window.createOutputChannel("Ichor");
  const client = new LspClient(output);
  activeClient = client;
  const collection = vscode.languages.createDiagnosticCollection("ichor");
  context.subscriptions.push(collection, { dispose: () => client.stop() });

  client.onDiagnostics = (params) => {
    const uri = vscode.Uri.parse(params.uri);
    const list = (params.diagnostics ?? []).map((d) => {
      const diag = new vscode.Diagnostic(toRange(d.range), d.message);
      diag.severity = SEVERITY[d.severity] ?? vscode.DiagnosticSeverity.Error;
      diag.source = d.source ?? "ichor";
      if (d.code !== undefined) diag.code = d.code;
      return diag;
    });
    collection.set(uri, list);
  };

  const idOf = (doc) => ({ uri: doc.uri.toString() });
  const sendOpen = (doc) =>
    client.notify("textDocument/didOpen", {
      textDocument: { ...idOf(doc), languageId: LANGUAGE, version: doc.version, text: doc.getText() },
    });
  const sendChange = (doc) =>
    client.notify("textDocument/didChange", {
      textDocument: { ...idOf(doc), version: doc.version },
      contentChanges: [{ text: doc.getText() }],
    });

  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument((doc) => {
      if (doc.languageId === LANGUAGE) sendOpen(doc);
    }),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.document.languageId === LANGUAGE) sendChange(e.document);
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      if (doc.languageId === LANGUAGE) client.notify("textDocument/didClose", { textDocument: idOf(doc) });
    }),
    vscode.languages.registerHoverProvider(LANGUAGE, {
      async provideHover(doc, position) {
        const r = await client.request("textDocument/hover", {
          textDocument: { uri: doc.uri.toString() },
          position: { line: position.line, character: position.character },
        });
        const value = r?.contents?.value;
        if (typeof value !== "string") return null;
        return new vscode.Hover(new vscode.MarkdownString(value));
      },
    }),
    vscode.languages.registerDefinitionProvider(LANGUAGE, {
      async provideDefinition(doc, position) {
        const r = await client.request("textDocument/definition", {
          textDocument: { uri: doc.uri.toString() },
          position: { line: position.line, character: position.character },
        });
        if (!r || !r.uri || !r.range) return null;
        return new vscode.Location(vscode.Uri.parse(r.uri), toRange(r.range));
      },
    }),
    vscode.languages.registerCodeActionsProvider(
      LANGUAGE,
      {
        async provideCodeActions(doc, range) {
          const at = (p) => ({ line: p.line, character: p.character });
          const r = await client.request("textDocument/codeAction", {
            textDocument: { uri: doc.uri.toString() },
            range: { start: at(range.start), end: at(range.end) },
            context: { diagnostics: [] },
          });
          return (r ?? []).map((a) => {
            const action = new vscode.CodeAction(a.title, vscode.CodeActionKind.QuickFix);
            action.isPreferred = a.isPreferred === true;
            action.edit = new vscode.WorkspaceEdit();
            for (const [uri, edits] of Object.entries(a.edit?.changes ?? {})) {
              for (const e of edits) action.edit.replace(vscode.Uri.parse(uri), toRange(e.range), e.newText);
            }
            return action;
          });
        },
      },
      { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] },
    ),
    vscode.languages.registerCompletionItemProvider(
      LANGUAGE,
      {
        triggerCharacters: ["."],
        async provideCompletionItems(doc, position) {
          const r = await client.request("textDocument/completion", {
            textDocument: { uri: doc.uri.toString() },
            position: { line: position.line, character: position.character },
          });
          return (r?.items ?? []).map((i) => {
            const item = new vscode.CompletionItem(i.label, KIND[i.kind] ?? vscode.CompletionItemKind.Text);
            if (i.detail) item.detail = i.detail;
            return item;
          });
        },
      },
    ),
  );

  client.start();
  client
    .request("initialize", {
      processId: process.pid,
      rootUri: vscode.workspace.workspaceFolders?.[0]?.uri.toString() ?? null,
      capabilities: {
        textDocument: {
          hover: { contentFormat: ["markdown"] },
          definition: {},
          codeAction: {},
          completion: { completionItem: { snippetSupport: false } },
        },
      },
      workspaceFolders: vscode.workspace.workspaceFolders?.map((f) => ({ uri: f.uri.toString(), name: f.name })) ?? null,
    })
    .then(() => client.notify("initialized", {}))
    .catch((e) => output.appendLine(`initialize failed: ${e.message}`));

  // documents already open when the extension activated
  for (const doc of vscode.workspace.textDocuments) {
    if (doc.languageId === LANGUAGE) sendOpen(doc);
  }
}

function deactivate() {
  const c = activeClient;
  activeClient = null;
  if (c === null) return;
  try {
    c.request("shutdown", {})
      .catch(() => {})
      .finally(() => {
        c.notify("exit", {});
        c.stop();
      });
  } catch {
    c.stop();
  }
}

module.exports = { activate, deactivate };
