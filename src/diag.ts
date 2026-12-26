// Diagnostics: source files, spans, and rendering in the format of SPEC.md §13.

import { readFileSync } from "node:fs";

export class SourceFile {
  path: string;
  text: string;
  private lineStarts: number[] | null = null;

  constructor(path: string, text: string) {
    this.path = path;
    this.text = text;
  }

  private starts(): number[] {
    if (this.lineStarts === null) {
      const s = [0];
      for (let i = 0; i < this.text.length; i++) {
        if (this.text.charCodeAt(i) === 10) s.push(i + 1);
      }
      this.lineStarts = s;
    }
    return this.lineStarts;
  }

  /** 1-based line and column of a character offset. */
  lineCol(offset: number): { line: number; col: number } {
    const s = this.starts();
    let lo = 0;
    let hi = s.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (s[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return { line: lo + 1, col: offset - s[lo]! + 1 };
  }

  lineText(line: number): string {
    const s = this.starts();
    const start = s[line - 1] ?? this.text.length;
    let end = s[line] ?? this.text.length + 1;
    end -= 1;
    let t = this.text.slice(start, Math.max(start, end));
    if (t.endsWith("\r")) t = t.slice(0, -1);
    return t;
  }
}

export interface Span {
  file: SourceFile;
  start: number;
  end: number;
}

export function joinSpans(a: Span, b: Span): Span {
  return { file: a.file, start: Math.min(a.start, b.start), end: Math.max(a.end, b.end) };
}

export interface Diagnostic {
  severity: "error" | "warning";
  code: string;
  message: string;
  span: Span | null;
  label: string;
}

export class Diagnostics {
  list: Diagnostic[] = [];
  private seen = new Set<string>();

  private add(d: Diagnostic): void {
    const key = `${d.severity}|${d.code}|${d.message}|${d.span ? d.span.file.path + ":" + d.span.start : ""}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.list.push(d);
  }

  /** The state to go back to with `restore`, when something is checked again another way. */
  snapshot(): { list: Diagnostic[]; seen: Set<string> } {
    return { list: [...this.list], seen: new Set(this.seen) };
  }

  restore(s: { list: Diagnostic[]; seen: Set<string> }): void {
    this.list = [...s.list];
    this.seen = new Set(s.seen);
  }

  error(code: string, message: string, span: Span | null, label = ""): void {
    this.add({ severity: "error", code, message, span, label });
  }

  warn(code: string, message: string, span: Span | null, label = ""): void {
    this.add({ severity: "warning", code, message, span, label });
  }

  /** "not implemented yet" for constructs that parse but have no semantics in this version. */
  unimplemented(feature: string, span: Span | null): void {
    this.error("E0999", `not implemented yet: ${feature}`, span);
  }

  hasErrors(): boolean {
    return this.list.some((d) => d.severity === "error");
  }

  errorCount(): number {
    return this.list.filter((d) => d.severity === "error").length;
  }

  render(): string {
    const sorted = [...this.list].sort((a, b) => {
      if (a.span && b.span) {
        if (a.span.file.path !== b.span.file.path) return a.span.file.path < b.span.file.path ? -1 : 1;
        return a.span.start - b.span.start;
      }
      return a.span ? 1 : b.span ? -1 : 0;
    });
    return sorted.map(renderDiagnostic).join("\n");
  }
}

export function renderDiagnostic(d: Diagnostic): string {
  let out = `${d.severity}[${d.code}]: ${d.message}\n`;
  if (!d.span) return out;
  const { file, start } = d.span;
  const { line, col } = file.lineCol(start);
  const text = file.lineText(line);
  const w = String(line).length;
  const pad = " ".repeat(w);
  out += `${pad}--> ${file.path}:${line}:${col}\n`;
  out += `${pad} |\n`;
  out += `${line} | ${text}\n`;
  // Keep tabs in the padding so the caret lines up whatever the tab width is.
  let lead = "";
  for (let i = 0; i < col - 1 && i < text.length; i++) lead += text[i] === "\t" ? "\t" : " ";
  const endInLine = Math.min(d.span.end - start, text.length - (col - 1));
  const carets = "^".repeat(Math.max(1, endInLine));
  out += `${pad} | ${lead}${carets}${d.label ? " " + d.label : ""}\n`;
  return out;
}

/** Thrown for compiler bugs; main.ts reports it and exits with status 101. */
export class InternalError extends Error {
  span: Span | null;
  constructor(message: string, span: Span | null = null) {
    super(message);
    this.span = span;
  }
}

export function ice(message: string, span: Span | null = null): never {
  throw new InternalError(message, span);
}

/** What went wrong with a file, without the system's `ENOENT: .., open '/abs/path'` around it. */
export function fileProblem(e: unknown): string {
  const err = e as { code?: string; message: string };
  return err.code === "ENOENT" ? "no such file or directory" :
    err.code === "EACCES" ? "permission denied" :
    err.code === "EISDIR" ? "it is a directory" :
    err.message;
}

/** Reads a source file: UTF-8, with or without a byte order mark. Invalid bytes are an error, not U+FFFD. */
export function readSourceText(path: string): string {
  const bytes = readFileSync(path);
  const decode = (b: Uint8Array): string => new TextDecoder("utf-8", { fatal: true }).decode(b);
  try {
    return decode(bytes);
  } catch {
    // a newline byte never occurs inside a longer UTF-8 sequence, so lines can be tried one by one
    let line = 1;
    for (let at = 0; at <= bytes.length; line++) {
      const nl = bytes.indexOf(10, at);
      const end = nl < 0 ? bytes.length : nl;
      try {
        decode(bytes.subarray(at, end));
      } catch {
        break;
      }
      at = end + 1;
    }
    throw new Error(`it is not valid UTF-8 (line ${line})`);
  }
}
