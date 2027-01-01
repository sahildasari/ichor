// The part of TOML that `ichor.toml` and `ichor.lock` use: comments, `[section]` headers, and
// `key = value` where a value is a string, a list of strings or an inline table of those.
// Everything else TOML has is an error that says so, never skipped.

export type TomlValue = string | string[] | Map<string, TomlEntry>;

export interface TomlEntry {
  value: TomlValue;
  /** the text of `key = value` */
  start: number;
  end: number;
}

export interface TomlSection {
  entries: Map<string, TomlEntry>;
  /** the text of its header, if any */
  start: number;
  /** where the next entry goes: after the last one, or after the header */
  end: number;
}

export class TomlError extends Error {
  start: number;
  end: number;
  constructor(message: string, start: number, end: number) {
    super(message);
    this.start = start;
    this.end = Math.max(end, start);
  }
}

const KEY = /[A-Za-z0-9_-]+/y;
const ESCAPES: Record<string, string> = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" };

/** The sections by name; "" is what comes before the first header. */
export function parseToml(text: string): Map<string, TomlSection> {
  let at = 0;
  const fail = (message: string, from = at, to = from + 1): never => {
    throw new TomlError(message, from, Math.min(to, text.length));
  };
  /** Skips blanks; with `lines` also line ends and comments. */
  const skip = (lines: boolean): void => {
    for (; at < text.length; at++) {
      const c = text[at]!;
      if (c === " " || c === "\t") continue;
      if (lines && (c === "\n" || c === "\r")) continue;
      if (lines && c === "#") {
        while (at < text.length && text[at] !== "\n") at++;
        at--;
        continue;
      }
      break;
    }
  };
  const lineEnd = (): void => {
    skip(false);
    if (text[at] === "#") while (at < text.length && text[at] !== "\n") at++;
    if (text[at] === "\r") at++;
    if (at < text.length && text[at] !== "\n") fail("expected the end of the line");
    at++;
  };
  const key = (): string => {
    KEY.lastIndex = at;
    const m = KEY.exec(text);
    if (m === null) return fail("expected a name made of letters, digits, `_` and `-`");
    at = KEY.lastIndex;
    return m[0];
  };
  const str = (): string => {
    const from = at;
    const quote = text[at++]!;
    if (text.startsWith(quote + quote, at)) fail("strings over several lines are not supported here", from, from + 3);
    let out = "";
    for (;;) {
      const c = text[at];
      if (c === undefined || c === "\n") return fail("this string has no end", from, at);
      at++;
      if (c === quote) return out;
      const code = c.codePointAt(0)!;
      if ((code < 0x20 && c !== "\t" && c !== "\n") || code === 0x7f) fail("a string has an unescaped control character", at - 1);
      if (c !== "\\" || quote === "'") {
        out += c;
        continue;
      }
      const e = text[at++] ?? "";
      const hex = e === "u" ? /^[0-9A-Fa-f]{4}/.exec(text.slice(at)) : null;
      if (hex !== null) {
        const code = parseInt(hex[0], 16);
        if (code >= 0xd800 && code <= 0xdfff) fail("a unicode escape is a UTF-16 surrogate, not a Unicode character", at - 2, at + 4);
        out += String.fromCharCode(code);
        at += 4;
      } else if (e in ESCAPES) out += ESCAPES[e]!;
      else fail(`unknown escape \`\\${e}\``, at - 2, at);
    }
  };
  const value = (): TomlValue => {
    const c = text[at];
    if (c === '"' || c === "'") return str();
    if (c === "[") {
      const items: string[] = [];
      at++;
      for (;;) {
        skip(true);
        if (text[at] === "]") break;
        if (text[at] !== '"' && text[at] !== "'") fail("expected a string or `]`");
        items.push(str());
        skip(true);
        if (text[at] === ",") at++;
        else if (text[at] !== "]") fail("expected `,` or `]`");
      }
      at++;
      return items;
    }
    if (c === "{") {
      const table = new Map<string, TomlEntry>();
      at++;
      skip(false);
      while (text[at] !== "}") {
        entry(table);
        skip(false);
        if (text[at] === ",") {
          const comma = at++;
          skip(false);
          if (text[at] === "}") fail("an inline table cannot end with a comma", comma);
        } else if (text[at] !== "}") fail("expected `,` or `}`");
      }
      at++;
      return table;
    }
    return fail("expected a string, a list of strings or a table `{ .. }`");
  };
  const entry = (into: Map<string, TomlEntry>): void => {
    const start = at;
    const name = key();
    if (into.has(name)) fail(`\`${name}\` is given twice`, start, at);
    skip(false);
    if (text[at] !== "=") fail(`expected \`=\` after \`${name}\``);
    at++;
    skip(false);
    into.set(name, { value: value(), start, end: at });
  };

  if (text[0] === "\ufeff") at = 1;
  const top: TomlSection = { entries: new Map(), end: at, start: at };
  const sections = new Map([["", top]]);
  let current = top;
  for (;;) {
    skip(true);
    if (at >= text.length) return sections;
    if (text[at] === "[") {
      const from = at++;
      skip(false);
      const name = key();
      skip(false);
      if (text[at] !== "]") fail("expected `]`");
      at++;
      if (sections.has(name)) fail(`the section \`[${name}]\` is there twice`, from, at);
      current = { entries: new Map(), end: at, start: from };
      sections.set(name, current);
    } else {
      entry(current.entries);
      current.end = at;
    }
    lineEnd();
  }
}

export function quote(s: string): string {
  return `"${s.replace(/[\\"]/g, "\\$&").replace(/[\x00-\x1f\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)}"`;
}

/** `text` with `key = value` in `[section]`: replaced where it stands, else added. `null` removes it. */
export function setEntry(text: string, section: string, key: string, value: string | null): string {
  const found = parseToml(text).get(section);
  const old = found?.entries.get(key);
  if (old !== undefined) {
    if (value !== null) return text.slice(0, old.start) + `${key} = ${value}` + text.slice(old.end);
    const start = text.lastIndexOf("\n", old.start - 1) + 1;
    const end = text.indexOf("\n", old.end);
    return text.slice(0, start) + (end < 0 ? "" : text.slice(end + 1));
  }
  if (value === null) return text;
  if (found === undefined) {
    const gap = text === "" ? "" : text.endsWith("\n") ? "\n" : "\n\n";
    return `${text}${gap}[${section}]\n${key} = ${value}\n`;
  }
  const end = text.indexOf("\n", found.end);
  const head = end < 0 ? text + "\n" : text.slice(0, end + 1);
  return `${head}${key} = ${value}\n${end < 0 ? "" : text.slice(end + 1)}`;
}
