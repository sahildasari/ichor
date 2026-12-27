// Everything the front end (frontend.ts and what it imports) asks of the file system. The website
// runs the front end in the browser with site/src/play/files.js in place of this file, so nothing
// else there may import from Node; tests/browser.mjs checks that.

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

export { dirname, join };

export function absolute(path: string): string {
  return resolve(path);
}

export function exists(path: string): boolean {
  return existsSync(path);
}

export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The absolute path without symbolic links. Throws if there is nothing at `path`. */
export function realPath(path: string): string {
  return realpathSync(path);
}

/** How a module's file is named in diagnostics: relative to the working directory when it is below it. */
export function shownPath(path: string): string {
  const rel = relative(process.cwd(), path);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) ? rel : path;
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
