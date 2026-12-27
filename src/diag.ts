// Diagnostics: source files, spans, and rendering in the format of SPEC.md §13.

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
  /** the change that `ichor fix` and the editor offer, where there is one clear answer */
  fix: Fix | null;
}

/** Text to put in place of `span`, which is empty for an insertion. */
export interface Fix {
  title: string;
  span: Span;
  text: string;
}

/** What to print beside the carets, with the change it stands for: the name `swap.from` at the start of the error's place becomes `swap.to`, or `fix`. */
export interface Hint {
  label: string;
  swap?: { from: string; to: string };
  fix?: Fix | null;
}
export type Label = string | Hint;

function fixOf(hint: Hint, span: Span | null): Fix | null {
  if (hint.fix) return hint.fix;
  if (hint.swap === undefined || span === null) return null;
  const { from, to } = hint.swap;
  // generated code has the place of what it was generated for: there the name is not in the text
  if (!span.file.text.startsWith(from, span.start) || /[A-Za-z0-9_]/.test(span.file.text[span.start + from.length] ?? "")) return null;
  const title = to === `${from}()` ? "Add `()`" : `Change \`${from}\` to \`${to}\``;
  return { title, span: { ...span, end: span.start + from.length }, text: to };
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

  error(code: string, message: string, span: Span | null, label: Label = ""): void {
    const hint = typeof label === "string" ? { label } : label;
    this.add({ severity: "error", code, message, span, label: hint.label, fix: fixOf(hint, span) });
  }

  warn(code: string, message: string, span: Span | null, label = ""): void {
    this.add({ severity: "warning", code, message, span, label, fix: null });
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
