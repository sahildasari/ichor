// `ichor audit`: what a program can reach outside itself, and through which functions.
//
// Printing, files, the network, the clock, the environment and randomness are interfaces, and a function that
// reaches one says so with `uses` (SPEC.md §9). So only functions with a `uses` clause have to be
// followed from `main`; everything else can do no more than compute.
//
// The analysis runs over the checked program. For every function it keeps, per interface, the set
// of handlers that may be installed when it runs: the host's, or an `impl` of the program. A call
// that can only meet an `impl` (an in-memory file system, say) is not an access; the methods of
// that `impl` are followed instead. Handlers captured by an `impl` are merged over all the places
// that install it, so the sets are finite, and what is reported may be more than what happens,
// never less: a branch that is never taken counts.

import { HOST_INTERFACES } from "./check_caps.ts";
import type { Span } from "./diag.ts";
import type { FnInfo, IfaceImpl, InterfaceInfo, Program } from "./types.ts";
import { typeStr } from "./types.ts";
import { childExprs } from "./tast.ts";
import type { TExpr } from "./tast.ts";

type Handler = IfaceImpl | "host";
type Handlers = ReadonlyMap<InterfaceInfo, ReadonlySet<Handler>>;

export interface Access {
  iface: string;
  method: string;
  /** the first argument if it is a literal (for `Net` also with parts filled in, shown as `{..}`);
   *  null if it is computed; undefined if there is none */
  subject: string | null | undefined;
  /** the functions on the way there, from `main` or from a function of the library */
  path: string[];
  span: Span;
}

export interface Audit {
  accesses: Access[];
  /** host interfaces that the program cannot reach */
  unused: string[];
}

interface Visit {
  fn: FnInfo;
  handlers: Handlers;
  path: string[];
}

/** What the program can reach from `main`. Without a `main`: what the functions of the entry module can. */
export function auditProgram(program: Program): Audit {
  return audit(program, program.main !== null ? [program.main] : entrances(program.entry.fns));
}

/**
 * What the code of a package can reach, also through functions of other packages: a package gets no
 * further by asking another one. All of its loaded modules count, whether or not the program calls them.
 */
export function auditPackage(program: Program, name: string): Audit {
  return audit(program, entrances(program.modules.filter((m) => m.pkg === name).flatMap((m) => m.fns)));
}

/** All of a library's functions but a private `main`, which nobody can call; public ones first, so that paths start there. */
function entrances(fns: FnInfo[]): FnInfo[] {
  const callable = fns.filter((f) => f.pub || f.name !== "main" || f.ownerName !== null);
  return [...callable.filter((f) => f.pub), ...callable.filter((f) => !f.pub)];
}

function audit(program: Program, roots: FnInfo[]): Audit {
  const hosts = HOST_INTERFACES.map((n) => program.prelude?.items.get(n)).filter((i) => i !== undefined && i.kind === "interface");
  const ids = new Map<object, number>();
  const idOf = (x: object): number => ids.get(x) ?? (ids.set(x, ids.size), ids.size - 1);
  const keyOf = (fn: FnInfo, handlers: Handlers): string =>
    [idOf(fn), ...fn.uses.map((i) => [...(handlers.get(i) ?? [])].map((h) => (h === "host" ? "h" : idOf(h))).sort().join("+"))].join("/");

  // what each impl of an interface finds installed for the interfaces it uses itself
  const captured = new Map<IfaceImpl, Map<InterfaceInfo, Set<Handler>>>();
  let grown = true;
  let accesses = new Map<string, Access>();
  while (grown) {
    grown = false;
    accesses = new Map();
    const seen = new Set<string>();
    const queue: Visit[] = [];
    const enter = (fn: FnInfo, handlers: Handlers, path: string[]): void => {
      if (fn.uses.length === 0) return;
      const own = new Map(fn.uses.map((i) => [i, handlers.get(i) ?? new Set<Handler>()] as const));
      const key = keyOf(fn, own);
      if (seen.has(key)) return;
      seen.add(key);
      queue.push({ fn, handlers: own, path: [...path, nameOf(fn)] });
    };
    /** A call or a mention of `fn`; a trait's method stands for all its implementations. */
    const reach = (fn: FnInfo, handlers: Handlers, path: string[]): void => {
      enter(fn, handlers, path);
      if (fn.trait === undefined || fn.uses.length === 0) return;
      for (const impl of fn.trait.impls) {
        const method = impl.methods.get(fn.name);
        if (method) enter(method, handlers, path);
      }
    };
    const access = (iface: InterfaceInfo, method: string, args: TExpr[], span: Span, path: string[]): void => {
      const first = args[0];
      const subject = first === undefined ? undefined : first.kind === "StrLit" ? first.value : iface.name === "Net" ? template(first) : null;
      const key = `${iface.name}.${method} ${span.file.path}:${span.start}`;
      if (!accesses.has(key)) accesses.set(key, { iface: iface.name, method, subject, path, span });
    };
    const walk = (e: TExpr, handlers: Handlers, path: string[]): void => {
      switch (e.kind) {
        case "Call":
        case "FnRef":
          reach(e.fn, handlers, path);
          break;
        case "Builtin":
          if (e.def.uses !== undefined) {
            const iface = hosts.find((i) => i.name === e.def.uses);
            if (iface && handlers.get(iface)?.has("host")) access(iface, e.def.name, e.args.map((a) => a.expr), e.span, path);
          }
          break;
        case "IfaceCall":
          for (const h of handlers.get(e.iface) ?? []) {
            if (h === "host") access(e.iface, e.method.name, e.args.map((a) => a.expr), e.span, path);
            else {
              const method = h.methods.get(e.method.name);
              if (method) enter(method, captured.get(h) ?? new Map(), path);
            }
          }
          break;
        case "With": {
          const inner = new Map(handlers);
          for (const b of e.bindings) {
            let found = captured.get(b.impl);
            if (!found) captured.set(b.impl, (found = new Map()));
            for (const i of b.impl.uses) {
              let into = found.get(i);
              if (!into) found.set(i, (into = new Set()));
              for (const h of handlers.get(i) ?? []) {
                if (into.has(h)) continue;
                into.add(h);
                grown = true;
              }
            }
            walk(b.handler, handlers, path);
            inner.set(b.iface, new Set([b.impl]));
          }
          return walk(e.body, inner, path);
        }
        default:
          break;
      }
      for (const c of childExprs(e)) walk(c, handlers, path);
    };
    const host: Handlers = new Map(hosts.map((i) => [i, new Set<Handler>(["host"])]));
    // breadth first: the first path to an access is a shortest one from the first root that gets there
    let at = 0;
    for (const root of roots) {
      enter(root, host, []);
      for (; at < queue.length; at++) {
        const v = queue[at]!;
        if (v.fn.body !== null) walk(v.fn.body, v.handlers, v.path);
      }
    }
  }
  const list = [...accesses.values()];
  return { accesses: list, unused: hosts.map((i) => i.name).filter((n) => !list.some((a) => a.iface === n)) };
}

/** `"https://a.test/{id}/x"` as `https://a.test/{..}/x`: the server is worth knowing. */
function template(e: TExpr): string | null {
  if (e.kind !== "Interp") return null;
  return e.parts.map((p) => (typeof p === "string" ? p : "{..}")).join("");
}

function nameOf(fn: FnInfo): string {
  const owner = fn.selfType !== null ? typeStr(fn.selfType) : fn.ownerName;
  return owner !== null ? `${owner}.${fn.name}` : fn.name;
}

/** The report: one block per interface, one line per place in the source (per method for `Console`). */
export function renderAudit(audit: Audit, what = "This program"): string {
  const lines: string[] = [];
  const byIface = new Map<string, Access[]>();
  for (const a of audit.accesses) byIface.set(a.iface, [...(byIface.get(a.iface) ?? []), a]);
  for (const [iface, list] of [...byIface].sort(([a], [b]) => (a < b ? -1 : 1))) {
    lines.push(iface);
    if (iface === "Console") {
      // that a program prints is worth a line, each place where it does is not
      const count = new Map<string, number>();
      for (const a of list) count.set(a.method, (count.get(a.method) ?? 0) + 1);
      const width = Math.max(...[...count.keys()].map((m) => m.length));
      for (const [m, n] of [...count].sort(([a], [b]) => cmp(a, b))) lines.push(`  ${m.padEnd(width)}  ${n} ${n === 1 ? "place" : "places"}`);
      lines.push("");
      continue;
    }
    const rows = list
      .map((a) => ({ a, at: a.span.file.lineCol(a.span.start) }))
      .sort((x, y) => cmp(x.a.method, y.a.method) || cmp(x.a.span.file.path, y.a.span.file.path) || x.at.line - y.at.line || x.at.col - y.at.col)
      .map(({ a, at }) => [a.method + subjectOf(a), `${a.span.file.path}:${at.line}`, a.path.join(" > ")]);
    const width = [0, 1].map((c) => Math.max(...rows.map((r) => r[c]!.length)));
    for (const r of rows) lines.push(`  ${r[0]!.padEnd(width[0]!)}  ${r[1]!.padEnd(width[1]!)}  ${r[2]}`);
    lines.push("");
  }
  if (audit.accesses.length === 0) lines.push(`${what} reaches nothing outside itself.`);
  else if (audit.unused.length > 0) lines.push(`Not used: ${audit.unused.join(", ")}`);
  else lines.pop();
  return lines.join("\n") + "\n";
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** What a file, network or environment access is about; printed text is not interesting here. */
function subjectOf(a: Access): string {
  if (a.iface !== "Fs" && a.iface !== "Net" && !(a.iface === "Env" && a.method === "get")) return "";
  if (a.subject === undefined) return "";
  if (a.subject === null) return " (computed)";
  // a package's text must not be able to hide a part of the report: controls and direction marks are shown as codes
  const s = JSON.stringify(a.subject).replace(/[\p{C}\p{Zl}\p{Zp}]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);
  return ` ${s.length > 60 ? s.slice(0, 57) + '..."' : s}`;
}

/** The accesses that `allow` (names like `Console` or `Fs.read`) does not cover. */
export function notAllowed(audit: Audit, allow: string[]): Access[] {
  return audit.accesses.filter((a) => !allow.includes(a.iface) && !allow.includes(`${a.iface}.${a.method}`));
}
