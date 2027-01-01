// `ichor fix` (SPEC.md §13): makes the changes that the diagnostics of one file suggest. A change
// is kept only if the program, checked again, has fewer errors and none that it did not have before.

import type { Diagnostic, Fix } from "./diag.ts";
import type { Frontend } from "./frontend.ts";

/** Checks the program with this text in place of the file being fixed. */
export type Check = (text: string) => Frontend;

export interface Refused {
  fix: Fix;
  why: string;
}

export interface Fixed {
  text: string;
  /** how many changes `text` has */
  count: number;
  refused: Refused[];
  /** errors that are left with `text` */
  left: number;
}

interface Checked {
  text: string;
  errors: Diagnostic[];
  fixes: Fix[];
  /** fixes that may be the wrong way round */
  doubtful: Fix[];
}

/** The fixes for the file itself: not for a module it imports, a package or the standard library. */
export function fixesIn(fe: Frontend): Fix[] {
  return fe.diags.list.flatMap((d) => (d.fix !== null && d.fix.span.file === fe.file ? [d.fix] : []));
}

/**
 * Several uses of a name that does not exist, and the similar one that does is only declared: if renaming
 * the declaration helps as well, it may be what is misspelled, and the change would spread the mistake.
 */
function isDoubtful(f: Fix, errors: number, check: Check): boolean {
  const { text } = f.span.file;
  const from = text.slice(f.span.start, f.span.end);
  if (!/^\w+$/.test(from) || !/^\w+$/.test(f.text)) return false;
  const word = (name: string): RegExp => new RegExp(`\\b${name}\\b`, "g");
  if (text.match(word(from))!.length < 2 || text.match(word(f.text))?.length !== 1) return false;
  const other = check(text.replace(word(f.text), from));
  return other.program !== null && other.diags.errorCount() < errors; // (null: `self`, a keyword, was replaced)
}

const idOf = (f: Fix): string => `${f.span.start}:${f.span.end}:${f.text}`;

/** In the order of the text, without those that touch an earlier one: they get their turn in a later round. */
function apart(fixes: Fix[]): Fix[] {
  const out: Fix[] = [];
  for (const f of [...fixes].sort((a, b) => a.span.start - b.span.start || a.span.end - b.span.end)) {
    const prev = out.at(-1);
    if (prev === undefined || f.span.start > prev.span.end) out.push(f);
  }
  return out;
}

/** `fixes` have to be `apart`. */
export function applyFixes(text: string, fixes: Fix[]): string {
  let out = "";
  let at = 0;
  for (const f of fixes) {
    out += text.slice(at, f.span.start) + f.text;
    at = f.span.end;
  }
  return out + text.slice(at);
}

/** Where the character at `offset` is after `fixes`. */
function moved(offset: number, fixes: Fix[]): number {
  let to = offset;
  for (const f of fixes) if (f.span.end <= offset) to += f.text.length - (f.span.end - f.span.start);
  return to;
}

export function fixAll(fe: Frontend, check: Check): Fixed {
  const checked = (r: Frontend): Checked => {
    const errors = r.diags.list.filter((d) => d.severity === "error");
    const known = new Map<string, boolean>();
    const doubtful = fixesIn(r).filter((f) => {
      if (!known.has(f.title)) known.set(f.title, isDoubtful(f, errors.length, check));
      return known.get(f.title)!;
    });
    return { text: r.file!.text, errors, fixes: fixesIn(r).filter((f) => !doubtful.includes(f)), doubtful };
  };
  const path = fe.file!.path;
  const keyOf = (d: Diagnostic, start: number): string => `${d.code} ${d.span?.file.path ?? ""} ${start} ${d.message}`;

  /** The program after `fixes`, and after those for errors that only they brought to light; or the error that speaks against it, if there is one. */
  const attempt = (from: Checked, fixes: Fix[]): { ok: Checked; count: number } | { because: Diagnostic | null } => {
    let known = from.errors.map((d) => ({ d, start: d.span?.start ?? -1 }));
    let now = from;
    let step = fixes;
    let count = 0;
    for (let round = 0; ; round++) {
      known = known.map((k) => (k.d.span?.file.path === path ? { d: k.d, start: moved(k.start, step) } : k));
      now = checked(check(applyFixes(now.text, step)));
      count += step.length;
      const old = new Set(known.map((k) => keyOf(k.d, k.start)));
      const fresh = now.errors.filter((d) => !old.has(keyOf(d, d.span?.start ?? -1)));
      if (fresh.length === 0) return now.errors.length < from.errors.length ? { ok: now, count } : { because: null };
      const stuck = fresh.find((d) => d.fix === null || !now.fixes.includes(d.fix));
      if (stuck !== undefined || round === 8) return { because: stuck ?? fresh[0]! };
      step = apart(fresh.map((d) => d.fix!));
    }
  };

  let now = checked(fe);
  let count = 0;
  const result = (refused: Refused[]): Fixed => {
    // the first place of each name is enough
    const names = new Map(now.doubtful.map((f) => [f.title, f] as const).reverse());
    const doubtful = [...names.values()].map((fix) => ({ fix, why: `\`${fix.text}\` is only declared, not used: the declaration may be what is misspelled` }));
    return { text: now.text, count, refused: [...refused, ...doubtful], left: now.errors.length };
  };
  for (;;) {
    const all = apart(now.fixes);
    if (all.length === 0) return result([]);
    const together = attempt(now, all);
    if ("ok" in together) {
      now = together.ok;
      count += together.count;
      continue;
    }
    // One of them is wrong: try each alone. What one makes possible can change what another does,
    // so this ends when a whole pass has changed nothing, and a second `ichor fix` would not either.
    const refused = new Map<string, Refused>();
    let progress = false;
    for (;;) {
      const fix = now.fixes.find((f) => !refused.has(idOf(f)));
      if (fix === undefined) break;
      const alone = attempt(now, [fix]);
      if ("ok" in alone) {
        const kept = [...refused.values()].map((r) => ({ ...r, fix: { ...r.fix, span: { ...r.fix.span, start: moved(r.fix.span.start, [fix]), end: moved(r.fix.span.end, [fix]) } } }));
        refused.clear();
        // (a follow-up change can shift them further: then they are only tried once more)
        for (const r of kept) refused.set(idOf(r.fix), r);
        now = alone.ok;
        count += alone.count;
        progress = true;
      } else {
        const e = alone.because;
        refused.set(idOf(fix), { fix, why: e === null ? "it would not remove the error" : `it would lead to ${e.code}: ${e.message}` });
      }
    }
    if (!progress) return result([...refused.values()]);
  }
}

/** The lines that differ, as `-` and `+` with the line number of the new text. */
export function renderChanges(path: string, before: string, after: string): string {
  const old = before.split(/\r?\n/);
  const now = after.split(/\r?\n/);
  let first = 0;
  while (first < old.length && first < now.length && old[first] === now[first]) first++;
  let oldEnd = old.length;
  let newEnd = now.length;
  while (oldEnd > first && newEnd > first && old[oldEnd - 1] === now[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  // LCS preserves the order of unchanged imports and locates actual insertions.
  const shared = Array.from({ length: newEnd - first + 1 }, () => new Array<number>(oldEnd + 1).fill(0));
  for (let j = newEnd - 1; j >= first; j--) {
    const row = shared[j - first]!;
    for (let i = oldEnd - 1; i >= first; i--) {
      row[i] = now[j] === old[i] ? shared[j - first + 1]![i + 1]! + 1 : Math.max(shared[j - first + 1]![i]!, row[i + 1]!);
    }
  }
  const parts: { kind: "same" | "remove" | "add"; old: number; now: number }[] = [];
  let i = 0;
  let j = 0;
  while (i < oldEnd || j < newEnd) {
    if (i < oldEnd && j < newEnd && old[i] === now[j]) parts.push({ kind: "same", old: i++, now: j++ });
    else if (j === newEnd || (i < oldEnd && shared[j - first]![i + 1]! >= shared[j - first + 1]![i]!)) parts.push({ kind: "remove", old: i++, now: j });
    else parts.push({ kind: "add", old: i, now: j++ });
  }
  let out = "";
  for (let at = 0; at < parts.length;) {
    if (parts[at]!.kind === "same") {
      at++;
      continue;
    }
    const start = at;
    while (at < parts.length && parts[at]!.kind !== "same") at++;
    const removed = parts.slice(start, at).flatMap((p) => p.kind === "remove" ? [p.old] : []);
    const added = parts.slice(start, at).flatMap((p) => p.kind === "add" ? [p.now] : []);
    const paired = Math.min(removed.length, added.length);
    for (let n = 0; n < paired; n++) out += `${path}:${added[n]! + 1}\n  - ${old[removed[n]!]}\n  + ${now[added[n]!]}\n`;
    if (paired < removed.length || paired < added.length) {
      const position = Math.max(1, Math.min(now.length, (added[paired] ?? parts[start]!.now + paired) + 1));
      out += `${path}:${position}\n`;
      for (const line of removed.slice(paired)) out += `  - ${old[line]}\n`;
      for (const line of added.slice(paired)) out += `  + ${now[line]}\n`;
    }
  }
  return out;
}
